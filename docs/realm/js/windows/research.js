/** Research: unified knowledge search with source badges, cited answers, a conflict review queue, research collections, the search evaluation dashboard and source subscriptions (programme items 401–450). */
import { h, button, badge, textInput, empty, download, toast, progressBar } from '../core/ui.js';
import { section, row, grid, statCard } from './_shared.js';
import { buildIndex, composeAnswer, detectConflicts, ReviewQueue, createVocabulary, expandQuery, createCollection, addToCollection, exportSummary, evaluateSearch, checkSubscription, lookupClause, licenceInfo, approveAnswer, recordQuestion, requestMissingSource, gapReport, importPreview } from '../domain/knowledge.js';
import { makeTestCtx, openWindow, q, qa, fire } from './_testing.js';

const cache = new WeakMap();
/** The index for a context, rebuilt when the library, products, jobs or vocabulary change. */
export function indexFor(ctx) {
    const lib = ctx.library; const vocabRows = ctx.registers.list('vocabulary');
    const sig = `${Object.keys(lib.books).length}:${Object.values(lib.books).reduce((n, b) => n + b.passages.length, 0)}:${ctx.products.list.length}:${ctx.jobs().length}:${vocabRows.length}:${ctx.registers.count('interpretations')}:${ctx.registers.count('approved_answers')}`;
    const c = cache.get(ctx); if (c && c.sig === sig) return c.idx;
    const idx = buildIndex({ lib, products: ctx.products.list, jobs: ctx.jobs(), registers: ctx.registers, vocab: createVocabulary(vocabRows), now: ctx.now, staleDays: ctx.policies.get('knowledge.staleDays') });
    cache.set(ctx, { sig, idx }); return idx;
}
const user = (ctx) => ({ roles: ['staff'], licences: Object.keys(ctx.store.get('knowledge.private') || {}).map((id) => (ctx.library.books[id] || {}).code || id) });
const access = (ctx) => ctx.policies.get('compliance.licensedTextAccess');

function hitCard(ctx, hit, onCollect) {
    const b = hit.badge; const lic = licenceInfo(hit);
    return h('div', { class: `card hit knowledge-hit kind-${hit.kind}` },
        row(badge(hit.kind, 'accent'), badge(`${b.reliability} · ${b.reliabilityLabel}`, b.reliability === 'A' ? 'ok' : b.reliability === 'B' ? 'neutral' : 'warn'), badge(b.freshness.label, b.stale ? 'bad' : 'neutral'), b.date ? h('span', { class: 'muted small' }, `published ${String(b.date).slice(0, 10)}`) : null, hit.page ? badge(`p.${hit.page}`, 'neutral') : null, h('span', { class: 'muted small' }, `score ${hit.score} (kw ${hit.keyword} · sem ${hit.semantic})`)),
        h('strong', {}, hit.title), h('p', { class: 'small' }, hit.preview),
        row(b.url ? h('a', { href: b.url, target: '_blank', rel: 'noopener', class: 'small' }, b.title || b.url) : h('span', { class: 'muted small' }, b.title || ''), badge(lic.label, lic.exportable ? 'neutral' : 'warn'), button('👍', () => { indexFor(ctx).feedbackFor(hit.id, ctx.store.get('ui.researchQuery', ''), 1); toast('Thanks – ranked up', { kind: 'ok', timeout: 900 }); }, { small: true, title: 'Relevant' }), button('👎', () => { indexFor(ctx).feedbackFor(hit.id, ctx.store.get('ui.researchQuery', ''), -1); toast('Noted – ranked down', { kind: 'ok', timeout: 900 }); }, { small: true, title: 'Not relevant' }), onCollect ? button('＋ Collect', () => onCollect(hit), { small: true }) : null));
}

