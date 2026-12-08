# Servery: stav domácích serverů na jednom místě

Datum: 2026-11-29
Stav: fáze 1 implementována a nasazena 2026-11-29 (agent `agent/`, API `functions/api/servery/`, pravidla `functions/_homeserver.js`, stránka `src/pages/ServeryPage.tsx`); fáze 2 a 3 implementovány 2026-11-29 (Worker `workers/servery-cron/`, testy `tests/`), čekají na nasazení; fáze 4 čeká
Modul: „Servery", `/private/servery`, jen admin

## Problém

Doma běží Proxmox server `dellserver` s virtuálními stroji a Raspberry Pi `piserver`.
Dell postupně přebírá všechno, co dnes běží na Pi. Jestli všechno běží, jestli není
software zastaralý a jestli nedochází místo nebo neodchází disk, dnes zjistím, až když
se něco rozbije:

- **28. 11.** vypadl NVMe disk v Dellu, root se přepnul jen pro čtení a Nextcloud
  s ONLYOFFICE spadly (zvenku Cloudflare 1033). SMART byl čistý, ale v logu jádra se
  předtím opakovaly opravitelné chyby PCIe na sběrnici disku.
- **29. 11.** se Nextcloud zasekl na náhledech: všichni PHP workeři čekali jeden na
  druhého a web vracel timeouty.

V obou případech šlo problém poznat dřív, jen se na to nikdo nedíval. Grafana na Pi
ukazuje jen data z Garminu a řádek „Domácí server" na `/private` jsou odkazy ven.

## Co doma běží (stav 29. 11. 2026)

| Stroj | Co to je | Hlavní služby |
|---|---|---|
| `dellserver` | Dell OptiPlex 5000 SFF, i5-12500, 32 GB, Proxmox VE 9.3 | VM a kontejnery, úložiště, noční zálohy VM (`nightly-vms`) |
| ↳ `nextcloud` | VM 101, Debian 13 | Nextcloud 35 (Apache, PHP 8.4-FPM, MariaDB, Redis), cloudflared tunel `dellserver` pro cloud.mmaly.cz a office.mmaly.cz |
| ↳ `onlyoffice` | VM 102, Debian 12 | ONLYOFFICE Docs |
| `piserver` | Raspberry Pi 4 (4 GB), Debian 13, hostname `homeserver` | Docker: homeassistant, pihole (**DNS pro celou síť, i pro Dell**), vaultwarden, influxdb, grafana, garmin-fetch-data, pancakeslicer. Systémově tailscale a cloudflared tunel `homeserver` pro vault.mmaly.cz a dash.mmaly.cz |

Disky Dellu jsou **bez RAIDu**. Každý disk je jediná kopie toho, co je na něm.

| Disk | Na něm | K čemu |
|---|---|---|
| NVMe WD_BLACK SN770 2 TB | ext4 + LVM-thin (`local`, `local-lvm`) | Proxmox, systémové disky VM |
| SATA SSD WD Red SA500 2 TB | ZFS pool `ssd` | data Nextcloudu, archiv |
| HDD WD Red 3 TB | ZFS pool `hdd` | `hdd/data`, zálohy VM (`hdd-backup`) |

**Přesun z Pi (plán):** Home Assistant → HAOS VM, Pi-hole → LXC (převezme jeho adresu),
vaultwarden, grafana, influxdb, garmin-fetch-data a pancakeslicer → Docker VM.
**Pi po přesunu zůstane jako záložní DNS** (druhý Pi-hole), takže ho modul hlídá dál.

Co z toho plyne pro návrh:

- **Strojů bude přibývat a služby se budou stěhovat.** Stroje se proto přidávají z webu
  (token v D1, ne Pages secret) a služba se pozná podle jména, ne podle stroje.
- **Disky nemají redundanci.** Chyby SMART, ZFS a PCIe jsou urgentní, ne kosmetika.
  A jak ukázal 28. 11., SMART nestačí, hlídat se musí i stav řadiče a chyby sběrnice.
- **HAOS agenta mít nebude.** Zkontroluje ho agent na Dellu přes API Home Assistantu.
- **Pi-hole je DNS pro celou síť** a po přesunu budou dva (hlavní v LXC na Dellu,
  záložní na Pi). Každý potřebuje vlastní kontrolu „odpovídá na dotazy", nestačí
  „kontejner běží".
- Prometheus doma neběží, takže si hub ukládá vzorky pro trendy sám.

## Cíle

1. **Semafor na jeden pohled**: je všude všechno v pořádku, včetně VM?
2. **Služby**: každá služba up/down, od kdy, restarty, health check. Navíc pohled zvenku:
   odpovídají cloud.mmaly.cz, office.mmaly.cz, vault.mmaly.cz a dash.mmaly.cz?
3. **Aktuálnost SW**: balíčky na každém stroji (bezpečnostní zvlášť), Proxmox, nové verze
   Docker images, Nextcloud a jeho aplikace, nové jádro, které čeká na restart.
4. **Disky**: zaplnění filesystémů, úložišť Proxmoxu, LVM-thin a ZFS poolů, odhad zaplnění,
   SMART, stav NVMe a chyby PCIe, poslední zálohy VM.
5. **Varování seřazená podle závažnosti**, každé s konkrétní radou, co udělat.

