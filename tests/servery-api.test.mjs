// Modul Servery, fáze 1 a 2: API proti skutečnému SQLite (node:sqlite) s D1 shimem.
// Spuštění: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeD1, makeClock, fakePublicFetch, req, body } from './_d1.mjs';

import * as mw from '../functions/_middleware.js';
import * as hs from '../functions/_homeserver.js';
import * as hostsApi from '../functions/api/servery/hosts/index.js';
import * as reportApi from '../functions/api/servery/report.js';
import * as indexApi from '../functions/api/servery/index.js';
import * as eventsApi from '../functions/api/servery/events.js';
import * as acksApi from '../functions/api/servery/acks.js';
import * as notifyApi from '../functions/api/servery/notify-test.js';
import * as hookApi from '../functions/api/servery/notify.js';
import { planNotifications } from '../workers/servery-cron/src/index.js';

const { sqlite, DB } = makeD1();
const env = { DB, HUB_PASSWORD: 'test' };
const admin = { user: { id: 1, role: 'admin', modules: [] } };
const user = { user: { id: 2, role: 'user', modules: [] } };
const HOUR = 36e5;
const MIN = 60000;
// Začátek hodiny + 1 min, ať se v testu ví, kdy začíná nová hodina.
const clock = makeClock(Math.floor(Date.now() / HOUR) * HOUR + MIN);
globalThis.fetch = fakePublicFetch();

const q = (sql, ...a) => sqlite.prepare(sql).all(...a);
const one = (sql, ...a) => sqlite.prepare(sql).get(...a);
const events = (host, kind) => q(`SELECT * FROM hs_events WHERE host_id = ? AND kind = ? ORDER BY id`, host, kind);

// Syntetické reporty (žádná skutečná data ze strojů)
function report(host, extra = {}) {
  return {
    v: 1, agent: hs.AGENT_VERSION, host, collected_at: new Date(clock.now).toISOString(),
    system: {
      os: 'Debian GNU/Linux 13 (trixie)', os_id: 'debian', os_version_id: '13', kernel: '6.12.0-test', kernel_latest: '6.12.0-test',
      reboot_required: false, uptime_s: 100000, load: [0.1, 0.1, 0.1], cpus: 4, mem: { total: 8e9, available: 6e9 },
      swap: { total: 0, free: 0 }, temp_c: 45, root_ro: false,
    },
    services: [{ type: 'systemd', name: 'cron', state: 'active', restarts: 0 }],
    filesystems: [{ mount: '/', fs: 'ext4', size: 100e9, used: 20e9, inodes_pct: 2 }],
    updates: { apt: { total: 0, security: 0, lists_age_h: 5, packages: [] } },
    ...extra,
  };
}
const piServices = (names) => names.map((n) => ({ type: 'docker', name: n, state: 'running', restarts: 0, image: `${n}:latest` }));
const PI_ALL = ['homeassistant', 'pihole', 'vaultwarden', 'grafana', 'influxdb', 'garmin-fetch-data', 'pancakeslicer'];

const tokens = {};
const send = async (id, rep, tok = tokens[id]) => body(await reportApi.onRequestPost({
  request: req('/api/servery/report', { method: 'POST', headers: { Authorization: `Bearer ${tok}` }, body: JSON.stringify(rep) }), env,
}));
const get = async (url, data = admin) => body(await indexApi.onRequestGet({ request: req(url), env, data }));
const step = (ms = 5 * MIN) => clock.advance(ms);

test('middleware: report bez session projde, zbytek /api/servery jen pro admina', async () => {
  const next = () => new Response('next');
  let r = await mw.onRequest({ request: req('/api/servery/report', { method: 'POST' }), env, next, data: {} });
  assert.equal(await r.text(), 'next');
  r = await mw.onRequest({ request: req('/api/servery/notify', { method: 'POST' }), env, next, data: {} });
  assert.equal(await r.text(), 'next', 'webhook má vlastní token');
  for (const p of ['/api/servery', '/api/servery/events', '/api/servery/acks', '/api/servery/notify-test', '/api/servery/report/x', '/api/servery/notify/x']) {
    r = await mw.onRequest({ request: req(p), env, next, data: {} });
    assert.equal(r.status, 403, p);
  }
});

