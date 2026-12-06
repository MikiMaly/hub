import { useCallback, useRef, useState } from 'react'

// Buylist: název a cena z odkazu do obchodu (POST /api/buylist/preview) a záložka
// „Do Buylistu“, která data přečte přímo na stránce obchodu v prohlížeči.
// Server: functions/_buylist_preview.js.

export type Preview = {
  link: string
  host: string
  name: string | null
  price_czk: number | null
  price: { amount: number; currency: string | null } | null
  source: 'page' | 'browser' | 'url' | null
  blocked: boolean
}

/** Co záložka pošle v ?add= (všechno texty, server je přečte a vyčistí). */
export type Found = { url: string; name?: string; price?: string; currency?: string }

export type Lookup =
  | { state: 'idle' }
  | { state: 'loading'; host: string }
  | { state: 'done'; preview: Preview }
  | { state: 'error'; message: string }

/** Vypadá to jako adresa, kterou má smysl zkusit (ne rozepsané „alz“)? */
export function looksLikeLink(raw: string): boolean {
  const s = raw.trim()
  return !/\s/.test(s) && /^(https?:\/\/)?[^\s/]+\.[a-z]{2,}(\/|$)/i.test(s) && s.length > 6
}

export function hostOf(raw: string): string {
  try {
    return new URL(/^https?:\/\//i.test(raw) ? raw : 'https://' + raw).hostname.replace(/^www\./, '')
  } catch {
    return raw
  }
}

/**
 * Jedno hledání naráz; odpověď na starší odkaz (člověk mezitím odkaz změnil)
 * se zahodí. Vrací preview, nebo null, když hledání neproběhlo nebo zastaralo.
 */
export function useLinkLookup() {
  const [lookup, setLookup] = useState<Lookup>({ state: 'idle' })
  const seq = useRef(0)

  const run = useCallback(async (url: string, found?: Omit<Found, 'url'>): Promise<Preview | null> => {
    const my = ++seq.current
    setLookup({ state: 'loading', host: hostOf(url) })
    try {
      const res = await fetch('/api/buylist/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url, found }),
      })
      const data = (await res.json().catch(() => null)) as (Preview & { error?: string }) | null
      if (my !== seq.current) return null
      if (!res.ok || !data) {
        setLookup({
          state: 'error',
          message: data?.error === 'invalid_link' ? 'Tohle nevypadá jako webová adresa.' : `Hledání selhalo (${res.status}).`,
        })
        return null
      }
      setLookup({ state: 'done', preview: data })
      return data
    } catch {
      if (my === seq.current) setLookup({ state: 'error', message: 'Hledání selhalo, zkus to znovu.' })
      return null
    }
  }, [])

  const reset = useCallback(() => {
    seq.current++
    setLookup({ state: 'idle' })
  }, [])

  return { lookup, run, reset }
}

const money = new Intl.NumberFormat('cs-CZ', { maximumFractionDigits: 2 })

/** Věta pod formulářem: co se našlo a odkud, případně co doplnit ručně. */
export function lookupMessage(l: Lookup): { text: string; tone: 'muted' | 'ok' | 'warn' } | null {
  if (l.state === 'idle') return null
  if (l.state === 'loading') return { text: `Hledám název a cenu na ${l.host}…`, tone: 'muted' }
  if (l.state === 'error') return { text: l.message, tone: 'warn' }
  const p = l.preview
  const foreign =
    p.price && p.price.currency && p.price.currency !== 'CZK'
      ? p.price_czk !== null
        ? ` Cena přepočtená z ${money.format(p.price.amount)} ${p.price.currency} kurzem ČNB.`
        : ` Cena je ${money.format(p.price.amount)} ${p.price.currency}, kurz se nepodařilo načíst.`
      : ''
  if (p.source === 'page' || p.source === 'browser') {
    const from = p.source === 'browser' ? `ze záložky na ${p.host}` : `z ${p.host}`
    const noPrice = p.price ? '' : ' Cenu stránka neukazuje, doplň ji.'
    return { text: `Doplněno ${from}.${noPrice}${foreign}`, tone: 'ok' }
  }
  if (p.blocked) {
    return {
      text: `${p.host} roboty nepouští${p.name ? ', název jsem odhadl z adresy' : ''}. Cenu doplň ručně, nebo na stránce produktu klikni na záložku Do Buylistu.`,
      tone: 'warn',
    }
  }
  if (p.source === 'url') return { text: `Na stránce jsem nic nenašel, název je odhad z adresy.`, tone: 'warn' }
  return { text: `Z ${p.host} se nic vytáhnout nepovedlo.`, tone: 'warn' }
}

