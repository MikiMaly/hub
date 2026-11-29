/**
 * POST /api/servery/hosts/:id/token  nový token stroje, starý přestane platit. Jen admin.
 */
import { json } from '../../../../_users.js';
import { ensureHsSchema, installCommand, newToken, tokenHash } from '../../../../_homeserver.js';

export async function onRequestPost({ params, env, data }) {
  if (data.user?.role !== 'admin') return json({ error: 'Forbidden' }, 403);
  await ensureHsSchema(env);
  const token = newToken();
  const res = await env.DB.prepare(
    `UPDATE hs_hosts SET token_hash = ? WHERE id = ? AND retired_at IS NULL`
  ).bind(await tokenHash(token), String(params.id)).run();
  if (!res.meta.changes) return json({ error: 'not_found' }, 404);
  return json({ id: params.id, token, install: installCommand(params.id) });
}
