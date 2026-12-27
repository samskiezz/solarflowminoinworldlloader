# SolarFlow Minion World Loader

**Version**: 2.4.0 · **Live site**: https://samskiezz.github.io/solarflowminoinworldlloader/

SolarFlow is a solar and battery compliance workspace for the Australian market, wrapped in a
"minion realm" simulation. It has two parts:

| Part | What it is | Runs on |
| --- | --- | --- |
| `docs/` | Static front end: dashboard, product catalogue, AS/NZS standards references, minion roster, 3D realm, simulations | GitHub Pages (or any static host) |
| `server.js` + `src/` | Optional Express API: users, per-user data, product search API, compliance screening, audit log, WebSocket updates | Node.js 18+ (PostgreSQL optional) |
| `server/vps-server.js` | Tiny file-backed persistence server for the realm state | Node.js 18+ |

## SolarFlow Realm – the game (new in 2.5.0, on your real business since 2.6.0, breeding minions and social media in 2.7.0, the complete business in 2.8.0, the engines in 2.9.0, the library in 2.10.0, Ultron and the big map in 2.11.0, the thousand-feature Programme in 2.12.0)

`docs/realm/index.html` is a 3D game, **Solarhaven**: a town where your solar crew live and work. You walk a
third-person character through it (W A S D, mouse-orbit camera, Space to jump, E to talk or enter), your
minions walk the streets on their own – to the Design Workshop, the Standards Library, the campfire, the
cafe, their bunks at the Guild Hall at night, and to the houses they are assigned to – and every house is a
real solar job that visibly builds up: a "SOLAR?" sign on the lot, plans, scaffolding, panels appearing on
the roof, an inverter and battery on the wall, then a green glow once it is commissioned. Day and night,
storms and heatwaves come from the simulated world clock. WoW-style `!`/`?` quest markers float over houses,
an objective tracker runs an in-world tutorial, and the window system (hotbar 1–9, hotkeys, draggable windows)
is the game's UI, as in a deep RPG.

The original realm is in it: the 24-minion roster (tiers, specialties, identicon portraits) lives in town, six as
your founding crew and the rest recruitable; the Minion Cognition Engine returns as an optional language-model
adapter (Settings › AI) that gives every minion a persona, memories and clause context; the Sims-style needs
widgets appear when you hover or click a minion.

Minions are aware: they face and greet you when you approach, talk to each other at the campfire from their
memories and the standards, shelter from storms and remark on jobs that need attention. Sound is synthesised in
the browser (off by default), touch controls appear on phones and tablets, graphics quality is adjustable, and
cloud save works through the API server's `/api/state` (Settings › Data).

Everything behind the windows is real work:

- **Real product data** – the Clean Energy Council approved module, inverter and battery lists
  (`docs/data/cec-products.json`, regenerated with `node scripts/import-cec-lists.js`).
- **Engineering with clause references** – string sizing (AS/NZS 5033 Voc correction, MPPT window, 1000 V
  domestic limit), voltage rise (AS/NZS 4777.1 2 %, AS/NZS 3008 mV/A·m), d.c. cable drop, battery location
  (AS/NZS 5139 restricted locations and clearances), STCs (zone × deeming × kW) and battery STCs,
  yield/NPV/IRR/LCOE, phase balance, inverter main-switch rule, export limits, roof layout.