Ne-cíle (v1):

- Nahrazovat Grafanu.
- Ovládat servery z webu (restart, update). Modul v1 jen čte.
- Logy služeb (kromě počítání konkrétních chybových řádků, viz níže).

## Princip: stroje posílají, hub jen čte

Na každém linuxovém stroji (Proxmox host, každá VM a LXC, Pi) běží malý **agent**
(systemd timer, každých 5 minut). Sebere stav a pošle ho jedním POSTem na
`/api/servery/report` s tokenem daného stroje. Hub report uloží do D1 a vyhodnotí
varování. Stránka čte z D1 a navíc sama zkontroluje veřejné adresy.

Proč push, a ne aby se hub ptal serverů:

- **Doma se nic neotevírá dovnitř.** Žádný nový tunel, port ani Access aplikace.
  Agentovi stačí odchozí HTTPS.
- **Výpadek je vidět.** Když stroj spadne nebo vypadne domácí internet, hub ví
  „poslední zpráva před 40 min", a to je samo o sobě nejdůležitější varování.
- Pages Functions nemají cron a do domácí sítě nedosáhnou.
- Stejný vzor už v hubu je: `/api/signals` (bot s Bearer tokenem).

Cena: data jsou až 5 minut stará. Pro admin přehled to stačí.

```
dellserver (Proxmox) ──┐
  ├ nextcloud (VM) ────┤  hub-agent, timer 5 min
  ├ onlyoffice (VM) ───┼─ POST /api/servery/report ─►  Pages Function ─►  D1
  └ docker, pihole … ──┤  Authorization: Bearer <token stroje>                ▲
piserver ──────────────┘                                                      │
                                                                              │
prohlížeč (admin) ── GET /api/servery ── + kontrola veřejných adres ───────┘

(fáze 3) Worker s cronem: stroj mlčí > 15 min, veřejná adresa nejde → notifikace
```

## Stroje a služby

- **Stroj** je cokoli, kde běží agent. Má id (`dellserver`, `nextcloud`, `piserver`…),
  vlastní token a případně rodiče.
- **VM a LXC** z výpisu Proxmoxu se k agentovi přiřadí podle jména (VM `nextcloud` ↔
  agent `nextcloud`) a na stránce visí pod svým hostem. VM bez agenta (HAOS) se ukáže se
  stavem z Proxmoxu a s kontrolami, které za ni dělá host.
- **Služba** má klíč `typ:jméno` (`docker:vaultwarden`, `systemd:cloudflared`). Když se
  objeví na jiném stroji a na původním zmizí, je to **přesun, ne výpadek**: stránka ukáže
  „přesunuto z piserveru" a varování „služba zmizela" se nevyhlásí.
- **Přidání stroje** z webu: „Přidat stroj" → hub vygeneruje token a jednou ho ukáže
  spolu s instalačním příkazem. V D1 je jen hash. Stejně tak „Nový token" pro rotaci.
- **Vyřazení stroje** (zrušená VM, stroj mimo provoz): přestane se hlídat a nehlásí se jako offline,
  historie zůstane a token přestane platit.

## Agent

`agent/hub-agent.py` v tomhle repu. Python 3 jen se standardní knihovnou (je na
Raspberry Pi OS, Debianu i Proxmoxu), jeden soubor, verze v konstantě `AGENT_VERSION`.
`agent/install.sh` ho zkopíruje do `/opt/hub-agent`, založí `/etc/hub-agent/config.json`
(práva 600, je v něm token) a zapne `hub-agent.service` + `hub-agent.timer`.
**Instalace na Pi nesmí restartovat Docker**: nemá `live-restore`, takže restart Dockeru
shodí Pi-hole a s ním DNS celé sítě. Agent Docker jen čte.

Běží jako root, protože `smartctl`, `zpool`, `pvesh` a Docker socket ho potřebují.
Systemd ho omezí (`ProtectSystem=strict`, `ProtectHome=read-only`, `NoNewPrivileges=yes`,
`PrivateTmp=yes`, zápis jen do `/var/lib/hub-agent` na cache). Agent nic nemění, jen čte.
Posílá jen pole z pevného seznamu: žádné proměnné prostředí kontejnerů, příkazové řádky
ani obsah logů.

Které části sběru se zapnou, pozná agent sám (je tu `pvesh`? `docker`? `vcgencmd`?).
Kontroly aplikací (HTTP, DNS, Nextcloud…) jsou v configu daného stroje.

### Sběr na každém stroji

