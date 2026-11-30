// Hub jako OpenID Connect poskytovatel: celý průběh přihlášení proti node:sqlite.
// Spuštění: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeD1, makeClock, req, body } from './_d1.mjs';

import * as mw from '../functions/_middleware.js';
import { SESSION_COOKIE, signSession } from '../functions/_auth.js';
import { ensureSchema, hashPassword } from '../functions/_users.js';
import * as discoveryApi from '../functions/api/oidc/discovery.js';
import * as authorizeApi from '../functions/api/oidc/authorize.js';
import * as tokenApi from '../functions/api/oidc/token.js';
import * as userinfoApi from '../functions/api/oidc/userinfo.js';
import * as jwksApi from '../functions/api/oidc/jwks.js';

const { DB } = makeD1();
const clock = makeClock(Date.UTC(2026, 10, 30, 12, 0, 0));
const enc = new TextEncoder();
const b64url = (bytes) => Buffer.from(bytes).toString('base64url');
const sha256Hex = async (s) => Buffer.from(await crypto.subtle.digest('SHA-256', enc.encode(s))).toString('hex');

// Testovací klíč a klienti (žádná skutečná data)
const kp = await crypto.subtle.generateKey(
  { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
  true, ['sign', 'verify'],
);
const privJwk = await crypto.subtle.exportKey('jwk', kp.privateKey);
const NC = 'https://cloud.example.test/apps/user_oidc/code';
const ACCESS = 'https://team.example.test/cdn-cgi/access/callback';
const env = {
  DB,
  HUB_PASSWORD: 'test-signing-secret',
  OIDC_PRIVATE_KEY: JSON.stringify(privJwk),
  OIDC_CLIENTS: JSON.stringify([
    { id: 'nextcloud', name: 'Nextcloud', secret_sha256: await sha256Hex('nc-secret'), redirect_uris: [NC], module: 'nextcloud' },
    { id: 'access', name: 'Cloudflare Access', secret_sha256: await sha256Hex('cf-secret'), redirect_uris: [ACCESS] },
  ]),
};

await ensureSchema(env);
const mkUser = async (username, role, status, modules) => {
  const h = await hashPassword('nejake-dlouhe-heslo');
  return DB.prepare(
    `INSERT INTO users (username, pass_hash, pass_salt, pass_iter, role, status, modules) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING *`,
  ).bind(username, h.pass_hash, h.pass_salt, h.pass_iter, role, status, JSON.stringify(modules)).first();
};
const admin = await mkUser('miki', 'admin', 'active', []);
const tata = await mkUser('tata', 'user', 'active', ['videa']);
const bracha = await mkUser('bracha', 'user', 'active', ['nextcloud', 'videa']);

const cookieFor = async (u) =>
  `${SESSION_COOKIE}=${await signSession({ uid: u.id, role: u.role, sv: u.session_version }, env.HUB_PASSWORD, 3600)}`;

const authorizeUrl = (extra = {}) => {
  const p = new URLSearchParams({ client_id: 'nextcloud', redirect_uri: NC, response_type: 'code', scope: 'openid profile email', state: 'st-1', nonce: 'n-1', ...extra });
  return `/api/oidc/authorize?${p}`;
};
const authorize = async (url, user) =>
  authorizeApi.onRequestGet({ request: req(url, user ? { headers: { Cookie: await cookieFor(user) } } : {}), env });

const token = (params, headers = {}) =>
  tokenApi.onRequestPost({
    request: req('/api/oidc/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers },
      body: new URLSearchParams(params).toString(),
    }),
    env,
  });

const codeFrom = (res) => new URL(res.headers.get('Location')).searchParams.get('code');

