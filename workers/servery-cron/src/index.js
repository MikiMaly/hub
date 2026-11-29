/**
 * servery-cron: hlídání strojů i bez otevřené stránky a notifikace přes Telegram.
 *
 * Samostatný Worker s cronem každých 5 minut a vazbou na stejnou D1 jako hub
 * (Pages Functions cron nemají). Každý běh:
 *   1. stroj bez reportu déle než 15 min (a nevyřazený) → událost `offline`
 *      (`online` zapíše report.js, až se stroj zase ozve),
 *   2. kontrola veřejných adres (stejný seznam jako na stránce) → raised/cleared
 *      se stejnou ochranou proti blikání jako u reportů (2 běhy po sobě),
 *   3. události s notified = 0 pošle přes Telegram Bot API a označí je.
 *
 * Pravidla posílání (návrh, sekce Notifikace přes Telegram):
 *   - urgentní (danger): vznik i vyřešení, hned, všechny z jednoho běhu v jedné zprávě,
 *   - varování (warning): jen vznik, všechna z jednoho běhu v jedné zprávě,
 *   - info se neposílá, ztlumené (hs_acks) taky ne,
 *   - test ze stránky („Poslat testovací zprávu") vždycky.
 * Zpráva obsahuje jen stroj, titulek, radu a odkaz na stránku, žádné adresy
 * z domácí sítě ani detaily z reportu.
 *
 * notified: 0 čeká, 1 odesláno, 2 neposílá se podle pravidel, 3 prošlé (starší
 * než hodina, např. když Worker ještě neběžel nebo Telegram dlouho nešel).
 *
 * Secrets (jen tady, do Pages se nedávají): TG_BOT_TOKEN, TG_CHAT_ID.
 */
import {
  ackKey, checkPublic, ensureHsSchema, eventStmt, getMeta, loadAcks, loadHosts, publicAlerts, setMetaStmt,
  trackAlerts, withSince,
} from '../../../functions/_homeserver.js';

export const NOTIFIED = { pending: 0, sent: 1, skipped: 2, expired: 3 };
const EXPIRE_MS = 60 * 60000;
const MAX_LEN = 3800; // Telegram bere max. 4096 znaků

export default {
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(runCron(env));
  },
};

/** Jeden běh cronu. deps.fetch jde v testech podstrčit. Vrátí souhrn běhu. */
export async function runCron(env, nowMs = Date.now(), deps = {}) {
  const doFetch = deps.fetch || fetch;
  const check = deps.checkPublic || checkPublic;
  await ensureHsSchema(env);
  const stmts = [];

  // 1. Stroje, které mlčí -------------------------------------------------------
  const hosts = await loadHosts(env, nowMs);
  for (const h of hosts) {
    const a = h.alerts.find((x) => x.key === 'agent:offline' || x.key === 'agent:silent');
    if (!a) continue;
    const seen = await env.DB.prepare(
      `SELECT id FROM hs_events WHERE host_id = ? AND kind = 'offline' AND ts >= ? LIMIT 1`
    ).bind(h.id, h.last_seen_at).first();
    if (!seen) {
      stmts.push(eventStmt(env, { host_id: h.id, ts: new Date(nowMs).toISOString(), kind: 'offline', key: a.key, severity: a.severity, message: a.title }));
    }
  }

  // 2. Veřejné adresy ----------------------------------------------------------
  const prevPublic = (await getMeta(env, 'public')) || [];
  const results = await check();
  const tracked = trackAlerts(prevPublic, withSince(publicAlerts(results), prevPublic, nowMs), nowMs, '');
  for (const e of tracked.events) stmts.push(eventStmt(env, e));
  stmts.push(setMetaStmt(env, 'public', tracked.alerts, nowMs));
  await env.DB.batch(stmts);

  // 3. Notifikace --------------------------------------------------------------
  const { results: pending } = await env.DB.prepare(
    `SELECT id, host_id, ts, kind, key, severity, message FROM hs_events WHERE notified = 0 ORDER BY id LIMIT 200`
  ).all();
  const acks = new Set((await loadAcks(env, nowMs)).map((a) => a.key));
  // Rada k události z aktuálního varování (události rady neukládají).
  const hints = new Map();
  for (const h of hosts) for (const a of h.alerts) if (a.hint) hints.set(ackKey(h.id, a.key), a.hint);
  for (const a of tracked.alerts) if (a.hint) hints.set(ackKey('', a.key), a.hint);

  const plan = planNotifications(pending, acks, nowMs);
  const base = (env.HUB_URL || 'https://mmaly.cz').replace(/\/$/, '');
  const messages = buildMessages(plan, hints, base);

  const prevCron = (await getMeta(env, 'cron')) || {};
  const status = {
    last_run: new Date(nowMs).toISOString(),
    configured: !!(env.TG_BOT_TOKEN && env.TG_CHAT_ID),
    sent: 0,
    last_sent_at: prevCron.last_sent_at || null,
    error: null,
  };
  const fin = [];
  // D1 bere nejvýš 100 parametrů na dotaz, id se proto značí po dávkách.
  const mark = (ids, v) => {
    for (let i = 0; i < ids.length; i += 90) {
      const part = ids.slice(i, i + 90);
      fin.push(env.DB.prepare(`UPDATE hs_events SET notified = ? WHERE id IN (${part.map(() => '?').join(',')})`).bind(v, ...part));
    }
  };
  mark(plan.skipped, NOTIFIED.skipped);
  mark(plan.expired, NOTIFIED.expired);

  if (messages.length && !status.configured) {
    status.error = 'Chybí secrets TG_BOT_TOKEN nebo TG_CHAT_ID ve Workeru servery-cron.';
  } else {
    for (const m of messages) {
      const err = await sendTelegram(env, m.text, doFetch);
      if (err) {
        status.error = err; // zbytek zkusí příští běh, po hodině událost propadne
        break;
      }
      mark(m.ids, NOTIFIED.sent);
      status.sent += 1;
      status.last_sent_at = status.last_run;
    }
  }
  if (status.error) status.error_at = status.last_run;

  fin.push(setMetaStmt(env, 'cron', status, nowMs));
  await env.DB.batch(fin);
  return { ...status, pending: pending.length, messages: messages.length };
}