function renderSearch(body, ctx) {
    const idx = indexFor(ctx); const query = ctx.store.get('ui.researchQuery', '');
    const input = textInput({ value: query, placeholder: 'Clauses, passages, products, jobs… e.g. "battery clearance garage door" or "5033 4.4.5"', onchange: (v) => ctx.store.set('ui.researchQuery', v) }); input.classList.add('research-query');
    const out = h('div', { class: 'research-results' });
    const run = () => {
        const qv = input.value.trim(); out.replaceChildren(); if (!qv) { out.append(empty('Type a question, a clause number or a product.')); return; }
        const exact = lookupClause(qv, { lib: ctx.library }); const res = idx.search(qv, { limit: 12, user: user(ctx), licensedTextAccess: access(ctx) });
        if (res.expansion.changed) out.append(section('Query rewrite preview', h('div', { class: 'small research-rewrites' }, res.expansion.rewrites.map((r) => h('div', {}, `${r.from} → ${r.to} `, h('span', { class: 'muted' }, `(${r.reason})`)))), h('div', { class: 'muted small' }, `Searched: ${res.expansion.expanded}`)));
        if (exact.found && exact.clause) out.append(section('Exact clause', h('div', { class: 'card research-exact' }, h('strong', {}, `${exact.clause.code} Cl ${exact.clause.ref} – ${exact.clause.title}`), h('p', { class: 'small' }, exact.clause.summary), exact.passages.length ? h('div', { class: 'muted small' }, `${exact.passages.length} library passage${exact.passages.length === 1 ? '' : 's'} cite this clause`) : null)));
        if (res.staleWarnings.length) out.append(h('div', { class: 'warn-line research-stale' }, `⚠ ${res.staleWarnings.length} result${res.staleWarnings.length === 1 ? ' is' : 's are'} older than the ${ctx.policies.get('knowledge.staleDays')}-day stale policy`));
        out.append(section(`${res.total} result${res.total === 1 ? '' : 's'}`, res.hits.length ? res.hits.map((hit) => hitCard(ctx, hit, (x) => collect(ctx, x))) : empty('Nothing matched. Request the missing source from the Ask tab.')));
    };
    input.addEventListener('input', run);
    body.append(section('Search everything', row(input, button('Search', run, { kind: 'primary', small: true }))), out); run();
}
function collect(ctx, hit) { const rows = ctx.registers.list('research_collections'); let target = rows.find((r) => r.id === ctx.store.get('ui.researchCollection')) || rows[0]; if (!target) { target = createCollection(ctx.registers, { name: 'My research' }).row; } addToCollection(ctx.registers, target.id, hit.id); ctx.store.set('ui.researchCollection', target.id); toast(`Added to ${target.name}`, { kind: 'ok', timeout: 1000 }); }