- **Job pipeline** – nine stages with gates, checklists (52 items citing clauses), commissioning test
  sheet (13 tests), serial register, DNSP connection application, labels, proposal/quote with the STC
  discount, handover pack (owner's manual, maintenance schedule, warranty register) and a printable report.
- **A crew that behaves** – utility-AI needs with response curves, traits, skills with XP, a memory stream
  with retrieval and reflection, GOAP planning that turns into *suggestions*, a credit economy earned only
  from verified work, achievements and quests derived from real jobs. Talk to anyone (E) and they answer from
  their mood and memories.
- **Verifiable feature count** – every feature registers a self-test. `npm run features:realm` writes
  `docs/realm/FEATURES.md`; `npm run smoke:realm` runs all of them in Chromium (WebGL via SwiftShader) plus
  an end-to-end play-through; the in-app **System check** window does the same for players.

The game needs WebGL; without it the same windows still work as a workstation. Research notes behind the
design (standards, incentives, market, game-UI and agent-AI references) are in `docs/realm/RESEARCH.md`.

### Your real business in the game (2.6.0)

Read-only connectors for ServiceM8, Xero, Gmail, Google Drive, Google Calendar and a bank feed build one
cross-linked business model on your API server; the game loads it, turns every real site into a house in
the suburbs of Solarhaven, and the minions run 34 rules over it to find mistakes and improvements
(overdue invoices, sold work never scheduled, customers waiting on replies, installs without handover
packs, cash runway, labour share, lead-farm economics…). Findings become quests. Nothing is written
back and no customer data enters the repo or the public site. Setup, windows and the API are in
`docs/realm/BUSINESS.md`; `node scripts/business-snapshot.mjs` builds the model from exports without
the server (`--encrypt` seals it with a passphrase).

### Families, epochs and social media (2.7.0)

Minions carry digital DNA, make friends and rivals, pair up and have children who inherit genes, looks and
skills, grow up in town, become elders and are remembered at the memorial (Crew › Family). The company
climbs 24 real solar-business epochs. Facebook Pages and Instagram Business are read like the other
connectors: the crew finds unanswered enquiries, drafts posts from real installs and waits for your
approval before anything is published (Social, Shift+J).

### The complete business (2.8.0)

Every ServiceM8 job with its full record, every Xero invoice and bill down to the line item (classified
by what was sold or bought), the whole mailbox, every handover folder listed directly, the full bank
feed and the calendar from the first month. Finance › Invoices shows outstanding totals, product mix,
spend by supplier and invoiced by month; the per-item findings that would otherwise number in the
hundreds roll up so the queue stays readable.

### The engines (2.9.0)

The project's own engines – the six-tier regulatory hierarchy with auto-citation, the court-safe
framework with its five defensibility tests, the AS/NZS 5033:2021 check, the document and data
pipeline, the narrative engine and the 100-minion shift roster – are built into the running world as
tested modules (`docs/realm/js/domain/hierarchy.js`, `courtsafe.js`, `compliance.js`, `pipeline.js`,
`sim/narrative.js`, `sim/shifts.js`, `core/bridge.js`). The original standalone scripts stay in
`docs/*.js` for reference; the Realm versions are the ones that run.

| Window | Key | Shows |
|---|---|---|
| Compliance engine | Shift+R | ask any question: governing tier, Codex and DNSP evidence, court-safe answer, the five tests, disclaimer and audit trail; the six tiers and precedence; the AS/NZS 5033:2021 check on the current job; the tier validator; engine health, the honest function catalogue and minion capabilities |
| Chronicle | Shift+U | the stories the town tells, every minion's archetype, quests and journey, the conflicts and philosophical debates |
| Shift roster | Shift+V | who is on which shift and what they are doing, study tasks and work cycles, purses, the shop and purchases |

Every answer the engine gives is governed by the highest regulatory tier that applies, cites its
authority, is rewritten in court-safe language and must pass the personal, coroner, regulator, judge
and insurer tests; beyond the competency envelope it refuses with conservative guidance instead.

### Ultron and the big map (2.11.0)

Ultron leads the Workforce: a chief of staff, twelve managers from the named crew and a thousand
workers in teams. Every job task, business finding and book becomes a task that is researched,
executed, audited, reviewed and signed off, with hand-offs between teams and rework when an audit
fails (Ultron, Shift+P). The map grows to ±300 m with the Ultron Campus, the Old Town, the Industrial
Yard and solar farm, the Solar Park and civic corners, built from your own Jarvis model library
(Tripo and Kenney kits, compressed) with a physical sky, bloom and 700 instanced plants.

### Real models (2.10.0)

The town is built from CC0 model kits by Kenney (suburban and commercial buildings, cars, rigged mini
characters, nature), shipped with their licences under `docs/realm/assets/models/`. Houses, landmarks,
trees, cars and every minion are real textured models; minions play the kit's own animation clips and
wear a hard hat coloured by role. The procedural look remains as the instant first frame and the
fallback.

### The library (2.10.0)

The crew compile their own knowledge. `node scripts/knowledge-harvest.mjs --discover` sends the
librarians out: for every book on the shelf (`docs/data/knowledge-sources.json`) it searches the web,
fetches every public source (publisher pages, regulator advisories, CEC/SAA guidelines, CER rules, DNSP
connection standards, WHS codes), reads HTML and PDF, and compiles passages, clause references and
facts into `docs/data/knowledge/`. The Library window (Shift+X) shows coverage per book, searches by
words or clause, and logs what each minion has studied; the Compliance engine cites the passages with
their source; minions on shift read from it between jobs.

AS/NZS standards are sold by Standards Australia and their text is never scraped. Put the PDFs you hold
licences for in `data/knowledge/inbox/` and run the harvester with `--inbox`: every clause is indexed
into a private file on your machine (gitignored) that you import in Library › Harvest.

### The Programme (2.12.0)

The 1,000-item feature list lives in `docs/data/programme-list.txt`; `npm run programme` classifies every
item (`docs/data/programme.json`) and runs it through Ultron's workforce headless, writing
`docs/data/programme-state.json`. Inside the realm, **Alt+P** opens the Programme (progress by domain, every
item with its backing and evidence, the specifications the minions wrote), **Alt+R** the Registers (165 typed
registers with history, export and due alerts) and **Alt+O** the Policies (129 policies, 8 feature flags,
enforced in the shell). Status meanings, honestly: *live* = a named self-tested realm feature does it;
*register* = a typed register implements it; *policy* = a configurable, enforced setting; *specified* = the
static realm cannot run it (server, device or external system), so the minions research it against the
library and write a specification record for whoever builds it.

### The built-out programme (2.13.0)

2.13.0 merges the work from the nine programme branches and connects it to the running app:

- **In the realm** – new windows for the Notification Centre (**Alt+N**), Scheduling (**Alt+S**), Workflows
  (**Alt+W**), Research (**Alt+K**) and the Studio for search, dashboards, reports and exports (**Alt+U**);
  design, storage, electrification, tariff and economics calculators; accessibility helpers, offline queue
  and capture. An automation heartbeat (`core/automation.js`) sends what happens in the world to the
  notification centre and to published workflows by itself.
- **On the server** – `/api/v1/accounts` (register, sign in with lockout and authenticator codes, sessions,
  password reset, organisations and invitations, administration), `/api/v1/governance` (audit chain,
  breaches, privacy requests, exceptions, findings, controls, training, retention dry run, bill of
  materials, secret and personal-data scans), `/api/v1/reliability` (health, objectives, resources,
  backups, runbooks, jobs, error index), next to the documents and platform areas.
- **The record** – `docs/data/programme.json` now reads **609 live, 96 built, 160 registers, 58 policies,
  77 specified**. *Built* is a new, deliberately separate status: tested code with a limit stated in plain
  words (not connected to a route yet, needs the database, needs a program that is not installed, or has
  only been run against a stand-in for the outside service). The backing for each item is in
  `docs/data/manifests/built-2.13.json` and `tests/programme-backing.test.js` fails if a cited test
  disappears or a limited item is called live.

### Connected (2.14.0)

2.14.0 connects what 2.13.0 left as tested libraries, and gives the realm a way in:

- **Account window** – in the realm's menu next to Settings: register, sign in, profile (name, time zone,
  photo), the devices you are signed in on, your sign-in history, and for administrators the security
  events and service objectives. It talks to the server; with no server it says so.
