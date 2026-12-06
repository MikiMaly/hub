// Modul Buylist: API proti skutečnému SQLite (node:sqlite) s D1 shimem.
// Spuštění: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeD1, req, body } from './_d1.mjs';

import * as mw from '../functions/_middleware.js';
import * as itemsApi from '../functions/api/buylist/index.js';
import * as catsApi from '../functions/api/buylist/categories.js';
import { normalizeLink } from '../functions/_buylist.js';

const { DB } = makeD1();
const env = { DB, HUB_PASSWORD: 'test' };
const admin = { user: { id: 1, role: 'admin', modules: [] } };
const other = { user: { id: 2, role: 'admin', modules: [] } };

const send = (method, url, payload) =>
  req(url, { method, headers: { 'Content-Type': 'application/json' }, body: payload === undefined ? undefined : JSON.stringify(payload) });

const list = async (data = admin) => body(await itemsApi.onRequestGet({ request: req('/api/buylist'), env, data }));
const add = async (payload, data = admin) => body(await itemsApi.onRequestPost({ request: send('POST', '/api/buylist', payload), env, data }));
const patch = async (id, payload, data = admin) =>
  body(await itemsApi.onRequestPatch({ request: send('PATCH', `/api/buylist?id=${id}`, payload), env, data }));
const del = async (id, data = admin) => body(await itemsApi.onRequestDelete({ request: req(`/api/buylist?id=${id}`, { method: 'DELETE' }), env, data }));
const addCat = async (payload, data = admin) =>
  body(await catsApi.onRequestPost({ request: send('POST', '/api/buylist/categories', payload), env, data }));
const patchCat = async (id, payload, data = admin) =>
  body(await catsApi.onRequestPatch({ request: send('PATCH', `/api/buylist/categories?id=${id}`, payload), env, data }));
const delCat = async (id, data = admin) =>
  body(await catsApi.onRequestDelete({ request: req(`/api/buylist/categories?id=${id}`, { method: 'DELETE' }), env, data }));

test('middleware: bez session 403, stránka bez session na login', async () => {
  const next = () => new Response('next');
  for (const p of ['/api/buylist', '/api/buylist/categories', '/api//buylist']) {
    const r = await mw.onRequest({ request: req(p), env, next, data: {} });
    assert.equal(r.status, 403, p);
  }
  const r = await mw.onRequest({ request: req('/private/buylist'), env, next, data: {} });
  assert.equal(r.status, 302);
  assert.match(r.headers.get('Location'), /\/login\?from=/);
});

test('handler bez uživatele odmítne (pojistka za middlewarem)', async () => {
  const r = await list({});
  assert.equal(r.status, 403);
});

test('první GET založí výchozí kategorie, druhý je nezdvojí', async () => {
  let r = await list();
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.categories.map((c) => c.name), ['IT / homeserver', 'Terárium / gekoni', '3D tisk']);
  assert.deepEqual(r.json.items, []);
  r = await list();
  assert.equal(r.json.categories.length, 3);
});

let it, ter;
test('přidání položky: výchozí priorita 3, odkazy normalizované', async () => {
  const cats = (await list()).json.categories;
  [it, ter] = cats;
  const r = await add({
    name: '  NVMe 2 TB  ',
    category_id: it.id,
    priority: 1,
    price_czk: '3199.6',
    links: ['alza.cz/nvme', 'https://www.czc.cz/x', 'alza.cz/nvme', ''],
  });
  assert.equal(r.status, 201);
  assert.equal(r.json.item.name, 'NVMe 2 TB');
  assert.equal(r.json.item.priority, 1);
  assert.equal(r.json.item.price_czk, 3200);
  assert.deepEqual(r.json.item.links, ['https://alza.cz/nvme', 'https://www.czc.cz/x']);
  assert.equal(r.json.item.status, 'open');

  const r2 = await add({ name: 'UVB zářivka', category_id: ter.id });
  assert.equal(r2.json.item.priority, 3);
  assert.equal(r2.json.item.price_czk, null);
  assert.deepEqual(r2.json.item.links, []);
});

test('souhrn pro dlaždici: otevřené a priorita 1', async () => {
  const r = await body(await itemsApi.onRequestGet({ request: req('/api/buylist?summary=1'), env, data: admin }));
  assert.deepEqual(r.json, { open: 2, urgent: 1 });
});

test('validace položky', async () => {
  const cases = [
    [{}, 'missing_name'],
    [{ name: '   ' }, 'missing_name'],
    [{ name: 'x'.repeat(121) }, 'name_too_long'],
    [{ name: 'a', priority: 0 }, 'invalid_priority'],
    [{ name: 'a', priority: 6 }, 'invalid_priority'],
    [{ name: 'a', priority: 2.5 }, 'invalid_priority'],
    [{ name: 'a', price_czk: -1 }, 'invalid_price'],
    [{ name: 'a', price_czk: 'hodně' }, 'invalid_price'],
    [{ name: 'a', links: ['javascript:alert(1)'] }, 'invalid_link'],
    [{ name: 'a', links: ['data:text/html,<b>x</b>'] }, 'invalid_link'],
    [{ name: 'a', links: ['https://alza.cz@zly.example/'] }, 'invalid_link'],
    [{ name: 'a', links: ['ftp://alza.cz/x'] }, 'invalid_link'],
    [{ name: 'a', links: ['a.cz/1', 'a.cz/2', 'a.cz/3', 'a.cz/4', 'a.cz/5', 'a.cz/6'] }, 'too_many_links'],
    [{ name: 'a', note: 'x'.repeat(501) }, 'note_too_long'],
    [{ name: 'a', category_id: 9999 }, 'unknown_category'],
  ];
  for (const [payload, code] of cases) {
    const r = await add(payload);
    assert.equal(r.status, 400, JSON.stringify(payload));
    assert.equal(r.json.error, code, JSON.stringify(payload));
  }
  const bad = await itemsApi.onRequestPost({ request: req('/api/buylist', { method: 'POST', body: 'nejson' }), env, data: admin });
  assert.equal(bad.status, 400);
});

