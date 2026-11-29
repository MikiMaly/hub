// Modul Servery, fáze 3: Worker servery-cron (offline stroje, veřejné adresy,
// notifikace přes Telegram) proti node:sqlite s D1 shimem. Telegram se nevolá,
// fetch je podstrčený a zachytává odeslané zprávy.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeD1, makeClock, fakePublicFetch, req, body } from './_d1.mjs';

import * as hs from '../functions/_homeserver.js';
import * as hostsApi from '../functions/api/servery/hosts/index.js';
import * as reportApi from '../functions/api/servery/report.js';
import * as indexApi from '../functions/api/servery/index.js';
import * as notifyApi from '../functions/api/servery/notify-test.js';
import worker, { runCron, planNotifications, buildMessages, NOTIFIED } from '../workers/servery-cron/src/index.js';

const { sqlite, DB } = makeD1();
const MIN = 60000;
const HOUR = 36e5;
const clock = makeClock(Math.floor(Date.now() / HOUR) * HOUR + MIN);
const admin = { user: { id: 1, role: 'admin', modules: [] } };
const secrets = { TG_BOT_TOKEN: '123:test-token', TG_CHAT_ID: '42', HUB_URL: 'https://mmaly.cz' };
const env = { DB, HUB_PASSWORD: 'test', ...secrets };
const one = (sql, ...a) => sqlite.prepare(sql).get(...a);
const all = (sql, ...a) => sqlite.prepare(sql).all(...a);
globalThis.fetch = fakePublicFetch(); // GET /api/servery kontroluje veřejné adresy

// Podstrčený Telegram: zapisuje zprávy, umí vrátit chybu.
const sent = [];
let tgFail = null;
const tgFetch = async (url, init) => {
  if (!/^https:\/\/api\.telegram\.org\/bot123:test-token\/sendMessage$/.test(String(url))) throw new Error(`špatná adresa ${url}`);
  if (tgFail) return new Response(JSON.stringify({ ok: false, description: tgFail }), { status: 401 });
  sent.push(JSON.parse(init.body));
  return new Response('{"ok":true}', { status: 200 });
};
// Veřejné adresy bez sítě
let publicDown = new Set();
const fakeCheck = async () => hs.PUBLIC_CHECKS.map((c) => {
  const down = publicDown.has(c.name);
  return { name: c.name, url: c.url, ok: !down, status: down ? 530 : 200, ms: 120, detail: down ? 'tunel je dole (Cloudflare 1033)' : '' };
});
const cron = (e = env) => runCron(e, clock.now, { fetch: tgFetch, checkPublic: fakeCheck });

const tokens = {};
const report = (host, extra = {}) => ({
  v: 1, agent: hs.AGENT_VERSION, host,
  system: { os: 'Debian 13', uptime_s: 100000, load: [0.1, 0.1, 0.1], cpus: 4, mem: { total: 8e9, available: 6e9 }, temp_c: 40, root_ro: false },
  services: [{ type: 'docker', name: 'pihole', state: 'running' }],
  filesystems: [{ mount: '/', fs: 'ext4', size: 100e9, used: 20e9 }],
  ...extra,
});
const send = async (id, rep) => body(await reportApi.onRequestPost({
  request: req('/api/servery/report', { method: 'POST', headers: { Authorization: `Bearer ${tokens[id]}` }, body: JSON.stringify(rep) }), env,
}));
const step = (ms = 5 * MIN) => clock.advance(ms);
// 5 min a oba stroje pošlou report (ať mezitím nevypadnou do offline).
const tick = async (pi = report('piserver'), nc = report('nextcloud')) => {
  step();
  assert.equal((await send('piserver', pi)).status, 200);
  assert.equal((await send('nextcloud', nc)).status, 200);
};

test('příprava: dva stroje s reportem', async () => {
  for (const id of ['piserver', 'nextcloud']) {
    const b = await body(await hostsApi.onRequestPost({ request: req('/x', { method: 'POST', body: JSON.stringify({ id }) }), env, data: admin }));
    tokens[id] = b.json.token;
    assert.equal((await send(id, report(id))).status, 200);
  }
  assert.equal(typeof worker.scheduled, 'function');
});

test('cron bez událostí nic neposílá a zapíše svůj stav', async () => {
  const r = await cron();
  assert.equal(r.messages, 0);
  assert.equal(sent.length, 0);
  const st = JSON.parse(one(`SELECT value FROM hs_meta WHERE key = 'cron'`).value);
  assert.equal(st.last_run, new Date(clock.now).toISOString());
  assert.equal(st.configured, true);
  assert.equal(st.error, null);
});

