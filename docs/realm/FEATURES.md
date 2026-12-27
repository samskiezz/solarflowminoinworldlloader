# SolarFlow Realm Workstation – feature ledger

Every feature listed here is a registered self-test (`FEATURES` export of its module). The count is produced by `npm run features:realm`,
verified in Node for the pure features and in Chromium (`npm run smoke:realm`, or the in-app **System check** window) for the DOM features.

| Metric | Value |
|---|---|
| Registered features | **1220** |
| Verified in Node (this run) | 792 passed, 0 failed |
| Browser-verified (DOM) features | 428 |
| Modules | 172 |
| Generated | 2026-12-27T22:34:59.019Z |

## By area

| Area | Features |
|---|---|
| Core shell | 204 |
| Solar engineering domain | 388 |
| Crew simulation | 125 |
| Shell | 86 |
| Windows (game UI) | 307 |
| 3D game world | 110 |

## business/bank (3)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `biz.bank.categorise` | Bank transactions categorise by payee with model-derived contractor and supplier rules | node + browser |
| 2 | `biz.bank.recurring` | Weekly fixed payments are detected and annualised; same-day repeats flagged as duplicates | node + browser |
| 3 | `biz.bank.balances` | Account balances, 30-day flows and days of cash | node + browser |

## business/calendar (3)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `biz.calendar.funnel` | Marketing funnel numbers parse out of meeting notes (spend, leads, pickup, close, CPA) | node + browser |
| 2 | `biz.calendar.recurring` | Recurring meetings expand into occurrences and report who never responds | node + browser |
| 3 | `biz.calendar.clashes` | Overlapping events are flagged as clashes | node + browser |

## business/crypto (3)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `biz.crypto.roundtrip` | A snapshot seals with AES-256-GCM under a PBKDF2 passphrase, gzipped, and opens again byte for byte | node + browser |
| 2 | `biz.crypto.wrongKey` | A wrong passphrase or a tampered envelope is refused, never half-decrypted | node + browser |
| 3 | `biz.crypto.passphrase` | Generated passphrases are five words and a number | node + browser |

## business/drive (3)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `biz.drive.checklist` | A handover pack is scored against the ten documents a compliant handover needs | node + browser |
| 2 | `biz.drive.match` | Packs match installed sites by customer name, tolerant of brackets and order | node + browser |
| 3 | `biz.drive.coverage` | Coverage: installed sites without a pack, duplicate and incomplete packs | node + browser |

## business/gmail (3)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `biz.gmail.thread` | A thread classifies, links to a job/site and knows whether the customer is waiting on a reply | node + browser |
| 2 | `biz.gmail.noise` | Notifications, marketing and supplier invoices never count as unanswered | node + browser |
| 3 | `biz.gmail.stats` | Inbox statistics: categories, waiting customers, median response time, leads, complaints | node + browser |

## business/insights (6)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `biz.insights.rules` | Thirty-plus rules cover finance, receivables, operations, customers, handover, calendar, market and people | node + browser |
| 2 | `biz.insights.run` | Running the rules on a model yields ranked findings with owners, impact, evidence, actions and links | node + browser |
| 3 | `biz.insights.summary` | Findings summarise into counts by severity/owner and a 0-100 health score | node + browser |
| 4 | `biz.insights.state` | Resolved and snoozed findings drop out until they expire | node + browser |
| 5 | `biz.insights.quest` | A finding converts into a quest with objectives and a credit reward scaled to its impact | node + browser |
| 6 | `biz.insights.robust` | A failing rule reports itself instead of breaking the run | node + browser |

## business/market (4)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `biz.market.incentives` | PV STCs and the federal battery discount price under editable assumptions | node + browser |
| 2 | `biz.market.benchmark` | Quotes benchmark against installed-price bands with a verdict | node + browser |
| 3 | `biz.market.funnel` | Lead-farm economics: sales per week, cost per sale, ROAS and break-even close rate | node + browser |
| 4 | `biz.market.watchlist` | A dated watchlist tells the crew what to re-verify and why | node + browser |

## business/model (5)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `biz.model.build` | The whole model builds from raw connector payloads with every source present | node + browser |
| 2 | `biz.model.linkInvoices` | Invoices link to jobs and sites by the SM8 reference; overdue amounts land on the site | node + browser |
| 3 | `biz.model.linkThreads` | Email threads attach to sites by customer email or address and count waiting customers | node + browser |
| 4 | `biz.model.insights` | The built model carries ranked findings and a health score | node + browser |
| 5 | `biz.model.digest` | Model digest is compact and non-identifying; isModel tells built models from raw payloads | node + browser |

## business/schema (9)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `biz.schema.address` | Australian addresses parse into street, suburb, state and postcode with a stable match key | node + browser |
| 2 | `biz.schema.description` | ServiceM8 job descriptions yield customer, contact, NMI, system and team fields | node + browser |
| 3 | `biz.schema.system` | System sizes derive from inverter, battery and panel strings | node + browser |
| 4 | `biz.schema.kind` | Internal tasks, site visits, sales and test jobs are told apart from real installs | node + browser |
| 5 | `biz.schema.partner` | Job titles map to the channel partner or retail | node + browser |
| 6 | `biz.schema.invoiceRef` | Xero invoice references link back to the ServiceM8 job and site | node + browser |
| 7 | `biz.schema.email` | Emails classify into legal, complaint, lead, quote, supplier, DNSP, finance, monitoring and noise | node + browser |
| 8 | `biz.schema.extract` | Job numbers and street addresses can be lifted out of free text | node + browser |
| 9 | `biz.schema.dates` | Day and business-day arithmetic | node + browser |

## business/servicem8 (6)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `biz.sm8.normalise` | A ServiceM8 job becomes a normalised job with customer, site, system, team and stage | node + browser |
| 2 | `biz.sm8.stages` | Status plus billing flags map to realm stages (quote, approval, install, claim, handover, complete, lost) | node + browser |
| 3 | `biz.sm8.sites` | Jobs at the same address collapse into one site that knows if it is installed | node + browser |
| 4 | `biz.sm8.summaries` | Job summaries supply invoice, payment, schedule and customer-response flags | node + browser |
| 5 | `biz.sm8.details` | A job known only from a summary is completed by its detail record (title, address, description, checklist) | node + browser |
| 6 | `biz.sm8.stats` | Job statistics: win rate, pipeline value, awaiting payment, installed base | node + browser |

## business/social (4)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `biz.social.import` | Facebook pages and Instagram accounts import into one feed of posts, comments and messages with engagement | node + browser |
| 2 | `biz.social.unanswered` | Unanswered questions and price enquiries in comments and messages are found and flagged as leads | node + browser |
| 3 | `biz.social.stats` | Cadence, engagement rate and best posting day/hour are measured from the history | node + browser |
| 4 | `biz.social.drafts` | Minions draft posts from recent installs (suburb and system, never the customer), the market and the season, plus suggested replies | node + browser |

## business/staff (2)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `biz.staff.accounts` | Contractor names parse out of Xero expense account names | node + browser |
| 2 | `biz.staff.merge` | Staff, contractor accounts, weekly bank payments and on-site mentions merge into one roster | node + browser |

## business/sync (7)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `biz.sync.shipped` | A sealed snapshot shipped with the site is probed, then unsealed with the passphrase into the model | node + browser |
| 2 | `biz.sync.import` | Importing a raw snapshot builds the model, caches it and reports a digest | node + browser |
| 3 | `biz.sync.server` | The model loads from /api/business/model with the cloud token, falling back when absent | node + browser |
| 4 | `biz.sync.state` | Resolving a finding pays its quest reward and hides it; snoozing hides it for a while | node + browser |
| 5 | `biz.sync.social` | Social drafts wait for approval, can be edited and dismissed, open enquiries are tracked, and publishing goes through the server only once approved | node + browser |
| 6 | `biz.sync.encrypted` | Encrypted snapshots import with a passphrase and export sealed; a wrong passphrase is refused | node + browser |
| 7 | `biz.sync.world` | Real site jobs mirror into the world as realm jobs with the right stage, tasks and business links | node + browser |

## business/xero (5)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `biz.xero.invoice` | Xero invoices normalise and link to the ServiceM8 job and site via the reference | node + browser |
| 2 | `biz.xero.kpis` | Finance KPIs: margins, monthly run-rate, runway, DSO, labour share, customer concentration | node + browser |
| 3 | `biz.xero.lines` | Invoice and bill line items are kept and classified (battery, solar, ev, labour), feeding product mix and supplier spend | node + browser |
| 4 | `biz.xero.bills` | Bills normalise with reimbursement detection | node + browser |
| 5 | `biz.xero.unreconciled` | Unreconciled bank entries normalise from the API shape and the table shape | node + browser |

## core/a11y (23)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `a11y.describeErrors` | Form errors become one spoken summary naming each field and its problem | node + browser |
| 2 | `a11y.describeSeries` | Chart descriptions state trend, extremes and average in words | node + browser |
| 3 | `a11y.statusGlyphs` | Every status kind has a glyph and a word so colour is never the only signal | node + browser |
| 4 | `a11y.captions` | Audio cues map to captions, cues round-trip through WebVTT with speakers | node + browser |
| 5 | `a11y.plainErrors` | Errors get a plain-language title, explanation and next step; unknown ones still get guidance | node + browser |
| 6 | `a11y.drafts` | Form drafts save, restore, expire after a week and clear | node + browser |
| 7 | `a11y.recoveryPlan` | Recovery offers only the methods the account has, in plain words, keyboard and screen-reader friendly | node + browser |
| 8 | `a11y.feedbackRegister` | Accessibility feedback is filed into the feedback register, tagged with kind and severity; empty reports are refused | node + browser |
| 9 | `a11y.directionSync` | Text direction follows the locale and the sync helper honours the OS reduced-motion preference once | node + browser |
| 10 | `a11y.keyboardAudit` | The keyboard audit flags clickable elements that cannot be reached or have no name; roving tabindex makes one tab stop with arrow movement | browser |
| 11 | `a11y.modality` | Keyboard use switches the body into visible-focus mode; pointer use switches it off | browser |
| 12 | `a11y.skipLinks` | Skip links are the first thing in the page and move focus to the workspace | browser |
| 13 | `a11y.modalDialog` | Dialogs get role, aria-modal and a labelled title; Tab is trapped, Escape closes, focus returns | browser |
| 14 | `a11y.formErrors` | Invalid fields get aria-invalid and a described error; the summary is announced in an alert region | browser |
| 15 | `a11y.tablesCharts` | Tables get captions, column scopes and keyboard-sortable headers; charts get a role and a spoken description | browser |
| 16 | `a11y.statusBadge` | Status badges carry a glyph and screen-reader text, not just a colour | browser |
| 17 | `a11y.reflow320` | At 320 px wide a window with a data table and form does not overflow horizontally | browser |
| 18 | `a11y.keyboardWindows` | Alt+Arrows move the focused window and Alt+Shift+Arrows resize it – the drag alternative | browser |
| 19 | `a11y.fileUpload` | The upload control is a labelled input with a keyboard button, accepted-type hint and spoken selection | browser |
| 20 | `a11y.transcriptCaptions` | Transcripts render as a timed list and the caption strip shows cue captions when the policy is on | browser |
| 21 | `a11y.recoveryForm` | The recovery form is a labelled fieldset of radio options with descriptions and a submit | browser |
| 22 | `a11y.feedbackForm` | The accessibility feedback form files into the register and announces errors for an empty report | browser |
| 23 | `a11y.policyStyles` | Large targets, sunlight, high contrast, text scale and reduced motion change the rendered styles | browser |

## core/a11y-audit (4)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `a11yAudit.colours` | Colours parse from hex, rgb(a) and names; contrast follows WCAG (21:1 black on white, 1:1 same colour, alpha composited) | node + browser |
| 2 | `a11yAudit.thresholds` | Large or bold text needs 3:1, normal text 4.5:1; AAA is reported too | node + browser |
| 3 | `a11yAudit.dom` | The DOM audit finds unlabelled inputs, nameless buttons, missing alt, unreachable controls, duplicate ids, bad contrast and reports a score | browser |
| 4 | `a11yAudit.realmWindow` | A real window (Registers) audits with no serious label, name or focus issues | browser |

## core/account (9)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `core.account.unconfigured` | Without a server address the account client is inert and says why | node + browser |
| 2 | `core.account.registerSignIn` | Register, sign out and sign in again; a wrong password is refused with the server's reason | node + browser |
| 3 | `core.account.secondFactor` | When the server asks for a second factor the sign-in pauses for the code instead of failing | node + browser |
| 4 | `core.account.tokenStaysOffTheSave` | The session token lives in the tab's session storage only: never in the realm save, an export or a cloud push | node + browser |
| 5 | `core.account.profile` | Time zone and photo are saved through the server; an oversized or non-image photo is refused before it is sent | node + browser |
| 6 | `core.account.describeDevice` | A session is named by browser and system (Chrome on Windows), not by a code | node + browser |
| 7 | `core.account.sessionsHistory` | Sessions are listed and revoked, and the login history comes with its dashboard figures | node + browser |
| 8 | `core.account.sessionEnded` | When the server says the session is over the client forgets the token instead of resending it | node + browser |
| 9 | `core.account.adminViews` | Security events and service objectives load for an administrator, carry the password proof when one is held, and are refused for others | node + browser |

## core/audio (4)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `core.audio.off` | Sound is off by default and plays nothing | node + browser |
| 2 | `core.audio.synth` | Nine synthesised cues play when enabled | node + browser |
| 3 | `core.audio.loops` | Ambience loops follow phase, weather and the campfire | node + browser |
| 4 | `core.audio.noContext` | Without WebAudio support everything is a safe no-op | node + browser |

## core/automation (8)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `automation.worldMap` | World events worth knowing become notifications; chatter does not | node + browser |
| 2 | `automation.findingMap` | Business findings map to severities and dedupe on the finding id | node + browser |
| 3 | `automation.publishes` | A failed task in the world lands in the notification centre without anyone pressing a button | node + browser |
| 4 | `automation.findings` | Real-business findings are published once each sync and raised again only after a week | node + browser |
| 5 | `automation.workflowTrigger` | A published workflow with an event trigger runs when the world raises that event | node + browser |
| 6 | `automation.tick` | The heartbeat releases digests and advances workflows on its own | node + browser |
| 7 | `automation.prune` | Stored notifications stay bounded and unacknowledged critical alerts are kept | node + browser |
| 8 | `automation.emergencyStop` | The emergency stop holds workflows while alerts still arrive | node + browser |

## core/bridge (4)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `bridge.route` | Questions route to product knowledge or the compliance pipeline | node + browser |
| 2 | `bridge.ask` | Asking returns the product fact or the full court-safe compliance record and counts the metrics | node + browser |
| 3 | `bridge.capabilities` | Every crew minion reports a capability level, archetype and the engines they draw on | node + browser |
| 4 | `bridge.status` | Status rolls up engine health, the catalogue, metrics, products and the LLM state | node + browser |

## core/bus (6)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `core.bus.onEmit` | Subscribe and emit events | node + browser |
| 2 | `core.bus.once` | One-shot listeners | node + browser |
| 3 | `core.bus.off` | Unsubscribe via returned disposer | node + browser |
| 4 | `core.bus.wildcard` | Wildcard listeners see every event | node + browser |
| 5 | `core.bus.errorIsolation` | A throwing handler never breaks other handlers | node + browser |
| 6 | `core.bus.history` | Bounded event history for the debug console | node + browser |

## core/capture (8)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `capture.code128` | Code 128 encodes with set B/C switching and a valid checksum, and decodes from run lengths | node + browser |
| 2 | `capture.ean13` | EAN-13 encodes the parity-coded first digit and check digit and decodes back | node + browser |
| 3 | `capture.scanline` | Rendered barcodes decode from an image scanline at several module widths, with noise, and upside down | node + browser |
| 4 | `capture.homography` | A homography maps four points exactly and corners order top-left clockwise | node + browser |
| 5 | `capture.perspectiveCrop` | The four-point crop warps a skewed document to an upright rectangle and a barcode inside it still decodes | node + browser |
| 6 | `capture.camera` | Camera access reports unsupported browsers and denied permission; the scanner names its engine and falls back to the scanline decoders | node + browser |
| 7 | `capture.voiceNotes` | Voice notes use SpeechRecognition when present (interim and final text), report unsupported otherwise | node + browser |
| 8 | `capture.voiceField` | The field-note control dictates into the textarea and saves typed or spoken notes | browser |

