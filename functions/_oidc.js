/**
 * Hub jako poskytovatel přihlášení (OpenID Connect, authorization code flow).
 *
 * Účty, hesla a moduly zůstávají v hubu; Nextcloud a Cloudflare Access (před
 * UVD) se přes hub jen přihlašují, stejně jako „Přihlásit přes Google“.
 *
 * Konfigurace (Pages secrets, v repu nic):
 *   OIDC_PRIVATE_KEY  RSA soukromý klíč jako JWK (JSON) — podpis id_tokenů (RS256)
 *   OIDC_CLIENTS      JSON pole klientů:
 *                     [{ id, name, secret_sha256, redirect_uris: [..], module? }]
 *                     module = modul hubu, bez kterého se do klienta nepřihlásí
 *                     (admin má všechny moduly).
 *
 * Endpointy: /api/oidc/discovery, /authorize, /token, /userinfo, /jwks.
 * Kódy a access tokeny jsou v D1 jen jako SHA-256, kód platí 2 minuty a jde
 * použít jednou, access token hodinu. Refresh tokeny nejsou: klienti si drží
 * vlastní session (Nextcloud, Cloudflare Access).
 */
import { ensureSchema, modulesOf } from './_users.js';

export const CODE_TTL_S = 120;
export const TOKEN_TTL_S = 3600;
export const ID_TOKEN_TTL_S = 3600;
// Hub nemá e-maily; Cloudflare Access a Nextcloud ale e-mail chtějí. Technická
// adresa (doména bez pošty) z uživatelského jména — podle ní pozná i UVD, kdo stahuje.
export const EMAIL_DOMAIN = 'hub.mmaly.cz';

const enc = new TextEncoder();

