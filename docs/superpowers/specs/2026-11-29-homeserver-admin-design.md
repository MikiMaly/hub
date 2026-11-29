# Homeserver admin: stav domácích serverů na jednom místě

Datum: 2026-11-29
Stav: návrh, čeká na schválení a odpovědi na otevřené otázky (konec dokumentu)

## Problém

Doma běží dva stroje, `dellserver` a `piserver`, a na nich služby (Home Assistant,
Pi-hole, Vaultwarden, Grafana, cloudflared, …). Jestli všechno běží, jestli není
software zastaralý a jestli nedochází místo nebo neodchází disk, dnes zjistím, až
když se něco rozbije, nebo ručně přes `ssh` + `docker ps` + `df -h` + `smartctl`.
Grafana je na grafy, ale neodpoví na otázku „je něco špatně a co s tím mám udělat".

Řádek „Domácí server" na `/private` jsou jen odkazy ven, o stavu nic neříká.

## Cíle

1. **Semafor na jeden pohled**: je u obou serverů všechno v pořádku?
2. **Služby**: každá služba up/down, od kdy, restarty, health check.
3. **Aktuálnost SW**: čekající aktualizace balíčků (bezpečnostní zvlášť), nové verze
   Docker images, nutný restart po aktualizaci jádra, verze OS a jeho konec podpory.
4. **Disky**: zaplnění filesystémů, odhad, kdy se zaplní, a SMART zdraví fyzických disků.
5. **Varování seřazená podle závažnosti**, každé s konkrétní radou, co udělat.

Ne-cíle (v1):

- Nahrazovat Grafanu. Detailní grafy zůstávají tam, modul na ně jen odkáže.
- Ovládat servery z webu (restart, update). Modul v1 jen čte.
- Logy služeb.

## Princip: servery posílají, hub jen čte

Na každém serveru běží malý **agent** (systemd timer, každých 5 minut). Sebere stav
a pošle ho jedním POSTem na `/api/homeserver/report` s tokenem daného serveru. Hub
report uloží do D1 a vyhodnotí varování. Stránka čte jen z D1.

Proč push, a ne aby se hub ptal serverů:

- **Doma se nic neotevírá dovnitř.** Žádný nový tunel, port ani Access aplikace.
  Agentovi stačí odchozí HTTPS.
- **Výpadek je vidět.** Když server spadne nebo vypadne domácí internet, hub ví
  „poslední zpráva před 40 min" a to je samo o sobě nejdůležitější varování. Při
  dotazování by stránka skončila na timeoutu a nevěděla nic.
- Pages Functions nemají cron a na `192.168.0.x` nedosáhnou.
- Stejný vzor už v hubu je: `/api/signals` (bot s Bearer tokenem).

Cena: data jsou až 5 minut stará. Pro admin přehled to stačí.

Zvážená alternativa: Prometheus + node_exporter (pokud za Grafanou už běží), hub by se
ptal Promethea přes Cloudflare Tunnel se service tokenem. Pro v1 ne: závisí na tunelu
i na tom, že běží stroj s Prometheem, a SMART, apt a nové verze images by stejně
potřebovaly vlastní exportery. Viz otevřená otázka 2.

```
dellserver ─┐ hub-agent, timer 5 min                  Cloudflare Pages
            ├── POST /api/homeserver/report ──────►  functions/api/homeserver/report.js
piserver  ──┘   Authorization: Bearer <token>          │ validace, pravidla, události
                                                       ▼
                                                  D1 (DB): hs_hosts, hs_events, hs_samples
                                                       ▲
prohlížeč (admin) ── GET /api/homeserver ──────────────┘
/private/homeserver

(fáze 3) Worker s cronem: server mlčí > 15 min → hs_events + Telegram
```

## Agent

`agent/hub-agent.py` v tomhle repu. Python 3 jen se standardní knihovnou (je na
Raspberry Pi OS i Debianu/Ubuntu), jeden soubor, verze v konstantě `AGENT_VERSION`.
`agent/install.sh` ho zkopíruje do `/opt/hub-agent`, založí
`/etc/hub-agent/config.json` (práva 600, je v něm token) a zapne
`hub-agent.service` + `hub-agent.timer`.