| Oblast | Co | Jak |
|---|---|---|
| Systém | OS, jádro, uptime, load a počet jader, RAM a swap, teplota CPU, root FS jen pro čtení | `/etc/os-release`, `/proc/*`, `/sys/class/thermal`, `/sys/class/hwmon`, `/proc/mounts` |
| Systém (Pi) | podpětí a throttling, teď i od bootu | `vcgencmd get_throttled` |
| systemd | stav, od kdy, restarty vyjmenovaných jednotek **a navíc všechny `failed`** | `systemctl show`, `systemctl --failed` |
| Docker | všechny kontejnery včetně zastavených: stav, exit code, health, restarty, image | `docker ps -a`, `docker inspect` |
| HTTP | kód, latence, volitelně očekávané tělo, timeout 5 s | `urllib` |
| DNS | odpovídá server na dotaz? | ruční DNS dotaz přes UDP (bez závislosti na `dig`) |
| Balíčky | čekající aktualizace, z toho bezpečnostní, seznam s verzemi; stáří seznamu balíčků | `apt list --upgradable`, mtime `/var/lib/apt/lists` |
| Restart | běžící jádro vs. nejnovější nainstalované stejné varianty; `needrestart`, pokud je | `uname -r`, `/lib/modules`, `needrestart -b` |
| Docker images | má registry pod stejným tagem novější image? | 1× za 6 h HEAD manifestu (Docker Hub, ghcr.io, lscr.io), výsledek v cache |
| Filesystémy | velikost, obsazeno, inody; bez tmpfs/overlay/squashfs | `df -PT`, `df -Pi` |
| SMART | verdikt, teplota, odpracované hodiny, vybrané atributy, NVMe opotřebení a chyby | `smartctl --scan-open` a `smartctl --json -a -n standby`, 1× za hodinu |
| Zálohy a pravidelné úlohy | stáří souboru nebo složky vs. limit | mtime (`freshness` v configu) |

- **`apt update` agent nespouští.** Seznam balíčků obnovuje systémový `apt-daily.timer`.
  Agent jen hlásí, jak je seznam starý.
- **Restart:** Debian ani Proxmox nezakládá `/var/run/reboot-required` spolehlivě, proto
  porovnání jader.
- **SMART s `-n standby`**, aby agent nebudil HDD. SMART se čte jen tam, kde jsou fyzické
  disky (Proxmox host, Pi), ve VM ne.
- **Nové verze images**: digest lokálního image proti digestu stejného tagu v registry.
  U `latest`/`stable` to znamená „vyšla nová verze", u pevného tagu ne (fáze 4).

### Navíc na Proxmox hostu

| Co | Jak |
|---|---|
| VM a LXC: stav, uptime, CPU, RAM, autostart | `pvesh get /cluster/resources --type vm`, `onboot` z configu |
| Úložiště Proxmoxu: obsazení | `pvesh get /nodes/<node>/storage` |
| LVM-thin: obsazení dat **a metadat** | `lvs --reportformat json -o lv_name,data_percent,metadata_percent` |
| ZFS pooly: stav, chyby read/write/checksum, obsazení, fragmentace, poslední scrub | `zpool list -Hp`, `zpool status -p` |
| Zálohy: poslední záloha každé VM a CT a výsledek poslední úlohy | obsah `hdd-backup` (`pvesh … /content --content backup`), úlohy vzdump |
| NVMe: stav řadiče a chyby PCIe disku a jeho root portu | `/sys/class/nvme/*/state`, čítače `aer_dev_correctable` / `aer_dev_nonfatal` / `aer_dev_fatal` |
| Oprava NVMe z 28. 11. je pořád aktivní | `/proc/cmdline` obsahuje `nvme_core.default_ps_max_latency_us=0` |
| HAOS (až vznikne) | REST API Home Assistantu s dlouhodobým tokenem: entity `update.*` (Core, OS, Supervisor, doplňky) a jestli HA odpovídá |

### Kontroly aplikací

- **Nextcloud** (agent ve VM `nextcloud`):
  - `status.php`: údržbový režim, potřeba upgradu DB, verze.
  - 1× za 6 h `occ update:check` (nová verze Nextcloudu a aplikací) a
    `occ setupchecks --output=json` (varování z Přehledu kontrol).
  - Poslední běh `nextcloudcron.timer`.
  - Řádky „reached pm.max_children" v logu PHP-FPM od minulého reportu. Takhle
    vypadalo zaseknutí 29. 11.
  - Je připojené externí úložiště s archivem (virtiofs)?
- **ONLYOFFICE** (agent ve VM `onlyoffice`): `GET /healthcheck` vrací `true`.
- **Pi-hole**: DNS dotaz z Pi i z Dellu, ať je vidět i pohled odjinud. Po přesunu se
  ptá obou serverů, hlavního (LXC na Dellu) i záložního (Pi). Jestli se mají mezi nimi
  synchronizovat seznamy blokování, se řeší při přesunu, modul jen hlídá, že oba odpovídají.
- **Garmin**: stáří logu refetch skriptu (cron 2× denně) přes `freshness`.

### Konfigurace

Příklad pro Pi (skutečné configy jsou jen na strojích, v repu je `config.example.json`):

```json
{
  "host": "piserver",
  "url": "https://mmaly.cz/api/servery/report",
  "token": "…",
  "systemd": ["cloudflared", "tailscaled"],
  "docker": "all",
  "http": [
    { "name": "Home Assistant", "url": "http://127.0.0.1:8123", "link": "http://homeserver.local:8123" },
    { "name": "Pi-hole admin", "url": "http://127.0.0.1:8081/admin", "link": "http://homeserver.local:8081/admin" }
  ],
  "dns": [{ "name": "Pi-hole", "server": "127.0.0.1", "query": "mmaly.cz" }],
  "freshness": [{ "name": "Garmin refetch", "path": "/home/<user>/docker/garmin-refetch.log", "max_hours": 13 }]
}
```

`link` je adresa, kterou stránka u služby nabídne k otevření.

### Report