- **Run it yourself** – `npm start`, then open `http://localhost:3000/realm/`. The realm finds the server
  it was served from, so the Account window and cloud save work without typing an address.
- **On the server** – passkeys, SAML, OpenID Connect, SCIM, API tokens and the rest of the accounts area
  are served; mail goes out over SMTP when `SMTP_*` is set; the governance area has two-person approvals,
  key rotation, encrypted evidence, residency, consents and release signing; scanned documents are read
  when `tesseract` is installed (the Docker image installs it).
- **The record** – **678 live, 27 built, 160 registers, 58 policies, 77 specified**.

To turn the optional parts on, set these in `.env` (see `.env.example`): `SMTP_HOST`, `SMTP_PORT`,
`SMTP_USER`, `SMTP_PASS`, `MAIL_FROM` for mail; `DATA_ENCRYPTION_KEY` for encrypted evidence and key
rotation; `AUDIT_FORWARD_TOKEN` and an approved forwarding address for audit forwarding. To sign a
release: `npm run release:keygen -- --out <a file outside this folder>`, then
`npm run release:sign -- --key <that file>`.

What is still not there, plainly: SAML and OpenID Connect have only met a local stand-in identity
provider; this copy is unsigned until you make a key; the PostgreSQL database is off; connectors to
outside services have only met local stand-ins; personal-data correction, deletion and retention
enforcement are tested but kept off the network until they are made safe for list-shaped storage; there
is no virus scanner or handwriting model on the server.

## What the data is (and is not)

