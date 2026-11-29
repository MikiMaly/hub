import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { Link, useNavigate, useParams } from 'react-router'
import {
  Activity, ArrowRight, Bell, BellOff, Boxes, Check, Cloud, Copy, Cpu, Database, Download, ExternalLink, HardDrive,
  History, Info, KeyRound, LogOut, Plus, RefreshCw, Send, Server, Trash2, Truck,
} from 'lucide-react'
import { isAdmin, isAuthed, logout } from '../lib/auth'
import { useDocumentTitle } from '../lib/useDocumentTitle'
import { PageHeader, SiteFooter, TopBar } from '../ui/brand'

// Modul Servery: přehled /private/servery (fyzické stroje jako dashboard) a stránka
// stroje /private/servery/:id (hlavně plnohodnotné VM s vlastním agentem). Obojí
// kreslí stejný HostDashboard: všechny sekce najednou, bez záložek.

// ---------------------------------------------------------------------------
// Typy: tvar reportu z agent/hub-agent.py (po kontrole ve functions/_homeserver.js)
// ---------------------------------------------------------------------------

type Svc = {
  type: string
  name: string
  state?: string
  sub?: string
  since?: string
  restarts?: number
  exit_code?: number
  health?: string
  image?: string
  image_update?: boolean
  code?: number
  ms?: number
  error?: string
  link?: string
}
type Guest = {
  vmid: number
  type: string
  name?: string
  status?: string
  onboot?: boolean
  uptime_s?: number
  cpu?: number
  cpus?: number
  mem?: number
  maxmem?: number
  last_backup?: string
}
type Disk = {
  dev: string
  model?: string
  kind?: string
  size?: number
  standby?: boolean
  error?: string
  smart?: {
    passed?: boolean
    temp_c?: number
    power_on_h?: number
    realloc?: number
    pending?: number
    offline_unc?: number
    crc?: number
    wear_pct?: number
    media_errors?: number
    critical_warning?: number
  }
}
type Report = {
  agent?: string
  collected_at?: string
  system?: {
    os?: string
    kernel?: string
    kernel_latest?: string
    reboot_required?: boolean
    uptime_s?: number
    load?: number[]
    cpus?: number
    mem?: { total?: number; available?: number }
    swap?: { total?: number; free?: number }
    temp_c?: number
    root_ro?: boolean
    throttled?: {
      raw?: string; undervolt_now?: boolean; throttled_now?: boolean; softtemp_now?: boolean
      undervolt_boot?: boolean; throttled_boot?: boolean; softtemp_boot?: boolean
    }
  }
  services?: Svc[]
  freshness?: { name: string; age_h?: number; max_h?: number; missing?: boolean }[]
  updates?: { apt?: { total?: number; security?: number; lists_age_h?: number; packages?: { name: string; from?: string; to?: string; security?: boolean }[] } }
  filesystems?: { mount: string; fs?: string; size?: number; used?: number; inodes_pct?: number }[]
  disks?: Disk[]
  guests?: Guest[]
  storage?: { id: string; type?: string; total?: number; used?: number; active?: boolean }[]
  backup_job?: { status?: string; end?: string }
  lvm?: { lv: string; vg?: string; data_pct?: number; meta_pct?: number }[]
  zfs?: {
    pool: string
    size?: number
    alloc?: number
    frag_pct?: number
    cap_pct?: number
    health?: string
    errors?: { read?: number; write?: number; cksum?: number }
    scrub_end?: string
    scrub_state?: string
  }[]
  nvme?: { dev: string; state?: string; aer_correctable?: number; aer_nonfatal?: number; aer_fatal?: number; port_aer_correctable?: number }[]
  cmdline_nvme_fix?: boolean
  nextcloud?: {
    status?: { installed?: boolean; maintenance?: boolean; needsDbUpgrade?: boolean; versionstring?: string }
    cron_age_min?: number
    updates?: string[]
    setupchecks?: { severity: string; title: string }[]
    setupchecks_at?: string
    fpm_max_children_hits?: number
  }
  notes?: string[]
  errors?: string[]
}
type Severity = 'danger' | 'warning' | 'info'
type Muted = { until: string | null; note: string | null }
type Alert = { host: string; key: string; severity: Severity; title: string; detail?: string; hint?: string; since?: string; muted?: Muted }
type Spark = (number | null)[]
type DiskTrend = { spark: Spark; span_h: number; per_day: number; fill_days: number | null }
type Trend = { at: string; disks: Record<string, DiskTrend>; temp: Spark | null }
type Host = {
  id: string
  label: string | null
  parent_id: string | null
  created_at: string
  last_seen_at: string | null
  agent_version: string | null
  online: boolean
  silent_min: number | null
  report: Report | null
  alerts: Omit<Alert, 'host'>[]
  install: string
  trend: Trend | null
  moved_in: Record<string, string>
}
type Pub = { name: string; url: string; ok: boolean; status: number; ms: number; detail: string }
type Ack = { key: string; until: string | null; note: string | null; created_at: string }
type Migration = {
  from: string
  done: number
  items: { key: string; label: string; target: string; keep: boolean; state: 'pi' | 'both' | 'done' | 'missing'; where: string[] }[]
}
type Notify = {
  cron: { last_run: string; configured: boolean; sent: number; last_sent_at: string | null; error: string | null; error_at?: string } | null
  test: { id: number; ts: string; notified: number | null } | null
}
type Data = {
  now: string
  agent_version: string
  hosts: Host[]
  public: Pub[]
  alerts: Alert[]
  acks: Ack[]
  migration: Migration | null
  notify: Notify
}
type HsEvent = { id: number; host_id: string; ts: string; kind: string; key: string; severity: string | null; message: string; notified: number }
type Tone = 'ok' | 'warn' | 'danger' | 'info' | 'neutral'

// ---------------------------------------------------------------------------
// Formátování
// ---------------------------------------------------------------------------

const SEV_RANK: Record<string, number> = { danger: 0, warning: 1, info: 2 }

function ago(iso?: string | null): string {
  if (!iso) return '—'
  const min = Math.round((Date.now() - Date.parse(iso)) / 60000)
  if (min < 1) return 'právě teď'
  if (min < 60) return `před ${min} min`
  if (min < 48 * 60) return `před ${Math.round(min / 60)} h`
  return `před ${Math.round(min / 1440)} d`
}

function dur(s?: number): string {
  if (s === undefined || s === null) return '—'
  if (s < 3600) return `${Math.round(s / 60)} min`
  if (s < 172800) return `${Math.round(s / 3600)} h`
  return `${Math.round(s / 86400)} d`
}

function bytes(n?: number): string {
  if (!n) return '0 B'
  const u = ['B', 'kB', 'MB', 'GB', 'TB']
  let i = 0
  let v = n
  while (v >= 1000 && i < u.length - 1) {
    v /= 1000
    i++
  }
  return `${v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1)} ${u[i]}`
}