## core/clock (9)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `core.clock.advance` | Fixed-step accumulator | node + browser |
| 2 | `core.clock.speeds` | Five speed presets incl. pause | node + browser |
| 3 | `core.clock.update` | Clock ticks the world at the chosen speed | node + browser |
| 4 | `core.clock.pause` | Pause/resume remembers previous speed | node + browser |
| 5 | `core.clock.fasterSlower` | Step through speeds | node + browser |
| 6 | `core.clock.startStop` | Interval lifecycle with injectable timers | node + browser |
| 7 | `core.clock.frameClamp` | Background tabs never fast-forward more than 5 s | node + browser |
| 8 | `core.clock.dayPhase` | Day/night phase for the realm backdrop | node + browser |
| 9 | `core.clock.busEvents` | Emits clock:tick and clock:speed events | node + browser |

## core/cloud (5)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `core.cloud.unconfigured` | Cloud save is inert until an API URL is set | node + browser |
| 2 | `core.cloud.pushPull` | Push and pull the realm document through /api/state | node + browser |
| 3 | `core.cloud.login` | Login stores a bearer token used for writes | node + browser |
| 4 | `core.cloud.conflict` | A newer server copy blocks a push unless forced | node + browser |
| 5 | `core.cloud.legacyCoexists` | Legacy state on the server is preserved next to the realm save | node + browser |

## core/commands (7)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `core.cmd.fuzzy` | Fuzzy scoring (exact > prefix > contains > subsequence) | node + browser |
| 2 | `core.cmd.parse` | Slash command parsing with args and flags | node + browser |
| 3 | `core.cmd.registerRun` | Register and run commands | node + browser |
| 4 | `core.cmd.search` | Palette search ranks recent commands higher | node + browser |
| 5 | `core.cmd.exec` | Console executes slash lines and lists help | node + browser |
| 6 | `core.cmd.aliases` | Command aliases | node + browser |
| 7 | `core.cmd.errors` | Command errors are reported, not thrown | node + browser |

## core/context (7)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `core.ctx.create` | Context wires store, world, clock, keys and commands | node + browser |
| 2 | `core.ctx.persistWorld` | World persists and restores through the store | node + browser |
| 3 | `core.ctx.currentJob` | Current job selection with fallback | node + browser |
| 4 | `core.ctx.design` | Design records saved per job and mirrored into the job | node + browser |
| 5 | `core.ctx.level` | Company level from credits earned | node + browser |
| 6 | `core.ctx.products` | Inline product catalogue indexing | node + browser |
| 7 | `core.ctx.worldEvents` | World events are republished on the bus | node + browser |

## core/i18n (12)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `core.i18n.translate` | Message lookup with interpolation | node + browser |
| 2 | `core.i18n.missingKeys` | Missing-key report counts fallbacks per locale and clears when a translation is added | node + browser |
| 3 | `core.i18n.catalogue` | Catalogues export with blanks for a translator and import back, raising coverage; runtime locales register with direction | node + browser |
| 4 | `core.i18n.regionNumbers` | Regional number formatting follows the organisation region, with currency, percent and unit styles | node + browser |
| 5 | `core.i18n.measures` | Measurements convert for display (metres, mm, m², kg, °C) by the units policy while the stored value stays metric | node + browser |
| 6 | `core.i18n.locales` | Six locales with English fallback | node + browser |
| 7 | `core.i18n.coverage` | Translation coverage metric | node + browser |
| 8 | `core.i18n.number` | Locale-aware number formatting | node + browser |
| 9 | `core.i18n.currency` | Currency formatting | node + browser |
| 10 | `core.i18n.date` | Date formatting | node + browser |
| 11 | `core.i18n.relative` | Relative time ("in 2 hours") | node + browser |
| 12 | `core.i18n.listeners` | Locale change notifications | node + browser |

## core/keybinds (8)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `core.keys.normalize` | Keyboard event normalisation | node + browser |
| 2 | `core.keys.defaults` | Default WoW-style window bindings | node + browser |
| 3 | `core.keys.handle` | Dispatch key events to actions | node + browser |
| 4 | `core.keys.typingGuard` | Keys ignored while typing (except Escape/Ctrl) | node + browser |
| 5 | `core.keys.rebind` | Rebinding with conflict detection | node + browser |
| 6 | `core.keys.persist` | Bindings persist through the store | node + browser |
| 7 | `core.keys.reset` | Reset to defaults | node + browser |
| 8 | `core.keys.list` | List bindings with default markers | node + browser |

## core/live (7)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `live.manifest` | The live manifest declares five connectors with read-only tools and Claude | node + browser |
| 2 | `live.mapServiceM8` | ServiceM8 list pages with job records map to full jobs with description, money and a derived summary | node + browser |
| 3 | `live.mapXero` | Xero report payloads map to the finance summary, aged receivable rows and invoice pages | node + browser |
| 4 | `live.buildModel` | Live payloads build a real business model: sites, stages, receivables linked to jobs | node + browser |
| 5 | `live.workPrompt` | The work prompt carries each task record and passages; replies are parsed defensively | node + browser |
| 6 | `live.syncAndWork` | With a connector bridge and Claude present: sync rebuilds the model, failures are named per connector, live work walks tasks to sign-off | node + browser |
| 7 | `live.absent` | Outside a Claude artifact nothing pretends: no bridge, sync and work report unavailable | node + browser |

## core/llm (6)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `core.llm.requests` | Builds OpenAI-compatible and Anthropic requests | node + browser |
| 2 | `core.llm.persona` | Persona prompt carries role, mood, memories and standard clauses | node + browser |
| 3 | `core.llm.notConfigured` | Unconfigured adapter refuses and leaves the template dialogue in place | node + browser |
| 4 | `core.llm.completeAndRateLimit` | Completes through fetch with rate limiting | node + browser |
| 5 | `core.llm.replyAs` | Replies as a minion with memories and clause context | node + browser |
| 6 | `core.llm.errors` | HTTP errors surface as test failures, not crashes | node + browser |

## core/offline (19)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `offline.stampConflict` | Version stamps hash user fields and detect fast-forward, remote-newer, both-changed and deleted conflicts | node + browser |
| 2 | `offline.mergePreview` | Field-level merge preview auto-merges disjoint edits, lists conflicts with both values, and resolves by choice | node + browser |
| 3 | `offline.queue` | The write queue persists, flushes due items, backs off failures with retry controls, isolates conflicts and re-queues resolutions | node + browser |
| 4 | `offline.offlineBlocksFlush` | Nothing is sent while offline; the indicator says what is waiting | node + browser |
| 5 | `offline.permission` | Offline permissions carry an expiry from policy and report days left or expired | node + browser |
| 6 | `offline.encrypt` | Offline data is AES-GCM encrypted under a device key, decrypts on the same device, and the wrong key fails closed | node + browser |
| 7 | `offline.vaultRevoke` | The vault stores encrypted records, ignores revocations for other devices and wipes everything on its own | node + browser |
| 8 | `offline.downloadsPlan` | Selective downloads respect the storage limit, prefer selected items and explain what was skipped | node + browser |
| 9 | `offline.storageUsage` | Storage usage reads navigator.storage.estimate and warns near the policy limit | node + browser |
| 10 | `offline.bandwidth` | Low-bandwidth mode follows policy, data saver, slow or metered links, and changes photo quality, prefetch and polling | node + browser |
| 11 | `offline.photoTarget` | Photo compression targets follow the quality policy and tighten in low-bandwidth mode; dimensions fit the edge and bytes are estimated | node + browser |
| 12 | `offline.compressPhoto` | A photo is drawn to a canvas at the target size and encoded as JPEG at the policy quality | browser |
| 13 | `offline.uploadQueue` | The upload queue defers on metered links, uploads with progress and limited concurrency, retries with back-off and reports bytes waiting | node + browser |
| 14 | `offline.searchIndex` | An offline inverted index answers prefix and exact queries by score | node + browser |
| 15 | `offline.connectivity` | Connectivity tracks online/offline events from the window and notifies listeners once per change | node + browser |
| 16 | `offline.serviceWorker` | Service-worker registration reports unsupported browsers and registration errors instead of throwing | node + browser |
| 17 | `offline.installPrompt` | The install prompt is captured from beforeinstallprompt and replayed on demand | node + browser |
| 18 | `offline.createOffline` | createOffline wires policies, queue, vault, bandwidth mode and permissions to a context; writes queue and sync emits bus events | node + browser |
| 19 | `offline.pendingIndicator` | The pending indicator is a live region that follows the queue and offers retry | browser |

## core/pdf (2)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `core.pdf.structure` | The PDF writer emits a valid 1.4 file: header, objects, pages, fonts, correct xref offsets and trailer | node + browser |
| 2 | `core.pdf.report` | Report helper paginates headings, wrapped paragraphs and tables across pages | node + browser |

## core/policies (5)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `policies.defs` | Over 120 typed policies and feature flags covering the programme, unique ids, sane defaults | node + browser |
| 2 | `policies.setHistory` | Set with coercion and bounds, change history with who and when, reset, drift report | node + browser |
| 3 | `policies.flags` | Feature flags default, switch, expire and report expiring soon | node + browser |
| 4 | `policies.enforce` | Quiet hours wrap midnight, exponential back-off caps, business-day deadlines skip weekends, emergency stop halts automation | node + browser |
| 5 | `policies.hooks` | Accessibility policies apply as body classes and CSS variables | browser |

## core/registers (4)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `registers.defs` | Over 150 typed registers covering the programme, every field typed, every id unique | node + browser |
| 2 | `registers.crud` | Add, update, remove with validation; job scoping; journaled history | node + browser |
| 3 | `registers.exportImport` | CSV and JSON export; JSON import rejects invalid rows and keeps valid ones; de-duplication | node + browser |
| 4 | `registers.alerts` | Date fields raise overdue and due-soon alerts; done rows are quiet; budget variance computed | node + browser |

## core/registry (3)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `core.registry.register` | Register features with duplicate detection | node + browser |
| 2 | `core.registry.run` | Run self-tests with pass/fail/timeout reporting | node + browser |
| 3 | `core.registry.report` | Markdown report generation | node + browser |

## core/store (11)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `core.store.defaults` | Default state document | node + browser |
| 2 | `core.store.getSet` | Path-based get/set/patch | node + browser |
| 3 | `core.store.persist` | Persists to storage and reloads | node + browser |
| 4 | `core.store.subscribe` | Change subscriptions with path prefixes | node + browser |
| 5 | `core.store.push` | Bounded list append | node + browser |
| 6 | `core.store.exportImport` | Backup export/import round-trip | node + browser |
| 7 | `core.store.importRejectsGarbage` | Import rejects non-backup documents | node + browser |
| 8 | `core.store.migrate` | Migration fills new keys without losing data | node + browser |
| 9 | `core.store.corruptRecovery` | Corrupt storage falls back to defaults and keeps a copy | node + browser |
| 10 | `core.store.reset` | Reset to defaults | node + browser |
| 11 | `core.store.size` | Reports document size | node + browser |

## core/ui (16)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `core.ui.escape` | HTML escaping | node + browser |
| 2 | `core.ui.fmt` | Number/percent formatting | node + browser |
| 3 | `core.ui.sort` | Natural sort with null handling | node + browser |
| 4 | `core.ui.filter` | Multi-term row filtering | node + browser |
| 5 | `core.ui.paginate` | Pagination with clamping | node + browser |
| 6 | `core.ui.rarity` | Rarity tiers (common → legendary) | node + browser |
| 7 | `core.ui.h` | Element builder with events/attributes | browser |
| 8 | `core.ui.tooltip` | Rich tooltips show on hover | browser |
| 9 | `core.ui.toast` | Toast notifications | browser |
| 10 | `core.ui.dialog` | Modal dialog resolves with the chosen button | browser |
| 11 | `core.ui.contextMenu` | Context menus | browser |
| 12 | `core.ui.tabs` | Tab strips with persistence callback | browser |
| 13 | `core.ui.table` | Sortable, filterable, paged data table | browser |
| 14 | `core.ui.progress` | Progress bars | browser |
| 15 | `core.ui.forms` | Form fields (number/text/select) | browser |
| 16 | `core.ui.charts` | Sparkline and bar chart | browser |

## core/wm (14)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `core.wm.clamp` | Windows clamp to the viewport | node + browser |
| 2 | `core.wm.cascade` | Cascade layout algorithm | node + browser |
| 3 | `core.wm.tile` | Tile layout algorithm | node + browser |
| 4 | `core.wm.openClose` | Open, toggle and close windows | browser |
| 5 | `core.wm.zOrder` | Focus brings a window to the front | browser |
| 6 | `core.wm.tabs` | Window tabs re-render the body | browser |
| 7 | `core.wm.minMax` | Minimise and maximise | browser |
| 8 | `core.wm.moveResize` | Programmatic move/resize with clamping | browser |
| 9 | `core.wm.closeTop` | Escape closes the top-most window | browser |
| 10 | `core.wm.layouts` | Cascade/tile all open windows | browser |
| 11 | `core.wm.snapshot` | Session restore of open windows | browser |
| 12 | `core.wm.cycle` | Tab cycles focus through windows | browser |
| 13 | `core.wm.contextMenu` | Title-bar context menu (close others, cascade, tile) | browser |
| 14 | `core.wm.renderErrorIsolation` | A crashing window shows an error instead of breaking the shell | browser |

## core/zip (3)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `core.zip.crc` | CRC-32 matches the reference values | node + browser |
| 2 | `core.zip.roundTrip` | A stored zip round-trips through the reader with correct names, sizes and CRCs | node + browser |
| 3 | `core.zip.xlsx` | The xlsx builder writes the OOXML parts with numbers, booleans and inline strings in the right cells | node + browser |

## domain/ac (12)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `ac.mvPerAm` | mV/A·m lookup (3-phase and single-phase) | node + browser |
| 2 | `ac.inverterCurrent` | Inverter rated current | node + browser |
| 3 | `ac.voltageRise` | Voltage rise for a segment | node + browser |
| 4 | `ac.voltageRisePath` | Voltage rise over a path vs 2 % limit | node + browser |
| 5 | `ac.voltageRisePath.fail` | Voltage rise path failure detection | node + browser |
| 6 | `ac.maxCableLength` | Maximum cable length for a limit | node + browser |
| 7 | `ac.deratedRating` | Current rating with ambient and grouping derating | node + browser |
| 8 | `ac.selectAcCable` | AC cable selection (rating + rise) | node + browser |
| 9 | `ac.checkPhaseBalance` | Phase balance check (5 kVA) | node + browser |
| 10 | `ac.checkSinglePhaseCapacity` | Single-phase capacity rule (30 kVA) | node + browser |
| 11 | `ac.inverterMainSwitchRule` | Inverter main switch / master switch rule | node + browser |
| 12 | `ac.checkExportLimit` | DNSP export limit check | node + browser |

## domain/analytics (11)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `analytics.typoSearch` | Typo-tolerant cross-entity search (Damerau–Levenshtein) with highlighting, facets and role-based access filtering | node + browser |
| 2 | `analytics.naturalLanguage` | Natural-language project search parses size, battery, postcode, stage, phases and recency into a structured, explained query | node + browser |
| 3 | `analytics.savedSearches` | Saved searches run from the register, remember their matches and alert when new projects match; shared ones are visible to everyone | node + browser |
| 4 | `analytics.dashboardBuilder` | Dashboards start from role presets, take widgets from the catalogue, rearrange on a grid, and every widget carries its definition, source and drill-down | node + browser |
| 5 | `analytics.widgetsRangesCompare` | Widgets compute over a date range with the policy comparison period, report freshness, flag missing data, and KPI targets raise threshold notifications | node + browser |
| 6 | `analytics.reportCatalogue` | The catalogue runs funnel, throughput, compliance trends, ageing, turnaround, productivity, cost, quality, coverage, satisfaction, contractor and generation reports from live data | node + browser |
| 7 | `analytics.avoidedEmissions` | Avoided emissions use the pinned, versioned factor from the register and disclose the methodology; without a factor the report says what is missing | node + browser |
| 8 | `analytics.customReports` | The custom report builder filters, groups, aggregates and sorts jobs or any register with parameters | node + browser |
| 9 | `analytics.schedulesPermissionsSnapshots` | Schedules compute their next run and fall due; restricted reports honour recipients and roles; snapshots are hashed, approved and every download is audited | node + browser |
| 10 | `analytics.exports` | Reports export as CSV, JSON, a real PDF and a real XLSX | node + browser |
| 11 | `analytics.backgroundExports` | Background exports run in chunks with progress, can be cancelled, expire per reports.exportExpiryDays and are purged | node + browser |