test('urgentní vznik hned, varování souhrnně v jedné zprávě, info ne', async () => {
  const bad = report('piserver', {
    services: [{ type: 'docker', name: 'pihole', state: 'exited', exit_code: 1 }],
    filesystems: [{ mount: '/', fs: 'ext4', size: 100e9, used: 85e9 }],
    system: { ...report('piserver').system, uptime_s: 100300, temp_c: 84 },
  });
  await tick(bad);
  // restart (info) se neposílá
  await tick(bad, report('nextcloud', { system: { ...report('nextcloud').system, uptime_s: 60 } }));
  const r = await cron();
  assert.equal(r.messages, 2, JSON.stringify(r));
  assert.equal(sent.length, 2);
  const [urgent, warn] = sent;
  assert.equal(urgent.chat_id, '42');
  assert.equal(urgent.parse_mode, 'HTML');
  assert.match(urgent.text, /🚨 <b>piserver<\/b>: Kontejner pihole neběží \(exited, exit 1\)/);
  assert.match(urgent.text, /<code>docker logs --tail 50 pihole<\/code>/, 'rada s příkazem jako <code>');
  assert.match(urgent.text, /mmaly\.cz\/private\/servery/);
  assert.match(warn.text, /Varování \(2\)/);
  assert.match(warn.text, /CPU má 84 °C/);
  assert.match(warn.text, /\/ je plný z 85 %/);
  assert.equal(one(`SELECT COUNT(*) n FROM hs_events WHERE notified = 0`).n, 0, 'všechno vyřízené');
  assert.equal(one(`SELECT notified FROM hs_events WHERE kind = 'reboot'`).notified, NOTIFIED.skipped);
  assert.ok(all(`SELECT notified FROM hs_events WHERE kind = 'raised'`).every((e) => e.notified === NOTIFIED.sent));
});

test('vyřešení: urgentní ano („vyřešeno po"), varování ne', async () => {
  sent.length = 0;
  await tick();
  await tick();
  await cron();
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /✅ <b>piserver<\/b>: Vyřešeno po \d+ min: Kontejner pihole neběží/);
  assert.doesNotMatch(sent[0].text, /CPU|plný/);
});

test('ztlumené varování se neposílá', async () => {
  sent.length = 0;
  sqlite.prepare(`INSERT INTO hs_acks (key, until, note, created_at) VALUES ('piserver:svc:docker:pihole', NULL, 'údržba', ?)`).run(new Date(clock.now).toISOString());
  const bad = report('piserver', { services: [{ type: 'docker', name: 'pihole', state: 'exited' }] });
  await tick(bad);
  await tick(bad);
  await cron();
  assert.equal(sent.length, 0);
  assert.equal(one(`SELECT notified FROM hs_events WHERE kind = 'raised' ORDER BY id DESC LIMIT 1`).notified, NOTIFIED.skipped);
  await tick();
  await tick();
  await cron();
  assert.equal(sent.length, 0, 'ani jeho vyřešení');
  sqlite.exec(`DELETE FROM hs_acks`);
});

test('stroj mlčí > 15 min → offline (jednou), znovu online → vyřešeno', async () => {
  sent.length = 0;
  step(16 * MIN); // oba stroje mlčí
  await cron();
  const off = all(`SELECT host_id, severity, notified FROM hs_events WHERE kind = 'offline' ORDER BY host_id`);
  assert.deepEqual(off.map((e) => e.host_id), ['nextcloud', 'piserver']);
  assert.ok(off.every((e) => e.severity === 'danger' && e.notified === NOTIFIED.sent));
  assert.equal(sent.length, 1, 'oba výpadky v jedné zprávě');
  assert.match(sent[0].text, /<b>nextcloud<\/b>: Stroj mlčí 16 min/);
  assert.match(sent[0].text, /<b>piserver<\/b>: Stroj mlčí 16 min/);

  step();
  await cron();
  assert.equal(all(`SELECT id FROM hs_events WHERE kind = 'offline'`).length, 2, 'stejný výpadek se nezapisuje znovu');

  sent.length = 0;
  await send('piserver', report('piserver'));
  await send('nextcloud', report('nextcloud'));
  await cron();
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /✅ <b>piserver<\/b>: Znovu se ozval po 21 min/);
  assert.match(sent[0].text, /✅ <b>nextcloud<\/b>: Znovu se ozval/);
});