const clock = new Intl.DateTimeFormat('cs-CZ', { day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' })
const at = (iso?: string | null) => (iso ? clock.format(new Date(iso)) : '—')
const pct = (used?: number, total?: number) => (total ? Math.round(((used || 0) / total) * 100) : 0)

// Stejné zaokrouhlení jako aboutDays ve functions/_homeserver.js („za ~3 týdny").
function aboutDays(days: number): string {
  const plural = (n: number, one: string, few: string, many: string) => (n === 1 ? one : n >= 2 && n <= 4 ? few : many)
  if (days < 1) return 'do 24 h'
  if (days < 10) {
    const n = Math.round(days)
    return `za ~${n} ${plural(n, 'den', 'dny', 'dní')}`
  }
  if (days < 60) {
    const n = Math.round(days / 7)
    return `za ~${n} ${plural(n, 'týden', 'týdny', 'týdnů')}`
  }
  if (days < 365) {
    const n = Math.round(days / 30)
    return `za ~${n} ${plural(n, 'měsíc', 'měsíce', 'měsíců')}`
  }
  return 'za víc než rok'
}

const dayFmt = new Intl.DateTimeFormat('cs-CZ', { weekday: 'long', day: 'numeric', month: 'numeric' })
const timeFmt = new Intl.DateTimeFormat('cs-CZ', { hour: '2-digit', minute: '2-digit' })

// Ztlumená varování se do barev a počtů nepočítají.
function worst(alerts: { severity: string; muted?: Muted }[]): Severity | null {
  let best: Severity | null = null
  for (const a of alerts) {
    if (a.muted || (a.severity !== 'danger' && a.severity !== 'warning')) continue
    if (!best || SEV_RANK[a.severity] < SEV_RANK[best]) best = a.severity as Severity
  }
  return best
}

const sevTone = (s: Severity | null): Tone => (s === 'danger' ? 'danger' : s === 'warning' ? 'warn' : 'ok')

function hostTone(h: Host): Tone {
  if (!h.last_seen_at) return 'neutral'
  if (!h.online) return 'danger'
  return sevTone(worst(h.alerts))
}

function svcProblem(s: Svc): Severity | null {
  if (s.type === 'systemd') return s.state === 'active' || s.state === 'activating' ? null : s.state === 'not-found' ? 'warning' : 'danger'
  if (s.type === 'docker') return s.state === 'running' ? (s.health === 'unhealthy' ? 'warning' : null) : s.state === 'restarting' ? 'warning' : 'danger'
  if (s.type === 'mount') return s.state === 'up' ? null : 'warning'
  return s.state === 'down' ? 'danger' : (s.ms ?? 0) > (s.type === 'dns' ? 500 : 3000) ? 'warning' : null
}

function svcStatus(s: Svc): string {
  if (s.type === 'systemd') return `${s.state}${s.sub && s.sub !== 'running' && s.sub !== s.state ? ` (${s.sub})` : ''}${s.since ? ` · ${ago(s.since).replace('před ', '')}` : ''}`
  if (s.type === 'docker') return s.state === 'running' ? `${ago(s.since).replace('před ', '')}${s.health ? ` · ${s.health}` : ''}` : `${s.state}${s.exit_code ? ` (${s.exit_code})` : ''}`
  if (s.type === 'mount') return s.state === 'up' ? 'připojeno' : 'nepřipojeno'
  return s.state === 'up' ? `${s.code ? `${s.code} · ` : ''}${s.ms} ms` : s.error || `HTTP ${s.code}`
}

// ---------------------------------------------------------------------------
// Drobné komponenty
// ---------------------------------------------------------------------------

function Dot({ tone, title }: { tone: Tone; title?: string }) {
  return <span className={`hub-dot hub-dot-${tone}`} title={title} />
}

function Meter({ value, warn = 80, danger = 90 }: { value: number; warn?: number; danger?: number }) {
  const tone = value >= danger ? 'hub-meter-danger' : value >= warn ? 'hub-meter-warn' : ''
  return (
    <div className={`hub-meter ${tone}`}>
      <span style={{ width: `${Math.min(100, Math.max(2, value))}%` }} />
    </div>
  )
}

// Popisek, hodnota vpravo a ukazatel pod nimi.
function Gauge({ label, value, right, warn, danger }: { label: ReactNode; value: number; right: ReactNode; warn?: number; danger?: number }) {
  return (
    <div className="space-y-1">
      <div className="flex justify-between gap-3 text-sm">
        <span className="truncate">{label}</span>
        <span className="text-muted-foreground shrink-0 text-xs">{right}</span>
      </div>
      <Meter value={value} warn={warn} danger={danger} />
    </div>
  )
}

function CopyLine({ text }: { text: string }) {
  const [done, setDone] = useState(false)
  return (
    <div className="flex items-center gap-2 min-w-0">
      <code className="hub-chip !text-[0.72rem] !normal-case !tracking-normal truncate min-w-0 flex-1 py-1">{text}</code>
      <button
        className="hub-btn hub-btn-ghost hub-btn-sm shrink-0"
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(text)
            setDone(true)
            setTimeout(() => setDone(false), 1500)
          } catch {
            // schránka nemusí být k dispozici, text jde označit ručně
          }
        }}
      >
        {done ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
      </button>
    </div>
  )
}

// Karta dashboardu: ikona + nadpis, volitelně stav vpravo.
function Panel({ icon, title, aside, children, tone, className = '' }: { icon: ReactNode; title: string; aside?: ReactNode; children: ReactNode; tone?: Severity | null; className?: string }) {
  const edge = tone === 'danger' ? 'hub-edge-danger' : tone === 'warning' ? 'hub-edge-warn' : ''
  return (
    <section className={`hub-card ${edge} p-4 flex flex-col gap-3 min-w-0 ${className}`}>
      <div className="flex items-center justify-between gap-3">
        <div className="hub-label flex items-center gap-2">
          <span className="text-mint/80">{icon}</span>
          {title}
        </div>
        {aside}
      </div>
      {children}
    </section>
  )
}

function Sub({ children }: { children: ReactNode }) {
  return <div className="hub-label !text-[0.62rem] mt-1">{children}</div>
}

type MuteFn = (a: Alert, days: number | null, note: string) => void

const MUTE_OPTIONS: [number | null, string][] = [
  [1, 'na den'],
  [7, 'na týden'],
  [30, 'na měsíc'],
  [null, 'natrvalo'],
]