test('založení strojů', async () => {
  for (const id of ['dellserver', 'nextcloud', 'piserver', 'docker']) {
    const b = await body(await hostsApi.onRequestPost({ request: req('/x', { method: 'POST', body: JSON.stringify({ id }) }), env, data: admin }));
    assert.equal(b.status, 200);
    tokens[id] = b.json.token;
  }
});

test('první reporty: uloží se, vzniknou hodinové vzorky, žádné události', async () => {
  const dell = report('dellserver', {
    guests: [{ vmid: 101, type: 'qemu', name: 'nextcloud', status: 'running', onboot: true, uptime_s: 5000, last_backup: new Date(clock.now - HOUR).toISOString() }],
    storage: [{ id: 'local-lvm', type: 'lvmthin', total: 1e12, used: 2e11, active: true }],
    zfs: [{ pool: 'ssd', size: 2e12, alloc: 5e11, cap_pct: 25, frag_pct: 1, health: 'ONLINE', errors: { read: 0, write: 0, cksum: 0 }, scrub_end: new Date(clock.now - 864e5).toISOString() }],
  });
  for (const [id, rep] of [['dellserver', dell], ['nextcloud', report('nextcloud')], ['piserver', report('piserver', { services: piServices(PI_ALL) })]]) {
    const b = await send(id, rep);
    assert.equal(b.status, 200, JSON.stringify(b.json));
  }
  const hour = hs.hourOf(clock.now);
  const dellSamples = q(`SELECT metric, value FROM hs_samples WHERE host_id = 'dellserver' AND ts = ?`, hour).map((r) => r.metric).sort();
  assert.deepEqual(dellSamples, ['fs:/:used', 'storage:local-lvm:used', 'temp:cpu', 'zfs:ssd:alloc']);
  assert.equal(one(`SELECT COUNT(*) n FROM hs_events`).n, 0);
  assert.ok(one(`SELECT value FROM hs_meta WHERE key = 'trend:dellserver'`), 'trend se uložil');
});

test('vzorky nejvýš 1× za hodinu na metriku', async () => {
  step();
  await send('nextcloud', report('nextcloud', { filesystems: [{ mount: '/', fs: 'ext4', size: 100e9, used: 21e9 }] }));
  assert.equal(one(`SELECT COUNT(*) n FROM hs_samples WHERE host_id = 'nextcloud'`).n, 2, 'v téže hodině nic nového');
  const v = one(`SELECT value FROM hs_samples WHERE host_id = 'nextcloud' AND metric = 'fs:/:used'`).value;
  assert.equal(v, 20e9, 'platí první vzorek hodiny');
});

test('ochrana proti blikání: raised až po 2 reportech, cleared až po 2 reportech bez varování', async () => {
  const down = report('piserver', { services: piServices(PI_ALL).map((s) => (s.name === 'grafana' ? { ...s, state: 'exited', exit_code: 1 } : s)) });
  const ok = report('piserver', { services: piServices(PI_ALL) });

  await send('piserver', down);
  assert.equal(events('piserver', 'raised').length, 0, 'jeden report = jen na stránce');
  let g = await get('/api/servery');
  assert.ok(g.json.alerts.some((a) => a.key === 'svc:docker:grafana' && a.severity === 'danger'), 'na stránce hned');

  step();
  await send('piserver', down);
  const raised = events('piserver', 'raised');
  assert.equal(raised.length, 1);
  assert.equal(raised[0].key, 'svc:docker:grafana');
  assert.equal(raised[0].severity, 'danger');
  assert.equal(raised[0].notified, 0);

  step();
  await send('piserver', down);
  assert.equal(events('piserver', 'raised').length, 1, 'trvající varování se nezapisuje znovu');

  step();
  await send('piserver', ok);
  assert.equal(events('piserver', 'cleared').length, 0, 'jeden dobrý report ještě není vyřešeno');
  g = await get('/api/servery');
  assert.ok(!g.json.alerts.some((a) => a.key === 'svc:docker:grafana'), 'na stránce zmizí hned');

  step();
  await send('piserver', down); // blik: vrátí se, nic nového
  assert.equal(events('piserver', 'raised').length, 1);
  step();
  await send('piserver', ok);
  step();
  await send('piserver', ok);
  const cleared = events('piserver', 'cleared');
  assert.equal(cleared.length, 1);
  assert.equal(cleared[0].severity, 'danger');
  assert.match(cleared[0].message, /^Vyřešeno po \d+ min: Kontejner grafana neběží/);
});

