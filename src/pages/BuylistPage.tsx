import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router'
import { motion } from 'motion/react'
import {
  Bookmark, Check, ExternalLink, LoaderCircle, Pencil, Plus, RefreshCw, RotateCcw, Search, ShoppingCart, Sparkles, Tags, Trash2,
} from 'lucide-react'
import { isAuthed } from '../lib/auth'
import { useDocumentTitle } from '../lib/useDocumentTitle'
import { PageHeader, TopBar } from '../ui/brand'
import {
  type Lookup, type Preview, bookmarkletHref, looksLikeLink, lookupMessage, parseAddParam, useLinkLookup,
} from '../lib/buylistLookup'

// Modul Buylist: co chci koupit, s prioritou 1–5, kategorií a odkazy do obchodů.
// Data v D1 (buy_items, buy_categories), API /api/buylist. Zatím jen admin.
// Návrh: docs/superpowers/specs/2026-12-06-buylist-design.md

type Priority = 1 | 2 | 3 | 4 | 5

type Category = { id: number; name: string; icon: string | null }

type Item = {
  id: number
  category_id: number | null
  name: string
  priority: Priority
  price_czk: number | null
  links: string[]
  note: string | null
  status: 'open' | 'bought'
  created_at: string
  updated_at: string
  bought_at: string | null
}

type Draft = {
  name: string
  category_id: number | null
  priority: Priority
  price: string
  links: string
  note: string
}

type CatFilter = 'all' | 'none' | number
type Sort = 'priority' | 'newest' | 'price'

const DAY = 86_400_000
const PRIORITIES: Priority[] = [1, 2, 3, 4, 5]

// 1 = nejvyšší. Barvy podle sémantiky identity: malina urgentní, meruňka brzy,
// akvamarín info, zbytek neutrálně.
const PRIORITY: Record<Priority, { label: string; pill: string; edge: string }> = {
  1: { label: 'Hned', pill: 'hub-pill-danger', edge: 'hub-edge-danger' },
  2: { label: 'Brzy', pill: 'hub-pill-warn', edge: 'hub-edge-warn' },
  3: { label: 'Chci', pill: 'hub-pill-info', edge: 'hub-edge-info' },
  4: { label: 'Časem', pill: 'hub-pill-neutral', edge: '' },
  5: { label: 'Nápad', pill: 'hub-pill-neutral', edge: '' },
}

// Kódy chyb z /api/buylist → čeština.
const ERRORS: Record<string, string> = {
  missing_name: 'Chybí název.',
  name_too_long: 'Název je moc dlouhý.',
  note_too_long: 'Poznámka je moc dlouhá (max 500 znaků).',
  invalid_priority: 'Priorita musí být 1 až 5.',
  invalid_price: 'Cena musí být číslo v Kč.',
  invalid_link: 'Odkaz musí být webová adresa (http nebo https).',
  too_many_links: 'Nejvíc 5 odkazů na položku.',
  unknown_category: 'Kategorie neexistuje (možná ji mezitím někdo smazal).',
  unknown_item: 'Položka už neexistuje.',
  category_exists: 'Kategorie s tímhle názvem už je.',
  too_many_categories: 'Kategorií je moc (max 50).',
  icon_too_long: 'Ikona je moc dlouhá, stačí jedno emoji.',
}

class ApiError extends Error {}

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/api/buylist${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
  })
  if (!res.ok) {
    const data = (await res.json().catch(() => null)) as { error?: string } | null
    const code = data?.error
    throw new ApiError((code && ERRORS[code]) || `${res.status} ${res.statusText}${code ? `: ${code}` : ''}`)
  }
  return res.json() as Promise<T>
}

const czk = new Intl.NumberFormat('cs-CZ', { maximumFractionDigits: 0 })
const fullDate = new Intl.DateTimeFormat('cs-CZ', { day: 'numeric', month: 'numeric', year: 'numeric' })

function itemWord(n: number): string {
  if (n === 1) return 'položka'
  if (n >= 2 && n <= 4) return 'položky'
  return 'položek'
}

function host(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '')
  } catch {
    return url
  }
}

// Cena v Kč tak, jak ji člověk napíše: „1 200“, „1.200“, „1,200“, „1200 Kč“, „1200,-“.
// Tečka nebo čárka před přesně třemi číslicemi je oddělovač tisíců (koruny se
// na tisíciny nepíšou), jinak je to desetinná čárka a API cenu zaokrouhlí.
function parsePrice(raw: string): number | null {
  const s = raw
    .replace(/\s/g, '')
    .replace(/(kč|kc|czk)$/i, '')
    .replace(/[.,]-$/, '')
  if (!s) return null
  const digits = /^\d{1,3}([.,]\d{3})+$/.test(s) ? s.replace(/[.,]/g, '') : s.replace(',', '.')
  const n = Number(digits)
  return Number.isFinite(n) ? n : NaN
}