// Varování; se zvonečkem vpravo jde ztlumit („vím o tom": nepočítá se, cron ho neposílá).
function AlertRow({ a, onClick, showHost = true, onMute }: { a: Alert; onClick?: () => void; showHost?: boolean; onMute?: MuteFn }) {
  const [muting, setMuting] = useState(false)
  const [note, setNote] = useState('')
  const edge = a.severity === 'danger' ? 'hub-edge-danger' : a.severity === 'warning' ? 'hub-edge-warn' : 'hub-edge-info'
  const Tag = onClick ? 'button' : 'div'
  return (
    <div className={`hub-card ${onClick ? 'hub-card-hover' : ''} ${edge}`}>
      <div className="flex items-start">
        <Tag onClick={onClick} className={`flex-1 min-w-0 text-left pl-4 ${onMute ? 'pr-2' : 'pr-4'} py-2.5 flex items-start gap-3`}>
          {showHost && <span className="hub-chip shrink-0 mt-0.5">{a.host || 'zvenku'}</span>}
          <div className="min-w-0 flex-1">
            <div className="text-sm font-medium">{a.title}</div>
            {a.detail && <div className="text-xs text-muted-foreground mt-0.5 break-words">{a.detail}</div>}
            {a.hint && <div className="text-xs text-mint/80 mt-1 break-words">{a.hint}</div>}
          </div>
          <span className="hub-label shrink-0 hidden sm:block">{ago(a.since)}</span>
        </Tag>
        {onMute && (
          <button
            className="hub-btn hub-btn-quiet hub-btn-sm shrink-0 my-1.5 mr-1.5"
            onClick={() => setMuting((v) => !v)}
            aria-expanded={muting}
            title="Ztlumit: vím o tom, nehlásit"
          >
            <BellOff className="w-3.5 h-3.5" />
          </button>
        )}
      </div>
      {muting && onMute && (
        <div className="hub-divider mx-4 pt-2.5 pb-3 flex flex-wrap items-center gap-2">
          <span className="hub-label mr-1">Ztlumit</span>
          <input className="hub-input !py-1 !text-xs flex-1 min-w-36 max-w-72" placeholder="poznámka (nepovinná)" value={note} onChange={(e) => setNote(e.target.value)} />
          {MUTE_OPTIONS.map(([days, label]) => (
            <button
              key={label}
              className="hub-btn hub-btn-ghost hub-btn-sm"
              onClick={() => {
                setMuting(false)
                onMute(a, days, note)
              }}
            >
              {label}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

// Ztlumená varování (sbalený seznam pod Pozor), s tlačítkem Zrušit.
function MutedList({ acks, alerts, onUnmute }: { acks: Ack[]; alerts: Alert[]; onUnmute: (key: string) => void }) {
  if (!acks.length) return null
  const byKey = new Map(alerts.map((a) => [`${a.host}:${a.key}`, a]))
  return (
    <details>
      <summary className="hub-label cursor-pointer select-none">Ztlumené · {acks.length}</summary>
      <div className="space-y-2 mt-2">
        {acks.map((k) => {
          const a = byKey.get(k.key)
          const host = k.key.slice(0, k.key.indexOf(':'))
          return (
            <div key={k.key} className="hub-card px-4 py-2.5 flex items-start gap-3 text-sm">
              <span className="hub-chip shrink-0 mt-0.5">{host || 'zvenku'}</span>
              <div className="min-w-0 flex-1 text-muted-foreground">
                <div className={a ? '' : 'italic'}>{a ? a.title : `${k.key.slice(host.length + 1)} (teď neplatí)`}</div>
                <div className="text-xs mt-0.5">
                  {k.until ? `do ${at(k.until)}` : 'natrvalo'}
                  {k.note ? ` · ${k.note}` : ''}
                </div>
              </div>
              <button className="hub-btn hub-btn-quiet hub-btn-sm shrink-0" onClick={() => onUnmute(k.key)}>
                <Bell className="w-3.5 h-3.5" /> Zrušit
              </button>
            </div>
          )
        })}
      </div>
    </details>
  )
}

// Sparklina: čára + jemná plocha pod ní, mezery v datech (null) přeruší čáru.
// minSpan drží měřítko, aby se šum o desetinu procenta netvářil jako skok.
function Sparkline({ values, tone, minSpan = 2, small, title }: { values: Spark; tone?: 'warn' | 'danger' | 'info'; minSpan?: number; small?: boolean; title?: string }) {
  const nums = values.filter((v): v is number => v !== null)
  if (nums.length < 2) return null
  let lo = Math.min(...nums)
  let hi = Math.max(...nums)
  if (hi - lo < minSpan) {
    const mid = (hi + lo) / 2
    lo = mid - minSpan / 2
    hi = mid + minSpan / 2
  }
  const H = 28
  const W = Math.max(1, values.length - 1)
  const y = (v: number) => H - 2 - ((v - lo) / (hi - lo)) * (H - 4)
  const segs: string[][] = []
  let cur: string[] = []
  values.forEach((v, i) => {
    if (v === null) {
      if (cur.length) segs.push(cur)
      cur = []
    } else cur.push(`${i},${y(v).toFixed(2)}`)
  })
  if (cur.length) segs.push(cur)
  return (
    <svg className={`hub-spark ${small ? 'hub-spark-sm' : ''} ${tone ? `hub-spark-${tone}` : ''}`} viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label={title}>
      {title && <title>{title}</title>}
      {segs.map((s, i) =>
        s.length > 1 ? (
          <g key={i}>
            <path className="hub-spark-area" d={`M${s[0].split(',')[0]},${H} L${s.join(' L')} L${s[s.length - 1].split(',')[0]},${H} Z`} />
            <path className="hub-spark-line" d={`M${s.join(' L')}`} />
          </g>
        ) : null,
      )}
    </svg>
  )
}

// Pod ukazatelem zaplnění: sparklina 14 dní a odhad zaplnění.
function DiskTrendRow({ t }: { t?: DiskTrend }) {
  if (!t) return null
  const tone = t.fill_days === null ? undefined : t.fill_days < 7 ? 'danger' : t.fill_days < 30 ? 'warn' : undefined
  const text =
    t.span_h < 72
      ? `odhad po 3 dnech dat (zatím ${t.span_h < 48 ? `${t.span_h} h` : `${Math.round(t.span_h / 24)} dny`})`
      : t.fill_days === null
        ? 'neroste'
        : `plný ${aboutDays(t.fill_days)} (+${bytes(t.per_day)}/den)`
  return (
    <div className="flex items-center gap-3 -mt-0.5">
      <div className="flex-1 min-w-0">
        <Sparkline values={t.spark} tone={tone} small title="Obsazení za 14 dní" />
      </div>
      <span className={'text-[0.7rem] shrink-0 ' + (tone === 'danger' ? 'text-danger' : tone === 'warn' ? 'text-warning' : 'text-muted-foreground')}>
        14 d · {text}
      </span>
    </div>
  )
}

function StatusPill({ h }: { h: Host }) {
  if (!h.last_seen_at) return <span className="hub-pill hub-pill-neutral">čeká na report</span>
  if (!h.online) return <span className="hub-pill hub-pill-danger">mlčí {h.silent_min} min</span>
  return (
    <span className="hub-pill hub-pill-ok">
      <Dot tone="ok" /> online
    </span>
  )
}

// ---------------------------------------------------------------------------
// Dashboard jednoho stroje
// ---------------------------------------------------------------------------

function HostDashboard({ host, hosts }: { host: Host; hosts: Host[] }) {
  const r = host.report
  if (!r) {
    return (
      <div className="hub-card p-5 space-y-3">
        <p className="text-sm text-muted-foreground">Stroj zatím neposlal žádný report. Instalace agenta (zeptá se na token):</p>
        <CopyLine text={host.install} />
      </div>
    )
  }
  const keys = host.alerts.map((a) => a.key)
  const sevOf = (re: RegExp) => worst(host.alerts.filter((a) => re.test(a.key)))
  return (
    // Dlaždice se skládají do sloupců podle skutečné výšky (masonry), ne do řádků
    // mřížky, takže pod krátkými panely nezůstávají díry.
    <div className={'columns-1 md:columns-2 xl:columns-3 gap-3 [&>*]:mb-3 [&>*]:break-inside-avoid ' + (host.online ? '' : 'opacity-60')}>
      {/* Pořadí je pro sloupce: Systém+Disky | VM+Služby | Úložiště+zbytek vyjdou u Dellu zhruba stejně vysoké. */}
      <SystemPanel host={host} tone={sevOf(/^(sys:(root_ro|temp|load|mem|swap)|pi:)/)} />
      {((r.disks?.length ?? 0) > 0 || (r.guests?.length ?? 0) > 0) && <DisksPanel r={r} tone={sevOf(/^(smart|nvme|backup|guest:\d+:backup)/)} />}
      {(r.guests?.length ?? 0) > 0 && <GuestsPanel r={r} hosts={hosts} tone={sevOf(/^guest:\d+:down/)} />}
      <ServicesPanel r={r} tone={sevOf(/^(svc|fresh)/)} movedIn={host.moved_in ?? {}} />
      <StoragePanel r={r} tone={sevOf(/^(fs|fill|inodes|storage|lvm|zfs)/)} trend={host.trend} />
      <UpdatesPanel host={host} tone={sevOf(/^(apt|sys:reboot|sys:eol)/)} hasImages={keys.includes('img:update')} />
      {r.nextcloud && <NextcloudPanel r={r} tone={sevOf(/^nc:/)} />}
      {((r.notes?.length ?? 0) > 0 || (r.errors?.length ?? 0) > 0) && (
        <Panel icon={<Info className="w-3.5 h-3.5" />} title="Poznámky">
          {r.notes?.map((n) => (
            <p key={n} className="text-sm">
              {n}
            </p>
          ))}
          {(r.errors?.length ?? 0) > 0 && (
            <>
              <Sub>Co agent nedokázal sebrat</Sub>
              {r.errors!.map((e) => (
                <div key={e} className="text-muted-foreground font-mono text-xs">
                  {e}
                </div>
              ))}
            </>
          )}
        </Panel>
      )}
    </div>
  )
}

function SystemPanel({ host, tone }: { host: Host; tone: Severity | null }) {
  const s = host.report?.system ?? {}
  const memPct = s.mem?.total ? 100 - pct(s.mem.available, s.mem.total) : 0
  const swapPct = s.swap?.total ? 100 - pct(s.swap.free, s.swap.total) : 0
  const loadPct = s.load && s.cpus ? Math.round((s.load[2] / s.cpus) * 100) : 0
  const temps = (host.trend?.temp ?? []).filter((v): v is number => v !== null)
  return (
    <Panel icon={<Cpu className="w-3.5 h-3.5" />} title="Systém" tone={tone} aside={s.temp_c !== undefined ? <span className={'text-sm ' + ((s.temp_c ?? 0) > 80 ? 'text-warning' : '')}>{Math.round(s.temp_c!)} °C</span> : undefined}>
      <div className="text-sm">
        {s.os}
        <div className="text-xs text-muted-foreground font-mono truncate">{s.kernel}</div>
      </div>
      <Gauge label="Load (15 min)" value={loadPct} warn={100} danger={150} right={`${s.load?.[2]?.toFixed(2) ?? '—'} / ${s.cpus} jader`} />
      <Gauge label="RAM" value={memPct} warn={90} danger={95} right={`${bytes((s.mem?.total ?? 0) - (s.mem?.available ?? 0))} / ${bytes(s.mem?.total)}`} />
      {s.swap?.total ? <Gauge label="Swap" value={swapPct} warn={50} danger={80} right={`${bytes((s.swap.total ?? 0) - (s.swap.free ?? 0))} / ${bytes(s.swap.total)}`} /> : null}
      {temps.length > 1 && (
        <div className="space-y-1">
          <div className="flex justify-between gap-3 text-sm">
            <span>Teplota CPU · 24 h</span>
            <span className="text-muted-foreground shrink-0 text-xs">
              min {Math.round(Math.min(...temps))} / max {Math.round(Math.max(...temps))} °C
            </span>
          </div>
          <Sparkline values={host.trend!.temp!} minSpan={10} small tone={Math.max(...temps) > 90 ? 'danger' : Math.max(...temps) > 80 ? 'warn' : 'info'} title="Teplota CPU za 24 h" />
        </div>
      )}
      <div className="text-xs text-muted-foreground flex flex-wrap gap-x-3 gap-y-1">
        <span>běží {dur(s.uptime_s)}</span>
        <span>report {at(host.report?.collected_at)}</span>
        <span>agent {host.agent_version}</span>
      </div>
      {s.root_ro && <div className="text-sm text-danger">Kořenový filesystém je jen pro čtení.</div>}
      {s.throttled && (
        <div className="text-xs flex flex-wrap gap-x-3">
          <span className={s.throttled.undervolt_now ? 'text-danger' : s.throttled.undervolt_boot ? 'text-warning' : 'text-muted-foreground'}>
            Napájení Pi: {s.throttled.undervolt_now ? 'podpětí teď' : s.throttled.undervolt_boot ? 'podpětí od startu' : 'v pořádku'}
          </span>
          {(s.throttled.throttled_now || s.throttled.softtemp_now || s.throttled.throttled_boot || s.throttled.softtemp_boot) && (
            <span className={s.throttled.throttled_now || s.throttled.softtemp_now ? 'text-warning' : 'text-muted-foreground'}>
              Teplotní limit: {s.throttled.throttled_now || s.throttled.softtemp_now ? 'škrtí teď' : 'dosažen od startu'}
            </span>
          )}
        </div>
      )}
    </Panel>
  )
}

function GuestsPanel({ r, hosts, tone }: { r: Report; hosts: Host[]; tone: Severity | null }) {
  return (
    <Panel icon={<Boxes className="w-3.5 h-3.5" />} title="VM a kontejnery" tone={tone}>
      <div className="space-y-3">
        {r.guests!.map((g) => {
          const agent = hosts.find((h) => h.id === g.name)
          const running = g.status === 'running'
          const tone: Tone = !running ? (g.onboot ? 'danger' : 'neutral') : agent ? hostTone(agent) : 'ok'
          const problems = agent ? agent.alerts.filter((a) => a.severity !== 'info' && !a.muted).length : 0
          // Co ve VM běží podle jejího agenta: kontejnery a webové kontroly, jinak systemd služby.
          const svcs = agent?.report?.services ?? []
          const containers = new Set(svcs.filter((s) => s.type === 'docker').map((s) => s.name.toLowerCase()))
          // webová kontrola se stejným jménem jako kontejner (vaultwarden / Vaultwarden) jen jednou
          const apps = svcs.filter((s) => s.type === 'docker' || (s.type === 'http' && !containers.has(s.name.toLowerCase())))
          const inside = apps.length ? apps : svcs.filter((s) => s.type === 'systemd')
          // Vypnutá VM: z posledního reportu nic neběží. Mlčící agent: stav služeb neznámý (šedě).
          const fresh = !!agent?.online
          const name = (
            <span className="flex items-center gap-2 min-w-0">
              <Dot tone={tone} title={g.status} />
              <span className="font-mono font-medium truncate">{g.name}</span>
              <span className="hub-chip !py-0">{g.type === 'lxc' ? 'CT' : 'VM'} {g.vmid}</span>
              {problems > 0 && <span className={`hub-pill ${worst(agent!.alerts) === 'danger' ? 'hub-pill-danger' : 'hub-pill-warn'}`}>{problems}</span>}
            </span>
          )
          return (
            <div key={g.vmid} className="space-y-1">
              <div className="flex items-center justify-between gap-2">
                {agent && g.type !== 'lxc' ? (
                  <Link to={`/private/servery/${agent.id}`} className="group flex items-center gap-1 min-w-0 hover:text-mint">
                    {name}
                    <ArrowRight className="w-3.5 h-3.5 text-muted-foreground group-hover:text-aqua shrink-0" />
                  </Link>
                ) : (
                  name
                )}
                <span className="text-xs text-muted-foreground shrink-0">{running ? `${dur(g.uptime_s)} · CPU ${g.cpu ?? 0} %` : g.status}</span>
              </div>
              {running && g.maxmem ? <Meter value={pct(g.mem, g.maxmem)} warn={90} danger={95} /> : null}
              <div className="text-[0.7rem] text-muted-foreground flex flex-wrap gap-x-3">
                {running && g.maxmem ? <span>RAM {pct(g.mem, g.maxmem)} % z {bytes(g.maxmem)}</span> : null}
                <span>záloha {at(g.last_backup)}</span>
                {!g.onboot && <span>bez autostartu</span>}
                {agent ? (
                  <span className={running && agent.last_seen_at && !agent.online ? 'text-danger' : ''}>
                    agent{' '}
                    {!agent.last_seen_at
                      ? 'čeká na první report'
                      : agent.online
                        ? ago(agent.last_seen_at)
                        : running
                          ? `mlčí ${ago(agent.last_seen_at).replace('před ', '')}`
                          : `naposledy ${ago(agent.last_seen_at)}`}
                  </span>
                ) : (
                  g.type !== 'lxc' && <span className="text-warning">bez agenta</span>
                )}
              </div>
              {running && inside.length > 0 && (
                <div className="text-[0.7rem] flex flex-wrap gap-x-3 gap-y-0.5" title={fresh ? undefined : 'Agent mlčí, poslední známý stav'}>
                  {inside.slice(0, 8).map((s) => {
                    const p = fresh ? svcProblem(s) : null
                    return (
                      <span key={s.type + s.name} className="flex items-center gap-1 min-w-0" title={fresh ? `${s.type} · ${svcStatus(s)}` : `${s.type} · stav neznámý (agent mlčí)`}>
                        <Dot tone={fresh ? sevTone(p) : 'neutral'} />
                        <span className={'truncate ' + (!fresh ? 'text-muted-foreground' : p ? 'text-warning' : 'text-foreground/80')}>{s.name}</span>
                      </span>
                    )
                  })}
                  {inside.length > 8 && <span className="text-muted-foreground">+{inside.length - 8}</span>}
                </div>
              )}
            </div>
          )
        })}
      </div>
    </Panel>
  )
}

function ServicesPanel({ r, tone, movedIn }: { r: Report; tone: Severity | null; movedIn: Record<string, string> }) {
  const list = (r.services ?? []).map((s) => ({ s, p: svcProblem(s) }))
  list.sort((a, b) => (SEV_RANK[a.p ?? 'x'] ?? 9) - (SEV_RANK[b.p ?? 'x'] ?? 9) || a.s.type.localeCompare(b.s.type) || a.s.name.localeCompare(b.s.name))
  const bad = list.filter((x) => x.p).length
  return (
    <Panel
      icon={<Activity className="w-3.5 h-3.5" />}
      title="Služby"
      tone={tone}
      aside={<span className="text-xs text-muted-foreground">{bad ? <span className="text-warning">{bad} s problémem</span> : `${list.length} v pořádku`}</span>}
    >
      <div className="grid gap-x-4 gap-y-1.5">
        {list.map(({ s, p }) => (
          <div key={s.type + s.name} className="flex items-center gap-2 text-sm min-w-0">
            <Dot tone={sevTone(p)} />
            <span className={'truncate ' + (p ? 'font-medium' : '')}>{s.name}</span>
            <span className="hub-chip !py-0 !px-1.5 !text-[0.6rem] shrink-0">{s.type}</span>
            {movedIn[`${s.type}:${s.name}`] && (
              <span className="hub-pill hub-pill-info !text-[0.62rem] shrink-0" title="Služba se sem přesunula">
                dřív: {movedIn[`${s.type}:${s.name}`]}
              </span>
            )}
            {s.image_update && <span className="hub-pill hub-pill-info !text-[0.62rem] shrink-0">nová verze</span>}
            <span className={'ml-auto text-xs shrink-0 ' + (p ? 'text-warning' : 'text-muted-foreground')}>{svcStatus(s)}</span>
            {s.link && (
              <a href={s.link} target="_blank" rel="noopener noreferrer" className="text-muted-foreground hover:text-aqua shrink-0">
                <ExternalLink className="w-3 h-3" />
              </a>
            )}
          </div>
        ))}
      </div>
      {(r.freshness?.length ?? 0) > 0 && (
        <>
          <Sub>Pravidelné úlohy</Sub>
          {r.freshness!.map((f) => {
            const sev: Severity | null = f.missing || (f.age_h ?? 0) > 2 * (f.max_h ?? 0) ? 'danger' : (f.age_h ?? 0) > (f.max_h ?? 0) ? 'warning' : null
            return (
              <div key={f.name} className="flex items-center gap-2 text-sm">
                <Dot tone={sevTone(sev)} />
                <span>{f.name}</span>
                <span className="ml-auto text-xs text-muted-foreground">{f.missing ? 'soubor chybí' : `před ${f.age_h} h (limit ${f.max_h} h)`}</span>
              </div>
            )
          })}
        </>
      )}
    </Panel>
  )
}

function StoragePanel({ r, tone, trend }: { r: Report; tone: Severity | null; trend: Trend | null }) {
  const stores = (r.storage ?? []).filter((s) => s.total && s.active)
  const td = (metric: string) => trend?.disks[metric]
  return (
    <Panel icon={<Database className="w-3.5 h-3.5" />} title="Úložiště" tone={tone}>
      {stores.map((s) => (
        <div key={s.id} className="space-y-1">
          <Gauge label={<span className="font-mono">{s.id}</span>} value={pct(s.used, s.total)} right={`${bytes(s.used)} / ${bytes(s.total)} · ${s.type}`} />
          <DiskTrendRow t={td(`storage:${s.id}:used`)} />
        </div>
      ))}
      {(r.filesystems ?? []).length > 0 && stores.length > 0 && <Sub>Filesystémy</Sub>}
      {(r.filesystems ?? []).map((f) => (
        <div key={f.mount} className="space-y-1">
          <Gauge
            label={<span className="font-mono">{f.mount}</span>}
            value={pct(f.used, f.size)}
            right={`${bytes(f.used)} / ${bytes(f.size)}${f.inodes_pct !== undefined && f.inodes_pct >= 50 ? ` · inody ${f.inodes_pct} %` : ''}`}
          />
          <DiskTrendRow t={td(`fs:${f.mount}:used`)} />
        </div>
      ))}
      {(r.lvm ?? []).map((l) => (
        <div key={l.lv} className="space-y-1.5">
          <Sub>
            LVM-thin {l.vg}/{l.lv}
          </Sub>
          <Gauge label="data" value={l.data_pct ?? 0} right={`${Math.round(l.data_pct ?? 0)} %`} />
          <Gauge label="metadata" value={l.meta_pct ?? 0} warn={70} danger={85} right={`${Math.round(l.meta_pct ?? 0)} %`} />
        </div>
      ))}
      {(r.zfs?.length ?? 0) > 0 && <Sub>ZFS pooly</Sub>}
      {(r.zfs ?? []).map((z) => {
        const errs = (z.errors?.read ?? 0) + (z.errors?.write ?? 0) + (z.errors?.cksum ?? 0)
        const bad = z.health !== 'ONLINE' || errs > 0
        return (
          <div key={z.pool} className="space-y-1">
            <div className="flex items-center gap-2 text-sm">
              <Dot tone={bad ? 'danger' : 'ok'} />
              <span className="font-mono">{z.pool}</span>
              <span className={'text-xs ' + (bad ? 'text-danger' : 'text-muted-foreground')}>
                {z.health} · chyby {errs}
              </span>
              <span className="ml-auto text-xs text-muted-foreground">scrub {z.scrub_state === 'running' ? 'běží' : z.scrub_end ? at(z.scrub_end) : 'zatím žádný'}</span>
            </div>
            {/* Pool, který Proxmox hlásí i jako úložiště, má trend už nahoře. */}
            {!stores.some((s) => s.id === z.pool) && <DiskTrendRow t={td(`zfs:${z.pool}:alloc`)} />}
          </div>
        )
      })}
    </Panel>
  )
}

function DisksPanel({ r, tone }: { r: Report; tone: Severity | null }) {
  return (
    <Panel icon={<HardDrive className="w-3.5 h-3.5" />} title="Disky a zálohy" tone={tone}>
      {(r.disks ?? []).map((d) => {
        const s = d.smart
        const bad = s?.passed === false || (s?.pending ?? 0) > 0 || (s?.offline_unc ?? 0) > 0 || (s?.media_errors ?? 0) > 0 || !!s?.critical_warning
        const nv = d.kind === 'nvme' ? r.nvme?.find((n) => d.dev.endsWith(n.dev)) : undefined
        const pcie = nv ? (nv.aer_correctable ?? 0) + (nv.port_aer_correctable ?? 0) : 0
        return (
          <div key={d.dev} className="text-sm space-y-0.5">
            <div className="flex items-center gap-2 min-w-0">
              <Dot tone={bad ? 'danger' : s ? 'ok' : 'neutral'} />
              <span className="font-medium truncate">{d.model || d.dev}</span>
              <span className="ml-auto text-xs text-muted-foreground shrink-0">
                {d.kind}
                {d.size ? ` · ${bytes(d.size)}` : ''}
              </span>
            </div>
            <div className="text-xs text-muted-foreground pl-4">
              {s ? (
                <>
                  SMART {s.passed === false ? 'FAILED' : 'OK'}
                  {s.temp_c !== undefined ? ` · ${s.temp_c} °C` : ''}
                  {s.power_on_h !== undefined ? ` · ${s.power_on_h.toLocaleString('cs-CZ')} h` : ''}
                  {s.wear_pct !== undefined ? ` · opotřebení ${s.wear_pct} %` : ''}
                  {s.realloc ? ` · přemapováno ${s.realloc}` : ''}
                  {s.pending ? ` · pending ${s.pending}` : ''}
                  {s.media_errors ? ` · chyby média ${s.media_errors}` : ''}
                  {d.standby ? ' · spí' : ''}
                </>
              ) : (
                d.error || 'bez SMART dat'
              )}
              {nv && (
                <span className={nv.state !== 'live' || pcie > 0 ? ' text-warning' : ''}>
                  {` · řadič ${nv.state} · PCIe chyb ${pcie}`}
                  {r.cmdline_nvme_fix === false ? ' · oprava z 28. 11. chybí' : ''}
                </span>
              )}
            </div>
          </div>
        )
      })}
      {(r.guests?.length ?? 0) > 0 && (
        <>
          <Sub>Zálohy VM</Sub>
          {r.backup_job && (
            <div className="flex items-center gap-2 text-sm">
              <Dot tone={r.backup_job.status === 'OK' ? 'ok' : 'danger'} />
              <span>Poslední úloha</span>
              <span className="ml-auto text-xs text-muted-foreground">
                {at(r.backup_job.end)} · {r.backup_job.status}
              </span>
            </div>
          )}
          {r.guests!.map((g) => {
            const age = g.last_backup ? (Date.now() - Date.parse(g.last_backup)) / 36e5 : Infinity
            const sev: Severity | null = !g.last_backup ? 'danger' : age > 26 ? 'warning' : null
            return (
              <div key={g.vmid} className="flex items-center gap-2 text-sm">
                <Dot tone={sevTone(sev)} />
                <span className="font-mono">{g.name}</span>
                <span className="ml-auto text-xs text-muted-foreground">{g.last_backup ? at(g.last_backup) : 'bez zálohy'}</span>
              </div>
            )
          })}
        </>
      )}
    </Panel>
  )
}

function UpdatesPanel({ host, tone, hasImages }: { host: Host; tone: Severity | null; hasImages: boolean }) {
  const r = host.report!
  const apt = r.updates?.apt
  const sys = r.system
  const images = (r.services ?? []).filter((s) => s.image_update)
  const dockerHost = (r.services ?? []).some((s) => s.type === 'docker')
  return (
    <Panel
      icon={<Download className="w-3.5 h-3.5" />}
      title="Aktualizace"
      tone={tone}
      aside={apt ? <span className={'text-sm ' + (apt.security ? 'text-warning' : apt.total ? '' : 'text-muted-foreground')}>{apt.total ? `${apt.total} balíčků` : 'aktuální'}</span> : undefined}
    >
      {apt && (
        <div className="text-sm space-y-1">
          <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
            {apt.security ? <span className="text-warning">{apt.security} bezpečnostních</span> : <span>bez bezpečnostních</span>}
            <span className={(apt.lists_age_h ?? 0) > 72 ? 'text-warning' : ''}>seznam {apt.lists_age_h !== undefined ? `${Math.round(apt.lists_age_h)} h starý` : '—'}</span>
          </div>
          {(apt.packages?.length ?? 0) > 0 && (
            <details>
              <summary className="text-xs text-muted-foreground cursor-pointer select-none hover:text-foreground">Seznam balíčků</summary>
              <div className="mt-1 grid gap-0.5 font-mono text-[0.7rem] max-h-56 overflow-auto">
                {apt.packages!.map((p) => (
                  <div key={p.name} className={p.security ? 'text-warning' : ''}>
                    {p.name} <span className="text-muted-foreground">{p.to}</span>
                  </div>
                ))}
              </div>
            </details>
          )}
          {dockerHost && apt.packages?.some((p) => p.name === 'docker-ce') && (
            <p className="text-xs text-warning">docker-ce restartuje všechny kontejnery včetně Pi-hole (chvíli bez DNS).</p>
          )}
        </div>
      )}
      <div className="flex items-center gap-2 text-sm">
        <Dot tone={sys?.reboot_required ? 'warn' : 'ok'} />
        <span>Jádro</span>
        <span className="ml-auto text-xs text-muted-foreground truncate">{sys?.reboot_required ? `${sys.kernel_latest} čeká na restart` : 'nejnovější běží'}</span>
      </div>
      {hasImages && (
        <div className="flex items-start gap-2 text-sm">
          <Dot tone="info" />
          <span>Nové images</span>
          <span className="ml-auto text-xs text-muted-foreground text-right">{images.map((s) => s.name).join(', ')}</span>
        </div>
      )}
      {apt?.total ? <CopyLine text="sudo apt update && sudo apt full-upgrade" /> : null}
      {hasImages ? <CopyLine text="docker compose pull && docker compose up -d" /> : null}
    </Panel>
  )
}

function NextcloudPanel({ r, tone }: { r: Report; tone: Severity | null }) {
  const nc = r.nextcloud!
  return (
    <Panel icon={<Cloud className="w-3.5 h-3.5" />} title="Nextcloud" tone={tone} aside={<span className="text-sm">{nc.status?.versionstring ?? '—'}</span>}>
      <div className="grid gap-1.5 text-sm">
        <div className="flex items-center gap-2">
          <Dot tone={nc.status?.maintenance ? 'warn' : nc.status ? 'ok' : 'danger'} />
          <span>Stav</span>
          <span className="ml-auto text-xs text-muted-foreground">{!nc.status ? 'neodpovídá' : nc.status.maintenance ? 'údržbový režim' : 'v provozu'}</span>
        </div>
        <div className="flex items-center gap-2">
          <Dot tone={(nc.cron_age_min ?? 0) > 15 ? 'warn' : 'ok'} />
          <span>Cron</span>
          <span className="ml-auto text-xs text-muted-foreground">{nc.cron_age_min !== undefined ? `před ${Math.round(nc.cron_age_min)} min` : '—'}</span>
        </div>
        <div className="flex items-center gap-2">
          <Dot tone={nc.fpm_max_children_hits ? 'warn' : 'ok'} />
          <span>PHP-FPM</span>
          <span className="ml-auto text-xs text-muted-foreground">{nc.fpm_max_children_hits ? `limit workerů ${nc.fpm_max_children_hits}×` : 'bez front'}</span>
        </div>
        <div className="flex items-start gap-2">
          <Dot tone={nc.setupchecks?.length ? 'warn' : 'ok'} />
          <span className="shrink-0">Přehled kontrol</span>
          <span className="ml-auto text-xs text-muted-foreground text-right">{nc.setupchecks?.length ? nc.setupchecks.map((c) => c.title).join(' · ') : 'bez varování'}</span>
        </div>
        <div className="flex items-start gap-2">
          <Dot tone={nc.updates?.length ? 'info' : 'ok'} />
          <span className="shrink-0">Aplikace</span>
          <span className="ml-auto text-xs text-muted-foreground text-right">{nc.updates?.length ? `${nc.updates.length} aktualizací` : 'aktuální'}</span>
        </div>
      </div>
    </Panel>
  )
}

// ---------------------------------------------------------------------------
// Přesun z Pi, notifikace, historie
// ---------------------------------------------------------------------------

const MIGRATION_STATE: Record<Migration['items'][number]['state'], { tone: Tone; text: (w: string[], from: string) => string }> = {
  done: { tone: 'ok', text: (w) => `teď ${w.join(', ')}` },
  both: { tone: 'info', text: (w, from) => `běží na obou: ${from} + ${w.join(', ')}` },
  pi: { tone: 'neutral', text: (_w, from) => `zatím jen ${from}` },
  missing: { tone: 'danger', text: () => 'neběží nikde' },
}

function MigrationPanel({ m }: { m: Migration }) {
  const all = m.items.length
  return (
    <Panel
      icon={<Truck className="w-3.5 h-3.5" />}
      title="Přesun z Pi"
      tone={m.items.some((i) => i.state === 'missing') ? 'danger' : null}
      aside={<span className={`hub-pill ${m.done === all ? 'hub-pill-ok' : 'hub-pill-neutral'}`}>{m.done}/{all} hotovo</span>}
    >
      <Meter value={(m.done / all) * 100} warn={101} danger={101} />
      <div className="space-y-1.5 text-sm">
        {m.items.map((it) => {
          const st = MIGRATION_STATE[it.state]
          return (
            <div key={it.key} className="flex items-center gap-x-3 gap-y-0.5 flex-wrap">
              {it.state === 'done' ? <Check className="w-3.5 h-3.5 text-success shrink-0" /> : <Dot tone={st.tone} />}
              <span className={'font-medium ' + (it.state === 'done' ? 'text-muted-foreground' : '')}>{it.label}</span>
              <span className="text-xs text-muted-foreground">→ {it.target}</span>
              <span className={'w-full sm:w-auto sm:ml-auto pl-5 sm:pl-0 text-xs ' + (it.state === 'missing' ? 'text-danger' : 'text-muted-foreground')}>
                {st.text(it.where, m.from)}
                {it.keep && it.state === 'done' ? ', záloha zůstává na Pi' : ''}
              </span>
            </div>
          )
        })}
      </div>
      <p className="text-xs text-muted-foreground">Odškrtává se samo: služba naběhne na novém stroji a z Pi zmizí. Pi-hole na Pi zůstane jako záložní DNS.</p>
    </Panel>
  )
}

function NotifyPanel({ n }: { n: Notify }) {
  const cron = n.cron
  const age = cron ? (Date.now() - Date.parse(cron.last_run)) / 60000 : null
  const state: { tone: Tone; text: string } = !cron
    ? { tone: 'neutral', text: 'Cron zatím neběžel. Worker servery-cron není nasazený (návod v README).' }
    : cron.error
      ? { tone: 'danger', text: `${cron.error} (${ago(cron.error_at)})` }
      : !cron.configured
        ? { tone: 'warn', text: 'Cron běží, ale chybí TG_BOT_TOKEN nebo TG_CHAT_ID.' }
        : (age ?? 0) > 15
          ? { tone: 'warn', text: `Cron naposledy ${ago(cron.last_run)}, má běžet každých 5 min.` }
          : { tone: 'ok', text: `Cron běží (${ago(cron.last_run)})${cron.last_sent_at ? ` · poslední zpráva ${at(cron.last_sent_at)}` : ''}` }
  const t = n.test
  const testText = !t
    ? 'Testovací zprávu zařadí tlačítko „Test Telegramu" v hlavičce.'
    : t.notified === 1
      ? `Testovací zpráva odešla (${at(t.ts)}).`
      : t.notified === 3
        ? 'Testovací zpráva neodešla do hodiny a propadla.'
        : `Testovací zpráva čeká na cron, odejde do 5 minut (zařazena ${at(t.ts)}).`
  return (
    <Panel
      icon={<Send className="w-3.5 h-3.5" />}
      title="Notifikace · Telegram"
      tone={state.tone === 'danger' ? 'danger' : state.tone === 'warn' ? 'warning' : null}
    >
      <div className="flex items-start gap-2 text-sm">
        <span className="mt-1.5">
          <Dot tone={state.tone} />
        </span>
        <span className={state.tone === 'danger' ? 'text-danger' : state.tone === 'warn' ? 'text-warning' : ''}>{state.text}</span>
      </div>
      {testText && <div className="text-sm text-muted-foreground">{testText}</div>}
      <p className="text-xs text-muted-foreground">
        Urgentní hned, i když se vyřeší. Varování jen při vzniku a souhrnně za běh cronu. Informace a ztlumená varování se neposílají.
      </p>
    </Panel>
  )
}

const KIND: Record<string, { label: string; pill: string }> = {
  raised: { label: 'vzniklo', pill: 'hub-pill-warn' },
  cleared: { label: 'vyřešeno', pill: 'hub-pill-ok' },
  offline: { label: 'offline', pill: 'hub-pill-danger' },
  online: { label: 'online', pill: 'hub-pill-ok' },
  reboot: { label: 'restart', pill: 'hub-pill-info' },
  moved: { label: 'přesun', pill: 'hub-pill-info' },
  test: { label: 'test', pill: 'hub-pill-neutral' },
}

// Historie událostí (vznik a vyřešení varování, výpadky, restarty, přesuny).
// hostId = jen jeden stroj, bez něj všechny včetně událostí zvenku.
function HistoryPanel({ hostId, limit = 30, className }: { hostId?: string; limit?: number; className?: string }) {
  const [events, setEvents] = useState<HsEvent[]>([])
  const [next, setNext] = useState<number | null>(null)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')

  const fetchPage = useCallback(
    async (before: number | null) => {
      setBusy(true)
      try {
        const qs = new URLSearchParams({ limit: String(limit) })
        if (hostId) qs.set('host', hostId)
        if (before) qs.set('before', String(before))
        const res = await fetch(`/api/servery/events?${qs}`)
        if (!res.ok) throw new Error(String(res.status))
        const out = (await res.json()) as { events: HsEvent[]; next: number | null }
        setEvents((prev) => (before ? [...prev, ...out.events] : out.events))
        setNext(out.next)
        setErr('')
      } catch (e) {
        setErr(`Historii se nepodařilo načíst (${(e as Error).message}).`)
      } finally {
        setBusy(false)
      }
    },
    [hostId, limit],
  )

  useEffect(() => {
    fetchPage(null)
  }, [fetchPage])

  let lastDay = ''
  return (
    <Panel
      icon={<History className="w-3.5 h-3.5" />}
      title={hostId ? 'Historie' : 'Historie · všechny stroje'}
      className={className}
      aside={
        <button className="hub-btn hub-btn-quiet hub-btn-sm" onClick={() => fetchPage(null)} title="Načíst znovu">
          <RefreshCw className={'w-3.5 h-3.5 ' + (busy ? 'animate-spin' : '')} />
        </button>
      }
    >
      {err && <div className="text-sm text-danger">{err}</div>}
      {!busy && !events.length && !err && (
        <p className="text-sm text-muted-foreground">
          Zatím žádné události. Zapisují se změny stavu: vznik a vyřešení varování (až když trvá 2 reporty po sobě), výpadky, restarty a přesuny služeb.
        </p>
      )}
      <div className="space-y-1">
        {events.map((e, i) => {
          const day = dayFmt.format(new Date(e.ts))
          const head = day !== lastDay ? day : ''
          lastDay = day
          const k = KIND[e.kind] ?? { label: e.kind, pill: 'hub-pill-neutral' }
          const pill = e.kind === 'raised' && e.severity === 'danger' ? 'hub-pill-danger' : e.kind === 'raised' && e.severity === 'info' ? 'hub-pill-info' : k.pill
          return (
            <div key={e.id}>
              {head && <Sub>{i ? <span className="block mt-2">{head}</span> : head}</Sub>}
              <div className="flex items-center gap-2 text-sm py-0.5 flex-wrap">
                <span className="hub-label w-10 shrink-0">{timeFmt.format(new Date(e.ts))}</span>
                <span className={`hub-pill ${pill} shrink-0`}>{k.label}</span>
                {!hostId && <span className="hub-chip !py-0 shrink-0">{e.host_id || 'zvenku'}</span>}
                <span className="min-w-0 flex-1 break-words">{e.message}</span>
                {e.notified === 1 && <Send className="w-3 h-3 text-info shrink-0" aria-label="odesláno na Telegram" />}
              </div>
            </div>
          )
        })}
      </div>
      {next && (
        <button className="hub-btn hub-btn-ghost hub-btn-sm self-start" disabled={busy} onClick={() => fetchPage(next)}>
          Načíst starší
        </button>
      )}
    </Panel>
  )
}

// ---------------------------------------------------------------------------
// Načítání dat (obě stránky)
// ---------------------------------------------------------------------------

function useServery(from: string) {
  const navigate = useNavigate()
  const [data, setData] = useState<Data | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const res = await fetch('/api/servery')
      if (!res.ok) {
        setError(res.status === 403 ? 'Přístup jen pro admina.' : `Nepodařilo se načíst stav (${res.status}).`)
        return
      }
      setData((await res.json()) as Data)
      setError('')
    } catch {
      setError('Nepodařilo se načíst stav.')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (!isAuthed()) {
      navigate(`/login?from=${encodeURIComponent(from)}`, { replace: true })
      return
    }
    if (!isAdmin()) {
      navigate('/private', { replace: true })
      return
    }
    load()
    // Obnova jednou za minutu, jen když je karta vidět.
    const t = setInterval(() => {
      if (document.visibilityState === 'visible') load()
    }, 60_000)
    return () => clearInterval(t)
  }, [navigate, load, from])

  return { data, error, setError, loading, load }
}

async function post(url: string, body?: unknown, method = 'POST') {
  const res = await fetch(url, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  })
  const out = (await res.json().catch(() => ({}))) as { error?: string; id?: string; token?: string; install?: string }
  if (!res.ok) throw new Error(out.error || String(res.status))
  return out
}

// Ztlumení, jeho zrušení a testovací zpráva na Telegram (obě stránky).
function useActions(load: () => Promise<void>, setError: (e: string) => void) {
  const mute: MuteFn = async (a, days, note) => {
    try {
      await post('/api/servery/acks', { host: a.host, key: a.key, days, note: note || undefined })
      await load()
    } catch (e) {
      setError(`Ztlumení selhalo (${(e as Error).message}).`)
    }
  }
  const unmute = async (ackKey: string) => {
    const i = ackKey.indexOf(':')
    const qs = new URLSearchParams({ host: ackKey.slice(0, i), key: ackKey.slice(i + 1) })
    try {
      await post(`/api/servery/acks?${qs}`, undefined, 'DELETE')
      await load()
    } catch (e) {
      setError(`Zrušení ztlumení selhalo (${(e as Error).message}).`)
    }
  }
  const sendTest = async () => {
    try {
      await post('/api/servery/notify-test')
      await load()
    } catch (e) {
      const code = (e as Error).message
      setError(code === 'too_many' ? 'Testovací zprávy nejvýš 3× za 10 minut.' : `Testovací zprávu se nepodařilo zařadit (${code}).`)
    }
  }
  return { mute, unmute, sendTest }
}

function Shell({ children }: { children: ReactNode }) {
  const navigate = useNavigate()
  return (
    <div className="hub-page">
      <TopBar
        section="admin"
        sectionTone="raspberry"
        actions={
          <button
            onClick={async () => {
              await logout()
              navigate('/')
            }}
            className="hub-btn hub-btn-danger"
          >
            <LogOut className="w-4 h-4" />
            <span className="hidden sm:inline">Odhlásit</span>
          </button>
        }
      />
      <main className="hub-container pb-10">{children}</main>
      <SiteFooter note="admin" />
    </div>
  )
}

function ErrorBar({ error, onClose }: { error: string; onClose: () => void }) {
  if (!error) return null
  return (
    <div className="hub-card hub-edge-danger px-4 py-3 mb-4 text-sm flex items-center justify-between gap-3">
      <span>{error}</span>
      <button className="hub-btn hub-btn-quiet hub-btn-sm" onClick={onClose}>
        Zavřít
      </button>
    </div>
  )
}

function TokenBox({ issued, onDone }: { issued: { id: string; token: string; install: string }; onDone: () => void }) {
  return (
    <div className="hub-card p-5 mb-6 space-y-3">
      <div className="font-semibold">
        Token pro <span className="font-mono text-mint">{issued.id}</span>
      </div>
      <p className="text-sm text-muted-foreground">Token se ukáže jen teď. V databázi je jen jeho otisk, znovu ho zobrazit nejde.</p>
      <CopyLine text={issued.token} />
      <div className="hub-label mt-2">Instalace na stroji (zeptá se na token)</div>
      <CopyLine text={issued.install} />
      <button className="hub-btn hub-btn-ghost hub-btn-sm" onClick={onDone}>
        Hotovo
      </button>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Přehled: /private/servery
// ---------------------------------------------------------------------------

export default function ServeryPage() {
  useDocumentTitle('Servery · mmaly.cz')
  const navigate = useNavigate()
  const { data, error, setError, loading, load } = useServery('/private/servery')
  const { mute, unmute, sendTest } = useActions(load, setError)
  const [adding, setAdding] = useState(false)
  const [newHost, setNewHost] = useState({ id: '', label: '' })
  const [issued, setIssued] = useState<{ id: string; token: string; install: string } | null>(null)

  if (!data && !error) return null

  const hosts = data?.hosts ?? []
  const childOf = (p: Host) => hosts.filter((h) => h.parent_id === p.id)
  const isChild = (h: Host) => !!h.parent_id && hosts.some((x) => x.id === h.parent_id)
  const physical = hosts.filter((h) => !isChild(h) && h.report)
  const pending = hosts.filter((h) => !isChild(h) && !h.report)
  const lastReport = hosts.reduce<string | null>((m, h) => (h.last_seen_at && (!m || h.last_seen_at > m) ? h.last_seen_at : m), null)
  const problems = (data?.alerts ?? []).filter((a) => a.severity !== 'info' && !a.muted)
  const infos = (data?.alerts ?? []).filter((a) => a.severity === 'info' && !a.muted)

  const addHost = async () => {
    try {
      const out = await post('/api/servery/hosts', newHost)
      setIssued({ id: out.id!, token: out.token!, install: out.install! })
      setNewHost({ id: '', label: '' })
      await load()
    } catch (e) {
      const code = (e as Error).message
      setError(code === 'exists' ? 'Stroj s tímhle id už existuje.' : code === 'invalid_id' ? 'Id: 2–32 znaků, malá písmena, čísla a pomlčka.' : `Založení selhalo (${code}).`)
    }
  }

  const openAlert = (a: Alert) => {
    if (!a.host) return
    const h = hosts.find((x) => x.id === a.host)
    if (h && isChild(h)) navigate(`/private/servery/${h.id}`)
    else document.getElementById(`host-${a.host}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }

  return (
    <Shell>
      <PageHeader
        back="/private"
        icon={<Server className="w-6 h-6" />}
        iconTone="raspberry"
        eyebrow="Admin · Domácí servery"
        title={
          <>
            Servery<span className="text-raspberry">.</span>
          </>
        }
        aside={
          <>
            <span className="hub-label">report {ago(lastReport)}</span>
            <button className="hub-btn hub-btn-quiet hub-btn-sm" onClick={load} title="Načíst znovu">
              <RefreshCw className={'w-4 h-4 ' + (loading ? 'animate-spin' : '')} />
            </button>
            <a className="hub-btn hub-btn-ghost hub-btn-sm" href="https://dash.mmaly.cz" target="_blank" rel="noopener noreferrer">
              Grafana <ExternalLink className="w-3.5 h-3.5" />
            </a>
            <button className="hub-btn hub-btn-ghost hub-btn-sm" onClick={sendTest} title="Zařadí testovací zprávu, cron ji pošle do 5 minut">
              <Send className="w-3.5 h-3.5" /> Test Telegramu
            </button>
            <button className="hub-btn hub-btn-soft hub-btn-sm" onClick={() => setAdding((v) => !v)}>
              <Plus className="w-4 h-4" /> Přidat stroj
            </button>
          </>
        }
      />
      <ErrorBar error={error} onClose={() => setError('')} />

      {issued ? (
        <TokenBox issued={issued} onDone={() => { setIssued(null); setAdding(false) }} />
      ) : (
        adding && (
          <form
            className="hub-card p-5 mb-6 flex flex-wrap items-end gap-3"
            onSubmit={(e) => {
              e.preventDefault()
              addHost()
            }}
          >
            <label className="flex-1 min-w-40">
              <div className="hub-label mb-1">Id stroje</div>
              <input className="hub-input font-mono" placeholder="např. docker" value={newHost.id} onChange={(e) => setNewHost({ ...newHost, id: e.target.value.toLowerCase() })} />
            </label>
            <label className="flex-[2] min-w-48">
              <div className="hub-label mb-1">Popis (nepovinný)</div>
              <input className="hub-input" placeholder="Docker VM na Dellu" value={newHost.label} onChange={(e) => setNewHost({ ...newHost, label: e.target.value })} />
            </label>
            <button className="hub-btn hub-btn-primary" type="submit" disabled={!newHost.id}>
              Založit a vydat token
            </button>
            <p className="w-full text-xs text-muted-foreground">VM se k hostu přiřadí sama, když se id stroje shoduje se jménem VM v Proxmoxu.</p>
          </form>
        )
      )}

      {data && (
        <>
          {/* Pozor + zvenku nahoře, ať je to první, co je vidět */}
          <div className="grid gap-3 lg:grid-cols-[1fr_auto] items-start mb-8">
            <div className="space-y-2">
              {problems.length === 0 ? (
                <div className="hub-card hub-edge-ok px-4 py-3 text-sm flex items-center gap-2">
                  <Dot tone="ok" /> Všechno v pořádku.
                </div>
              ) : (
                problems.map((a) => <AlertRow key={a.host + a.key} a={a} onClick={() => openAlert(a)} onMute={mute} />)
              )}
              {infos.length > 0 && (
                <details>
                  <summary className="hub-label cursor-pointer select-none">Informace · {infos.length}</summary>
                  <div className="space-y-2 mt-2">
                    {infos.map((a) => (
                      <AlertRow key={a.host + a.key} a={a} onClick={() => openAlert(a)} onMute={mute} />
                    ))}
                  </div>
                </details>
              )}
              <MutedList acks={data.acks ?? []} alerts={data.alerts} onUnmute={unmute} />
            </div>
            <div className="hub-card px-4 py-3 space-y-2 lg:min-w-56">
              <div className="hub-label">Zvenku</div>
              {data.public.map((p) => (
                <a key={p.name} href={p.url} target="_blank" rel="noopener noreferrer" className="flex items-center gap-2 text-sm hover:text-aqua" title={p.ok ? `${p.ms} ms` : p.detail}>
                  <Dot tone={!p.ok ? 'danger' : p.ms > 3000 ? 'warn' : 'ok'} />
                  {p.name}
                  <span className={'ml-auto text-xs ' + (p.ok ? 'text-muted-foreground' : 'text-danger')}>{p.ok ? `${p.ms} ms` : p.detail}</span>
                </a>
              ))}
            </div>
          </div>

          {physical.map((h) => {
            const kids = childOf(h)
            const all = [...h.alerts, ...kids.flatMap((k) => k.alerts)]
            const n = all.filter((a) => a.severity !== 'info' && !a.muted).length
            return (
              <section key={h.id} id={`host-${h.id}`} className="mb-10 scroll-mt-20">
                <div className="flex flex-wrap items-center gap-3 mb-3">
                  <Dot tone={hostTone(h) === 'ok' ? sevTone(worst(all)) : hostTone(h)} />
                  <Link to={`/private/servery/${h.id}`} className="hub-title text-2xl font-mono hover:text-mint">
                    {h.id}
                  </Link>
                  <span className="text-sm text-muted-foreground">{h.label || h.report?.system?.os}</span>
                  <StatusPill h={h} />
                  {n > 0 && <span className={`hub-pill ${worst(all) === 'danger' ? 'hub-pill-danger' : 'hub-pill-warn'}`}>{n} k řešení</span>}
                  <Link to={`/private/servery/${h.id}`} className="ml-auto hub-btn hub-btn-quiet hub-btn-sm">
                    Detail <ArrowRight className="w-3.5 h-3.5" />
                  </Link>
                </div>
                <HostDashboard host={h} hosts={hosts} />
              </section>
            )
          })}

          {/* Přesun z Pi, notifikace a historie všech strojů pod dashboardy */}
          <section className="mb-10 grid gap-3 lg:grid-cols-2 items-start">
            {data.migration && <MigrationPanel m={data.migration} />}
            {data.notify && <NotifyPanel n={data.notify} />}
            <HistoryPanel limit={20} className="lg:col-span-2" />
          </section>

          {pending.length > 0 && (
            <section className="mb-10">
              <div className="hub-label mb-3">Čeká na první report</div>
              <div className="grid gap-3 md:grid-cols-2">
                {pending.map((h) => (
                  <div key={h.id} className="hub-card p-4 space-y-2">
                    <div className="flex items-center gap-2">
                      <Dot tone="neutral" />
                      <Link to={`/private/servery/${h.id}`} className="font-mono font-semibold hover:text-mint">
                        {h.id}
                      </Link>
                      <span className="text-sm text-muted-foreground">{h.label}</span>
                    </div>
                    <CopyLine text={h.install} />
                  </div>
                ))}
              </div>
            </section>
          )}
        </>
      )}
    </Shell>
  )
}

// ---------------------------------------------------------------------------
// Stránka stroje: /private/servery/:id (plnohodnotné VM, detail a správa)
// ---------------------------------------------------------------------------

export function ServeryHostPage() {
  const { id = '' } = useParams()
  useDocumentTitle(`${id} · Servery · mmaly.cz`)
  const navigate = useNavigate()
  const { data, error, setError, loading, load } = useServery(`/private/servery/${id}`)
  const { mute, unmute } = useActions(load, setError)
  const [issued, setIssued] = useState<{ id: string; token: string; install: string } | null>(null)

  if (!data && !error) return null
  const hosts = data?.hosts ?? []
  const host = hosts.find((h) => h.id === id)
  const parent = host?.parent_id ? hosts.find((h) => h.id === host.parent_id) : undefined
  const guest = parent?.report?.guests?.find((g) => g.name === id)
  const alerts: Alert[] = (data?.alerts ?? []).filter((a) => a.host === id)

  const rotate = async () => {
    if (!confirm(`Vygenerovat pro ${id} nový token? Starý přestane platit a agent na stroji bude potřebovat nový v /etc/hub-agent/config.json.`)) return
    try {
      const out = await post(`/api/servery/hosts/${id}/token`)
      setIssued({ id, token: out.token!, install: out.install! })
    } catch (e) {
      setError(`Nový token se nepodařilo vytvořit (${(e as Error).message}).`)
    }
  }
  const retire = async () => {
    if (!confirm(`Vyřadit ${id}? Přestane se hlídat a jeho token přestane platit.`)) return
    try {
      await post(`/api/servery/hosts/${id}/retire`)
      navigate('/private/servery')
    } catch (e) {
      setError(`Vyřazení selhalo (${(e as Error).message}).`)
    }
  }

  return (
    <Shell>
      <PageHeader
        back="/private/servery"
        backLabel="Servery"
        icon={<Server className="w-6 h-6" />}
        iconTone="raspberry"
        eyebrow={guest ? `${guest.type === 'lxc' ? 'CT' : 'VM'} ${guest.vmid} na ${parent!.id}` : 'Admin · Servery'}
        title={
          <span className="font-mono">
            {id}
            <span className="text-raspberry">.</span>
          </span>
        }
        subtitle={host?.label || host?.report?.system?.os}
        aside={
          host && (
            <>
              <StatusPill h={host} />
              <span className="hub-label">report {ago(host.last_seen_at)}</span>
              <button className="hub-btn hub-btn-quiet hub-btn-sm" onClick={load} title="Načíst znovu">
                <RefreshCw className={'w-4 h-4 ' + (loading ? 'animate-spin' : '')} />
              </button>
              <button className="hub-btn hub-btn-quiet hub-btn-sm" onClick={rotate}>
                <KeyRound className="w-4 h-4" /> Nový token
              </button>
              <button className="hub-btn hub-btn-quiet hub-btn-sm" onClick={retire}>
                <Trash2 className="w-4 h-4" /> Vyřadit
              </button>
            </>
          )
        }
      />
      <ErrorBar error={error} onClose={() => setError('')} />
      {issued && <TokenBox issued={issued} onDone={() => setIssued(null)} />}

      {data && !host && <div className="hub-card p-5 text-sm text-muted-foreground">Stroj „{id}“ tu není (neexistuje nebo je vyřazený).</div>}

      {host && (
        <>
          {(alerts.some((a) => a.severity !== 'info' && !a.muted) || alerts.some((a) => a.muted)) && (
            <div className="space-y-2 mb-6">
              {alerts
                .filter((a) => a.severity !== 'info' && !a.muted)
                .map((a) => (
                  <AlertRow key={a.key} a={a} showHost={false} onMute={mute} />
                ))}
              <MutedList acks={(data?.acks ?? []).filter((k) => k.key.startsWith(`${id}:`))} alerts={alerts} onUnmute={unmute} />
            </div>
          )}
          {guest && (
            <div className="hub-card px-4 py-3 mb-4 text-sm flex flex-wrap items-center gap-x-5 gap-y-1">
              <span className="hub-label">Z Proxmoxu</span>
              <span>
                {guest.status === 'running' ? `běží ${dur(guest.uptime_s)}` : guest.status} · {guest.cpus} vCPU · RAM {bytes(guest.maxmem)}
              </span>
              <span className="text-muted-foreground">{guest.onboot ? 'autostart' : 'bez autostartu'}</span>
              <span className="text-muted-foreground">záloha {at(guest.last_backup)}</span>
              <Link to={`/private/servery#host-${parent!.id}`} className="ml-auto text-aqua hover:text-mint">
                {parent!.id} →
              </Link>
            </div>
          )}
          <HostDashboard host={host} hosts={hosts} />
          {alerts.some((a) => a.severity === 'info' && !a.muted) && (
            <details className="mt-6">
              <summary className="hub-label cursor-pointer select-none">Informace</summary>
              <div className="space-y-2 mt-2">
                {alerts
                  .filter((a) => a.severity === 'info' && !a.muted)
                  .map((a) => (
                    <AlertRow key={a.key} a={a} showHost={false} onMute={mute} />
                  ))}
              </div>
            </details>
          )}
          <div className="mt-6">
            <HistoryPanel hostId={host.id} />
          </div>
        </>
      )}
    </Shell>
  )
}