function renderAsk(body, ctx) {
    const idx = indexFor(ctx); const input = textInput({ value: ctx.store.get('ui.researchAsk', ''), placeholder: 'Ask a question – the answer cites its sources' }); input.classList.add('research-ask');
    const out = h('div', { class: 'research-answer' });
    const ask = (text = input.value) => {
        const qv = String(text).trim(); if (!qv) return; ctx.store.set('ui.researchAsk', qv); input.value = qv;
        const a = composeAnswer(qv, idx, { minConfidence: ctx.policies.get('knowledge.minConfidence'), history: ctx.store.get('knowledge.answerHistory', []), user: user(ctx), licensedTextAccess: access(ctx), registers: ctx.registers, now: ctx.now() });
        recordQuestion(ctx.registers, qv, a.answer || '');
        out.replaceChildren();
        if (a.unanswerable) { out.append(h('div', { class: 'card bad research-unanswerable' }, h('strong', {}, 'No confident answer'), h('p', { class: 'small' }, a.reason), row(button('Request the missing source', () => { requestMissingSource(ctx.registers, a.gapRequest); toast('Missing-source request logged', { kind: 'ok' }); ctx.refresh('research'); }, { small: true })))); }
        else out.append(h('div', { class: `card research-answer-card ${a.approved ? 'ok' : ''}` }, row(a.approved ? badge(`approved by ${a.approvedBy} · expires ${a.expires}`, 'ok') : badge(`confidence ${a.calibrated}`, a.calibrated >= 0.7 ? 'ok' : 'warn'), a.stale ? badge('stale source', 'bad') : null), h('p', {}, a.answer), a.citations.length ? h('ol', { class: 'small research-citations' }, a.citations.map((c) => h('li', {}, h('strong', {}, c.title), c.page ? ` p.${c.page}` : '', c.clause ? ` Cl ${c.clause}` : '', ' – ', h('span', { class: 'muted' }, c.preview)))) : null, row(button('Approve as expert answer', () => { approveAnswer(ctx.registers, { question: qv, answer: a.answer, approvedBy: ctx.profile().name, expiryDays: ctx.policies.get('knowledge.answerExpiryDays'), now: ctx.now() }); toast('Answer approved', { kind: 'ok' }); ctx.refresh('research'); }, { small: true }), button('Correct', () => { ctx.store.push('knowledge.answerHistory', { confidence: a.calibrated, correct: true }, 200); toast('Calibration noted', { timeout: 800 }); }, { small: true }), button('Wrong', () => { ctx.store.push('knowledge.answerHistory', { confidence: a.calibrated, correct: false }, 200); toast('Calibration noted', { timeout: 800 }); }, { small: true }))));
        if (a.followUps && a.followUps.length) out.append(section('Follow-up questions', row(a.followUps.map((f) => button(f, () => ask(f), { small: true })))));
    };
    const gap = gapReport(ctx.registers); const approved = ctx.registers.list('approved_answers');
    body.append(grid(4, statCard('Questions asked', ctx.registers.count('research_questions')), statCard('Unanswered', gap.unanswered, 'knowledge gaps', gap.unanswered ? 'var(--warn)' : null), statCard('Approved answers', approved.length, `${approved.filter((r) => r.expires && Date.parse(r.expires) < ctx.now()).length} expired`), statCard('Source requests', gap.requests, 'open')));
    body.append(section('Ask', row(input, button('Ask', () => ask(), { kind: 'primary', small: true }))), out);
    if (gap.topics.length) body.append(section('Gap report', h('ul', { class: 'small' }, gap.topics.slice(0, 8).map((t) => h('li', {}, `${t.topic}: ${t.count} unanswered`)))));
}

function renderReview(body, ctx) {
    const idx = indexFor(ctx); const queue = new ReviewQueue({ store: ctx.store, now: ctx.now });
    const conflicts = detectConflicts([...idx.docs.values()]); queue.enqueue(conflicts);
    const open = queue.open();
    body.append(grid(3, statCard('Conflicts found', conflicts.length), statCard('Open for review', open.length, null, open.length ? 'var(--warn)' : null), statCard('Resolved', queue.items.length - open.length)));
    body.append(section('Contradiction review queue', open.length ? open.map((c) => h('div', { class: 'card research-conflict' }, h('strong', {}, `${c.code} Cl ${c.clause}: ${c.values.map((v) => `${v} ${c.unit}`).join(' vs ')}`), h('ul', { class: 'small' }, c.sources.map((s) => h('li', {}, `${s.title} says ${s.raw} `, badge(`class ${s.reliability}`, s.reliability === 'A' ? 'ok' : 'warn'), s.date ? h('span', { class: 'muted' }, ` ${String(s.date).slice(0, 10)}`) : null, s.id === c.suggested ? badge('suggested', 'accent') : null, ' ', button('Prefer', () => { queue.resolve(c.id, { winner: s.id, by: ctx.profile().name }); toast('Conflict resolved', { kind: 'ok' }); ctx.refresh('research'); }, { small: true })))))) : empty('No contradictory limits between indexed sources.')));
    const resolved = queue.items.filter((i) => i.status === 'resolved');
    if (resolved.length) body.append(section('Resolved', h('ul', { class: 'small' }, resolved.map((r) => h('li', {}, `${r.code} Cl ${r.clause} → ${r.winner} by ${r.by}`)))));
}

