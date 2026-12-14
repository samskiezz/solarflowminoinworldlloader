/**
 * Live: the realm's bridge to the real business. When the realm runs as a
 * Claude artifact, the page can call the owner's own connectors (ServiceM8,
 * Xero, Gmail, Google Drive, Google Calendar – read-only tools) and ask Claude
 * itself. This module pulls the real records into the business model, lets
 * the minions do real work on them (research → action → audit → review, written
 * by Claude from the actual record and the library), and answers questions
 * about the business with the model's own data as tools. Outside an artifact
 * nothing here pretends: `available` is false and the UI says so.
 */

/** The connector tools the page declares and calls. Read-only on purpose. */
export const LIVE_SERVERS = [
    { id: 'servicem8', server: 'ServiceM8', label: 'ServiceM8 jobs', tools: ['list_jobs', 'get_jobs_in_filter', 'list_staff', 'get_job_details'] },
    { id: 'xero', server: 'Xero', label: 'Xero accounts (read only)', tools: ['get_connected_organisations', 'get_cash_position', 'get_profit_and_loss', 'get_financial_position', 'get_aged_receivables', 'get_aged_payables', 'get_invoices', 'get_bills'] },
    { id: 'gmail', server: 'Gmail', label: 'Gmail', tools: ['search_threads', 'get_thread'] },
    { id: 'drive', server: 'Google Drive', label: 'Google Drive', tools: ['search_files'] },
    { id: 'calendar', server: 'Google Calendar', label: 'Google Calendar', tools: ['list_events'] }
];
export const CAPABILITIES = { mcp: { servers: LIVE_SERVERS.map((s) => ({ server: s.server, tools: s.tools })) }, sample: {} };

/** What to tell the owner for each connector failure – one fix per code, never one generic banner. */
export const ERROR_COPY = {
    needs_reauth: (s) => `Reconnect ${s} in claude.ai Settings › Connectors, then sync again.`,
    server_not_connected: (s) => `Add ${s} in claude.ai Settings › Connectors, then sync again.`,
    selection_required: (s) => `You have more than one ${s} connector – choose one in the prompt claude.ai shows, then sync again.`,
    not_in_manifest: (s) => `${s} is not allowed for this page. Allow it in the artifact's Permissions menu.`,
    approval_required: (s) => `${s} needs your approval – press Sync and allow it when asked.`,
    blocked_by_policy: (s) => `Your organisation's policy blocks ${s} for this page.`,
    not_granted: () => 'Connector access was not granted to this page.',
    capability_disabled: () => 'Connector access is not available in this view.',
    server_unavailable: (s) => `${s} did not answer just now. Try again in a minute.`,
    response_too_large: (s) => `${s} returned more than a page can take; the sync asked for less and continued.`,
    rate_limited: (s) => `Too many calls to ${s}. Wait a minute and sync again.`,
    tool_error: (s, m) => `${s} reported an error: ${m || 'unknown'}.`,
    upstream_error: (s) => `${s} could not be reached. Try again.`
};
export function errorCopy(code, server, message) { const f = ERROR_COPY[code] || ERROR_COPY.upstream_error; return f(server, message); }

const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const isoDay = (d) => new Date(d).toISOString().slice(0, 10);

/* ---------- pure mappers: connector payloads → the raw shape business/model.js builds from ---------- */

/** ServiceM8: list_jobs pages (with their full job_records) + filter summaries + staff. */
export function mapServiceM8({ lists = [], summaries = [], staff = null } = {}) {
    const jobs = new Map();
    for (const page of lists) {
        const records = new Map((page.job_records || []).map((r) => [r.uuid, r]));
        for (const j of page.jobs || []) {
            const r = records.get(j.uuid) || {};
            jobs.set(j.uuid, { uuid: j.uuid, job_number: j.job_number || r.generated_job_id, title: j.title || r.title || '', status: j.status || r.status, address: j.address || r.job_address || '', description: r.job_description || j.description || '', total_invoice_amount: num(r.total_invoice_amount), payment_amount: num(r.payment_amount), edit_date: r.edit_date || null, lat: r.lat ?? null, lng: r.lng ?? null, scheduledUntil: r.job_is_scheduled_until_stamp || null });
        }
    }
    const sums = new Map();
    for (const page of summaries) for (const s of page.job_summaries || []) sums.set(s.uuid, s);
    // a job seen in a list but not in a filter still gets a summary from its own record, so stage and money are right
    for (const j of jobs.values()) if (!sums.has(j.uuid)) sums.set(j.uuid, { uuid: j.uuid, generated_job_id: j.job_number, status: j.status, total_invoice_amount: j.total_invoice_amount, payment_amount: j.payment_amount, is_scheduled: Boolean(j.scheduledUntil && !/^0000/.test(j.scheduledUntil)), edit_date: j.edit_date });
    const people = (staff && (staff.staff || staff.staff_members || staff.items)) || [];
    return { lists: [{ jobs: [...jobs.values()] }], summaries: [{ job_summaries: [...sums.values()] }], staff: people.map((p) => ({ uuid: p.uuid, name: p.name || [p.first, p.last].filter(Boolean).join(' ') })).filter((p) => p.name) };
}

