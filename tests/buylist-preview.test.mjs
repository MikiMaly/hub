// Buylist: název a cena z odkazu (functions/_buylist_preview.js, POST /api/buylist/preview).
// Bez sítě: globalThis.fetch se podvrhne. Spuštění: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeD1, req, body } from './_d1.mjs';

import * as mw from '../functions/_middleware.js';
import * as previewApi from '../functions/api/buylist/preview.js';
import {
  CNB_URL, cnbRates, decodeHtml, extractProduct, fetchableUrl, looksBlocked, nameFromUrl, parseCnbRates,
  parseMoney, resetRatesCache, sanitizeFound, stripSiteSuffix, toCzk,
} from '../functions/_buylist_preview.js';

const { DB } = makeD1();
const env = { DB, HUB_PASSWORD: 'test' };
const admin = { user: { id: 1, role: 'admin', modules: [] } };

const CNB = `04.12.2026 #233
země|měna|množství|kód|kurz
EMU|euro|1|EUR|24,400
Filipíny|peso|100|PHP|35,267
USA|dolar|1|USD|22,589
`;

const html = (head, bodyHtml = '') => `<!doctype html><html><head>${head}</head><body>${bodyHtml}</body></html>`;
const ld = (obj) => `<script type="application/ld+json">${JSON.stringify(obj)}</script>`;

// Podvržená síť: adresa → Response (nebo funkce, která ji vrátí).
let pages = {};
let fetched = [];
globalThis.fetch = async (url) => {
  const u = String(url);
  fetched.push(u);
  if (u === CNB_URL) return new Response(CNB, { headers: { 'content-type': 'text/plain' } });
  const page = pages[u];
  if (!page) return new Response('not found', { status: 404, headers: { 'content-type': 'text/html' } });
  return typeof page === 'function' ? page() : page;
};
const htmlRes = (text, status = 200, headers = {}) =>
  new Response(text, { status, headers: { 'content-type': 'text/html; charset=utf-8', ...headers } });

