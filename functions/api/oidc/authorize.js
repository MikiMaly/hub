/**
 * GET /api/oidc/authorize — začátek přihlášení přes hub (authorization code).
 *
 * Nepřihlášený uživatel jde na /login a odtud sem zpět (parametr from).
 * Přihlášený a oprávněný dostane jednorázový kód a vrátí se ke klientovi.
 * Dokud není ověřené redirect_uri, chyby se ukazují tady (přesměrovat na
 * neověřenou adresu by šlo zneužít); potom už jdou zpět ke klientovi.
 */
import { getUser } from '../../_users.js';
import {
  CODE_TTL_S, ensureOidcSchema, errorPage, findClient, randomToken, sha256Hex, userAllowed,
} from '../../_oidc.js';

export async function onRequestGet({ request, env }) {
  const url = new URL(request.url);
  const p = url.searchParams;
  const client = findClient(env, p.get('client_id'));
  if (!client) return errorPage('Neznámá aplikace', 'Tahle aplikace se přes mmaly.cz přihlašovat nesmí.');
  const redirectUri = p.get('redirect_uri') || '';
  if (!Array.isArray(client.redirect_uris) || !client.redirect_uris.includes(redirectUri)) {
    return errorPage('Neplatná zpáteční adresa', 'Aplikace žádá návrat na adresu, kterou hub nezná.');
  }

  const state = p.get('state');
  const back = (params) => {
    const to = new URL(redirectUri);
    for (const [k, v] of Object.entries(params)) to.searchParams.set(k, v);
    if (state !== null) to.searchParams.set('state', state);
    return Response.redirect(to.toString(), 302);
  };

  if (p.get('response_type') !== 'code') return back({ error: 'unsupported_response_type' });
  const scope = (p.get('scope') || '').split(/\s+/).filter(Boolean);
  if (!scope.includes('openid')) return back({ error: 'invalid_scope', error_description: 'scope musí obsahovat openid' });
  const challenge = p.get('code_challenge');
  if (challenge && (p.get('code_challenge_method') || 'plain') !== 'S256') {
    return back({ error: 'invalid_request', error_description: 'podporuje se jen code_challenge_method=S256' });
  }

  await ensureOidcSchema(env);
  const session = await getUser(request, env);
  if (!session) {
    if (p.get('prompt') === 'none') return back({ error: 'login_required' });
    const from = url.pathname + url.search;
    return Response.redirect(new URL(`/login?from=${encodeURIComponent(from)}`, request.url).toString(), 302);
  }

  const user = await env.DB.prepare(`SELECT * FROM users WHERE id = ?`).bind(session.id).first();
  if (!userAllowed(user, client)) {
    return errorPage(
      'Sem nemáš přístup',
      `Účet ${session.username} nemá povolenou aplikaci ${client.name || client.id}. Požádej správce hubu o přístup.`,
      403,
    );
  }

  const code = randomToken(32);
  const now = Math.floor(Date.now() / 1000);
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM oidc_codes WHERE expires_at < ?`).bind(now),
    env.DB.prepare(
      `INSERT INTO oidc_codes (code_hash, client_id, user_id, redirect_uri, scope, nonce, code_challenge, auth_time, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(await sha256Hex(code), client.id, user.id, redirectUri, scope.join(' '), p.get('nonce'), challenge, now, now + CODE_TTL_S),
  ]);
  return back({ code });
}