test('výjimky: root jen pro čtení hned, nové chyby PCIe hned a bez „vyřešeno"', async () => {
  const base = report('dellserver', { nvme: [{ dev: 'nvme0', state: 'live', aer_correctable: 0, aer_fatal: 0 }], cmdline_nvme_fix: true });
  step();
  await send('dellserver', base);
  step();
  await send('dellserver', { ...base, system: { ...base.system, root_ro: true }, nvme: [{ dev: 'nvme0', state: 'live', aer_correctable: 12, aer_fatal: 0 }] });
  const keys = events('dellserver', 'raised').map((e) => e.key);
  assert.ok(keys.includes('sys:root_ro'));
  assert.ok(keys.includes('nvme:nvme0:aer'));
  step();
  await send('dellserver', { ...base, nvme: [{ dev: 'nvme0', state: 'live', aer_correctable: 12, aer_fatal: 0 }] });
  step();
  await send('dellserver', { ...base, nvme: [{ dev: 'nvme0', state: 'live', aer_correctable: 12, aer_fatal: 0 }] });
  const cleared = events('dellserver', 'cleared').map((e) => e.key);
  assert.ok(cleared.includes('sys:root_ro'));
  assert.ok(!cleared.includes('nvme:nvme0:aer'), 'přírůstek se nevyřešuje');
});

test('zhoršení varování → urgentní se zapíše znovu', async () => {
  const fs = (used) => report('nextcloud', { filesystems: [{ mount: '/', fs: 'ext4', size: 100e9, used }] });
  for (const used of [85e9, 85e9]) {
    step();
    await send('nextcloud', fs(used));
  }
  let r = events('nextcloud', 'raised').filter((e) => e.key === 'fs:/');
  assert.deepEqual(r.map((e) => e.severity), ['warning']);
  step();
  await send('nextcloud', fs(95e9));
  assert.equal(events('nextcloud', 'raised').filter((e) => e.key === 'fs:/').length, 1, 'zhoršení čeká na druhý report');
  step();
  await send('nextcloud', fs(95e9));
  r = events('nextcloud', 'raised').filter((e) => e.key === 'fs:/');
  assert.deepEqual(r.map((e) => e.severity), ['warning', 'danger']);
  for (let i = 0; i < 2; i++) {
    step();
    await send('nextcloud', fs(21e9));
  }
});

test('restart stroje a znovu online po výpadku', async () => {
  const rep = report('nextcloud');
  step();
  await send('nextcloud', { ...rep, system: { ...rep.system, uptime_s: 120 } });
  const reboot = events('nextcloud', 'reboot');
  assert.equal(reboot.length, 1, JSON.stringify(reboot));
  assert.match(reboot[0].message, /restartoval/);

  // 40 min ticho, cron mezitím zapsal offline (urgentní)
  const lastSeen = one(`SELECT last_seen_at FROM hs_hosts WHERE id = 'nextcloud'`).last_seen_at;
  step(40 * MIN);
  sqlite.prepare(`INSERT INTO hs_events (host_id, ts, kind, key, severity, message) VALUES ('nextcloud', ?, 'offline', 'agent:offline', 'danger', 'Stroj mlčí 16 min')`)
    .run(new Date(Date.parse(lastSeen) + 16 * MIN).toISOString());
  await send('nextcloud', { ...rep, system: { ...rep.system, uptime_s: 3000 } });
  // (dřív v testech nextcloud mlčel, zatím co posílal jen piserver: to je „online" bez výpadku z cronu = info)
  const online = events('nextcloud', 'online');
  assert.ok(online.slice(0, -1).every((e) => e.severity === 'info'));
  const last = online.at(-1);
  assert.equal(last.severity, 'danger', 'převezme závažnost výpadku z cronu');
  assert.equal(last.key, 'agent:offline');
  assert.match(last.message, /Znovu se ozval po 40 min/);
});

