/**
 * POST /api/servery/notify-test  zařadí testovací zprávu na Telegram. Jen admin.
 *
 * Token bota je jen ve Workeru `servery-cron` (workers/servery-cron), Pages ho
 * nemají. Tady se proto jen zapíše událost `test` a cron ji při příštím běhu
 * (do 5 minut) pošle bez ohledu na pravidla. Stránka pak ukáže, jestli odešla.
 */
import { hit, json } from '../../_users.js';
import { ensureHsSchema, setMetaStmt } from '../../_homeserver.js';

export async function onRequestPost({ env, data }) {
  if (data.user?.role !== 'admin') return json({ error: 'Forbidden' }, 403);
  await ensureHsSchema(env);
  if (!(await hit(env, 'hs:notify-test', 3, 600))) return json({ error: 'too_many' }, 429);
  const ts = new Date(Date.now()).toISOString();
  const row = await env.DB.prepare(
    `INSERT INTO hs_events (host_id, ts, kind, key, severity, message) VALUES ('', ?, 'test', 'notify:test', 'info', ?) RETURNING id`
  ).bind(ts, 'Testovací zpráva ze stránky Servery').first();
  await setMetaStmt(env, 'notify_test', { id: row.id, ts }).run();
  return json({ ok: true, id: row.id, ts });
}