Jeden JSON, typicky 10–40 kB. Zkrácený příklad z Proxmox hostu:

```json
{
  "v": 1, "agent": "0.1.0", "host": "dellserver", "collected_at": "2026-11-29T10:05:00Z",
  "system": { "os": "Proxmox VE 9.3.1", "kernel": "7.0.14-30-pve", "kernel_latest": "7.0.14-30-pve",
              "uptime_s": 120000, "load": [0.6, 0.5, 0.5], "cpus": 12,
              "mem": { "total": 3.4e10, "available": 1.3e10 }, "temp_c": 41, "root_ro": false },
  "guests": [
    { "vmid": 101, "type": "qemu", "name": "nextcloud", "status": "running", "onboot": true,
      "uptime_s": 98000, "last_backup": "2026-11-29T03:30:41Z", "backup_ok": true },
    { "vmid": 102, "type": "qemu", "name": "onlyoffice", "status": "running", "onboot": true,
      "uptime_s": 41000, "last_backup": "2026-11-29T03:31:02Z", "backup_ok": true }
  ],
  "storage": [
    { "id": "local-lvm", "type": "lvmthin", "total": 1.8e12, "used": 4.1e11, "meta_pct": 3.2 },
    { "id": "ssd", "type": "zfspool", "total": 1.9e12, "used": 7.8e11 }
  ],
  "zfs": [
    { "pool": "ssd", "health": "ONLINE", "cap_pct": 41, "frag_pct": 2, "errors": { "read": 0, "write": 0, "cksum": 0 },
      "scrub_end": "2026-11-09T02:31:00Z" }
  ],
  "nvme": [{ "dev": "nvme0", "state": "live", "aer_correctable": 0, "aer_fatal": 0 }],
  "cmdline_nvme_fix": true,
  "services": [ { "type": "systemd", "name": "pveproxy", "state": "active", "since": "…", "restarts": 0 } ],
  "updates": { "apt": { "total": 7, "security": 1, "lists_age_h": 9, "packages": [] } },
  "filesystems": [ { "mount": "/", "fs": "ext4", "size": 1.0e11, "used": 1.4e10, "inodes_pct": 4 } ],
  "disks": [
    { "dev": "/dev/nvme0", "model": "WD_BLACK SN770 2TB", "kind": "nvme",
      "smart": { "passed": true, "temp_c": 44, "power_on_h": 9100, "wear_pct": 1, "media_errors": 0, "critical_warning": 0 } }
  ]
}
```

## Datový model

D1, sdílená databáze `DB`, tabulky s prefixem `hs_`. Schema si funkce zakládají samy
(stejně jako `ensureSchema` v `functions/_users.js`), referenční podoba
`schema/homeserver.sql`.

```sql
CREATE TABLE hs_hosts (
  id            TEXT PRIMARY KEY,   -- 'dellserver', 'nextcloud', 'piserver'
  label         TEXT,
  token_hash    TEXT NOT NULL,      -- SHA-256 tokenu; token se ukáže jen při založení
  parent_id     TEXT,               -- z výpisu VM Proxmoxu (shoda jména) nebo z configu
  created_at    TEXT NOT NULL,
  retired_at    TEXT,               -- vyřazený stroj se nehlídá, historie zůstává
  last_seen_at  TEXT,               -- kdy hub přijal poslední report (čas hubu)
  report        TEXT,               -- poslední report, JSON
  alerts        TEXT,               -- vyhodnocená varování včetně 'since', JSON
  agent_version TEXT
);

-- Změny stavu, ne každý report. Zdroj pro Historii a notifikace.
CREATE TABLE hs_events (
  id        INTEGER PRIMARY KEY,
  host_id   TEXT    NOT NULL,
  ts        TEXT    NOT NULL,
  kind      TEXT    NOT NULL,       -- 'raised' | 'cleared' | 'offline' | 'online' | 'reboot' | 'moved'
  key       TEXT    NOT NULL,       -- 'svc:docker:pihole', 'zfs:ssd:errors', 'nvme:nvme0:aer'
  severity  TEXT,                   -- 'danger' | 'warning' | 'info'
  message   TEXT    NOT NULL,
  notified  INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_hs_events_host_ts ON hs_events(host_id, ts);

-- Jeden vzorek za hodinu na metriku. Trend, odhad zaplnění, sparkliny.
CREATE TABLE hs_samples (
  host_id TEXT NOT NULL,
  ts      TEXT NOT NULL,            -- zaokrouhleno na celou hodinu
  metric  TEXT NOT NULL,            -- 'fs:/:used', 'storage:local-lvm:used', 'zfs:ssd:alloc', 'temp:cpu'
  value   REAL NOT NULL,
  PRIMARY KEY (host_id, metric, ts)
);

-- Ztlumená varování: „vím o tom" do data nebo natrvalo (fáze 2).
CREATE TABLE hs_acks (
  key        TEXT PRIMARY KEY,      -- '<host>:<klíč varování>'
  until      TEXT,                  -- NULL = natrvalo
  note       TEXT,
  created_at TEXT NOT NULL
);
```

Retence: události 180 dní, vzorky 90 dní. Úklid při zápisu reportu, nejvýš 1× za hodinu.

**Implementace fáze 2 a 3 (doplněno 2026-11-29):**

