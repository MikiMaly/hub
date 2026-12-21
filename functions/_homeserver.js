/**
 * Modul Servery (/private/servery): stroje, tokeny agentů, report, pravidla varování.
 *
 * Agent (agent/hub-agent.py) na každém stroji jednou za 5 minut pošle stav na
 * POST /api/servery/report s Bearer tokenem svého stroje. Tady se report zkontroluje
 * (jen pole z pevného seznamu), vyhodnotí se varování a obojí se uloží do D1.
 * Stránka čte GET /api/servery. Prahy se mění tady, bez sahání na stroje.
 *
 * Návrh: docs/superpowers/specs/2026-11-29-homeserver-admin-design.md
 * Referenční schema: schema/homeserver.sql
 */
import { ensureSchema } from './_users.js';

export const AGENT_VERSION = '0.1.3';
export const OFFLINE_AFTER_MIN = 15;
const HOST_ID_RE = /^[a-z0-9][a-z0-9-]{1,31}$/;

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

let hsReady = null;

export function ensureHsSchema(env) {
  if (!hsReady) {
    hsReady = (async () => {
      await ensureSchema(env); // login_attempts kvůli rate limitu
      await env.DB.batch([
        env.DB.prepare(`CREATE TABLE IF NOT EXISTS hs_hosts (
          id            TEXT PRIMARY KEY,
          label         TEXT,
          token_hash    TEXT NOT NULL,
          parent_id     TEXT,
          created_at    TEXT NOT NULL,
          retired_at    TEXT,
          last_seen_at  TEXT,
          report        TEXT,
          alerts        TEXT,
          agent_version TEXT
        )`),
        env.DB.prepare(`CREATE UNIQUE INDEX IF NOT EXISTS idx_hs_hosts_token ON hs_hosts(token_hash)`),
        env.DB.prepare(`CREATE TABLE IF NOT EXISTS hs_events (
          id        INTEGER PRIMARY KEY,
          host_id   TEXT    NOT NULL,
          ts        TEXT    NOT NULL,
          kind      TEXT    NOT NULL,
          key       TEXT    NOT NULL,
          severity  TEXT,
          message   TEXT    NOT NULL,
          notified  INTEGER NOT NULL DEFAULT 0
        )`),
        env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_hs_events_host_ts ON hs_events(host_id, ts)`),
        env.DB.prepare(`CREATE TABLE IF NOT EXISTS hs_samples (
          host_id TEXT NOT NULL,
          ts      TEXT NOT NULL,
          metric  TEXT NOT NULL,
          value   REAL NOT NULL,
          PRIMARY KEY (host_id, metric, ts)
        )`),
        env.DB.prepare(`CREATE TABLE IF NOT EXISTS hs_acks (
          key        TEXT PRIMARY KEY,
          until      TEXT,
          note       TEXT,
          created_at TEXT NOT NULL
        )`),
        // Fáze 2+3: neodeslané události hledá cron každých 5 min, bez indexu by
        // pokaždé četl celou tabulku (D1 počítá přečtené řádky).
        env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_hs_events_pending ON hs_events(notified) WHERE notified = 0`),
        // Úklid podle stáří (1× za hodinu) by bez indexu četl celé tabulky.
        env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_hs_events_ts ON hs_events(ts)`),
        env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_hs_samples_ts ON hs_samples(ts)`),
        // Drobný stav modulu: trend a sparkliny strojů, přesunuté služby, stav
        // cronu, poslední úklid, kontrola veřejných adres z cronu.
        env.DB.prepare(`CREATE TABLE IF NOT EXISTS hs_meta (
          key        TEXT PRIMARY KEY,
          value      TEXT NOT NULL,
          updated_at TEXT NOT NULL
        )`),
      ]);
    })().catch((e) => {
      hsReady = null;
      throw e;
    });
  }
  return hsReady;
}

// ---------------------------------------------------------------------------
// Tokeny
// ---------------------------------------------------------------------------

export function hostIdError(id) {
  return typeof id === 'string' && HOST_ID_RE.test(id) ? null : 'invalid_id';
}

export function newToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function tokenHash(token) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function installCommand(id) {
  return (
    'curl -fsSLo /tmp/hub-agent-install.sh https://raw.githubusercontent.com/MikiMaly/hub/main/agent/install.sh' +
    ` && sudo bash /tmp/hub-agent-install.sh ${id}`
  );
}

// ---------------------------------------------------------------------------
// Kontrola tvaru reportu: jen známá pole, řetězce zkrácené, seznamy se stropem
// ---------------------------------------------------------------------------

const S = (max = 160) => ({ t: 's', max });
const N = { t: 'n' };
const B = { t: 'b' };
const A = (item, max) => ({ t: 'a', item, max });
const O = (fields) => ({ t: 'o', fields });

const REPORT = O({
  v: N,
  agent: S(20),
  host: S(40),
  collected_at: S(30),
  system: O({
    os: S(80), os_id: S(30), os_version_id: S(20), kernel: S(80), kernel_latest: S(80),
    reboot_required: B, uptime_s: N, load: A(N, 3), cpus: N,
    mem: O({ total: N, available: N }), swap: O({ total: N, free: N }),
    temp_c: N, root_ro: B,
    throttled: O({
      raw: S(20), undervolt_now: B, throttled_now: B, softtemp_now: B,
      undervolt_boot: B, throttled_boot: B, softtemp_boot: B,
    }),
  }),
  services: A(O({
    type: S(10), name: S(80), state: S(30), sub: S(30), since: S(30), restarts: N,
    exit_code: N, health: S(20), image: S(120), image_update: B,
    code: N, ms: N, error: S(160), link: S(200),
  }), 120),
  freshness: A(O({ name: S(80), age_h: N, max_h: N, missing: B }), 30),
  updates: O({
    apt: O({
      total: N, security: N, lists_age_h: N,
      packages: A(O({ name: S(80), from: S(60), to: S(60), security: B }), 150),
    }),
  }),
  filesystems: A(O({ mount: S(120), fs: S(30), size: N, used: N, inodes_pct: N }), 30),
  disks: A(O({
    dev: S(40), model: S(60), kind: S(10), size: N, standby: B, error: S(120),
    smart: O({
      passed: B, temp_c: N, power_on_h: N, realloc: N, pending: N, offline_unc: N, crc: N,
      wear_pct: N, media_errors: N, critical_warning: N,
    }),
  }), 20),
  guests: A(O({
    vmid: N, type: S(10), name: S(60), status: S(20), onboot: B, uptime_s: N,
    cpu: N, cpus: N, mem: N, maxmem: N, last_backup: S(30),
  }), 60),
  storage: A(O({ id: S(40), type: S(20), total: N, used: N, active: B, content: S(120) }), 30),
  backup_job: O({ status: S(80), end: S(30) }),
  lvm: A(O({ lv: S(60), vg: S(60), data_pct: N, meta_pct: N }), 20),
  zfs: A(O({
    pool: S(40), size: N, alloc: N, frag_pct: N, cap_pct: N, health: S(20),
    errors: O({ read: N, write: N, cksum: N }), scrub_end: S(30), scrub_state: S(20),
  }), 20),
  nvme: A(O({
    dev: S(20), state: S(20), aer_correctable: N, aer_nonfatal: N, aer_fatal: N, port_aer_correctable: N,
  }), 10),
  cmdline_nvme_fix: B,
  nextcloud: O({
    status: O({ installed: B, maintenance: B, needsDbUpgrade: B, versionstring: S(30) }),
    error: S(160), cron_age_min: N, updates: A(S(160), 30),
    setupchecks: A(O({ severity: S(10), title: S(120) }), 30), setupchecks_at: S(30),
    fpm_max_children_hits: N,
  }),
  notes: A(S(200), 10),
  errors: A(S(200), 20),
});

