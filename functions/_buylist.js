/**
 * Modul Buylist: schema, validace a převod řádků z D1 na JSON.
 *
 * Návrh: docs/superpowers/specs/2026-12-06-buylist-design.md.
 * Zatím jen admin (ADMIN_PATHS v middlewaru), data ale nesou owner_id, aby
 * z toho šel později udělat modul pro další účty bez přepisu dat.
 *
 * Schema si funkce zakládají samy, referenční podoba schema/buylist.sql.
 */
import { json } from './_users.js';

export { json };

export const LIMITS = {
  name: 120,
  note: 500,
  categoryName: 40,
  icon: 16, // emoji se složenými znaky (vlajky, ZWJ) mají víc UTF-16 jednotek
  links: 5,
  link: 500,
  price: 10_000_000,
  categories: 50,
  bought: 200, // kolik koupených položek posílá GET
};

// Založí se při prvním otevření, když uživatel nemá žádnou kategorii ani položku.
export const DEFAULT_CATEGORIES = [
  { name: 'IT / homeserver', icon: '🖥️' },
  { name: 'Terárium / gekoni', icon: '🦎' },
  { name: '3D tisk', icon: '🧵' },
];

let schemaReady = null;

export function ensureBuylistSchema(env) {
  if (!env.DB) return Promise.reject(new Error('D1 not bound'));
  if (!schemaReady) {
    schemaReady = env.DB.batch([
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS buy_categories (
        id          INTEGER PRIMARY KEY,
        owner_id    INTEGER NOT NULL,
        name        TEXT    NOT NULL,
        icon        TEXT,
        created_at  TEXT    NOT NULL
      )`),
      env.DB.prepare(
        `CREATE UNIQUE INDEX IF NOT EXISTS idx_buy_categories_owner_name
         ON buy_categories(owner_id, name COLLATE NOCASE)`,
      ),
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS buy_items (
        id          INTEGER PRIMARY KEY,
        owner_id    INTEGER NOT NULL,
        category_id INTEGER,
        name        TEXT    NOT NULL,
        priority    INTEGER NOT NULL DEFAULT 3 CHECK(priority BETWEEN 1 AND 5),
        price_czk   INTEGER,
        links       TEXT    NOT NULL DEFAULT '[]',
        note        TEXT,
        status      TEXT    NOT NULL DEFAULT 'open' CHECK(status IN ('open','bought')),
        created_at  TEXT    NOT NULL,
        updated_at  TEXT    NOT NULL,
        bought_at   TEXT
      )`),
      env.DB.prepare(
        `CREATE INDEX IF NOT EXISTS idx_buy_items_owner ON buy_items(owner_id, status, priority)`,
      ),
    ]).catch((e) => {
      schemaReady = null; // příští request to zkusí znovu
      throw e;
    });
  }
  return schemaReady;
}

// Společný začátek každého handleru: vlastník z middlewaru a hotové schema.
// Vrací { uid } nebo { error: Response }.
export async function begin(env, data) {
  // Middleware pouští dál jen ověřeného admina; tohle je pojistka pro případ,
  // že by se cesta v middlewaru někdy rozjela s cestou tady.
  const uid = data?.user?.id ?? null;
  if (uid === null) return { error: json({ error: 'Forbidden' }, 403) };
  if (!env.DB) return { error: json({ error: 'D1 not bound' }, 500) };
  await ensureBuylistSchema(env);
  return { uid };
}

export async function readBody(request) {
  try {
    const b = await request.json();
    return b && typeof b === 'object' && !Array.isArray(b) ? b : null;
  } catch {
    return null;
  }
}

export function idParam(request) {
  const raw = new URL(request.url).searchParams.get('id');
  const id = Number(raw);
  return raw !== null && Number.isInteger(id) && id > 0 ? id : null;
}

// ---------------------------------------------------------------------------
// Validace polí. Každá funkce vrací { value } nebo { error: 'kód' }.
// ---------------------------------------------------------------------------

export function text(raw, max, { required = false, missing = 'missing', tooLong = 'too_long' } = {}) {
  if (raw === undefined || raw === null) return required ? { error: missing } : { value: null };
  if (typeof raw !== 'string') return { error: missing };
  const v = raw.trim();
  if (!v) return required ? { error: missing } : { value: null };
  if (v.length > max) return { error: tooLong };
  return { value: v };
}

export function priority(raw) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 5) return { error: 'invalid_priority' };
  return { value: n };
}

export function price(raw) {
  if (raw === null || raw === undefined || raw === '') return { value: null };
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > LIMITS.price) return { error: 'invalid_price' };
  return { value: Math.round(n) };
}

/**
 * Odkaz do obchodu. Renderuje se jako <a href>, takže projde jen http(s):
 * javascript:, data: a podobné by šlo spustit kliknutím. Bez schématu
 * (alza.cz/…) se doplní https://.
 */
export function normalizeLink(raw) {
  if (typeof raw !== 'string') return null;
  let s = raw.trim();
  if (!s || s.length > LIMITS.link) return null;
  if (!/^[a-z][a-z0-9+.-]*:/i.test(s)) s = 'https://' + s.replace(/^\/+/, '');
  let u;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (!u.hostname.includes('.')) return null;
  if (u.username || u.password) return null; // https://alza.cz@zly.web/ by mátlo
  return u.toString();
}

export function links(raw) {
  if (raw === null || raw === undefined) return { value: [] };
  const list = typeof raw === 'string' ? raw.split(/\s+/) : raw;
  if (!Array.isArray(list)) return { error: 'invalid_link' };
  const out = [];
  for (const item of list) {
    if (typeof item === 'string' && !item.trim()) continue;
    const url = normalizeLink(item);
    if (!url) return { error: 'invalid_link' };
    if (!out.includes(url)) out.push(url);
  }
  if (out.length > LIMITS.links) return { error: 'too_many_links' };
  return { value: out };
}

/** Kategorie musí patřit stejnému vlastníkovi; null = bez kategorie. */
export async function categoryId(db, uid, raw) {
  if (raw === null || raw === undefined || raw === '') return { value: null };
  const id = Number(raw);
  if (!Number.isInteger(id)) return { error: 'unknown_category' };
  const row = await db
    .prepare(`SELECT id FROM buy_categories WHERE id = ? AND owner_id = ?`)
    .bind(id, uid)
    .first();
  return row ? { value: id } : { error: 'unknown_category' };
}

// ---------------------------------------------------------------------------
// Výstup
// ---------------------------------------------------------------------------

export const ITEM_COLS = `id, category_id, name, priority, price_czk, links, note, status,
  created_at, updated_at, bought_at`;

export function itemOut(row) {
  if (!row) return null;
  let parsed = [];
  try {
    parsed = JSON.parse(row.links || '[]');
  } catch {
    // poškozený řádek: radši bez odkazů než 500 pro celý seznam
  }
  return { ...row, links: Array.isArray(parsed) ? parsed : [] };
}
