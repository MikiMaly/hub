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

-- Fáze 2: změny stavu (historie, notifikace). Retence 180 dní.
CREATE TABLE IF NOT EXISTS hs_events (
  id        INTEGER PRIMARY KEY,
  host_id   TEXT    NOT NULL,       -- '' = zvenku (veřejné adresy)
  ts        TEXT    NOT NULL,
  kind      TEXT    NOT NULL,       -- 'raised' | 'cleared' | 'offline' | 'online' | 'reboot' | 'moved' | 'test'
  key       TEXT    NOT NULL,
  severity  TEXT,
  message   TEXT    NOT NULL,
  notified  INTEGER NOT NULL DEFAULT 0  -- 0 čeká, 1 odesláno, 2 neposílá se, 3 prošlé
);
CREATE INDEX IF NOT EXISTS idx_hs_events_host_ts ON hs_events(host_id, ts);
CREATE INDEX IF NOT EXISTS idx_hs_events_pending ON hs_events(notified) WHERE notified = 0;
CREATE INDEX IF NOT EXISTS idx_hs_events_ts ON hs_events(ts);

-- Fáze 2: hodinové vzorky (trend, odhad zaplnění). Retence 90 dní.
-- metric: 'fs:/:used', 'storage:local-lvm:used', 'zfs:ssd:alloc' (bajty), 'temp:cpu' (°C)
CREATE TABLE IF NOT EXISTS hs_samples (
  host_id TEXT NOT NULL,
  ts      TEXT NOT NULL,            -- zaokrouhleno na celou hodinu
  metric  TEXT NOT NULL,
  value   REAL NOT NULL,
  PRIMARY KEY (host_id, metric, ts)
);
CREATE INDEX IF NOT EXISTS idx_hs_samples_ts ON hs_samples(ts);

-- Fáze 2: ztlumená varování
CREATE TABLE IF NOT EXISTS hs_acks (
  key        TEXT PRIMARY KEY,      -- '<stroj>:<klíč varování>', zvenku ':public:<adresa>'
  until      TEXT,                  -- NULL = natrvalo
  note       TEXT,
  created_at TEXT NOT NULL
);

-- Fáze 2+3: drobný stav modulu jako JSON pod klíčem:
-- 'trend:<stroj>' (sparkliny a sklon pro odhad, přepočet 1× za hodinu), 'moved'
-- (přesunuté služby), 'public' (kontrola adres z cronu), 'cron' (stav Workeru),
-- 'notify_test' (poslední testovací zpráva), 'cleanup' (hodina posledního úklidu).
CREATE TABLE IF NOT EXISTS hs_meta (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