- Navíc tabulka `hs_meta (key, value JSON, updated_at)` na drobný stav: trend každého
  stroje (`trend:<stroj>`), přesunuté služby, kontrola adres z cronu, stav cronu, poslední
  testovací zpráva a hodina posledního úklidu. D1 účtuje přečtené řádky, proto se 14 dní
  vzorků čte jen 1× za hodinu na stroj (při zápisu vzorků) a stránka čte hotový trend.
- Indexy navíc: neodeslané události (`notified = 0`, částečný index), `hs_events(ts)` a
  `hs_samples(ts)` pro úklid.
- `hs_events.notified`: 0 čeká, 1 odesláno, 2 neposílá se podle pravidel, 3 prošlé
  (starší než hodina: Worker ještě neběžel nebo Telegram nešel). `host_id = ''` jsou
  události zvenku, `kind = 'test'` testovací zpráva ze stránky.
- Ochrana proti blikání platí i pro zhoršení (varování → urgentní) a pro vyřešení:
  zmizelé varování čeká jeden report schované a „vyřešeno" se zapíše, až se nevrátí.
  Přírůstky od minulého reportu (nové chyby PCIe, restart služby, UDMA CRC, `max_children`)
  jsou vidět jen jeden report, proto se zapíšou hned a „vyřešeno" u nich není.

**Proč D1, a ne KV:** při 4–7 strojích a reportu každých 5 minut je to přes 1 000 zápisů
denně jen do `hs_hosts`. KV má ve free tarifu 1 000 zápisů denně a čtení může být až
minutu staré. D1 má 100 000 zápisů denně a databáze už je navázaná.

**Tokeny:** náhodných 32 B (base64url), v D1 jen SHA-256. Hub najde stroj podle hashe
tokenu z hlavičky a `host` v reportu se s ním musí shodovat. Vyřazený stroj nebo stroj
s novým tokenem starý token neprojde.

## Vyhodnocení varování

Pravidla běží **v hubu** při příjmu reportu (`functions/_homeserver.js`), ne v agentovi.
Prahy se tak mění deployem hubu, bez sahání na stroje.

Každé varování má `{key, severity, title, detail, hint, since}`. Hub ho porovná se
seznamem z minulého reportu: nové = událost `raised`, zmizelé = `cleared`, trvající si
nese původní `since`. Díky `since` jdou spočítat pravidla typu „čeká déle než 3 dny".

**Proti blikání:** na stránce se varování ukáže hned, ale do historie (a později do
notifikací) se zapíše, až když trvá 2 reporty po sobě. Výjimka: věci, které se
neopraví samy (chyby ZFS, NVMe mimo `live`, root jen pro čtení), se zapíšou hned.

| Oblast | Varování (meruňka) | Urgentní (malina) |
|---|---|---|
| Stroj | verze agenta starší než aktuální (info) | bez reportu déle než 15 min (= 3 vynechané) |
| VM / CT | běží, ale její agent mlčí > 15 min | má autostart a neběží |
| Služba | restartuje se, `unhealthy`, HTTP odpověď > 3 s, zmizela a neobjevila se jinde | `inactive`/`failed`/`exited`, HTTP chyba nebo timeout |
| DNS | odpověď > 500 ms; po přesunu: záložní DNS na Pi neodpovídá | neodpovídá žádný Pi-hole (celá síť je bez DNS, Dell taky); do přesunu: Pi-hole na Pi neodpovídá |
| Zvenku | odpověď > 3 s | 5xx nebo Cloudflare 1033 (tunel je dole) |
| Balíčky | bezpečnostní aktualizace čekají > 3 dny, nové jádro čeká na restart > 7 dní, seznam balíčků starší než 3 dny, OS bez podpory | bezpečnostní aktualizace čekají > 14 dní |
| Aplikace | (info, akvamarín) nová verze image, Nextcloudu nebo aplikace, aktualizace v HAOS | — |
| Filesystém, úložiště | ≥ 80 %, inody ≥ 80 %, odhad zaplnění < 30 dní | ≥ 90 %, odhad zaplnění < 7 dní |
| LVM-thin | data ≥ 80 %, metadata ≥ 70 % | data ≥ 90 %, metadata ≥ 85 % |
| ZFS | obsazení ≥ 80 %, scrub starší než 35 dní | stav ≠ ONLINE, jakákoli chyba read/write/checksum |
| NVMe a PCIe | chyby PCIe přibývají, oprava NVMe v `/proc/cmdline` chybí | řadič není `live`, root FS jen pro čtení |
| SMART | teplota HDD > 50 °C / NVMe > 70 °C, Reallocated (5) > 0, UDMA CRC (199) přibývá, NVMe opotřebení ≥ 80 % | verdikt FAILED, Pending (197) > 0, Offline Uncorrectable (198) > 0, Reallocated přibývá, NVMe `critical_warning` ≠ 0 nebo `media_errors` > 0 |
| Zálohy VM | poslední záloha starší než 26 h | poslední úloha selhala, VM nemá žádnou zálohu |
| Nextcloud | údržbový režim, cron neběžel > 15 min, chyby v Přehledu kontrol, PHP-FPM narazil na `max_children`, archiv není připojený | `status.php` neodpovídá, potřeba upgradu DB |
| ONLYOFFICE | — | `/healthcheck` ≠ `true` |
| Systém | CPU > 80 °C, load15 > 1,5 × počet jader, dostupná RAM < 10 %, swap > 50 %, Pi throttling od bootu | CPU > 90 °C, Pi podpětí právě teď |
| Pravidelné úlohy | starší než `max_hours` | starší než 2 × `max_hours` |

