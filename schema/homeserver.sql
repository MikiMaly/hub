-- Modul Servery: referenční schema. Funkce si tabulky zakládají samy
-- (ensureHsSchema ve functions/_homeserver.js), ručně se tohle spouštět nemusí.

CREATE TABLE IF NOT EXISTS hs_hosts (
  id            TEXT PRIMARY KEY,   -- 'dellserver', 'nextcloud', 'piserver'
  label         TEXT,
  token_hash    TEXT NOT NULL,      -- SHA-256 tokenu; token se ukáže jen při založení
  parent_id     TEXT,               -- jinak se dopočítá z výpisu VM Proxmoxu (shoda jména)
  created_at    TEXT NOT NULL,
  retired_at    TEXT,               -- vyřazený stroj se nehlídá, historie zůstává
  last_seen_at  TEXT,               -- kdy hub přijal poslední report (čas hubu)
  report        TEXT,               -- poslední report, JSON
  alerts        TEXT,               -- vyhodnocená varování včetně 'since', JSON
  agent_version TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_hs_hosts_token ON hs_hosts(token_hash);

-- Fáze 2: změny stavu (historie, notifikace)
CREATE TABLE IF NOT EXISTS hs_events (
  id        INTEGER PRIMARY KEY,
  host_id   TEXT    NOT NULL,
  ts        TEXT    NOT NULL,
  kind      TEXT    NOT NULL,       -- 'raised' | 'cleared' | 'offline' | 'online' | 'reboot' | 'moved'
  key       TEXT    NOT NULL,
  severity  TEXT,
  message   TEXT    NOT NULL,
  notified  INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_hs_events_host_ts ON hs_events(host_id, ts);

-- Fáze 2: hodinové vzorky (trend, odhad zaplnění)
CREATE TABLE IF NOT EXISTS hs_samples (
  host_id TEXT NOT NULL,
  ts      TEXT NOT NULL,
  metric  TEXT NOT NULL,
  value   REAL NOT NULL,
  PRIMARY KEY (host_id, metric, ts)
);

-- Fáze 2: ztlumená varování
CREATE TABLE IF NOT EXISTS hs_acks (
  key        TEXT PRIMARY KEY,
  until      TEXT,
  note       TEXT,
  created_at TEXT NOT NULL
);