/** Xero: the report payloads → the summary object + invoice and bill pages. */
export function mapXero({ org = null, cash = null, pnl = null, position = null, receivables = [], payables = [], invoices = [], bills = [] } = {}) {
    const accounts = (g) => ((g && g.all_accounts) || []).map((a) => [a.account_name, num(a.current_balance)]).filter(([, v]) => v !== 0);
    const p = pnl && pnl.current_pnl ? { period: { start: pnl.current_pnl.period?.start_date, end: pnl.current_pnl.period?.end_date }, totalIncome: num(pnl.current_pnl.total_income), costOfSales: num(pnl.current_pnl.total_cost_of_sales), grossProfit: num(pnl.current_pnl.gross_profit), totalExpenses: num(pnl.current_pnl.total_expenses), netProfit: num(pnl.current_pnl.net_profit), income: accounts(pnl.income_accounts), expenses: accounts(pnl.expense_accounts), reportLink: pnl.xero_report_link || null } : null;
    const aged = (pages, key) => {
        if (!pages.length) return null; const first = pages[0];
        const rows = pages.flatMap((pg) => pg[key] || []).map((r) => ({ contact: r.contact?.name || '', email: r.contact?.email || null, number: r.document_number, ref: r.document_reference || '', date: r.document_date, due: r.due_date, total: num(r.total) }));
        return { total: num(first.total_outstanding), overdueTotal: num(first.overdue_total), invoiceCount: first.invoice_count ?? rows.length, buckets: first.age_buckets || null, rows, reportLink: first.xero_report_link || null };
    };
    const summary = {
        org: org ? { name: org.name, id: org.organisation_id } : (cash ? { name: cash.organisation_name } : null), pnl: p,
        cash: cash ? { cashBalance: num(cash.cash_balance), receivables: num(cash.amount_owed), payables: num(cash.amount_due), asAt: cash.snapshot_date, reportLink: cash.xero_report_link || null } : null,
        position: position ? { cashBalance: num(position.cash_balance ?? cash?.cash_balance), workingCapital: num(position.working_capital), netEquity: num(position.net_equity ?? position.equity), currentLiabilities: num(position.current_liabilities ?? position.total_current_liabilities), totalAssets: num(position.total_assets), totalLiabilities: num(position.total_liabilities) } : null,
        agedReceivables: aged(receivables, 'aged_receivables'), agedPayables: aged(payables, 'aged_payables')
    };
    return { summary, invoices: invoices.map((pg) => ({ invoices: pg.invoices || [] })), bills: bills.map((pg) => ({ bills: pg.bills || [] })) };
}

export function mapGmail(pages = []) { return { pages: pages.map((p) => ({ threads: p.threads || [] })) }; }
export function mapDrive(pages = []) { const folders = pages.flatMap((p) => p.files || []).filter((f) => /folder/.test(f.mimeType || '')).map((f) => ({ id: f.id, title: f.title || f.name, mimeType: f.mimeType, createdTime: f.createdTime || f.modifiedTime || null, url: f.viewUrl || f.url || null })); return { root: null, folders, files: {} }; }
export function mapCalendar(pages = []) { return { events: pages.flatMap((p) => p.events || p.items || []) }; }

/** Everything into the one raw object buildModel takes. Sources that failed are simply absent. */
export function buildRaw(parts = {}, { company = null } = {}) {
    const raw = {};
    if (company) raw.company = company;
    if (parts.servicem8) raw.servicem8 = mapServiceM8(parts.servicem8);
    if (parts.xero) { raw.xero = mapXero(parts.xero); if (!raw.company && raw.xero.summary.org?.name) raw.company = { name: raw.xero.summary.org.name }; }
    if (parts.gmail) raw.gmail = mapGmail(parts.gmail);
    if (parts.drive) raw.drive = mapDrive(parts.drive);
    if (parts.calendar) raw.calendar = mapCalendar(parts.calendar);
    return raw;
}

/* ---------- the minions' real work ---------- */

/** The record a task is about, trimmed to what Claude needs. */
export function taskRecord(task, { model = null, world = null, programme = null } = {}) {
    const meta = task.meta || {};
    if (task.kind === 'finding' && model) { const f = (model.insights || model.findings || []).find((x) => x.id === meta.findingId); if (f) return { type: 'business finding', title: f.title, severity: f.severity, category: f.category, detail: f.detail || f.summary || f.text || '', impact: f.impact || null, entity: f.entity || null, evidence: (f.evidence || []).slice(0, 8), suggested: f.action || f.recommendation || f.fix || null }; }
    if (task.kind === 'job' && world) { const j = world.jobs.find((x) => x.id === meta.jobId); if (j) { const biz = model && j.real ? (model.jobs || []).find((x) => x.id === j.id) : null; return { type: 'job task', task: String(meta.key || '').replace(/^[a-z]+:/, ''), stage: j.stage, customer: j.customer, suburb: j.suburb || null, postcode: j.postcode || null, systemKw: j.systemKw || null, batteryKwh: j.batteryKwh || null, real: biz ? { number: biz.number, status: biz.status, system: biz.system, phases: biz.phases, roof: biz.roof, backup: biz.backup, nmi: biz.nmi, team: biz.team, invoiceAmount: biz.invoiceAmount, paid: biz.paid, isScheduled: biz.isScheduled, description: biz.description } : (j.business || null) }; } }
    if (task.kind === 'feature' && programme) { const it = programme.item(meta.n); if (it) return { type: 'programme feature', number: it.n, title: it.title, domain: it.domainTitle, status: it.status, backing: [...it.features, ...it.registers, ...it.policies].slice(0, 6) }; }
    return { type: task.kind, title: task.subject };
}

