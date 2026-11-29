/**
 * GET /api/servery/events?host=&before=&limit=  historie událostí, nejnovější první. Jen admin.
 *
 * Stránkuje se podle id: `before` je id poslední načtené události, odpověď vrací
 * `next` (id pro další stránku, nebo null). `host` je volitelný filtr na stroj;
 * události zvenku (veřejné adresy) mají host_id ''.
 */
import { json } from '../../_users.js';
import { ensureHsSchema, hostIdError } from '../../_homeserver.js';

export async function onRequestGet({ request, env, data }) {
  if (data.user?.role !== 'admin') return json({ error: 'Forbidden' }, 403);
  const q = new URL(request.url).searchParams;
  const host = q.get('host') || '';
  if (host && hostIdError(host)) return json({ error: 'invalid_host' }, 400);
  const before = Number(q.get('before') || 0);
  const limit = Math.min(200, Math.max(1, Number(q.get('limit') || 50) || 50));

  await ensureHsSchema(env);
  const where = [];
  const args = [];
  if (host) {
    where.push('host_id = ?');
    args.push(host);
  }
  if (Number.isInteger(before) && before > 0) {
    where.push('id < ?');
    args.push(before);
  }
  const { results } = await env.DB.prepare(
    `SELECT id, host_id, ts, kind, key, severity, message, notified FROM hs_events
     ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`
  ).bind(...args, limit + 1).all();
  const events = results.slice(0, limit);
  return json({ events, next: results.length > limit ? events[events.length - 1].id : null });
}
