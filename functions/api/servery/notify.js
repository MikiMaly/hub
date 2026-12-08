/**
 * POST /api/servery/notify: jednorázové oznámení ze stroje (webhook Proxmoxu apod.).
 *
 * Proxmox posílá vlastní oznámení (selhaná záloha, pošta pro roota od smartd, ZED
 * nebo cronu) e-mailem a ten z domácí přípojky neodejde. Webhook je proto pošle sem,
 * zapíše se událost a cron `servery-cron` ji doručí na Telegram jako každou jinou.
 *
 * Ověření jako u reportu: Authorization: Bearer <token stroje>. Middleware cestu
 * pouští bez session (TOKEN_PATHS).
 *
 * Tělo JSON { severity, title, message?, type? }. Závažnost odesílatele se převádí:
 * error → danger, warning a unknown → warning, cokoli jiného → info (zůstane jen
 * v historii, na Telegram nejde). Vzniká událost `raised` s klíčem `notify:<type>`,
 * párové „vyřešeno" nemá. Tělo, které není platný JSON, se nezahodí: vezme se jako
 * text s neznámou závažností, protože ztracené oznámení je horší než ošklivé.
 */
import { json, hit } from '../../_users.js';
import { ensureHsSchema, eventStmt, tokenHash } from '../../_homeserver.js';

const MAX_BODY = 256 * 1024;
const MAX_MESSAGE = 300; // stejný strop má eventStmt
const SEVERITY = { error: 'danger', warning: 'warning', unknown: 'warning' };

// Řídicí znaky pryč, bílé znaky na jednu mezeru.
const clean = (s, max) => String(s ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

/** První řádky těla bez oddělovačů (=====, -----), spojené do jednoho řádku. */
export function excerpt(message, max) {
  if (max < 20) return '';
  const lines = String(message ?? '').split(/\r?\n/)
    .map((l) => clean(l, 200))
    .filter((l) => l && /[\p{L}\p{N}]/u.test(l));
  let out = '';
  for (const l of lines) {
    const next = out ? `${out} · ${l}` : l;
    if (next.length > max) return out || `${l.slice(0, max - 1)}…`;
    out = next;
  }
  return out;
}

export async function onRequestPost({ request, env }) {
  const auth = request.headers.get('Authorization') || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  if (!token || token.length > 200) return json({ error: 'forbidden' }, 403);

  await ensureHsSchema(env);
  const host = await env.DB.prepare(
    `SELECT id FROM hs_hosts WHERE token_hash = ? AND retired_at IS NULL`
  ).bind(await tokenHash(token)).first();
  if (!host) return json({ error: 'forbidden' }, 403);

  if (Number(request.headers.get('Content-Length') || 0) > MAX_BODY) return json({ error: 'too_large' }, 413);
  const text = await request.text();
  if (text.length > MAX_BODY) return json({ error: 'too_large' }, 413);

  // Nejvýš 12 oznámení za 10 minut na stroj: smyčka v poště nesmí zahltit Telegram.
  if (!(await hit(env, `hs:notify:${host.id}`, 12, 600))) return json({ error: 'too_many' }, 429);

  let raw = null;
  try {
    raw = JSON.parse(text);
  } catch {
    // viz hlavička: text bez JSON se bere jako oznámení s neznámou závažností
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) raw = { severity: 'unknown', message: text };

  const title = clean(raw.title, 200);
  const head = title || excerpt(raw.message, MAX_MESSAGE);
  if (!head) return json({ error: 'empty' }, 400);
  const rest = title ? excerpt(raw.message, MAX_MESSAGE - title.length - 3) : '';
  const message = rest ? `${title} · ${rest}` : head;

  const severity = SEVERITY[String(raw.severity || '').toLowerCase()] || 'info';
  const type = clean(raw.type, 40).toLowerCase().replace(/[^a-z0-9_.-]+/g, '-').replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '') || 'general';

  const row = await env.DB.prepare(
    `INSERT INTO hs_events (host_id, ts, kind, key, severity, message) VALUES (?, ?, 'raised', ?, ?, ?) RETURNING id`
  ).bind(host.id, new Date(Date.now()).toISOString(), `notify:${type}`, severity, message.slice(0, MAX_MESSAGE)).first();
  return json({ ok: true, id: row.id, severity, telegram: severity !== 'info' });
}