function clean(v, spec) {
  if (v === null || v === undefined) return null;
  switch (spec.t) {
    case 's':
      return typeof v === 'string' ? v.slice(0, spec.max) : null;
    case 'n':
      return typeof v === 'number' && Number.isFinite(v) ? v : null;
    case 'b':
      return typeof v === 'boolean' ? v : null;
    case 'a':
      return Array.isArray(v) ? v.slice(0, spec.max).map((x) => clean(x, spec.item)).filter((x) => x !== null) : null;
    case 'o': {
      if (typeof v !== 'object' || Array.isArray(v)) return null;
      const out = {};
      for (const [k, s] of Object.entries(spec.fields)) {
        const c = clean(v[k], s);
        if (c !== null) out[k] = c;
      }
      return out;
    }
    default:
      return null;
  }
}

export function sanitizeReport(raw) {
  return clean(raw, REPORT);
}

// ---------------------------------------------------------------------------
// Pravidla
// ---------------------------------------------------------------------------

const SEV_RANK = { danger: 0, warning: 1, info: 2, hidden: 3 };
export const sevRank = (s) => SEV_RANK[s] ?? 9;

const pct = (used, total) => (total ? (used / total) * 100 : 0);
const gb = (b) => `${(b / 1e9).toFixed(b >= 1e11 ? 0 : 1)} GB`;
const size = (b) => (b >= 1e9 ? gb(b) : `${Math.max(1, Math.round(b / 1e6))} MB`);
const hoursSince = (iso, now) => (iso ? (now - Date.parse(iso)) / 36e5 : Infinity);

// Konec podpory (včetně LTS) podle os_id + VERSION_ID.
const OS_EOL = {
  'debian:11': '2026-08-31',
  'debian:12': '2028-06-30',
  'debian:13': '2030-06-30',
};

/**
 * Vyhodnotí report. prev = předchozí report téhož stroje (nebo null), prevAlerts
 * = předchozí varování (kvůli `since`), otherServices = Set klíčů služeb na
 * ostatních strojích (přesun služby není výpadek), trend = trend z hodinových
 * vzorků (computeTrend, kvůli odhadu zaplnění). Vrátí seznam varování.
 */