/** One prompt for a batch of tasks: every task researched, actioned, audited and reviewed, as JSON. */
export function workPrompt(items, { company = 'the business' } = {}) {
    return [
        `You are the workforce of ${company}, an Australian solar and battery installer. For each task below do the real work, in four roles, using only the record and the library passages given. Be specific: name the customer, job number, amounts, clauses and dates that appear in the record. Never invent a fact, a clause number or a figure that is not in the record or the passages; if something needed is missing, say exactly what is missing.`,
        'Roles: research (what the record and the passages establish, 2-3 sentences), action (the concrete next step with who does it and by when, written so a person can do it today; when a message to a customer is the action, write the message), audit (check the action against the record and the passages; verdict "pass" or "rework" with the reason), review (one sentence for the owner: the risk or money at stake and the decision needed, if any).',
        'Reply with only a JSON array, one object per task, in the same order: {"id": string, "research": string, "action": string, "audit": {"verdict": "pass"|"rework", "reason": string}, "review": string, "citations": [string]}.',
        '', ...items.map((it, i) => `TASK ${i + 1} id=${it.id} (${it.team})\nSubject: ${it.subject}\nRecord: ${JSON.stringify(it.record)}\nLibrary passages:\n${it.passages.length ? it.passages.map((p) => `- [${p.code}${p.heading ? ` – ${p.heading}` : ''}] ${p.text}`).join('\n') : '- none found'}`)
    ].join('\n');
}

/** Take Claude's reply apart defensively: only well-formed results for known task ids survive. */
export function parseWork(value, ids) {
    const list = Array.isArray(value) ? value : (value && Array.isArray(value.tasks) ? value.tasks : []);
    const known = new Set(ids); const out = [];
    for (const r of list) {
        if (!r || typeof r !== 'object' || !known.has(String(r.id))) continue;
        const verdict = r.audit && /rework/i.test(String(r.audit.verdict)) ? 'rework' : 'pass';
        out.push({ id: String(r.id), research: String(r.research || '').slice(0, 2000), action: String(r.action || '').slice(0, 3000), audit: { verdict, reason: String((r.audit && r.audit.reason) || '').slice(0, 1000) }, review: String(r.review || '').slice(0, 1000), citations: Array.isArray(r.citations) ? r.citations.map(String).slice(0, 8) : [] });
    }
    return out;
}

/** Business facts as page tools Claude can call when the owner asks a question. */
export function businessTools(ctx, { searchLibrary = null } = {}) {
    const model = () => ctx.business.model; const lim = (a, n = 12) => a.slice(0, n);
    return [
        { name: 'search_jobs', description: 'Search the real ServiceM8 jobs by customer, suburb, job number, status or stage. Returns up to 12 matching jobs with number, customer, suburb, status, stage, system, invoice amount and paid amount.', inputSchema: { type: 'object', properties: { query: { type: 'string' }, stage: { type: 'string' } } }, execute: ({ query = '', stage = '' }) => { const q = String(query).toLowerCase(); const m = model(); if (!m) throw new Error('no business data loaded'); return lim(m.jobs.filter((j) => (!stage || j.stage === String(stage)) && (!q || `${j.number} ${j.customer} ${j.address?.suburb || ''} ${j.status} ${j.title}`.toLowerCase().includes(q))).map((j) => ({ number: j.number, customer: j.customer, suburb: j.address?.suburb || null, status: j.status, stage: j.stage, system: j.system, invoiceAmount: j.invoiceAmount, paid: j.paid, edited: j.editDate }))); } },
        { name: 'get_finance', description: 'The Xero figures: profit and loss totals for the period, cash balance, receivables and payables, the overdue receivable invoices (contact, number, due date, total) and the headline ratios.', execute: () => { const m = model(); if (!m) throw new Error('no business data loaded'); const f = m.finance || {}; return { pnl: f.pnl ? { period: f.pnl.period, totalIncome: f.pnl.totalIncome, costOfSales: f.pnl.costOfSales, grossProfit: f.pnl.grossProfit, totalExpenses: f.pnl.totalExpenses, netProfit: f.pnl.netProfit, topExpenses: lim([...(f.pnl.expenses || [])].sort((a, b) => b[1] - a[1]), 10) } : null, cash: f.cash, receivables: f.ar ? { total: f.ar.total, overdueTotal: f.ar.overdueTotal, rows: lim([...(f.ar.rows || [])].sort((a, b) => b.total - a.total), 15).map((r) => ({ contact: r.contact, number: r.number, due: r.due, total: r.total, overdueDays: r.overdueDays })) } : null, kpis: f.kpis || null }; } },
        { name: 'list_findings', description: 'The open business findings the overseers raised from the real data (title, severity, category, detail). Optional category filter.', inputSchema: { type: 'object', properties: { category: { type: 'string' } } }, execute: ({ category = '' }) => { const m = model(); if (!m) throw new Error('no business data loaded'); return lim((m.insights || []).filter((f) => !category || String(f.category) === String(category)).map((f) => ({ title: f.title, severity: f.severity, category: f.category, detail: String(f.detail || f.summary || '').slice(0, 300) })), 15); } },
        { name: 'search_email', description: 'Search the loaded Gmail threads (last 30 days) by subject, sender or text. Returns subject, last sender, category, whether it is unanswered and for how many business days.', inputSchema: { type: 'object', properties: { query: { type: 'string' }, unansweredOnly: { type: 'boolean' } } }, execute: ({ query = '', unansweredOnly = false }) => { const m = model(); if (!m) throw new Error('no business data loaded'); const q = String(query).toLowerCase(); return lim((m.threads || []).filter((t) => (!unansweredOnly || t.unanswered) && (!q || `${t.subject} ${t.lastFrom} ${t.category}`.toLowerCase().includes(q))).map((t) => ({ subject: t.subject, from: t.lastFrom, category: t.category, unanswered: t.unanswered, waitingDays: t.waitingDays, lastDate: t.lastDate }))); } },
        ...(searchLibrary ? [{ name: 'search_library', description: 'Search the compiled standards and guidance library (AS/NZS 3000, 5033, 4777, 5139, CEC, DNSP, OpenSolar, ServiceM8, Xero guides). Returns up to 5 passages with their source code and heading.', inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] }, execute: ({ query }) => searchLibrary(ctx.library, String(query), { limit: 5 }).map((h) => ({ code: h.code, heading: h.heading || null, text: String(h.text).slice(0, 500) })) }] : [])
    ];
}