const preview = async (payload) =>
  body(
    await previewApi.onRequestPost({
      request: req('/api/buylist/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }),
      env,
      data: admin,
    }),
  );

test('middleware: /api/buylist/preview jen pro admina', async () => {
  const next = () => new Response('next');
  const r = await mw.onRequest({ request: req('/api/buylist/preview', { method: 'POST' }), env, next, data: {} });
  assert.equal(r.status, 403);
});

test('parseMoney: české, německé i americké zápisy', () => {
  assert.deepEqual(parseMoney('10 610,95 Kč'), { amount: 10610.95, currency: 'CZK' });
  assert.deepEqual(parseMoney('€49,99'), { amount: 49.99, currency: 'EUR' });
  assert.deepEqual(parseMoney('1.299,00 €'), { amount: 1299, currency: 'EUR' });
  assert.deepEqual(parseMoney('$1,299.00'), { amount: 1299, currency: 'USD' });
  assert.deepEqual(parseMoney('1.299'), { amount: 1299, currency: null });
  assert.deepEqual(parseMoney('12,5 zł'), { amount: 12.5, currency: 'PLN' });
  assert.equal(parseMoney('zdarma'), null);
});

test('extractProduct: JSON-LD Product s nabídkou (Prusa, Datart)', () => {
  const page = html(
    ld({ '@context': 'https://schema.org', '@type': 'Product', name: 'Prusa CORE One+ &amp; INDX',
      offers: [{ '@type': 'Offer', price: '53990.000000', priceCurrency: 'CZK' }] }) +
      '<meta property="og:title" content="Něco jiného | Prusa">',
  );
  assert.deepEqual(extractProduct(page, 'https://www.prusa3d.com/cs/produkt/x/'), {
    name: 'Prusa CORE One+ & INDX',
    price: { amount: 53990, currency: 'CZK' },
  });

  // @graph, AggregateOffer a pole typů
  const graph = html(ld({ '@graph': [{ '@type': 'WebPage' }, { '@type': ['Product', 'Thing'], name: 'UVB 5.0',
    offers: { '@type': 'AggregateOffer', lowPrice: 649, priceCurrency: 'CZK' } }] }));
  assert.deepEqual(extractProduct(graph, 'https://shop.cz/uvb'), { name: 'UVB 5.0', price: { amount: 649, currency: 'CZK' } });
});

test('extractProduct: bez JSON-LD meta ceny, microdata a title bez obchodu', () => {
  const meta = html(
    '<meta content="PETG černý 1 kg | Filament-PM" property="og:title">' +
      '<meta property="product:price:amount" content="499.00"><meta property="product:price:currency" content="CZK">',
  );
  assert.deepEqual(extractProduct(meta, 'https://www.filament-pm.cz/petg'), {
    name: 'PETG černý 1 kg',
    price: { amount: 499, currency: 'CZK' },
  });

  const micro = html('<title>Termostat - Biotop</title>', '<span itemprop="price" content="1290">1 290 Kč</span>');
  assert.deepEqual(extractProduct(micro, 'https://biotop.cz/termostat'), { name: 'Termostat', price: { amount: 1290, currency: null } });

  const amazon = html(
    '<title>Amazon.de</title>',
    '<span id="productTitle" class="a-size-large"> Samsung 990 PRO 2 TB, PCIe 4.0, M.2 </span>' +
      '<span class="a-offscreen">1,00 €</span><div id="corePrice_desktop"><span class="a-offscreen">179,99 €</span></div>',
  );
  assert.deepEqual(extractProduct(amazon, 'https://www.amazon.de/dp/B0B'), {
    name: 'Samsung 990 PRO 2 TB',
    price: { amount: 179.99, currency: 'EUR' },
  });
});

test('stripSiteSuffix: obchod na konci, na začátku, uprostřed', () => {
  assert.equal(stripSiteSuffix('Kabel | Robimaus - chovatelské potřeby', 'www.robimaus.cz'), 'Kabel');
  assert.equal(stripSiteSuffix('Alza.cz - Kabel USB-C', 'alza.cz'), 'Kabel USB-C');
  assert.equal(stripSiteSuffix('Filament - černý | Obchod', 'shop.cz'), 'Filament - černý');
  // ze záložky se bez jména obchodu nic neřeže
  assert.equal(stripSiteSuffix('Filament - černý', 'shop.cz', { onlyKnownSite: true }), 'Filament - černý');
});

test('nameFromUrl: slug z adres velkých obchodů', () => {
  assert.equal(nameFromUrl('https://www.alza.cz/samsung-990-pro-2tb-d7375409.htm'), 'Samsung 990 pro 2tb');
  assert.equal(nameFromUrl('https://www.czc.cz/samsung-990-pro-2tb/338624/produkt'), 'Samsung 990 pro 2tb');
  assert.equal(nameFromUrl('https://www.tsbohemia.cz/samsung-990-pro-2tb_d341234.html'), 'Samsung 990 pro 2tb');
  assert.equal(nameFromUrl('https://www.mall.cz/ssd-disky/samsung-990-pro-2tb-100066398813'), 'Samsung 990 pro 2tb');
  assert.equal(nameFromUrl('https://www.aliexpress.com/item/1005006129366385.html'), null);
});

test('looksBlocked: challenge stránky ano, běžná stránka s Cloudflare skriptem ne', () => {
  assert.equal(looksBlocked(403, ''), true);
  assert.equal(looksBlocked(200, "<script>window._cf_chl_opt={cvId:'3'}</script>"), true);
  assert.equal(looksBlocked(200, "<script>var dd={'host':'geo.captcha-delivery.com'}</script>"), true);
  assert.equal(looksBlocked(200, '<script src="/cdn-cgi/challenge-platform/scripts/jsd/main.js"></script>'), false);
});

test('kurzy ČNB: množství 100, přepočet a cache', async () => {
  const rates = parseCnbRates(CNB);
  assert.equal(rates.EUR, 24.4);
  assert.ok(Math.abs(rates.PHP - 0.35267) < 1e-9);
  assert.equal(toCzk({ amount: 49.99, currency: 'EUR' }, rates), 1220);
  assert.equal(toCzk({ amount: 100, currency: 'XYZ' }, rates), null);
  assert.equal(toCzk({ amount: 1299.4, currency: null }, null), 1299);

  resetRatesCache();
  fetched = [];
  await cnbRates(fetch, 1000);
  await cnbRates(fetch, 2000);
  assert.equal(fetched.length, 1);
});

test('fetchableUrl: jen veřejná jména, žádné IP ani localhost', () => {
  assert.equal(fetchableUrl('alza.cz/x'), 'https://alza.cz/x');
  for (const bad of ['http://127.0.0.1/', 'http://0x7f.0.0.1/', 'http://[::1]/', 'http://router.local/', 'javascript:alert(1)', 'ftp://a.cz/']) {
    assert.equal(fetchableUrl(bad), null, bad);
  }
});

test('decodeHtml: windows-1250 z hlavičky i z <meta charset>', () => {
  const bytes = new Uint8Array([0x9e, 0x6c, 0x75, 0x9d, 0x6f, 0x75, 0xe8, 0x6b, 0xfd]); // žluťoučký
  assert.equal(decodeHtml(bytes, 'text/html; charset=windows-1250'), 'žluťoučký');
  const withMeta = new Uint8Array([...new TextEncoder().encode('<meta charset="windows-1250">'), ...bytes]);
  assert.match(decodeHtml(withMeta, 'text/html'), /žluťoučký$/);
});

test('sanitizeFound: ze záložky jen známá pole, cena z textu', () => {
  assert.deepEqual(sanitizeFound({ name: '  Kabel  | Alza.cz ', price: '1 299,- Kč', evil: '<x>' }, 'alza.cz'), {
    name: 'Kabel',
    price: { amount: 1299, currency: 'CZK' },
  });
  assert.deepEqual(sanitizeFound({ name: 'X', price: '19.99', currency: 'EUR' }), { name: 'X', price: { amount: 19.99, currency: 'EUR' } });
  assert.equal(sanitizeFound('text'), null);
  assert.equal(sanitizeFound({}), null);
});

test('API: stránka s produktem → název a cena', async () => {
  pages = {
    'https://www.datart.cz/ssd.html': htmlRes(
      html(ld({ '@type': 'Product', name: 'SSD Patriot P320 512GB', offers: { price: 2179, priceCurrency: 'CZK' } })),
    ),
  };
  const r = await preview({ url: 'www.datart.cz/ssd.html' });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, {
    link: 'https://www.datart.cz/ssd.html',
    host: 'datart.cz',
    name: 'SSD Patriot P320 512GB',
    price_czk: 2179,
    price: { amount: 2179, currency: 'CZK' },
    source: 'page',
    blocked: false,
  });
});

