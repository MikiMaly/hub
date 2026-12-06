/**
 * POST /api/buylist/preview  { url, found? } → název a cena pro formulář Buylistu
 *
 * Bez `found` si server stránku stáhne sám. `found` posílá záložka „Do Buylistu",
 * která data přečetla přímo v prohlížeči (obchody, které roboty nepustí).
 * Nic neukládá, jen předvyplní formulář; přidat musí člověk.
 *
 * Odpověď: { link, host, name, price_czk, price: { amount, currency } | null,
 *            source: 'page' | 'browser' | 'url' | null, blocked }
 * Přístup hlídá middleware (zatím jen admin). Logika ve functions/_buylist_preview.js.
 */
import { begin, json, normalizeLink, readBody } from '../../_buylist.js';
import {
  cnbRates, extractProduct, fetchPage, fetchableUrl, looksBlocked, nameFromUrl, sanitizeFound, toCzk,
} from '../../_buylist_preview.js';

export async function onRequestPost({ request, env, data }) {
  const { error } = await begin(env, data);
  if (error) return error;
  const body = await readBody(request);
  if (!body) return json({ error: 'bad_request' }, 400);

  const link = normalizeLink(body.url);
  if (!link) return json({ error: 'invalid_link' }, 400);
  const host = new URL(link).hostname.replace(/^www\./, '');

  let name = null;
  let price = null;
  let source = null;
  let blocked = false;

  const found = sanitizeFound(body.found, host);
  if (found) {
    ({ name, price } = found);
    source = 'browser';
  } else {
    const target = fetchableUrl(link);
    const page = target ? await fetchPage(target) : { error: 'bad_url' };
    if (page.html !== undefined && !looksBlocked(page.status, page.html)) {
      if (page.status < 400) {
        ({ name, price } = extractProduct(page.html, page.url));
        if (name || price) source = 'page';
      }
    } else if (page.html !== undefined) {
      blocked = true;
    }
  }

  if (!name) {
    name = nameFromUrl(link);
    if (name && !source) source = 'url';
  }

  const needsRate = price && price.currency && price.currency !== 'CZK';
  const price_czk = toCzk(price, needsRate ? await cnbRates() : null);

  return json({ link, host, name, price_czk, price, source, blocked });
}
