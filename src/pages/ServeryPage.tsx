import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { useNavigate } from 'react-router'
import { Check, Copy, ExternalLink, KeyRound, LogOut, Plus, RefreshCw, Server, Trash2 } from 'lucide-react'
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
type Alert = { host: string; key: string; severity: Severity; title: string; detail?: string; hint?: string; since?: string }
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
}
type Pub = { name: string; url: string; ok: boolean; status: number; ms: number; detail: string }
type Data = { now: string; agent_version: string; hosts: Host[]; public: Pub[]; alerts: Alert[] }
type Tab = 'sluzby' | 'aktualizace' | 'disky' | 'system'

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

function worst(alerts: { severity: string }[]): Severity | null {
  let best: Severity | null = null
  for (const a of alerts) {
    if (a.severity !== 'danger' && a.severity !== 'warning') continue
    if (!best || SEV_RANK[a.severity] < SEV_RANK[best]) best = a.severity as Severity
  }
  return best
}

// Které záložce varování patří (klik v seznamu Pozor).
function tabFor(key: string): Tab {
  if (/^(apt|img|agent:version|nc:updates|sys:reboot|sys:eol)/.test(key)) return 'aktualizace'
  if (/^(fs|inodes|storage|lvm|zfs|smart|nvme|backup|guest:\d+:backup)/.test(key)) return 'disky'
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
  const problems = (data?.alerts ?? []).filter((a) => a.severity !== 'info')
  const infos = (data?.alerts ?? []).filter((a) => a.severity === 'info')

  const post = async (url: string, body?: unknown) => {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    })
    const out = (await res.json().catch(() => ({}))) as { error?: string; id?: string; token?: string; install?: string }
    if (!res.ok) throw new Error(out.error || String(res.status))
    return out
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
                    <AlertRow key={a.host + a.key} a={a} onClick={() => focus(a)} />
                  ))}
                </div>
              )}
              {infos.length > 0 && (
                <details className="mt-3">
                  <summary className="hub-label cursor-pointer select-none">Informace · {infos.length}</summary>
                  <div className="space-y-2 mt-2">
                    {infos.map((a) => (
                      <AlertRow key={a.host + a.key} a={a} onClick={() => focus(a)} />
                    ))}
                  </div>
                </details>
              )}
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

                {!current.report ? (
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
                      {tab === 'sluzby' && <ServicesTab r={current.report} onlyProblems={onlyProblems} setOnlyProblems={setOnlyProblems} hosts={hosts} />}
                      {tab === 'aktualizace' && <UpdatesTab h={current} agentVersion={data.agent_version} />}
                      {tab === 'disky' && <DisksTab r={current.report} />}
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

function AlertRow({ a, onClick }: { a: Alert; onClick: () => void }) {
  const edge = a.severity === 'danger' ? 'hub-edge-danger' : a.severity === 'warning' ? 'hub-edge-warn' : 'hub-edge-info'
  return (
    <button onClick={onClick} className={`hub-card hub-card-hover ${edge} w-full text-left px-4 py-2.5 flex items-start gap-3`}>
      <span className="hub-chip shrink-0 mt-0.5">{a.host || 'zvenku'}</span>
      <div className="min-w-0 flex-1">
        <div className="text-sm font-medium">{a.title}</div>
        {a.detail && <div className="text-xs text-muted-foreground mt-0.5 break-words">{a.detail}</div>}
        {a.hint && <div className="text-xs text-mint/80 mt-1 break-words">{a.hint}</div>}
      </div>
      <span className="hub-label shrink-0 hidden sm:block">{ago(a.since)}</span>
    </button>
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

function ServicesTab({ r, onlyProblems, setOnlyProblems, hosts }: { r: Report; onlyProblems: boolean; setOnlyProblems: (v: boolean) => void; hosts: Host[] }) {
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

function DisksTab({ r }: { r: Report }) {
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
  return (
    <div className="grid gap-3 sm:grid-cols-2">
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
        {s.temp_c !== undefined && <div className={(s.temp_c ?? 0) > 80 ? 'text-warning' : 'text-muted-foreground'}>CPU {s.temp_c} °C</div>}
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
