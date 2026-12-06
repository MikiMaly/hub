/**
 * POST   /api/buylist/categories        — nová kategorie { name, icon? }
 * PATCH  /api/buylist/categories?id=N   — přejmenování, změna ikony { name?, icon? }
 * DELETE /api/buylist/categories?id=N   — smaže kategorii, její položky zůstanou bez kategorie
 *
 * Seznam kategorií vrací GET /api/buylist spolu s položkami. Přístup hlídá
 * middleware (zatím jen admin), všechno jde přes owner_id.
 */
import { LIMITS, begin, idParam, json, readBody, text } from '../../_buylist.js';

const COLS = 'id, name, icon';

function parse(body, { create }) {
  const out = {};
  if (create || 'name' in body) {
    const r = text(body.name, LIMITS.categoryName, {
      required: true, missing: 'missing_name', tooLong: 'name_too_long',
    });
    if (r.error) return r;
    out.name = r.value;
  }
  if (create || 'icon' in body) {
    const r = text(body.icon, LIMITS.icon, { tooLong: 'icon_too_long', missing: 'invalid_icon' });
    if (r.error) return r;
    out.icon = r.value;
  }
  return out;
}

const isUnique = (e) => String(e?.message ?? e).includes('UNIQUE');

export async function onRequestPost({ request, env, data }) {
  const { uid, error } = await begin(env, data);
  if (error) return error;
  const body = await readBody(request);
  if (!body) return json({ error: 'bad_request' }, 400);

  const f = parse(body, { create: true });
  if (f.error) return json({ error: f.error }, 400);

  const count = await env.DB.prepare(`SELECT COUNT(*) AS n FROM buy_categories WHERE owner_id = ?`)
    .bind(uid)
    .first();
  if ((count?.n ?? 0) >= LIMITS.categories) return json({ error: 'too_many_categories' }, 400);

  try {
    const category = await env.DB.prepare(
      `INSERT INTO buy_categories (owner_id, name, icon, created_at) VALUES (?, ?, ?, ?) RETURNING ${COLS}`,
    )
      .bind(uid, f.name, f.icon, new Date().toISOString())
      .first();
    return json({ category }, 201);
  } catch (e) {
    if (isUnique(e)) return json({ error: 'category_exists' }, 409);
    throw e;
  }
}

export async function onRequestPatch({ request, env, data }) {
  const { uid, error } = await begin(env, data);
  if (error) return error;
  const id = idParam(request);
  if (!id) return json({ error: 'missing_id' }, 400);
  const body = await readBody(request);
  if (!body) return json({ error: 'bad_request' }, 400);

  const f = parse(body, { create: false });
  if (f.error) return json({ error: f.error }, 400);
  const keys = Object.keys(f);
  if (!keys.length) return json({ error: 'nothing_to_change' }, 400);

  try {
    const category = await env.DB.prepare(
      `UPDATE buy_categories SET ${keys.map((k) => `${k} = ?`).join(', ')}
       WHERE id = ? AND owner_id = ? RETURNING ${COLS}`,
    )
      .bind(...keys.map((k) => f[k]), id, uid)
      .first();
    if (!category) return json({ error: 'unknown_category' }, 404);
    return json({ category });
  } catch (e) {
    if (isUnique(e)) return json({ error: 'category_exists' }, 409);
    throw e;
  }
}

export async function onRequestDelete({ request, env, data }) {
  const { uid, error } = await begin(env, data);
  if (error) return error;
  const id = idParam(request);
  if (!id) return json({ error: 'missing_id' }, 400);

  // Položky se nemažou, jen přijdou o kategorii. Obojí v jedné dávce, ať
  // nezůstanou položky odkazující na smazanou kategorii.
  const [moved, deleted] = await env.DB.batch([
    env.DB.prepare(`UPDATE buy_items SET category_id = NULL WHERE category_id = ? AND owner_id = ?`).bind(id, uid),
    env.DB.prepare(`DELETE FROM buy_categories WHERE id = ? AND owner_id = ?`).bind(id, uid),
  ]);
  if (!deleted.meta.changes) return json({ error: 'unknown_category' }, 404);
  return json({ deleted: deleted.meta.changes, uncategorized: moved.meta.changes });
}
