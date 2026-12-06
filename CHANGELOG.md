# Changelog — mmaly.cz hub

## [buylist-z-odkazu] — 2026-12-06
### Přidáno
- Buylist: vložený odkaz doplní název a cenu. `POST /api/buylist/preview` stránku stáhne a přečte JSON-LD Product, meta ceny, microdata, Amazon a title; cizí měnu přepočte denním kurzem ČNB
- Obchod, který robota nepustí (DataDome, Cloudflare challenge): název odhadnutý z adresy a nabídka záložky
- Záložka „Do Buylistu“ (bookmarklet): přečte produkt přímo v prohlížeči a otevře Buylist s předvyplněným formulářem (`?add=`)
- V úpravě položky tlačítko „Načíst z odkazu“ (aktuální cena z prvního odkazu)
- Testy `tests/buylist-preview.test.mjs`

## [buylist] — 2026-12-06
### Přidáno
- Modul **Buylist** (`/private/buylist`, zatím jen admin): co chci koupit, s prioritou 1–5 (1 = hned), kategoriemi a odkazy do obchodů. Návrh `docs/superpowers/specs/2026-12-06-buylist-design.md`
- API `/api/buylist` (položky, Koupeno a vrácení) a `/api/buylist/categories`; tabulky `buy_items` a `buy_categories` si funkce zakládají samy, data per `owner_id`
- Odkazy jen http(s), bez schématu se doplní `https://`
- Cena bere i oddělovače tisíců a měnu (`1 200`, `1.200`, `1200 Kč`, `1200,-`); dvojitý Enter ve formuláři nezaloží položku dvakrát
- Výchozí kategorie IT / homeserver, Terárium / gekoni, 3D tisk; smazaná kategorie nechá položky bez kategorie
- Dlaždice Buylist na `/private` s pilulkou počtu položek priority 1, nová třída `.hub-filter` v `theme.css`
- Testy `tests/buylist-api.test.mjs`

## [servery] — 2026-11-29
### Přidáno
- Modul **Servery** (`/private/servery`, jen admin): stav domácích serverů na jednom místě, fáze 1 z návrhu `docs/superpowers/specs/2026-11-29-homeserver-admin-design.md`
- `agent/hub-agent.py` + `agent/install.sh`: agent (Python, jen standardní knihovna) jednou za 5 min pošle stav stroje (systemd, Docker, HTTP/DNS kontroly, apt, jádro, filesystémy, SMART, Proxmox VM/úložiště/LVM-thin/ZFS/zálohy, NVMe a chyby PCIe, Nextcloud)
- `POST /api/servery/report` s Bearer tokenem stroje (v D1 jen SHA-256), kontrola tvaru reportu, rate limit
- Pravidla varování v `functions/_homeserver.js` (prahy se mění deployem hubu), pohled zvenku na veřejné adresy
- Správa strojů z webu: přidat stroj, nový token, vyřadit
- Dlaždice Servery na `/private` s pilulkou stavu, nové třídy `.hub-dot-*` a `.hub-meter` v `theme.css`

## [react-port] — 2026-05-11
### Přidáno
- Plný port na **React + Vite + TypeScript + Tailwind 4 + Framer Motion** podle Figma „Enhanced Landing Page Design"
- Nová HomePage — animované gradient orby, parallax scroll, glassmorphism karty, tech ikony (Linux/CLI/Cloud/Code)
- Nová LoginPage — shield ikona, tabs Heslo/Pozvánka, eye toggle, animovaný spinner, napojeno na původní `/api/login`
- Nová PrivatePage — sticky nav, hero s orbem, full-width projekt karty, admin link pouze pro admina
- Nová InvitesPage v novém designu — tabulka kódů, copy-to-clipboard, animovaný success banner, mazání s confirmem
- Vite SPA build do `dist/`, SPA fallback v `public/_redirects`
- React Router 7 routy: `/`, `/login`, `/private`, `/private/invites`
- Klientský auth helper `src/lib/auth.ts` (getCookie/isAuthed/isAdmin/logout)

### Změněno
- `wrangler.toml`: `pages_build_output_dir = "dist"` (Vite build output)
- `functions/_middleware.js`: redirect `/login.html` → `/login` (React Router routa)
- README přepsán pro nový stack

### Odstraněno
- `index.html` (vanilla landing), `login.html`, `private/index.html`, `private/invites.html`
- `css/style.css`, `js/main.js`, `js/login.js`, `assets/` (přesunuto do `public/`)

### Pozn.
- Cloudflare Pages dashboard musí mít nastaveno: Build command `npm run build`, Output `dist`, `NODE_VERSION=20`
- `private/polymarket.html` zůstává jako stará HTML stránka — port do React v dalším PR

---

## [invites] — 2026-05-06
### Přidáno
- Multi-user invite kód systém — tab Heslo / Pozvánka na login stránce
- `/api/invite` endpoint — CRUD pro správu kódů (GET/POST/DELETE, chráněno admin heslem)
- `/private/invites.html` — admin stránka pro správu pozvánek
- Cloudflare KV binding `INVITES` pro ukládání invite kódů
- Admin-only přístup ke správě pozvánek — `hub_admin` cookie odděluje admina od invite uživatelů
- Karta "Správa pozvánek" viditelná pouze pro admina

### Opraveno
- Logout nyní maže i `hub_admin` a `hub_admin_ui` cookies

---

## [initial] — dříve
### Přidáno
- Veřejné appky — karta Ultimate Video Downloader s download tlačítky (Windows EXE, macOS DMG)
- Privátní sekce chráněná heslem (`HUB_PASSWORD` secret)
- Login stránka s přesměrováním
- Middleware ochrana `/private/*` routes
- Cloudflare Pages deployment