test('přesun služby z Pi: událost moved, štítek u služby, panel Přesun z Pi', async () => {
  // vaultwarden naběhne v Docker VM, na Pi ještě běží → „běží na obou"
  step();
  await send('docker', report('docker', { services: piServices(['vaultwarden']) }));
  let g = await get('/api/servery');
  const item = (k) => g.json.migration.items.find((i) => i.key === k);
  assert.equal(item('docker:vaultwarden').state, 'both');
  assert.equal(item('docker:grafana').state, 'pi');
  assert.equal(item('docker:pihole').state, 'pi');

  // na Pi zmizí → přesun, ne výpadek
  await send('piserver', report('piserver', { services: piServices(PI_ALL.filter((n) => n !== 'vaultwarden')) }));
  const moved = events('docker', 'moved');
  assert.equal(moved.length, 1);
  assert.equal(moved[0].key, 'svc:docker:vaultwarden');
  assert.match(moved[0].message, /docker:vaultwarden: přesun piserver → docker/);
  g = await get('/api/servery');
  assert.equal(item('docker:vaultwarden').state, 'done');
  assert.deepEqual(item('docker:vaultwarden').where, ['docker']);
  assert.equal(g.json.hosts.find((h) => h.id === 'docker').moved_in['docker:vaultwarden'], 'piserver');
  assert.ok(!g.json.alerts.some((a) => a.key.startsWith('svcgone:')), 'žádné „služba zmizela"');

  // Opačné pořadí: grafana nejdřív zmizí z Pi (svcgone), pak naběhne v Docker VM
  step();
  await send('piserver', report('piserver', { services: piServices(['homeassistant', 'pihole', 'influxdb', 'garmin-fetch-data', 'pancakeslicer']) }));
  g = await get('/api/servery');
  assert.ok(g.json.alerts.some((a) => a.key === 'svcgone:docker:grafana'));
  step();
  await send('docker', report('docker', { services: piServices(['vaultwarden', 'grafana']) }));
  assert.ok(events('docker', 'moved').some((e) => e.key === 'svc:docker:grafana'));

  // Pi-hole zůstává na Pi jako záložní DNS: hotovo, jakmile běží i jinde
  step();
  await send('dellserver', report('dellserver', { services: [{ type: 'systemd', name: 'pveproxy', state: 'active' }], guests: [{ vmid: 103, type: 'lxc', name: 'pihole', status: 'running', onboot: true, last_backup: new Date(clock.now).toISOString() }] }));
  g = await get('/api/servery');
  assert.equal(item('docker:pihole').state, 'done');
  assert.equal(item('docker:pihole').keep, true);
});