## domain/battery (10)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `battery.assess.restricted` | Battery restricted-location detection | node + browser |
| 2 | `battery.assess.clearance` | Battery 600 mm clearance rule | node + browser |
| 3 | `battery.assess.barrier` | Non-combustible barrier rule | node + browser |
| 4 | `battery.assess.warnings` | Battery environmental warnings | node + browser |
| 5 | `battery.sizeBattery` | Battery sizing from daily consumption | node + browser |
| 6 | `battery.backupCapability` | Backup hours for loads | node + browser |
| 7 | `battery.stcFactor` | Battery STC factor schedule | node + browser |
| 8 | `battery.stcs.tiered` | Battery STCs with 14/28/50 kWh tiers | node + browser |
| 9 | `battery.stcs.untiered` | Battery STCs before tiers | node + browser |
| 10 | `battery.stcs.ineligible` | Battery STC eligibility bounds | node + browser |

## domain/checklists (6)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `checklists.catalogue` | Clause-referenced checklists (5 lists, 52 items) | node + browser |
| 2 | `checklists.evaluate.pass` | Checklist evaluation: PASS | node + browser |
| 3 | `checklists.evaluate.fail` | Checklist evaluation: critical FAIL | node + browser |
| 4 | `checklists.evaluate.incomplete` | Checklist evaluation: INCOMPLETE and completion % | node + browser |
| 5 | `checklists.evaluate.defects` | Checklist evaluation: non-critical DEFECTS | node + browser |
| 6 | `checklists.applicable` | Applicable checklists for a configuration | node + browser |

## domain/commissioning (7)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `commissioning.definitions` | Commissioning test definitions (13 tests) | node + browser |
| 2 | `commissioning.expectedStringVoc` | Expected string Voc at site temperature | node + browser |
| 3 | `commissioning.expectedIsc` | Expected Isc at irradiance | node + browser |
| 4 | `commissioning.evaluate.pass` | Commissioning evaluation PASS | node + browser |
| 5 | `commissioning.evaluate.fail` | Commissioning evaluation FAIL on insulation | node + browser |
| 6 | `commissioning.evaluate.voc` | Voc deviation beyond 5 % fails | node + browser |
| 7 | `commissioning.irradiance` | Irradiance adequacy for I-V tests | node + browser |

## domain/compliance (9)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `compliance.processQuery` | A question comes back with its governing tier, Codex evidence, court-safe answer, five tests and audit trail | node + browser |
| 2 | `compliance.libraryEvidence` | With a library loaded, the answer also cites the compiled passages and their sources | node + browser |
| 3 | `compliance.hazardGate` | A question that names a hazard is governed by safety law and carries controls for every hazard | node + browser |
| 4 | `compliance.competencyRefusal` | Beyond the envelope (read from the question or the context) the engine refuses with a court-safe refusal instead of an answer | node + browser |
| 5 | `compliance.dnspEvidence` | A network question with a DNSP in context cites that operator's allowance | node + browser |
| 6 | `compliance.as5033pass` | AS/NZS 5033:2021 check runs the real calculators and passes a sound design | node + browser |
| 7 | `compliance.as5033fail` | Over-voltage strings, thin cable, a missing isolator and unlisted inverters fail with fixes | node + browser |
| 8 | `compliance.catalogue` | The function catalogue is honest: reserved slots versus functions that exist | node + browser |
| 9 | `compliance.health` | System health lists the engines, coverage, crew and the compliance score with a sub-95 % alert | node + browser |

## domain/courtsafe (8)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `courtsafe.tests` | The five defensibility tests 479–483 with their thresholds | node + browser |
| 2 | `courtsafe.allPass` | A controlled, cited, verified decision passes all five tests | node + browser |
| 3 | `courtsafe.coronerFails` | One uncontrolled hazard fails the coroner test and the decision is refused; a soft failure is conditional | node + browser |
| 4 | `courtsafe.regulator` | Unqualified consumer claims fail the regulator test | node + browser |
| 5 | `courtsafe.judicial` | Reasoning without evidence or assumptions fails the judicial test | node + browser |
| 6 | `courtsafe.language` | Court-safe language rewrites absolutes once, keeping capitalisation | node + browser |
| 7 | `courtsafe.competency` | Questions beyond the envelope are refused with conservative guidance | node + browser |
| 8 | `courtsafe.package` | Defensibility package with evidence, citations, risk assessment, audit trail and disclaimers | node + browser |

## domain/dnsp (4)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `dnsp.lookup` | DNSPs by postcode/state | node + browser |
| 2 | `dnsp.catalogue` | Sixteen network operators with export allowances | node + browser |
| 3 | `dnsp.validate` | Application validation with NMI format and export allowance | node + browser |
| 4 | `dnsp.summary` | Application summary text | node + browser |

## domain/economics (18)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `economics.weatherYear` | Weather-year selection scales the forecast | node + browser |
| 2 | `economics.uncertainty` | P50/P90/P10 bands from quadrature-combined uncertainties | node + browser |
| 3 | `economics.selfConsumption` | Monthly self-consumption forecast with and without a battery | node + browser |
| 4 | `economics.exportRevenue` | Export revenue with flat or time-varying feed-in and clipping | node + browser |
| 5 | `economics.arbitrage` | Battery arbitrage nets efficiency and degradation against the ToU spread | node + browser |
| 6 | `economics.demandReduction` | Demand charge savings from peak shaving with a reliability factor | node + browser |
| 7 | `economics.assumptions` | Financial assumption sets with overrides, register rows and escalation scenarios | node + browser |
| 8 | `economics.cashFlow` | Cash-flow forecast with replacements, discounted payback, NPV and IRR | node + browser |
| 9 | `economics.npv` | Net present value of an arbitrary series | node + browser |
| 10 | `economics.loan` | Loan amortisation schedule and financed cash flow | node + browser |
| 11 | `economics.lease` | Lease scenario: payments, buyout and lifetime net | node + browser |
| 12 | `economics.ppa` | PPA scenario finds the crossover year when the escalating PPA rate beats the tariff | node + browser |
| 13 | `economics.sensitivity` | Sensitivity table ranks parameters by NPV swing | node + browser |
| 14 | `economics.rateVersions` | Incentive rate versioning by effective date | node + browser |
| 15 | `economics.screen` | Incentive screening by state, battery, VPP and income | node + browser |
| 16 | `economics.applications` | Incentive application tracking with valid transitions and follow-up dates | node + browser |
| 17 | `economics.certificates` | Certificate quantities for solar plus battery | node + browser |
| 18 | `economics.certValuation` | Certificate valuation scenarios with agent fees | node + browser |

## domain/electrical (13)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `electrical.mppt.allocate` | MPPT allocation groups strings by orientation within current and voltage limits | node + browser |
| 2 | `electrical.mppt.limits` | Strings that break the voltage or current limits are reported unassigned | node + browser |
| 3 | `electrical.mppt.mixedWarning` | Mixed-orientation sharing raises a warning | node + browser |
| 4 | `electrical.route.evaluate` | Cable route evaluation sums length, drop and penetrations per method | node + browser |
| 5 | `electrical.route.plan` | Route planner prefers a compliant route with fewer penetrations over a shorter failing one | node + browser |
| 6 | `electrical.conduitFill` | Conduit fill against 53/31/40 % space factors | node + browser |
| 7 | `electrical.selectConduit` | Smallest conduit that fits the cable bundle | node + browser |
| 8 | `electrical.earthing` | Earthing layout lists bonds, sizes and a bill of lugs | node + browser |
| 9 | `electrical.earthContinuity` | Earth continuity measurements against the limit | node + browser |
| 10 | `electrical.circuitInventory` | Existing circuit inventory: ways, phase loading, duplicates and missing RCDs | node + browser |
| 11 | `electrical.switchboard.ok` | Switchboard capacity passes with spare ways and busbar headroom | node + browser |
| 12 | `electrical.switchboard.fail` | Switchboard capacity flags busbar, main switch and spare-way shortfalls | node + browser |
| 13 | `electrical.sld` | Single-line diagram SVG shows strings, isolators, inverter, switchboard, meter and battery | node + browser |

## domain/electrification (19)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `electrification.evSizing` | EV charger sizing from daily km, charging window and spare supply capacity | node + browser |
| 2 | `electrification.schedule` | Charging schedule honours priorities, solar hours and the site limit | node + browser |
| 3 | `electrification.surplus` | Solar-surplus charging only above the charger minimum, after battery priority | node + browser |
| 4 | `electrification.dynamicBalance` | Dynamic load balancing never exceeds the site limit and pauses under 6 A | node + browser |
| 5 | `electrification.v2h` | V2H compatibility (bidirectional vehicle, charger listing, protocol) | node + browser |
| 6 | `electrification.v2g` | V2G eligibility adds DNSP, export limit, retailer and CSIP-AUS checks | node + browser |
| 7 | `electrification.checklist` | Charger installation checklist grows with outdoor, load management and V2X | node + browser |
| 8 | `electrification.heatPump` | Heat pump load with COP falling in the cold | node + browser |
| 9 | `electrification.hotWater` | Hot-water scheduling in the solar window with heat-pump option | node + browser |
| 10 | `electrification.scenario` | Household electrification scenario: added kWh, fuel saved, net savings, payback, CO₂ | node + browser |
| 11 | `electrification.roadmap` | Upgrade roadmap orders measures by payback within a budget and flags the supply upgrade | node + browser |
| 12 | `electrification.maxDemand` | AS/NZS 3000 Appendix C maximum demand by load group | node + browser |
| 13 | `electrification.phaseBalance` | Phase balancing assigns inverters and loads to the lightest phase | node + browser |
| 14 | `electrification.flexibleLoads` | Flexible load inventory with controllability and daily flexible energy | node + browser |
| 15 | `electrification.shedding` | Load shedding sheds in priority order until the target is met | node + browser |
| 16 | `electrification.demandResponse` | Demand response participation settings and event energy caps | node + browser |
| 17 | `electrification.vppCompare` | VPP comparison nets payments against degradation and lost arbitrage | node + browser |
| 18 | `electrification.vppConstraints` | VPP contract constraint tracking: events, reserve, export, term end | node + browser |
| 19 | `electrification.libraryLink` | Builds on the appliance library and load profiles | node + browser |

## domain/handover (4)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `handover.addYears` | Date arithmetic for warranty expiry | node + browser |
| 2 | `handover.warranty` | Warranty register with product and performance terms | node + browser |
| 3 | `handover.maintenance` | Maintenance schedule with owner and installer items | node + browser |
| 4 | `handover.manual` | Owner's manual text with shutdown procedure | node + browser |

## domain/hierarchy (6)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `hierarchy.tiers` | Six regulatory tiers from safety law down to manufacturer instructions | node + browser |
| 2 | `hierarchy.governing` | A question is governed by the highest tier that applies | node + browser |
| 3 | `hierarchy.safetyWins` | When safety and a standard both apply, safety law governs | node + browser |
| 4 | `hierarchy.citations` | Citations come from the Codex for standards and the DNSP register for networks | node + browser |
| 5 | `hierarchy.precedence` | Precedence between conflicting sources: the higher tier overrides | node + browser |
| 6 | `hierarchy.autoCite` | Auto-citation record with basis sentence and the other tiers that apply | node + browser |

## domain/incentives (7)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `incentives.zoneForPostcode` | STC postcode zone lookup | node + browser |
| 2 | `incentives.zoneTableCoverage` | Postcode zone table covers 0000–9999 contiguously | node + browser |
| 3 | `incentives.deemingYears` | Deeming period schedule to 2030 | node + browser |
| 4 | `incentives.solarStcs` | Solar STC calculation | node + browser |
| 5 | `incentives.solarStcs.cap` | STC price cap and system size limit | node + browser |
| 6 | `incentives.stateFromPostcode` | State inference from postcode | node + browser |
| 7 | `incentives.statePrograms` | State program catalogue | node + browser |

## domain/jobs (10)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `jobs.stages` | Job pipeline (9 stages, 28 tasks) | node + browser |
| 2 | `jobs.createJob` | Create job with task map | node + browser |
| 3 | `jobs.completeTask` | Complete and reopen tasks | node + browser |
| 4 | `jobs.advanceStage.blocked` | Stage advance blocked by incomplete tasks | node + browser |
| 5 | `jobs.advanceStage` | Stage advance when tasks complete | node + browser |
| 6 | `jobs.stageGate` | Commissioning gate requires checklists and tests | node + browser |
| 7 | `jobs.progress` | Job progress percentage | node + browser |
| 8 | `jobs.validateForStcClaim` | STC claim readiness validation | node + browser |
| 9 | `jobs.addNote` | Job notes | node + browser |
| 10 | `jobs.jobsByStage` | Group jobs by stage | node + browser |

## domain/jurisdictions (3)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `jurisdictions.catalogue` | Jurisdiction profiles (AU, NZ, UK, US, EU) | node + browser |
| 2 | `jurisdictions.limit` | Jurisdiction limit lookup | node + browser |
| 3 | `jurisdictions.standards` | Standards per jurisdiction | node + browser |

## domain/knowledge (15)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `knowledge.unifiedSearch` | One search over passages, clauses, products, jobs and registers with hybrid keyword + semantic ranking | node + browser |
| 2 | `knowledge.exactClause` | Exact clause lookup parses "AS/NZS 5139 4.2.2.2" into the Codex clause and every passage citing it | node + browser |
| 3 | `knowledge.badgesDatesReliability` | Hits carry source badges with publication dates, reliability classes and freshness; stale sources warn per knowledge.staleDays | node + browser |
| 4 | `knowledge.conflicts` | Contradictory numeric limits for the same clause topic are detected, the most reliable recent source suggested, and queued for review | node + browser |
| 5 | `knowledge.answers` | Answers cite sources with previews and pages, carry calibrated confidence, refuse below the policy minimum and suggest follow-ups | node + browser |
| 6 | `knowledge.approvedAnswers` | Expert-approved answers are served first, recorded with their approver, and expire per knowledge.answerExpiryDays | node + browser |
| 7 | `knowledge.collections` | Research collections hold document ids, can be shared and export as a markdown summary | node + browser |
| 8 | `knowledge.vocabulary` | Taxonomy, synonyms, terminology and acronyms expand queries with an explained rewrite preview | node + browser |
| 9 | `knowledge.units` | Unit-aware extraction turns "1500 V", "600mm", "1 MΩ" and "13.5 kWh" into values with SI equivalents | node + browser |
| 10 | `knowledge.graph` | A knowledge graph links standards, clauses, equipment and passages with provenance back to the source | node + browser |
| 11 | `knowledge.licensingAccess` | Licence metadata restricts retrieval per compliance.licensedTextAccess; roles and tenants partition the index | node + browser |
| 12 | `knowledge.feedbackEvaluation` | Relevance feedback reweights results and the evaluation dashboard reports precision@k, recall and MRR | node + browser |
| 13 | `knowledge.subscriptionsRobotsRate` | Source subscriptions detect change by content hash; robots.txt is parsed and honoured; ingestion is rate-controlled and failures are diagnosed | node + browser |
| 14 | `knowledge.ingestionApprovalPreview` | Ingestion needs an approved site row honouring robots; import previews count new passages, clauses, quantities and duplicates | node + browser |
| 15 | `knowledge.deletionPropagation` | Deleting a source removes it from search, marks dependents orphaned, strips it from collections and expires answers that cited it | node + browser |

