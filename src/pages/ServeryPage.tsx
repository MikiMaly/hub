import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { useNavigate } from 'react-router'
import { Bell, BellOff, Check, Copy, ExternalLink, KeyRound, LogOut, Plus, RefreshCw, Send, Server, Trash2 } from 'lucide-react'
import { isAdmin, isAuthed, logout } from '../lib/auth'
import { useDocumentTitle } from '../lib/useDocumentTitle'
import { PageHeader, SiteFooter, TopBar } from '../ui/brand'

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
    throttled?: { raw?: string; undervolt_now?: boolean; throttled_now?: boolean; undervolt_boot?: boolean; throttled_boot?: boolean }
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
type Tab = 'sluzby' | 'aktualizace' | 'disky' | 'system' | 'historie'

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
const meterTone = (p: number, warn = 80, danger = 90) => (p >= danger ? 'hub-meter-danger' : p >= warn ? 'hub-meter-warn' : '')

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

function worst(alerts: { severity: string; muted?: Muted }[]): Severity | null {
  let best: Severity | null = null
  for (const a of alerts) {
    if (a.muted || (a.severity !== 'danger' && a.severity !== 'warning')) continue
    if (!best || SEV_RANK[a.severity] < SEV_RANK[best]) best = a.severity as Severity
  }
  return best
}

// Které záložce varování patří (klik v seznamu Pozor).
function tabFor(key: string): Tab {
  if (/^(apt|img|agent:version|nc:updates|sys:reboot|sys:eol)/.test(key)) return 'aktualizace'
  if (/^(fs|fill|inodes|storage|lvm|zfs|smart|nvme|backup|guest:\d+:backup)/.test(key)) return 'disky'
  if (/^(sys|pi|agent)/.test(key)) return 'system'
  return 'sluzby'
}

function svcProblem(s: Svc): Severity | null {
  if (s.type === 'systemd') return s.state === 'active' ? null : s.state === 'not-found' ? 'warning' : s.state === 'activating' ? null : 'danger'
  if (s.type === 'docker') return s.state === 'running' ? (s.health === 'unhealthy' ? 'warning' : null) : s.state === 'restarting' ? 'warning' : 'danger'
  if (s.type === 'mount') return s.state === 'up' ? null : 'warning'
  return s.state === 'down' ? 'danger' : (s.ms ?? 0) > (s.type === 'dns' ? 500 : 3000) ? 'warning' : null
}

// ---------------------------------------------------------------------------
// Drobné komponenty
// ---------------------------------------------------------------------------

function Dot({ tone, title }: { tone: 'ok' | 'warn' | 'danger' | 'info' | 'neutral'; title?: string }) {
  return <span className={`hub-dot hub-dot-${tone}`} title={title} />
}

function Meter({ value, warn, danger }: { value: number; warn?: number; danger?: number }) {
  return (
    <div className={`hub-meter ${meterTone(value, warn, danger)}`}>
      <span style={{ width: `${Math.min(100, Math.max(2, value))}%` }} />
    </div>
  )
}

