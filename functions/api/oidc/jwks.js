/** GET /api/oidc/jwks — veřejný klíč pro ověření podpisu id_tokenů. */
import { jsonResponse, jwks } from '../../_oidc.js';

export async function onRequestGet({ env }) {
  try {
    return jsonResponse(await jwks(env), 200, { 'Cache-Control': 'public, max-age=300' });
  } catch {
    return jsonResponse({ error: 'not_configured' }, 503);
  }
}
