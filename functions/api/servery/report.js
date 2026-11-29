/**
 * POST /api/servery/report: report od agenta (agent/hub-agent.py).
 *
 * Ověření: Authorization: Bearer <token stroje>. Stroj se najde podle SHA-256
 * tokenu, `host` v reportu se s ním musí shodovat. Middleware tuhle cestu pouští
 * bez session (agent žádnou nemá), všechno ostatní pod /api/servery je jen pro admina.
 *
 * Kromě uložení reportu a varování (fáze 1) tady vzniká historie (fáze 2):
 * - 1× za hodinu vzorky do hs_samples a z nich trend (sparkliny, odhad zaplnění),
 * - události do hs_events (vzniklo/vyřešeno s ochranou proti blikání, restart,
 *   znovu online, přesun služby), které pak cron pošle na Telegram,
 * - úklid podle retence, nejvýš 1× za hodinu.
 */
import { json, hit } from '../../_users.js';
import {
  ensureHsSchema, evaluate, eventStmt, getMeta, hourOf, maintenance, OFFLINE_AFTER_MIN, sampleValues,
  sanitizeReport, setMetaStmt, computeTrend, tokenHash, trackAlerts, TREND_DAYS, durText,
} from '../../_homeserver.js';

const MAX_BODY = 256 * 1024;

const parse = (s, fallback) => {
  try {
    return s ? JSON.parse(s) : fallback;
  } catch {
    return fallback; // poškozený starý záznam: začne se znovu
  }
};