Běží jako root, protože `smartctl` potřebuje přímý přístup k diskům a `docker` socket.
Systemd ho omezí: `ProtectSystem=strict`, `ProtectHome=yes`, `NoNewPrivileges=yes`,
`PrivateTmp=yes`, zapisovat smí jen do `/var/lib/hub-agent` (cache). Agent nic
nemění, jen čte. Neposílá nic mimo whitelist polí: žádné proměnné prostředí
kontejnerů, příkazové řádky ani logy.

### Konfigurace

```json
{
  "host": "piserver",
  "url": "https://mmaly.cz/api/homeserver/report",
  "token": "…",
  "systemd": ["cloudflared", "tailscaled", "ssh"],
  "docker": "all",
  "http": [
    { "name": "Home Assistant", "url": "http://127.0.0.1:8123", "link": "http://192.168.0.105:8123" },
    { "name": "Pi-hole", "url": "http://127.0.0.1:8081/admin", "link": "http://192.168.0.105:8081/admin" }
  ],
  "freshness": [
    { "name": "Záloha Vaultwarden", "path": "/srv/backup/vaultwarden", "max_hours": 26 }
  ]
}
```

`link` je adresa, kterou stránka u služby nabídne k otevření. `freshness` je volitelné
hlídání, že se něco pravidelně děje (zálohy): stáří nejnovějšího souboru ve složce.

### Co sbírá

| Oblast | Co | Jak |
|---|---|---|
| Systém | OS, jádro, uptime, load 1/5/15 a počet jader, RAM a swap, teplota CPU | `/etc/os-release`, `/proc/*`, `/sys/class/thermal` |
| Systém (Pi) | podpětí a throttling, teď i od bootu | `vcgencmd get_throttled` |
| systemd | stav, od kdy, počet restartů vyjmenovaných jednotek **a navíc všechny `failed`** (chytí i to, co jsem zapomněl vypsat) | `systemctl show -p ActiveState,SubState,ActiveEnterTimestamp,NRestarts`, `systemctl --failed` |
| Docker | všechny kontejnery včetně zastavených: stav, exit code, health, restarty, od kdy, image | `docker ps -a`, `docker inspect` |
| HTTP | kód odpovědi a latence, timeout 5 s | `urllib` |
| apt | počet čekajících aktualizací, z toho bezpečnostních, seznam s verzemi; stáří seznamu balíčků | `apt list --upgradable`, mtime `/var/lib/apt/lists` |
| Restart | je potřeba restart, kvůli kterým balíčkům | `/var/run/reboot-required(.pkgs)` |
| Docker images | má registry pod stejným tagem novější image? | 1× za 6 h HEAD manifestu (Docker Hub, ghcr.io, lscr.io), výsledek v cache |
| Filesystémy | velikost, obsazeno, inody; bez tmpfs/overlay/squashfs | `df -PT`, `df -Pi` |
| RAID/ZFS | degradované pole, stav poolu (pokud existují) | `/proc/mdstat`, `zpool status -x` |
| SMART | celkový verdikt, teplota, odpracované hodiny, vybrané atributy; NVMe opotřebení | `smartctl --scan-open`, pak `smartctl --json -a -n standby`, 1× za hodinu |
| Zálohy | stáří vs. limit | mtime |

Poznámky ke sběru:

- **Agent sám nespouští `apt update`.** Seznam balíčků obnovuje systémový
  `apt-daily.timer`; agent jen hlásí jeho stáří, aby bylo vidět, když údaj o
  aktualizacích nesedí.
- **SMART s `-n standby`**, aby agent každých 5 minut nebudil uspané HDD. Načtené
  hodnoty drží v cache hodinu.
- SD karta na Pi SMART nemá → disk se ukáže jako „bez SMART", filesystém dál hlídaný.
  USB SSD přes `-d sat`, Dell s PERC řadičem přes `-d megaraid,N` (otevřená otázka 1).
- **Nové verze images**: porovnává se digest lokálního image s digestem stejného tagu
  v registry. U `latest`/`stable` to znamená „vyšla nová verze". U pevného tagu
  (`2024.11.1`) to novější verzi nepozná, na to by byl potřeba seznam tagů (fáze 4).
  HEAD požadavky na manifest se do limitu Docker Hubu nepočítají.

