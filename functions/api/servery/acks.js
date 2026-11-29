/**
 * Ztlumení varování („vím o tom"). Jen admin.
 *
 * POST   /api/servery/acks  { host, key, days?, note? }  ztlumí varování `key` na stroji
 *        `host` ('' = zvenku) na `days` dní (1–365), bez `days` natrvalo. Ztlumené
 *        varování zůstane na stránce šedě, nepočítá se do „Pozor" a cron ho neposílá.
 * DELETE /api/servery/acks?host=&key=                 zruší ztlumení.
 */
import { json } from '../../_users.js';
import { ackKey, ensureHsSchema, hostIdError } from '../../_homeserver.js';

function target(host, key) {
  const h = typeof host === 'string' ? host.trim() : '';
  const k = typeof key === 'string' ? key.trim() : '';
  if ((h && hostIdError(h)) || !k || k.length > 200) return null;
  return ackKey(h, k);
}

export async function onRequestPost({ request, env, data }) {
  if (data.user?.role !== 'admin') return json({ error: 'Forbidden' }, 403);
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'bad_request' }, 400);
  }
  const key = target(body.host, body.key);
  if (!key) return json({ error: 'invalid_key' }, 400);
  let until = null;
  if (body.days !== undefined && body.days !== null) {
    const days = Number(body.days);
    if (!Number.isFinite(days) || days < 1 || days > 365) return json({ error: 'invalid_days' }, 400);
    until = new Date(Date.now() + days * 864e5).toISOString();
  }
  const note = typeof body.note === 'string' ? body.note.trim().slice(0, 200) || null : null;

  await ensureHsSchema(env);
  await env.DB.prepare(
    `INSERT INTO hs_acks (key, until, note, created_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET until = excluded.until, note = excluded.note, created_at = excluded.created_at`
  ).bind(key, until, note, new Date(Date.now()).toISOString()).run();
  return json({ ok: true, key, until });
}

export async function onRequestDelete({ request, env, data }) {
  if (data.user?.role !== 'admin') return json({ error: 'Forbidden' }, 403);
  const q = new URL(request.url).searchParams;
  const key = target(q.get('host') || '', q.get('key') || '');
  if (!key) return json({ error: 'invalid_key' }, 400);
  await ensureHsSchema(env);
  const res = await env.DB.prepare(`DELETE FROM hs_acks WHERE key = ?`).bind(key).run();
  if (!res.meta.changes) return json({ error: 'not_found' }, 404);
  return json({ ok: true });
}
