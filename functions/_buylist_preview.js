/**
 * Buylist: název a cena z odkazu do obchodu.
 *
 * Dvě cesty, obě končí v POST /api/buylist/preview:
 *  1. Server stránku stáhne sám a vytáhne data z HTML (JSON-LD Product, meta
 *     product:price, og:title, microdata, Amazon, <title>). Část obchodů roboty
 *     odmítá (CZC a Mall přes DataDome, TS Bohemia přes Cloudflare challenge;
 *     Alza podle toho, odkud dotaz jde), pak se název aspoň odhadne z adresy.
 *  2. Záložka „Do Buylistu" v prohlížeči přečte stránku, kterou má člověk
 *     otevřenou (tam ochrana nevadí), a pošle hotová data (`found`).
 *
 * Cizí měna se přepočte kurzem ČNB. Čisté funkce jsou exportované kvůli testům.
 * Návrh: docs/superpowers/specs/2026-12-06-buylist-design.md (Doplnění z odkazu).
 */
import { LIMITS, normalizeLink } from './_buylist.js';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const MAX_BYTES = 3_000_000; // produktové stránky mívají 1,5–2 MB a JSON-LD bývá až dole
const TIMEOUT_MS = 8000;
const MAX_REDIRECTS = 5;

export const CNB_URL =
  'https://www.cnb.cz/cs/financni-trhy/devizovy-trh/kurzy-devizoveho-trhu/kurzy-devizoveho-trhu/denni_kurz.txt';

// ---------------------------------------------------------------------------
// Text a čísla
// ---------------------------------------------------------------------------

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…' };

export function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

/** Čistý jednořádkový text: bez tagů, entit a zdvojených mezer, oříznutý na limit názvu. */
export function cleanText(raw, max = LIMITS.name) {
  if (typeof raw !== 'string') return null;
  const s = decodeEntities(raw.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
  if (!s) return null;
  return s.length > max ? s.slice(0, max - 1).trimEnd() + '…' : s;
}

const CURRENCY_SIGNS = [
  [/kč|czk/i, 'CZK'],
  [/€|eur/i, 'EUR'],
  [/zł|pln/i, 'PLN'],
  [/£|gbp/i, 'GBP'],
  [/us\$|usd|\$/i, 'USD'],
];

export function currencyOf(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const s = raw.trim();
  if (/^[A-Z]{3}$/.test(s)) return s;
  return CURRENCY_SIGNS.find(([re]) => re.test(s))?.[1] ?? null;
}

/**
 * Cena tak, jak ji ukazuje stránka: „10 610,95 Kč“, „€49,99“, „1.299,00 €“, „$1,299.00“.
 * Strojové hodnoty („53990.000000“ z JSON-LD) projdou rovnou přes Number.
 */
export function parseMoney(raw) {
  if (typeof raw === 'number') return Number.isFinite(raw) && raw >= 0 ? { amount: raw, currency: null } : null;
  if (typeof raw !== 'string') return null;
  const currency = currencyOf(raw.replace(/[\d\s.,]/g, ''));
  let s = raw.replace(/[^\d.,]/g, '');
  if (!s || !/\d/.test(s)) return null;
  const lastDot = s.lastIndexOf('.');
  const lastComma = s.lastIndexOf(',');
  if (lastDot >= 0 && lastComma >= 0) {
    // Oba oddělovače: desetinný je ten poslední.
    const dec = lastDot > lastComma ? '.' : ',';
    s = s.split(dec === '.' ? ',' : '.').join('').replace(dec, '.');
  } else if (lastComma >= 0 || lastDot >= 0) {
    const sep = lastComma >= 0 ? ',' : '.';
    const parts = s.split(sep);
    // „1.299“ nebo „12,500“: přesně tři číslice za každým oddělovačem = tisíce.
    const thousands = parts.length > 1 && parts.slice(1).every((p) => p.length === 3) && parts[0].length <= 3;
    s = thousands ? parts.join('') : parts.slice(0, -1).join('') + '.' + parts[parts.length - 1];
  }
  const amount = Number(s);
  return Number.isFinite(amount) ? { amount, currency } : null;
}

// ---------------------------------------------------------------------------
// HTML → produkt
// ---------------------------------------------------------------------------

function isProductType(t) {
  const types = Array.isArray(t) ? t : [t];
  return types.some((x) => typeof x === 'string' && /(^|\/)(Product|ProductGroup|IndividualProduct|ProductModel)$/.test(x));
}

/** První uzel typu Product v JSON-LD (projde pole, @graph i vnořené objekty). */
function findProduct(node, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 8) return null;
  if (Array.isArray(node)) {
    for (const n of node) {
      const p = findProduct(n, depth + 1);
      if (p) return p;
    }
    return null;
  }
  if (isProductType(node['@type'])) return node;
  for (const key of ['@graph', 'mainEntity', 'itemListElement', 'item', 'hasVariant']) {
    const p = findProduct(node[key], depth + 1);
    if (p) return p;
  }
  return null;
}