### Report

Jeden JSON, typicky 10–30 kB. Zkrácený příklad:

```json
{
  "v": 1,
  "agent": "0.1.0",
  "host": "piserver",
  "collected_at": "2026-11-29T10:05:00Z",
  "system": {
    "os": "Debian GNU/Linux 12 (bookworm)", "kernel": "6.6.51+rpt-rpi-v8",
    "uptime_s": 812345, "load": [0.21, 0.30, 0.28], "cpus": 4,
    "mem": { "total": 8.1e9, "available": 4.2e9 }, "swap": { "total": 1.0e8, "used": 0 },
    "temp_c": 54.2, "throttled": "0x50000"
  },
  "services": [
    { "type": "docker", "name": "pihole", "state": "exited", "exit_code": 1, "health": null,
      "since": "2026-11-29T09:41:12Z", "restarts": 3, "image": "pihole/pihole:latest", "image_update": false },
    { "type": "systemd", "name": "cloudflared", "state": "active", "since": "2026-11-20T06:12:00Z", "restarts": 0 },
    { "type": "http", "name": "Home Assistant", "ok": true, "status": 200, "ms": 84,
      "link": "http://192.168.0.105:8123" }
  ],
  "updates": {
    "apt": { "total": 12, "security": 3, "lists_age_h": 9,
             "packages": [{ "name": "openssl", "from": "3.0.14-1", "to": "3.0.15-1", "security": true }] },
    "reboot_required": true, "reboot_pkgs": ["linux-image-6.6.62+rpt-rpi-v8"]
  },
  "filesystems": [
    { "mount": "/", "dev": "/dev/mmcblk0p2", "fs": "ext4", "size": 6.2e10, "used": 2.5e10, "inodes_pct": 12 }
  ],
  "disks": [
    { "dev": "/dev/sda", "model": "Samsung SSD 870 EVO 1TB", "kind": "ssd", "smart": {
        "passed": true, "temp_c": 31, "power_on_h": 10234,
        "attrs": { "5": 0, "197": 0, "198": 0, "199": 0 } } }
  ],
  "raid": [],
  "freshness": [{ "name": "Záloha Vaultwarden", "age_h": 20, "max_h": 26 }]
}
```

## Datový model

D1, sdílená databáze `DB`, tabulky s prefixem `hs_`. Schema si funkce zakládají samy
(stejně jako `ensureSchema` v `functions/_users.js`), referenční podoba
`schema/homeserver.sql`.

```sql
CREATE TABLE hs_hosts (
  id            TEXT PRIMARY KEY,   -- 'dellserver', 'piserver'
  last_seen_at  TEXT,               -- kdy hub přijal poslední report (čas hubu)
  report        TEXT,               -- poslední report, JSON
  alerts        TEXT,               -- vyhodnocená varování včetně 'since', JSON
  agent_version TEXT
);

-- Změny stavu, ne každý report. Zdroj pro záložku Historie a notifikace.
CREATE TABLE hs_events (
  id        INTEGER PRIMARY KEY,
  host_id   TEXT    NOT NULL,
  ts        TEXT    NOT NULL,
  kind      TEXT    NOT NULL,       -- 'raised' | 'cleared' | 'offline' | 'online' | 'reboot'
  key       TEXT    NOT NULL,       -- 'svc:docker:pihole', 'fs:/mnt/data', 'smart:sda:pending'
  severity  TEXT,                   -- 'danger' | 'warning' | 'info'
  message   TEXT    NOT NULL,
  notified  INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_hs_events_host_ts ON hs_events(host_id, ts);

-- Jeden vzorek za hodinu na metriku. Trend, odhad zaplnění, sparkliny.
CREATE TABLE hs_samples (
  host_id TEXT NOT NULL,
  ts      TEXT NOT NULL,            -- zaokrouhleno na celou hodinu
  metric  TEXT NOT NULL,            -- 'fs:/:used', 'temp:cpu', 'smart:sda:temp'
  value   REAL NOT NULL,
  PRIMARY KEY (host_id, metric, ts)
);
```

Retence: události 180 dní, vzorky 90 dní. Úklid při zápisu reportu, nejvýš 1× za hodinu.