/**
 * Rozdělí neodeslané události podle pravidel: urgent (danger vznik i vyřešení),
 * warn (warning jen vznik), test, skipped (neposílá se), expired (prošlé).
 */
export function planNotifications(events, ackedKeys, nowMs = Date.now()) {
  const plan = { urgent: [], warn: [], test: [], skipped: [], expired: [] };
  for (const e of events) {
    if (nowMs - Date.parse(e.ts) > EXPIRE_MS) plan.expired.push(e.id);
    else if (e.kind === 'test') plan.test.push(e);
    else if (ackedKeys.has(ackKey(e.host_id, e.key))) plan.skipped.push(e.id);
    else if (e.severity === 'danger' && ['raised', 'offline', 'cleared', 'online'].includes(e.kind)) plan.urgent.push(e);
    else if (e.severity === 'warning' && (e.kind === 'raised' || e.kind === 'offline')) plan.warn.push(e);
    else plan.skipped.push(e.id);
  }
  return plan;
}

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
// Rady píšou příkazy v `backticks`, v Telegramu z nich bude <code>.
const fmt = (s) => esc(s).replace(/`([^`]+)`/g, '<code>$1</code>');
const who = (e) => `<b>${esc(e.host_id || 'zvenku')}</b>`;

function line(e, hints) {
  const resolved = e.kind === 'cleared' || e.kind === 'online';
  const hint = resolved ? '' : hints.get(ackKey(e.host_id, e.key));
  return `${resolved ? '✅' : e.severity === 'danger' ? '🚨' : '⚠️'} ${who(e)}: ${fmt(e.message)}${hint ? `\n<i>${fmt(hint)}</i>` : ''}`;
}

/** Spojí řádky do limitu zprávy. Řeže jen mezi řádky, ať se nerozbije HTML. */
function join(lines, sep) {
  let text = '';
  for (let i = 0; i < lines.length; i++) {
    const next = (text ? sep : '') + lines[i];
    if (text.length + next.length > MAX_LEN) return `${text}${sep}… a ${lines.length - i} dalších`;
    text += next;
  }
  return text;
}

/** Zprávy k odeslání: [{ text, ids }]. Urgentní zvlášť, varování souhrnně, test sám. */
export function buildMessages(plan, hints, base) {
  const link = `\n\n<a href="${base}/private/servery">${esc(base.replace(/^https?:\/\//, ''))}/private/servery</a>`;
  const out = [];
  if (plan.urgent.length) {
    out.push({ text: join(plan.urgent.map((e) => line(e, hints)), '\n\n') + link, ids: plan.urgent.map((e) => e.id) });
  }
  if (plan.warn.length) {
    const text = plan.warn.length > 1
      ? `⚠️ <b>Varování (${plan.warn.length})</b>\n\n${join(plan.warn.map((e) => line(e, hints).replace(/^⚠️ /, '• ')), '\n')}`
      : line(plan.warn[0], hints);
    out.push({ text: text + link, ids: plan.warn.map((e) => e.id) });
  }
  if (plan.test.length) {
    out.push({ text: `🧪 Testovací zpráva ze stránky Servery. Notifikace fungují.${link}`, ids: plan.test.map((e) => e.id) });
  }
  return out;
}

/** Pošle zprávu, vrátí null, nebo text chyby (bez tokenu). */
async function sendTelegram(env, text, doFetch) {
  try {
    const r = await doFetch(`https://api.telegram.org/bot${env.TG_BOT_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: env.TG_CHAT_ID, text, parse_mode: 'HTML', disable_web_page_preview: true }),
      signal: AbortSignal.timeout(10000),
    });
    if (r.ok) return null;
    const body = await r.json().catch(() => ({}));
    return `Telegram vrátil ${r.status}${body.description ? `: ${String(body.description).slice(0, 160)}` : ''}`;
  } catch (e) {
    return `Telegram nedostupný (${e.name === 'TimeoutError' ? 'timeout' : 'chyba sítě'})`;
  }
}