export function b64url(bytes) {
  let bin = '';
  for (const b of new Uint8Array(bytes)) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64urlJson(obj) {
  return b64url(enc.encode(JSON.stringify(obj)));
}

export async function sha256Hex(s) {
  const d = await crypto.subtle.digest('SHA-256', enc.encode(String(s)));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Porovnání hex otisků v konstantním čase. */
function hexEquals(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export function randomToken(bytes = 32) {
  return b64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

export function issuer(request) {
  return new URL(request.url).origin;
}

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

let schemaReady = null;

export function ensureOidcSchema(env) {
  if (!schemaReady) {
    schemaReady = (async () => {
      await ensureSchema(env);
      await env.DB.batch([
        env.DB.prepare(`CREATE TABLE IF NOT EXISTS oidc_codes (
          code_hash      TEXT PRIMARY KEY,
          client_id      TEXT NOT NULL,
          user_id        INTEGER NOT NULL,
          redirect_uri   TEXT NOT NULL,
          scope          TEXT NOT NULL,
          nonce          TEXT,
          code_challenge TEXT,
          auth_time      INTEGER NOT NULL,
          expires_at     INTEGER NOT NULL
        )`),
        env.DB.prepare(`CREATE TABLE IF NOT EXISTS oidc_tokens (
          token_hash TEXT PRIMARY KEY,
          client_id  TEXT NOT NULL,
          user_id    INTEGER NOT NULL,
          scope      TEXT NOT NULL,
          expires_at INTEGER NOT NULL
        )`),
      ]);
    })().catch((e) => {
      schemaReady = null;
      throw e;
    });
  }
  return schemaReady;
}

// ---------------------------------------------------------------------------
// Klienti
// ---------------------------------------------------------------------------

export function clients(env) {
  try {
    const list = JSON.parse(env.OIDC_CLIENTS || '[]');
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

export function findClient(env, id) {
  return clients(env).find((c) => c && c.id === id) || null;
}

export async function clientSecretOk(client, secret) {
  if (!client || typeof secret !== 'string' || !secret) return false;
  return hexEquals(await sha256Hex(secret), String(client.secret_sha256 || ''));
}

/** Klient z Basic hlavičky nebo z těla (client_secret_basic / _post). */
export function clientCredentials(request, form) {
  const auth = request.headers.get('Authorization') || '';
  if (auth.startsWith('Basic ')) {
    try {
      const raw = atob(auth.slice(6).trim());
      const i = raw.indexOf(':');
      if (i > 0) {
        return {
          id: decodeURIComponent(raw.slice(0, i).replace(/\+/g, ' ')),
          secret: decodeURIComponent(raw.slice(i + 1).replace(/\+/g, ' ')),
        };
      }
    } catch {
      return { id: null, secret: null };
    }
  }
  return { id: form.get('client_id'), secret: form.get('client_secret') };
}

export function userAllowed(user, client) {
  if (!user || user.status !== 'active') return false;
  if (!client.module) return true;
  return modulesOf(user).includes(client.module);
}

// ---------------------------------------------------------------------------
// Klíče a podpis (RS256)
// ---------------------------------------------------------------------------

const keyCache = new Map();

async function signingKey(env) {
  const raw = env.OIDC_PRIVATE_KEY;
  if (!raw) throw new Error('Chybí OIDC_PRIVATE_KEY');
  if (keyCache.has(raw)) return keyCache.get(raw);
  const jwk = JSON.parse(raw);
  const priv = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const pub = { kty: 'RSA', n: jwk.n, e: jwk.e, alg: 'RS256', use: 'sig' };
  pub.kid = (await sha256Hex(`${jwk.n}.${jwk.e}`)).slice(0, 16);
  const out = { priv, pub };
  keyCache.set(raw, out);
  return out;
}

export async function jwks(env) {
  const { pub } = await signingKey(env);
  return { keys: [pub] };
}

export async function signJwt(env, payload) {
  const { priv, pub } = await signingKey(env);
  const head = b64urlJson({ alg: 'RS256', typ: 'JWT', kid: pub.kid });
  const body = b64urlJson(payload);
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', priv, enc.encode(`${head}.${body}`));
  return `${head}.${body}.${b64url(sig)}`;
}

/** PKCE S256: base64url(SHA-256(verifier)) === challenge. */
export async function pkceOk(verifier, challenge) {
  if (!challenge) return true;
  if (typeof verifier !== 'string' || verifier.length < 43 || verifier.length > 128) return false;
  const d = await crypto.subtle.digest('SHA-256', enc.encode(verifier));
  return b64url(d) === challenge;
}

// ---------------------------------------------------------------------------
// Claimy
// ---------------------------------------------------------------------------

export function userClaims(user) {
  const groups = modulesOf(user);
  if (user.role === 'admin') groups.push('admin');
  return {
    sub: String(user.id),
    preferred_username: user.username,
    name: user.username,
    email: `${user.username}@${EMAIL_DOMAIN}`,
    email_verified: true,
    groups,
  };
}

export function discovery(iss) {
  return {
    issuer: iss,
    authorization_endpoint: `${iss}/api/oidc/authorize`,
    token_endpoint: `${iss}/api/oidc/token`,
    userinfo_endpoint: `${iss}/api/oidc/userinfo`,
    jwks_uri: `${iss}/api/oidc/jwks`,
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code'],
    subject_types_supported: ['public'],
    id_token_signing_alg_values_supported: ['RS256'],
    scopes_supported: ['openid', 'profile', 'email', 'groups'],
    token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'],
    code_challenge_methods_supported: ['S256'],
    claims_supported: ['sub', 'iss', 'aud', 'exp', 'iat', 'auth_time', 'nonce', 'preferred_username', 'name', 'email', 'email_verified', 'groups'],
  };
}

export function jsonResponse(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', Pragma: 'no-cache', ...extra },
  });
}

/** Chybová stránka pro chyby, kdy se nedá bezpečně přesměrovat zpět ke klientovi. */
export function errorPage(title, text, status = 400) {
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  const html = `<!doctype html><html lang="cs"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · mmaly.cz</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#070e0d;color:#e4f1ec;font:16px/1.5 system-ui,sans-serif}
main{max-width:30rem;padding:2rem;border:1px solid #24403a;border-radius:14px;background:#0d1a17}
h1{font-size:1.3rem;margin:0 0 .5rem}p{margin:0 0 1rem;color:#8ba59d}a{color:#3ee0c3}</style></head>
<body><main><h1>${esc(title)}</h1><p>${esc(text)}</p><p><a href="/private">Zpět do hubu</a></p></main></body></html>`;
  return new Response(html, { status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
}