## domain/labels (6)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `labels.pvOnly` | Label set for PV-only systems | node + browser |
| 2 | `labels.battery` | Battery labels added for BESS | node + browser |
| 3 | `labels.backupSupplyType` | Supply-type labels (alternative/independent) | node + browser |
| 4 | `labels.masterSwitch` | Master switch label when > 2 inverter main switches | node + browser |
| 5 | `labels.ratingText` | Array rating label text | node + browser |
| 6 | `labels.sheet` | Printable label sheet | node + browser |

## domain/library (6)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `library.create` | A library is built from the shelf index and whichever books are loaded | node + browser |
| 2 | `library.search` | Plain-word search ranks by terms and headings; clause numbers and codes boost their passages | node + browser |
| 3 | `library.clause` | Clause lookup finds every passage citing a clause of a book | node + browser |
| 4 | `library.coverage` | Coverage scores each book from sources, passages and clause refs, with a bonus for a private index | node + browser |
| 5 | `library.study` | A study pick prefers the least-studied book and summarises the passage with its clause | node + browser |
| 6 | `library.load` | loadLibrary fetches the shelf and every book it can, skipping the ones that fail | node + browser |

## domain/loads (6)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `loads.library` | Appliance library | node + browser |
| 2 | `loads.hourlyProfile` | Hourly load profile | node + browser |
| 3 | `loads.dailyKwh` | Daily consumption | node + browser |
| 4 | `loads.peakKw` | Peak demand (kW) | node + browser |
| 5 | `loads.eveningSharePct` | Evening share for battery sizing | node + browser |
| 6 | `loads.maximumDemandA` | Maximum demand estimate | node + browser |

## domain/notifications (20)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `notify.inbox` | Published notifications land in the inbox newest first with severity, project and unread state | node + browser |
| 2 | `notify.readReceipts` | Read receipts record who read a notification and when; unread counts are per person | node + browser |
| 3 | `notify.channels` | Enabled channels come from the notify.channels policy and each channel has its own transport | node + browser |
| 4 | `notify.deliveryHistory` | Every attempt is journaled per channel with status, attempt number and error | node + browser |
| 5 | `notify.retryBackoff` | Failed deliveries retry on tick with exponential back-off up to notify.retryMax, then fail | node + browser |
| 6 | `notify.dedupe` | Duplicates inside the dedupe window collapse into one notification with a count; outside it they are new | node + browser |
| 7 | `notify.quietHours` | Quiet hours defer non-critical channel deliveries until they end; critical alerts go straight through | node + browser |
| 8 | `notify.digest` | Hourly, daily and weekly digests batch channel deliveries and flush one digest per window on tick | node + browser |
| 9 | `notify.projectRules` | Project-specific rules add channels only for notifications that belong to a project (or one project), and can mute an event | node + browser |
| 10 | `notify.severityRouting` | Severity decides channels: info stays in-app, warning adds email, critical uses every enabled channel and needs acknowledgement | node + browser |
| 11 | `notify.acknowledge` | Critical alerts track acknowledgement: who, when, minutes to acknowledge; pending list shows the wait | node + browser |
| 12 | `notify.escalation` | Unacknowledged critical alerts escalate to the on-call person after notify.escalateAfterMinutes and generate an escalation alert | node + browser |
| 13 | `notify.oncallSchedule` | The on-call register (or default contact) names who is on call at a given time, with their backup | node + browser |
| 14 | `notify.backupEscalation` | A second escalation interval without acknowledgement goes to the backup contact; acknowledging stops the chain | node + browser |
| 15 | `notify.suppressionWindow` | Alert suppression windows hold notifications (not critical ones) and record why; outside the window they deliver | node + browser |
| 16 | `notify.maintenanceSilence` | Planned maintenance windows silence every severity, scoped to one project when a scope is given | node + browser |
| 17 | `notify.templates` | Templates render {{placeholders}} with date, number and currency formatting; organisation templates override built-ins; missing values are reported | node + browser |
| 18 | `notify.localisation` | Templates exist in en, es, de and fr; dates and numbers format per locale through core/i18n; a missing locale falls back to English | node + browser |
| 19 | `notify.preview` | Preview renders a template for a channel with character count, SMS segments and warnings, and can publish the result | node + browser |
| 20 | `notify.summary` | The summary counts items, unread, pending acknowledgements, deliveries, retries, digests and escalations | node + browser |

## domain/pipeline (7)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `pipeline.classify` | Documents are classified by name, folder and MIME type into product, job and reference types | node + browser |
| 2 | `pipeline.priority` | Manuals, popular brands and big modules go first; compliance paperwork jumps the queue | node + browser |
| 3 | `pipeline.queue` | A queue is built per product and loose file, sorted by priority, with stats | node + browser |
| 4 | `pipeline.index` | The product catalogue indexes into knowledge entries with power, Voc, capacity and standard facts | node + browser |
| 5 | `pipeline.query` | Plain-word questions find the product and answer the fact asked for | node + browser |
| 6 | `pipeline.validatePass` | A sound system record passes every tier | node + browser |
| 7 | `pipeline.validateFail` | Failures are reported per tier and the highest failing tier governs | node + browser |

## domain/pricing (6)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `pricing.defaultItems` | Default line items from the design | node + browser |
| 2 | `pricing.totals` | Totals with STC discount, GST and payment schedule | node + browser |
| 3 | `pricing.margin` | Gross margin from cost of goods | node + browser |
| 4 | `pricing.perWatt` | Price per watt | node + browser |
| 5 | `pricing.proposalText` | Plain-text proposal document | node + browser |
| 6 | `pricing.noNegative` | Discounts never push the total below zero | node + browser |

## domain/products (8)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `products.flatten` | Flatten catalogue categories | node + browser |
| 2 | `products.isApprovedOn` | Approval status on a date | node + browser |
| 3 | `products.daysToExpiry` | Days to approval expiry | node + browser |
| 4 | `products.search` | Catalogue search with filters and paging | node + browser |
| 5 | `products.manufacturers` | Manufacturer facets | node + browser |
| 6 | `products.matchInverters` | Inverter matching by DC/AC ratio | node + browser |
| 7 | `products.matchBatteries` | Battery matching by usable capacity | node + browser |
| 8 | `products.designCompatibility` | Design compatibility and expiry warnings | node + browser |

## domain/projects (13)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `projects.templatesClonesBulk` | Templates come from jobs and make jobs; the clone wizard previews what it copies; bulk creation validates rows | node + browser |
| 2 | `projects.archiveRestore` | Completed projects older than projects.archiveAfterDays are archive candidates; archive and restore are journaled | node + browser |
| 3 | `projects.stagesGates` | Configurable stages, entry requirements and exit approvals gate the pipeline; the requester cannot approve their own exit | node + browser |
| 4 | `projects.dependenciesPortfolio` | Dependencies from the register form a graph with blockers per kind, a topological order and cycle detection; the portfolio view lists blockers | node + browser |
| 5 | `projects.milestonesCalendar` | The milestone calendar groups by week, flags overdue items and customer approvals awaiting the customer | node + browser |
| 6 | `projects.baselinesChanges` | Baseline snapshots compare scope, budget and milestone slip; change requests get an impact summary and, once applied, a new baseline version | node + browser |
| 7 | `projects.workloadBudgetProfit` | Workload forecasts spread remaining stage hours over weeks; budget variance alerts follow the policy threshold; time entries roll into profitability | node + browser |
| 8 | `projects.completenessFieldsNaming` | Completeness scores what is missing; custom fields are conditionally required; names follow the convention | node + browser |
| 9 | `projects.documentsEscalationsComms` | Document requirements report gaps up to the current stage; escalation policies fire on stalled projects, overdue milestones and budget overruns with a second level after hours; the comms log summarises contact | node + browser |
| 10 | `projects.digestAllocation` | The status digest summarises movement, stages, overdue milestones, budget alerts and escalations as markdown; cross-project allocation spots overloaded owners | node + browser |
| 11 | `projects.sitesMapOwnership` | Multi-site groups roll up capacity, the map places projects by postcode region and clusters them, and ownership transfers are journaled | node + browser |
| 12 | `projects.duplicatesMerge` | Duplicate detection matches normalised addresses and customer+postcode within the policy window; merge assistance previews conflicts and merges tasks, notes and stage | node + browser |
| 13 | `projects.cancellationClosure` | Cancellation needs a second person when the policy says so; closure runs from handover through the checklist and the exit approval | node + browser |

## domain/pv (14)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `pv.correctVoc` | Voc temperature correction (coefficient) | node + browser |
| 2 | `pv.vocFactorTable` | Voc correction factor table (AS/NZS 5033 Table 4.1 style) | node + browser |
| 3 | `pv.correctVmp` | Vmp hot-cell correction | node + browser |
| 4 | `pv.cellTemperature` | NOCT cell temperature model | node + browser |
| 5 | `pv.arrayMaxVoltage` | Array maximum voltage | node + browser |
| 6 | `pv.systemVoltageLimit` | Installation class voltage limits | node + browser |
| 7 | `pv.stringSizing` | String sizing against Voc, MPPT and class limits | node + browser |
| 8 | `pv.stringSizing.infeasible` | String sizing reports infeasible combinations | node + browser |
| 9 | `pv.dcAcRatio` | DC/AC ratio and 133 % oversizing check | node + browser |
| 10 | `pv.stringCableCurrent` | String/array cable current (1.25 × Isc) | node + browser |
| 11 | `pv.dcVoltageDrop` | DC voltage drop percentage | node + browser |
| 12 | `pv.selectDcCable` | DC cable selection for 3 % limit | node + browser |
| 13 | `pv.orientationFactor` | Tilt/azimuth generation factor | node + browser |
| 14 | `pv.arrayLayout` | Roof layout module count | node + browser |

## domain/report (4)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `report.escapeHtml` | HTML escaping | node + browser |
| 2 | `report.designSection` | Design section renders provided fields only | node + browser |
| 3 | `report.buildJobReport` | Full job report document | node + browser |
| 4 | `report.extraSections` | Reports accept extra sections (proposal, serials, warranties) | node + browser |

## domain/scheduling (14)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `sched.icsGenerate` | VCALENDAR output follows RFC 5545: CRLF, folded lines, escaped text, TZID/UTC/all-day dates, RRULE, attendees and VALARM triggers | node + browser |
| 2 | `sched.icsParse` | Parsing unfolds lines, unescapes text, resolves TZID and UTC times, all-day dates, DURATION, RRULE, attendees and VALARMs; round-trips its own output | node + browser |
| 3 | `sched.calendarSync` | Two-way sync by UID: new items flow each way, changes since the last sync flow to the other side, both-changed is a conflict resolved by sequence, known UIDs that vanished are deletions | node + browser |
| 4 | `sched.meetingReminders` | Reminders fire once at a day, an hour and 15 minutes before (or at the event’s own alarms), skip cancelled and past meetings, and come out as notification payloads | node + browser |
| 5 | `sched.availability` | Availability windows in a zone produce bookable slots, minus busy periods, buffers, lead time and state holidays | node + browser |
| 6 | `sched.booking` | Customer bookings validate the slot (future, inside availability, no clash), persist with a UID and history, raise a notice and produce a REQUEST ics | node + browser |
| 7 | `sched.reschedule` | Rescheduling moves an active appointment to a free time, bumps the SEQUENCE, journals from/to/who/why and raises a rescheduled notice | node + browser |
| 8 | `sched.cancellation` | Cancelling an appointment records who and why, computes the hours of notice, raises a cancellation notice for every channel and emits a METHOD:CANCEL ics | node + browser |
| 9 | `sched.rrule` | RRULE subset: DAILY/WEEKLY/MONTHLY with INTERVAL, BYDAY (incl. ordinal), BYMONTHDAY, COUNT and UNTIL; weekly 9:00 stays 9:00 across DST | node + browser |
| 10 | `sched.recurringTemplates` | Recurring task templates expand shorthand (weekly, fortnightly, monthly, quarterly…) into due dates from a start | node + browser |
| 11 | `sched.businessDays` | Business-day deadlines skip weekends and the state’s public holidays (both directions), count business days between dates, and honour the notify policies | node + browser |
| 12 | `sched.holidayTable` | The 2026–2027 public-holiday table covers every state with national days, state days, weekend substitutes and provisional entries flagged | node + browser |
| 13 | `sched.holidayAware` | Holiday-aware task schedules move occurrences that land on a weekend or holiday to the next business day and say why; organisation shutdown days count too | node + browser |
| 14 | `sched.timezonePreview` | Cross-timezone previews use Intl: wall time, offset, day shift and business-hours flag per zone; DST offsets resolve correctly both ways | node + browser |

## domain/serials (5)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `serials.validate` | Serial format validation | node + browser |
| 2 | `serials.parse` | Parse pasted lists with duplicates and invalids | node + browser |
| 3 | `serials.status` | Register status against the design | node + browser |
| 4 | `serials.duplicatesAcross` | Duplicates across categories are flagged | node + browser |
| 5 | `serials.csv` | Serial CSV export | node + browser |

## domain/shading (15)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `shading.declination` | Solar declination through the year | node + browser |
| 2 | `shading.equationOfTime` | Equation of time and solar time correction | node + browser |
| 3 | `shading.solarPosition` | Sun altitude/azimuth for Sydney at solar noon and mid-afternoon | node + browser |
| 4 | `shading.dayLength` | Day length at the solstices (southern hemisphere) | node + browser |
| 5 | `shading.sunPath` | Hourly sun path only while the sun is up | node + browser |
| 6 | `shading.horizon.parse` | Horizon CSV import (header, mixed separators, wrap, validation) | node + browser |
| 7 | `shading.horizon.interpolate` | Horizon elevation interpolates around the circle | node + browser |
| 8 | `shading.obstacle` | Obstacle shadow elevation over its angular width | node + browser |
| 9 | `shading.register` | Register rows become obstacles | node + browser |
| 10 | `shading.beamOnPlane` | Beam irradiance proxy favours a north-facing plane in the south | node + browser |
| 11 | `shading.seasonal.none` | Flat horizon and no obstacles → negligible loss | node + browser |
| 12 | `shading.seasonal.winterTree` | A northern tree shades more in winter than summer | node + browser |
| 13 | `shading.seasonal.eastHill` | An eastern ridge removes mornings and the sky-view loss is counted | node + browser |
| 14 | `shading.rowSpacing` | Row spacing for tilt frames at the winter design hour | node + browser |
| 15 | `shading.skylineSvg` | Skyline SVG with three sun paths | node + browser |

## domain/standards (4)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `standards.catalogue` | Standards codex (8 standards) | node + browser |
| 2 | `standards.standardById` | Standard lookup | node + browser |
| 3 | `standards.findClause` | Clause lookup | node + browser |
| 4 | `standards.search` | Full-text clause search | node + browser |

## domain/storage (24)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `storage.chemistry.compare` | Chemistry comparison ranks on cost, cycles, safety, efficiency and density | node + browser |
| 2 | `storage.cycleLife` | Cycle life grows at shallower depth of discharge and shrinks with heat | node + browser |
| 3 | `storage.degradation` | Degradation forecast combines calendar and cycle fade and finds end of life | node + browser |
| 4 | `storage.warranty` | Warranty model finds the binding limit (time, cycles or throughput) and claim risk | node + browser |
| 5 | `storage.ventilation` | Ventilation: hydrogen airflow for lead-acid, thermal margin for lithium | node + browser |
| 6 | `storage.enclosure` | Enclosure selection by location, corrosion, bushfire, impact and flood | node + browser |
| 7 | `storage.fireBarrier` | Fire barrier sizing: 600 mm each side and 900 mm above | node + browser |
| 8 | `storage.signage` | Signage plan lists the PV, battery and backup signs with clauses | node + browser |
| 9 | `storage.shutdown` | Shutdown procedure orders a.c. → inverter main switch → d.c. → battery and renders the label | node + browser |
| 10 | `storage.blackStart` | Black-start review: inverter capability, SoC floor, load and PV recharge | node + browser |
| 11 | `storage.islanding` | Islanding review flags missing neutral bond, passive anti-islanding and old listings | node + browser |
| 12 | `storage.transferSwitch` | Transfer switch compatibility | node + browser |
| 13 | `storage.hybridCompat` | Hybrid inverter ↔ battery compatibility (voltage window, protocol, approved list) | node + browser |
| 14 | `storage.parallelCompat` | Parallel battery compatibility (model, capacity, age, firmware, count) | node + browser |
| 15 | `storage.firmwareCompat` | Firmware matrix matching with version comparison and upgrade target | node + browser |
| 16 | `storage.sohTrend` | SoH trend regression projects the 70 % date and counts sudden drops | node + browser |
| 17 | `storage.imbalance` | Cell imbalance detection with warning and fault thresholds | node + browser |
| 18 | `storage.temperature` | Temperature alerts: cold-charge block, derate and alarm | node + browser |
| 19 | `storage.recall` | Recall matching by make, model pattern, serial range and manufacture date | node + browser |
| 20 | `storage.replacement` | Replacement planning from the SoH trend or the forecast with a sinking fund | node + browser |
| 21 | `storage.recycling` | Recycling record validation and stewardship note | node + browser |
| 22 | `storage.reserve` | Reserve configuration splits backup/VPP reserve from the cycling window | node + browser |
| 23 | `storage.stormPrep` | Storm preparation charging plan: energy needed, grid vs PV, start time | node + browser |
| 24 | `storage.expansion` | Storage expansion scenarios rank by payback on extra stored energy | node + browser |

