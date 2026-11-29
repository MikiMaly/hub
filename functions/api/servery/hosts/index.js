/**
 * POST /api/servery/hosts  { id, label? }  založí stroj, vrátí token (jen jednou). Jen admin.
 */
import { json } from '../../../_users.js';
import { ensureHsSchema, hostIdError, installCommand, newToken, tokenHash } from '../../../_homeserver.js';

export async function onRequestPost({ request, env, data }) {
  if (data.user?.role !== 'admin') return json({ error: 'Forbidden' }, 403);
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'bad_request' }, 400);
  }
  const id = String(body.id || '').trim().toLowerCase();
  if (hostIdError(id)) return json({ error: 'invalid_id' }, 400);
  const label = typeof body.label === 'string' ? body.label.trim().slice(0, 60) || null : null;

  await ensureHsSchema(env);
  const exists = await env.DB.prepare(`SELECT id FROM hs_hosts WHERE id = ?`).bind(id).first();
  if (exists) return json({ error: 'exists' }, 409);

  const token = newToken();
  await env.DB.prepare(
    `INSERT INTO hs_hosts (id, label, token_hash, created_at) VALUES (?, ?, ?, ?)`
  ).bind(id, label, await tokenHash(token), new Date().toISOString()).run();
  return json({ id, token, install: installCommand(id) });
}