function offerPrice(offers, depth = 0) {
  if (!offers || depth > 4) return null;
  if (Array.isArray(offers)) {
    for (const o of offers) {
      const p = offerPrice(o, depth + 1);
      if (p) return p;
    }
    return null;
  }
  if (typeof offers !== 'object') return null;
  const raw = offers.price ?? offers.lowPrice ?? offers.priceSpecification?.price ?? offers.highPrice;
  const money = parseMoney(typeof raw === 'string' && /^\d+(\.\d+)?$/.test(raw.trim()) ? Number(raw) : raw);
  if (money && money.amount > 0) {
    return {
      amount: money.amount,
      currency:
        currencyOf(offers.priceCurrency ?? offers.priceSpecification?.priceCurrency ?? '') ?? money.currency,
    };
  }
  return offerPrice(offers.offers, depth + 1);
}

function jsonLdProduct(html) {
  const re = /<script[^>]*type\s*=\s*["']?application\/ld\+json["']?[^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html))) {
    let data;
    try {
      data = JSON.parse(m[1].trim());
    } catch {
      try {
        // Některé obchody nechají v JSONu syrové konce řádků.
        data = JSON.parse(m[1].replace(/[\u0000-\u001f]+/g, ' ').trim());
      } catch {
        continue;
      }
    }
    const product = findProduct(data);
    if (product) return { name: cleanText(product.name), price: offerPrice(product.offers) };
  }
  return null;
}

function metaContent(html, names) {
  for (const name of names) {
    const esc = name.replace(/[.*+?^${}()|[\]\\:]/g, '\\$&');
    const re = new RegExp(`<meta\\b[^>]*(?:property|name|itemprop)\\s*=\\s*["']${esc}["'][^>]*>`, 'i');
    const tag = html.match(re)?.[0];
    const content = tag?.match(/\bcontent\s*=\s*("([^"]*)"|'([^']*)')/i);
    const v = content ? (content[2] ?? content[3]) : null;
    if (v && v.trim()) return decodeEntities(v.trim());
  }
  return null;
}

/**
 * „Název | Obchod“, „Název - Obchod“: z <title> a og:title odřízne obchod.
 * Obchod bývá na konci; když jeho jméno (z domény) stojí na začátku, uřízne se začátek.
 */
export function stripSiteSuffix(title, host, { onlyKnownSite = false } = {}) {
  if (!title) return null;
  const parts = title.split(/\s+[|–—]\s+|\s+-\s+/).map((p) => p.trim()).filter(Boolean);
  if (parts.length < 2) return title;
  const site = (host ?? '').replace(/^www\./, '').split('.')[0].toLowerCase();
  const has = (p) => site.length >= 3 && p.toLowerCase().includes(site);
  // „Název | Robimaus - chovatelské potřeby“: od první části se jménem obchodu dál pryč.
  const at = parts.findIndex((p, i) => i > 0 && has(p));
  if (at > 0) return parts.slice(0, at).join(' - ');
  if (has(parts[0])) return parts.slice(1).join(' - ');
  // Název ze záložky může být i opravdový název s pomlčkou, tam se bez jména obchodu nic neřeže.
  return onlyKnownSite ? title : parts.slice(0, -1).join(' - ');
}

/**
 * Z HTML stránky produktu: { name, price: { amount, currency } | null }.
 * Pořadí podle spolehlivosti: JSON-LD, meta product:price, microdata, Amazon, title.
 */