async function verifyIdToken(jwt) {
  const [h, p, s] = jwt.split('.');
  const keys = (await body(await jwksApi.onRequestGet({ env }))).json.keys;
  const header = JSON.parse(Buffer.from(h, 'base64url'));
  const jwk = keys.find((k) => k.kid === header.kid);
  assert.ok(jwk, 'kid z hlavičky je v JWKS');
  assert.equal(header.alg, 'RS256');
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, Buffer.from(s, 'base64url'), enc.encode(`${h}.${p}`));
  assert.ok(ok, 'podpis id_tokenu sedí');
  assert.equal(jwk.d, undefined, 'JWKS neprozradí soukromou část klíče');
  return JSON.parse(Buffer.from(p, 'base64url'));
}

test('discovery: issuer a endpointy z originu hubu', async () => {
  const r = await body(await discoveryApi.onRequestGet({ request: req('/api/oidc/discovery') }));
  assert.equal(r.status, 200);
  assert.equal(r.json.issuer, 'https://mmaly.cz');
  assert.equal(r.json.token_endpoint, 'https://mmaly.cz/api/oidc/token');
  assert.deepEqual(r.json.code_challenge_methods_supported, ['S256']);
});

test('middleware pouští OIDC endpointy bez session (klient je server)', async () => {
  for (const path of ['/api/oidc/token', '/api/oidc/jwks', '/api/oidc/userinfo', '/api/oidc/authorize']) {
    const res = await mw.onRequest({ request: req(path), env, next: () => 'dál', data: {} });
    assert.equal(res, 'dál', path);
  }
});

test('authorize: neznámý klient a cizí redirect_uri se nepřesměrují', async () => {
  const a = await authorize(authorizeUrl({ client_id: 'cizi' }), admin);
  assert.equal(a.status, 400);
  assert.match(await a.text(), /Neznámá aplikace/);
  const b = await authorize(authorizeUrl({ redirect_uri: 'https://zly.example/cb' }), admin);
  assert.equal(b.status, 400);
  assert.equal(b.headers.get('Location'), null);
});

test('authorize: nepřihlášený jde na login a zpět, prompt=none vrátí login_required', async () => {
  const r = await authorize(authorizeUrl());
  assert.equal(r.status, 302);
  const loc = new URL(r.headers.get('Location'));
  assert.equal(loc.pathname, '/login');
  assert.ok(loc.searchParams.get('from').startsWith('/api/oidc/authorize?'));
  const n = await authorize(authorizeUrl({ prompt: 'none' }));
  const back = new URL(n.headers.get('Location'));
  assert.equal(back.origin + back.pathname, NC);
  assert.equal(back.searchParams.get('error'), 'login_required');
  assert.equal(back.searchParams.get('state'), 'st-1');
});

test('authorize: účet bez modulu klienta dostane 403, scope bez openid chybu', async () => {
  const r = await authorize(authorizeUrl(), tata);
  assert.equal(r.status, 403);
  assert.match(await r.text(), /tata/);
  const s = await authorize(authorizeUrl({ scope: 'profile' }), admin);
  assert.equal(new URL(s.headers.get('Location')).searchParams.get('error'), 'invalid_scope');
});

