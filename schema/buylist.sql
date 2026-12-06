-- Modul Buylist: referenční schema. Funkce si tabulky zakládají samy
-- (ensureBuylistSchema ve functions/_buylist.js), ručně se tohle spouštět nemusí.
-- Návrh: docs/superpowers/specs/2026-12-06-buylist-design.md

CREATE TABLE IF NOT EXISTS buy_categories (
  id          INTEGER PRIMARY KEY,
  owner_id    INTEGER NOT NULL,     -- users.id
  name        TEXT    NOT NULL,     -- 'IT / homeserver', 'Terárium / gekoni', '3D tisk'
  icon        TEXT,                 -- emoji
  created_at  TEXT    NOT NULL
);
-- Stejný název u jednoho vlastníka jen jednou, bez ohledu na velikost písmen (ASCII).
CREATE UNIQUE INDEX IF NOT EXISTS idx_buy_categories_owner_name
  ON buy_categories(owner_id, name COLLATE NOCASE);

CREATE TABLE IF NOT EXISTS buy_items (
  id          INTEGER PRIMARY KEY,
  owner_id    INTEGER NOT NULL,     -- users.id
  category_id INTEGER,              -- buy_categories.id, NULL = bez kategorie
  name        TEXT    NOT NULL,
  priority    INTEGER NOT NULL DEFAULT 3 CHECK(priority BETWEEN 1 AND 5),  -- 1 = hned
  price_czk   INTEGER,              -- orientační cena, NULL = nevím
  links       TEXT    NOT NULL DEFAULT '[]',  -- JSON pole http(s) URL, max 5
  note        TEXT,
  status      TEXT    NOT NULL DEFAULT 'open' CHECK(status IN ('open','bought')),
  created_at  TEXT    NOT NULL,
  updated_at  TEXT    NOT NULL,
  bought_at   TEXT                  -- vyplněné jen u status = 'bought'
);
CREATE INDEX IF NOT EXISTS idx_buy_items_owner ON buy_items(owner_id, status, priority);