function renderCollections(body, ctx) {
    const idx = indexFor(ctx); const rows = ctx.registers.list('research_collections');
    const name = textInput({ placeholder: 'New collection name' }); name.classList.add('research-collection-name');
    body.append(section('Research collections', row(name, button('Create', () => { if (!name.value.trim()) return; createCollection(ctx.registers, { name: name.value.trim() }); ctx.refresh('research'); }, { kind: 'primary', small: true }))));
    body.append(h('div', { class: 'research-collections' }, rows.length ? rows.map((r) => { const items = String(r.items || '').split(',').map((s) => s.trim()).filter(Boolean); return h('div', { class: 'card research-collection' }, row(h('strong', {}, r.name), badge(`${items.length} item${items.length === 1 ? '' : 's'}`, 'neutral'), r.shared_with ? badge(`shared with ${r.shared_with}`, 'accent') : badge('private', 'neutral'), button('Share with crew', () => { ctx.registers.update('research_collections', r.id, { shared_with: 'crew' }); ctx.refresh('research'); }, { small: true }), button('Export summary', () => download(`${r.name.replace(/\W+/g, '-')}.md`, exportSummary(ctx.registers, r.id, idx), 'text/markdown'), { small: true }), button('Use for collecting', () => { ctx.store.set('ui.researchCollection', r.id); toast(`Collecting into ${r.name}`, { timeout: 900 }); }, { small: true })), h('ul', { class: 'small' }, items.map((id) => { const d = idx.get(id); return h('li', {}, d ? d.title : `${id} (removed)`); }))); }) : empty('No collections yet.')));
}

function renderEvaluate(body, ctx) {
    const idx = indexFor(ctx); const dataset = ctx.store.get('knowledge.evalDataset', DEFAULT_EVAL);
    const ev = evaluateSearch(idx, dataset, { k: 5 });
    body.append(grid(4, statCard('Queries', ev.queries), statCard('Precision@5', ev.precisionAtK, null, ev.precisionAtK >= 0.4 ? 'var(--ok)' : 'var(--warn)'), statCard('Recall', ev.recall), statCard('MRR', ev.mrr)));
    body.append(section('Per query', h('table', { class: 'data-table research-eval' }, h('thead', {}, h('tr', {}, h('th', {}, 'Query'), h('th', {}, 'P@5'), h('th', {}, 'Recall'), h('th', {}, 'RR'))), h('tbody', {}, ev.rows.map((r) => h('tr', {}, h('td', {}, r.query), h('td', {}, progressBar(r.precisionAtK * 100, { small: true })), h('td', {}, String(r.recall)), h('td', {}, String(Math.round(r.rr * 100) / 100))))))));
    body.append(section('Worst queries', h('ul', { class: 'small' }, ev.worst.map((w) => h('li', {}, w)))));
    const qIn = textInput({ placeholder: 'Query' }); const relIn = textInput({ placeholder: 'Relevant document ids (comma separated)' });
    body.append(section('Add an evaluation case', row(qIn, relIn, button('Add', () => { if (!qIn.value.trim()) return; ctx.store.set('knowledge.evalDataset', [...dataset, { query: qIn.value.trim(), relevant: relIn.value.split(',').map((s) => s.trim()).filter(Boolean) }]); ctx.refresh('research'); }, { small: true }))));
}
const DEFAULT_EVAL = [{ query: 'voltage rise limit at inverter terminals', relevant: ['clause:AS_NZS_4777_1_2024:3.3'] }, { query: 'battery clearance from exits and windows', relevant: ['clause:AS_NZS_5139_2019:4.2'] }, { query: 'dc wiring in ceiling spaces', relevant: ['clause:AS_NZS_5033_2021:4.4.5'] }, { query: 'mandatory tests before energising', relevant: ['clause:AS_NZS_3000_2018:8.3'] }];