// Sparklina: čára + jemná plocha pod ní, mezery v datech (null) přeruší čáru.
// minSpan drží měřítko, aby se šum o desetinu procenta netvářil jako skok.
function Sparkline({ values, tone, minSpan = 2, title }: { values: Spark; tone?: 'warn' | 'danger' | 'info'; minSpan?: number; title?: string }) {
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
    <svg className={`hub-spark ${tone ? `hub-spark-${tone}` : ''}`} viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label={title}>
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
      ? `odhad zaplnění po 3 dnech dat (zatím ${t.span_h < 48 ? `${t.span_h} h` : `${Math.round(t.span_h / 24)} dny`})`
      : t.fill_days === null
        ? 'obsazení neroste'
        : `plný ${aboutDays(t.fill_days)} (+${bytes(t.per_day)} za den)`
  return (
    <div className="space-y-1">
      <Sparkline values={t.spark} tone={tone} title="Obsazení za 14 dní" />
      <div className={'text-xs ' + (tone === 'danger' ? 'text-danger' : tone === 'warn' ? 'text-warning' : 'text-muted-foreground')}>
        14 dní · {text}
      </div>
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

function Section({ title, children, aside }: { title: string; children: ReactNode; aside?: ReactNode }) {
  return (
    <div className="mt-6 first:mt-0">
      <div className="flex items-center justify-between gap-3 mb-2">
        <div className="hub-label">{title}</div>
        {aside}
      </div>
      {children}
    </div>
  )
}

function Row({ children, tone }: { children: ReactNode; tone?: Severity | null }) {
  return (
    <div
      className={
        'hub-card px-4 py-2.5 flex items-center gap-3 flex-wrap text-sm ' +
        (tone === 'danger' ? 'hub-edge-danger' : tone === 'warning' ? 'hub-edge-warn' : '')
      }
    >
      {children}
    </div>
  )
}

// ---------------------------------------------------------------------------
// Stránka
// ---------------------------------------------------------------------------

export default function ServeryPage() {
  useDocumentTitle('Servery · mmaly.cz')
  const navigate = useNavigate()
  const [data, setData] = useState<Data | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const [selected, setSelected] = useState<string | null>(null)
  const [tab, setTab] = useState<Tab>('sluzby')
  const [onlyProblems, setOnlyProblems] = useState(false)
  const [adding, setAdding] = useState(false)
  const [newHost, setNewHost] = useState({ id: '', label: '' })
  const [issued, setIssued] = useState<{ id: string; token: string; install: string } | null>(null)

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
      navigate('/login?from=/private/servery', { replace: true })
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
  }, [navigate, load])

  const hosts = data?.hosts ?? []
  const physical = hosts.filter((h) => !h.parent_id || !hosts.some((x) => x.id === h.parent_id))
  const ordered = physical.flatMap((p) => [p, ...hosts.filter((h) => h.parent_id === p.id)])
  const current = hosts.find((h) => h.id === selected) ?? ordered[0] ?? null
  const lastReport = hosts.reduce<string | null>((m, h) => (h.last_seen_at && (!m || h.last_seen_at > m) ? h.last_seen_at : m), null)
  const problems = (data?.alerts ?? []).filter((a) => a.severity !== 'info' && !a.muted)
  const infos = (data?.alerts ?? []).filter((a) => a.severity === 'info' && !a.muted)

  const post = async (url: string, body?: unknown, method = 'POST') => {
    const res = await fetch(url, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    })
    const out = (await res.json().catch(() => ({}))) as { error?: string; id?: string; token?: string; install?: string }
    if (!res.ok) throw new Error(out.error || String(res.status))
    return out
  }

  const mute = async (a: Alert, days: number | null, note: string) => {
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

  const rotate = async (h: Host) => {
    if (!confirm(`Vygenerovat pro ${h.id} nový token? Starý přestane platit a agent na stroji bude potřebovat nový v /etc/hub-agent/config.json.`)) return
    try {
      const out = await post(`/api/servery/hosts/${h.id}/token`)
      setIssued({ id: h.id, token: out.token!, install: out.install! })
      setAdding(true)
    } catch (e) {
      setError(`Nový token se nepodařilo vytvořit (${(e as Error).message}).`)
    }
  }

  const retire = async (h: Host) => {
    if (!confirm(`Vyřadit ${h.id}? Přestane se hlídat a jeho token přestane platit.`)) return
    try {
      await post(`/api/servery/hosts/${h.id}/retire`)
      setSelected(null)
      await load()
    } catch (e) {
      setError(`Vyřazení selhalo (${(e as Error).message}).`)
    }
  }

  const focus = (a: Alert) => {
    if (a.host) {
      setSelected(a.host)
      setTab(tabFor(a.key))
      document.getElementById('detail')?.scrollIntoView({ behavior: 'smooth', block: 'start' })
    }
  }

  if (!data && !error) return null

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

      <main className="hub-container pb-10">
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
              <button className="hub-btn hub-btn-soft hub-btn-sm" onClick={() => setAdding((v) => !v)}>
                <Plus className="w-4 h-4" /> Přidat stroj
              </button>
            </>
          }
        />

        {error && (
          <div className="hub-card hub-edge-danger px-4 py-3 mb-4 text-sm flex items-center justify-between gap-3">
            <span>{error}</span>
            <button className="hub-btn hub-btn-quiet hub-btn-sm" onClick={() => setError('')}>
              Zavřít
            </button>
          </div>
        )}

        {adding && (
          <div className="hub-card p-5 mb-6">
            {issued ? (
              <div className="space-y-3">
                <div className="font-semibold">
                  Token pro <span className="font-mono text-mint">{issued.id}</span>
                </div>
                <p className="text-sm text-muted-foreground">
                  Token se ukáže jen teď. V databázi je jen jeho otisk, znovu ho zobrazit nejde.
                </p>
                <CopyLine text={issued.token} />
                <div className="hub-label mt-2">Instalace na stroji (zeptá se na token)</div>
                <CopyLine text={issued.install} />
                <button className="hub-btn hub-btn-ghost hub-btn-sm" onClick={() => { setIssued(null); setAdding(false) }}>
                  Hotovo
                </button>
              </div>
            ) : (
              <form
                className="flex flex-wrap items-end gap-3"
                onSubmit={(e) => {
                  e.preventDefault()
                  addHost()
                }}
              >
                <label className="flex-1 min-w-40">
                  <div className="hub-label mb-1">Id stroje</div>
                  <input
                    className="hub-input font-mono"
                    placeholder="např. docker"
                    value={newHost.id}
                    onChange={(e) => setNewHost({ ...newHost, id: e.target.value.toLowerCase() })}
                  />
                </label>
                <label className="flex-[2] min-w-48">
                  <div className="hub-label mb-1">Popis (nepovinný)</div>
                  <input className="hub-input" placeholder="Docker VM na Dellu" value={newHost.label} onChange={(e) => setNewHost({ ...newHost, label: e.target.value })} />
                </label>
                <button className="hub-btn hub-btn-primary" type="submit" disabled={!newHost.id}>
                  Založit a vydat token
                </button>
              </form>
            )}
            <p className="text-xs text-muted-foreground mt-3">
              VM se k hostu přiřadí sama, když se id stroje shoduje se jménem VM v Proxmoxu.
            </p>
          </div>
        )}

        {data && (
          <>
            {/* Souhrnné karty fyzických strojů */}
            {physical.length === 0 ? (
              <div className="hub-card p-6 text-sm text-muted-foreground">Zatím žádný stroj. Přidej ho tlačítkem „Přidat stroj“.</div>
            ) : (
              <div className="grid gap-4 lg:grid-cols-2">
                {physical.map((h) => (
                  <HostCard
                    key={h.id}
                    host={h}
                    childHosts={hosts.filter((x) => x.parent_id === h.id)}
                    onSelect={(id) => {
                      setSelected(id)
                      document.getElementById('detail')?.scrollIntoView({ behavior: 'smooth', block: 'start' })
                    }}
                  />
                ))}
              </div>
            )}

            {/* Zvenku */}
            <div className="hub-card px-4 py-3 mt-4 flex items-center gap-x-5 gap-y-2 flex-wrap">
              <span className="hub-label">Zvenku</span>
              {data.public.map((p) => (
                <a key={p.name} href={p.url} target="_blank" rel="noopener noreferrer" className="flex items-center gap-2 text-sm hover:text-aqua" title={p.ok ? `${p.ms} ms` : p.detail}>
                  <Dot tone={!p.ok ? 'danger' : p.ms > 3000 ? 'warn' : 'ok'} />
                  {p.name}
                  {!p.ok && <span className="text-xs text-danger">{p.detail}</span>}
                </a>
              ))}
            </div>

            {/* Pozor */}
            <div className="mt-8">
              <div className={'hub-eyebrow mb-3 ' + (problems.length ? 'hub-eyebrow-raspberry' : '')}>
                {problems.length ? `Pozor · ${problems.length}` : 'Pozor'}
              </div>
              {problems.length === 0 ? (
                <div className="hub-card hub-edge-ok px-4 py-3 text-sm flex items-center gap-2">
                  <Dot tone="ok" /> Všechno v pořádku.
                </div>
              ) : (
                <div className="space-y-2">
                  {problems.map((a) => (
                    <AlertRow key={a.host + a.key} a={a} onClick={() => focus(a)} onMute={mute} />
                  ))}
                </div>
              )}
              {infos.length > 0 && (
                <details className="mt-3">
                  <summary className="hub-label cursor-pointer select-none">Informace · {infos.length}</summary>
                  <div className="space-y-2 mt-2">
                    {infos.map((a) => (
                      <AlertRow key={a.host + a.key} a={a} onClick={() => focus(a)} onMute={mute} />
                    ))}
                  </div>
                </details>
              )}
              <MutedList acks={data.acks} alerts={data.alerts} onUnmute={unmute} />
            </div>

            {/* Přesun z Pi a notifikace */}
            <div className={'grid gap-4 mt-8 ' + (data.migration ? 'lg:grid-cols-2' : '')}>
              {data.migration && <MigrationPanel m={data.migration} />}
              <NotifyPanel n={data.notify} onTest={sendTest} />
            </div>

            {/* Detail stroje */}
            {current && (
              <div id="detail" className="mt-10 scroll-mt-20">
                <div className="flex flex-wrap items-center gap-3 mb-3">
                  <div className="hub-segment flex-wrap">
                    {ordered.map((h) => (
                      <button key={h.id} aria-pressed={h.id === current.id} onClick={() => setSelected(h.id)} className="!flex-none flex items-center gap-2">
                        <Dot tone={!h.online ? (h.last_seen_at ? 'danger' : 'neutral') : worst(h.alerts) === 'danger' ? 'danger' : worst(h.alerts) ? 'warn' : 'ok'} />
                        <span className="font-mono">{h.id}</span>
                      </button>
                    ))}
                  </div>
                </div>
                <div className="flex flex-wrap items-center justify-between gap-3 mb-5">
                  <div className="hub-segment">
                    {(
                      [
                        ['sluzby', 'Služby'],
                        ['aktualizace', 'Aktualizace'],
                        ['disky', 'Disky'],
                        ['system', 'Systém'],
                        ['historie', 'Historie'],
                      ] as [Tab, string][]
                    ).map(([k, label]) => (
                      <button key={k} aria-pressed={tab === k} onClick={() => setTab(k)}>
                        {label}
                      </button>
                    ))}
                  </div>
                  <div className="flex items-center gap-2">
                    <button className="hub-btn hub-btn-quiet hub-btn-sm" onClick={() => rotate(current)} title="Nový token">
                      <KeyRound className="w-4 h-4" /> Nový token
                    </button>
                    <button className="hub-btn hub-btn-quiet hub-btn-sm" onClick={() => retire(current)} title="Vyřadit stroj">
                      <Trash2 className="w-4 h-4" /> Vyřadit
                    </button>
                  </div>
                </div>

                {tab === 'historie' ? (
                  <HistoryTab hostId={current.id} />
                ) : !current.report ? (
                  <div className="hub-card p-5 space-y-3">
                    <p className="text-sm text-muted-foreground">Stroj zatím neposlal žádný report. Instalace agenta:</p>
                    <CopyLine text={current.install} />
                  </div>
                ) : (
                  <>
                    {!current.online && (
                      <div className="hub-card hub-edge-danger px-4 py-3 mb-4 text-sm">
                        Stroj mlčí {current.silent_min} min, data jsou z posledního reportu ({at(current.last_seen_at)}).
                      </div>
                    )}
                    <div className={current.online ? '' : 'opacity-60'}>
                      {tab === 'sluzby' && (
                        <ServicesTab r={current.report} onlyProblems={onlyProblems} setOnlyProblems={setOnlyProblems} hosts={hosts} movedIn={current.moved_in} />
                      )}
                      {tab === 'aktualizace' && <UpdatesTab h={current} agentVersion={data.agent_version} />}
                      {tab === 'disky' && <DisksTab r={current.report} trend={current.trend} />}
                      {tab === 'system' && <SystemTab h={current} />}
                    </div>
                  </>
                )}
              </div>
            )}
          </>
        )}
      </main>
      <SiteFooter note="admin" />
    </div>
  )
}