/* ---------- the bridge ---------- */

export function createLive(ctx, { claude = (typeof window !== 'undefined' ? window.claude : null), now = () => Date.now(), searchLibrary = null } = {}) {
    const state = { ready: false, mcp: null, sample: null, sources: {}, syncing: false, working: false, lastSync: ctx.store.get('live.lastSync', null), log: [] };
    const emit = (type, data = {}) => ctx.bus.emit(`live:${type}`, data);
    const note = (text, kind = 'info') => { state.log.push({ at: now(), kind, text }); if (state.log.length > 200) state.log.shift(); emit('log', { text, kind }); };
    const setSource = (id, patch) => { state.sources[id] = { ...(state.sources[id] || {}), ...patch, at: now() }; emit('source', { id, ...state.sources[id] }); };

    const call = async (server, tool, input, { retries = 1 } = {}) => {
        try { const r = await state.mcp.callTool(server, tool, input); return r.payload !== undefined ? r.payload : r; } catch (e) {
            if (e && e.retryable && retries > 0) { await new Promise((res) => setTimeout(res, Math.min(8000, (e.retryAfterMs || 1500) + Math.random() * 800))); return call(server, tool, input, { retries: retries - 1 }); }
            throw e;
        }
    };
    /** A read that shrinks its page when the connector says the answer was too large. */
    const paged = async (server, tool, input, sizeKey) => { try { return await call(server, tool, input); } catch (e) { if (e && e.code === 'response_too_large' && sizeKey && input[sizeKey] > 10) return paged(server, tool, { ...input, [sizeKey]: Math.floor(input[sizeKey] / 2) }, sizeKey); throw e; } };

    const pullers = {
        async servicem8() {
            const lists = []; for (const status of ['Work Order', 'Quote', 'Completed', 'Unsuccessful']) { const p = await paged('ServiceM8', 'list_jobs', { filter_status: status, limit: status === 'Completed' ? 100 : 60 }, 'limit'); lists.push(p); note(`ServiceM8: ${(p.jobs || []).length} ${status} jobs`); }
            const summaries = []; for (const f of ['ACTION_REQUIRED:', 'AWAITING_PAYMENT', 'QUOTES:']) { try { for (let offset = 0; offset < 300; offset += 100) { const p = await call('ServiceM8', 'get_jobs_in_filter', { system_filter: f, return_format: 'summaries', per_page: 100, offset }); summaries.push(p); if (!p.has_more) break; } } catch (e) { note(`ServiceM8 filter ${f} skipped (${e.code || 'error'})`, 'warn'); } }
            let staff = null; try { staff = await call('ServiceM8', 'list_staff', {}); } catch (e) { note(`ServiceM8 staff skipped (${e.code || 'error'})`, 'warn'); }
            return { lists, summaries, staff };
        },
        async xero() {
            const orgs = await call('Xero', 'get_connected_organisations', {}); const list = (orgs && orgs.organisations) || [];
            if (!list.length) throw { code: 'tool_error', message: 'no Xero organisation is connected' };
            const chosen = list.find((o) => o.organisation_id === ctx.store.get('live.xeroOrg')) || list[0]; const organisation_id = chosen.organisation_id;
            const part = async (tool, input = {}) => { try { return await call('Xero', tool, { organisation_id, ...input }); } catch (e) { note(`Xero ${tool} skipped (${e.code || 'error'})`, 'warn'); return null; } };
            const since = isoDay(now() - 120 * 86400000);
            const [cash, pnl, position] = [await part('get_cash_position'), await part('get_profit_and_loss'), await part('get_financial_position')];
            const walk = async (tool) => { const pages = []; let cursor = null; for (let i = 0; i < 4; i++) { const p = await part(tool, cursor ? { cursor } : {}); if (!p) break; pages.push(p); cursor = p.next_cursor; if (!cursor) break; } return pages; };
            const receivables = await walk('get_aged_receivables'); const payables = await walk('get_aged_payables');
            const pagesOf = async (tool) => { const pages = []; for (let page = 1; page <= 4; page++) { const p = await part(tool, { issued_date_start: since, page }); if (!p) break; pages.push(p); if (!(p.page_item_count && p.requested_page_size && p.page_item_count >= p.requested_page_size)) break; } return pages; };
            const invoices = await pagesOf('get_invoices'); const bills = await pagesOf('get_bills');
            note(`Xero: ${chosen.name} – ${invoices.reduce((n, p) => n + (p.invoices || []).length, 0)} invoices, ${bills.reduce((n, p) => n + (p.bills || []).length, 0)} bills`);
            return { org: chosen, cash, pnl, position, receivables, payables, invoices, bills, orgs: list.length };
        },
        async gmail() { const pages = []; let pageToken; for (let i = 0; i < 3; i++) { const p = await paged('Gmail', 'search_threads', { query: 'newer_than:30d -category:promotions -category:social', pageSize: 50, ...(pageToken ? { pageToken } : {}) }, 'pageSize'); pages.push(p || {}); pageToken = p && p.nextPageToken; if (!pageToken) break; } note(`Gmail: ${pages.reduce((n, p) => n + (p.threads || []).length, 0)} threads from the last 30 days`); return pages; },
        async drive() { const p = await paged('Google Drive', 'search_files', { query: "mimeType = 'application/vnd.google-apps.folder'", pageSize: 100, orderBy: 'modifiedTime desc', excludeContentSnippets: true }, 'pageSize'); note(`Drive: ${((p && p.files) || []).length} folders`); return [p || {}]; },
        async calendar() { const local = (ms) => new Date(ms).toISOString().slice(0, 19); const p = await paged('Google Calendar', 'list_events', { startTime: local(now() - 14 * 86400000), endTime: local(now() + 30 * 86400000), pageSize: 100, orderBy: 'startTime' }, 'pageSize'); note(`Calendar: ${((p && (p.events || p.items)) || []).length} events`); return [p || {}]; }
    };

    const api = {
        state, servers: LIVE_SERVERS,
        get available() { return Boolean(state.mcp || state.sample); },
        get canSync() { return Boolean(state.mcp); }, get canAsk() { return Boolean(state.sample); },
        /** Resolve the capabilities. Never prompts; safe at load. */
        async connect() {
            if (!claude || typeof claude.use !== 'function') { state.ready = true; emit('ready', { available: false }); return api; }
            const [mcp, sample] = await Promise.all([claude.use('mcp').catch(() => null), claude.use('sample').catch(() => null)]);
            state.mcp = mcp; state.sample = sample; state.ready = true;
            if (sample && ctx.llm && typeof ctx.llm.setSampler === 'function') ctx.llm.setSampler(async (prompt) => (await sample(prompt, { modelTier: 'quick', cache: false })).text);
            emit('ready', { available: api.available, mcp: Boolean(mcp), sample: Boolean(sample) });
            return api;
        },
        /** Pull the real business from the connectors and rebuild the model. A source that fails keeps its previous data and says why. */
        async sync({ only = null } = {}) {
            if (!state.mcp) return { ok: false, reason: 'unavailable' }; if (state.syncing) return { ok: false, reason: 'busy' };
            state.syncing = true; emit('sync', { phase: 'start' });
            const parts = { ...(api._parts || {}) }; const failed = [];
            for (const s of LIVE_SERVERS) {
                if (only && !only.includes(s.id)) continue;
                setSource(s.id, { state: 'syncing', error: null });
                try { parts[s.id] = await pullers[s.id](); setSource(s.id, { state: 'ok', error: null }); } catch (e) { const code = (e && e.code) || 'upstream_error'; failed.push(s.id); setSource(s.id, { state: 'error', code, error: errorCopy(code, s.server, e && e.message) }); note(`${s.server}: ${errorCopy(code, s.server, e && e.message)}`, 'bad'); }
            }
            api._parts = parts; let result = { ok: false, failed };
            if (Object.keys(parts).length) {
                const raw = buildRaw(parts);
                try { ctx.business.setModel(raw, { from: 'live' }); const m = ctx.business.model; const mirrored = typeof ctx.business.syncWorld === 'function' ? ctx.business.syncWorld() : null; ctx.world.findings = m.insights || []; if (ctx.world.workforce) ctx.world.workforce.sweep(ctx.world, { findings: ctx.world.findings }); if (ctx.saveWorld) ctx.saveWorld(); if (mirrored && mirrored.created) note(`${mirrored.created} real sites added to the town as houses`, 'ok'); state.lastSync = now(); ctx.store.set('live.lastSync', state.lastSync); ctx.store.set('live.enabled', true); result = { ok: true, failed, jobs: m.jobs.length, sites: m.sites.length, invoices: m.invoices.length, threads: m.threads.length, findings: (m.insights || []).length }; note(`Business model rebuilt from live data: ${result.jobs} jobs, ${result.sites} sites, ${result.invoices} invoices, ${result.threads} threads, ${result.findings} findings`, 'ok'); } catch (e) { note(`Could not build the model from the live data: ${e.message}`, 'bad'); result = { ok: false, failed, reason: e.message }; }
            }
            state.syncing = false; emit('sync', { phase: 'done', ...result }); return result;
        },
        /** Put the minions on real work: the top open tasks, done by Claude from the real record, then walked through the pipeline. */
        async work({ count = 4, signal = null, kinds = ['finding', 'job'] } = {}) {
            if (!state.sample) return { ok: false, reason: 'unavailable' }; if (state.working) return { ok: false, reason: 'busy' };
            const wf = ctx.world.workforce; const done = new Set(Object.keys(ctx.store.get('live.outputs', {})));
            let open = wf.tasks.filter((t) => t.status !== 'done' && kinds.includes(t.kind) && !done.has(t.ref || t.id)).sort((a, b) => a.priority - b.priority || a.createdAt - b.createdAt);
            if (!open.length) { wf.sweep(ctx.world, { findings: ctx.world.findings || [] }); open = wf.tasks.filter((t) => t.status !== 'done' && kinds.includes(t.kind) && !done.has(t.ref || t.id)).sort((a, b) => a.priority - b.priority); }
            const batch = open.slice(0, Math.max(1, Math.min(6, count))); if (!batch.length) return { ok: true, results: [], reason: 'nothing open' };
            state.working = true; emit('work', { phase: 'start', count: batch.length });
            const model = ctx.business.model; const company = (model && model.company && model.company.name) || ctx.profile().company || 'the business';
            const items = batch.map((t) => ({ id: t.id, subject: t.subject, team: (wf.team(t.executeTeam) || { name: t.executeTeam }).name, record: taskRecord(t, { model, world: ctx.world, programme: ctx.world.programme }), passages: searchLibrary && ctx.library ? searchLibrary(ctx.library, t.subject, { limit: 2 }).map((h) => ({ code: h.code, heading: h.heading || null, text: String(h.text).slice(0, 420) })) : [] }));
            try {
                const value = await state.sample.json(workPrompt(items, { company }), { cache: false, ...(signal ? { signal } : {}) });
                const results = parseWork(value, items.map((i) => i.id)); const outputs = { ...ctx.store.get('live.outputs', {}) };
                for (const r of results) {
                    const task = batch.find((t) => t.id === r.id); const worker = wf.workers.find((w) => w.team === task.executeTeam && w.status === 'idle') || wf.workers.find((w) => w.team === task.executeTeam);
                    const rec = { ...r, taskId: task.id, ref: task.ref || task.id, subject: task.subject, kind: task.kind, team: task.executeTeam, worker: worker ? worker.name : null, at: now() };
                    outputs[rec.ref] = rec; task.live = { at: rec.at, verdict: r.audit.verdict };
                    if (r.audit.verdict === 'rework') { task.reworks++; wf.stats.rejected++; wf.note(ctx.world, `${task.id} ${task.subject}: audit sent it back – ${r.audit.reason}`, 'rework', task); } else { if (task.worker && !String(task.worker).startsWith('MGR:')) { const w = wf.workers.find((x) => x.id === task.worker); if (w) { w.status = 'idle'; w.task = null; } } task.worker = null; task.stageIndex = task.stages.length - 1; task.status = 'queued'; if (worker) worker.done++; }
                }
                const keys = Object.keys(outputs); if (keys.length > 300) for (const k of keys.sort((a, b) => outputs[a].at - outputs[b].at).slice(0, keys.length - 300)) delete outputs[k];
                ctx.store.set('live.outputs', outputs); ctx.saveWorld(); note(`${results.length} task${results.length === 1 ? '' : 's'} worked live (${results.filter((r) => r.audit.verdict === 'pass').length} passed audit)`, 'ok');
                state.working = false; emit('work', { phase: 'done', results: results.length }); return { ok: true, results };
            } catch (e) { state.working = false; const code = (e && e.code) || 'upstream_error'; note(`Live work stopped: ${code}${e && e.reason ? ` (${e.reason})` : ''}`, code === 'cancelled' ? 'info' : 'bad'); emit('work', { phase: 'error', code }); return { ok: false, reason: code, text: e && e.text }; }
        },
        /** Ask about the business; Claude reads the real model through page tools. */
        async ask(turns, { onText = null, signal = null } = {}) {
            if (!state.sample) throw { code: 'not_granted', message: 'Claude is not available in this view' };
            const m = ctx.business.model; const company = (m && m.company && m.company.name) || ctx.profile().company || 'the business';
            const rules = `You are Ultron, the overseer of ${company}, an Australian solar and battery installer. Answer the owner's question from the business's real records, using the tools to look things up before you answer. Quote job numbers, customers, amounts and dates exactly as the tools return them. If the tools have no data loaded, say the business has not been synced yet and to press Sync in the Live window. Be direct and brief; finish with the one action you recommend.${m ? ` Loaded: ${m.jobs.length} jobs, ${m.invoices.length} invoices, ${m.threads.length} email threads, ${(m.insights || []).length} findings, generated ${m.generatedAt}.` : ' No business data is loaded.'}`;
            const limits = await state.sample.limits().catch(() => null); const tools = limits && limits.tools ? businessTools(ctx, { searchLibrary }) : null;
            return state.sample([{ role: 'user', content: rules }, ...turns], { cache: false, ...(tools ? { tools } : {}), ...(onText ? { onText } : {}), ...(signal ? { signal } : {}) });
        },
        outputs() { return Object.values(ctx.store.get('live.outputs', {})).sort((a, b) => b.at - a.at); }
    };
    return api;
}