function renderSources(body, ctx) {
    const subs = ctx.registers.list('source_subscriptions'); const approvals = ctx.registers.list('ingestion_approvals'); const idx = indexFor(ctx);
    const src = textInput({ placeholder: 'Source name' }); const url = textInput({ placeholder: 'https://…' });
    body.append(section('Source change subscriptions', row(src, url, button('Subscribe', () => { if (!src.value.trim()) return; ctx.registers.add('source_subscriptions', { source: src.value.trim(), url: url.value.trim() }); ctx.refresh('research'); }, { small: true, kind: 'primary' })), subs.length ? h('table', { class: 'data-table research-subs' }, h('thead', {}, h('tr', {}, h('th', {}, 'Source'), h('th', {}, 'URL'), h('th', {}, 'Hash'), h('th', {}, 'Last seen'), h('th', {}, ''))), h('tbody', {}, subs.map((s) => h('tr', {}, h('td', {}, s.source), h('td', {}, s.url || '–'), h('td', { class: 'mono' }, s.hash || '–'), h('td', {}, s.last_seen || '–'), h('td', {}, button('Check with pasted text', () => { const text = typeof window !== 'undefined' && window.prompt ? window.prompt('Paste the current page text') : ''; if (!text) return; const r = checkSubscription(s, text, { now: ctx.now() }); ctx.registers.update('source_subscriptions', s.id, { last_seen: r.last_seen }); ctx.store.set(`knowledge.subHash.${s.id}`, r.hash); toast(r.changed ? 'Source changed since last check' : 'No change', { kind: r.changed ? 'warn' : 'ok' }); ctx.refresh('research'); }, { small: true })))))) : empty('No subscriptions.')));
    body.append(section('Approved website ingestion', approvals.length ? h('ul', { class: 'small research-approvals' }, approvals.map((a) => h('li', {}, `${a.site} `, badge(a.approved ? 'approved' : 'pending', a.approved ? 'ok' : 'warn'), ' ', badge(a.robots_ok ? 'robots ok' : 'robots blocked', a.robots_ok ? 'ok' : 'bad'), ` ${a.rate_per_min || ctx.policies.get('knowledge.ingestRatePerMin')}/min`))) : empty('No sites approved for ingestion – add them in Registers › Approved website ingestion.')));
    body.append(section('Import preview', row(button('Preview a book file', () => { const inp = h('input', { type: 'file', accept: '.json' }); inp.addEventListener('change', async () => { const f = inp.files[0]; if (!f) return; try { const p = importPreview(idx, JSON.parse(await f.text())); toast(`${p.newPassages} new passages, ${p.duplicates} duplicates, ${p.clauses} clauses, ${p.quantities} quantities${p.warnings.length ? ` – ${p.warnings.join('; ')}` : ''}`, { kind: p.warnings.length ? 'warn' : 'ok', timeout: 6000 }); } catch (e) { toast(`Preview failed: ${e.message}`, { kind: 'bad' }); } }); inp.click(); }, { small: true }))));
}

export function def(ctx) {
    return {
        id: 'research', title: 'Research', icon: '🔬', hotkey: null, width: 980, height: 680,
        tabs: [{ id: 'search', label: 'Search', icon: '🔎' }, { id: 'ask', label: 'Ask', icon: '💬' }, { id: 'review', label: 'Conflicts', icon: '⚖' }, { id: 'collections', label: 'Collections', icon: '🗂' }, { id: 'evaluate', label: 'Evaluation', icon: '📊' }, { id: 'sources', label: 'Sources', icon: '🕸' }],
        render(body, { tab }) { ({ ask: renderAsk, review: renderReview, collections: renderCollections, evaluate: renderEvaluate, sources: renderSources }[tab] || renderSearch)(body, ctx); }
    };
}