**Proč D1, a ne KV:** 2 servery × 288 reportů denně je přes 500 zápisů jen do
`hs_hosts`, plus vzorky a události. KV má ve free tarifu 1 000 zápisů denně a čtení
může být až minutu staré. D1 má 100 000 zápisů denně a databáze už je navázaná.

**Tokeny:** Pages secrets `HS_TOKEN_DELLSERVER` a `HS_TOKEN_PISERVER`. Server je známý,
když existuje jeho secret; token určuje host a `host` v reportu se s ním musí shodovat.
Porovnání v konstantním čase (`secretEquals` z `functions/_users.js`). Rotace = nový
secret v dashboardu + nový token v configu agenta.

## Vyhodnocení varování

Pravidla běží **v hubu** při příjmu reportu (`functions/_homeserver.js`), ne v agentovi.
Prahy se tak mění deployem hubu, bez sahání na servery.

Každé varování má `{key, severity, title, detail, hint, since}`. Hub ho porovná se
seznamem z minulého reportu: nové = událost `raised`, zmizelé = `cleared`, trvající si
nese původní `since`. Díky `since` jdou spočítat pravidla typu „čeká déle než 3 dny"
bez procházení historie.

**Proti blikání:** na stránce se varování ukáže hned, ale do historie (a později do
notifikací) se zapíše, až když trvá 2 reporty po sobě. Restart kontejneru tak nespamuje.

| Oblast | Varování (meruňka) | Urgentní (malina) |
|---|---|---|
| Server | verze agenta starší než aktuální (jen info) | bez reportu déle než 15 min (= 3 vynechané) |
| Služba | restartuje se (restarty přibývají), `unhealthy`, HTTP odpověď > 3 s, služba zmizela z reportu, i když byla vidět v posledních 7 dnech | `inactive`/`failed`/`exited`, HTTP chyba nebo timeout |
| Balíčky | bezpečnostní aktualizace čekají > 3 dny, restart potřeba > 7 dní, seznam balíčků starší než 3 dny, OS bez podpory | bezpečnostní aktualizace čekají > 14 dní |
| Images | (info, akvamarín) vyšla nová verze image | — |
| Filesystém | ≥ 80 %, inody ≥ 80 %, odhad zaplnění < 30 dní | ≥ 90 %, odhad zaplnění < 7 dní |
| SMART | teplota HDD > 50 °C / NVMe > 70 °C, Reallocated (5) > 0, UDMA CRC (199) přibývá, NVMe opotřebení ≥ 80 % | verdikt FAILED, Pending (197) > 0, Offline Uncorrectable (198) > 0, Reallocated přibývá, NVMe `critical_warning` ≠ 0 nebo `media_errors` > 0 |
| Systém | CPU > 75 °C, load15 > 1,5 × počet jader, dostupná RAM < 10 %, swap > 50 %, Pi throttling od bootu | CPU > 85 °C, Pi podpětí právě teď, RAID degradovaný, ZFS pool není ONLINE |
| Zálohy | starší než `max_hours` | starší než 2 × `max_hours` |

Každé pravidlo má krátkou radu (`hint`), například:

- Pending sektory: „Disk nedokáže přečíst část dat. Zkontroluj zálohu a naplánuj výměnu."
- UDMA CRC: „Typicky vadný nebo uvolněný SATA kabel, ne disk."
- Podpětí na Pi: „Slabý zdroj nebo kabel. Hrozí poškození SD karty."
- Restart potřeba: „Nové jádro je nainstalované, ale neběží."