const emptyDraft = (category_id: number | null = null): Draft => ({
  name: '', category_id, priority: 3, price: '', links: '', note: '',
})

const draftOf = (i: Item): Draft => ({
  name: i.name,
  category_id: i.category_id,
  priority: i.priority,
  price: i.price_czk === null ? '' : String(i.price_czk),
  links: i.links.join('\n'),
  note: i.note ?? '',
})

// Volá se uvnitř run(), takže vyhozená chyba skončí v hlášce nahoře.
function payload(d: Draft) {
  const price = parsePrice(d.price)
  // NaN by JSON.stringify tiše převedl na null a cena by zmizela.
  if (Number.isNaN(price)) throw new ApiError(ERRORS.invalid_price)
  return {
    name: d.name,
    category_id: d.category_id,
    priority: d.priority,
    price_czk: price,
    links: d.links.split(/\s+/).filter(Boolean),
    note: d.note,
  }
}

export default function BuylistPage() {
  useDocumentTitle('Buylist · mmaly.cz')
  const navigate = useNavigate()
  const [ready, setReady] = useState(false)
  const [items, setItems] = useState<Item[]>([])
  const [categories, setCategories] = useState<Category[]>([])
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const [filter, setFilter] = useState<CatFilter>('all')
  const [query, setQuery] = useState('')
  const [sort, setSort] = useState<Sort>('priority')

  const [draft, setDraft] = useState<Draft>(emptyDraft())
  const [editing, setEditing] = useState<number | null>(null)
  const [editDraft, setEditDraft] = useState<Draft>(emptyDraft())

  // Název a cena z odkazu (POST /api/buylist/preview). auto = co hledání naposled
  // vyplnilo: takové pole další hledání přepíše, ručně napsané ne.
  const addLookup = useLinkLookup()
  const editLookup = useLinkLookup()
  const auto = useRef({ name: '', price: '' })
  const linkTimer = useRef<number | undefined>(undefined)
  const [searchParams, setSearchParams] = useSearchParams()

  const load = useCallback(async () => {
    const r = await api<{ categories: Category[]; items: Item[] }>('')
    setCategories(r.categories)
    setItems(r.items)
  }, [])

  useEffect(() => {
    if (!isAuthed()) {
      navigate('/login?from=/private/buylist', { replace: true })
      return
    }
    load()
      .catch((e) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setReady(true))
  }, [navigate, load])

  // Ref, ne jen stav busy: dvojitý Enter přijde dřív, než se překreslí disabled
  // tlačítko, a oba handlery by v closure viděly busy = false (dvě stejné položky).
  const inFlight = useRef(false)

  const fillDraft = (p: Preview, link: string) =>
    setDraft((d) => {
      if (d.links.trim() !== link) return d // odkaz se mezitím změnil
      const autoPrice = p.price_czk === null ? '' : String(p.price_czk)
      // Prázdné nebo nesahané pole z minulého hledání se přepíše (i na prázdno,
      // ať u jiného produktu nezůstane cena toho předchozího).
      const name = !d.name.trim() || d.name === auto.current.name ? (p.name ?? '') : d.name
      const price = !d.price.trim() || d.price === auto.current.price ? autoPrice : d.price
      auto.current = { name: p.name ?? '', price: autoPrice }
      return { ...d, name, price }
    })

  // Vložený nebo dopsaný odkaz: po půl vteřině klidu se zkusí dohledat.
  const onLinkChange = (value: string) => {
    setDraft((d) => ({ ...d, links: value }))
    window.clearTimeout(linkTimer.current)
    const link = value.trim()
    if (!looksLikeLink(link)) {
      addLookup.reset()
      return
    }
    linkTimer.current = window.setTimeout(async () => {
      const p = await addLookup.run(link)
      if (p) fillDraft(p, link)
    }, 500)
  }

  // Záložka „Do Buylistu“ otevře /private/buylist?add={…}: předvyplnit a parametr uklidit.
  useEffect(() => {
    if (!ready || !searchParams.has('add')) return
    const found = parseAddParam(searchParams.get('add'))
    setSearchParams({}, { replace: true })
    if (!found) return
    const link = found.url
    setDraft((d) => ({ ...d, links: link }))
    addLookup.run(link, { name: found.name, price: found.price, currency: found.currency }).then((p) => {
      if (p) fillDraft(p, link)
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready])

  const lookupEdit = async () => {
    const link = editDraft.links.split(/\s+/).find(looksLikeLink)
    if (!link) return
    const p = await editLookup.run(link)
    if (!p) return
    setEditDraft((d) => ({
      ...d,
      name: d.name.trim() || !p.name ? d.name : p.name,
      price: p.price_czk === null ? d.price : String(p.price_czk),
    }))
  }

  const run = async (fn: () => Promise<unknown>): Promise<boolean> => {
    if (inFlight.current) return false
    inFlight.current = true
    setBusy(true)
    try {
      await fn()
      setError(null)
      return true
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
      return false
    } finally {
      inFlight.current = false
      setBusy(false)
    }
  }

  const catById = useMemo(() => new Map(categories.map((c) => [c.id, c])), [categories])
  const open = useMemo(() => items.filter((i) => i.status === 'open'), [items])
  const bought = useMemo(() => items.filter((i) => i.status === 'bought'), [items])

  const counts = useMemo(() => {
    const byCat = new Map<number | null, number>()
    for (const i of open) byCat.set(i.category_id, (byCat.get(i.category_id) ?? 0) + 1)
    return byCat
  }, [open])

  const stats = useMemo(() => {
    const monthAgo = Date.now() - 30 * DAY
    return {
      open: open.length,
      urgent: open.filter((i) => i.priority <= 2).length,
      sum: open.reduce((s, i) => s + (i.price_czk ?? 0), 0),
      unpriced: open.filter((i) => i.price_czk === null).length,
      bought30: bought.filter((i) => i.bought_at && new Date(i.bought_at).getTime() >= monthAgo).length,
    }
  }, [open, bought])

  const visible = useMemo(() => {
    const q = query.trim().toLocaleLowerCase('cs')
    const rows = open.filter((i) => {
      if (filter === 'none' && i.category_id !== null) return false
      if (typeof filter === 'number' && i.category_id !== filter) return false
      if (!q) return true
      return (
        i.name.toLocaleLowerCase('cs').includes(q) ||
        (i.note ?? '').toLocaleLowerCase('cs').includes(q) ||
        i.links.some((l) => l.toLowerCase().includes(q))
      )
    })
    const byNewest = (a: Item, b: Item) => b.created_at.localeCompare(a.created_at)
    return rows.sort((a, b) => {
      if (sort === 'newest') return byNewest(a, b)
      if (sort === 'price') return (b.price_czk ?? -1) - (a.price_czk ?? -1) || a.priority - b.priority
      // Stejná priorita: nejstarší dřív, ať nic neleží na konci seznamu věčně.
      return a.priority - b.priority || a.created_at.localeCompare(b.created_at)
    })
  }, [open, filter, query, sort])

  // Nová položka dostane kategorii podle aktivního filtru.
  const pickFilter = (f: CatFilter) => {
    setFilter(f)
    setDraft((d) => ({ ...d, category_id: typeof f === 'number' ? f : null }))
  }

  const add = () =>
    run(async () => {
      if (!draft.name.trim()) throw new ApiError(ERRORS.missing_name)
      await api('', { method: 'POST', body: JSON.stringify(payload(draft)) })
      setDraft((d) => emptyDraft(d.category_id))
      addLookup.reset()
      auto.current = { name: '', price: '' }
      await load()
    })

  const startEdit = (i: Item) => {
    editLookup.reset()
    setEditing(i.id)
    setEditDraft(draftOf(i))
  }

  const saveEdit = (id: number) =>
    run(async () => {
      await api(`?id=${id}`, { method: 'PATCH', body: JSON.stringify(payload(editDraft)) })
      setEditing(null)
      await load()
    })

  const setStatus = (i: Item, status: Item['status']) =>
    run(async () => {
      await api(`?id=${i.id}`, { method: 'PATCH', body: JSON.stringify({ status }) })
      if (editing === i.id) setEditing(null)
      await load()
    })

  const remove = (i: Item) => {
    if (!window.confirm(`Smazat „${i.name}"? Tohle nejde vrátit (na rozdíl od Koupeno).`)) return
    run(async () => {
      await api(`?id=${i.id}`, { method: 'DELETE' })
      await load()
    })
  }

  const addCategory = (name: string, icon: string) =>
    run(async () => {
      await api('/categories', { method: 'POST', body: JSON.stringify({ name, icon }) })
      await load()
    })

  const saveCategory = (c: Category, name: string, icon: string) =>
    run(async () => {
      await api(`/categories?id=${c.id}`, { method: 'PATCH', body: JSON.stringify({ name, icon }) })
      await load()
    })

  const removeCategory = (c: Category) => {
    const n = counts.get(c.id) ?? 0
    const msg = n
      ? `Smazat kategorii „${c.name}"? ${n} ${itemWord(n)} zůstane bez kategorie.`
      : `Smazat kategorii „${c.name}"?`
    if (!window.confirm(msg)) return
    run(async () => {
      await api(`/categories?id=${c.id}`, { method: 'DELETE' })
      if (filter === c.id) pickFilter('all')
      await load()
    })
  }

  if (!ready) return null

  const uncategorized = counts.get(null) ?? 0

  return (
    <div className="hub-page">
      <TopBar section="privátní" />
      <div className="hub-container pb-12">
        <PageHeader
          back="/private"
          icon="🛒"
          eyebrow="Nákupy"
          title="Buylist"
          subtitle="Co chci koupit · priorita, kategorie, odkazy"
        />

        {error && (
          <p className="mb-5 px-4 py-3 rounded-xl bg-raspberry/10 border border-raspberry/25 text-raspberry text-sm" role="alert">
            {error}
          </p>
        )}

        <section className="grid grid-cols-2 sm:grid-cols-4 gap-3 mb-7">
          <Tile n={String(stats.open)} k="Na seznamu" edge="hub-edge-info" color="text-mint" />
          <Tile n={String(stats.urgent)} k="Hned a brzy" edge={stats.urgent ? 'hub-edge-danger' : 'hub-edge-ok'} color={stats.urgent ? 'text-danger' : 'text-success'} />
          <Tile
            n={czk.format(stats.sum)}
            unit="Kč"
            k={stats.unpriced ? `Odhad celkem · ${stats.unpriced} bez ceny` : 'Odhad celkem'}
            edge="hub-edge-warn"
            color="text-warning"
          />
          <Tile n={String(stats.bought30)} k="Koupeno za 30 dní" edge="hub-edge-ok" color="text-success" />
        </section>

        {/* Přidání je pořád rozbalené v jedné řadě, jako v Zálivce. Poznámka a další
            odkazy se doplní úpravou, ať formulář zůstane na jeden řádek. */}
        <div className="hub-card mb-6">
          <div className="flex items-center gap-2 px-5 pt-4">
            <Plus className="w-4 h-4 text-primary shrink-0" />
            <span className="font-semibold">Přidat</span>
          </div>
          <div className="px-5 py-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-[2fr_1.2fr_auto_0.8fr_1.4fr_auto] items-end">
            <Field label="Co">
              <input
                value={draft.name}
                onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                onKeyDown={(e) => { if (e.key === 'Enter') add() }}
                placeholder="např. UVB zářivka 5.0"
                maxLength={120}
                className="hub-input"
              />
            </Field>
            <Field label="Kategorie">
              <CategorySelect value={draft.category_id} categories={categories} onChange={(category_id) => setDraft({ ...draft, category_id })} />
            </Field>
            <Field label="Priorita" group>
              <PriorityPicker value={draft.priority} onChange={(priority) => setDraft({ ...draft, priority })} />
            </Field>
            <Field label="Cena (Kč, cca)">
              <input
                value={draft.price}
                onChange={(e) => setDraft({ ...draft, price: e.target.value })}
                onKeyDown={(e) => { if (e.key === 'Enter') add() }}
                inputMode="numeric"
                placeholder="—"
                className="hub-input tabular-nums"
              />
            </Field>
            <Field label="Odkaz">
              <input
                value={draft.links}
                onChange={(e) => onLinkChange(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') add() }}
                placeholder="vlož odkaz, název a cenu dohledám"
                inputMode="url"
                className="hub-input"
              />
            </Field>
            <button onClick={add} disabled={busy} className="hub-btn hub-btn-primary">
              <Plus className="w-4 h-4" /> Přidat
            </button>
          </div>
          {addLookup.lookup.state !== 'idle' && (
            <div className="px-5 pb-4 -mt-1">
              <LookupNote lookup={addLookup.lookup} />
            </div>
          )}
        </div>

        {/* Filtry: kategorie s počty, hledání a řazení. */}
        <div className="flex flex-wrap items-center gap-2 mb-3">
          <button className="hub-filter" aria-pressed={filter === 'all'} onClick={() => pickFilter('all')}>
            Vše <span className="hub-filter-count">{open.length}</span>
          </button>
          {categories.map((c) => (
            <button key={c.id} className="hub-filter" aria-pressed={filter === c.id} onClick={() => pickFilter(c.id)}>
              {c.icon && <span aria-hidden>{c.icon}</span>}
              {c.name}
              <span className="hub-filter-count">{counts.get(c.id) ?? 0}</span>
            </button>
          ))}
          {uncategorized > 0 && (
            <button className="hub-filter" aria-pressed={filter === 'none'} onClick={() => pickFilter('none')}>
              Bez kategorie <span className="hub-filter-count">{uncategorized}</span>
            </button>
          )}
        </div>
        <div className="flex flex-wrap items-center justify-between gap-3 mb-5">
          <label className="relative flex-1 min-w-[12rem] max-w-sm">
            <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground pointer-events-none" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Hledat v názvech, poznámkách, odkazech"
              className="hub-input pl-9"
              aria-label="Hledat"
            />
          </label>
          <div className="flex items-center gap-2">
            <span className="hub-label">řadit</span>
            <div className="hub-segment">
              {([['priority', 'Priorita'], ['newest', 'Nejnovější'], ['price', 'Cena']] as const).map(([k, label]) => (
                <button key={k} aria-pressed={sort === k} onClick={() => setSort(k)}>
                  {label}
                </button>
              ))}
            </div>
          </div>
        </div>

        {visible.length === 0 ? (
          <div className="hub-card p-8 text-center">
            <ShoppingCart className="w-8 h-8 text-muted-foreground mx-auto mb-3" />
            <p className="text-muted-foreground text-sm">
              {open.length === 0 ? 'Seznam je prázdný. Přidej první věc nahoře.' : 'Tomuhle filtru nic neodpovídá.'}
            </p>
          </div>
        ) : (
          <section className="space-y-2.5">
            {visible.map((i, idx) => (
              <motion.div
                key={i.id}
                initial={{ opacity: 0, y: 10 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ delay: Math.min(idx * 0.03, 0.25) }}
                className={'hub-card px-4 py-3 ' + PRIORITY[i.priority].edge}
              >
                {editing === i.id ? (
                  <EditForm
                    draft={editDraft}
                    categories={categories}
                    busy={busy}
                    onChange={setEditDraft}
                    lookup={editLookup.lookup}
                    onLookup={lookupEdit}
                    onSave={() => saveEdit(i.id)}
                    onCancel={() => setEditing(null)}
                  />
                ) : (
                  <ItemRow
                    item={i}
                    category={i.category_id === null ? undefined : catById.get(i.category_id)}
                    busy={busy}
                    onBought={() => setStatus(i, 'bought')}
                    onEdit={() => startEdit(i)}
                    onRemove={() => remove(i)}
                  />
                )}
              </motion.div>
            ))}
          </section>
        )}

        <details className="mt-10 hub-card px-5">
          <summary className="cursor-pointer py-4 text-sm font-semibold hover:text-mint flex items-center gap-2">
            <Check className="w-4 h-4 text-success" /> Koupeno
            <span className="text-muted-foreground font-normal tabular-nums">({bought.length})</span>
          </summary>
          <div className="pb-5">
            {bought.length === 0 ? (
              <p className="text-sm text-muted-foreground">Zatím nic. Až něco koupíš, klikni u položky na Koupeno.</p>
            ) : (
              <ul className="divide-y divide-border">
                {bought.map((i) => {
                  const c = i.category_id === null ? undefined : catById.get(i.category_id)
                  return (
                    <li key={i.id} className="flex items-center gap-3 py-2 text-sm">
                      <span className="text-muted-foreground tabular-nums w-24 shrink-0">
                        {i.bought_at ? fullDate.format(new Date(i.bought_at)) : '—'}
                      </span>
                      <span className="min-w-0 truncate" title={i.name}>{i.name}</span>
                      {c && <span className="hub-chip hidden sm:inline-flex">{c.icon} {c.name}</span>}
                      {i.price_czk !== null && (
                        <span className="text-muted-foreground tabular-nums whitespace-nowrap">≈ {czk.format(i.price_czk)} Kč</span>
                      )}
                      <span className="ml-auto flex items-center gap-1 shrink-0">
                        <button onClick={() => setStatus(i, 'open')} disabled={busy} className="hub-btn hub-btn-sm hub-btn-quiet" title="Vrátit na seznam">
                          <RotateCcw className="w-3.5 h-3.5" /> <span className="hidden sm:inline">Vrátit</span>
                        </button>
                        <IconButton label={`Smazat ${i.name}`} onClick={() => remove(i)} disabled={busy} danger>
                          <Trash2 className="w-3.5 h-3.5" />
                        </IconButton>
                      </span>
                    </li>
                  )
                })}
              </ul>
            )}
          </div>
        </details>

        <details className="mt-4 hub-card px-5">
          <summary className="cursor-pointer py-4 text-sm font-semibold hover:text-mint flex items-center gap-2">
            <Tags className="w-4 h-4 text-aqua" /> Kategorie
            <span className="text-muted-foreground font-normal tabular-nums">({categories.length})</span>
          </summary>
          <div className="pb-5 space-y-2">
            <p className="text-xs text-muted-foreground mb-3">
              Ikona je emoji. Smazaná kategorie položky nesmaže, jen je nechá bez kategorie.
            </p>
            {categories.map((c) => (
              <CategoryRow
                key={`${c.id}:${c.name}:${c.icon}`}
                category={c}
                count={counts.get(c.id) ?? 0}
                busy={busy}
                onSave={(name, icon) => saveCategory(c, name, icon)}
                onRemove={() => removeCategory(c)}
              />
            ))}
            <NewCategoryRow busy={busy} onAdd={addCategory} />
          </div>
        </details>

        <details className="mt-4 hub-card px-5">
          <summary className="cursor-pointer py-4 text-sm font-semibold hover:text-mint flex items-center gap-2">
            <Bookmark className="w-4 h-4 text-aqua" /> Přidávání z e-shopu
          </summary>
          <div className="pb-5 space-y-3 text-sm text-muted-foreground">
            <p>
              Vlož odkaz do pole Odkaz a název s cenou se doplní samy (cizí měnu přepočítám kurzem ČNB).
              Některé obchody (třeba CZC nebo Mall) ale roboty nepouští, tam odhadnu jen název
              z adresy. Na ně je záložka, která čte stránku přímo v tvém prohlížeči.
            </p>
            <div className="flex flex-wrap items-center gap-3">
              <Bookmarklet />
              <span className="flex-1 min-w-[16rem]">
                Přetáhni tlačítko na lištu záložek. Na stránce produktu na ni klikni a otevře se Buylist
                s vyplněným názvem, cenou a odkazem; zbývá zvolit kategorii, prioritu a dát Přidat.
              </span>
            </div>
            <p className="text-xs">Na mobilu se záložky spouští špatně, tam stačí vložit odkaz.</p>
          </div>
        </details>
      </div>
    </div>
  )
}

function ItemRow({
  item: i, category, busy, onBought, onEdit, onRemove,
}: {
  item: Item
  category: Category | undefined
  busy: boolean
  onBought: () => void
  onEdit: () => void
  onRemove: () => void
}) {
  const p = PRIORITY[i.priority]
  return (
    <div className="flex flex-wrap sm:flex-nowrap items-start gap-x-3 gap-y-2">
      <span className={'hub-pill font-mono uppercase tracking-[0.08em] shrink-0 mt-0.5 min-w-[6.5rem] justify-center ' + p.pill}>
        P{i.priority} · {p.label}
      </span>
      <div className="min-w-0 flex-1 basis-[12rem]">
        <div className="font-semibold leading-snug break-words">{i.name}</div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 mt-1 text-xs text-muted-foreground">
          {category && <span className="hub-chip">{category.icon} {category.name}</span>}
          {i.links.map((url) => (
            <a
              key={url}
              href={url}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 text-aqua hover:underline"
            >
              <ExternalLink className="w-3 h-3" /> {host(url)}
            </a>
          ))}
          {i.note && <span className="whitespace-pre-line">{i.note}</span>}
        </div>
      </div>
      <div className="flex items-center gap-2 ml-auto shrink-0">
        {i.price_czk !== null && (
          <span className="hub-num font-semibold tabular-nums whitespace-nowrap mr-1">
            ≈ {czk.format(i.price_czk)} <span className="text-muted-foreground font-normal text-xs">Kč</span>
          </span>
        )}
        <button onClick={onBought} disabled={busy} className="hub-btn hub-btn-sm hub-btn-soft" title="Koupeno, přesunout do historie">
          <Check className="w-3.5 h-3.5" /> Koupeno
        </button>
        <IconButton label={`Upravit ${i.name}`} onClick={onEdit} disabled={busy}>
          <Pencil className="w-3.5 h-3.5" />
        </IconButton>
        <IconButton label={`Smazat ${i.name}`} onClick={onRemove} disabled={busy} danger>
          <Trash2 className="w-3.5 h-3.5" />
        </IconButton>
      </div>
    </div>
  )
}

function EditForm({
  draft, categories, busy, lookup, onChange, onLookup, onSave, onCancel,
}: {
  draft: Draft
  categories: Category[]
  busy: boolean
  lookup: Lookup
  onChange: (d: Draft) => void
  onLookup: () => void
  onSave: () => void
  onCancel: () => void
}) {
  const hasLink = draft.links.split(/\s+/).some(looksLikeLink)
  return (
    <div className="grid gap-3 py-1 sm:grid-cols-2 lg:grid-cols-4 items-start">
      <div className="sm:col-span-2">
        <Field label="Co">
          <input
            value={draft.name}
            onChange={(e) => onChange({ ...draft, name: e.target.value })}
            maxLength={120}
            className="hub-input"
            autoFocus
          />
        </Field>
      </div>
      <Field label="Kategorie">
        <CategorySelect value={draft.category_id} categories={categories} onChange={(category_id) => onChange({ ...draft, category_id })} />
      </Field>
      <Field label="Cena (Kč, cca)">
        <input
          value={draft.price}
          onChange={(e) => onChange({ ...draft, price: e.target.value })}
          inputMode="numeric"
          placeholder="—"
          className="hub-input tabular-nums"
        />
      </Field>
      <div className="sm:col-span-2 lg:col-span-4">
        <Field label="Priorita" group>
          <PriorityPicker value={draft.priority} onChange={(priority) => onChange({ ...draft, priority })} withLabels />
        </Field>
      </div>
      <div className="sm:col-span-2">
        <Field label="Odkazy (každý na nový řádek, max 5)">
          <textarea
            value={draft.links}
            onChange={(e) => onChange({ ...draft, links: e.target.value })}
            rows={3}
            placeholder="https://…"
            className="hub-input font-mono text-xs leading-relaxed"
          />
        </Field>
        <div className="mt-2 flex items-start gap-3">
          <button
            type="button"
            onClick={onLookup}
            disabled={busy || !hasLink || lookup.state === 'loading'}
            className="hub-btn hub-btn-sm hub-btn-quiet shrink-0"
            title="Dohledá cenu (a název, když chybí) z prvního odkazu"
          >
            <RefreshCw className="w-3.5 h-3.5" /> Načíst z odkazu
          </button>
          <LookupNote lookup={lookup} />
        </div>
      </div>
      <div className="sm:col-span-2">
        <Field label="Poznámka">
          <textarea
            value={draft.note}
            onChange={(e) => onChange({ ...draft, note: e.target.value })}
            rows={3}
            maxLength={500}
            placeholder="velikost, varianta, proč…"
            className="hub-input"
          />
        </Field>
      </div>
      <div className="sm:col-span-2 lg:col-span-4 flex justify-end gap-2">
        <button onClick={onCancel} disabled={busy} className="hub-btn hub-btn-sm hub-btn-ghost">Zrušit</button>
        <button onClick={onSave} disabled={busy} className="hub-btn hub-btn-sm hub-btn-primary">
          <Check className="w-3.5 h-3.5" /> Uložit
        </button>
      </div>
    </div>
  )
}

function PriorityPicker({
  value, onChange, withLabels = false,
}: {
  value: Priority
  onChange: (p: Priority) => void
  withLabels?: boolean
}) {
  return (
    <div className="hub-segment" role="group" aria-label="Priorita (1 = nejvyšší)">
      {PRIORITIES.map((p) => (
        <button
          key={p}
          type="button"
          aria-pressed={value === p}
          onClick={() => onChange(p)}
          title={`${p} · ${PRIORITY[p].label}`}
          className="tabular-nums px-2.5 py-1.5"
        >
          {p}
          {withLabels && <span className="hidden sm:inline font-normal"> · {PRIORITY[p].label}</span>}
        </button>
      ))}
    </div>
  )
}

function CategorySelect({
  value, categories, onChange,
}: {
  value: number | null
  categories: Category[]
  onChange: (id: number | null) => void
}) {
  return (
    <select
      value={value ?? ''}
      onChange={(e) => onChange(e.target.value ? Number(e.target.value) : null)}
      className="hub-input"
    >
      <option value="">Bez kategorie</option>
      {categories.map((c) => (
        <option key={c.id} value={c.id}>
          {c.icon ? `${c.icon} ` : ''}{c.name}
        </option>
      ))}
    </select>
  )
}

function CategoryRow({
  category, count, busy, onSave, onRemove,
}: {
  category: Category
  count: number
  busy: boolean
  onSave: (name: string, icon: string) => void
  onRemove: () => void
}) {
  const [name, setName] = useState(category.name)
  const [icon, setIcon] = useState(category.icon ?? '')
  const dirty = name.trim() !== category.name || icon.trim() !== (category.icon ?? '')
  return (
    <div className="flex items-center gap-2">
      <input
        value={icon}
        onChange={(e) => setIcon(e.target.value)}
        maxLength={16}
        className="hub-input w-14 shrink-0 text-center"
        aria-label={`Ikona kategorie ${category.name}`}
      />
      <input
        value={name}
        onChange={(e) => setName(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Enter' && dirty) onSave(name, icon) }}
        maxLength={40}
        className="hub-input"
        aria-label="Název kategorie"
      />
      <span className="text-xs text-muted-foreground tabular-nums whitespace-nowrap w-20 text-right">
        {count} {itemWord(count)}
      </span>
      <button
        onClick={() => onSave(name, icon)}
        disabled={busy || !dirty || !name.trim()}
        className="hub-btn hub-btn-sm hub-btn-soft"
      >
        Uložit
      </button>
      <IconButton label={`Smazat kategorii ${category.name}`} onClick={onRemove} disabled={busy} danger>
        <Trash2 className="w-3.5 h-3.5" />
      </IconButton>
    </div>
  )
}

function NewCategoryRow({ busy, onAdd }: { busy: boolean; onAdd: (name: string, icon: string) => Promise<boolean> }) {
  const [name, setName] = useState('')
  const [icon, setIcon] = useState('')
  const submit = async () => {
    if (!name.trim() || busy) return
    if (!(await onAdd(name, icon))) return
    setName('')
    setIcon('')
  }
  return (
    <div className="flex items-center gap-2 pt-3 hub-divider">
      <input
        value={icon}
        onChange={(e) => setIcon(e.target.value)}
        maxLength={16}
        placeholder="🛠️"
        className="hub-input w-14 shrink-0 text-center"
        aria-label="Ikona nové kategorie"
      />
      <input
        value={name}
        onChange={(e) => setName(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Enter') submit() }}
        maxLength={40}
        placeholder="Nová kategorie"
        className="hub-input"
        aria-label="Název nové kategorie"
      />
      <button onClick={submit} disabled={busy || !name.trim()} className="hub-btn hub-btn-sm hub-btn-aqua whitespace-nowrap">
        <Plus className="w-3.5 h-3.5" /> Přidat
      </button>
    </div>
  )
}

function LookupNote({ lookup }: { lookup: Lookup }) {
  const m = lookupMessage(lookup)
  if (!m) return null
  const color = m.tone === 'ok' ? 'text-success' : m.tone === 'warn' ? 'text-warning' : 'text-muted-foreground'
  return (
    <p className={'flex items-start gap-2 text-xs leading-relaxed ' + color} role="status">
      {lookup.state === 'loading' ? (
        <LoaderCircle className="w-3.5 h-3.5 shrink-0 mt-0.5 animate-spin" />
      ) : (
        <Sparkles className="w-3.5 h-3.5 shrink-0 mt-0.5" />
      )}
      <span>{m.text}</span>
    </p>
  )
}

// href se nastavuje až v DOMu: React by javascript: odkaz v JSX hlásil jako chybu.
function Bookmarklet() {
  const ref = useRef<HTMLAnchorElement>(null)
  useEffect(() => {
    ref.current?.setAttribute('href', bookmarkletHref(window.location.origin))
  }, [])
  return (
    <a
      ref={ref}
      onClick={(e) => e.preventDefault()}
      className="hub-btn hub-btn-sm hub-btn-aqua cursor-grab shrink-0"
      title="Přetáhni na lištu záložek"
    >
      <Plus className="w-3.5 h-3.5" /> Do Buylistu
    </a>
  )
}

function IconButton({
  label, onClick, disabled, danger = false, children,
}: {
  label: string
  onClick: () => void
  disabled?: boolean
  danger?: boolean
  children: React.ReactNode
}) {
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      aria-label={label}
      title={label}
      className={
        'p-1.5 rounded text-muted-foreground disabled:opacity-50 ' +
        (danger ? 'hover:text-destructive hover:bg-destructive/10' : 'hover:text-aqua hover:bg-aqua/10')
      }
    >
      {children}
    </button>
  )
}

function Tile({ n, unit, k, edge, color }: { n: string; unit?: string; k: string; edge: string; color: string }) {
  return (
    <div className={'hub-card px-4 py-4 ' + edge}>
      <div className={'hub-num text-4xl font-semibold leading-none tabular-nums ' + color}>
        {n}
        {unit && <span className="text-base font-normal text-muted-foreground ml-1">{unit}</span>}
      </div>
      <div className="hub-label mt-2.5">{k}</div>
    </div>
  )
}

// group: obsah je víc tlačítek (priorita). <label> by klik na popisek poslal
// prvnímu tlačítku, takže by se vybrala priorita 1.
function Field({ label, group = false, children }: { label: string; group?: boolean; children: React.ReactNode }) {
  if (group) {
    return (
      <div className="flex flex-col gap-1.5">
        <span className="hub-label">{label}</span>
        {children}
      </div>
    )
  }
  return (
    <label className="flex flex-col gap-1.5">
      <span className="hub-label">{label}</span>
      {children}
    </label>
  )
}