const MUTE_OPTIONS: [number | null, string][] = [
  [1, 'na den'],
  [7, 'na týden'],
  [30, 'na měsíc'],
  [null, 'natrvalo'],
]

function AlertRow({ a, onClick, onMute }: { a: Alert; onClick: () => void; onMute: (a: Alert, days: number | null, note: string) => void }) {
  const [muting, setMuting] = useState(false)
  const [note, setNote] = useState('')
  const edge = a.severity === 'danger' ? 'hub-edge-danger' : a.severity === 'warning' ? 'hub-edge-warn' : 'hub-edge-info'
  return (
    <div className={`hub-card hub-card-hover ${edge}`}>
      <div className="flex items-start">
        <button onClick={onClick} className="flex-1 min-w-0 text-left pl-4 pr-2 py-2.5 flex items-start gap-3">
          <span className="hub-chip shrink-0 mt-0.5">{a.host || 'zvenku'}</span>
          <div className="min-w-0 flex-1">
            <div className="text-sm font-medium">{a.title}</div>
            {a.detail && <div className="text-xs text-muted-foreground mt-0.5 break-words">{a.detail}</div>}
            {a.hint && <div className="text-xs text-mint/80 mt-1 break-words">{a.hint}</div>}
          </div>
          <span className="hub-label shrink-0 hidden sm:block">{ago(a.since)}</span>
        </button>
        <button
          className="hub-btn hub-btn-quiet hub-btn-sm shrink-0 my-1.5 mr-1.5"
          onClick={() => setMuting((v) => !v)}
          aria-expanded={muting}
          title="Ztlumit: vím o tom, nehlásit"
        >
          <BellOff className="w-3.5 h-3.5" />
        </button>
      </div>
      {muting && (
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

// Ztlumená varování: na stránce šedě, nepočítají se do Pozor a cron je neposílá.
function MutedList({ acks, alerts, onUnmute }: { acks: Ack[]; alerts: Alert[]; onUnmute: (key: string) => void }) {
  if (!acks.length) return null
  const byKey = new Map(alerts.map((a) => [`${a.host}:${a.key}`, a]))
  return (
    <details className="mt-3">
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

const MIGRATION_STATE: Record<Migration['items'][number]['state'], { tone: 'ok' | 'warn' | 'danger' | 'info' | 'neutral'; text: (w: string[], from: string) => string }> = {
  done: { tone: 'ok', text: (w) => `teď ${w.join(', ')}` },
  both: { tone: 'info', text: (w, from) => `běží na obou: ${from} + ${w.join(', ')}` },
  pi: { tone: 'neutral', text: (_w, from) => `zatím jen ${from}` },
  missing: { tone: 'danger', text: () => 'neběží nikde' },
}

function MigrationPanel({ m }: { m: Migration }) {
  const all = m.items.length
  return (
    <div className="hub-card p-5">
      <div className="flex items-center justify-between gap-3 mb-3">
        <div className="hub-label">Přesun z Pi</div>
        <span className={`hub-pill ${m.done === all ? 'hub-pill-ok' : 'hub-pill-neutral'}`}>
          {m.done}/{all} hotovo
        </span>
      </div>
      <div className="hub-meter mb-4">
        <span style={{ width: `${Math.max(2, (m.done / all) * 100)}%` }} />
      </div>
      <div className="space-y-2 text-sm">
        {m.items.map((it) => {
          const st = MIGRATION_STATE[it.state]
          return (
            <div key={it.key} className="flex items-center gap-x-3 gap-y-0.5 flex-wrap">
              {it.state === 'done' ? <Check className="w-4 h-4 text-success shrink-0" /> : <Dot tone={st.tone} />}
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
      <p className="text-xs text-muted-foreground mt-3">Odškrtává se samo: služba naběhne na novém stroji a z Pi zmizí. Pi-hole na Pi zůstane jako záložní DNS.</p>
    </div>
  )
}

function NotifyPanel({ n, onTest }: { n: Notify; onTest: () => void }) {
  const cron = n.cron
  const age = cron ? (Date.now() - Date.parse(cron.last_run)) / 60000 : null
  const state: { tone: 'ok' | 'warn' | 'danger' | 'neutral'; text: string } = !cron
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
    ? ''
    : t.notified === 1
      ? `Testovací zpráva odešla (${at(t.ts)}).`
      : t.notified === 3
        ? 'Testovací zpráva neodešla do hodiny a propadla.'
        : `Testovací zpráva čeká na cron, odejde do 5 minut (zařazena ${at(t.ts)}).`
  return (
    <div className="hub-card p-5">
      <div className="flex items-center justify-between gap-3 mb-3">
        <div className="hub-label">Notifikace · Telegram</div>
        <button className="hub-btn hub-btn-soft hub-btn-sm" onClick={onTest}>
          <Send className="w-3.5 h-3.5" /> Poslat testovací zprávu
        </button>
      </div>
      <div className="flex items-start gap-2 text-sm">
        <span className="mt-1.5">
          <Dot tone={state.tone} />
        </span>
        <span className={state.tone === 'danger' ? 'text-danger' : state.tone === 'warn' ? 'text-warning' : ''}>{state.text}</span>
      </div>
      {testText && <div className="text-sm text-muted-foreground mt-2">{testText}</div>}
      <p className="text-xs text-muted-foreground mt-3">
        Urgentní hned, i když se vyřeší. Varování jen při vzniku a souhrnně za běh cronu. Informace a ztlumená varování se neposílají.
      </p>
    </div>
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

function HistoryTab({ hostId }: { hostId: string }) {
  const [all, setAll] = useState(false)
  const [events, setEvents] = useState<HsEvent[]>([])
  const [next, setNext] = useState<number | null>(null)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')

  const fetchPage = useCallback(
    async (before: number | null) => {
      setBusy(true)
      try {
        const qs = new URLSearchParams({ limit: '50' })
        if (!all) qs.set('host', hostId)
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
    [all, hostId],
  )

  useEffect(() => {
    fetchPage(null)
  }, [fetchPage])

  let lastDay = ''
  return (
    <div>
      <div className="flex items-center justify-between gap-3 mb-3">
        <div className="hub-segment">
          <button aria-pressed={!all} onClick={() => setAll(false)} className="!flex-none whitespace-nowrap">
            <span className="font-mono">{hostId}</span>
          </button>
          <button aria-pressed={all} onClick={() => setAll(true)} className="!flex-none whitespace-nowrap">
            všechny stroje
          </button>
        </div>
        <button className="hub-btn hub-btn-quiet hub-btn-sm" onClick={() => fetchPage(null)} title="Načíst znovu">
          <RefreshCw className={'w-4 h-4 ' + (busy ? 'animate-spin' : '')} />
        </button>
      </div>
      {err && <div className="text-sm text-danger mb-3">{err}</div>}
      {!busy && !events.length && !err && (
        <div className="hub-card p-5 text-sm text-muted-foreground">
          Zatím žádné události. Zapisují se změny stavu: vznik a vyřešení varování (až když trvá 2 reporty po sobě), výpadky, restarty a přesuny služeb.
        </div>
      )}
      <div className="space-y-1.5">
        {events.map((e, i) => {
          const day = dayFmt.format(new Date(e.ts))
          const head = day !== lastDay ? day : ''
          lastDay = day
          const k = KIND[e.kind] ?? { label: e.kind, pill: 'hub-pill-neutral' }
          const pill = e.kind === 'raised' && e.severity === 'danger' ? 'hub-pill-danger' : e.kind === 'raised' && e.severity === 'info' ? 'hub-pill-info' : k.pill
          return (
            <div key={e.id}>
              {head && <div className={`hub-label mb-1.5 ${i ? "mt-4" : ""}`}>{head}</div>}
              <div className="hub-card px-4 py-2 flex items-center gap-3 text-sm flex-wrap">
                <span className="hub-label w-11 shrink-0">{timeFmt.format(new Date(e.ts))}</span>
                <span className={`hub-pill ${pill} shrink-0`}>{k.label}</span>
                {all && <span className="hub-chip shrink-0">{e.host_id || 'zvenku'}</span>}
                <span className="min-w-0 flex-1 break-words">{e.message}</span>
                {e.notified === 1 && <Send className="w-3.5 h-3.5 text-info shrink-0" aria-label="odesláno na Telegram" />}
              </div>
            </div>
          )
        })}
      </div>
      {next && (
        <button className="hub-btn hub-btn-ghost hub-btn-sm mt-3" disabled={busy} onClick={() => fetchPage(next)}>
          Načíst starší
        </button>
      )}
    </div>
  )
}

function HostCard({ host, childHosts, onSelect }: { host: Host; childHosts: Host[]; onSelect: (id: string) => void }) {
  const r = host.report
  const sys = r?.system
  const all = [...host.alerts, ...childHosts.flatMap((c) => c.alerts)]
  const w = !host.online && host.last_seen_at ? 'danger' : worst(all)
  const edge = w === 'danger' ? 'hub-edge-danger' : w === 'warning' ? 'hub-edge-warn' : host.online ? 'hub-edge-ok' : ''
  const docker = (r?.services ?? []).filter((s) => s.type === 'docker')
  const dns = (r?.services ?? []).filter((s) => s.type === 'dns')
  const memPct = sys?.mem?.total ? 100 - pct(sys.mem.available, sys.mem.total) : null
  const stores = (r?.storage ?? []).filter((s) => s.active && s.total)
  const fsRoot = (r?.filesystems ?? []).find((f) => f.mount === '/')
  const apt = r?.updates?.apt

  return (
    <div className={`hub-card ${edge} p-5`}>
      <button className="w-full text-left" onClick={() => onSelect(host.id)}>
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="font-mono font-semibold text-lg truncate">{host.id}</div>
            <div className="text-xs text-muted-foreground truncate">{host.label || sys?.os || '—'}</div>
          </div>
          {host.online ? (
            <span className="hub-pill hub-pill-ok">
              <Dot tone="ok" /> online
            </span>
          ) : host.last_seen_at ? (
            <span className="hub-pill hub-pill-danger">mlčí {host.silent_min} min</span>
          ) : (
            <span className="hub-pill hub-pill-neutral">čeká na report</span>
          )}
        </div>
      </button>
      {r && (
        <div className={'mt-4 space-y-2.5 text-sm ' + (host.online ? '' : 'opacity-60')}>
          <div className="text-muted-foreground">
            {sys?.os} · up {dur(sys?.uptime_s)}
            {sys?.load && sys.cpus ? ` · load ${sys.load[2]?.toFixed(1)}/${sys.cpus}` : ''}
            {memPct !== null ? ` · RAM ${memPct} %` : ''}
            {sys?.temp_c ? ` · ${Math.round(sys.temp_c)} °C` : ''}
          </div>
          {(r.guests?.length ?? 0) > 0 && (
            <div className="flex items-center gap-x-4 gap-y-1 flex-wrap">
              <span className="hub-label w-12">VM</span>
              {r.guests!.map((g) => {
                const agent = childHosts.find((c) => c.id === g.name)
                const tone = g.status !== 'running' ? (g.onboot ? 'danger' : 'neutral') : agent && !agent.online ? 'warn' : agent ? (worst(agent.alerts) === 'danger' ? 'danger' : worst(agent.alerts) ? 'warn' : 'ok') : 'ok'
                return (
                  <span key={g.vmid} className="flex items-center gap-1.5 cursor-pointer hover:text-mint" onClick={() => agent && onSelect(agent.id)}>
                    <Dot tone={tone} title={g.status} /> {g.name}
                  </span>
                )
              })}
            </div>
          )}
          {docker.length > 0 && (
            <div className="flex items-center gap-x-4 gap-y-1 flex-wrap">
              <span className="hub-label w-12">Docker</span>
              <span>
                {docker.filter((s) => s.state === 'running').length}/{docker.length} běží
              </span>
              {dns.map((s) => (
                <span key={s.name} className="flex items-center gap-1.5">
                  <Dot tone={s.state === 'up' ? 'ok' : 'danger'} /> DNS
                </span>
              ))}
            </div>
          )}
          <div className="flex items-center gap-x-4 gap-y-1 flex-wrap">
            <span className="hub-label w-12">Disky</span>
            {stores.length > 0
              ? stores.map((s) => (
                  <span key={s.id} className={pct(s.used, s.total) >= 80 ? 'text-warning' : ''}>
                    {s.id} {pct(s.used, s.total)} %
                  </span>
                ))
              : fsRoot && <span>/ {pct(fsRoot.used, fsRoot.size)} %</span>}
          </div>
          {((r.disks?.length ?? 0) > 0 || (r.nvme?.length ?? 0) > 0 || r.backup_job) && (
            <div className="flex items-center gap-x-4 gap-y-1 flex-wrap">
              <span className="hub-label w-12">Stav</span>
              {(r.disks?.length ?? 0) > 0 && (
                <span className="flex items-center gap-1.5">
                  SMART
                  {r.disks!.map((d) => (
                    <Dot key={d.dev} tone={d.smart?.passed === false ? 'danger' : d.smart ? 'ok' : 'neutral'} title={`${d.dev} ${d.model ?? ''}`} />
                  ))}
                </span>
              )}
              {r.nvme?.map((n) => (
                <span key={n.dev} className="flex items-center gap-1.5">
                  <Dot tone={n.state === 'live' ? 'ok' : 'danger'} /> NVMe
                </span>
              ))}
              {r.backup_job && (
                <span className="flex items-center gap-1.5">
                  <Dot tone={r.backup_job.status === 'OK' ? 'ok' : 'danger'} /> záloha {at(r.backup_job.end)}
                </span>
              )}
            </div>
          )}
          {apt && (
            <div className="flex items-center gap-x-4 gap-y-1 flex-wrap">
              <span className="hub-label w-12">Update</span>
              <span>
                {apt.total ? `${apt.total} balíčků` : 'aktuální'}
                {apt.security ? <span className="text-warning"> · {apt.security} bezpečnostních</span> : null}
                {sys?.reboot_required ? ' · nové jádro čeká na restart' : ''}
              </span>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

function ServicesTab({ r, onlyProblems, setOnlyProblems, hosts, movedIn }: { r: Report; onlyProblems: boolean; setOnlyProblems: (v: boolean) => void; hosts: Host[]; movedIn: Record<string, string> }) {
  const services = useMemo(() => {
    const list = (r.services ?? []).map((s) => ({ s, p: svcProblem(s) }))
    list.sort((a, b) => (SEV_RANK[a.p ?? 'x'] ?? 9) - (SEV_RANK[b.p ?? 'x'] ?? 9) || a.s.type.localeCompare(b.s.type) || a.s.name.localeCompare(b.s.name))
    return onlyProblems ? list.filter((x) => x.p) : list
  }, [r, onlyProblems])

  return (
    <div>
      {(r.guests?.length ?? 0) > 0 && (
        <Section title="VM a kontejnery Proxmoxu">
          <div className="space-y-2">
            {r.guests!.map((g) => {
              const agent = hosts.find((h) => h.id === g.name)
              const bad = g.status !== 'running' && g.onboot
              return (
                <Row key={g.vmid} tone={bad ? 'danger' : null}>
                  <Dot tone={g.status === 'running' ? 'ok' : bad ? 'danger' : 'neutral'} />
                  <span className="font-mono font-medium">{g.name}</span>
                  <span className="hub-chip">{g.type === 'lxc' ? 'CT' : 'VM'} {g.vmid}</span>
                  <span className="text-muted-foreground">
                    {g.status === 'running' ? `běží ${dur(g.uptime_s)}` : g.status}
                    {g.status === 'running' && g.maxmem ? ` · CPU ${g.cpu ?? 0} % · RAM ${pct(g.mem, g.maxmem)} % z ${bytes(g.maxmem)}` : ''}
                  </span>
                  <span className="ml-auto flex items-center gap-3 text-xs text-muted-foreground">
                    {g.onboot ? 'autostart' : 'bez autostartu'}
                    <span>záloha {at(g.last_backup)}</span>
                    {agent ? <span className="text-mint">agent ✓</span> : <span>bez agenta</span>}
                  </span>
                </Row>
              )
            })}
          </div>
        </Section>
      )}
      <Section
        title="Služby"
        aside={
          <label className="flex items-center gap-2 text-xs text-muted-foreground cursor-pointer">
            <input type="checkbox" checked={onlyProblems} onChange={(e) => setOnlyProblems(e.target.checked)} /> jen problémy
          </label>
        }
      >
        <div className="space-y-2">
          {services.length === 0 && <div className="text-sm text-muted-foreground">Žádné služby k zobrazení.</div>}
          {services.map(({ s, p }) => (
            <Row key={s.type + s.name} tone={p}>
              <Dot tone={p === 'danger' ? 'danger' : p === 'warning' ? 'warn' : 'ok'} />
              <span className="font-medium">{s.name}</span>
              <span className="hub-chip">{s.type}</span>
              {movedIn[`${s.type}:${s.name}`] && <span className="hub-pill hub-pill-info" title="Služba se sem přesunula">dřív: {movedIn[`${s.type}:${s.name}`]}</span>}
              <span className="text-muted-foreground">
                {s.type === 'systemd' && `${s.state}${s.sub && s.sub !== 'running' ? ` (${s.sub})` : ''}${s.since ? ` · ${ago(s.since).replace('před ', 'od ')}` : ''}`}
                {s.type === 'docker' &&
                  (s.state === 'running'
                    ? `běží ${ago(s.since).replace('před ', '')}${s.health ? ` · ${s.health}` : ''}`
                    : `${s.state}${s.exit_code ? ` (${s.exit_code})` : ''}`)}
                {(s.type === 'http' || s.type === 'dns') && (s.state === 'up' ? `${s.code ? `HTTP ${s.code} · ` : ''}${s.ms} ms` : s.error || `HTTP ${s.code}`)}
                {s.type === 'mount' && (s.state === 'up' ? 'připojeno' : 'nepřipojeno')}
                {s.restarts ? ` · restartů ${s.restarts}` : ''}
              </span>
              <span className="ml-auto flex items-center gap-3 text-xs text-muted-foreground min-w-0">
                {s.image && <span className="truncate max-w-72 font-mono">{s.image}</span>}
                {s.image_update && <span className="hub-pill hub-pill-info">nová verze</span>}
                {s.link && (
                  <a href={s.link} target="_blank" rel="noopener noreferrer" className="hover:text-aqua">
                    <ExternalLink className="w-3.5 h-3.5" />
                  </a>
                )}
              </span>
            </Row>
          ))}
        </div>
      </Section>
      {(r.freshness?.length ?? 0) > 0 && (
        <Section title="Pravidelné úlohy">
          <div className="space-y-2">
            {r.freshness!.map((f) => {
              const tone: Severity | null = f.missing || (f.age_h ?? 0) > 2 * (f.max_h ?? 0) ? 'danger' : (f.age_h ?? 0) > (f.max_h ?? 0) ? 'warning' : null
              return (
                <Row key={f.name} tone={tone}>
                  <Dot tone={tone === 'danger' ? 'danger' : tone ? 'warn' : 'ok'} />
                  <span className="font-medium">{f.name}</span>
                  <span className="text-muted-foreground">{f.missing ? 'soubor chybí' : `naposledy před ${f.age_h} h (limit ${f.max_h} h)`}</span>
                </Row>
              )
            })}
          </div>
        </Section>
      )}
      {r.nextcloud && (
        <Section title="Nextcloud">
          <div className="hub-card p-4 text-sm space-y-1.5">
            <div>
              Verze {r.nextcloud.status?.versionstring ?? '—'}
              {r.nextcloud.status?.maintenance ? ' · údržbový režim' : ''}
              {r.nextcloud.cron_age_min !== undefined ? ` · cron před ${Math.round(r.nextcloud.cron_age_min)} min` : ''}
              {r.nextcloud.fpm_max_children_hits ? ` · PHP-FPM narazil na limit ${r.nextcloud.fpm_max_children_hits}×` : ''}
            </div>
            <div className="text-muted-foreground">
              Přehled kontrol ({at(r.nextcloud.setupchecks_at)}):{' '}
              {r.nextcloud.setupchecks?.length ? r.nextcloud.setupchecks.map((c) => c.title).join(' · ') : 'bez varování'}
            </div>
          </div>
        </Section>
      )}
    </div>
  )
}

function UpdatesTab({ h, agentVersion }: { h: Host; agentVersion: string }) {
  const r = h.report!
  const apt = r.updates?.apt
  const sys = r.system
  const images = (r.services ?? []).filter((s) => s.image_update)
  const isPi = (r.services ?? []).some((s) => s.type === 'docker')
  return (
    <div>
      <Section title="Balíčky (apt)">
        {!apt ? (
          <div className="text-sm text-muted-foreground">Bez apt.</div>
        ) : (
          <div className="hub-card p-4 space-y-3 text-sm">
            <div className="flex flex-wrap gap-x-6 gap-y-1">
              <span>{apt.total ? `${apt.total} aktualizací` : 'Všechno aktuální'}</span>
              {apt.security ? <span className="text-warning">{apt.security} bezpečnostních</span> : null}
              <span className={(apt.lists_age_h ?? 0) > 72 ? 'text-warning' : 'text-muted-foreground'}>
                seznam balíčků starý {apt.lists_age_h !== undefined ? `${Math.round(apt.lists_age_h)} h` : '—'}
              </span>
            </div>
            {(apt.packages?.length ?? 0) > 0 && (
              <details>
                <summary className="hub-label cursor-pointer select-none">Seznam</summary>
                <div className="mt-2 grid gap-1 font-mono text-xs">
                  {apt.packages!.map((p) => (
                    <div key={p.name} className={p.security ? 'text-warning' : ''}>
                      {p.name} <span className="text-muted-foreground">{p.from} → {p.to}</span>
                    </div>
                  ))}
                </div>
              </details>
            )}
            {apt.total ? <CopyLine text="sudo apt update && sudo apt full-upgrade" /> : null}
            {isPi && apt.packages?.some((p) => p.name === 'docker-ce') && (
              <p className="text-xs text-warning">
                docker-ce: Docker tady nemá live-restore, upgrade restartuje všechny kontejnery včetně Pi-hole a síť bude chvíli bez DNS.
              </p>
            )}
          </div>
        )}
      </Section>
      <Section title="Jádro">
        <Row tone={sys?.reboot_required ? 'warning' : null}>
          <Dot tone={sys?.reboot_required ? 'warn' : 'ok'} />
          <span className="font-mono">{sys?.kernel}</span>
          <span className="text-muted-foreground">
            {sys?.reboot_required ? `nové ${sys.kernel_latest} čeká na restart` : 'běží nejnovější nainstalované'}
          </span>
        </Row>
      </Section>
      {images.length > 0 && (
        <Section title="Docker images s novou verzí">
          <div className="space-y-2">
            {images.map((s) => (
              <Row key={s.name}>
                <Dot tone="info" />
                <span className="font-medium">{s.name}</span>
                <span className="font-mono text-xs text-muted-foreground">{s.image}</span>
              </Row>
            ))}
            <CopyLine text="docker compose pull && docker compose up -d" />
          </div>
        </Section>
      )}
      {r.nextcloud && (
        <Section title="Nextcloud a aplikace">
          <div className="hub-card p-4 text-sm space-y-2">
            {r.nextcloud.updates?.length ? r.nextcloud.updates.map((u) => <div key={u}>{u}</div>) : <div className="text-muted-foreground">Všechno aktuální.</div>}
            {r.nextcloud.updates?.length ? <CopyLine text="sudo -u www-data php /var/www/nextcloud/occ app:update --all" /> : null}
          </div>
        </Section>
      )}
      <Section title="Agent">
        <Row tone={h.agent_version && h.agent_version !== agentVersion ? 'warning' : null}>
          <Dot tone={h.agent_version === agentVersion ? 'ok' : 'warn'} />
          <span>verze {h.agent_version ?? '—'}</span>
          <span className="text-muted-foreground">aktuální {agentVersion}</span>
        </Row>
      </Section>
    </div>
  )
}

function DisksTab({ r, trend }: { r: Report; trend: Trend | null }) {
  const td = (metric: string) => trend?.disks[metric]
  const stores = (r.storage ?? []).filter((s) => s.total)
  return (
    <div>
      {stores.length > 0 && (
        <Section title="Úložiště Proxmoxu">
          <div className="grid gap-2 sm:grid-cols-2">
            {stores.map((s) => (
              <div key={s.id} className="hub-card p-4 space-y-2">
                <div className="flex justify-between text-sm">
                  <span className="font-mono font-medium">{s.id}</span>
                  <span className="text-muted-foreground">
                    {bytes(s.used)} / {bytes(s.total)} · {pct(s.used, s.total)} %
                  </span>
                </div>
                <Meter value={pct(s.used, s.total)} />
                <DiskTrendRow t={td(`storage:${s.id}:used`)} />
                <div className="hub-label">{s.type}</div>
              </div>
            ))}
          </div>
        </Section>
      )}
      {(r.filesystems?.length ?? 0) > 0 && (
        <Section title="Filesystémy">
          <div className="grid gap-2 sm:grid-cols-2">
            {r.filesystems!.map((f) => (
              <div key={f.mount} className="hub-card p-4 space-y-2">
                <div className="flex justify-between text-sm gap-3">
                  <span className="font-mono font-medium truncate">{f.mount}</span>
                  <span className="text-muted-foreground shrink-0">
                    {bytes(f.used)} / {bytes(f.size)} · {pct(f.used, f.size)} %
                  </span>
                </div>
                <Meter value={pct(f.used, f.size)} />
                <DiskTrendRow t={td(`fs:${f.mount}:used`)} />
                <div className="hub-label">
                  {f.fs}
                  {f.inodes_pct !== undefined ? ` · inody ${f.inodes_pct} %` : ''}
                </div>
              </div>
            ))}
          </div>
        </Section>
      )}
      {(r.lvm?.length ?? 0) > 0 && (
        <Section title="LVM-thin">
          <div className="grid gap-2 sm:grid-cols-2">
            {r.lvm!.map((l) => (
              <div key={l.lv} className="hub-card p-4 space-y-2 text-sm">
                <div className="font-mono font-medium">
                  {l.vg}/{l.lv}
                </div>
                <div className="flex items-center gap-3">
                  <span className="hub-label w-20">data {Math.round(l.data_pct ?? 0)} %</span>
                  <div className="flex-1">
                    <Meter value={l.data_pct ?? 0} />
                  </div>
                </div>
                <div className="flex items-center gap-3">
                  <span className="hub-label w-20">meta {Math.round(l.meta_pct ?? 0)} %</span>
                  <div className="flex-1">
                    <Meter value={l.meta_pct ?? 0} warn={70} danger={85} />
                  </div>
                </div>
              </div>
            ))}
          </div>
        </Section>
      )}
      {(r.zfs?.length ?? 0) > 0 && (
        <Section title="ZFS pooly">
          <div className="grid gap-2 sm:grid-cols-2">
            {r.zfs!.map((z) => {
              const errs = (z.errors?.read ?? 0) + (z.errors?.write ?? 0) + (z.errors?.cksum ?? 0)
              const bad = z.health !== 'ONLINE' || errs > 0
              return (
                <div key={z.pool} className={`hub-card p-4 space-y-2 text-sm ${bad ? 'hub-edge-danger' : ''}`}>
                  <div className="flex justify-between gap-3">
                    <span className="flex items-center gap-2 font-mono font-medium">
                      <Dot tone={bad ? 'danger' : 'ok'} /> {z.pool}
                    </span>
                    <span className="text-muted-foreground">
                      {bytes(z.alloc)} / {bytes(z.size)} · {z.cap_pct} %
                    </span>
                  </div>
                  <Meter value={z.cap_pct ?? 0} />
                  <DiskTrendRow t={td(`zfs:${z.pool}:alloc`)} />
                  <div className="hub-label">
                    {z.health} · chyby {errs} · fragmentace {z.frag_pct ?? '—'} % · scrub{' '}
                    {z.scrub_state === 'running' ? 'běží' : z.scrub_end ? at(z.scrub_end) : 'zatím žádný'}
                  </div>
                </div>
              )
            })}
          </div>
        </Section>
      )}
      {((r.disks?.length ?? 0) > 0 || (r.nvme?.length ?? 0) > 0) && (
        <Section title="Fyzické disky">
          <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
            {(r.disks ?? []).map((d) => {
              const s = d.smart
              const bad = s?.passed === false || (s?.pending ?? 0) > 0 || (s?.offline_unc ?? 0) > 0 || (s?.media_errors ?? 0) > 0 || !!s?.critical_warning
              const nv = d.kind === 'nvme' ? r.nvme?.find((n) => d.dev.endsWith(n.dev)) : undefined
              return (
                <div key={d.dev} className={`hub-card p-4 space-y-1.5 text-sm ${bad ? 'hub-edge-danger' : ''}`}>
                  <div className="flex items-center gap-2">
                    <Dot tone={bad ? 'danger' : s ? 'ok' : 'neutral'} />
                    <span className="font-medium truncate">{d.model || d.dev}</span>
                  </div>
                  <div className="hub-label">
                    {d.dev} · {d.kind}
                    {d.size ? ` · ${bytes(d.size)}` : ''}
                    {d.standby ? ' · spí (data z cache)' : ''}
                  </div>
                  {s ? (
                    <div className="text-muted-foreground">
                      SMART {s.passed === false ? 'FAILED' : 'OK'}
                      {s.temp_c !== undefined ? ` · ${s.temp_c} °C` : ''}
                      {s.power_on_h !== undefined ? ` · ${s.power_on_h.toLocaleString('cs-CZ')} h` : ''}
                      {s.wear_pct !== undefined ? ` · opotřebení ${s.wear_pct} %` : ''}
                      {s.realloc ? ` · přemapováno ${s.realloc}` : ''}
                      {s.pending ? ` · pending ${s.pending}` : ''}
                      {s.media_errors ? ` · chyby média ${s.media_errors}` : ''}
                    </div>
                  ) : (
                    <div className="text-muted-foreground">{d.error || 'bez SMART dat'}</div>
                  )}
                  {nv && (
                    <div className="text-muted-foreground">
                      řadič {nv.state} · PCIe chyby {(nv.aer_correctable ?? 0) + (nv.port_aer_correctable ?? 0)} opravitelných, {(nv.aer_nonfatal ?? 0) + (nv.aer_fatal ?? 0)} vážných
                      {r.cmdline_nvme_fix === false ? ' · oprava z 28. 11. chybí v cmdline' : ''}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        </Section>
      )}
      {(r.guests?.length ?? 0) > 0 && (
        <Section title="Zálohy VM">
          <div className="space-y-2">
            {r.backup_job && (
              <Row tone={r.backup_job.status !== 'OK' ? 'danger' : null}>
                <Dot tone={r.backup_job.status === 'OK' ? 'ok' : 'danger'} />
                <span>Poslední úloha {at(r.backup_job.end)}</span>
                <span className="text-muted-foreground">{r.backup_job.status}</span>
              </Row>
            )}
            {r.guests!.map((g) => {
              const age = g.last_backup ? (Date.now() - Date.parse(g.last_backup)) / 36e5 : Infinity
              const tone: Severity | null = !g.last_backup ? 'danger' : age > 26 ? 'warning' : null
              return (
                <Row key={g.vmid} tone={tone}>
                  <Dot tone={tone === 'danger' ? 'danger' : tone ? 'warn' : 'ok'} />
                  <span className="font-mono">{g.name}</span>
                  <span className="text-muted-foreground">{g.last_backup ? `záloha ${at(g.last_backup)}` : 'bez zálohy'}</span>
                </Row>
              )
            })}
          </div>
        </Section>
      )}
      {(r.notes?.length ?? 0) > 0 && (
        <Section title="Poznámky">
          <div className="space-y-2">
            {r.notes!.map((n) => (
              <div key={n} className="hub-card hub-edge-info px-4 py-2.5 text-sm">
                {n}
              </div>
            ))}
          </div>
        </Section>
      )}
    </div>
  )
}

function SystemTab({ h }: { h: Host }) {
  const r = h.report!
  const s = r.system ?? {}
  const memPct = s.mem?.total ? 100 - pct(s.mem.available, s.mem.total) : 0
  const swapPct = s.swap?.total ? 100 - pct(s.swap.free, s.swap.total) : 0
  const loadPct = s.load && s.cpus ? Math.round((s.load[2] / s.cpus) * 100) : 0
  const temps = (h.trend?.temp ?? []).filter((v): v is number => v !== null)
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      {s.temp_c !== undefined && s.temp_c !== null && (
        <div className="hub-card p-4 space-y-2 text-sm sm:col-span-2">
          <div className="flex items-center justify-between gap-3">
            <span className="hub-label">Teplota CPU · 24 h</span>
            <span className={s.temp_c > 90 ? 'text-danger' : s.temp_c > 80 ? 'text-warning' : 'text-muted-foreground'}>
              teď {Math.round(s.temp_c)} °C
              {temps.length > 1 ? ` · min ${Math.round(Math.min(...temps))} / max ${Math.round(Math.max(...temps))} °C` : ''}
            </span>
          </div>
          {temps.length > 1 ? (
            <Sparkline values={h.trend!.temp!} minSpan={10} tone={Math.max(...temps) > 90 ? 'danger' : Math.max(...temps) > 80 ? 'warn' : 'info'} title="Teplota CPU za 24 h" />
          ) : (
            <div className="text-xs text-muted-foreground">Sparklina se ukáže, až budou aspoň 2 hodinové vzorky.</div>
          )}
        </div>
      )}
      <div className="hub-card p-4 space-y-3 text-sm">
        <div className="hub-label">Zátěž a paměť</div>
        <div>
          <div className="flex justify-between mb-1">
            <span>Load (1 / 5 / 15 min)</span>
            <span className="text-muted-foreground">
              {s.load?.map((x) => x.toFixed(2)).join(' / ')} na {s.cpus} jader
            </span>
          </div>
          <Meter value={loadPct} warn={100} danger={150} />
        </div>
        <div>
          <div className="flex justify-between mb-1">
            <span>RAM</span>
            <span className="text-muted-foreground">
              {bytes((s.mem?.total ?? 0) - (s.mem?.available ?? 0))} / {bytes(s.mem?.total)} · {memPct} %
            </span>
          </div>
          <Meter value={memPct} warn={90} danger={95} />
        </div>
        {s.swap?.total ? (
          <div>
            <div className="flex justify-between mb-1">
              <span>Swap</span>
              <span className="text-muted-foreground">
                {bytes((s.swap.total ?? 0) - (s.swap.free ?? 0))} / {bytes(s.swap.total)} · {swapPct} %
              </span>
            </div>
            <Meter value={swapPct} warn={50} danger={80} />
          </div>
        ) : null}
      </div>
      <div className="hub-card p-4 space-y-1.5 text-sm">
        <div className="hub-label mb-1">Systém</div>
        <div>{s.os}</div>
        <div className="text-muted-foreground">
          jádro <span className="font-mono">{s.kernel}</span>
        </div>
        <div className="text-muted-foreground">běží {dur(s.uptime_s)}</div>
        {s.root_ro && <div className="text-danger">kořenový filesystém je jen pro čtení</div>}
        {s.throttled && (
          <div className={s.throttled.undervolt_now ? 'text-danger' : s.throttled.undervolt_boot || s.throttled.throttled_boot ? 'text-warning' : 'text-muted-foreground'}>
            Pi napájení: {s.throttled.undervolt_now ? 'podpětí teď' : s.throttled.undervolt_boot ? 'podpětí od startu' : 'v pořádku'}
            {s.throttled.throttled_boot ? ' · škrcení od startu' : ''} ({s.throttled.raw})
          </div>
        )}
        <div className="text-muted-foreground">
          report {at(r.collected_at)} · agent {h.agent_version}
        </div>
      </div>
      {(r.errors?.length ?? 0) > 0 && (
        <div className="hub-card hub-edge-info p-4 text-sm sm:col-span-2">
          <div className="hub-label mb-1">Co agent nedokázal sebrat</div>
          {r.errors!.map((e) => (
            <div key={e} className="text-muted-foreground font-mono text-xs">
              {e}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