test('odhad zaplnění: lineární trend za 14 dní, jen při ≥ 3 dnech dat a růstu', async () => {
  const total = 100e9;
  // 5 dní historie: / roste o 2 GB denně z 60 GB
  const ins = sqlite.prepare(`INSERT OR REPLACE INTO hs_samples (host_id, ts, metric, value) VALUES ('docker', ?, ?, ?)`);
  const start = Date.parse(hs.hourOf(clock.now)) - 5 * 864e5;
  for (let t = start; t <= Date.parse(hs.hourOf(clock.now)); t += HOUR) {
    ins.run(new Date(t).toISOString(), 'fs:/:used', 60e9 + ((t - start) / 864e5) * 2e9);
    ins.run(new Date(t).toISOString(), 'fs:/srv:used', 50e9 - ((t - start) / 864e5) * 1e9); // klesá
  }
  step(HOUR); // nová hodina → přepočet trendu
  const rep = report('docker', {
    services: piServices(['vaultwarden', 'grafana']),
    filesystems: [{ mount: '/', fs: 'ext4', size: total, used: 70e9 }, { mount: '/srv', fs: 'ext4', size: total, used: 45e9 }],
  });
  await send('docker', rep);
  const g = await get('/api/servery');
  const tr = g.json.hosts.find((h) => h.id === 'docker').trend;
  const days = tr.disks['fs:/:used'].fill_days;
  assert.ok(days > 14 && days < 16, `zbývá ~15 dní, je ${days}`);
  assert.equal(tr.disks['fs:/srv:used'].fill_days, null, 'klesající obsazení bez odhadu');
  assert.equal(tr.disks['fs:/:used'].spark.length, 84);
  assert.ok(tr.disks['fs:/:used'].spark.filter((x) => x !== null).length >= 29);
  const fill = g.json.alerts.find((a) => a.host === 'docker' && a.key === 'fill:fs:/:used');
  assert.equal(fill?.severity, 'warning');
  assert.match(fill.title, /bude plný za ~2 týdny/);

  // < 7 dní → urgentní
  const fast = hs.evaluate(hs.sanitizeReport({ ...rep, filesystems: [{ mount: '/', fs: 'ext4', size: total, used: 90e9 }] }), null, [], new Set(), clock.now,
    { disks: { 'fs:/:used': { span_h: 120, slope: 2e9 } } });
  assert.equal(fast.find((a) => a.key === 'fill:fs:/:used')?.severity, 'danger');
  // < 3 dny dat → bez odhadu
  const young = hs.evaluate(hs.sanitizeReport(rep), null, [], new Set(), clock.now, { disks: { 'fs:/:used': { span_h: 48, slope: 5e10 } } });
  assert.ok(!young.some((a) => a.key.startsWith('fill:')));
  // teplota za 24 h
  assert.equal(g.json.hosts.find((h) => h.id === 'dellserver').trend.temp.length, 24);
});

test('aboutDays: zaokrouhlené české tvary', () => {
  assert.equal(hs.aboutDays(0.5), 'do 24 h');
  assert.equal(hs.aboutDays(1), 'za ~1 den');
  assert.equal(hs.aboutDays(3), 'za ~3 dny');
  assert.equal(hs.aboutDays(6), 'za ~6 dní');
  assert.equal(hs.aboutDays(21), 'za ~3 týdny');
  assert.equal(hs.aboutDays(90), 'za ~3 měsíce');
  assert.equal(hs.aboutDays(500), 'za víc než rok');
});

test('Historie: GET /api/servery/events stránkovaně, filtr na stroj, jen admin', async () => {
  const ev = async (qs, data = admin) => body(await eventsApi.onRequestGet({ request: req(`/api/servery/events${qs}`), env, data }));
  assert.equal((await ev('', user)).status, 403);
  assert.equal((await ev('?host=BAD!')).status, 400);
  const total = one(`SELECT COUNT(*) n FROM hs_events`).n;
  assert.ok(total >= 8, `událostí ${total}`);
  const p1 = await ev('?limit=3');
  assert.equal(p1.json.events.length, 3);
  assert.ok(p1.json.events[0].id > p1.json.events[2].id, 'nejnovější první');
  const p2 = await ev(`?limit=3&before=${p1.json.next}`);
  assert.ok(p2.json.events[0].id < p1.json.events[2].id);
  const all = [];
  let next = null;
  do {
    const p = await ev(`?limit=4${next ? `&before=${next}` : ''}`);
    all.push(...p.json.events);
    next = p.json.next;
  } while (next);
  assert.equal(all.length, total, 'stránky pokryjí všechno bez duplicit');
  const pi = await ev('?host=piserver');
  assert.ok(pi.json.events.length > 0 && pi.json.events.every((e) => e.host_id === 'piserver'));
});