const memCtx = () => { const data = {}; const handlers = {}; return { store: { get: (k, f) => (k in data ? data[k] : f), set: (k, v) => { data[k] = v; return v; } }, bus: { emit: (t, d) => (handlers[t] || []).forEach((h) => h(d)), on: (t, h) => { (handlers[t] = handlers[t] || []).push(h); } }, profile: () => ({ company: 'Test Solar' }), llm: null }; };
export const FEATURES = [
    { id: 'live.manifest', title: 'The live manifest declares five connectors with read-only tools and Claude', test: () => CAPABILITIES.mcp.servers.length === 5 && CAPABILITIES.mcp.servers.every((s) => s.tools.length >= 1) && 'sample' in CAPABILITIES && !LIVE_SERVERS.flatMap((s) => s.tools).some((t) => /create|update|delete|send|trash|change|add_|compose/.test(t)) },
    { id: 'live.mapServiceM8', title: 'ServiceM8 list pages with job records map to full jobs with description, money and a derived summary', test: () => { const raw = mapServiceM8({ lists: [{ jobs: [{ uuid: 'u1', job_number: '77', title: 'Co', status: 'Work Order', address: '1 A St\nRyde NSW 2112', description: 'short' }], job_records: [{ uuid: 'u1', generated_job_id: '77', job_description: 'Customer Name: Jo\nPhase: 3', total_invoice_amount: '12990.0000', payment_amount: 0, edit_date: '2026-12-01 10:00:00', job_is_scheduled_until_stamp: '2026-12-09 10:00:00' }] }], summaries: [{ job_summaries: [{ uuid: 'u2', generated_job_id: '78', status: 'Quote' }] }], staff: { staff: [{ uuid: 's', name: 'Sam' }] } }); const j = raw.lists[0].jobs[0]; const s = raw.summaries[0].job_summaries; return j.description.includes('Phase: 3') && j.total_invoice_amount === 12990 && s.length === 2 && s.find((x) => x.uuid === 'u1').is_scheduled === true && raw.staff[0].name === 'Sam'; } },
    { id: 'live.mapXero', title: 'Xero report payloads map to the finance summary, aged receivable rows and invoice pages', test: () => { const x = mapXero({ org: { name: 'Co', organisation_id: 'o' }, cash: { cash_balance: '100.5', amount_owed: '50', amount_due: '20', snapshot_date: '2026-12-07' }, pnl: { current_pnl: { period: { start_date: '2026-07-01', end_date: '2026-12-07' }, total_income: '1000', total_cost_of_sales: '200', gross_profit: '800', total_expenses: '900', net_profit: '-100' }, income_accounts: { all_accounts: [{ account_name: 'Sales', current_balance: '1000' }, { account_name: 'Zero', current_balance: '0.00' }] }, expense_accounts: { all_accounts: [{ account_name: 'Wages', current_balance: '900' }] } }, receivables: [{ total_outstanding: '50', overdue_total: '50', invoice_count: 1, aged_receivables: [{ contact: { name: 'Jo' }, document_number: 'INV-1', document_reference: 'SM8- 77- 1 A St', due_date: '2026-12-01', total: '50.0' }] }], invoices: [{ invoices: [{ invoice_number: 'INV-1' }] }] }); const s = x.summary; return s.org.name === 'Co' && s.cash.cashBalance === 100.5 && s.pnl.netProfit === -100 && s.pnl.income.length === 1 && s.agedReceivables.rows[0].ref.includes('SM8') && s.agedReceivables.total === 50 && x.invoices[0].invoices.length === 1; } },
    { id: 'live.buildModel', title: 'Live payloads build a real business model: sites, stages, receivables linked to jobs', test: async () => { const { buildModel } = await import('../business/model.js'); const raw = buildRaw({ servicem8: { lists: [{ jobs: [{ uuid: 'u1', job_number: '77', title: 'Test Solar', status: 'Completed', address: '1 Alpha St\nRyde NSW 2112' }], job_records: [{ uuid: 'u1', generated_job_id: '77', job_description: 'Customer Name: Jo Example\nPhase: 1\nSolar Panels: 10 x 440 W', total_invoice_amount: '9900', payment_amount: 0 }] }], summaries: [] }, xero: { org: { name: 'Test Solar' }, cash: { cash_balance: '10', amount_owed: '9900', amount_due: '0' }, receivables: [{ total_outstanding: '9900', overdue_total: '9900', invoice_count: 1, aged_receivables: [{ contact: { name: 'Jo Example' }, document_number: 'INV-9', document_reference: 'SM8- 77- 1 Alpha St Ryde NSW 2112', due_date: '2026-11-01', total: '9900' }] }] }, gmail: [{ threads: [] }] }); const m = buildModel(raw, { now: new Date('2026-12-07T00:00:00Z') }); return m.company.name === 'Test Solar' && m.jobs.length === 1 && m.jobs[0].customer === 'Jo Example' && m.sites.length === 1 && m.finance.ar.rows[0].job && String(m.finance.ar.rows[0].job.jobNumber) === '77' && m.finance.cash.receivables === 9900; } },
    { id: 'live.workPrompt', title: 'The work prompt carries each task record and passages; replies are parsed defensively', test: () => { const p = workPrompt([{ id: 'T1', subject: 'Chase INV-9', team: 'Finance', record: { type: 'business finding', title: 'Overdue' }, passages: [{ code: 'XERO', heading: 'Reminders', text: 'Send reminders' }] }], { company: 'Test Solar' }); const out = parseWork([{ id: 'T1', research: 'r', action: 'a', audit: { verdict: 'Rework', reason: 'x' }, review: 'v', citations: ['XERO'] }, { id: 'T9', research: 'ghost' }, 'junk'], ['T1']); return p.includes('TASK 1 id=T1') && p.includes('Test Solar') && p.includes('[XERO – Reminders]') && out.length === 1 && out[0].audit.verdict === 'rework' && out[0].citations[0] === 'XERO'; } },
    { id: 'live.syncAndWork', title: 'With a connector bridge and Claude present: sync rebuilds the model, failures are named per connector, live work walks tasks to sign-off', test: async () => {
        const { createContext } = await import('./context.js'); const { searchLibrary: sl } = await import('../domain/library.js'); const ctx = createContext({ seed: 3 });
        const answers = { 'ServiceM8:list_jobs': (i) => (i.filter_status === 'Work Order' ? { jobs: [{ uuid: 'u1', job_number: '77', title: 'Test Solar', status: 'Work Order', address: '1 Alpha St\nRyde NSW 2112' }], job_records: [{ uuid: 'u1', generated_job_id: '77', job_description: 'Customer Name: Jo Example\nPhase: 1', total_invoice_amount: '9900' }] } : { jobs: [] }), 'ServiceM8:get_jobs_in_filter': () => ({ job_summaries: [], has_more: false }), 'ServiceM8:list_staff': () => ({ staff: [] }), 'Xero:get_connected_organisations': () => ({ organisations: [{ organisation_id: 'o', name: 'Test Solar' }] }), 'Xero:get_cash_position': () => ({ cash_balance: '10', amount_owed: '9900', amount_due: '0' }), 'Xero:get_aged_receivables': () => ({ total_outstanding: '9900', overdue_total: '9900', invoice_count: 1, aged_receivables: [{ contact: { name: 'Jo Example' }, document_number: 'INV-9', document_reference: 'SM8- 77- 1 Alpha St', due_date: '2026-01-01', total: '9900' }], next_cursor: null }), 'Gmail:search_threads': () => { throw { code: 'needs_reauth', message: 'expired' }; } };
        const mcp = { callTool: async (server, tool, input) => { const f = answers[`${server}:${tool}`]; if (!f) throw { code: 'tool_error', message: 'not stubbed' }; return { payload: f(input || {}) }; } };
        const sample = Object.assign(async () => ({ text: 'ok', truncated: false }), { json: async (prompt) => [...prompt.matchAll(/TASK \d+ id=(\S+)/g)].map((m) => ({ id: m[1], research: 'r', action: 'a', audit: { verdict: 'pass', reason: 'ok' }, review: 'v', citations: [] })), limits: async () => ({ maxPromptBytes: 262144 }) });
        const live = createLive(ctx, { claude: { use: async (n) => (n === 'mcp' ? mcp : n === 'sample' ? sample : null) }, searchLibrary: sl }); await live.connect();
        const r = await live.sync(); const gm = live.state.sources.gmail; ctx.world.findings = ctx.business.model.insights || []; ctx.world.workforce.sweep(ctx.world, { findings: ctx.world.findings });
        const before = ctx.world.workforce.stats.signoffs; const w = await live.work({ count: 3 }); for (let i = 0; i < 6; i++) ctx.world.tick(0.5); ctx.clock.stop();
        return live.canSync && live.canAsk && r.ok && r.jobs === 1 && r.failed.includes('gmail') && gm.state === 'error' && /Reconnect Gmail/.test(gm.error) && live.state.sources.servicem8.state === 'ok' && w.ok && w.results.length >= 1 && live.outputs().length === w.results.length && ctx.world.workforce.stats.signoffs > before;
    } },
    { id: 'live.absent', title: 'Outside a Claude artifact nothing pretends: no bridge, sync and work report unavailable', test: async () => { const c = memCtx(); c.business = { model: null }; const live = createLive(c, { claude: null }); await live.connect(); const s = await live.sync(); const w = await live.work(); return live.state.ready && !live.available && s.reason === 'unavailable' && w.reason === 'unavailable'; } }
];