## domain/survey (35)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `survey.schema` | Guided survey schema with six sections and typed fields | node + browser |
| 2 | `survey.validate` | Completeness validation reports missing required fields and errors | node + browser |
| 3 | `survey.validate.conditional` | Battery location becomes required when a battery is in scope | node + browser |
| 4 | `survey.photo.record` | Geotagged photo records validate coordinates, source and time | node + browser |
| 5 | `survey.photo.near` | Photos near the site by haversine distance and tag coverage | node + browser |
| 6 | `survey.polygon.area` | Polygon area by the shoelace formula | node + browser |
| 7 | `survey.polygon.edges` | Roof outline from measured edges with closure error | node + browser |
| 8 | `survey.pitch` | Pitch from rise/run and slope/run; slope area | node + browser |
| 9 | `survey.azimuth` | Azimuth from bearing (with declination) and from the eave edge | node + browser |
| 10 | `survey.roofPlane` | Roof plane assembled from field measurements | node + browser |
| 11 | `survey.material` | Roof material classification from free text | node + browser |
| 12 | `survey.condition` | Roof condition score, actions and installability | node + browser |
| 13 | `survey.structuralLoad` | Structural load check: panel mass per m² against the allowance | node + browser |
| 14 | `survey.setbacks` | Setbacks reduce the usable rectangle | node + browser |
| 15 | `survey.exclusions` | Exclusion zones remove the modules they overlap | node + browser |
| 16 | `survey.pointCloud.parse` | Point cloud parser accepts CSV / XYZ and skips bad lines | node + browser |
| 17 | `survey.pointCloud.fit` | Least-squares plane fit recovers pitch and azimuth from drone/LiDAR points | node + browser |
| 18 | `survey.pointCloud.segment` | Two roof planes segmented from one cloud | node + browser |
| 19 | `survey.satelliteTile` | Satellite tile coordinates and URL template | node + browser |
| 20 | `survey.planes.summary` | Multiple roof planes summarised and ranked | node + browser |
| 21 | `survey.revision.diff` | Revision diff lists added, removed and changed design fields | node + browser |
| 22 | `survey.approval` | Approval signature bound to a content hash; edits invalidate it | node + browser |
| 23 | `survey.assumptions` | Assumption annotations with verification status and disclosure text | node + browser |
| 24 | `survey.windRegion` | Wind region classification | node + browser |
| 25 | `survey.corrosion` | Corrosion category (AS 4312) drives fastener specification | node + browser |
| 26 | `survey.bushfire` | Bushfire attack level from vegetation, distance and slope | node + browser |
| 27 | `survey.flood` | Flood exposure sets the minimum equipment height | node + browser |
| 28 | `survey.heritage` | Heritage constraints require a permit and design guidance | node + browser |
| 29 | `survey.access` | Site access constraints: hoist, scaffold, parking | node + browser |
| 30 | `survey.fallProtection` | Fall protection controls by height, pitch and edge protection | node + browser |
| 31 | `survey.constraintRow` | Classified constraints map onto the site_constraints register | node + browser |
| 32 | `survey.clearance` | Equipment clearance check finds overlaps, short clearances and out-of-bounds items | node + browser |
| 33 | `survey.takeoff` | Material takeoff from the array layout | node + browser |
| 34 | `survey.alternatives` | Design alternatives ranked by cost, yield, payback and fit | node + browser |
| 35 | `survey.traceability` | Survey-to-design traceability flags design values with no survey source | node + browser |

## domain/tariffs (13)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `tariffs.parseDate` | Bill date formats | node + browser |
| 2 | `tariffs.lineItems` | Bill line-item extraction with quantity, rate, amount and kind | node + browser |
| 3 | `tariffs.parseBill` | Bill import finds retailer, NMI, period, kWh, amount and reconciles totals | node + browser |
| 4 | `tariffs.nem12` | NEM12 interval import (200/300 records, two channels, quality flags) | node + browser |
| 5 | `tariffs.profileFromIntervals` | Hourly profile from 30-minute intervals with month/weekend filters | node + browser |
| 6 | `tariffs.reconstruct` | Profile reconstruction from bills alone with seasonal split | node + browser |
| 7 | `tariffs.effectivePlan` | Tariff effective-date tracking picks the version in force | node + browser |
| 8 | `tariffs.rateAt` | Time-of-use, weekend and dynamic rates | node + browser |
| 9 | `tariffs.simulate.flat` | Flat plan simulation: energy + supply − feed-in | node + browser |
| 10 | `tariffs.simulate.demand` | Demand charge modelling from monthly peaks with battery peak shaving | node + browser |
| 11 | `tariffs.simulate.tou` | ToU simulation splits the bill by window and prices weekends off-peak | node + browser |
| 12 | `tariffs.comparePlans` | Retailer plan comparison ranks plans on the same usage with savings vs current | node + browser |
| 13 | `tariffs.planFromRegister` | Tariff register rows become plans | node + browser |

## domain/workflows (18)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `workflow.definitionModel` | Definitions validate (ids, types, trigger, nested branches, join targets) and the editor helpers add, move and remove steps | node + browser |
| 2 | `workflow.eventTrigger` | Emitting an event starts every published workflow whose trigger matches (exact or wildcard) with the payload as input | node + browser |
| 3 | `workflow.scheduleTrigger` | Scheduled workflows (hourly, daily at an hour, weekly on a day, every N minutes) start on tick when due and never twice for one slot | node + browser |
| 4 | `workflow.conditionBranch` | Condition steps evaluate comparisons, contains/in/matches and all/any/not combinations against the input and earlier outputs, then run one branch | node + browser |
| 5 | `workflow.parallelBranches` | Parallel steps run every branch each tick and complete when all branches are done; a failing branch fails the run | node + browser |
| 6 | `workflow.dependencyJoin` | Join steps wait until every step they depend on is done and record what they are waiting for | node + browser |
| 7 | `workflow.delaySteps` | Delay steps sleep for their minutes and wake on the first tick at or after the wake time | node + browser |
| 8 | `workflow.approvalSteps` | Approval steps wait for a decision; approving continues, rejecting fails the run, and the decision is logged with who and when | node + browser |
| 9 | `workflow.timeoutHandling` | Steps time out after their own or the workflow.timeoutMinutes policy; timeout blocks bound nested steps; approvals can auto-approve or skip on timeout | node + browser |
| 10 | `workflow.compensation` | When a run fails, registered compensations (explicit steps and action compensate hooks) run in reverse order; failures in compensation are recorded | node + browser |
| 11 | `workflow.versionHistory` | Every save bumps the version and keeps the previous body; rollback creates a new version from an old one; saving returns a published workflow to draft | node + browser |
| 12 | `workflow.publicationApproval` | Workflows run only when published; publication is requested by one person and approved by another; rejection returns to draft | node + browser |
| 13 | `workflow.executionHistory` | Runs keep who started them, the trigger, the input, every step state and a timestamped log; the history filters by workflow, status and mode | node + browser |
| 14 | `workflow.failureReplay` | A failed run can be replayed from the failed step: completed steps keep their outputs and are not re-run | node + browser |
| 15 | `workflow.testMode` | Test mode runs unpublished workflows, records every intended action with resolved parameters, and never calls handlers | node + browser |
| 16 | `workflow.executionQuota` | Live runs count against the workflow.executionQuota policy per UTC day; the quota refuses the next run and resets the next day | node + browser |
| 17 | `workflow.ownershipTransfer` | Only the owner (or an admin) can transfer a workflow; transfers are journaled | node + browser |
| 18 | `workflow.usageAnalytics` | Analytics report runs, success rate, average duration, failures by step, actions and triggers per workflow and overall | node + browser |

## domain/yield (8)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `yield.cityYield` | CEC city yield table | node + browser |
| 2 | `yield.annualYield` | Annual yield with orientation and losses | node + browser |
| 3 | `yield.monthlyYield` | Monthly yield distribution sums to annual | node + browser |
| 4 | `yield.financials` | Payback, NPV, IRR and lifetime savings | node + browser |
| 5 | `yield.irr` | IRR solver | node + browser |
| 6 | `yield.lcoe` | LCOE | node + browser |
| 7 | `yield.co2Offset` | CO₂ offset estimate | node + browser |
| 8 | `yield.selfConsumption` | Self-consumption with battery | node + browser |

## game/assets (5)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `game.assets.manifest` | The asset manifest names every CC0 kit model the town uses, with houses, trees and landmark models mapped | browser |
| 2 | `game.assets.packEmbedded` | A model shipped as JSON with its data embedded is repacked in memory as a binary model, so nothing has to be fetched from a data: address (which the Claude page forbids) | browser |
| 3 | `game.assets.fallback` | Before anything loads, instances are null and the status says so, so the town can fall back to its procedural look | browser |
| 4 | `game.assets.fit` | fitTo scales an object to a footprint and stands it on the ground | browser |
| 5 | `game.assets.load` | Models load from the site (GLB), clone with shadows, and rigged characters come with their animations | browser |

## game/awareness (5)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `game.aware.greet` | Minions turn to face the player and greet them once per approach | browser |
| 2 | `game.aware.conversation` | Minions sharing the campfire talk to each other and gain social | browser |
| 3 | `game.aware.shelter` | A storm sends everyone indoors; clearing it sends them back | browser |
| 4 | `game.aware.notice` | Idle crew near a job house remark on what it needs | browser |
| 5 | `game.aware.cooldowns` | Greetings and notices respect cooldowns | browser |

## game/behaviour (7)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `game.behaviour.lastAction` | Last self-chosen action is read from the agent log | node + browser |
| 2 | `game.behaviour.work` | An agent with a job task walks to that house | node + browser |
| 3 | `game.behaviour.rest` | Resting or night sends agents to the guild bunks | node + browser |
| 4 | `game.behaviour.places` | Study → library, break → cafe, social → campfire, inspect → yard | node + browser |
| 5 | `game.behaviour.spotsSpread` | Agents take different spots at the same place | node + browser |
| 6 | `game.behaviour.wander` | Idle minions spread across town and move haunts through the day | node + browser |
| 7 | `game.behaviour.bubble` | Speech bubbles from the feed or from an urgent need | node + browser |

## game/characters (6)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `game.chibi.build` | Procedural chibi character with hard hat, vest, arms, legs and tool | browser |
| 2 | `game.chibi.playerLook` | Player gets a distinct blue outfit and white hat | browser |
| 3 | `game.chibi.animations` | Nine animation states move the right parts | browser |
| 4 | `game.chibi.face` | Characters turn smoothly toward a heading | browser |
| 5 | `game.chibi.deterministicSkin` | Skin tone and hat derive from id and role deterministically | browser |
| 6 | `game.chibi.rigged` | With the character kit loaded, minions are rigged models with a hard hat, a vest stripe and real walk/sit/pick-up clips driven by the mixer | browser |

## game/crowd (2)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `game.crowd.instanced` | The crowd is three instanced draws for up to 600 workers, split over the campus, yard, square and park | browser |
| 2 | `game.crowd.walks` | Workers walk toward waypoints and the headcount follows the simulation | browser |

## game/districts (2)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `game.neighbourhood.instanced` | Every suburb lot gets an instanced background house (fences, parked cars) and a job taking the lot hides it | browser |
| 2 | `game.districts.build` | Districts build with whatever models are loaded and report what is missing | browser |

## game/game (15)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `game.growth.townGrows` | Signed-off work grows the town: new sites are surveyed, built up stage by stage and finished in the 3D town, and the minimap and tracker follow | browser |
| 2 | `game.interiors.minionsGoInside` | A minion whose work is in a building walks to its door, goes inside to a spot, and comes back out when the work moves elsewhere | browser |
| 3 | `game.interiors.playerSeesCrewInside` | Inside a room the player is confined by its walls, sees how many of the crew are there, and can talk to them | browser |
| 4 | `game.start` | The game starts with the town, the player, the crew and job houses | browser |
| 5 | `game.clockDrivesWorld` | Simulated clock drives day/night and weather in the world | browser |
| 6 | `game.tutorialChain` | In-world tutorial objectives complete in order and pay credits | browser |
| 7 | `game.houseAppears` | Creating a job raises a house with a quest marker | browser |
| 8 | `game.floatingRewards` | Completed tasks and level-ups float reward text in the world | browser |
| 9 | `game.interactKey` | E interacts with whatever is in front of the player | browser |
| 10 | `game.minimap` | Town minimap with player, crew, houses and markers | browser |
| 11 | `game.clickSelect` | Clicking a minion selects them and opens their sheet | browser |
| 12 | `game.soundHooks` | World events trigger sound cues when sound is on | browser |
| 13 | `game.hudToggle` | Shift+Z hides the HUD overlay | browser |
| 14 | `game.realSites` | Mirrored real sites get houses on suburb lots, suburb labels in the overlay and the player can travel to a site or suburb | browser |
| 15 | `game.persistPosition` | Player position is remembered between sessions | browser |

## game/growth (6)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `game.growth.lots` | Expansion lots fill the four corner blocks, clear of roads, districts and the skyline ring | node + browser |
| 2 | `game.growth.points` | Build points come from sign-offs, real sites, installs, population, index and days – never from nothing | node + browser |
| 3 | `game.growth.plan` | Points build plots one stage at a time, the next site is surveyed while the last one is framed, and more points never un-build | node + browser |
| 4 | `game.growth.changes` | Each survey, stage and finished building is reported once as the plan moves | node + browser |
| 5 | `game.growth.builders` | By day one idle minion in four walks to the live site and works on it; busy, sleeping and night-time minions do not | node + browser |
| 6 | `game.growth.inputs` | Inputs are read from the world and the real business model | node + browser |

## game/growth-scene (2)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `game.growthScene.stages` | Each plot is drawn for its stage – stakes, slab, frame, then the finished building – and only changed plots are rebuilt | browser |
| 2 | `game.growthScene.reload` | A reload draws the town as it stands, with no construction animation replayed | browser |

## game/interact (5)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `game.interact.markers` | WoW-style ! and ? markers float over job houses | browser |
| 2 | `game.interact.house` | Standing at a house and pressing E opens that job | browser |
| 3 | `game.interact.npc` | Talking to a crew member opens chat and they remember it | browser |
| 4 | `game.interact.landmark` | E at a building door takes you inside; the terminal inside opens its window (library → Codex); E at the exit brings you back to the street | browser |
| 5 | `game.interact.labels` | Landmark labels describe what each building does | browser |

## game/interior-scene (2)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `game.interiorScene.build` | Every room is built into the scene: floor, walls with a doorway, lamps, furniture, a terminal and an exit sign | browser |
| 2 | `game.interiorScene.shapes` | Built-in furniture stands on the floor and fits its footprint (beds, shelves, desks, racks, pallets) | browser |