/**
 * Záložka „Do Buylistu“. Běží na stránce obchodu, takže musí být soběstačná:
 * žádné importy ani proměnné z tohoto modulu, jen DOM. Přečte JSON-LD Product,
 * Amazon, <h1>, meta ceny a microdata a otevře Buylist s ?add=…
 */
function grabProduct(origin: string) {
  const d = document
  const out: Found = { url: location.href }
  const meta = (k: string) =>
    d.querySelector(`meta[property="${k}"],meta[name="${k}"],meta[itemprop="${k}"]`)?.getAttribute('content') || ''
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const walk = (n: any, depth: number): any => {
    if (!n || typeof n !== 'object' || depth > 8) return null
    if (Array.isArray(n)) {
      for (const x of n) {
        const p = walk(x, depth + 1)
        if (p) return p
      }
      return null
    }
    const types = Array.isArray(n['@type']) ? n['@type'] : [n['@type']]
    if (types.some((t: unknown) => /(^|\/)Product(Group)?$/.test(String(t)))) return n
    for (const k of ['@graph', 'mainEntity', 'itemListElement', 'item']) {
      const p = walk(n[k], depth + 1)
      if (p) return p
    }
    return null
  }
  d.querySelectorAll('script[type="application/ld+json"]').forEach((s) => {
    if (out.name) return
    try {
      const p = walk(JSON.parse(s.textContent || ''), 0)
      if (!p) return
      out.name = String(p.name || '')
      const offers = Array.isArray(p.offers) ? p.offers : [p.offers || {}]
      const o = offers[0] || {}
      const price = o.price ?? o.lowPrice ?? o.priceSpecification?.price ?? o.offers?.[0]?.price
      if (price != null) {
        out.price = String(price)
        out.currency = o.priceCurrency || o.priceSpecification?.priceCurrency || ''
      }
    } catch {
      // rozbitý JSON-LD, jdeme dál
    }
  })
  const text = (sel: string) => d.querySelector(sel)?.textContent?.replace(/\s+/g, ' ').trim() || ''
  out.name = out.name || text('#productTitle') || text('h1') || meta('og:title') || d.title
  if (!out.price) {
    const amount = meta('product:price:amount') || meta('og:price:amount')
    if (amount) {
      out.price = amount
      out.currency = meta('product:price:currency') || meta('og:price:currency')
    }
  }
  if (!out.price) {
    const el = d.querySelector('[itemprop="price"]')
    const v = el && (el.getAttribute('content') || el.textContent)
    if (v) {
      out.price = v.trim()
      out.currency = d.querySelector('[itemprop="priceCurrency"]')?.getAttribute('content') || ''
    }
  }
  if (!out.price) out.price = text('#corePrice_desktop .a-offscreen') || text('#corePrice_feature_div .a-offscreen') || undefined
  window.open(origin + '/private/buylist?add=' + encodeURIComponent(JSON.stringify(out)), '_blank')
}

export function bookmarkletHref(origin: string): string {
  return `javascript:(${grabProduct.toString()})(${JSON.stringify(origin)})`
}

/** ?add=… od záložky → Found, nebo null, když je rozbitý. */
export function parseAddParam(raw: string | null): Found | null {
  if (!raw) return null
  try {
    const v = JSON.parse(raw)
    if (!v || typeof v !== 'object' || typeof v.url !== 'string') return null
    const str = (x: unknown) => (typeof x === 'string' || typeof x === 'number' ? String(x) : undefined)
    return { url: v.url, name: str(v.name), price: str(v.price), currency: str(v.currency) }
  } catch {
    return null
  }
}