export function evaluate(report, prev, prevAlerts, otherServices, nowMs = Date.now(), trend = null) {
  const list = [];
  const add = (key, severity, title, detail = '', hint = '', escalate = null) =>
    list.push({ key, severity, title, detail, hint, escalate });

  const sys = report.system || {};

  // --- Agent ---------------------------------------------------------------
  if (report.agent && report.agent !== AGENT_VERSION) {
    add('agent:version', 'info', `Agent ${report.agent}, aktuální je ${AGENT_VERSION}`, '',
      'Spusť znovu instalační příkaz, agent se přepíše a config zůstane.');
  }
  if (report.errors?.length) {
    add('agent:errors', 'info', `Agent nedokázal sebrat ${report.errors.length}× část dat`, report.errors.join(' · '));
  }

  // --- Systém --------------------------------------------------------------
  if (sys.root_ro) {
    add('sys:root_ro', 'danger', 'Kořenový filesystém je jen pro čtení',
      'Systém přepnul / do režimu jen pro čtení, typicky po chybě disku.',
      'Takhle začal výpadek NVMe 28. 11. Zkontroluj `dmesg` a stav NVMe, služby nemohou zapisovat.');
  }
  if (typeof sys.temp_c === 'number') {
    if (sys.temp_c > 90) add('sys:temp', 'danger', `CPU má ${sys.temp_c} °C`, '', 'Zkontroluj větrání a prach v chladiči.');
    else if (sys.temp_c > 80) add('sys:temp', 'warning', `CPU má ${sys.temp_c} °C`, '', 'Zkontroluj větrání a prach v chladiči.');
  }
  if (sys.load?.length === 3 && sys.cpus && sys.load[2] > 1.5 * sys.cpus) {
    add('sys:load', 'warning', `Vysoká zátěž: load ${sys.load[2].toFixed(1)} na ${sys.cpus} jader`, '',
      'Podívej se `top`/`htop`, co stroj vytěžuje.');
  }
  if (sys.mem?.total && sys.mem.available !== undefined && sys.mem.available / sys.mem.total < 0.1) {
    add('sys:mem', 'warning', `Dochází RAM: volných ${Math.round((sys.mem.available / sys.mem.total) * 100)} %`);
  }
  if (sys.swap?.total && sys.swap.free !== undefined && (sys.swap.total - sys.swap.free) / sys.swap.total > 0.5) {
    add('sys:swap', 'warning', `Swap využitý z ${Math.round(((sys.swap.total - sys.swap.free) / sys.swap.total) * 100)} %`,
      '', 'Stroji nestačí RAM, zvaž víc paměti pro VM.');
  }
  if (sys.throttled) {
    // Podpětí (zdroj) a teplotní limit (chlazení) jsou dvě různé věci, hlásí se zvlášť.
    const t = sys.throttled;
    const raw = `get_throttled ${t.raw}`;
    if (t.undervolt_now) {
      add('pi:undervolt', 'danger', 'Raspberry Pi má právě podpětí', raw, 'Slabý zdroj nebo kabel. Pi pak může poškodit SD kartu či disk.');
    } else if (t.undervolt_boot) {
      add('pi:undervolt-boot', 'warning', 'Raspberry Pi mělo od startu podpětí', raw, 'Zkontroluj zdroj (5,1 V / 3 A) a kabel.');
    }
    const why = t.undervolt_now || t.undervolt_boot ? '' : ' kvůli teplotě';
    if (t.throttled_now || t.softtemp_now) {
      add('pi:hot', 'warning', `Raspberry Pi teď škrtí výkon${why}`, raw, 'Zkontroluj chlazení: větrák, umístění, krabičku.');
    } else if (t.throttled_boot || t.softtemp_boot) {
      add('pi:hot-boot', 'info', `Raspberry Pi od startu narazilo na limit${why}`, raw,
        'Teď už neškrtí. Zkontroluj chlazení, hláška zmizí po dalším restartu.');
    }
  }

  // --- Služby --------------------------------------------------------------
  const prevSvc = new Map((prev?.services || []).map((s) => [`${s.type}:${s.name}`, s]));
  const curSvc = new Set();
  for (const s of report.services || []) {
    const key = `${s.type}:${s.name}`;
    curSvc.add(key);
    const p = prevSvc.get(key);
    const label = `${s.name}`;
    if (s.type === 'systemd') {
      if (s.state === 'not-found') add(`svc:${key}`, 'warning', `Jednotka ${label} neexistuje`, '', 'Oprav seznam `systemd` v configu agenta.');
      else if (s.state === 'failed' || s.state === 'inactive') {
        add(`svc:${key}`, 'danger', `Služba ${label} neběží (${s.state})`, s.sub || '',
          `Podívej se \`systemctl status ${label}\` a \`journalctl -u ${label} -n 50\`.`);
      }
      if (p && typeof s.restarts === 'number' && typeof p.restarts === 'number' && s.restarts > p.restarts) {
        add(`svcrestart:${key}`, 'warning', `Služba ${label} se restartovala`, `${s.restarts - p.restarts}× od minulého reportu`);
      }
    } else if (s.type === 'docker') {
      if (s.state === 'restarting') add(`svc:${key}`, 'warning', `Kontejner ${label} se pořád restartuje`, '', `\`docker logs --tail 50 ${label}\``);
      else if (s.state && s.state !== 'running') {
        add(`svc:${key}`, 'danger', `Kontejner ${label} neběží (${s.state}${s.exit_code ? `, exit ${s.exit_code}` : ''})`, '',
          `\`docker logs --tail 50 ${label}\`, pak \`docker compose up -d\` v jeho projektu.`);
      }
      if (s.health === 'unhealthy') add(`svchealth:${key}`, 'warning', `Kontejner ${label} je unhealthy`, '', `\`docker inspect ${label}\` ukáže výstup health checku.`);
      if (p && typeof s.restarts === 'number' && typeof p.restarts === 'number' && s.restarts > p.restarts) {
        add(`svcrestart:${key}`, 'warning', `Kontejner ${label} se restartoval`, `${s.restarts - p.restarts}× od minulého reportu`);
      }
    } else if (s.type === 'http') {
      if (s.state === 'down') {
        add(`svc:${key}`, 'danger', `${label} neodpovídá`, s.error || (s.code ? `HTTP ${s.code}` : ''));
      } else if (s.ms > 3000) {
        add(`svcslow:${key}`, 'warning', `${label} odpovídá pomalu`, `${(s.ms / 1000).toFixed(1)} s`);
      }
    } else if (s.type === 'dns') {
      if (s.state === 'down') {
        add(`svc:${key}`, 'danger', `DNS ${label} neodpovídá`, s.error || '',
          'Pi-hole je DNS pro celou síť (i pro Dell). Zkontroluj kontejner `pihole`.');
      } else if (s.ms > 500) {
        add(`svcslow:${key}`, 'warning', `DNS ${label} odpovídá pomalu`, `${s.ms} ms`);
      }
    } else if (s.type === 'mount' && s.state === 'down') {
      add(`svc:${key}`, 'warning', `Svazek ${label} není připojený`, '', 'Ve VM `mount -a`, na hostu zkontroluj directory mapping (virtiofs).');
    }
  }
  // Zmizelá služba: jen když se neobjevila jinde (přesun není výpadek). Drží se 24 h.
  for (const [key] of prevSvc) {
    if (!curSvc.has(key) && !otherServices.has(key)) add(`svcgone:${key}`, 'warning', `Služba ${key} zmizela`, '', 'Pokud je to schválně, varování za den samo zmizí.');
  }
  for (const a of prevAlerts || []) {
    if (a.key.startsWith('svcgone:') && !a.gone && !curSvc.has(a.key.slice(8)) && !otherServices.has(a.key.slice(8))
      && hoursSince(a.since, nowMs) < 24 && !list.some((x) => x.key === a.key)) {
      add(a.key, a.severity, a.title, a.detail, a.hint);
    }
  }

  // --- Pravidelné úlohy ----------------------------------------------------
  for (const f of report.freshness || []) {
    if (f.missing) add(`fresh:${f.name}`, 'warning', `${f.name}: soubor chybí`);
    else if (f.age_h > 2 * f.max_h) add(`fresh:${f.name}`, 'danger', `${f.name} neběžel ${Math.round(f.age_h)} h`, `limit ${f.max_h} h`);
    else if (f.age_h > f.max_h) add(`fresh:${f.name}`, 'warning', `${f.name} neběžel ${Math.round(f.age_h)} h`, `limit ${f.max_h} h`);
  }

  // --- Aktualizace ---------------------------------------------------------
  const apt = report.updates?.apt;
  if (apt) {
    if (apt.security > 0) {
      add('apt:security', 'hidden', `${apt.security} bezpečnostních aktualizací čeká`, '',
        '`sudo apt full-upgrade`', [[72, 'warning'], [336, 'danger']]);
    }
    if (apt.lists_age_h > 72) {
      add('apt:lists', 'warning', `Seznam balíčků je ${Math.round(apt.lists_age_h / 24)} dní starý`, '',
        'Neběží `apt-daily.timer`? `systemctl status apt-daily.timer`, ručně `sudo apt update`.');
    }
    if (report.services?.some((s) => s.type === 'docker') && apt.packages?.some((p) => p.name === 'docker-ce')) {
      add('apt:docker-ce', 'warning', 'docker-ce čeká na upgrade', '',
        'Docker tady nemá live-restore. Upgrade restartuje všechny kontejnery včetně Pi-hole a celá síť bude chvíli bez DNS. Udělej to, až to nebude vadit.');
    }
  }
  if (sys.reboot_required && sys.kernel_latest && sys.kernel_latest !== sys.kernel) {
    add('sys:reboot', 'hidden', `Nové jádro ${sys.kernel_latest} čeká na restart`, `běží ${sys.kernel}`,
      'Restartuj stroj, až se to hodí.', [[168, 'warning']]);
  }
  const eol = OS_EOL[`${sys.os_id}:${sys.os_version_id}`];
  if (eol && Date.parse(eol) < nowMs) add('sys:eol', 'warning', `${sys.os} už nemá podporu`, `od ${eol}`, 'Naplánuj upgrade na novější verzi.');
  const imgs = (report.services || []).filter((s) => s.image_update);
  if (imgs.length) {
    add('img:update', 'info', `Nová verze image: ${imgs.map((s) => s.name).join(', ')}`, '',
      '`docker compose pull && docker compose up -d` v projektu kontejneru.');
  }

  // --- Filesystémy a úložiště ----------------------------------------------
  for (const f of report.filesystems || []) {
    const p = pct(f.used, f.size);
    if (p >= 90) add(`fs:${f.mount}`, 'danger', `${f.mount} je plný z ${Math.round(p)} %`, `${gb(f.used)} z ${gb(f.size)}`);
    else if (p >= 80) add(`fs:${f.mount}`, 'warning', `${f.mount} je plný z ${Math.round(p)} %`, `${gb(f.used)} z ${gb(f.size)}`);
    if (f.inodes_pct >= 80) add(`inodes:${f.mount}`, 'warning', `${f.mount}: inody z ${f.inodes_pct} %`, '', 'Hodně malých souborů, typicky cache nebo logy.');
  }
  for (const s of report.storage || []) {
    if (!s.active || !s.total) continue;
    const p = pct(s.used, s.total);
    if (p >= 90) add(`storage:${s.id}`, 'danger', `Úložiště ${s.id} je plné z ${Math.round(p)} %`, `${gb(s.used)} z ${gb(s.total)}`);
    else if (p >= 80) add(`storage:${s.id}`, 'warning', `Úložiště ${s.id} je plné z ${Math.round(p)} %`, `${gb(s.used)} z ${gb(s.total)}`);
  }
  for (const l of report.lvm || []) {
    const hint = 'Když dojdou metadata, rozbije se thin pool a s ním disky všech VM.';
    if (l.data_pct >= 90) add(`lvm:${l.lv}:data`, 'danger', `LVM-thin ${l.vg}/${l.lv}: data z ${l.data_pct.toFixed(0)} %`);
    else if (l.data_pct >= 80) add(`lvm:${l.lv}:data`, 'warning', `LVM-thin ${l.vg}/${l.lv}: data z ${l.data_pct.toFixed(0)} %`);
    if (l.meta_pct >= 85) add(`lvm:${l.lv}:meta`, 'danger', `LVM-thin ${l.vg}/${l.lv}: metadata z ${l.meta_pct.toFixed(0)} %`, '', hint);
    else if (l.meta_pct >= 70) add(`lvm:${l.lv}:meta`, 'warning', `LVM-thin ${l.vg}/${l.lv}: metadata z ${l.meta_pct.toFixed(0)} %`, '', hint);
  }
  for (const f of fillForecasts(report, trend)) {
    if (f.days >= 30) continue;
    add(`fill:${f.metric}`, f.days < 7 ? 'danger' : 'warning', `${f.label} bude plný ${aboutDays(f.days)}`,
      `teď ${Math.round(f.pct)} %, přibývá ${size(f.per_day)} za den`,
      'Odhad z trendu za posledních 14 dní. Ukliď, nebo přidej místo.');
  }
  for (const z of report.zfs || []) {
    if (z.health && z.health !== 'ONLINE') {
      add(`zfs:${z.pool}:health`, 'danger', `ZFS pool ${z.pool} je ${z.health}`, '', `\`zpool status -v ${z.pool}\``);
    }
    const e = z.errors || {};
    const sum = (e.read || 0) + (e.write || 0) + (e.cksum || 0);
    if (sum > 0) {
      add(`zfs:${z.pool}:errors`, 'danger', `ZFS pool ${z.pool} hlásí chyby`, `read ${e.read || 0}, write ${e.write || 0}, checksum ${e.cksum || 0}`,
        `Pool má jen jeden disk, takže se poškozené soubory samy neopraví. \`zpool status -v ${z.pool}\` je vypíše.`);
    }
    if (z.cap_pct >= 80) add(`zfs:${z.pool}:cap`, 'warning', `ZFS pool ${z.pool} je plný z ${z.cap_pct} %`, '', 'Nad 80 % ZFS zpomaluje.');
    if (z.scrub_end && hoursSince(z.scrub_end, nowMs) > 35 * 24) {
      add(`zfs:${z.pool}:scrub`, 'warning', `ZFS pool ${z.pool}: poslední scrub před ${Math.round(hoursSince(z.scrub_end, nowMs) / 24)} dny`, '',
        `\`zpool scrub ${z.pool}\``);
    }
  }

  // --- NVMe a PCIe ---------------------------------------------------------
  const prevNvme = new Map((prev?.nvme || []).map((n) => [n.dev, n]));
  for (const n of report.nvme || []) {
    if (n.state && n.state !== 'live') {
      add(`nvme:${n.dev}:state`, 'danger', `NVMe ${n.dev} je ve stavu ${n.state}`, '',
        'Disk vypadl jako 28. 11. Pomůže restart (sysrq), pak preusadit NVMe.');
    }
    const p = prevNvme.get(n.dev);
    if (p) {
      const d = (k) => (typeof n[k] === 'number' && typeof p[k] === 'number' ? n[k] - p[k] : 0);
      const hint = 'Stejně to začalo před výpadkem disku 28. 11. Zkontroluj usazení NVMe, případně nastavení BIOSu.';
      if (d('aer_fatal') > 0 || d('aer_nonfatal') > 0) {
        add(`nvme:${n.dev}:aer_fatal`, 'danger', `NVMe ${n.dev}: nové neopravitelné chyby PCIe`, `nonfatal +${d('aer_nonfatal')}, fatal +${d('aer_fatal')}`, hint);
      }
      const cor = d('aer_correctable') + d('port_aer_correctable');
      if (cor > 0) add(`nvme:${n.dev}:aer`, 'warning', `NVMe ${n.dev}: ${cor} nových PCIe chyb od minulého reportu`, '', hint);
    }
  }
  if (report.cmdline_nvme_fix === false && (report.nvme || []).length) {
    add('nvme:cmdline', 'warning', 'Oprava NVMe z 28. 11. není aktivní', 'V /proc/cmdline chybí nvme_core.default_ps_max_latency_us=0.',
      'Zkontroluj GRUB_CMDLINE_LINUX_DEFAULT v /etc/default/grub, pak `update-grub` a restart.');
  }

  // --- SMART ---------------------------------------------------------------
  const prevDisk = new Map((prev?.disks || []).map((d) => [d.dev, d]));
  for (const d of report.disks || []) {
    const s = d.smart;
    if (!s) continue;
    const name = `${d.dev}${d.model ? ` (${d.model})` : ''}`;
    const ps = prevDisk.get(d.dev)?.smart || {};
    if (s.passed === false) add(`smart:${d.dev}:verdict`, 'danger', `SMART ${name}: FAILED`, '', 'Disk sám hlásí selhání. Zkontroluj zálohu a vyměň ho.');
    const tmax = d.kind === 'nvme' ? 70 : d.kind === 'hdd' ? 50 : 65;
    if (s.temp_c > tmax) add(`smart:${d.dev}:temp`, 'warning', `Disk ${name} má ${s.temp_c} °C`, `limit ${tmax} °C`);
    if (s.pending > 0) add(`smart:${d.dev}:pending`, 'danger', `Disk ${name}: ${s.pending} nečitelných sektorů (Pending)`, '', 'Disk nedokáže přečíst část dat. Zkontroluj zálohu a naplánuj výměnu.');
    if (s.offline_unc > 0) add(`smart:${d.dev}:unc`, 'danger', `Disk ${name}: ${s.offline_unc} neopravitelných sektorů`, '', 'Zkontroluj zálohu a naplánuj výměnu.');
    if (s.realloc > 0) {
      const grew = typeof ps.realloc === 'number' && s.realloc > ps.realloc;
      add(`smart:${d.dev}:realloc`, grew ? 'danger' : 'warning', `Disk ${name}: ${s.realloc} přemapovaných sektorů${grew ? ', přibývají' : ''}`);
    }
    if (typeof ps.crc === 'number' && s.crc > ps.crc) add(`smart:${d.dev}:crc`, 'warning', `Disk ${name}: přibývají chyby UDMA CRC`, '', 'Typicky vadný nebo uvolněný SATA kabel, ne disk.');
    if (s.wear_pct >= 80) add(`smart:${d.dev}:wear`, 'warning', `Disk ${name} je opotřebený z ${s.wear_pct} %`);
    if (s.critical_warning) add(`smart:${d.dev}:critical`, 'danger', `NVMe ${name}: critical_warning ${s.critical_warning}`);
    if (s.media_errors > 0) add(`smart:${d.dev}:media`, 'danger', `NVMe ${name}: ${s.media_errors} chyb média`, '', 'Zkontroluj zálohu a naplánuj výměnu.');
  }

  // --- VM, CT a zálohy (Proxmox host) --------------------------------------
  for (const g of report.guests || []) {
    const name = `${g.type === 'lxc' ? 'CT' : 'VM'} ${g.vmid} ${g.name || ''}`.trim();
    if (g.onboot && g.status !== 'running') add(`guest:${g.vmid}:down`, 'danger', `${name} neběží`, `stav ${g.status}, má autostart`, `\`qm start ${g.vmid}\` nebo \`pct start ${g.vmid}\``);
    if (!g.last_backup) add(`guest:${g.vmid}:backup`, 'danger', `${name} nemá žádnou zálohu`, '', 'Zkontroluj, že je ve vzdump úloze.');
    else if (hoursSince(g.last_backup, nowMs) > 26) add(`guest:${g.vmid}:backup`, 'warning', `${name}: poslední záloha před ${Math.round(hoursSince(g.last_backup, nowMs))} h`);
  }
  if (report.backup_job && report.backup_job.status && report.backup_job.status !== 'OK') {
    add('backup:job', 'danger', 'Poslední zálohovací úloha selhala', report.backup_job.status, 'Detail v Proxmoxu: Datacenter → Tasks, nebo `journalctl -u pvescheduler`.');
  }

  // --- Nextcloud -----------------------------------------------------------
  const nc = report.nextcloud;
  if (nc) {
    if (!nc.status) add('nc:status', 'danger', 'Nextcloud neodpovídá (occ status)', nc.error || '');
    else {
      if (nc.status.needsDbUpgrade) add('nc:dbupgrade', 'danger', 'Nextcloud potřebuje upgrade databáze', '', '`sudo -u www-data php occ upgrade`');
      if (nc.status.maintenance) add('nc:maintenance', 'warning', 'Nextcloud je v údržbovém režimu', '', '`sudo -u www-data php occ maintenance:mode --off`');
    }
    if (nc.cron_age_min > 15) add('nc:cron', 'warning', `Cron Nextcloudu neběžel ${Math.round(nc.cron_age_min)} min`, '', '`systemctl status nextcloudcron.timer`');
    if (nc.fpm_max_children_hits > 0) {
      add('nc:fpm', 'warning', `PHP-FPM narazil na limit workerů (${nc.fpm_max_children_hits}× od minulého reportu)`, '',
        'Fronta PHP je plná, jako při zaseknutí náhledů 29. 11.');
    }
    const sc = (nc.setupchecks || []).filter((x) => x.severity === 'warning' || x.severity === 'error');
    if (sc.length) add('nc:setupchecks', 'warning', `Přehled kontrol Nextcloudu: ${sc.length}× varování`, sc.map((x) => x.title).join(' · '), 'Nastavení → Přehled.');
    if (nc.updates?.length) add('nc:updates', 'info', `Nextcloud: ${nc.updates.length} aktualizací`, nc.updates.join(' · '), '`sudo -u www-data php occ app:update --all`');
  }

  // --- since a eskalace podle stáří -----------------------------------------
  const prevMap = new Map((prevAlerts || []).map((a) => [a.key, a]));
  const nowIso = new Date(nowMs).toISOString();
  return list.map(({ escalate, ...a }) => {
    const since = prevMap.get(a.key)?.since || nowIso;
    let severity = a.severity;
    if (escalate) {
      const age = hoursSince(since, nowMs);
      for (const [h, s] of escalate) if (age >= h) severity = s;
    }
    return { ...a, severity, since };
  });
}