## game/interiors (5)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `game.interiors.rooms` | Seven buildings have real interiors: walls with a door, furniture, work spots, a terminal and an exit | node + browser |
| 2 | `game.interiors.walkable` | Every work spot, entrance, exit and terminal approach is clear of furniture and inside the walls | node + browser |
| 3 | `game.interiors.apart` | Rooms sit far from the town and from each other; a position resolves to its room | node + browser |
| 4 | `game.interiors.route` | A minion heading for work inside walks to the street door, steps in, takes a spot for its activity; leaving, it walks to the exit and steps out | node + browser |
| 5 | `game.interiors.obstacles` | Room walls leave the doorway open and block everywhere else | node + browser |

## game/layout (3)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `game.layout.districts` | Five outer districts – Ultron Campus, Old Town, Industrial Yard, Solar Park and the civic corners – with hundreds of placements and streetlights | node + browser |
| 2 | `game.layout.sizes` | Size targets come from the model name, so Tripo models land at sensible metres | node + browser |
| 3 | `game.layout.obstacles` | Blocking placements become obstacle boxes for steering | node + browser |

## game/npcs (7)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `game.npcs.spawn` | Every crew member spawns as a chibi with a nameplate | browser |
| 2 | `game.npcs.walkToWork` | An agent assigned to a job walks to that house and works | browser |
| 3 | `game.npcs.restAtNight` | At night the crew sleeps at the guild hall | browser |
| 4 | `game.npcs.bubbles` | Crew speak in bubbles when something happens | browser |
| 5 | `game.npcs.needsWidget` | Hovering or selecting a minion shows their needs widget | browser |
| 6 | `game.npcs.roster` | The whole 24-minion roster walks the town; townsfolk plates look different | browser |
| 7 | `game.npcs.nearest` | Nearest crew member lookup for interaction | browser |

## game/overlay (5)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `game.overlay.anchors` | Overlay items project 3D anchors to screen positions | browser |
| 2 | `game.overlay.distanceCull` | Far-away plates are hidden | browser |
| 3 | `game.overlay.floatText` | Floating reward text animates and removes itself | browser |
| 4 | `game.overlay.needsWidget` | Sims-style needs widget with six bars | browser |
| 5 | `game.overlay.widgets` | Nameplate, bubble, quest marker and key prompt widgets | browser |

## game/player (7)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `game.player.move` | WASD moves the player relative to the camera | browser |
| 2 | `game.player.collide` | Buildings block the player | browser |
| 3 | `game.player.clickToMove` | Click-to-move walks to the point and calls back on arrival | browser |
| 4 | `game.player.camera` | Third-person camera orbits and zooms | browser |
| 5 | `game.player.jump` | Space jumps with gravity | browser |
| 6 | `game.player.axis` | Analog axis input (touch joystick) moves the player | browser |
| 7 | `game.player.worldBounds` | The player cannot leave the town | browser |

## game/scene (7)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `game.scene.engine` | WebGL engine renders a frame | browser |
| 2 | `game.scene.dayNight` | Sun, sky, fog and lamps follow the world clock phase | browser |
| 3 | `game.scene.weather` | Storms rain and darken the sky; heatwaves warm it | browser |
| 4 | `game.scene.town` | Town builds ground, roads, square, ten landmarks, trees and lamps | browser |
| 5 | `game.scene.houses` | One house per job; it builds up with the job stage | browser |
| 6 | `game.scene.quality` | Graphics quality: shadows and pixel ratio switch at runtime | browser |
| 7 | `game.scene.picking` | Ground and object picking from screen coordinates | browser |

## game/steer (5)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `game.steer.arrive` | Arrive steering reaches the target and stops | node + browser |
| 2 | `game.steer.avoid` | Movement slides around boxes instead of entering them | node + browser |
| 3 | `game.steer.resolve` | Collision resolution pushes out of boxes | node + browser |
| 4 | `game.steer.allowInside` | Agents may enter the building they are visiting | node + browser |
| 5 | `game.steer.helpers` | Distance, heading, clamping and wander helpers | node + browser |

## game/touch (2)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `game.touch.joystick` | Virtual joystick drives the player analog axis | browser |
| 2 | `game.touch.buttons` | Interact and jump buttons | browser |

## game/town (12)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `game.town.landmarks` | Ten landmark buildings, each bound to a window | node + browser |
| 2 | `game.town.lots` | Twenty residential lots ring the town | node + browser |
| 3 | `game.town.lotForJob` | Jobs get stable lots | node + browser |
| 4 | `game.town.door` | Door positions face the street | node + browser |
| 5 | `game.town.obstacles` | Obstacle boxes include landmarks and job houses | node + browser |
| 6 | `game.town.houseState` | House build state follows the job stage | node + browser |
| 7 | `game.town.spots` | Behaviour spots for bunks, desks, shelves, fire, cafe, yard | node + browser |
| 8 | `game.town.roadsTrees` | Roads (town and suburb streets) and trees are laid out | node + browser |
| 9 | `game.town.district` | A skyline district rings the town beyond the suburbs | node + browser |
| 10 | `game.town.suburbLots` | Over 300 suburb lots line the outer streets, each facing its street | node + browser |
| 11 | `game.town.assignLots` | Real jobs are grouped by suburb into neighbouring lots; legacy jobs keep the inner ring | node + browser |
| 12 | `game.town.spotsForRoster` | Enough bunks, desks and seats for the whole 24-minion roster | node + browser |

## shell (23)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `shell.registerWindows` | All window modules register with the window manager | browser |
| 2 | `shell.topbar` | Top bar shows clock, speed, credits and level | browser |
| 3 | `shell.bell` | Notification bell shows the unread count | browser |
| 4 | `shell.dayPhase` | Backdrop phase follows the world clock | browser |
| 5 | `shell.hotbar` | Nine-slot hotbar toggles windows and highlights open ones | browser |
| 6 | `shell.hotbarAssign` | Right-click a hotbar slot to assign a window | browser |
| 7 | `shell.microMenu` | Micro-menu buttons for the main windows | browser |
| 8 | `shell.minimap` | Minimap draws jobs and home and opens the map | browser |
| 9 | `shell.dockFeed` | Dock shows crew events as they happen | browser |
| 10 | `shell.dockConsole` | Console runs slash commands from the dock | browser |
| 11 | `shell.dockChat` | Plain text in the dock talks to the crew | browser |
| 12 | `shell.palette` | Command palette searches and runs commands | browser |
| 13 | `shell.commands` | Built-in commands (job new, skip, stats, features) | browser |
| 14 | `shell.keybinds` | Keyboard toggles windows, pauses the clock and cycles | browser |
| 15 | `shell.hotbarKeys` | Number keys trigger hotbar slots | browser |
| 16 | `shell.eventToasts` | Achievements and level-ups raise toasts | browser |
| 17 | `shell.toastDedupe` | Identical world-event toasts are not repeated within a minute | browser |
| 18 | `shell.autosave` | Autosave persists world and open windows | browser |
| 19 | `shell.restoreSession` | Reopens the windows from the last session | browser |
| 20 | `shell.theme` | Themes apply to the document | browser |
| 21 | `shell.onboarding` | First-run onboarding captures profile and opens the dashboard | browser |
| 22 | `shell.policyHooks` | Policies apply: high contrast and text scale hit the body, a flagged-off window refuses to open, run mode follows automation policy | browser |
| 23 | `shell.sessionTimeout` | Idle past the policy warns, then locks and saves; activity resumes | browser |

## sim/agent (10)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `agent.create` | Agent creation with deterministic traits | node + browser |
| 2 | `agent.assignAndWork` | Assigned task progresses and completes with XP | node + browser |
| 3 | `agent.idleBehaviour` | Idle agent chooses self-care actions | node + browser |
| 4 | `agent.observeAutonomy` | Observe autonomy never works tasks | node + browser |
| 5 | `agent.reflection` | Agent reflects after important memories | node + browser |
| 6 | `agent.meta` | Agents carry roster metadata (title, specialties, hired flag) | node + browser |
| 7 | `agent.serialise` | Agent round-trips through JSON | node + browser |
| 8 | `agent.efficiency` | Efficiency combines needs and traits | node + browser |
| 9 | `agent.genes` | Agents carry DNA, family fields and skill aptitudes that scale XP; all of it round-trips | node + browser |
| 10 | `agent.installBlocked` | Storm blocks install tasks | node + browser |

## sim/dialogue (8)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `dialogue.greeting` | Mood-based greeting | node + browser |
| 2 | `dialogue.traitLine` | Trait flavour lines | node + browser |
| 3 | `dialogue.reply.status` | Status reply reports mood and lowest need | node + browser |
| 4 | `dialogue.reply.skills` | Skills reply | node + browser |
| 5 | `dialogue.reply.standards` | Crew quote standard clauses when asked about the rules | node + browser |
| 6 | `dialogue.reply.intro` | Crew introduce themselves with title and specialties | node + browser |
| 7 | `dialogue.replyWithLlm.fallback` | LLM hook with template fallback | node + browser |
| 8 | `dialogue.replyWithLlm.hook` | LLM hook used when available | node + browser |

## sim/economy (5)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `economy.rewards` | Reward table and upgrade catalogue | node + browser |
| 2 | `economy.earn` | Earn credits (append-only ledger) | node + browser |
| 3 | `economy.spend` | Spend on upgrades with validation | node + browser |
| 4 | `economy.effects` | Upgrade effect aggregation | node + browser |
| 5 | `economy.summary` | Ledger summary | node + browser |

## sim/epochs (2)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `epochs.ladder` | Twenty-four company epochs with rising thresholds, each with a theme and a gift | node + browser |
| 2 | `epochs.progress` | The company index places the business on the ladder with progress to the next milestone | node + browser |

## sim/events (6)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `events.prng` | Seeded PRNG reproducibility | node + browser |
| 2 | `events.rollEvent` | Weighted world event roll | node + browser |
| 3 | `events.catalogue` | World event catalogue | node + browser |
| 4 | `events.questsForJob` | Quest generated from job stage | node + browser |
| 5 | `events.achievements` | Achievement evaluation | node + browser |
| 6 | `events.achievementCatalogue` | Achievement catalogue (15) | node + browser |

## sim/genetics (4)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `genes.dna` | Every minion carries deterministic digital DNA (768 base pairs over 23 loci) | node + browser |
| 2 | `genes.traits` | Loci project to stable traits in [0, 1]; the named personality traits and skill aptitudes derive from them | node + browser |
| 3 | `genes.breed` | Breeding is crossover plus mutation: children are related to both parents and never identical to either | node + browser |
| 4 | `genes.appearance` | Looks (hue, height, build, skin) come from the genes so families resemble each other | node + browser |

## sim/lifecycle (4)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `life.stages` | Minions age through infant, child, adolescent, adult and elder with rising capability; founders arrive grown | node + browser |
| 2 | `life.social` | Encounters build friendships or rivalries from genetic compatibility and can turn close adult friends into partners | node + browser |
| 3 | `life.breed` | Partners breed a child that inherits genes, looks, two traits, a quarter of each parent's skills and a surname; family links and cooldowns apply | node + browser |
| 4 | `life.death` | Only the very old die, probabilistically past their genetic lifespan; the family tree lists the living and the remembered | node + browser |

## sim/memory (7)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `memory.tokenize` | Tokeniser with stop words | node + browser |
| 2 | `memory.scoreImportance` | Importance heuristic | node + browser |
| 3 | `memory.addAndRecent` | Add memories and list recent | node + browser |
| 4 | `memory.retrieve` | Retrieval by relevance/recency/importance | node + browser |
| 5 | `memory.capacity` | Capacity bound | node + browser |
| 6 | `memory.reflect` | Reflection synthesises insights from failures | node + browser |
| 7 | `memory.serialise` | Serialise and restore | node + browser |

## sim/narrative (6)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `narrative.archetypes` | Eight archetypes assigned from role, specialties and genes, deterministically | node + browser |
| 2 | `narrative.journey` | A journey has two quests, a path, secrets, fears, desires and a stage that advances with breakthroughs | node + browser |
| 3 | `narrative.seed` | Conflicts and debates are seeded from the archetypes present | node + browser |
| 4 | `narrative.worldStories` | The world writes a story into its feed every twelve hours and the chronicle round-trips | node + browser |
| 5 | `narrative.deterministic` | The same seed tells the same story | node + browser |
| 6 | `narrative.summary` | The summary counts archetypes, conflicts, debates, discoveries, culture, breakthroughs and the evolution stage | node + browser |

## sim/needs (7)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `needs.curves` | Response curves (linear, quadratic, sqrt, logistic, inverse) | node + browser |
| 2 | `needs.create` | Create needs in range | node + browser |
| 3 | `needs.decay` | Needs decay with trait modifiers | node + browser |
| 4 | `needs.applyEffects` | Apply activity effects with clamping | node + browser |
| 5 | `needs.urgency` | Urgency ranking | node + browser |
| 6 | `needs.mood` | Mood and moodlets | node + browser |
| 7 | `needs.efficiency` | Efficiency multiplier | node + browser |

## sim/planner (7)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `planner.scoreAction` | Utility scoring with need, trait and skill considerations | node + browser |
| 2 | `planner.chooseAction` | Best action selection | node + browser |
| 3 | `planner.chooseAction.explore` | Weighted-random exploration among top actions | node + browser |
| 4 | `planner.novelty` | Recently done actions are discounted | node + browser |
| 5 | `planner.goap` | GOAP plan to claim STCs | node + browser |
| 6 | `planner.goap.satisfied` | GOAP returns empty plan when goal already met | node + browser |
| 7 | `planner.goap.impossible` | GOAP reports impossible goals | node + browser |

## sim/programme (4)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `programme.load` | The programme loads its items, classifies dependencies for specs, and reports counts by status and domain | node + browser |
| 2 | `programme.sweepAndSign` | Sweeping queues items into the workforce with library citations; the workforce signs them off and specs get written | node + browser |
| 3 | `programme.modes` | Run modes: full feeds the queue, test feeds five, paused feeds none | node + browser |
| 4 | `programme.verifyAndPersist` | Self-test results verify live items; state round-trips through the world save | node + browser |

## sim/roster (5)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `roster.legacy` | All 24 original minions are in the roster with tiers, modes and specialties | node + browser |
| 2 | `roster.mapping` | Specialties map to solar roles, traits and starting skills | node + browser |
| 3 | `roster.founding` | Six founding crew are hired; the rest can be recruited by tier cost | node + browser |
| 4 | `roster.portraits` | Every minion has an identicon portrait path | node + browser |
| 5 | `roster.uniqueTitles` | Every minion has a distinct solar title | node + browser |

## sim/shifts (7)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `shifts.shifts` | Three shifts cover the clock: 07–15, 15–23, 23–07 | node + browser |
| 2 | `shifts.assignment` | Crew are spread across the shifts in roster order and get a work cycle from their traits | node + browser |
| 3 | `shifts.pickTask` | Study tasks match expertise: easy ones fall away as a minion grows, hard ones need a base | node + browser |
| 4 | `shifts.world` | Over a day the crew study on shift, earn credits and XP, take breaks on their cycle and the purse round-trips | node + browser |
| 5 | `shifts.library` | With a library on the shelf, each finished study task reads a real passage into the minion's memory | node + browser |
| 6 | `shifts.board` | The roster board shows every shift, who is on it and what they are doing | node + browser |
| 7 | `shifts.spending` | Minions spend their purse in the shop and the benefit lands on needs, skills or learning speed | node + browser |

## sim/skills (7)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `skills.definitions` | Skill tree (8 skills) | node + browser |
| 2 | `skills.levelCurve` | Level curve and progress | node + browser |
| 3 | `skills.awardXp` | Award XP with level-up detection | node + browser |
| 4 | `skills.rank` | Rank titles | node + browser |
| 5 | `skills.maxLevel` | Level cap | node + browser |
| 6 | `skills.skillForTask` | Task tag → skill mapping | node + browser |
| 7 | `skills.successChance` | Success probability from skill vs difficulty | node + browser |

## sim/social (5)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `social.approach` | Minions greet the player by mood, task and whether they are hired | node + browser |
| 2 | `social.conversation` | Two minions hold a conversation drawn from memories and specialties | node + browser |
| 3 | `social.standardsTopic` | Campfire talk includes standards questions answered from the Codex | node + browser |
| 4 | `social.shelter` | Storm shelter assignments spread across guild, cafe and library | node + browser |
| 5 | `social.notice` | Idle crew remark on jobs that need attention, by stage | node + browser |