Rady (`hint`) jsou konkrétní pro tyhle stroje, například:

- **Chyby PCIe u NVMe:** „Stejně to začalo před výpadkem disku 28. 11. Zkontroluj
  usazení NVMe, případně nastavení BIOSu."
- **Chyba v ZFS poolu:** „Pool má jen jeden disk, takže se poškozené soubory samy
  neopraví. `zpool status -v ssd` je vypíše."
- **Plná metadata LVM-thin:** „Když dojdou, rozbije se thin pool a s ním disky všech VM."
- **`max_children` v Nextcloudu:** „Fronta PHP je plná, jako při zaseknutí náhledů 29. 11."
- **docker-ce mezi aktualizacemi na Pi:** „Docker na Pi nemá live-restore. Upgrade
  restartuje všechny kontejnery včetně Pi-hole a celá síť bude chvíli bez DNS."
- **Pending sektory:** „Disk nedokáže přečíst část dat. Zkontroluj zálohu a naplánuj výměnu."
- **UDMA CRC:** „Typicky vadný nebo uvolněný SATA kabel, ne disk."

**Vědomě bez zálohy:** data Nextcloudu (disk VM vyjmutý ze záloh) a archiv na `ssd`
dnes nemají druhou kopii. Stránka to ukáže jako informaci u disků, ne v seznamu „Pozor"
a ne v notifikacích (rozhodnuto 2026-11-29).

