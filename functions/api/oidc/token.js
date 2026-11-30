/**
 * POST /api/oidc/token — výměna jednorázového kódu za id_token a access token.
 * Volá ho server klienta (Nextcloud, Cloudflare Access), ne prohlížeč.
 */
import { clientIp, hit } from '../../_users.js';
import {
  ID_TOKEN_TTL_S, TOKEN_TTL_S, clientCredentials, clientSecretOk, ensureOidcSchema, findClient, issuer,
  jsonResponse, pkceOk, randomToken, sha256Hex, signJwt, userAllowed, userClaims,
} from '../../_oidc.js';

const fail = (error, description, status = 400) =>
  jsonResponse({ error, ...(description ? { error_description: description } : {}) }, status);

export async function onRequestPost({ request, env }) {
  await ensureOidcSchema(env);
  if (!(await hit(env, `oidc:ip:${clientIp(request)}`, 60, 300))) return fail('slow_down', 'příliš mnoho pokusů', 429);

  let form;
  try {
    form = new URLSearchParams(await request.text());
  } catch {
    return fail('invalid_request');
  }
  const creds = clientCredentials(request, form);
  const client = findClient(env, creds.id);
  if (!client || !(await clientSecretOk(client, creds.secret))) {
    return fail('invalid_client', null, 401);
  }
  if (form.get('grant_type') !== 'authorization_code') return fail('unsupported_grant_type');

  const code = form.get('code') || '';
  const codeHash = await sha256Hex(code);
  // Kód jde použít jednou: smazat hned, ať ho souběžný druhý pokus nenajde.
  const row = await env.DB.prepare(`DELETE FROM oidc_codes WHERE code_hash = ? RETURNING *`).bind(codeHash).first();
  const now = Math.floor(Date.now() / 1000);
  if (!row || row.expires_at < now || row.client_id !== client.id) return fail('invalid_grant', 'kód je neplatný nebo prošlý');
  if (row.redirect_uri !== (form.get('redirect_uri') || '')) return fail('invalid_grant', 'redirect_uri nesedí');
  if (!(await pkceOk(form.get('code_verifier'), row.code_challenge))) return fail('invalid_grant', 'PKCE nesedí');

  // Účet se mezitím mohl zablokovat nebo přijít o modul.
  const user = await env.DB.prepare(`SELECT * FROM users WHERE id = ?`).bind(row.user_id).first();
  if (!userAllowed(user, client)) return fail('invalid_grant', 'účet nemá přístup');

  const claims = userClaims(user);
  const idToken = await signJwt(env, {
    iss: issuer(request),
    aud: client.id,
    iat: now,
    exp: now + ID_TOKEN_TTL_S,
    auth_time: row.auth_time,
    ...(row.nonce ? { nonce: row.nonce } : {}),
    ...claims,
  });
  const accessToken = randomToken(32);
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM oidc_tokens WHERE expires_at < ?`).bind(now),
    env.DB.prepare(`INSERT INTO oidc_tokens (token_hash, client_id, user_id, scope, expires_at) VALUES (?, ?, ?, ?, ?)`)
      .bind(await sha256Hex(accessToken), client.id, user.id, row.scope, now + TOKEN_TTL_S),
  ]);
  return jsonResponse({ access_token: accessToken, token_type: 'Bearer', expires_in: TOKEN_TTL_S, id_token: idToken, scope: row.scope });
}