## sim/suggestions (5)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `suggest.jobState` | Planner state derived from job and design | node + browser |
| 2 | `suggest.nextAction` | Next action from the GOAP plan | node + browser |
| 3 | `suggest.done` | No suggestion for a complete job | node + browser |
| 4 | `suggest.fromAgents` | Agents under suggest/semi/full autonomy propose actions | node + browser |
| 5 | `suggest.labels` | Every planner action has a label and a target window | node + browser |

## sim/traits (5)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `traits.catalogue` | Trait catalogue (8 traits) | node + browser |
| 2 | `traits.actionWeight` | Trait action weighting | node + browser |
| 3 | `traits.decayModifiers` | Trait decay modifiers combine | node + browser |
| 4 | `traits.multipliers` | Error/speed/XP multipliers | node + browser |
| 5 | `traits.fromSeed` | Deterministic traits from seed | node + browser |

## sim/workforce (7)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `workforce.hierarchy` | Ultron leads a chief of staff, twelve managers drawn from the named crew, and a thousand workers in teams | node + browser |
| 2 | `workforce.deterministic` | The same seed produces the same workforce | node + browser |
| 3 | `workforce.pipeline` | Every task walks research → execute → audit → review → sign-off with hand-offs between teams | node + browser |
| 4 | `workforce.rework` | A failed audit sends the task back to the executing team and counts a rejection | node + browser |
| 5 | `workforce.sweep` | The sweep turns open job tasks, business findings and library books into tasks routed to the right teams | node + browser |
| 6 | `workforce.world` | The world runs the workforce: work sweeps in every six hours, flows through the teams, and the state round-trips | node + browser |
| 7 | `workforce.board` | The board lists open tasks by priority with their current stage and team | node + browser |

## sim/world (14)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `world.recruit` | Townsfolk minions can be recruited into the crew for credits | node + browser |
| 2 | `world.create` | World with seeded clock and ledger | node + browser |
| 3 | `world.addAgentAndJob` | Add agents and jobs | node + browser |
| 4 | `world.assignNextTask` | Assign next open stage task | node + browser |
| 5 | `world.tick` | Tick advances time, agents and completes job tasks | node + browser |
| 6 | `world.events` | World events roll over time | node + browser |
| 7 | `world.quests` | Quests derived from open jobs | node + browser |
| 8 | `world.recordResults` | Checklist/commissioning results earn credits and achievements | node + browser |
| 9 | `world.serialise` | World round-trips through JSON | node + browser |
| 10 | `world.lifecycle` | Over time minions befriend each other, pair up and have children who grow, inherit and can be recruited when grown | node + browser |
| 11 | `world.death` | The old die and are remembered at the memorial; the next child born carries their soul and a share of their skills | node + browser |
| 12 | `world.arrangeMatch` | The player can arrange a match between two adults for credits; family and the already-partnered are refused | node + browser |
| 13 | `world.epoch` | The world reports its company epoch from installed work, crew and resolved findings | node + browser |
| 14 | `world.inferTag` | Task title → skill tag inference | node + browser |

## windows/account (7)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `win.account.noServer` | Without a server the window says accounts are unavailable and takes a server address; nothing is simulated | browser |
| 2 | `win.account.noAnswer` | When a server address is set but nothing answers there, the window says so and offers no sign-in form; Try again finds a server that has come up | browser |
| 3 | `win.account.signIn` | Register from the window, sign out, be refused with a wrong password, and sign in again | browser |
| 4 | `win.account.secondFactor` | The code field appears only when the server asks for a second factor, and the code completes the sign-in | browser |
| 5 | `win.account.profile` | Name, time zone and photo are saved to the server and shown back; the photo can be removed | browser |
| 6 | `win.account.loginHistory` | The sign-ins tab shows each device with a way to sign it out, and the login history with its figures | browser |
| 7 | `win.account.security` | Administrators see security events and service objectives; an ordinary account is told the views are not for it | browser |

## windows/achievements (3)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `win.ach.grid` | Achievement grid with progress | browser |
| 2 | `win.ach.progress` | Progress toward locked achievements | node + browser |
| 3 | `win.ach.coverage` | Every achievement has a progress rule | node + browser |

## windows/analytics (3)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `win.analytics.pipeline` | Pipeline kW, STC exposure and quoted value | browser |
| 2 | `win.analytics.utilisation` | Crew utilisation and first-time quality | browser |
| 3 | `win.analytics.render` | Analytics dashboard renders charts and tables | browser |

## windows/business (4)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `win.business.empty` | Business HQ explains how to connect when no model is loaded and can load the example | browser |
| 2 | `win.business.overview` | Overview shows the health score, money, work, customer and document KPIs with top findings | browser |
| 3 | `win.business.pipeline` | Pipeline tab lays real jobs out by stage with values and channel shares | browser |
| 4 | `win.business.connectors` | Connectors tab lists each source with record counts and sync time | browser |

## windows/calendar (3)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `win.calendar.upcoming` | Upcoming tab groups real events by day with meet links and clash count | browser |
| 2 | `win.calendar.unscheduled` | To-schedule tab lists sold work orders without a booking, by value | browser |
| 3 | `win.calendar.meetings` | Meetings tab shows attendance of the weekly jobs meeting and the lead-farm numbers | browser |

## windows/character (7)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `win.character.header` | Level, title and XP bar | browser |
| 2 | `win.character.saveProfile` | Edit and save the installer profile | browser |
| 3 | `win.character.zoneHint` | Postcode shows STC zone and state live | browser |
| 4 | `win.character.locale` | Switching language re-renders the chrome | browser |
| 5 | `win.character.stats` | Statistics sheet | browser |
| 6 | `win.character.titles` | Titles from levels and achievements | browser |
| 7 | `win.character.equipment` | Equipment shows owned upgrades | browser |

## windows/chat (6)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `win.chat.greeting` | Crew member greets you | browser |
| 2 | `win.chat.sendReply` | Send a message and get a mood-aware reply | browser |
| 3 | `win.chat.memoryRecall` | Agent recalls memories in conversation | browser |
| 4 | `win.chat.switchAgent` | Switch conversation partner | browser |
| 5 | `win.chat.channel` | Crew channel shows agent events | browser |
| 6 | `win.chat.llmOptional` | LLM replies are optional and detected at runtime | node + browser |

## windows/checklists (9)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `win.check.applicable` | Applicable checklists derived from the job | browser |
| 2 | `win.check.answer` | Answer items pass/fail/na and persist on the job | browser |
| 3 | `win.check.evidence` | Evidence notes per item | browser |
| 4 | `win.check.submit` | Submitting a PASS records stats and credits | browser |
| 5 | `win.check.incompleteBlocked` | Incomplete checklists cannot be submitted | browser |
| 6 | `win.check.switch` | Switch between applicable checklists | browser |
| 7 | `win.check.summary` | Per-job checklist summary | browser |
| 8 | `win.check.catalogue` | Checklist catalogue with clause references | browser |
| 9 | `win.check.csv` | Checklist CSV export | node + browser |

## windows/chronicle (3)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `win.chronicle.stories` | The story feed shows the town's tales and a story can be told on demand | browser |
| 2 | `win.chronicle.journeys` | Every minion has a journey with archetype, quests, fears and desires; the archetype filter narrows the list | browser |
| 3 | `win.chronicle.conflicts` | Four seeded conflicts with intensity and three debates with positions | browser |

## windows/codex (10)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `win.codex.library` | Standards library with clause list | browser |
| 2 | `win.codex.selectStandard` | Switch between standards | browser |
| 3 | `win.codex.readClause` | Opening a clause logs it and counts toward achievements | browser |
| 4 | `win.codex.search` | Full-text search across clauses and checklist items | browser |
| 5 | `win.codex.searchJump` | Search hit jumps to the clause in the library | browser |
| 6 | `win.codex.contextQuery` | Clause links open the codex pre-searched | browser |
| 7 | `win.codex.jurisdictions` | Jurisdiction limits comparison table | browser |
| 8 | `win.codex.history` | Reading log with coverage | browser |
| 9 | `win.codex.bookmarks` | Bookmark clauses for quick return | browser |
| 10 | `win.codex.related` | Clause → checklist cross-references | node + browser |

## windows/commissioning (8)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `win.comm.sheet` | Thirteen-test commissioning sheet | browser |
| 2 | `win.comm.expected` | Expected Voc/Isc derived from context | browser |
| 3 | `win.comm.evaluate` | Readings are evaluated live against criteria | browser |
| 4 | `win.comm.record` | Recording a full PASS awards credits and stats | browser |
| 5 | `win.comm.incomplete` | Incomplete sheets are not recorded | browser |
| 6 | `win.comm.irradiance` | Low irradiance warning | browser |
| 7 | `win.comm.reference` | Acceptance criteria reference | browser |
| 8 | `win.comm.csv` | Commissioning CSV export | node + browser |

## windows/compliance (6)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `win.compliance.ask` | A question gets a tier, a court-safe answer, the five tests and a disclaimer | browser |
| 2 | `win.compliance.refusal` | Beyond the envelope the window shows the refusal and the conservative guidance | browser |
| 3 | `win.compliance.hierarchy` | Six tiers tabled and precedence resolved between two sources | browser |
| 4 | `win.compliance.as5033` | The AS/NZS 5033 check runs on the current job, saves the result into the design and counts the stat | browser |
| 5 | `win.compliance.validate` | The tier validator runs eight rules and names the governing failure | browser |
| 6 | `win.compliance.engines` | Engines tab: eight engines, the honest catalogue, crew capabilities and metrics | browser |

## windows/crew (14)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `win.crew.roster` | Crew cards with portraits, needs, mood and traits | browser |
| 2 | `win.crew.recruit` | Recruit townsfolk minions from the original roster for credits | browser |
| 3 | `win.crew.select` | Select a member from the roster | browser |
| 4 | `win.crew.skills` | Skill sheet with rarity ranks and progress | browser |
| 5 | `win.crew.autonomy` | Change autonomy level | browser |
| 6 | `win.crew.break` | Send on break restores energy and records memory | browser |
| 7 | `win.crew.training` | Training spends credits to raise the weakest skill | browser |
| 8 | `win.crew.assign` | Assign next task on the current job | browser |
| 9 | `win.crew.memorySearch` | Memory retrieval search | browser |
| 10 | `win.crew.reflect` | Force a reflection | browser |
| 11 | `win.crew.hire` | Hire with credits, traits and role | browser |
| 12 | `win.crew.hireNeedsCredits` | Hiring is refused without credits | browser |
| 13 | `win.crew.family` | Family tab shows population, the company epoch, the family tree, genes and lets the player arrange a match | browser |
| 14 | `win.crew.traitReference` | Trait reference table | browser |

## windows/dashboard (7)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `win.dashboard.overview` | Overview with credits, level, crew and jobs | browser |
| 2 | `win.dashboard.quickActions` | Quick actions open other windows | browser |
| 3 | `win.dashboard.crewLink` | Clicking a crew line opens that member | browser |
| 4 | `win.dashboard.eventBanner` | Active world event banner | browser |
| 5 | `win.dashboard.productWatch` | Product watch flags de-listed or expiring products on open jobs | browser |
| 6 | `win.dashboard.feed` | Filterable activity feed | browser |
| 7 | `win.dashboard.pipeline` | Pipeline charts (jobs and kW per stage) | browser |

## windows/dnsp (6)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `win.dnsp.candidates` | Operators offered match the job postcode | browser |
| 2 | `win.dnsp.prefill` | Form prefilled from the design and profile | browser |
| 3 | `win.dnsp.validation` | Live validation including export allowance | browser |
| 4 | `win.dnsp.save` | Application persists in the design | browser |
| 5 | `win.dnsp.lodge` | Lodging requires a valid application and ticks the task | browser |
| 6 | `win.dnsp.operators` | Operator reference table | browser |

## windows/documents (3)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `win.documents.packs` | Packs tab shows coverage KPIs and every Drive folder with its completeness and missing documents | browser |
| 2 | `win.documents.missing` | Missing tab lists installed sites without a pack with a jump to the site file | browser |
| 3 | `win.documents.standard` | Standard tab lists the ten required documents | browser |

## windows/finance (6)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `win.finance.overview` | Finance overview: position, P&L summary and revenue by customer | browser |
| 2 | `win.finance.receivables` | Receivables tab ages every invoice and links overdue ones to jobs | browser |
| 3 | `win.finance.pnl` | P&L tab lists income, cost of sales and every expense account with share of income | browser |
| 4 | `win.finance.invoices` | Invoices and bills tables with job links | browser |
| 5 | `win.finance.mix` | Invoices tab shows outstanding totals, what was sold by line-item kind, spend by supplier and invoiced by month | browser |
| 6 | `win.finance.bank` | Bank tab: balances, variance, recurring payments, unreconciled queue and transactions | browser |

## windows/handover (4)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `win.handover.manual` | Owner's manual generated from the job and design | browser |
| 2 | `win.handover.issue` | Issuing the pack ticks the handover tasks | browser |
| 3 | `win.handover.maintenance` | Five-year maintenance schedule | browser |
| 4 | `win.handover.warranty` | Warranty register from selected products | browser |

## windows/help (4)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `win.help.tutorial` | Seven-step tutorial with completion tracking | browser |
| 2 | `win.help.keys` | Hotkey reference | browser |
| 3 | `win.help.glossary` | Glossary of solar and simulation terms | browser |
| 4 | `win.help.about` | About page reports the live feature count | browser |

## windows/inbox (3)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `win.inbox.waiting` | Waiting tab lists customer conversations without a reply, worst first | browser |
| 2 | `win.inbox.all` | All threads tab shows category chips and a searchable table with Gmail links | browser |
| 3 | `win.inbox.stats` | Response tab shows median reply time and leads | browser |

## windows/insights (3)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `win.insights.list` | Open findings list with severity/category filters, impact and owners | browser |
| 2 | `win.insights.resolve` | Resolving from the card pays credits and moves the finding to the Resolved tab | browser |
| 3 | `win.insights.owners` | By-minion tab groups findings per owner with a talk button | browser |

## windows/intel (4)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `win.intel.benchmark` | Benchmark a quote: verdict, band, incentives, and your priced jobs against the market | browser |
| 2 | `win.intel.funnel` | Lead funnel tab models spend, leads, pickup and close into margin after ads | browser |
| 3 | `win.intel.assumptions` | Assumptions tab edits STC price, battery factor and price bands and persists them | browser |
| 4 | `win.intel.watch` | Watchlist tab lists sources with cadence and reasons | browser |

## windows/inventory (12)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `win.vault.browse` | Browse the catalogue with search | browser |
| 2 | `win.vault.filters` | Category, manufacturer and approved-only filters | browser |
| 3 | `win.vault.sort` | Sort by expiry / power / recency | browser |
| 4 | `win.vault.detail` | Product detail panel with approval status and specs | browser |
| 5 | `win.vault.favourite` | Favourites persist | browser |
| 6 | `win.vault.compare` | Compare up to three products | browser |
| 7 | `win.vault.useInDesign` | Use a product in the current job design | browser |
| 8 | `win.vault.matches` | Inverter and battery matches for the job | browser |
| 9 | `win.vault.designSlots` | Job selection slots with compatibility check | browser |
| 10 | `win.vault.csv` | CSV export of the result set | node + browser |
| 11 | `win.vault.about` | Catalogue summary and provenance | browser |
| 12 | `win.vault.tooltip` | Rich item tooltips on models | browser |

## windows/jobs (11)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `win.jobs.board` | Kanban board of jobs by stage | browser |
| 2 | `win.jobs.create` | Create a job from the form with validation | browser |
| 3 | `win.jobs.tasks` | Tick stage tasks and persist | browser |
| 4 | `win.jobs.advance` | Advance stage only when tasks are complete | browser |
| 5 | `win.jobs.assign` | Assign a crew member and start the next task | browser |
| 6 | `win.jobs.stcReadiness` | STC claim readiness with evidence checkboxes | browser |
| 7 | `win.jobs.notes` | Add timestamped notes | browser |
| 8 | `win.jobs.list` | Searchable job table | browser |
| 9 | `win.jobs.duplicate` | Duplicate a job as a template (design carried, evidence reset) | browser |
| 10 | `win.jobs.exportImport` | Export and import a single job with its design | browser |
| 11 | `win.jobs.stageTrack` | Nine-stage progress track | browser |