**Odhad zaplnění:** lineární regrese obsazení přes posledních 14 dní hodinových vzorků.
Počítá se jen při alespoň 3 dnech dat a když obsazení roste. Ukazuje se zaokrouhleně
(„plný za ~3 týdny").

## Pohled zvenku

`GET /api/servery` při načtení stránky zkontroluje veřejné adresy (paralelně, timeout
5 s, výsledek drží 60 s):

| Adresa | V pořádku, když |
|---|---|
| `https://cloud.mmaly.cz/status.php` | 200 a `installed: true`, `maintenance: false` |
| `https://office.mmaly.cz/healthcheck` | tělo `true` |
| `https://vault.mmaly.cz/alive` | 200 |
| `https://dash.mmaly.cz/` | 2xx nebo 3xx (je za Cloudflare Access, přesměrování na přihlášení znamená, že tunel žije) |

530 / chyba 1033 znamená, že je dole tunel nebo stroj za ním. Seznam adres je
v `functions/_homeserver.js`. Ve fázi 3 totéž hlídá cron i bez otevřené stránky.

## API

| Metoda a cesta | Kdo | Co |
|---|---|---|
| `POST /api/servery/report` | agent, Bearer token stroje | uloží report, vyhodnotí varování, zapíše události a vzorky; vrátí `{ok: true}` |
| `GET /api/servery` | admin | stroje s posledním reportem, varováními, stavem online/offline (počítá se při čtení z `last_seen_at`), vzorky pro sparkliny, výsledek kontroly veřejných adres |
| `GET /api/servery?summary=1` | admin | jen počty varování, pro dlaždici na `/private` (bez kontroly veřejných adres) |
| `POST /api/servery/hosts` | admin | založí stroj, vrátí token (jen jednou) |
| `POST /api/servery/hosts/:id/token` | admin | nový token, starý přestane platit |
| `POST /api/servery/hosts/:id/retire` | admin | vyřadí stroj |
| `GET /api/servery/events?host=&before=` | admin | historie, stránkovaná podle id (`before` = id poslední načtené, odpověď vrací `next`) (fáze 2) |
| `POST /api/servery/acks` | admin | ztlumí varování `{host, key, days?, note?}`, bez `days` natrvalo (fáze 2) |
| `DELETE /api/servery/acks?host=&key=` | admin | zruší ztlumení (fáze 2) |
| `POST /api/servery/notify-test` | admin | zařadí testovací zprávu, pošle ji cron (fáze 3) |
| `POST /api/servery/notify` | webhook stroje, Bearer token stroje | jednorázové oznámení `{severity, title, message?, type?}` (Proxmox: selhaná záloha, pošta pro roota); zapíše událost `raised` s klíčem `notify:<type>`, `error` jde na Telegram jako urgentní, `warning` a `unknown` jako varování, ostatní jen do historie; nejvýš 12 za 10 minut na stroj |

Report: tělo max 256 kB, kontrola tvaru (neznámé klíče se zahodí, řetězce se zkrátí,
seznamy mají strop), nejvýš 1 report za minutu na stroj (jinak 429, přes `hit()`).
Pro „online" se bere čas přijetí v hubu, ne `collected_at`, takže rozjeté hodiny na
stroji nevadí.

**Middleware:** `/private/servery` a `/api/servery` patří do `ADMIN_PATHS`.
Pozor, `under()` by jako admin cestu chytil i `/api/servery/report`, kam agent chodí
bez session. Middleware proto dostane seznam cest s vlastním ověřením tokenem, které
pustí dál dřív, než kontroluje session.

Modul **není** v `MODULES`: je jen pro admina, stejně jako platby. Na `/` se neobjeví
ani jako zamčený název.

## UI: `/private/servery`

`TopBar` se štítkem „admin" (malina), `PageHeader` s `back="/private"`, eyebrow
„Admin · Domácí servery", titulek „Servery." s malinovou tečkou, `<title>` „Servery". Vpravo v hlavičce
„poslední report před 2 min", odkaz na Grafanu a „Přidat stroj".

```
┌────────────────────────────────────────────────────────────────────────────────────────┐
│ ● ADMIN · DOMÁCÍ SERVERY                                                               │
│ Servery.                                report před 2 min · Grafana ↗ · + Přidat stroj │
│                                                                                        │
│ ┌ dellserver · Proxmox ──────── ● online ┐  ┌ piserver ──────────────────── ● online ┐ │
│ │ PVE 9.3 · up 2 d · CPU 14 % · RAM 61 % │  │ Debian 13 · up 19 d · RAM 72 %         │ │
│ │ VM  ● nextcloud  ● onlyoffice          │  │ Docker 7/7 · DNS ● · 62 °C             │ │
│ │ local-lvm 23 % · ssd 41 % · hdd 18 %   │  │ Disk ▰▰▰▰▱▱▱▱▱▱ 38 % · SMART ok        │ │
│ │ SMART ● ● ●  NVMe ok  záloha 3:30 ●    │  │ Aktualizace 4 · nové jádro čeká        │ │
│ └────────────────────────────────────────┘  └────────────────────────────────────────┘ │
│                                                                                        │
│ ZVENKU  ● cloud.mmaly.cz  ● office.mmaly.cz  ● vault.mmaly.cz  ● dash.mmaly.cz         │
│                                                                                        │
│ ● POZOR · 3                                                                            │
│ ▌ dellserver  NVMe: 12 nových PCIe chyb od minulého reportu                     Detail │
│ ▌ nextcloud   PHP-FPM narazil na limit 40 workerů, 3× za hodinu                 Detail │
│ ▌ piserver    docker-ce čeká na upgrade, restartuje i Pi-hole                   Detail │
│                                                                                        │
│ [ dellserver | nextcloud | onlyoffice | piserver ]                                     │
│ [ Služby | Aktualizace | Disky | Systém | Historie ]                                   │
│ … obsah záložky …                                                                      │
└────────────────────────────────────────────────────────────────────────────────────────┘
```

- **Souhrnné karty**: jedna za každý fyzický stroj (na mobilu pod sebou). U Dellu jsou
  v kartě jeho VM a CT jako tečky se jménem, úložiště a zálohy. Karta je
  `.hub-edge-ok/warn/danger` podle nejhoršího varování svého i svých VM. Offline stroj:
  karta malinová, „mlčí 42 min, poslední report 9:23" a zbytek dat zešedlý.
- **Zvenku**: řádek s veřejnými adresami a tečkou stavu.
- **Pozor**: všechna varování, urgentní nahoře, pak podle `since`. Bez varování jeden
  řádek „Všechno v pořádku" se zelenou tečkou. Klik přepne na správný stroj a záložku.
- **Výběr stroje**: segment s fyzickými stroji i VM (`dellserver`, `nextcloud`,
  `onlyoffice`, `piserver`).
- **Služby**: řádek = tečka stavu, název, typ (`hub-chip` systemd/docker/http/dns),
  „běží 12 d" nebo „exited (1) před 23 min", restarty, image, odkaz ↗. U Proxmox hostu
  nahoře VM a CT (stav, uptime, CPU a RAM, autostart, poslední záloha). Problémy nahoře,
  přepínač „jen problémy". Přesunutá služba má štítek „z piserveru".
- **Aktualizace**: balíčky (počet, z toho bezpečnostní, rozbalovací seznam `z → na`),
  nové jádro čekající na restart, images s novou verzí, Nextcloud a jeho aplikace,
  aktualizace HAOS, OS a konec jeho podpory, verze agenta. U každé skupiny příkaz ke
  zkopírování (`apt full-upgrade`, `docker compose pull && docker compose up -d`,
  `occ app:update --all`).
- **Disky**: úložiště Proxmoxu a filesystémy (ukazatel zaplnění obarvený podle prahu,
  obsazeno / celkem, sparklina 14 dní, odhad zaplnění), LVM-thin včetně metadat, ZFS
  pooly (stav, chyby, poslední scrub), fyzické disky jako karty (model, SMART, teplota,
  odpracováno, opotřebení, stav NVMe a chyby PCIe), zálohy VM a „bez zálohy".
- **Systém**: teplota CPU se sparklinou 24 h, load vs. počet jader, RAM, swap, uptime,
  jádro, u Pi příznaky throttlingu.
- **Historie** (fáze 2): časová osa událostí (vzniklo, vyřešeno, offline, restart, přesun).
- **Přesun z Pi** (fáze 2): malý panel se službami, které jsou ještě na Pi, a kam mají
  jít. Odškrtává se sám, když služba naběhne na Dellu a na Pi zmizí.

Stránka se sama obnovuje každou minutu, jen když je karta prohlížeče vidět.

Barvy podle identity: OK = `success`, varování = `warning` (meruňka), urgentní a down =
`danger` (malina), nové verze a odkazy = `info` (akvamarín). Použije `.hub-card`,
`.hub-edge-*`, `.hub-pill-*`, `.hub-chip`, `.hub-segment`, `.hub-label`. Nové vzory
do `theme.css`: `.hub-meter` (ukazatel zaplnění) a `.hub-dot-ok/warn/danger/neutral`.

**Dlaždice na `/private`:** řádek „Domácí server" dostane jako první dlaždici „Servery"
(odkaz na `/private/servery`) s pilulkou podle `?summary=1`: „v pořádku",
„2 varování", „piserver mlčí". Odkazy na Grafanu, Vaultwarden, HA a Pi-hole zůstanou.
Po přesunu HA a Pi-hole na Dell se u nich změní adresy.

## Bezpečnost

- Token stroje umí jen zapsat report za svůj stroj, nic nepřečte. Únik tokenu = někdo
  může podvrhnout stav, ale nic se nedozví. Rotace a vyřazení jsou z webu.
- Agent posílá jen pole z pevného seznamu, žádná tajemství. Token pro API Home
  Assistantu zůstává v configu na Dellu, do hubu nejde.
- **Repo je veřejné.** V kódu ani v příkladech nejsou skutečné adresy, tokeny, ID tunelů
  ani cesty k datům. Skutečný config je jen na strojích.
- Agent běží s omezením systemd a nic nemění.
- Velikost těla, tvar reportu a frekvence jsou omezené.
- **v1 jen čte.** Kdyby se jednou přidávaly akce (restart kontejneru, „zkontroluj teď"),
  tak jen jako fronta příkazů, kterou si agent sám vyzvedne, s pevným seznamem povolených
  akcí. Nikdy obecný shell z webu.

## Fáze

1. **MVP**: agent (obecný sběr, Proxmox host, Nextcloud, ONLYOFFICE, DNS), stroje a
   tokeny v D1, report API, pravidla, kontrola veřejných adres, stránka se souhrnem,
   „Zvenku", „Pozor" a záložkami Služby, Aktualizace, Disky, Systém, dlaždice na
   `/private`. Nasadit na `dellserver`, `nextcloud`, `onlyoffice` a `piserver`.
2. **Trend, historie, přesun**: `hs_samples`, `hs_events`, `hs_acks`, odhad zaplnění,
   sparkliny, Historie, ochrana proti blikání, ztlumení varování, panel „Přesun z Pi".
3. **Notifikace přes Telegram** (viz níže). Stejná cesta pak poslouží i pro TODO
   „upozornění na novou registraci".
4. **Postupně s přesunem**: kontroly HAOS, až vznikne VM. Agent do Docker VM a Pi-hole
   LXC, až vzniknou. Později nové verze u pevných tagů images, případně fronta akcí.

## Notifikace přes Telegram (fáze 3)

Pages Functions cron nemají a „stroj mlčí" se jinak nepozná, když na stránku nikdo
nekouká. Proto malý samostatný Worker v tomhle repu (`workers/servery-cron/`, vlastní
`wrangler.toml`) s cronem každých 5 minut a vazbou na stejnou D1:

1. Stroj bez reportu déle než 15 min (a nevyřazený) → událost `offline`. Když zase
   pošle report, `online`.
2. Kontrola veřejných adres (stejný seznam jako na stránce).
3. Všechny události s `notified = 0` pošle zprávou přes Telegram Bot API a označí je.

Pravidla posílání:

- **Urgentní** (malina) hned, vznik i vyřešení („✅ vyřešeno po 23 min").
- **Varování** (meruňka) taky, ale jen vznik, a všechna z jednoho běhu cronu v jedné
  zprávě, ať telefon necinká pětkrát za sebou.
- **Info** (nové verze, bez zálohy) se neposílá vůbec, je jen na stránce.
- Ztlumené varování (`hs_acks`) se neposílá.
- Zpráva je krátká a česky: stroj, co se stalo, rada a odkaz na `/private/servery`.
  Žádné adresy z domácí sítě ani jiné detaily, které by neměly ležet v historii chatu.

Nastavení: bot přes @BotFather, secrets `TG_BOT_TOKEN` a `TG_CHAT_ID` jen ve Workeru
(do Pages se nedávají). Na stránce tlačítko „Poslat testovací zprávu" (v UI „Test Telegramu" v hlavičce přehledu).

Doplněno při implementaci: urgentní události z jednoho běhu cronu jdou taky v jedné zprávě
(když spadne Dell, je to výpadek Dellu, obou VM a dvou veřejných adres najednou, telefon
cinkne jednou). Tlačítko na stránce token nemá, jen zařadí událost `test` a cron ji pošle
při příštím běhu; panel Notifikace ukazuje stav cronu a poslední chybu Telegramu.

## Rozhodnutí (2026-11-29)

1. **Notifikace:** Telegram.
2. **Pi po přesunu:** zůstane jako záložní DNS. Modul ho hlídá dál, vyřazení stroje se
   pro Pi nepoužije.
3. **Data Nextcloudu a archiv bez zálohy:** jen informace u disků, ne varování.
4. **Jméno v UI:** „Servery" (cesta `/private/servery`, API `/api/servery`).
