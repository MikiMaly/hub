/** GET/POST /api/oidc/userinfo — údaje o přihlášeném podle access tokenu (Bearer). */
import { ensureOidcSchema, findClient, jsonResponse, sha256Hex, userAllowed, userClaims } from '../../_oidc.js';

async function handle({ request, env }) {
  const auth = request.headers.get('Authorization') || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  const unauthorized = () =>
    jsonResponse({ error: 'invalid_token' }, 401, { 'WWW-Authenticate': 'Bearer error="invalid_token"' });
  if (!token) return unauthorized();
  await ensureOidcSchema(env);
  const row = await env.DB.prepare(`SELECT * FROM oidc_tokens WHERE token_hash = ?`).bind(await sha256Hex(token)).first();
  if (!row || row.expires_at < Math.floor(Date.now() / 1000)) return unauthorized();
  const user = await env.DB.prepare(`SELECT * FROM users WHERE id = ?`).bind(row.user_id).first();
  const client = findClient(env, row.client_id);
  if (!client || !userAllowed(user, client)) return unauthorized();
  return jsonResponse(userClaims(user));
}

export const onRequestGet = handle;
export const onRequestPost = handle;
