# Buylist: co chci koupit, s prioritou a odkazy

Datum: 2026-12-06
Stav: v1 implementována 2026-12-06 (API `functions/api/buylist/`, schema `functions/_buylist.js`,
stránka `src/pages/BuylistPage.tsx`, testy `tests/buylist-api.test.mjs`), čeká na nasazení
Modul: „Buylist", `/private/buylist`, zatím jen admin

## Problém

Věci, které chci koupit, mám rozházené po záložkách v prohlížeči, košících v e-shopech
a v hlavě. Kabel nebo disk do homeserveru, UVB zářivka do terária, filament na 3D tisk.
Když pak objednávám, nevím, co z toho je důležité, co už nechci a kde jsem to viděl.

## Cíle

1. **Jedno místo** pro všechno, co chci koupit, na mobilu i na desktopu (data v D1, ne localStorage).
2. **Priorita 1–5** a podle ní řazení: nahoře to, co je potřeba nejdřív.
3. **Kategorie** (IT / homeserver, Terárium / gekoni, 3D tisk…) jako filtr. Jde je přidat,
   přejmenovat a smazat, protože seznam ještě není jasný.
4. **Odkazy** do obchodů (víc na položku, třeba na porovnání cen).
5. **Koupeno** jedním klikem: položka zmizí ze seznamu, ale zůstane v historii (a jde vrátit).

Ne-cíle (v1):

- Hlídání cen a dostupnosti v e-shopech (scraping).
- Sdílený seznam s dalšími lidmi.
- Rozpočet, měny, skutečně zaplacená cena. Cena je jen orientační odhad v Kč.

## Přístup

**Zatím jen pro mě**: `/private/buylist` a `/api/buylist` jsou v `ADMIN_PATHS` middlewaru,
stejně jako Servery. Data přesto od začátku nesou `owner_id`, takže z toho jde později udělat
modul pro další účty beze změny dat:

1. přesunout cesty z `ADMIN_PATHS` do `MODULE_PATHS` jako modul `buylist`,
2. přidat `buylist` do `MODULES` (`functions/_users.js`), `ModuleKey` (`src/lib/auth.ts`)
   a `MODULE_LABEL` (`UsersPage.tsx`),
3. dlaždici na `/private` dát `module: 'buylist'`.

API už teď všechno filtruje podle `data.user.id`, cizí položky ani kategorie nejde číst ani měnit.

## Data

Dvě tabulky v D1 (databáze `gekos`, jediný binding hubu). Schema si funkce zakládají samy
(`ensureBuylistSchema` ve `functions/_buylist.js`), referenční podoba `schema/buylist.sql`.

```
buy_categories                       buy_items
  id          INTEGER PK               id          INTEGER PK
  owner_id    INTEGER                  owner_id    INTEGER
  name        TEXT (unikátní           category_id INTEGER  → buy_categories.id, NULL = bez kategorie
              per vlastník, bez         name        TEXT
              ohledu na velikost)       priority    INTEGER 1–5, výchozí 3
  icon        TEXT (emoji)             price_czk   INTEGER, NULL = nevím
  created_at  TEXT                     links       TEXT  JSON pole URL, max 5
                                       note        TEXT
                                       status      'open' | 'bought'
                                       created_at, updated_at, bought_at  TEXT (ISO)
```

- **Kategorie jako tabulka, ne volný text**: přejmenování „IT / homeserver" na „Homelab"
  je jedna změna, ne přepis všech položek, a filtr nemá překlepy jako dvě různé kategorie.
- **Výchozí kategorie** se založí při prvním otevření (když uživatel nemá žádnou kategorii
  ani položku): 🖥️ IT / homeserver, 🦎 Terárium / gekoni, 🧵 3D tisk.