test('ztlumení: POST/DELETE /api/servery/acks, ztlumené se nepočítá do Pozor ani do souhrnu', async () => {
  const ack = async (b, data = admin) => body(await acksApi.onRequestPost({ request: req('/x', { method: 'POST', body: JSON.stringify(b) }), env, data }));
  const unack = async (qs) => body(await acksApi.onRequestDelete({ request: req(`/api/servery/acks${qs}`), env, data: admin }));
  assert.equal((await ack({ host: 'docker', key: 'x' }, user)).status, 403);
  assert.equal((await ack({ host: 'Bad Host', key: 'x' })).status, 400);
  assert.equal((await ack({ host: 'docker', key: '' })).status, 400);
  assert.equal((await ack({ host: 'docker', key: 'x', days: 0 })).status, 400);

  let s = await get('/api/servery?summary=1');
  const before = s.json.warning;
  assert.ok(before >= 1);
  const a = await ack({ host: 'docker', key: 'fill:fs:/:used', days: 7, note: 'vím, uklidím' });
  assert.equal(a.status, 200);
  assert.ok(Date.parse(a.json.until) > clock.now + 6 * 864e5);
  s = await get('/api/servery?summary=1');
  assert.equal(s.json.warning, before - 1);
  const g = await get('/api/servery');
  const muted = g.json.alerts.find((x) => x.key === 'fill:fs:/:used');
  assert.equal(muted.muted.note, 'vím, uklidím');
  assert.equal(g.json.acks.length, 1);
  assert.ok(g.json.hosts.find((h) => h.id === 'docker').alerts.find((x) => x.key === 'fill:fs:/:used').muted);

  // natrvalo a zvenku (host '')
  assert.equal((await ack({ host: '', key: 'public:cloud.mmaly.cz' })).json.until, null);
  assert.ok(one(`SELECT key FROM hs_acks WHERE key = ':public:cloud.mmaly.cz'`));

  // prošlé ztlumení neplatí
  sqlite.prepare(`UPDATE hs_acks SET until = ? WHERE key = 'docker:fill:fs:/:used'`).run(new Date(clock.now - MIN).toISOString());
  s = await get('/api/servery?summary=1');
  assert.equal(s.json.warning, before);

  assert.equal((await unack('?host=docker&key=fill:fs:/:used')).status, 200);
  assert.equal((await unack('?host=docker&key=fill:fs:/:used')).status, 404);
});

test('testovací zpráva: zařadí událost test, stránka vidí stav', async () => {
  const b = await body(await notifyApi.onRequestPost({ env, data: admin }));
  assert.equal(b.status, 200);
  const e = one(`SELECT * FROM hs_events WHERE id = ?`, b.json.id);
  assert.equal(e.kind, 'test');
  assert.equal(e.notified, 0);
  const g = await get('/api/servery');
  assert.equal(g.json.notify.test.id, b.json.id);
  assert.equal(g.json.notify.test.notified, 0);
  assert.equal(g.json.notify.cron, null, 'cron zatím neběžel');
  assert.equal((await body(await notifyApi.onRequestPost({ env, data: user }))).status, 403);
  for (let i = 0; i < 2; i++) await notifyApi.onRequestPost({ env, data: admin });
  assert.equal((await notifyApi.onRequestPost({ env, data: admin })).status, 429, 'nejvýš 3 za 10 min');
});

test('úklid: retence vzorků 90 dní, událostí 180 dní, nejvýš 1× za hodinu', async () => {
  const old = (d) => new Date(clock.now - d * 864e5).toISOString();
  sqlite.prepare(`INSERT INTO hs_samples (host_id, ts, metric, value) VALUES ('docker', ?, 'fs:/:used', 1)`).run(old(91));
  sqlite.prepare(`INSERT INTO hs_samples (host_id, ts, metric, value) VALUES ('docker', ?, 'fs:/:used', 1)`).run(old(89));
  sqlite.prepare(`INSERT INTO hs_events (host_id, ts, kind, key, severity, message) VALUES ('docker', ?, 'raised', 'x', 'warning', 'staré')`).run(old(181));
  sqlite.prepare(`INSERT INTO hs_acks (key, until, note, created_at) VALUES ('docker:old', ?, NULL, ?)`).run(old(1), old(8));
  // v téhle hodině už úklid proběhl
  assert.equal(await hs.maintenance(env, clock.now), false);
  assert.equal(one(`SELECT COUNT(*) n FROM hs_samples WHERE ts = ?`, old(91)).n, 1);
  step(HOUR);
  await send('docker', report('docker', { services: piServices(['vaultwarden', 'grafana']) }));
  assert.equal(one(`SELECT COUNT(*) n FROM hs_samples WHERE ts = ?`, old(91 + 1 / 24)).n, 0, 'starší než 90 dní pryč');
  assert.equal(one(`SELECT COUNT(*) n FROM hs_samples WHERE ts = ?`, old(89 + 1 / 24)).n, 1, 'mladší zůstává');
  assert.equal(one(`SELECT COUNT(*) n FROM hs_events WHERE message = 'staré'`).n, 0);
  assert.equal(one(`SELECT COUNT(*) n FROM hs_acks WHERE key = 'docker:old'`).n, 0);
  assert.equal(await hs.maintenance(env, clock.now), false, 'podruhé v téže hodině ne');
});

