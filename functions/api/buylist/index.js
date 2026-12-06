/**
 * GET    /api/buylist        — { categories, items }: otevřené položky a posledních 200 koupených
 * GET    /api/buylist?summary=1 — { open, urgent } jen počty pro dlaždici na /private
 * POST   /api/buylist        — nová položka { name, category_id?, priority?, price_czk?, links?, note? }
 * PATCH  /api/buylist?id=N   — změna polí, včetně status 'open' | 'bought'
 * DELETE /api/buylist?id=N   — smaže položku
 *
 * Přístup hlídá middleware (zatím jen admin), vlastník je data.user.id a všechny
 * dotazy jdou přes owner_id. Návrh: docs/superpowers/specs/2026-12-06-buylist-design.md.
 */
import {
  DEFAULT_CATEGORIES, ITEM_COLS, LIMITS,
  begin, categoryId, idParam, itemOut, json, links, price, priority, readBody, text,
} from '../../_buylist.js';

export async function onRequestGet({ request, env, data }) {
  const { uid, error } = await begin(env, data);
  if (error) return error;
  const db = env.DB;

  if (new URL(request.url).searchParams.get('summary')) {
    const row = await db
      .prepare(
        `SELECT COUNT(*) AS open, COALESCE(SUM(priority = 1), 0) AS urgent
         FROM buy_items WHERE owner_id = ? AND status = 'open'`,
      )
      .bind(uid)
      .first();
    return json({ open: row?.open ?? 0, urgent: row?.urgent ?? 0 });
  }

  await seedDefaults(db, uid);

  const [cats, open, bought] = await Promise.all([
    db.prepare(`SELECT id, name, icon FROM buy_categories WHERE owner_id = ? ORDER BY id`).bind(uid).all(),
    db.prepare(`SELECT ${ITEM_COLS} FROM buy_items WHERE owner_id = ? AND status = 'open'`).bind(uid).all(),
    db
      .prepare(
        `SELECT ${ITEM_COLS} FROM buy_items WHERE owner_id = ? AND status = 'bought'
         ORDER BY bought_at DESC, id DESC LIMIT ?`,
      )
      .bind(uid, LIMITS.bought)
      .all(),
  ]);

  return json({
    categories: cats.results,
    items: [...open.results, ...bought.results].map(itemOut),
  });
}

// Výchozí kategorie jen úplně novému seznamu: kdo si kategorie smazal a má
// položky, nechce je zpátky při každém načtení.
async function seedDefaults(db, uid) {
  const row = await db
    .prepare(
      `SELECT (SELECT COUNT(*) FROM buy_categories WHERE owner_id = ?)
            + (SELECT COUNT(*) FROM buy_items WHERE owner_id = ?) AS n`,
    )
    .bind(uid, uid)
    .first();
  if (row?.n) return;
  const now = new Date().toISOString();
  try {
    await db.batch(
      DEFAULT_CATEGORIES.map((c) =>
        db
          .prepare(`INSERT INTO buy_categories (owner_id, name, icon, created_at) VALUES (?, ?, ?, ?)`)
          .bind(uid, c.name, c.icon, now),
      ),
    );
  } catch (e) {
    // Dva souběžné první GETy: druhý narazí na unikátní index, kategorie už jsou.
    if (!String(e?.message ?? e).includes('UNIQUE')) throw e;
  }
}

export async function onRequestPost({ request, env, data }) {
  const { uid, error } = await begin(env, data);
  if (error) return error;
  const body = await readBody(request);
  if (!body) return json({ error: 'bad_request' }, 400);

  const fields = await parseFields(env.DB, uid, body, { create: true });
  if (fields.error) return json({ error: fields.error }, 400);

  const now = new Date().toISOString();
  const item = await env.DB.prepare(
    `INSERT INTO buy_items (owner_id, category_id, name, priority, price_czk, links, note, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)
     RETURNING ${ITEM_COLS}`,
  )
    .bind(
      uid,
      fields.category_id ?? null,
      fields.name,
      fields.priority ?? 3,
      fields.price_czk ?? null,
      JSON.stringify(fields.links ?? []),
      fields.note ?? null,
      now,
      now,
    )
    .first();

  return json({ item: itemOut(item) }, 201);
}