**Odhad zaplnění:** lineární regrese `fs:<mount>:used` přes posledních 14 dní hodinových
vzorků. Počítá se jen při alespoň 3 dnech dat a když obsazení roste; ukazuje se
zaokrouhleně („plný za ~3 týdny"), protože víc přesnosti v tom není.

## API

| Metoda a cesta | Kdo | Co |
|---|---|---|
| `POST /api/homeserver/report` | agent, Bearer token serveru | uloží report, vyhodnotí varování, zapíše události a vzorky; vrátí `{ok: true}` |
| `GET /api/homeserver` | admin | hosty s posledním reportem, varováními, stavem online/offline (počítá se při čtení z `last_seen_at`) a vzorky pro sparkliny |
| `GET /api/homeserver?summary=1` | admin | jen počty varování po serverech, pro kartu na `/private` |
| `GET /api/homeserver/events?host=&before=` | admin | historie, stránkovaná |

Report: tělo max 256 kB, kontrola tvaru (neznámé klíče se zahodí, řetězce se zkrátí,
seznamy mají strop), nejvýš 1 report za minutu na server (jinak 429, přes `hit()`).
Pro „online" se bere čas přijetí v hubu, ne `collected_at` agenta, takže rozjeté
hodiny na serveru nevadí.

**Middleware:** `/private/homeserver` a `/api/homeserver` patří do `ADMIN_PATHS`.
Pozor, `under()` by jako admin cestu chytil i `/api/homeserver/report`, kam agent
chodí bez session. Middleware proto dostane seznam cest s vlastním ověřením tokenem,
který se pustí dál dřív, než se kontroluje session (stejně jako dnes `/api/signals`
POST stojí mimo seznamy).

Modul **není** v `MODULES`: je jen pro admina, stejně jako platby. Na `/` se neobjeví
ani jako zamčený název, protože se v něm pracuje s interními jmény strojů a adresami.

## UI: `/private/homeserver`

`TopBar` se štítkem „admin" (malina), `PageHeader` s `back="/private"`, eyebrow
„Admin · Domácí servery", titulek „Servery." s malinovou tečkou. Vpravo v hlavičce
„poslední report před 2 min" a odkaz na Grafanu.

```
┌────────────────────────────────────────────────────────────────────────────────────┐
│ ● ADMIN · DOMÁCÍ SERVERY                                                           │
│ Servery.                                             report před 2 min · Grafana ↗ │
│                                                                                    │
│ ┌ dellserver ──────────────── ● online ┐  ┌ piserver ────────────────── ● online ┐ │
│ │ Ubuntu 24.04 · up 41 d               │  │ Raspberry Pi OS 12 · up 9 d          │ │
│ │ Služby 14/14 · Aktual. 12 (3 bezp.)  │  │ Služby 8/9 · Aktual. 0               │ │
│ │ Disky ▰▰▰▰▰▰▰▰▱▱ 84 % · SMART ok     │  │ Disky ▰▰▰▰▱▱▱▱▱▱ 41 % · SMART –      │ │
│ │ 52 °C · load 0,4 · RAM 38 %          │  │ 61 °C · bez podpětí · RAM 52 %       │ │
│ └──────────────────────────────────────┘  └──────────────────────────────────────┘ │
│                                                                                    │
│ ● POZOR · 3                                                                        │
│ ▌ piserver   Pi-hole neběží (exited 1) od 9:41, 3 restarty                  Detail │
│ ▌ dellserver /mnt/data 84 %, plný za ~3 týdny                               Detail │
│ ▌ dellserver 3 bezpečnostní aktualizace čekají 5 dní                        Detail │
│                                                                                    │
│ [ dellserver | piserver ]                                                          │
│ [ Služby | Aktualizace | Disky | Systém | Historie ]                               │
│ … obsah záložky …                                                                  │
└────────────────────────────────────────────────────────────────────────────────────┘
```

- **Souhrnné karty** serverů vedle sebe (na mobilu pod sebou). Celá karta je
  `.hub-edge-ok/warn/danger` podle nejhoršího varování. Offline server: karta
  malinová, „mlčí 42 min, poslední report 9:23" a zbytek dat zešedlý, ať je jasné,
  že je starý.
- **Pozor**: všechna varování obou serverů, urgentní nahoře, pak podle `since`.
  Žádné varování = jeden řádek „Všechno v pořádku" se zelenou tečkou. Klik na
  varování přepne na správný server a záložku.
- **Služby**: řádek = tečka stavu, název, typ (`hub-chip` systemd/docker/http),
  „běží 12 d" nebo „exited (1) před 23 min", restarty, image, odkaz ↗ (`link`).
  Problémy nahoře, přepínač „jen problémy".
- **Aktualizace**: balíčky (počet, z toho bezpečnostní, rozbalovací seznam
  `z → na`), potřeba restartu a kvůli čemu, kontejnery s novou verzí image, OS
  a konec jeho podpory, verze agenta. U každé skupiny příkaz ke zkopírování
  (`sudo apt upgrade`, `docker compose pull && docker compose up -d`).
- **Disky**: filesystémy (přípojný bod, ukazatel zaplnění obarvený podle prahu,
  obsazeno / celkem, inody, sparklina 14 dní, odhad zaplnění) a pod nimi fyzické
  disky jako karty (model, HDD/SSD/NVMe, SMART verdikt, teplota, odpracováno v letech,
  klíčové atributy, problémové zvýrazněné). RAID/ZFS, pokud je.
- **Systém**: teplota CPU se sparklinou 24 h, load vs. počet jader, RAM, swap,
  uptime, jádro, u Pi rozepsané příznaky throttlingu.
- **Historie**: časová osa událostí (vzniklo / vyřešeno / offline / restart).

Stránka se sama obnovuje každou minutu, jen když je karta prohlížeče vidět.

Barvy podle identity: OK = `success`, varování = `warning` (meruňka), urgentní a
down = `danger` (malina), nová verze a odkazy = `info` (akvamarín). Použije
`.hub-card`, `.hub-edge-*`, `.hub-pill-*`, `.hub-chip`, `.hub-segment`, `.hub-label`.
Nové vzory do `theme.css`: `.hub-meter` (ukazatel zaplnění se stavovou barvou) a
`.hub-dot-ok/warn/danger/neutral` (stavová tečka u služby).

**Karta na `/private`:** řádek „Domácí server" dostane jako první dlaždici „Stav
serverů" (odkaz na `/private/homeserver`) s pilulkou podle `?summary=1`: „v pořádku",
„2 varování", „piserver mlčí". Odkazy na Grafanu, Vaultwarden, HA a Pi-hole zůstanou.

## Bezpečnost

- Token serveru umí jen zapsat report za svůj server, nic nepřečte. Únik tokenu =
  někdo může podvrhnout stav, ale nic se nedozví.
- Agent posílá jen whitelist polí, žádná tajemství. Interní adresy a jména strojů
  vidí jen admin.
- Agent běží s omezením systemd a nic nemění.
- Velikost těla, tvar reportu a frekvence jsou omezené.
- **v1 jen čte.** Kdyby se jednou přidávaly akce (restart kontejneru, „zkontroluj
  teď"), tak jen jako fronta příkazů, kterou si agent sám vyzvedne, s pevným
  seznamem povolených akcí. Nikdy obecný shell z webu.

## Fáze

1. **MVP**: agent (systém, systemd, docker, HTTP, apt, images, df, SMART), report API,
   `hs_hosts`, pravidla, stránka se souhrnem, „Pozor" a záložkami Služby, Aktualizace,
   Disky, Systém; dlaždice na `/private`.
2. **Trend a historie**: `hs_samples`, `hs_events`, odhad zaplnění, sparkliny, záložka
   Historie, ochrana proti blikání, zálohy (`freshness`).
3. **Notifikace**: malý Worker s cronem (Pages cron nemá a „server mlčí" se jinak
   nepozná, když na stránku nikdo nekouká), Telegram bot, posílá jen změny
   (`notified = 0`). Stejná cesta pak poslouží i pro TODO „upozornění na novou
   registraci".
4. **Možná později**: nové verze u pevných tagů images, Proxmox VM/LXC jako služby,
   fronta akcí.

## Otevřené otázky

1. **Co je na dellserveru?** OS (Ubuntu / Debian / Proxmox / TrueNAS), Docker, ZFS
   nebo mdadm, RAID řadič PERC? Mění to sběr SMART a u Proxmoxu by služby byly i VM/LXC.
2. **Z čeho bere data Grafana?** Pokud už běží Prometheus + node_exporter, můžu ho
   využít pro sparkliny a hub by neukládal vlastní vzorky.
3. **Disk na Pi:** SD karta, nebo USB SSD?
4. **Interval 5 min a „offline" po 15 min** sedí?
5. **Notifikace:** Telegram, mail, nebo zatím nic?
6. **Jméno v UI:** „Servery", „Homeserver", nebo „Domácí servery"?
