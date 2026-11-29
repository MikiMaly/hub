/**
 * POST /api/servery/report: report od agenta (agent/hub-agent.py).
 *
 * Ověření: Authorization: Bearer <token stroje>. Stroj se najde podle SHA-256
 * tokenu, `host` v reportu se s ním musí shodovat. Middleware tuhle cestu pouští
 * bez session (agent žádnou nemá), všechno ostatní pod /api/servery je jen pro admina.
 */
import { json, hit } from '../../_users.js';
import { ensureHsSchema, evaluate, sanitizeReport, tokenHash } from '../../_homeserver.js';

const MAX_BODY = 256 * 1024;

export async function onRequestPost({ request, env }) {
  const auth = request.headers.get('Authorization') || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  if (!token || token.length > 200) return json({ error: 'forbidden' }, 403);

  await ensureHsSchema(env);
  const host = await env.DB.prepare(
    `SELECT id, report, alerts FROM hs_hosts WHERE token_hash = ? AND retired_at IS NULL`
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

  // Služby na ostatních strojích: přesun služby není výpadek.
  const { results } = await env.DB.prepare(
    `SELECT report FROM hs_hosts WHERE id != ? AND retired_at IS NULL AND report IS NOT NULL`
  ).bind(host.id).all();
  const otherServices = new Set();
  for (const r of results) {
    try {
      for (const s of JSON.parse(r.report).services || []) otherServices.add(`${s.type}:${s.name}`);
    } catch {
      // poškozený starý report ignoruju
    }
  }

  let prev = null;
  let prevAlerts = [];
  try {
    prev = host.report ? JSON.parse(host.report) : null;
    prevAlerts = host.alerts ? JSON.parse(host.alerts) : [];
  } catch {
    // začne se znovu
  }
  const alerts = evaluate(report, prev, prevAlerts, otherServices);

  await env.DB.prepare(
    `UPDATE hs_hosts SET last_seen_at = ?, report = ?, alerts = ?, agent_version = ? WHERE id = ?`
  ).bind(new Date().toISOString(), JSON.stringify(report), JSON.stringify(alerts), report.agent || null, host.id).run();

  return json({ ok: true, alerts: alerts.filter((a) => a.severity !== 'hidden').length });
}