test('report: rate limit a cizí host pořád platí', async () => {
  step();
  assert.equal((await send('docker', report('docker'))).status, 200);
  assert.equal((await send('docker', report('docker'))).status, 200);
  assert.equal((await send('docker', report('docker'))).status, 429);
  step();
  assert.equal((await send('docker', report('piserver'))).status, 400);
  assert.equal((await send('docker', report('docker'), 'nope')).status, 403);
});

test('dotazy cronu a úklidu jdou přes index (D1 počítá přečtené řádky)', () => {
  const plan = (sql) => q(`EXPLAIN QUERY PLAN ${sql}`).map((r) => r.detail).join(' | ');
  assert.match(plan(`SELECT id FROM hs_events WHERE notified = 0 ORDER BY id LIMIT 200`), /idx_hs_events_pending/);
  assert.match(plan(`DELETE FROM hs_samples WHERE ts < '2026'`), /idx_hs_samples_ts/);
  assert.match(plan(`SELECT metric, ts, value FROM hs_samples WHERE host_id = 'a' AND metric IN ('x', 'y') AND ts >= '2026'`), /PRIMARY KEY|autoindex/);
});

test('Pi: podpětí a teplotní limit jsou zvlášť (get_throttled)', () => {
  const pi = (throttled) => hs.evaluate(hs.sanitizeReport({
    v: 1, agent: hs.AGENT_VERSION, host: 'pi', collected_at: new Date(clock.now).toISOString(),
    system: { uptime_s: 3600, throttled },
  }), null, [], new Set(), clock.now).filter((a) => a.key.startsWith("pi:"));
  const keys = (t) => pi(t).map((a) => `${a.key}/${a.severity}`).sort();

  // 0x80000: jen „teplotní limit od startu“ — žádné podpětí
  const soft = pi({ raw: '0x80000', softtemp_boot: true });
  assert.deepEqual(soft.map((a) => `${a.key}/${a.severity}`), ['pi:hot-boot/info']);
  assert.match(soft[0].title, /kvůli teplotě/);
  assert.ok(!soft.some((a) => /podpětí/.test(a.title)));
  // škrcení teď kvůli teplotě
  assert.deepEqual(keys({ raw: '0xe0008', throttled_now: true, softtemp_now: true, throttled_boot: true, softtemp_boot: true }), ['pi:hot/warning']);
  // podpětí od startu + škrcení: dvě hlášky, škrcení bez „kvůli teplotě“
  const uv = pi({ raw: '0x50000', undervolt_boot: true, throttled_boot: true });
  assert.deepEqual(uv.map((a) => `${a.key}/${a.severity}`).sort(), ['pi:hot-boot/info', 'pi:undervolt-boot/warning']);
  assert.ok(!uv.find((a) => a.key === 'pi:hot-boot').title.includes('teplot'));
  // podpětí teď → danger
  assert.ok(keys({ raw: '0x50005', undervolt_now: true, throttled_now: true, undervolt_boot: true }).includes('pi:undervolt/danger'));
  // vše v pořádku
  assert.deepEqual(keys({ raw: '0x0' }), []);
});