- **Smazání kategorie** položky nesmaže, přesune je do „Bez kategorie".
- **Priorita 1 = nejvyšší** (jako známky ve škole, „priorita jedna"). Popisky a barvy podle
  sémantiky identity: 1 Hned (malina, urgentní), 2 Brzy (meruňka), 3 Chci (akvamarín),
  4 Časem a 5 Nápad (neutrální).
- **Odkazy** jen `http(s)`. Bez schématu (`alza.cz/…`) se doplní `https://`, cokoli jiného
  (`javascript:`, `data:`) API odmítne, protože odkaz se renderuje jako `<a href>`.
  Na stránce se ukazuje doména (`alza.cz`), odkaz se otevírá v nové záložce s `noopener noreferrer`.
- **Koupeno** nastaví `status = 'bought'` a `bought_at`. Vrácení zpět je `status = 'open'`.
  Historie koupených se načítá jen posledních 200.

## API

Všechno JSON, přístup hlídá middleware (admin), vlastník je `data.user.id`.

| Metoda | Cesta | Co dělá |
|---|---|---|
| GET | `/api/buylist` | `{ categories, items }`: kategorie, všechny otevřené položky a posledních 200 koupených |
| POST | `/api/buylist` | nová položka `{ name, category_id?, priority?, price_czk?, links?, note? }` → 201 `{ item }` |
| PATCH | `/api/buylist?id=N` | změna libovolných polí včetně `status` → `{ item }` |
| DELETE | `/api/buylist?id=N` | smaže položku |
| POST | `/api/buylist/categories` | nová kategorie `{ name, icon? }` → 201 `{ category }` |
| PATCH | `/api/buylist/categories?id=N` | přejmenování, změna ikony |
| DELETE | `/api/buylist/categories?id=N` | smaže kategorii, její položky → bez kategorie |

Limity: název položky 120 znaků, poznámka 500, kategorie 40, ikona 16 (emoji se složenými
znaky), max 5 odkazů po 500 znacích, cena 0–10 000 000 Kč, max 50 kategorií.
Chyby jako kódy (`missing_name`, `invalid_priority`, `invalid_link`, `unknown_category`,
`category_exists`…), stránka je překládá do češtiny.

## Stránka `/private/buylist`

Stejné stavební kameny jako Zálivka (`TopBar`, `PageHeader`, `.hub-card`, `.hub-pill-*`).

```
┌ ← Zpět ─────────────────────────────────────────────────────────────────┐
│ 🛒  NÁKUPY                                                              │
│     Buylist                                                             │
│     Co chci koupit · priorita, kategorie, odkazy                        │
├─────────────────────────────────────────────────────────────────────────┤
│ [ 12 otevřených ] [ 3 hned / brzy ] [ ≈ 8 450 Kč ] [ 4 koupeno 30 dní ] │
├─────────────────────────────────────────────────────────────────────────┤
│ + Přidat  [Název……………] [Kategorie ▾] [1 2 3 4 5] [Kč] [Odkaz] [Přidat] │
├─────────────────────────────────────────────────────────────────────────┤
│ (Vše 12) (🖥️ IT / homeserver 5) (🦎 Terárium 4) (🧵 3D tisk 3)  [hledat]  │
│                                       řadit: [Priorita|Nejnovější|Cena] │
├─────────────────────────────────────────────────────────────────────────┤
│ ▌P1 HNED   NVMe 2 TB do Dellu        🖥️ IT    ≈ 3 200 Kč  alza.cz  ✓ ✎ 🗑 │
│ ▌P2 BRZY   UVB 5.0 zářivka           🦎 Ter.  ≈   650 Kč  ……       ✓ ✎ 🗑 │
│ ▌P3 CHCI   PETG černý 1 kg           🧵 3D    ≈   500 Kč           ✓ ✎ 🗑 │
├─────────────────────────────────────────────────────────────────────────┤
│ ▸ Koupeno (4)                                                           │
│ ▸ Kategorie (přidat, přejmenovat, smazat)                               │
└─────────────────────────────────────────────────────────────────────────┘
```

- **Přidání** je pořád rozbalené v jedné řadě (jako v Zálivce). Priorita výchozí 3,
  kategorie předvyplněná podle aktivního filtru. Poznámka a další odkazy se doplní úpravou.
- **Seznam** jako řádky, ne mřížka: na buylist se kouká shora dolů. Levý okraj karty
  barvou priority (`.hub-edge-*`). Řazení: priorita (pak nejstarší dřív, ať nic neleží
  věčně), nejnovější, nebo cena.
- **Upravit** rozbalí formulář přímo v řádku: všechna pole, odkazy po řádcích, poznámka.
- **Smazat** se ptá (`confirm`), protože na rozdíl od Koupeno nejde vrátit.
- **Dlaždice** na `/private` v hlavní mřížce (jen admin), s pilulkou počtu položek priority 1.

## Doplnění z odkazu (2026-12-06)

Vložený odkaz do obchodu doplní název a cenu. Dvě cesty, obě přes
`POST /api/buylist/preview { url, found? }` (`functions/_buylist_preview.js`), nic se neukládá,
jen předvyplní formulář:

1. **Server stránku stáhne** (vlastní UA, 8 s, max 3 MB, přesměrování ručně a každý skok
   znovu přes kontrolu adresy: žádné IP, localhost ani `.local`). Z HTML v pořadí: JSON-LD
   `Product` (i v `@graph`, `AggregateOffer`), meta `product:price:amount`, microdata
   `itemprop="price"`, Amazon (`#productTitle`, blok `corePrice`), `og:title` / `<title>`
   bez jména obchodu. Kódování z hlavičky nebo `<meta charset>` (windows-1250).
2. **Záložka „Do Buylistu"** (bookmarklet na stránce v sekci Přidávání z e-shopu) přečte stejné
   zdroje přímo v prohlížeči a otevře `/private/buylist?add={url,name,price,currency}`. Pro
   obchody, které robota nepustí. Server data jen vyčistí (`found`), stránku znovu nestahuje.

Když obchod robota odmítne (403/429/503, stránka DataDome nebo Cloudflare challenge), název se
odhadne ze slugu adresy (`alza.cz/samsung-990-pro-2tb-d7375409.htm` → „Samsung 990 pro 2tb"),
cena zůstane prázdná a stránka nabídne záložku. Ověřeno 2026-12-06 z domácí sítě: Prusa, Datart
a Amazon jdou, CZC a Mall (DataDome) a TS Bohemia (Cloudflare) ne, Alza z workerd ano, z curl/node ne.
Jak se chová fetch z Cloudflare Workers v produkci, je potřeba vyzkoušet.

Cizí měna se přepočte denním kurzem ČNB (`denni_kurz.txt`, cache 6 h na isolate); bez kurzu
zůstane cena prázdná a stránka ukáže původní částku. Pole doplněná hledáním přepíše další
hledání (i na prázdno), ručně napsaná ne. V úpravě položky tlačítko „Načíst z odkazu" obnoví
cenu z prvního odkazu (název jen když chybí).

## Testy

`tests/buylist-api.test.mjs` proti `node:sqlite` s D1 shimem (`npm test`):
middleware pustí jen admina, výchozí kategorie, validace (priorita, odkazy, cizí kategorie),
oddělení dat dvou vlastníků, koupeno a vrácení, smazání kategorie.
`tests/buylist-preview.test.mjs` (bez sítě, podvržený `fetch`): parser HTML, ceny v různých
zápisech, slug z adresy, rozpoznání blokace, kurzy ČNB, kontrola adres a přesměrování, záložka.

## Možná později

- Modul pro další účty (postup výše).
- Víc cen u jedné položky (cena u každého odkazu) a porovnání obchodů.
- Sdílení položky jako „tip na dárek".
- Pořadí kategorií přetažením.