test('normalizeLink', () => {
  assert.equal(normalizeLink('alza.cz'), 'https://alza.cz/');
  assert.equal(normalizeLink('http://shop.example/a?b=1'), 'http://shop.example/a?b=1');
  assert.equal(normalizeLink('JavaScript:alert(1)'), null);
  assert.equal(normalizeLink('localhost'), null);
  assert.equal(normalizeLink(42), null);
});

test('úprava: jen poslaná pole, null maže, koupeno a vrácení', async () => {
  const { items } = (await list()).json;
  const nvme = items.find((i) => i.name === 'NVMe 2 TB');

  let r = await patch(nvme.id, { note: 'do Dellu, místo SN770', price_czk: null });
  assert.equal(r.status, 200);
  assert.equal(r.json.item.note, 'do Dellu, místo SN770');
  assert.equal(r.json.item.price_czk, null);
  assert.equal(r.json.item.priority, 1, 'priorita beze změny');
  assert.equal(r.json.item.links.length, 2, 'odkazy beze změny');

  r = await patch(nvme.id, { status: 'bought' });
  assert.equal(r.json.item.status, 'bought');
  assert.ok(r.json.item.bought_at);

  r = await patch(nvme.id, { status: 'open' });
  assert.equal(r.json.item.status, 'open');
  assert.equal(r.json.item.bought_at, null);

  assert.equal((await patch(nvme.id, { status: 'smazano' })).json.error, 'invalid_status');
  assert.equal((await patch(nvme.id, { name: '' })).json.error, 'missing_name');
  assert.equal((await patch(nvme.id, { category_id: null })).json.item.category_id, null);
  assert.equal((await patch(99999, { name: 'x' })).status, 404);
  const noId = await itemsApi.onRequestPatch({ request: send('PATCH', '/api/buylist', { name: 'x' }), env, data: admin });
  assert.equal(noId.status, 400);
});

test('data dvou vlastníků jsou oddělená', async () => {
  const mine = (await list()).json;
  const theirs = (await list(other)).json;
  assert.equal(theirs.items.length, 0, 'cizí položky nevidí');
  assert.equal(theirs.categories.length, 3, 'má vlastní výchozí kategorie');
  assert.ok(theirs.categories.every((c) => !mine.categories.some((m) => m.id === c.id)));

  const item = mine.items[0];
  assert.equal((await patch(item.id, { name: 'cizí' }, other)).status, 404);
  assert.equal((await del(item.id, other)).status, 404);
  assert.equal((await add({ name: 'x', category_id: it.id }, other)).json.error, 'unknown_category');
  assert.equal((await patchCat(it.id, { name: 'x' }, other)).status, 404);
  assert.equal((await delCat(it.id, other)).status, 404);
  assert.equal((await list()).json.items.find((i) => i.id === item.id).name, item.name);
});

test('kategorie: přidání, duplicita bez ohledu na velikost, přejmenování', async () => {
  let r = await addCat({ name: 'Kolo', icon: '🚲' });
  assert.equal(r.status, 201);
  assert.equal(r.json.category.icon, '🚲');
  const kolo = r.json.category;

  assert.equal((await addCat({ name: 'kolo' })).status, 409);
  assert.equal((await addCat({ name: '' })).json.error, 'missing_name');
  assert.equal((await addCat({ name: 'x'.repeat(41) })).json.error, 'name_too_long');

  r = await patchCat(kolo.id, { name: 'Kolo a outdoor', icon: null });
  assert.equal(r.json.category.name, 'Kolo a outdoor');
  assert.equal(r.json.category.icon, null);
  assert.equal((await patchCat(kolo.id, { name: '3d TISK' })).status, 409);
  assert.equal((await patchCat(kolo.id, {})).json.error, 'nothing_to_change');
});

test('smazání kategorie nechá položky bez kategorie', async () => {
  const before = (await list()).json.items.filter((i) => i.category_id === ter.id);
  assert.ok(before.length > 0);
  const r = await delCat(ter.id);
  assert.equal(r.status, 200);
  assert.equal(r.json.uncategorized, before.length);
  const after = (await list()).json;
  assert.ok(!after.categories.some((c) => c.id === ter.id));
  for (const b of before) assert.equal(after.items.find((i) => i.id === b.id).category_id, null);
});

test('smazání položky a výchozí kategorie se po smazání všech kategorií nevrací', async () => {
  const { items, categories } = (await list()).json;
  const r = await del(items[0].id);
  assert.equal(r.json.deleted, 1);
  assert.equal((await del(items[0].id)).status, 404);

  for (const c of categories) await delCat(c.id);
  const after = (await list()).json;
  assert.equal(after.categories.length, 0, 'má položky, takže se výchozí nezaloží znovu');
});