## windows/journal (6)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `win.journal.add` | Add tagged notes attached to a job | browser |
| 2 | `win.journal.search` | Search notes by text or tag | browser |
| 3 | `win.journal.delete` | Delete a note | browser |
| 4 | `win.journal.markdown` | Markdown export | node + browser |
| 5 | `win.journal.reflections` | Crew reflections aggregated | browser |
| 6 | `win.journal.timeline` | Unified timeline of notes, crew events and job history | browser |

## windows/labels (5)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `win.labels.generate` | Label list generated from the job and design | browser |
| 2 | `win.labels.backup` | Backup circuits add supply-type labels | browser |
| 3 | `win.labels.masterSwitch` | More than two inverter main switches adds the master switch label | browser |
| 4 | `win.labels.save` | Label settings persist in the design | browser |
| 5 | `win.labels.html` | Printable label sheet HTML | node + browser |

## windows/library (5)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `win.library.shelf` | The shelf shows every book with coverage, licence, facts and sources | browser |
| 2 | `win.library.search` | Search by words or clause returns passages with their source | browser |
| 3 | `win.library.study` | The study log lists what each minion has read from the library | browser |
| 4 | `win.library.harvest` | The harvest tab explains the harvester and offers the private-index import | browser |
| 5 | `win.library.empty` | With nothing harvested the shelf says so instead of breaking | browser |

## windows/live (4)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `win.live.absent` | Outside the artifact the window says plainly that nothing real is connected | browser |
| 2 | `win.live.sync` | Connect pulls the real connectors, rebuilds the model and names the fix for a failed connector | browser |
| 3 | `win.live.work` | Putting the minions to work produces researched, audited, reviewed outputs for real tasks | browser |
| 4 | `win.live.ask` | Asking Ultron streams an answer from the real model and keeps the conversation | browser |

## windows/loads (6)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `win.loads.library` | Appliance library with quantities | browser |
| 2 | `win.loads.select` | Selecting appliances updates the profile | browser |
| 3 | `win.loads.presets` | Household presets | browser |
| 4 | `win.loads.quantity` | Quantity multiplies consumption | browser |
| 5 | `win.loads.save` | Profile saved into the design for battery sizing | browser |
| 6 | `win.loads.maxDemand` | Maximum demand estimate | browser |

## windows/map (6)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `win.map.project` | Map projection and postcode positioning | node + browser |
| 2 | `win.map.render` | Realm map renders coastline, cities and job pins | browser |
| 3 | `win.map.pinClick` | Clicking a pin opens the job | browser |
| 4 | `win.map.stageFilter` | Filter pins by stage | browser |
| 5 | `win.map.zoneLookup` | Postcode zone lookup and full zone table | browser |
| 6 | `win.map.cities` | City yield table | browser |

## windows/market (4)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `win.market.shop` | Upgrade shop with affordability | browser |
| 2 | `win.market.buy` | Buying deducts credits and activates effects | browser |
| 3 | `win.market.ledger` | Ledger table and totals | browser |
| 4 | `win.market.earning` | Earning guide | browser |

## windows/notifications (6)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `win.notify.inbox` | Inbox of important events with unread count | browser |
| 2 | `win.notify.markRead` | Mark all read clears the badge | browser |
| 3 | `win.notify.navigate` | Clicking a notification opens its subject | browser |
| 4 | `win.notify.globalSearch` | Global search across jobs, crew, clauses, notes and products | browser |
| 5 | `win.notify.crewOnly` | Townsfolk level-ups stay out of the inbox | browser |
| 6 | `win.notify.searchClauses` | Search finds standard clauses | browser |

## windows/notifications-centre (5)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `win.notifyCentre.inbox` | The inbox lists published notifications with severity, unread state and receipts; clicking one marks it read | browser |
| 2 | `win.notifyCentre.acknowledge` | Critical alerts show an Acknowledge button that records who acknowledged and after how long | browser |
| 3 | `win.notifyCentre.deliveries` | Deliveries tab shows per-channel history; non in-app channels queue to the outbox; the tick button advances retries and digests | browser |
| 4 | `win.notifyCentre.rules` | Rules tab adds routing rules and suppression windows into the registers | browser |
| 5 | `win.notifyCentre.templates` | Template editor previews a localised rendering with SMS segments and warnings, and saves organisation templates | browser |

## windows/policies (3)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `win.policies.edit` | Policies render by domain with live controls; a change applies, journals and shows as drift | browser |
| 2 | `win.policies.bounds` | Out-of-range values are refused and the control snaps back | browser |
| 3 | `win.policies.flags` | Flags switch with an expiry and show their owner | browser |

## windows/programme (4)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `win.programme.overview` | Overview shows totals, the status legend, the run mode and progress by domain | browser |
| 2 | `win.programme.sweepRun` | Sweep now queues items; running a shift signs them off and the counts move | browser |
| 3 | `win.programme.items` | Items filter by domain, status and search; selecting one shows its backing and evidence | browser |
| 4 | `win.programme.specs` | Signed-off server-side items appear as specifications with their dependency | browser |

## windows/proposal (6)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `win.proposal.items` | Line items generated from the design | browser |
| 2 | `win.proposal.edit` | Editing quantities/prices updates totals and persists | browser |
| 3 | `win.proposal.stcDiscount` | STC values from the design discount the quote | browser |
| 4 | `win.proposal.addRemove` | Add and remove lines | browser |
| 5 | `win.proposal.preview` | Proposal document with payment schedule | browser |
| 6 | `win.proposal.issue` | Issuing the proposal ticks the quote-stage task | browser |

## windows/quests (8)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `win.quests.business` | Business quests tab turns open findings into quests with objectives, owner, links and a credit reward on turn-in | browser |
| 2 | `win.quests.list` | Quest list generated from open jobs | browser |
| 3 | `win.quests.objectives` | Objectives tick the underlying job tasks | browser |
| 4 | `win.quests.turnIn` | Turning in a quest advances the stage and pays credits | browser |
| 5 | `win.quests.blocked` | Blocked turn-in reports the reason | browser |
| 6 | `win.quests.flavour` | Stage flavour text for all nine stages | node + browser |
| 7 | `win.quests.dailyGoals` | Daily goals track real practice | browser |
| 8 | `win.quests.completed` | Completed quest history | browser |

## windows/registers (4)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `win.registers.catalogue` | Catalogue lists every register by domain with row counts; a card opens its rows | browser |
| 2 | `win.registers.addEdit` | The row form is built from the definition; adding, editing and deleting rows works with validation | browser |
| 3 | `win.registers.alerts` | The Due tab lists overdue and due-soon rows across registers | browser |
| 4 | `win.registers.history` | History tab journals adds, edits and removals for the chosen register | browser |

## windows/reports (5)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `win.reports.build` | Full HTML job report with design, checklists, tests and labels | browser |
| 2 | `win.reports.preview` | Sandboxed report preview | browser |
| 3 | `win.reports.summary` | Markdown design summary | browser |
| 4 | `win.reports.extras` | Report includes proposal, serials and warranties when present | browser |
| 5 | `win.reports.escaping` | Customer input is HTML-escaped in reports | browser |

## windows/research (5)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `win.research.search` | Search lists hits across kinds with reliability, freshness and licence badges, a rewrite preview and an exact clause card | browser |
| 2 | `win.research.ask` | Ask composes a cited answer with confidence and follow-ups, refuses when nothing matches and logs the missing-source request | browser |
| 3 | `win.research.conflicts` | The Conflicts tab queues contradictory limits for review and records the preferred source | browser |
| 4 | `win.research.collectionsEval` | Collections are created, shared and exported; the evaluation tab reports precision@5, recall and MRR | browser |
| 5 | `win.research.sources` | Source subscriptions and ingestion approvals are listed with robots and rate status | browser |

## windows/roster (4)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `win.roster.board` | The board lists all three shifts with every crew member and marks the one on now | browser |
| 2 | `win.roster.move` | A minion can be moved to another shift and the change persists in the world | browser |
| 3 | `win.roster.study` | Study tab tables the seven tasks, three cycles and every minion's goals | browser |
| 4 | `win.roster.economy` | Economy tab shows purses, the shop, purchases and can run the next shift | browser |

## windows/schedule (6)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `win.schedule.book` | Book a crew visit against a job | browser |
| 2 | `win.schedule.week` | Seven-day grid with today highlighted | browser |
| 3 | `win.schedule.conflicts` | Double-booked crew are flagged | browser |
| 4 | `win.schedule.weather` | Storm events warn on roof work | browser |
| 5 | `win.schedule.navigate` | Navigate weeks and remove bookings | browser |
| 6 | `win.schedule.helpers` | Week and conflict helpers | node + browser |

## windows/scheduling (5)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `win.scheduling.book` | Booking from the form creates a register row in the profile time zone, lists it with its status and raises a booked notice | browser |
| 2 | `win.scheduling.rescheduleCancel` | Reschedule and Cancel buttons move or cancel an appointment, journal the change and publish the cancellation to the notification centre | browser |
| 3 | `win.scheduling.availability` | Availability saves weekday windows and shows free slots for the next week, excluding holidays and bookings | browser |
| 4 | `win.scheduling.recurring` | Recurring templates are added to the register and show their next due dates with holiday shifts flagged | browser |
| 5 | `win.scheduling.deadlines` | Deadline tab computes business-day due dates per state against the holiday table, lists the holidays and previews a time across zones | browser |

## windows/selftest (2)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `win.selftest.window` | System check window shows the registry size | browser |
| 2 | `win.selftest.lastRun` | Remembers the last run summary | browser |

## windows/serials (4)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `win.serials.add` | Paste serials with validation and de-duplication | browser |
| 2 | `win.serials.status` | Register status against the design counts | browser |
| 3 | `win.serials.evidence` | Complete register records STC evidence | browser |
| 4 | `win.serials.remove` | Remove a serial | browser |

## windows/settings (10)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `win.settings.business` | Settings › Business: server sync, snapshot import/export, example data, clear and mirror into the world | browser |
| 2 | `win.settings.general` | General settings save and apply | browser |
| 3 | `win.settings.ai` | AI tab configures the crew language model | browser |
| 4 | `win.settings.quality` | Graphics, sound and touch settings apply to the game | browser |
| 5 | `win.settings.cloud` | Cloud save controls (URL, login, push, pull) | browser |
| 6 | `win.settings.keysList` | Keybind table with custom markers | browser |
| 7 | `win.settings.rebind` | Rebind by pressing a key, with conflict refusal | browser |
| 8 | `win.settings.hotbar` | Hotbar slot editor | browser |
| 9 | `win.settings.data` | Backup size and export controls | browser |
| 10 | `win.settings.importRejects` | Import rejects invalid backups | browser |

## windows/sites (3)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `win.sites.table` | Sites table: every address with stage, system, revenue, overdue, waiting emails and pack status | browser |
| 2 | `win.sites.suburbs` | Suburbs tab aggregates sites into districts | browser |
| 3 | `win.sites.file` | Site file shows jobs, invoices, conversations and the handover pack for one address | browser |

## windows/social (5)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `win.social.overview` | Overview shows every account with followers, cadence, engagement, open enquiries and drafts ready | browser |
| 2 | `win.social.inbox` | Inbox lists unanswered comments and messages, leads first, with a suggested reply, mark-replied and lead-job creation | browser |
| 3 | `win.social.drafts` | Drafts can be edited, given platforms and an image, approved into the queue or dismissed | browser |
| 4 | `win.social.queue` | Queue shows approved drafts with publish/copy and explains when the server has publishing off | browser |
| 5 | `win.social.posts` | Posts tab lists the history across platforms with engagement and links | browser |

## windows/spellbook (13)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `win.spell.strings` | String sizing calculator with live results | browser |
| 2 | `win.spell.stringsPrefill` | Prefills from the job design products | browser |
| 3 | `win.spell.stringsSave` | Save string design into the job | browser |
| 4 | `win.spell.stringsLive` | Editing an input recalculates | browser |
| 5 | `win.spell.acrise` | Voltage rise with automatic cable selection | browser |
| 6 | `win.spell.dccable` | DC cable selection with drop table | browser |
| 7 | `win.spell.batteryLocation` | Battery location assessment flags restricted locations | browser |
| 8 | `win.spell.batterySizing` | Battery sizing, backup runtime and battery STCs | browser |
| 9 | `win.spell.stc` | Solar STC estimate with state programs | browser |
| 10 | `win.spell.yield` | Yield, self-consumption, NPV/IRR/LCOE and monthly chart | browser |
| 11 | `win.spell.phases` | Phase balance, main switch rule and export limit checks | browser |
| 12 | `win.spell.layout` | Roof layout drawing with orientation factor | browser |
| 13 | `win.spell.tabs` | Eight calculator tabs | node + browser |

## windows/staff (2)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `win.staff.roster` | Roster merges ServiceM8 staff with contractor accounts, weekly payments and on-site counts | browser |
| 2 | `win.staff.cost` | Cost tab ranks labour cost with revenue per labour dollar | browser |

## windows/studio (4)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `win.studio.search` | Natural-language project search with facets, typo-corrected entity hits with highlighting, and saved searches with sharing | browser |
| 2 | `win.studio.dashboard` | The dashboard builder applies role presets, adds, moves and removes widgets, shows definitions, sources, freshness, comparison deltas, missing-data flags and KPI alerts | browser |
| 3 | `win.studio.reports` | Reports run from the catalogue with parameters, disclose methodology, build custom reports, schedule delivery and start background exports | browser |
| 4 | `win.studio.exports` | The Exports tab tracks background jobs with progress, downloads record an audit entry, snapshots can be approved and expired exports are purged | browser |

## windows/suggestions (5)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `win.suggest.list` | Suggestions listed per open job | browser |
| 2 | `win.suggest.doIt` | "Do it" jumps to the right window and cheers the agent | browser |
| 3 | `win.suggest.dismiss` | Dismiss and restore suggestions | browser |
| 4 | `win.suggest.observeQuiet` | Observe-only crews make no suggestions | browser |
| 5 | `win.suggest.progression` | Suggestions advance as the design progresses | browser |

## windows/survey (5)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `win.survey.faces` | Add roof faces with orientation factor and fit | browser |
| 2 | `win.survey.best` | Best face (orientation × shading) feeds the design | browser |
| 3 | `win.survey.checks` | Survey checklist persists | browser |
| 4 | `win.survey.general` | Site details persist | browser |
| 5 | `win.survey.ranking` | Face ranking helper | node + browser |

## windows/ultron (4)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `win.ultron.command` | Command tab: Ultron, the chief of staff, twelve teams with managers, headcount and load | browser |
| 2 | `win.ultron.sweep` | Sweeping adds tasks from the open job and the board shows them with stage and team | browser |
| 3 | `win.ultron.teams` | Teams tab lists a team's workers with rank, skill and status; the selector switches teams | browser |
| 4 | `win.ultron.log` | The hand-off log shows sign-offs once the clock has run | browser |

## windows/wizard (3)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `win.wizard.steps` | Workflow steps derived from the job and design | browser |
| 2 | `win.wizard.progress` | Progress and next step | node + browser |
| 3 | `win.wizard.render` | Stepper highlights the next step and jumps to its window | browser |

## windows/workflows (4)

| # | Feature | What it verifies | Runs in |
|---|---|---|---|
| 1 | `win.workflows.editor` | The step-list editor adds, reorders and removes steps, validates the definition and saves it as version 1 | browser |
| 2 | `win.workflows.publishRun` | Request and approve publication from the editor, then run live from the Runs tab and see the run complete with its log | browser |
| 3 | `win.workflows.testMode` | A dry run lists intended actions without touching the notification centre; failed runs offer replay | browser |
| 4 | `win.workflows.analytics` | Analytics tab shows runs, success rate and failures by step per workflow | browser |