- **Product catalogue** (`docs/cer-product-database.json`, 9,247 records) is a **simulated dataset**
  generated by `create-realistic-cer-db.js` so the UI has realistic volume to search and page through.
  It is *not* the Clean Energy Council approved products lists. The official lists are published by the
  [Clean Energy Council](https://www.cleanenergycouncil.org.au/industry-programs/products-program).
  The UI labels the dataset as simulated wherever it is shown.
- **AS/NZS standards** data (`docs/as-nzs-standards-scraped.json`, `docs/standards/*.json`) contains
  public summaries, scopes and section references only. The standards themselves are copyrighted and
  must be purchased from Standards Australia.
- **Minions, hive state, progress** (`docs/hive_state.json` and the files derived from it) are the
  simulation's own data.
- **Browser metrics** shown on the dashboard (health score, memory, latency) are measured in your browser.

## Quick start

### Static site only

```bash
git clone https://github.com/samskiezz/solarflowminoinworldlloader.git
cd solarflowminoinworldlloader
python3 -m http.server 8000      # or: npx http-server -p 8000
open http://localhost:8000/docs/
```

### API server

```bash
npm ci
cp .env.example .env             # set JWT_SECRET (32+ chars); DATABASE_URL is optional
npm start                        # http://localhost:3000  (serves docs/ and the API)
```

Without `DATABASE_URL` the server still serves the site, `/api/cer-products`, `/api/standards`,
`/api/compliance/check` and the shared `/api/state`. Users, audit log and backups need PostgreSQL.

### Docker

```bash
cp .env.example .env && echo "JWT_SECRET=$(openssl rand -hex 32)" >> .env
docker compose up --build        # API on :3000 + PostgreSQL
```

## Developer workflow

```bash
npm run lint        # eslint (server code)
npm run check       # syntax-check every JS file, validate every JSON file, verify local links in docs/
npm test            # node:test suite (security, standards, stores, API, VPS server)
npm run verify      # all of the above (same as CI)
npm run build:cer   # regenerate the simulated catalogue + summary (deterministic)
npm run build       # regenerate the hive-derived pages (status.html, roster.html, feeds)
```

CI (`.github/workflows/ci.yml`) runs lint, checks, tests, a server smoke test and a Docker build on
Node 18/20/22 for every push and pull request.

## API overview

| Method | Path | Auth | Notes |
| --- | --- | --- | --- |
| GET | `/health`, `/api/health` | – | `503 degraded` while a configured database is unreachable |
| GET | `/api/version` | – | |
| POST | `/api/auth/register`, `/api/auth/login` | – | rate limited, brute-force lockout |
| GET | `/api/auth/me` | user | |
| GET/POST | `/api/data/:key` | user | per-user JSON documents (PostgreSQL) |
| GET | `/api/state` | – | shared front-end state (file backed) |
| POST | `/api/state` | user* | *or `ALLOW_ANONYMOUS_STATE_WRITES=true` |
| GET | `/api/cer-products` | – | `q`, `category`, `manufacturer`, `verified`, `limit` (≤500), `offset` |
| GET | `/api/cer-products/summary`, `/api/cer-products/:id` | – | |
| POST | `/api/cer-products` | auditor/admin | |
| GET | `/api/standards` | – | bundled summaries; never fetches remotely |
| POST | `/api/standards/refresh` | admin | remote fetch only with `STANDARDS_REMOTE_FETCH=true` |
| POST | `/api/compliance/check` | user | `{ standard_code, installation_data }` → PASS / WARNING / FAIL / INCOMPLETE |
| GET | `/api/audit` | admin | |
| POST | `/api/backup` | admin | writes `DATA_DIR/backups/backup-*.json` |
| WS | `/` | – | `{type:"ping"}`, `{type:"subscribe",channels:[...]}` |

All configuration is documented in `.env.example` and read in `src/config.js`.

## Front-end architecture

Scripts on the dashboard load in this order (see `docs/index.html`):

1. `solarflow-config.js` – runtime config (VPS URL, polling intervals, feature flags)
2. Foundation: `storage-manager.js`, `event-manager.js`, `error-handler.js`, `security-utils.js`, `performance-monitor.js`
3. Core: `central-data-loader.js` (loads each data file once), `unified-credit-system.js`
4. `init-orchestrator.js` – initialises the above in dependency order and emits `solarflow-ready`
5. Persistence: `universal-bootloader.js`, `working-persistence.js`
6. Monitors: `real-vps-integration.js`, `real-health-monitor.js`, `real-neural-processor.js`, `real-compliance-engine.js`

The VPS backend is only contacted when `solarflow-config.js` resolves a URL the page is allowed to
call (an `http://` backend is never attempted from an `https://` page because the browser would
block it). Everything else works in "local mode".

## Deployment

- **GitHub Pages**: push to `main`; the site is served from `docs/`.
- **VPS**: `DOMAIN=example.com ADMIN_EMAIL=you@example.com ./deploy.sh` installs the systemd
  service (`systemd/solarflow-quantum.service`) behind nginx (`nginx/solarflow.conf`) with Let's Encrypt.
  See `DEPLOYMENT.md` for details.

## Repository layout

```
docs/                 static site (GitHub Pages root)
  standards/          public AS/NZS summaries used by the minion knowledge pages
  vendor/three/       pinned three.js build
server.js, src/       Express API server (config, logger, data stores, security, standards)
server/               VPS persistence server
scripts/              build pipeline (hive → pages/feeds), check-* scripts, scrapers
tests/                node:test suite
artifacts/            document pipeline outputs (JSON), kept for reference
apps/, genesis/       experimental Fastify/Next.js and Python prototypes (not part of the build)
```

## Changelog

See `CHANGELOG.md`. The 2.4.0 entry and `IMPROVEMENTS.md` list all 142 fixes made in the audit release.

## License

MIT – see `LICENSE`.