export async function onRequestPost({ request, env }) {
  const auth = request.headers.get('Authorization') || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  if (!token || token.length > 200) return json({ error: 'forbidden' }, 403);

  await ensureHsSchema(env);
  const host = await env.DB.prepare(
    `SELECT id, report, alerts, last_seen_at FROM hs_hosts WHERE token_hash = ? AND retired_at IS NULL`
  ).bind(await tokenHash(token)).first();
  if (!host) return json({ error: 'forbidden' }, 403);

  if (Number(request.headers.get('Content-Length') || 0) > MAX_BODY) return json({ error: 'too_large' }, 413);
  const text = await request.text();
  if (text.length > MAX_BODY) return json({ error: 'too_large' }, 413);

  // Nejvýš 2 reporty za minutu (timer + ruční spuštění), víc je chyba nebo útok.
  if (!(await hit(env, `hs:${host.id}`, 2, 60))) return json({ error: 'too_many' }, 429);

  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    return json({ error: 'bad_json' }, 400);
  }
  const report = sanitizeReport(raw);
  if (!report || report.host !== host.id) return json({ error: 'host_mismatch' }, 400);

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  // Služby na ostatních strojích: přesun služby není výpadek.
  const { results } = await env.DB.prepare(
    `SELECT id, report, alerts FROM hs_hosts WHERE id != ? AND retired_at IS NULL AND report IS NOT NULL`
  ).bind(host.id).all();
  const otherServices = new Map(); // klíč služby → stroj
  const goneElsewhere = new Map(); // klíč služby → stroj, kde zmizela (varování svcgone)
  for (const r of results) {
    for (const s of parse(r.report, {}).services || []) otherServices.set(`${s.type}:${s.name}`, r.id);
    for (const a of parse(r.alerts, [])) if (a.key.startsWith('svcgone:') && !a.gone) goneElsewhere.set(a.key.slice(8), r.id);
  }

  const prev = parse(host.report, null);
  const prevAlerts = parse(host.alerts, []);
  const stmts = [];

  // --- Vzorky a trend: první report v každé hodině ---------------------------
  let trend = await getMeta(env, `trend:${host.id}`);
  const newHour = !host.last_seen_at || hourOf(Date.parse(host.last_seen_at)) !== hourOf(nowMs);
  if (newHour) {
    const values = sampleValues(report);
    const hour = hourOf(nowMs);
    if (values.length) {
      await env.DB.batch(values.map(([metric, value]) =>
        env.DB.prepare(`INSERT OR IGNORE INTO hs_samples (host_id, ts, metric, value) VALUES (?, ?, ?, ?)`)
          .bind(host.id, hour, metric, value)));
      // Jen metriky z tohohle reportu, po jedné přes primární klíč (host, metric, ts).
      const metrics = values.map(([m]) => m);
      const { results: rows } = await env.DB.prepare(
        `SELECT metric, ts, value FROM hs_samples
         WHERE host_id = ? AND metric IN (${metrics.map(() => '?').join(',')}) AND ts >= ?`
      ).bind(host.id, ...metrics, new Date(nowMs - TREND_DAYS * 864e5).toISOString()).all();
      trend = computeTrend(rows, report, nowMs);
      stmts.push(setMetaStmt(env, `trend:${host.id}`, trend, nowMs));
    }
  }

  // --- Varování a události ---------------------------------------------------
  const evaluated = evaluate(report, prev, prevAlerts, new Set(otherServices.keys()), nowMs, trend);
  const { alerts, events } = trackAlerts(prevAlerts, evaluated, nowMs, host.id);
  const ev = (kind, key, severity, message) => events.push({ host_id: host.id, ts: nowIso, kind, key, severity, message });

  // Znovu online po výpadku. Když cron zapsal „offline", převezme jeho závažnost,
  // ať se urgentní výpadek ohlásí i jako vyřešený.
  const silentMs = host.last_seen_at ? nowMs - Date.parse(host.last_seen_at) : 0;
  if (silentMs > OFFLINE_AFTER_MIN * 60000) {
    const off = await env.DB.prepare(
      `SELECT key, severity FROM hs_events WHERE host_id = ? AND kind = 'offline' AND ts >= ? ORDER BY ts DESC LIMIT 1`
    ).bind(host.id, host.last_seen_at).first();
    ev('online', off?.key || 'agent:offline', off?.severity || 'info', `Znovu se ozval po ${durText(silentMs)}`);
  }

  // Restart stroje: uptime je menší než minule.
  const up = report.system?.uptime_s;
  if (prev && typeof up === 'number' && typeof prev.system?.uptime_s === 'number' && up < prev.system.uptime_s) {
    ev('reboot', 'host:reboot', 'info', `Stroj se restartoval (běží ${durText(up * 1000)})`);
  }

  // Přesun služby: zmizela odsud a běží jinde, nebo se tu objevila a jinde zmizela.
  const cur = new Set((report.services || []).map((s) => `${s.type}:${s.name}`));
  const before = new Set((prev?.services || []).map((s) => `${s.type}:${s.name}`));
  const moves = [];
  for (const k of before) if (!cur.has(k) && otherServices.has(k)) moves.push({ key: k, from: host.id, to: otherServices.get(k) });
  for (const k of cur) if (prev && !before.has(k) && goneElsewhere.has(k)) moves.push({ key: k, from: goneElsewhere.get(k), to: host.id });
  if (moves.length) {
    const moved = (await getMeta(env, 'moved')) || {};
    for (const m of moves) {
      events.push({ host_id: m.to, ts: nowIso, kind: 'moved', key: `svc:${m.key}`, severity: 'info', message: `${m.key}: přesun ${m.from} → ${m.to}` });
      moved[m.key] = { from: m.from, to: m.to, ts: nowIso };
    }
    stmts.push(setMetaStmt(env, 'moved', moved, nowMs));
  }

  stmts.unshift(env.DB.prepare(
    `UPDATE hs_hosts SET last_seen_at = ?, report = ?, alerts = ?, agent_version = ? WHERE id = ?`
  ).bind(nowIso, JSON.stringify(report), JSON.stringify(alerts), report.agent || null, host.id));
  for (const e of events) stmts.push(eventStmt(env, e));
  await env.DB.batch(stmts);

  await maintenance(env, nowMs);

  return json({ ok: true, alerts: alerts.filter((a) => a.severity !== 'hidden' && !a.gone).length, events: events.length });
}
