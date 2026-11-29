/**
 * POST /api/servery/hosts/:id/retire  vyřadí stroj: přestane se hlídat, token přestane
 * platit, historie zůstane. Jen admin.
 */
import { json } from '../../../../_users.js';
import { ensureHsSchema, newToken, tokenHash } from '../../../../_homeserver.js';

export async function onRequestPost({ params, env, data }) {
  if (data.user?.role !== 'admin') return json({ error: 'Forbidden' }, 403);
  await ensureHsSchema(env);
  const res = await env.DB.prepare(
    `UPDATE hs_hosts SET retired_at = ?, token_hash = ? WHERE id = ? AND retired_at IS NULL`
  ).bind(new Date().toISOString(), await tokenHash(`retired:${newToken()}`), String(params.id)).run();
  if (!res.meta.changes) return json({ error: 'not_found' }, 404);
  return json({ ok: true });
}