test('veřejné adresy: výpadek až po 2 bězích, pak vyřešeno', async () => {
  sent.length = 0;
  publicDown = new Set(['vault.mmaly.cz']);
  await tick();
  await cron();
  assert.equal(sent.length, 0, 'jeden běh = jen blik');
  await tick();
  await cron();
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /🚨 <b>zvenku<\/b>: vault\.mmaly\.cz zvenku nefunguje/);
  assert.match(sent[0].text, /Tunel nebo stroj za ním je dole/);
  const ev = one(`SELECT host_id, key FROM hs_events WHERE kind = 'raised' ORDER BY id DESC LIMIT 1`);
  assert.deepEqual({ ...ev }, { host_id: '', key: 'public:vault.mmaly.cz' });

  publicDown = new Set();
  await tick();
  await cron();
  await tick();
  await cron();
  assert.equal(sent.length, 2);
  assert.match(sent[1].text, /✅ <b>zvenku<\/b>: Vyřešeno po 1\d min: vault\.mmaly\.cz/);
});

test('testovací zpráva ze stránky odejde vždycky a stránka uvidí, že odešla', async () => {
  sent.length = 0;
  const b = await body(await notifyApi.onRequestPost({ env, data: admin }));
  await tick();
  await cron();
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /Testovací zpráva/);
  const g = await body(await indexApi.onRequestGet({ request: req('/api/servery'), env: { DB }, data: admin }));
  assert.equal(g.json.notify.test.id, b.json.id);
  assert.equal(g.json.notify.test.notified, NOTIFIED.sent);
  assert.equal(g.json.notify.cron.last_sent_at, new Date(clock.now).toISOString());
});

test('chyba Telegramu: událost čeká na další běh, chyba je vidět; bez secrets po hodině propadne', async () => {
  sent.length = 0;
  tgFail = 'Unauthorized';
  await notifyApi.onRequestPost({ env, data: admin });
  await tick();
  const r = await cron();
  assert.match(r.error, /Telegram vrátil 401: Unauthorized/);
  assert.doesNotMatch(r.error, /test-token/, 'token se do chyby nedostane');
  assert.equal(one(`SELECT notified FROM hs_events WHERE kind = 'test' ORDER BY id DESC LIMIT 1`).notified, NOTIFIED.pending);
  tgFail = null;
  await tick();
  await cron();
  assert.equal(sent.length, 1, 'další běh to zkusí znovu');

  // bez secrets: chyba ve stavu, nic se neodešle, po hodině propadne
  await notifyApi.onRequestPost({ env, data: admin });
  const r2 = await cron({ DB });
  assert.match(r2.error, /Chybí secrets TG_BOT_TOKEN nebo TG_CHAT_ID/);
  assert.equal(r2.configured, false);
  step(61 * MIN);
  await tick();
  await cron({ DB });
  assert.equal(one(`SELECT notified FROM hs_events WHERE kind = 'test' ORDER BY id DESC LIMIT 1`).notified, NOTIFIED.expired);
  assert.equal(sent.length, 1);
});

test('pravidla a formát zprávy (čisté funkce)', () => {
  const now = Date.parse('2026-11-29T10:00:00Z');
  const ts = new Date(now - MIN).toISOString();
  const e = (id, kind, severity, extra = {}) => ({ id, host_id: 'h', ts, kind, key: `k${id}`, severity, message: `m${id}`, ...extra });
  const plan = planNotifications([
    e(1, 'raised', 'danger'), e(2, 'raised', 'warning'), e(3, 'raised', 'info'), e(4, 'cleared', 'warning'),
    e(5, 'cleared', 'danger'), e(6, 'offline', 'warning'), e(7, 'online', 'info'), e(8, 'moved', 'info'),
    e(9, 'raised', 'danger', { ts: new Date(now - 2 * HOUR).toISOString() }), e(10, 'raised', 'danger', { key: 'muted' }),
    e(11, 'test', 'info'),
  ], new Set(['h:muted']), now);
  assert.deepEqual(plan.urgent.map((x) => x.id), [1, 5]);
  assert.deepEqual(plan.warn.map((x) => x.id), [2, 6]);
  assert.deepEqual(plan.test.map((x) => x.id), [11]);
  assert.deepEqual(plan.skipped, [3, 4, 7, 8, 10]);
  assert.deepEqual(plan.expired, [9]);

  const msgs = buildMessages({ urgent: [e(1, 'raised', 'danger', { host_id: '<b>', message: 'a & b <script>' })], warn: [], test: [] }, new Map(), 'https://mmaly.cz');
  assert.match(msgs[0].text, /&lt;b&gt;/);
  assert.match(msgs[0].text, /a &amp; b &lt;script&gt;/);
  const long = buildMessages({ urgent: [], warn: Array.from({ length: 200 }, (_, i) => e(i, 'raised', 'warning', { message: 'x'.repeat(100) })), test: [] }, new Map(), 'https://mmaly.cz');
  assert.ok(long[0].text.length < 4096);
  assert.equal(long[0].ids.length, 200);
});