export function extractProduct(html, pageUrl) {
  const host = (() => {
    try {
      return new URL(pageUrl).hostname;
    } catch {
      return '';
    }
  })();
  const ld = jsonLdProduct(html);
  let name = ld?.name ?? null;
  let price = ld?.price ?? null;

  if (!price) {
    const amount = metaContent(html, ['product:price:amount', 'og:price:amount', 'price']);
    const money = amount ? parseMoney(/^\d+(\.\d+)?$/.test(amount) ? Number(amount) : amount) : null;
    if (money && money.amount > 0) {
      price = {
        amount: money.amount,
        currency: currencyOf(metaContent(html, ['product:price:currency', 'og:price:currency', 'priceCurrency']) ?? '') ?? money.currency,
      };
    }
  }
  if (!price) {
    // microdata: <span itemprop="price" content="1299">
    const tag = html.match(/<[a-z]+\b[^>]*itemprop\s*=\s*["']price["'][^>]*>/i)?.[0];
    const content = tag?.match(/\bcontent\s*=\s*["']([^"']+)["']/i)?.[1];
    const money = content ? parseMoney(/^\d+(\.\d+)?$/.test(content) ? Number(content) : content) : null;
    if (money && money.amount > 0) price = { amount: money.amount, currency: currencyOf(metaContent(html, ['priceCurrency']) ?? '') ?? money.currency };
  }

  // Amazon nemá JSON-LD ani meta cenu.
  if (/(^|\.)amazon\./.test(host)) {
    // Amazon titulky jsou výčet vlastností; název je to před první čárkou.
    const title = cleanText(html.match(/id="productTitle"[^>]*>([\s\S]*?)<\/span>/i)?.[1], 1000);
    const short = title?.split(', ')[0];
    name ??= cleanText(short && short.length >= 15 ? short : title);
    if (!price) {
      // Jen blok hlavní ceny: jinde na stránce jsou ceny sponzorovaných a podobných produktů.
      const core = html.indexOf('id="corePrice');
      const off = core >= 0 ? html.slice(core, core + 20000).match(/class="a-offscreen"[^>]*>([^<]+)</)?.[1] : null;
      const money = off ? parseMoney(decodeEntities(off)) : null;
      if (money && money.amount > 0) price = money;
    }
  }

  name ??= cleanText(stripSiteSuffix(metaContent(html, ['og:title', 'twitter:title']), host));
  name ??= cleanText(stripSiteSuffix(decodeEntities(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? ''), host));

  return { name: name ?? null, price: price ?? null };
}

/** Stránka, kterou obchod ukázal robotovi místo produktu (Cloudflare, DataDome, Akamai…). */
export function looksBlocked(status, html) {
  if ([401, 403, 429, 503].includes(status)) return true;
  // Ne „challenge-platform": ten skript Cloudflare vkládá i do běžných stránek.
  return /captcha-delivery\.com|_cf_chl_opt|cf-chl-|<title>\s*Just a moment|px-captcha|<title>\s*Access Denied/i.test(
    html.slice(0, 200_000),
  );
}

// ---------------------------------------------------------------------------
// Název z adresy (když obchod nepustí)
// ---------------------------------------------------------------------------

/**
 * alza.cz/samsung-990-pro-2tb-d7375409.htm        → „Samsung 990 pro 2tb“
 * czc.cz/samsung-990-pro-2tb/338624/produkt       → „Samsung 990 pro 2tb“
 * tsbohemia.cz/samsung-990-pro-2tb-m-2_d341234.html → „Samsung 990 pro 2tb m 2“
 */
export function nameFromUrl(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  let best = null;
  let bestScore = 0;
  for (let seg of u.pathname.split('/')) {
    try {
      seg = decodeURIComponent(seg);
    } catch {
      // nechat jak je
    }
    seg = seg
      .replace(/\.(html?|php|aspx?)$/i, '')
      .replace(/[-_](d|p|dp|i|id|pd)?\d{4,}$/i, '') // ID produktu na konci
      .replace(/^\d{4,}[-_]/, '');
    const words = seg.split(/[-_+]+/).filter((w) => w && !/^\d{6,}$/.test(w));
    const letters = words.filter((w) => /\p{L}{2,}/u.test(w)).length;
    if (letters < 2) continue;
    const score = letters * 10 + words.length;
    if (score > bestScore) {
      bestScore = score;
      best = words.join(' ');
    }
  }
  if (!best) return null;
  return cleanText(best.charAt(0).toUpperCase() + best.slice(1));
}

// ---------------------------------------------------------------------------
// Kurzy ČNB
// ---------------------------------------------------------------------------

/** denni_kurz.txt → { EUR: 24.4, USD: 22.589, PHP: 0.35267, … } (Kč za 1 jednotku). */
export function parseCnbRates(text) {
  const rates = {};
  for (const line of String(text).split('\n')) {
    const p = line.trim().split('|');
    if (p.length !== 5 || !/^[A-Z]{3}$/.test(p[3])) continue;
    const qty = Number(p[2]);
    const rate = Number(p[4].replace(',', '.'));
    if (qty > 0 && rate > 0) rates[p[3]] = rate / qty;
  }
  return rates;
}

let ratesCache = null; // { at, rates } na isolate; ČNB vydává kurz jednou denně

export async function cnbRates(fetchFn = fetch, now = Date.now()) {
  if (ratesCache && now - ratesCache.at < 6 * 3600_000) return ratesCache.rates;
  try {
    const res = await fetchFn(CNB_URL, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) return ratesCache?.rates ?? null;
    const rates = parseCnbRates(await res.text());
    if (!Object.keys(rates).length) return ratesCache?.rates ?? null;
    ratesCache = { at: now, rates };
    return rates;
  } catch {
    return ratesCache?.rates ?? null;
  }
}

export function resetRatesCache() {
  ratesCache = null;
}

/** Cena v Kč, zaokrouhlená; null když měnu neznáme nebo kurz chybí. */
export function toCzk(price, rates) {
  if (!price || !(price.amount > 0)) return null;
  const cur = price.currency ?? 'CZK';
  if (cur === 'CZK') return Math.round(price.amount);
  const rate = rates?.[cur];
  return rate ? Math.round(price.amount * rate) : null;
}

// ---------------------------------------------------------------------------
// Stažení stránky
// ---------------------------------------------------------------------------

/** Adresa, kam smí server sáhnout: http(s), veřejné jméno, žádná IP ani localhost. */
export function fetchableUrl(raw) {
  const url = normalizeLink(raw);
  if (!url) return null;
  const host = new URL(url).hostname.toLowerCase();
  if (/^\d+(\.\d+){3}$/.test(host) || host.startsWith('[') || host.includes(':')) return null;
  if (/(^|\.)(localhost|local|internal|lan|home|arpa)$/.test(host)) return null;
  return url;
}

async function readCapped(res) {
  if (!res.body) return new Uint8Array(0);
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  while (size < MAX_BYTES) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.byteLength;
  }
  reader.cancel().catch(() => {});
  const all = new Uint8Array(Math.min(size, MAX_BYTES));
  let off = 0;
  for (const c of chunks) {
    const part = c.subarray(0, Math.min(c.byteLength, all.length - off));
    all.set(part, off);
    off += part.byteLength;
    if (off >= all.length) break;
  }
  return all;
}

/** Kódování z hlavičky nebo <meta charset>; starší české obchody jedou ve windows-1250. */
export function decodeHtml(bytes, contentType = '') {
  const head = new TextDecoder('latin1').decode(bytes.subarray(0, 4096));
  const label =
    contentType.match(/charset=["']?([\w-]+)/i)?.[1] ??
    head.match(/<meta[^>]+charset\s*=\s*["']?([\w-]+)/i)?.[1] ??
    'utf-8';
  try {
    return new TextDecoder(label.toLowerCase(), { fatal: false }).decode(bytes);
  } catch {
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  }
}

/**
 * Stáhne stránku produktu. Přesměrování sleduje ručně, aby každý skok prošel
 * stejnou kontrolou adresy. Vrací { html, status, url } nebo { error }.
 */
export async function fetchPage(url, fetchFn = fetch) {
  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    let res;
    try {
      res = await fetchFn(current, {
        redirect: 'manual',
        signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: {
          'User-Agent': UA,
          Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5',
          'Accept-Language': 'cs-CZ,cs;q=0.9,en;q=0.6',
        },
      });
    } catch (e) {
      return { error: e?.name === 'TimeoutError' ? 'timeout' : 'fetch_failed' };
    }
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      const next = fetchableUrl(new URL(res.headers.get('location'), current).toString());
      if (!next) return { error: 'bad_redirect' };
      current = next;
      continue;
    }
    const type = res.headers.get('content-type') ?? '';
    if (type && !/html|xml/i.test(type)) return { error: 'not_html', status: res.status };
    return { html: decodeHtml(await readCapped(res), type), status: res.status, url: current };
  }
  return { error: 'too_many_redirects' };
}

// ---------------------------------------------------------------------------
// Data ze záložky v prohlížeči
// ---------------------------------------------------------------------------

/** `found` od záložky: jen známá pole, texty oříznuté, cena číslo nebo text z ceníku. */
export function sanitizeFound(raw, host = '') {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rawName = typeof raw.name === 'string' ? cleanText(raw.name.slice(0, 1000), 1000) : null;
  const name = cleanText(stripSiteSuffix(rawName, host, { onlyKnownSite: true }));
  let price = null;
  const p = typeof raw.price === 'string' ? raw.price.slice(0, 100) : raw.price;
  const money = parseMoney(typeof p === 'string' && /^\d+(\.\d+)?$/.test(p.trim()) ? Number(p) : p);
  if (money && money.amount > 0) {
    price = {
      amount: money.amount,
      currency: currencyOf(typeof raw.currency === 'string' ? raw.currency.slice(0, 10) : '') ?? money.currency,
    };
  }
  return name || price ? { name, price } : null;
}