// ---------------------------------------------------------------------------
// Pohled zvenku (stránka, výsledek drží 60 s)
// ---------------------------------------------------------------------------

// Všechny veřejné domény: hub (Pages) + hostnames obou tunelů (dellserver ve VM nextcloud,
// homeserver na Pi). Za Cloudflare Access stačí 2xx/3xx (přesměrování na přihlášení = tunel žije).
const reachable = (r) => r.status >= 200 && r.status < 400;

export const PUBLIC_CHECKS = [
  { name: 'mmaly.cz', url: 'https://mmaly.cz/', ok: (r) => r.status === 200 },
  { name: 'www.mmaly.cz', url: 'https://www.mmaly.cz/', ok: reachable },
  { name: 'cloud.mmaly.cz', url: 'https://cloud.mmaly.cz/status.php', ok: (r, body) => r.status === 200 && /"installed":true/.test(body) && /"maintenance":false/.test(body) },
  { name: 'office.mmaly.cz', url: 'https://office.mmaly.cz/healthcheck', ok: (r, body) => r.status === 200 && body.trim() === 'true' },
  { name: 'vault.mmaly.cz', url: 'https://vault.mmaly.cz/alive', ok: (r) => r.status === 200 },
  { name: 'uvd.mmaly.cz', url: 'https://uvd.mmaly.cz/', ok: reachable },
  { name: 'mesh.mmaly.cz', url: 'https://mesh.mmaly.cz/', ok: reachable },
  { name: 'dash.mmaly.cz', url: 'https://dash.mmaly.cz/', ok: reachable },
  { name: 'ha.mmaly.cz', url: 'https://ha.mmaly.cz/', ok: reachable },
];

