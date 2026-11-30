/**
 * GET /api/oidc/discovery — popis poskytovatele (OpenID Connect discovery).
 * Klientům se zadává přímo tahle adresa; issuer je origin hubu.
 */
import { discovery, issuer, jsonResponse } from '../../_oidc.js';

export async function onRequestGet({ request }) {
  return jsonResponse(discovery(issuer(request)), 200, { 'Cache-Control': 'public, max-age=300' });
}