test('oznámení ze stroje (webhook Proxmoxu): token stroje, převod závažnosti, na Telegram jen chyby a varování', async () => {
  const hook = async (payload, tok = tokens.nextcloud) => body(await hookApi.onRequestPost({
    request: req('/api/servery/notify', {
      method: 'POST', headers: { Authorization: `Bearer ${tok}` },
      body: typeof payload === 'string' ? payload : JSON.stringify(payload),
    }), env,
  }));
  const ev = (id) => one(`SELECT * FROM hs_events WHERE id = ?`, id);

  // bez tokenu, cizí token
  assert.equal((await body(await hookApi.onRequestPost({ request: req('/api/servery/notify', { method: 'POST', body: '{}' }), env }))).status, 403);
  assert.equal((await hook({ severity: 'error', title: 'x' }, 'nope')).status, 403);

  // selhaná záloha: error → danger, tělo zkrácené bez oddělovačů
  const fail = await hook({
    severity: 'error', type: 'vzdump', title: 'Proxmox: vzdump backup status (dellserver): backup failed',
    message: 'Details\n=======\nVMID  Name       Status\n101   nextcloud  err\n\nLogs\n====\n' + 'x'.repeat(5000),
  });
  assert.equal(fail.status, 200);
  assert.deepEqual([fail.json.severity, fail.json.telegram], ['danger', true]);
  let e = ev(fail.json.id);
  assert.deepEqual([e.host_id, e.kind, e.key, e.severity, e.notified], ['nextcloud', 'raised', 'notify:vzdump', 'danger', 0]);
  assert.match(e.message, /^Proxmox: vzdump backup status \(dellserver\): backup failed · Details · VMID Name Status · 101 nextcloud err/);
  assert.ok(!e.message.includes('==='), 'oddělovače se vynechají');
  assert.ok(e.message.length <= 300);

  // pošta pro roota (smartd, ZED, cron) má závažnost unknown → varování
  const mail = await hook({ severity: 'unknown', type: 'system-mail', title: 'Proxmox: SMART error detected', message: 'Device: /dev/sda\n' });
  assert.deepEqual([mail.json.severity, ev(mail.json.id).key], ['warning', 'notify:system-mail']);
  const warn = await hook({ severity: 'WARNING', title: 'Replikace se opozdila' });
  assert.deepEqual([warn.json.severity, ev(warn.json.id).key], ['warning', 'notify:general']);

  // úspěšná záloha a dostupné aktualizace: jen historie
  const ok = await hook({ severity: 'info', type: 'vzdump', title: 'Proxmox: backup successful' });
  assert.deepEqual([ok.json.severity, ok.json.telegram], ['info', false]);
  const odd = await hook({ severity: 'cokoli', type: '../Divný Typ!', title: 'x' });
  assert.deepEqual([odd.json.severity, ev(odd.json.id).key], ['info', 'notify:divn-typ']);

  // rozbitý JSON (šablona webhooku) se nezahodí
  const broken = await hook('{"severity":"error","title":"neukončený text\nprvní řádek chyby');
  assert.equal(broken.status, 200);
  e = ev(broken.json.id);
  assert.equal(e.severity, 'warning');
  assert.match(e.message, /neukončený text/);
  assert.equal((await hook({ severity: 'error' })).status, 400, 'bez textu není co oznámit');
  assert.equal((await hook(JSON.stringify({ severity: 'error', title: 'x', message: 'y'.repeat(300 * 1024) }))).status, 413);

  // cron: chyba urgentně, varování souhrnně, info se neposílá
  const rows = [fail, mail, warn, ok, odd].map((b) => ev(b.json.id));
  const plan = planNotifications(rows, new Set(), clock.now);
  assert.deepEqual(plan.urgent.map((x) => x.id), [fail.json.id]);
  assert.deepEqual(plan.warn.map((x) => x.id), [mail.json.id, warn.json.id]);
  assert.deepEqual(plan.skipped, [ok.json.id, odd.json.id]);
  // ztlumení klíče platí i pro oznámení
  assert.deepEqual(planNotifications(rows, new Set(['nextcloud:notify:vzdump']), clock.now).urgent, []);

  // strop 12 za 10 minut na stroj (6 platných + 1 prázdné už proběhlo; příliš velké tělo se nepočítá)
  let last;
  for (let i = 0; i < 6; i++) last = await hook({ severity: 'error', title: `zahlcení ${i}` });
  assert.equal(last.status, 429);
  step(11 * MIN);
  assert.equal((await hook({ severity: 'error', title: 'po okně zase projde' })).status, 200);
});