let publicCache = null;

export async function checkPublic() {
  if (publicCache && Date.now() - publicCache.at < 60_000) return publicCache.results;
  const results = await Promise.all(PUBLIC_CHECKS.map(async (c) => {
    const t0 = Date.now();
    try {
      const r = await fetch(c.url, { redirect: 'manual', signal: AbortSignal.timeout(5000), headers: { 'User-Agent': 'mmaly-hub/servery' } });
      const body = r.status < 300 ? (await r.text()).slice(0, 2000) : '';
      const ms = Date.now() - t0;
      const ok = c.ok(r, body);
      const detail = ok ? '' : r.status === 530 || /1033/.test(body) ? 'tunel je dole (Cloudflare 1033)' : `HTTP ${r.status}`;
      return { name: c.name, url: c.url, ok, status: r.status, ms, detail };
    } catch (e) {
      return { name: c.name, url: c.url, ok: false, status: 0, ms: Date.now() - t0, detail: e.name === 'TimeoutError' ? 'timeout 5 s' : 'nedostupné' };
    }
  }));
  publicCache = { at: Date.now(), results };
  return results;
}

export function publicAlerts(results) {
  const out = [];
  for (const r of results) {
    if (!r.ok) out.push({ host: '', key: `public:${r.name}`, severity: 'danger', title: `${r.name} zvenku nefunguje`, detail: r.detail, hint: r.status === 530 ? 'Tunel nebo stroj za ním je dole.' : '' });
    else if (r.ms > 3000) out.push({ host: '', key: `public:${r.name}`, severity: 'warning', title: `${r.name} odpovídá pomalu`, detail: `${(r.ms / 1000).toFixed(1)} s`, hint: '' });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Fáze 2: hodinové vzorky, trend a odhad zaplnění
// ---------------------------------------------------------------------------

export const SAMPLE_DAYS = 90;
export const EVENT_DAYS = 180;
export const TREND_DAYS = 14;
const SPARK_BUCKET_H = 4; // sparklina disků: 14 dní po 4 h = 84 bodů
const MIN_TREND_H = 72; // odhad zaplnění až od 3 dnů dat

export const hourOf = (ms) => new Date(Math.floor(ms / 36e5) * 36e5).toISOString();

/** Obsazení v reportu jako metriky vzorků: [{ metric, label, used, total }]. */
export function diskMetrics(report) {
  const out = [];
  for (const f of report?.filesystems || []) {
    if (f.size > 0 && typeof f.used === 'number') out.push({ metric: `fs:${f.mount}:used`, label: f.mount, used: f.used, total: f.size });
  }
  for (const s of report?.storage || []) {
    if (s.active && s.total > 0 && typeof s.used === 'number') out.push({ metric: `storage:${s.id}:used`, label: `Úložiště ${s.id}`, used: s.used, total: s.total });
  }
  for (const z of report?.zfs || []) {
    if (z.size > 0 && typeof z.alloc === 'number') out.push({ metric: `zfs:${z.pool}:alloc`, label: `ZFS pool ${z.pool}`, used: z.alloc, total: z.size });
  }
  return out;
}

/** Hodnoty pro hs_samples z jednoho reportu: [[metric, value]]. Disky v bajtech, teplota v °C. */
export function sampleValues(report) {
  const out = diskMetrics(report).map((d) => [d.metric, d.used]);
  if (typeof report?.system?.temp_c === 'number') out.push(['temp:cpu', report.system.temp_c]);
  return out.slice(0, 90); // D1 má strop 100 parametrů na dotaz, viz čtení trendu
}

/** Lineární regrese metodou nejmenších čtverců, points = [[x, y]]. Vrátí sklon. */
function slope(points) {
  const n = points.length;
  if (n < 2) return 0;
  let mx = 0;
  let my = 0;
  for (const [x, y] of points) {
    mx += x / n;
    my += y / n;
  }
  let num = 0;
  let den = 0;
  for (const [x, y] of points) {
    num += (x - mx) * (y - my);
    den += (x - mx) ** 2;
  }
  return den ? num / den : 0;
}

/**
 * Trend stroje z hodinových vzorků posledních 14 dní (rows: { metric, ts, value }).
 * Počítá se 1× za hodinu při zápisu vzorků a ukládá do hs_meta `trend:<stroj>`,
 * takže stránka ani další reporty nemusí číst tisíce vzorků (D1 počítá přečtené
 * řádky). disks[metric] = { n, span_h, slope (B/den), spark (% po 4 h, null = bez
 * dat) }, temp = teplota CPU za 24 h po hodinách (null, když ji stroj nehlásí).
 */
export function computeTrend(rows, report, nowMs = Date.now()) {
  const by = new Map();
  for (const r of rows) {
    if (!by.has(r.metric)) by.set(r.metric, []);
    by.get(r.metric).push([Date.parse(r.ts), r.value]);
  }
  const end = Date.parse(hourOf(nowMs)) + 36e5; // konec aktuální hodiny
  const start = end - TREND_DAYS * 864e5;
  const buckets = (TREND_DAYS * 24) / SPARK_BUCKET_H;
  const disks = {};
  for (const d of diskMetrics(report)) {
    const pts = (by.get(d.metric) || []).filter(([t]) => t >= start).sort((a, b) => a[0] - b[0]);
    const sum = new Array(buckets).fill(0);
    const cnt = new Array(buckets).fill(0);
    for (const [t, v] of pts) {
      const i = Math.floor((t - start) / (SPARK_BUCKET_H * 36e5));
      if (i >= 0 && i < buckets) {
        sum[i] += v;
        cnt[i]++;
      }
    }
    disks[d.metric] = {
      n: pts.length,
      span_h: pts.length ? Math.round((pts[pts.length - 1][0] - pts[0][0]) / 36e5) : 0,
      slope: Math.round(slope(pts.map(([t, v]) => [(t - start) / 864e5, v]))),
      spark: sum.map((s, i) => (cnt[i] ? Math.round((s / cnt[i] / d.total) * 1000) / 10 : null)),
    };
  }
  let temp = null;
  for (const [t, v] of by.get('temp:cpu') || []) {
    const i = Math.floor((t - (end - 24 * 36e5)) / 36e5);
    if (i < 0 || i >= 24) continue;
    temp ??= new Array(24).fill(null);
    temp[i] = Math.round(v * 10) / 10;
  }
  return { at: new Date(nowMs).toISOString(), disks, temp };
}

/** Odhad zaplnění podle trendu: jen při ≥ 3 dnech dat a rostoucím obsazení. */
export function fillForecasts(report, trend) {
  if (!trend?.disks) return [];
  const out = [];
  for (const d of diskMetrics(report)) {
    const t = trend.disks[d.metric];
    if (!t || t.span_h < MIN_TREND_H || !(t.slope > 0)) continue;
    out.push({ ...d, pct: pct(d.used, d.total), per_day: t.slope, days: Math.max(0, (d.total - d.used) / t.slope) });
  }
  return out;
}

const plural = (n, one, few, many) => (n === 1 ? one : n >= 2 && n <= 4 ? few : many);

/** Zaokrouhleně, jak chce návrh: „za ~3 týdny". */
export function aboutDays(days) {
  if (days < 1) return 'do 24 h';
  if (days < 10) {
    const n = Math.round(days);
    return `za ~${n} ${plural(n, 'den', 'dny', 'dní')}`;
  }
  if (days < 60) {
    const n = Math.round(days / 7);
    return `za ~${n} ${plural(n, 'týden', 'týdny', 'týdnů')}`;
  }
  if (days < 365) {
    const n = Math.round(days / 30);
    return `za ~${n} ${plural(n, 'měsíc', 'měsíce', 'měsíců')}`;
  }
  return 'za víc než rok';
}

/** Pro stránku: sparklina a odhad u každého disku z uloženého trendu. */
export function hostTrend(report, trend) {
  if (!report || !trend) return null;
  const fc = new Map(fillForecasts(report, trend).map((f) => [f.metric, f.days]));
  const disks = {};
  for (const d of diskMetrics(report)) {
    const t = trend.disks?.[d.metric];
    if (t) {
      disks[d.metric] = {
        spark: t.spark,
        span_h: t.span_h,
        per_day: t.slope,
        fill_days: fc.has(d.metric) ? Math.round(fc.get(d.metric) * 10) / 10 : null,
      };
    }
  }
  return { at: trend.at, disks, temp: trend.temp ?? null };
}

// ---------------------------------------------------------------------------
// Fáze 2: události (Historie, notifikace) z rozdílu varování mezi reporty
// ---------------------------------------------------------------------------

// Neopraví se samy: do historie hned, bez čekání na druhý report.
const IMMEDIATE = [/^sys:root_ro$/, /^zfs:.+:(errors|health)$/, /^nvme:.+:state$/, /^smart:.+:realloc$/];
// Přírůstky od minulého reportu (nové chyby PCIe, restart služby…). Jsou vidět
// jeden report, proto se zapíšou hned a „vyřešeno" u nich nedává smysl.
const ONESHOT = [/^nvme:.+:aer(_fatal)?$/, /^svcrestart:/, /^smart:.+:crc$/, /^nc:fpm$/];
const matches = (list, key) => list.some((re) => re.test(key));

export function durText(ms) {
  const min = Math.max(1, Math.round(ms / 60000));
  if (min < 60) return `${min} min`;
  if (min < 48 * 60) return `${Math.round(min / 60)} h`;
  return `${Math.round(min / 1440)} d`;
}

/**
 * Proti blikání: na stránce je varování hned, ale událost `raised` vznikne, až
 * když trvá 2 reporty po sobě (výjimka IMMEDIATE a ONESHOT). Stejně se čeká
 * u zhoršení (varování → urgentní) a u `cleared`: zmizelé varování zůstane
 * jeden report schované (`gone`) a „vyřešeno" se zapíše, až když se nevrátí.
 *
 * Vrátí { alerts, events }: varování k uložení (s pomocnými poli run = kolik
 * reportů po sobě má stejnou závažnost, logged = závažnost poslední zapsané
 * události, gone) a nové události pro hs_events.
 */
export function trackAlerts(prevAlerts, alerts, nowMs = Date.now(), hostId = '') {
  const ts = new Date(nowMs).toISOString();
  const prev = new Map((prevAlerts || []).map((a) => [a.key, a]));
  const cur = new Set(alerts.map((a) => a.key));
  const events = [];
  const ev = (kind, a, severity, message) => events.push({ host_id: hostId, ts, kind, key: a.key, severity, message });

  const out = alerts.map((a) => {
    const p = prev.get(a.key);
    const run = p && !p.gone && p.severity === a.severity ? (p.run ?? 1) + 1 : 1;
    let logged = p?.logged || null;
    if (a.severity !== 'hidden') {
      const settled = run >= 2 || matches(IMMEDIATE, a.key) || matches(ONESHOT, a.key);
      if (settled && (!logged || sevRank(a.severity) < sevRank(logged))) {
        ev('raised', a, a.severity, a.title);
        logged = a.severity;
      } else if (logged && sevRank(a.severity) > sevRank(logged) && run >= 2) {
        logged = a.severity; // zlepšení se nezapisuje, jen ať další zhoršení zase projde
      }
    }
    const o = { ...a, run };
    if (logged) o.logged = logged;
    return o;
  });

  for (const p of prevAlerts || []) {
    if (cur.has(p.key) || !p.logged || matches(ONESHOT, p.key)) continue;
    if (!p.gone) out.push({ ...p, gone: true });
    else ev('cleared', p, p.logged, `Vyřešeno${p.since ? ` po ${durText(nowMs - Date.parse(p.since))}` : ''}: ${p.title}`);
  }
  return { alerts: out, events };
}

/** `since` z minulého stavu (pro varování, která nevznikají v evaluate, např. zvenku). */
export function withSince(alerts, prevAlerts, nowMs = Date.now()) {
  const prev = new Map((prevAlerts || []).map((a) => [a.key, a]));
  return alerts.map((a) => ({ ...a, since: prev.get(a.key)?.since || new Date(nowMs).toISOString() }));
}

export function eventStmt(env, e) {
  return env.DB.prepare(
    `INSERT INTO hs_events (host_id, ts, kind, key, severity, message) VALUES (?, ?, ?, ?, ?, ?)`
  ).bind(e.host_id ?? '', e.ts, e.kind, String(e.key).slice(0, 200), e.severity || null, String(e.message).slice(0, 300));
}

// ---------------------------------------------------------------------------
// hs_meta: drobný stav modulu (JSON pod klíčem)
// ---------------------------------------------------------------------------

export async function getMeta(env, key) {
  const row = await env.DB.prepare(`SELECT value FROM hs_meta WHERE key = ?`).bind(key).first();
  return row ? parse(row.value, null) : null;
}

export async function allMeta(env) {
  const { results } = await env.DB.prepare(`SELECT key, value, updated_at FROM hs_meta`).all();
  return new Map(results.map((r) => [r.key, parse(r.value, null)]));
}

export function setMetaStmt(env, key, value, nowMs = Date.now()) {
  return env.DB.prepare(
    `INSERT INTO hs_meta (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
  ).bind(key, JSON.stringify(value), new Date(nowMs).toISOString());
}

// ---------------------------------------------------------------------------
// Fáze 2: ztlumená varování (hs_acks, klíč '<stroj>:<klíč varování>')
// ---------------------------------------------------------------------------

export const ackKey = (host, key) => `${host || ''}:${key}`;

/** Platná ztlumení (natrvalo nebo do budoucna). */
export async function loadAcks(env, nowMs = Date.now()) {
  const { results } = await env.DB.prepare(
    `SELECT key, until, note, created_at FROM hs_acks WHERE until IS NULL OR until > ? ORDER BY created_at DESC`
  ).bind(new Date(nowMs).toISOString()).all();
  return results;
}

/** Označí ztlumená varování polem `muted` (hosts[].alerts i samostatný seznam s `host`). */
export function applyAcks(acks, hosts, extra = []) {
  const m = new Map(acks.map((a) => [a.key, { until: a.until, note: a.note }]));
  for (const h of hosts) for (const a of h.alerts) if (m.has(ackKey(h.id, a.key))) a.muted = m.get(ackKey(h.id, a.key));
  for (const a of extra) if (m.has(ackKey(a.host, a.key))) a.muted = m.get(ackKey(a.host, a.key));
}

// ---------------------------------------------------------------------------
// Fáze 2: přesun z Pi (plán z návrhu)
// ---------------------------------------------------------------------------

// Odškrtává se samo: služba naběhla na jiném stroji a na Pi zmizela. Pi-hole na Pi
// zůstává jako záložní DNS, u něj stačí, že běží i jinde. HAOS agenta mít nebude,
// pozná se podle běžící VM v Proxmoxu.
export const MIGRATION = {
  from: 'piserver',
  items: [
    { key: 'docker:homeassistant', label: 'Home Assistant', target: 'HAOS VM', guests: ['haos', 'homeassistant', 'home-assistant'] },
    { key: 'docker:pihole', label: 'Pi-hole', target: 'LXC na Dellu', keep: true, also: ['systemd:pihole-FTL'], guests: ['pihole'] },
    { key: 'docker:vaultwarden', label: 'Vaultwarden', target: 'Docker VM' },
    { key: 'docker:grafana', label: 'Grafana', target: 'Docker VM' },
    { key: 'docker:influxdb', label: 'InfluxDB', target: 'Docker VM' },
    { key: 'docker:garmin-fetch-data', label: 'Garmin fetch', target: 'Docker VM' },
    { key: 'docker:pancakeslicer', label: 'PancakeSlicer', target: 'Docker VM' },
  ],
};

/** Stav přesunu: state = 'pi' | 'both' (běží na obou) | 'done' | 'missing' (nikde). */
export function migrationStatus(hosts) {
  const pi = hosts.find((h) => h.id === MIGRATION.from);
  if (!pi?.report) return null;
  const piSvc = new Set((pi.report.services || []).map((s) => `${s.type}:${s.name}`));
  const items = MIGRATION.items.map((it) => {
    const keys = [it.key, ...(it.also || [])];
    const onPi = keys.some((k) => piSvc.has(k));
    const where = new Set();
    for (const h of hosts) {
      if (h.id === pi.id || !h.report) continue;
      if ((h.report.services || []).some((s) => keys.includes(`${s.type}:${s.name}`))) where.add(h.id);
      for (const g of h.report.guests || []) if (it.guests?.includes(g.name) && g.status === 'running') where.add(g.name);
    }
    const state = where.size ? (onPi && !it.keep ? 'both' : 'done') : onPi ? 'pi' : 'missing';
    return { key: it.key, label: it.label, target: it.target, keep: !!it.keep, state, where: [...where] };
  });
  return { from: pi.id, items, done: items.filter((i) => i.state === 'done').length };
}

// ---------------------------------------------------------------------------
// Úklid: retence vzorků 90 dní, událostí 180 dní, prošlá ztlumení. Nejvýš 1× za hodinu.
// ---------------------------------------------------------------------------

export async function maintenance(env, nowMs = Date.now()) {
  // Zámek přes hs_meta: řádek se změní (a RETURNING ho vrátí) jen v nové hodině.
  const row = await env.DB.prepare(
    `INSERT INTO hs_meta (key, value, updated_at) VALUES ('cleanup', ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
     WHERE hs_meta.value < excluded.value
     RETURNING value`
  ).bind(JSON.stringify(hourOf(nowMs)), new Date(nowMs).toISOString()).first();
  if (!row) return false;
  const iso = (days) => new Date(nowMs - days * 864e5).toISOString();
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM hs_samples WHERE ts < ?`).bind(iso(SAMPLE_DAYS)),
    env.DB.prepare(`DELETE FROM hs_events WHERE ts < ?`).bind(iso(EVENT_DAYS)),
    env.DB.prepare(`DELETE FROM hs_acks WHERE until IS NOT NULL AND until < ?`).bind(new Date(nowMs).toISOString()),
  ]);
  return true;
}

// ---------------------------------------------------------------------------
// Čtení pro stránku
// ---------------------------------------------------------------------------

const parse = (s, fallback) => {
  try {
    return s ? JSON.parse(s) : fallback;
  } catch {
    return fallback;
  }
};

/** Stroje s posledním reportem, online/offline a varováními včetně těch, co plynou z čtení. */
export async function loadHosts(env, nowMs = Date.now()) {
  const { results } = await env.DB.prepare(
    `SELECT id, label, parent_id, created_at, retired_at, last_seen_at, report, alerts, agent_version
     FROM hs_hosts WHERE retired_at IS NULL ORDER BY created_at`
  ).all();
  const hosts = results.map((h) => ({
    id: h.id,
    label: h.label,
    parent_id: h.parent_id,
    created_at: h.created_at,
    last_seen_at: h.last_seen_at,
    agent_version: h.agent_version,
    report: parse(h.report, null),
    // bez skrytých (eskalace podle stáří) a zmizelých (čekají jeden report na „vyřešeno")
    alerts: parse(h.alerts, []).filter((a) => a.severity !== 'hidden' && !a.gone)
      .map(({ run, logged, gone, ...a }) => a),
  }));
  // Rodič podle jména VM v reportu Proxmox hostu (VM nextcloud ↔ agent nextcloud).
  const guestOwner = new Map();
  for (const h of hosts) for (const g of h.report?.guests || []) if (g.name) guestOwner.set(g.name, { host: h.id, guest: g });
  for (const h of hosts) {
    const owner = guestOwner.get(h.id);
    if (!h.parent_id && owner && owner.host !== h.id) h.parent_id = owner.host;
    const silentMin = h.last_seen_at ? (nowMs - Date.parse(h.last_seen_at)) / 60000 : null;
    h.online = silentMin !== null && silentMin <= OFFLINE_AFTER_MIN;
    h.silent_min = silentMin === null ? null : Math.round(silentMin);
    if (silentMin === null) {
      h.alerts.unshift({ key: 'agent:never', severity: 'info', title: 'Čeká na první report', detail: '', hint: 'Nainstaluj agenta instalačním příkazem.', since: h.created_at });
    } else if (!h.online) {
      const guestRunning = owner?.guest?.status === 'running' && hosts.find((x) => x.id === owner.host)?.online;
      h.alerts.unshift(guestRunning
        ? { key: 'agent:silent', severity: 'warning', title: `VM běží, ale agent mlčí ${h.silent_min} min`, detail: '', hint: '`systemctl status hub-agent.timer` ve VM.', since: h.last_seen_at }
        : { key: 'agent:offline', severity: 'danger', title: `Stroj mlčí ${h.silent_min} min`, detail: `poslední report ${h.last_seen_at}`, hint: 'Stroj je vypnutý, spadl, nebo vypadl domácí internet.', since: h.last_seen_at });
    }
  }
  return hosts;
}

export function allAlerts(hosts, extra = []) {
  const list = [...extra];
  for (const h of hosts) for (const a of h.alerts) list.push({ host: h.id, ...a });
  return list.sort((a, b) => sevRank(a.severity) - sevRank(b.severity) || String(a.since || '').localeCompare(String(b.since || '')));
}