test('API: cizí měna přes kurz ČNB, přesměrování se sleduje', async () => {
  resetRatesCache();
  pages = {
    'https://amzn.eu/d/abc': new Response(null, { status: 301, headers: { location: 'https://www.amazon.de/dp/B0B' } }),
    'https://www.amazon.de/dp/B0B': htmlRes(
      html('', '<span id="productTitle">Samsung 990 PRO 2 TB</span><div id="corePrice_desktop"><span class="a-offscreen">179,99 €</span></div>'),
    ),
  };
  const r = await preview({ url: 'https://amzn.eu/d/abc' });
  assert.equal(r.json.name, 'Samsung 990 PRO 2 TB');
  assert.equal(r.json.price_czk, 4392);
  assert.deepEqual(r.json.price, { amount: 179.99, currency: 'EUR' });
});

test('API: obchod robota nepustí → název z adresy, blocked', async () => {
  pages = {
    'https://www.alza.cz/samsung-990-pro-2tb-d7375409.htm': htmlRes('<title>Just a moment...</title>', 403),
  };
  const r = await preview({ url: 'https://www.alza.cz/samsung-990-pro-2tb-d7375409.htm' });
  assert.equal(r.json.name, 'Samsung 990 pro 2tb');
  assert.equal(r.json.price_czk, null);
  assert.equal(r.json.source, 'url');
  assert.equal(r.json.blocked, true);
});

test('API: přesměrování na interní adresu se nesleduje', async () => {
  fetched = [];
  pages = {
    'https://zkracovac.cz/x': new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:8080/admin' } }),
  };
  const r = await preview({ url: 'https://zkracovac.cz/x' });
  assert.equal(r.status, 200);
  assert.equal(r.json.source, null);
  assert.ok(!fetched.some((u) => u.includes('127.0.0.1')));
});

test('API: data ze záložky se nestahují znovu, jen vyčistí a přepočtou', async () => {
  fetched = [];
  resetRatesCache();
  const r = await preview({
    url: 'https://www.czc.cz/samsung-990-pro-2tb/338624/produkt',
    found: { name: 'Samsung 990 PRO 2TB | CZC.cz', price: '4 299 Kč' },
  });
  assert.equal(r.json.name, 'Samsung 990 PRO 2TB');
  assert.equal(r.json.price_czk, 4299);
  assert.equal(r.json.source, 'browser');
  assert.deepEqual(fetched, []); // ani stránka, ani kurz (cena je v Kč)
});

test('API: špatný odkaz 400', async () => {
  assert.equal((await preview({ url: 'javascript:alert(1)' })).status, 400);
  assert.equal((await preview({})).status, 400);
});