test('celý průběh: kód → token → podepsaný id_token → userinfo', async () => {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(48)));
  const challenge = b64url(await crypto.subtle.digest('SHA-256', enc.encode(verifier)));
  const r = await authorize(authorizeUrl({ code_challenge: challenge, code_challenge_method: 'S256' }), bracha);
  assert.equal(r.status, 302);
  const back = new URL(r.headers.get('Location'));
  assert.equal(back.origin + back.pathname, NC);
  assert.equal(back.searchParams.get('state'), 'st-1');
  const code = back.searchParams.get('code');
  assert.ok(code && code.length >= 40);

  // špatný secret
  const bad = await body(await token({ grant_type: 'authorization_code', code, redirect_uri: NC, client_id: 'nextcloud', client_secret: 'spatne', code_verifier: verifier }));
  assert.equal(bad.status, 401);
  assert.equal(bad.json.error, 'invalid_client');

  // správně (client_secret_basic)
  const basic = 'Basic ' + Buffer.from('nextcloud:nc-secret').toString('base64');
  const ok = await body(await token({ grant_type: 'authorization_code', code, redirect_uri: NC, code_verifier: verifier }, { Authorization: basic }));
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  assert.equal(ok.json.token_type, 'Bearer');
  const claims = await verifyIdToken(ok.json.id_token);
  assert.equal(claims.iss, 'https://mmaly.cz');
  assert.equal(claims.aud, 'nextcloud');
  assert.equal(claims.sub, String(bracha.id));
  assert.equal(claims.nonce, 'n-1');
  assert.equal(claims.preferred_username, 'bracha');
  assert.equal(claims.email, 'bracha@hub.mmaly.cz');
  assert.deepEqual(claims.groups, ['nextcloud', 'videa']);
  assert.ok(claims.exp > claims.iat);

  // kód jde použít jen jednou
  const again = await body(await token({ grant_type: 'authorization_code', code, redirect_uri: NC, code_verifier: verifier }, { Authorization: basic }));
  assert.equal(again.json.error, 'invalid_grant');

  // userinfo
  const ui = await body(await userinfoApi.onRequestGet({ request: req('/api/oidc/userinfo', { headers: { Authorization: `Bearer ${ok.json.access_token}` } }), env }));
  assert.equal(ui.status, 200);
  assert.equal(ui.json.preferred_username, 'bracha');
  const uiBad = await userinfoApi.onRequestGet({ request: req('/api/oidc/userinfo', { headers: { Authorization: 'Bearer nesmysl' } }), env });
  assert.equal(uiBad.status, 401);
});

test('token: PKCE, redirect_uri, prošlý kód a zablokovaný účet', async () => {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(48)));
  const challenge = b64url(await crypto.subtle.digest('SHA-256', enc.encode(verifier)));
  const post = (code, extra = {}) =>
    token({ grant_type: 'authorization_code', code, redirect_uri: NC, client_id: 'nextcloud', client_secret: 'nc-secret', code_verifier: verifier, ...extra }).then(body);

  const c1 = codeFrom(await authorize(authorizeUrl({ code_challenge: challenge, code_challenge_method: 'S256' }), admin));
  assert.equal((await post(c1, { code_verifier: b64url(crypto.getRandomValues(new Uint8Array(48))) })).json.error, 'invalid_grant');

  const c2 = codeFrom(await authorize(authorizeUrl(), admin));
  assert.equal((await post(c2, { redirect_uri: 'https://jinam.example/cb' })).json.error, 'invalid_grant');

  const c3 = codeFrom(await authorize(authorizeUrl(), admin));
  clock.advance(3 * 60 * 1000);
  assert.equal((await post(c3)).json.error, 'invalid_grant', 'kód platí 2 minuty');

  const c4 = codeFrom(await authorize(authorizeUrl(), bracha));
  await DB.prepare(`UPDATE users SET status = 'disabled' WHERE id = ?`).bind(bracha.id).run();
  assert.equal((await post(c4)).json.error, 'invalid_grant', 'zablokovaný účet token nedostane');
  await DB.prepare(`UPDATE users SET status = 'active' WHERE id = ?`).bind(bracha.id).run();

  // admin má všechny moduly; klient bez modulu (Access) pustí každý aktivní účet
  const c5 = codeFrom(await authorize(authorizeUrl(), admin));
  const adm = await post(c5);
  assert.equal(adm.status, 200);
  const claims = await verifyIdToken(adm.json.id_token);
  assert.ok(claims.groups.includes('admin') && claims.groups.includes('videa') && claims.groups.includes('nextcloud'));

  const r = await authorize(authorizeUrl({ client_id: 'access', redirect_uri: ACCESS }), tata);
  assert.equal(r.status, 302);
  const c6 = codeFrom(r);
  const t = await body(await token({ grant_type: 'authorization_code', code: c6, redirect_uri: ACCESS, client_id: 'access', client_secret: 'cf-secret' }));
  assert.equal(t.status, 200);
  assert.deepEqual((await verifyIdToken(t.json.id_token)).groups, ['videa']);
});