export async function onRequestPatch({ request, env, data }) {
  const { uid, error } = await begin(env, data);
  if (error) return error;
  const id = idParam(request);
  if (!id) return json({ error: 'missing_id' }, 400);
  const body = await readBody(request);
  if (!body) return json({ error: 'bad_request' }, 400);

  const current = await env.DB.prepare(`SELECT status FROM buy_items WHERE id = ? AND owner_id = ?`)
    .bind(id, uid)
    .first();
  if (!current) return json({ error: 'unknown_item' }, 404);

  const fields = await parseFields(env.DB, uid, body, { create: false });
  if (fields.error) return json({ error: fields.error }, 400);

  const now = new Date().toISOString();
  const sets = [];
  const args = [];
  for (const key of ['name', 'category_id', 'priority', 'price_czk', 'note']) {
    if (key in fields) {
      sets.push(`${key} = ?`);
      args.push(fields[key]);
    }
  }
  if ('links' in fields) {
    sets.push('links = ?');
    args.push(JSON.stringify(fields.links));
  }
  if ('status' in fields && fields.status !== current.status) {
    sets.push('status = ?', 'bought_at = ?');
    args.push(fields.status, fields.status === 'bought' ? now : null);
  }
  sets.push('updated_at = ?');
  args.push(now);

  const item = await env.DB.prepare(
    `UPDATE buy_items SET ${sets.join(', ')} WHERE id = ? AND owner_id = ? RETURNING ${ITEM_COLS}`,
  )
    .bind(...args, id, uid)
    .first();

  return json({ item: itemOut(item) });
}

export async function onRequestDelete({ request, env, data }) {
  const { uid, error } = await begin(env, data);
  if (error) return error;
  const id = idParam(request);
  if (!id) return json({ error: 'missing_id' }, 400);

  const res = await env.DB.prepare(`DELETE FROM buy_items WHERE id = ? AND owner_id = ?`).bind(id, uid).run();
  if (!res.meta.changes) return json({ error: 'unknown_item' }, 404);
  return json({ deleted: res.meta.changes });
}

/**
 * Pole z těla požadavku. Při založení je povinný jen název; při úpravě se
 * mění jen pole, která v těle jsou (klíč chybí = beze změny, null = smazat).
 */
async function parseFields(db, uid, body, { create }) {
  const out = {};
  const has = (k) => create || Object.prototype.hasOwnProperty.call(body, k);

  if (has('name')) {
    const r = text(body.name, LIMITS.name, { required: true, missing: 'missing_name', tooLong: 'name_too_long' });
    if (r.error) return r;
    out.name = r.value;
  }
  if (has('note')) {
    const r = text(body.note, LIMITS.note, { tooLong: 'note_too_long', missing: 'invalid_note' });
    if (r.error) return r;
    out.note = r.value;
  }
  if (has('priority') && !(create && body.priority === undefined)) {
    const r = priority(body.priority);
    if (r.error) return r;
    out.priority = r.value;
  }
  if (has('price_czk')) {
    const r = price(body.price_czk);
    if (r.error) return r;
    out.price_czk = r.value;
  }
  if (has('links')) {
    const r = links(body.links);
    if (r.error) return r;
    out.links = r.value;
  }
  if (has('category_id')) {
    const r = await categoryId(db, uid, body.category_id);
    if (r.error) return r;
    out.category_id = r.value;
  }
  if (!create && has('status')) {
    if (body.status !== 'open' && body.status !== 'bought') return { error: 'invalid_status' };
    out.status = body.status;
  }
  return out;
}