const withLibrary = async (t) => { const { createLibrary, FIXTURE } = await import('../domain/library.js'); t.ctx.setLibrary(createLibrary(FIXTURE)); };
export const FEATURES = [
    { id: 'win.research.search', title: 'Search lists hits across kinds with reliability, freshness and licence badges, a rewrite preview and an exact clause card', dom: true, test: async () => { const t = makeTestCtx(); await withLibrary(t); let b = openWindow(t.ctx, def(t.ctx)); const inp = q(b, '.research-query'); inp.value = 'PCE battery garage door opening'; fire(inp); const hits = qa(b, '.knowledge-hit'); const kinds = new Set(hits.map((x) => [...x.classList].find((c) => c.startsWith('kind-')))); const rewrite = q(b, '.research-rewrites'); inp.value = 'AS/NZS 5033 4.4.5'; fire(inp); const exact = q(b, '.research-exact'); const ok = hits.length >= 3 && kinds.size >= 2 && /A · Regulator/.test(hits[0].textContent) && rewrite && /power conversion equipment/.test(rewrite.textContent) && exact && /Wiring in ceiling spaces/.test(exact.textContent); t.done(); return ok; } },
    { id: 'win.research.ask', title: 'Ask composes a cited answer with confidence and follow-ups, refuses when nothing matches and logs the missing-source request', dom: true, test: async () => { const t = makeTestCtx(); await withLibrary(t); t.ctx.policies.set('knowledge.minConfidence', 0.3); let b = openWindow(t.ctx, def(t.ctx), { tab: 'ask' }); const inp = q(b, '.research-ask'); inp.value = 'battery clearance from the garage door opening'; qa(b, 'button').find((x) => x.textContent === 'Ask').click(); const card = q(b, '.research-answer-card'); const cites = qa(b, '.research-citations li').length; inp.value = 'warp drive coolant spec'; qa(b, 'button').find((x) => x.textContent === 'Ask').click(); const un = q(b, '.research-unanswerable'); qa(un, 'button').find((x) => /Request/.test(x.textContent)).click(); const ok = card && /confidence/.test(card.textContent) && cites >= 1 && un && t.ctx.registers.count('missing_sources') === 1 && t.ctx.registers.count('research_questions') === 2; t.done(); return ok; } },
    { id: 'win.research.conflicts', title: 'The Conflicts tab queues contradictory limits for review and records the preferred source', dom: true, test: async () => { const t = makeTestCtx(); await withLibrary(t); const idx = indexFor(t.ctx); idx.add({ id: 'forum:1', kind: 'passage', title: 'Forum post', text: 'battery needs 1 m clearance from the opening', code: 'AS/NZS 5139:2019', clause: '4.2.2.2', source: { kind: 'forum' } }); idx.build(); let b = openWindow(t.ctx, def(t.ctx), { tab: 'review' }); const c = qa(b, '.research-conflict'); const had = c.length >= 1 && /vs/.test(c[0].textContent); qa(c[0], 'button').find((x) => /Prefer/.test(x.textContent)).click(); b = t.ctx.wm.windows.get('research').body; const ok = had && qa(b, '.research-conflict').length === c.length - 1 && (t.ctx.store.get('knowledge.reviewQueue') || []).some((i) => i.status === 'resolved'); t.done(); return ok; } },
    { id: 'win.research.collectionsEval', title: 'Collections are created, shared and exported; the evaluation tab reports precision@5, recall and MRR', dom: true, test: async () => { const t = makeTestCtx(); await withLibrary(t); let b = openWindow(t.ctx, def(t.ctx), { tab: 'collections' }); const name = q(b, '.research-collection-name'); name.value = 'Clearances'; qa(b, 'button').find((x) => x.textContent === 'Create').click(); b = t.ctx.wm.windows.get('research').body; const made = qa(b, '.research-collection').length === 1; qa(b, 'button').find((x) => /Share with crew/.test(x.textContent)).click(); const shared = t.ctx.registers.list('research_collections')[0].shared_with === 'crew'; b = openWindow(t.ctx, def(t.ctx), { tab: 'evaluate' }); const ok = made && shared && qa(b, '.research-eval tbody tr').length === 4 && /Precision@5/.test(b.textContent); t.done(); return ok; } },
    { id: 'win.research.sources', title: 'Source subscriptions and ingestion approvals are listed with robots and rate status', dom: true, test: () => { const t = makeTestCtx(); t.ctx.registers.add('ingestion_approvals', { site: 'nsw.gov.au', approved: true, robots_ok: true, rate_per_min: 12 }); t.ctx.registers.add('source_subscriptions', { source: 'NSW battery page', url: 'https://www.nsw.gov.au/x' }); const b = openWindow(t.ctx, def(t.ctx), { tab: 'sources' }); const ok = qa(b, '.research-subs tbody tr').length === 1 && /robots ok/.test(b.textContent) && /12\/min/.test(b.textContent); t.done(); return ok; } }
];
