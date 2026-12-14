/** Live: connect the real business (ServiceM8, Xero, Gmail, Drive, Calendar through the owner's own connectors), put the minions on real work with Claude, and ask Ultron about the business. */
import { h, button, badge, select, empty, toast, download } from '../core/ui.js';
import { LIVE_SERVERS } from '../core/live.js';
import { section, row, grid, statCard, money } from './_shared.js';
import { makeTestCtx, openWindow, q, qa } from './_testing.js';

const STATE_KIND = { ok: 'ok', error: 'bad', syncing: 'accent' };
const when = (ms) => (ms ? new Date(ms).toLocaleString() : 'never');
let stopper = null;

function renderConnect(body, ctx) {
    const live = ctx.live; const m = ctx.business.model;
    if (!live.state.ready) { body.append(empty('Checking what this page can reach…')); return; }
    if (!live.canSync) {
        body.append(section('Not connected to anything real here', h('p', {}, 'This copy of the realm is not running inside your Claude artifact, so it cannot reach your connectors. Open the realm from your Claude artifact link and this window will offer ServiceM8, Xero, Gmail, Drive and Calendar.'),
            h('p', { class: 'muted small' }, m ? `A business model from ${ctx.business.status().loadedFrom || 'a snapshot'} is loaded (${m.jobs.length} jobs).` : 'No business data is loaded. You can still unseal a snapshot from Business (Shift+B).')));
        return;
    }
    body.append(grid(4, statCard('Last live sync', when(live.state.lastSync)), statCard('Real jobs', m ? m.jobs.length : 0, m ? `${m.sites.length} sites` : 'not synced'), statCard('Receivables', m && m.finance && m.finance.cash ? money(m.finance.cash.receivables) : '–', m && m.finance && m.finance.ar ? `${money(m.finance.ar.overdueTotal)} overdue` : null, m && m.finance && m.finance.ar && m.finance.ar.overdueTotal > 0 ? 'var(--warn)' : null), statCard('Open findings', m ? (m.insights || []).length : 0, 'raised from the real data')));
    const syncBtn = button(live.state.syncing ? 'Syncing…' : (live.state.lastSync ? 'Sync now' : 'Connect my business'), async () => { syncBtn.disabled = true; ctx.refresh('live'); const r = await live.sync(); if (r.ok) toast(`Synced: ${r.jobs} jobs, ${r.invoices} invoices, ${r.threads} threads, ${r.findings} findings${r.failed.length ? ` (${r.failed.length} connector${r.failed.length === 1 ? '' : 's'} need attention)` : ''}`, { kind: r.failed.length ? 'warn' : 'ok', timeout: 7000 }); else if (r.reason !== 'busy') toast('Nothing could be synced – see each connector below', { kind: 'bad' }); ctx.refresh(); }, { kind: 'primary', disabled: live.state.syncing });
    syncBtn.classList.add('live-sync');
    body.append(section('Your connectors', h('p', { class: 'muted small' }, 'Read-only. The first sync asks you to allow each connector. Nothing is written to ServiceM8, Xero, Gmail, Drive or Calendar, and nothing leaves this page except to Claude when you put the minions to work.'),
        h('table', { class: 'data-table live-table' }, h('thead', {}, h('tr', {}, h('th', {}, 'Connector'), h('th', {}, 'State'), h('th', {}, 'What to do'), h('th', {}, ''))), h('tbody', {}, LIVE_SERVERS.map((s) => { const st = live.state.sources[s.id] || {}; return h('tr', { class: `live-row ${st.state || ''}` }, h('td', {}, s.label), h('td', {}, badge(st.state || 'not synced', STATE_KIND[st.state] || 'neutral')), h('td', { class: 'small' }, st.error || (st.state === 'ok' ? `Synced ${when(st.at)}` : 'Press the button below.')), h('td', {}, button('Sync', async () => { await live.sync({ only: [s.id] }); ctx.refresh(); }, { small: true, disabled: live.state.syncing }))); }))),
        row(syncBtn, button('Open Business', () => ctx.open('business'), { small: true }), button('Open Ultron', () => ctx.open('ultron'), { small: true }))));
    const log = live.state.log.slice(-14).reverse();
    body.append(section('Sync log', log.length ? h('ul', { class: 'feed live-log' }, log.map((e) => h('li', { class: `feed-item ${e.kind}` }, h('span', { class: 'feed-icon' }, { ok: '✔', bad: '✘', warn: '!', info: '·' }[e.kind] || '·'), h('span', {}, e.text), h('span', { class: 'muted small' }, new Date(e.at).toLocaleTimeString())))) : empty('Nothing yet.')));
}

function renderWork(body, ctx) {
    const live = ctx.live; const wf = ctx.world.workforce; const outs = live.outputs();
    if (!live.canAsk) { body.append(section('Claude is not available here', h('p', {}, 'Real minion work needs the realm opened from your Claude artifact link. Until then the workforce runs as a simulation.'))); }
    else {
        const openReal = wf.tasks.filter((t) => t.status !== 'done' && (t.kind === 'finding' || t.kind === 'job')).length;
        const count = select([2, 4, 6].map((n) => ({ value: String(n), label: `${n} tasks` })), { value: String(ctx.store.get('ui.liveCount', 4)) }); count.classList.add('live-count'); count.addEventListener('change', () => ctx.store.set('ui.liveCount', Number(count.value)));
        const go = button(live.state.working ? 'Minions working…' : 'Put the minions to work', async () => { stopper = new AbortController(); go.disabled = true; ctx.refresh('live'); const r = await live.work({ count: Number(count.value), signal: stopper.signal }); stopper = null; if (r.ok && r.results.length) toast(`${r.results.length} real task${r.results.length === 1 ? '' : 's'} worked and audited`, { kind: 'ok' }); else if (r.ok) toast('Nothing open to work on – sync the business first', { kind: 'info' }); else if (r.reason === 'not_granted') toast('Claude was not allowed for this page, so the minions cannot do live work', { kind: 'warn' }); else if (r.reason === 'rate_limited') toast('Your Claude usage limit was reached – try again later', { kind: 'warn' }); else if (r.reason !== 'cancelled' && r.reason !== 'busy') toast(`Live work stopped (${r.reason})`, { kind: 'bad' }); ctx.refresh(); }, { kind: 'primary', disabled: live.state.working });
        go.classList.add('live-go');
        body.append(grid(4, statCard('Real tasks open', openReal, 'findings and job tasks'), statCard('Worked live', outs.length, `${outs.filter((o) => o.audit.verdict === 'pass').length} passed audit`), statCard('Sent back by audit', outs.filter((o) => o.audit.verdict === 'rework').length, null, outs.some((o) => o.audit.verdict === 'rework') ? 'var(--warn)' : null), statCard('Signed off', wf.stats.signoffs, 'by Ultron')));
        body.append(section('Real work', h('p', { class: 'muted small' }, 'Each press takes the top open tasks from your real findings and jobs. One request to Claude researches every task against the actual record and the library, writes the action, audits it and reviews it. This uses your own Claude usage, so it runs only when you press the button.'), row(count, go, live.state.working ? button('Stop', () => { if (stopper) stopper.abort(); }, { small: true }) : null, outs.length ? button('Export', () => download('live-work.json', JSON.stringify(outs, null, 2), 'application/json'), { small: true }) : null)));
    }
    body.append(section(`Work done (${outs.length})`, outs.length ? h('div', { class: 'live-outputs' }, outs.slice(0, 40).map((o) => h('article', { class: `live-output ${o.audit.verdict}` },
        h('header', {}, h('strong', {}, o.subject), ' ', badge(o.audit.verdict === 'pass' ? 'audit passed' : 'sent back', o.audit.verdict === 'pass' ? 'ok' : 'warn'), h('span', { class: 'muted small' }, ` ${(wf.team(o.team) || { name: o.team }).name}${o.worker ? ` · ${o.worker}` : ''} · ${when(o.at)}`)),
        h('p', {}, h('b', {}, '🔍 Research: '), o.research), h('p', { class: 'live-action' }, h('b', {}, '🛠 Action: '), o.action), h('p', {}, h('b', {}, '🧾 Audit: '), o.audit.reason || o.audit.verdict), h('p', {}, h('b', {}, '⚖ Review: '), o.review),
        o.citations.length ? h('p', { class: 'muted small' }, 'Cites: ', o.citations.join(' · ')) : null))) : empty('No live work yet.')));
}

function renderAsk(body, ctx) {
    const live = ctx.live; const turns = ctx.store.get('live.chat', []);
    if (!live.canAsk) { body.append(section('Claude is not available here', h('p', {}, 'Open the realm from your Claude artifact link to ask Ultron about your business.'))); return; }
    const thread = h('div', { class: 'live-chat' }, turns.length ? turns.map((t) => h('div', { class: `live-turn ${t.role}` }, h('b', {}, t.role === 'user' ? 'You' : 'Ultron'), h('div', { class: 'live-text' }, t.content))) : empty('Ask about jobs, money owed, emails waiting, or what to do next.'));
    const box = h('textarea', { class: 'input live-question', rows: 2, placeholder: 'Who owes me the most, and which jobs are they?' });
    const send = button('Ask Ultron', async () => {
        const text = box.value.trim(); if (!text) return; const next = [...turns, { role: 'user', content: text }]; ctx.store.set('live.chat', next.slice(-12)); box.value = ''; send.disabled = true;
        const bubble = h('div', { class: 'live-turn assistant' }, h('b', {}, 'Ultron'), h('div', { class: 'live-text' }, 'Thinking…')); thread.append(h('div', { class: 'live-turn user' }, h('b', {}, 'You'), h('div', { class: 'live-text' }, text)), bubble); thread.scrollTop = thread.scrollHeight;
        stopper = new AbortController();
        try { const r = await live.ask(next.slice(-8), { signal: stopper.signal, onText: ({ text: t }) => { bubble.lastChild.textContent = t; thread.scrollTop = thread.scrollHeight; } }); ctx.store.set('live.chat', [...next, { role: 'assistant', content: r.text }].slice(-12)); }
        catch (e) { const copy = { not_granted: 'Claude was not allowed for this page.', rate_limited: 'Your Claude usage limit was reached. Try again later.', cancelled: 'Stopped.', refused: 'Claude declined that question.', session_expired: 'Sign in to Claude again.' }[e && e.code] || 'That did not go through. Try again.'; bubble.lastChild.textContent = (e && e.text ? `${e.text}\n\n` : '') + copy; }
        stopper = null; ctx.refresh('live');
    }, { kind: 'primary' });
    send.classList.add('live-send');
    body.append(section('Ask Ultron about the real business', thread, box, row(send, button('Stop', () => { if (stopper) stopper.abort(); }, { small: true }), button('Clear', () => { ctx.store.set('live.chat', []); ctx.refresh('live'); }, { small: true }), h('span', { class: 'muted small' }, ctx.business.model ? `Reads ${ctx.business.model.jobs.length} jobs, ${ctx.business.model.invoices.length} invoices, ${ctx.business.model.threads.length} threads and the library.` : 'Sync the business first so there is something to read.'))));
}

export function def(ctx) {
    return {
        id: 'live', title: 'Live – the real business', icon: '🛰', hotkey: null, width: 1000, height: 700,
        tabs: [{ id: 'connect', label: 'Connect', icon: '🛰' }, { id: 'work', label: 'Minions at work', icon: '🛠' }, { id: 'ask', label: 'Ask Ultron', icon: '👑' }],
        render(body, { tab }) { if (tab === 'work') return renderWork(body, ctx); if (tab === 'ask') return renderAsk(body, ctx); return renderConnect(body, ctx); }
    };
}

const fakeLive = async (t, { failGmail = false } = {}) => {
    const { createLive } = await import('../core/live.js'); const { searchLibrary } = await import('../domain/library.js');
    const answers = { 'ServiceM8:list_jobs': (i) => (i.filter_status === 'Work Order' ? { jobs: [{ uuid: 'u1', job_number: '77', title: 'Test Solar', status: 'Work Order', address: '1 Alpha St\nRyde NSW 2112' }], job_records: [{ uuid: 'u1', generated_job_id: '77', job_description: 'Customer Name: Jo Example', total_invoice_amount: '9900' }] } : { jobs: [] }), 'ServiceM8:get_jobs_in_filter': () => ({ job_summaries: [], has_more: false }), 'ServiceM8:list_staff': () => ({ staff: [] }), 'Xero:get_connected_organisations': () => ({ organisations: [{ organisation_id: 'o', name: 'Test Solar' }] }), 'Xero:get_cash_position': () => ({ cash_balance: '10', amount_owed: '9900', amount_due: '0' }), 'Xero:get_aged_receivables': () => ({ total_outstanding: '9900', overdue_total: '9900', invoice_count: 1, aged_receivables: [{ contact: { name: 'Jo Example' }, document_number: 'INV-9', document_reference: 'SM8- 77- 1 Alpha St', due_date: '2026-01-01', total: '9900' }], next_cursor: null }), 'Gmail:search_threads': () => { if (failGmail) throw { code: 'needs_reauth' }; return { threads: [] }; }, 'Google Drive:search_files': () => ({ files: [] }), 'Google Calendar:list_events': () => ({ events: [] }) };
    const mcp = { callTool: async (server, tool, input) => { const f = answers[`${server}:${tool}`]; if (!f) throw { code: 'tool_error', message: 'not stubbed' }; return { payload: f(input || {}) }; } };
    const sample = Object.assign(async (input, o) => { if (o && o.onText) o.onText({ text: 'Jo Example owes $9,900 on INV-9.', delta: 'Jo Example owes $9,900 on INV-9.' }); return { text: 'Jo Example owes $9,900 on INV-9.', truncated: false }; }, { json: async (prompt) => [...prompt.matchAll(/TASK \d+ id=(\S+)/g)].map((m) => ({ id: m[1], research: 'The record shows INV-9 overdue.', action: 'Call Jo Example today.', audit: { verdict: 'pass', reason: 'Matches the record.' }, review: '$9,900 at stake.', citations: [] })), limits: async () => ({ maxPromptBytes: 262144 }) });
    t.ctx.live = createLive(t.ctx, { claude: { use: async (n) => (n === 'mcp' ? mcp : n === 'sample' ? sample : null) }, searchLibrary }); await t.ctx.live.connect(); return t.ctx.live;
};
const settle = (ms = 30) => new Promise((r) => setTimeout(r, ms));
export const FEATURES = [
    { id: 'win.live.absent', title: 'Outside the artifact the window says plainly that nothing real is connected', dom: true, test: async () => { const t = makeTestCtx(); await t.ctx.live.connect(); const b = openWindow(t.ctx, def(t.ctx)); const ok = /Not connected to anything real here/.test(b.textContent) && !q(b, '.live-sync'); t.done(); return ok; } },
    { id: 'win.live.sync', title: 'Connect pulls the real connectors, rebuilds the model and names the fix for a failed connector', dom: true, test: async () => { const t = makeTestCtx({ withJob: false }); await fakeLive(t, { failGmail: true }); let b = openWindow(t.ctx, def(t.ctx)); q(b, '.live-sync').click(); for (let i = 0; i < 40 && !t.ctx.live.state.lastSync; i++) await settle(); await settle(); b = t.ctx.wm.windows.get('live').body; const m = t.ctx.business.model; const ok = m && m.jobs.length === 1 && qa(b, '.live-row.ok').length >= 2 && qa(b, '.live-row.error').length === 1 && /Reconnect Gmail/.test(b.textContent) && t.ctx.world.jobs.some((j) => j.real); t.done(); return ok; } },
    { id: 'win.live.work', title: 'Putting the minions to work produces researched, audited, reviewed outputs for real tasks', dom: true, test: async () => { const t = makeTestCtx({ withJob: false }); const live = await fakeLive(t); await live.sync(); let b = openWindow(t.ctx, def(t.ctx), { tab: 'work' }); q(b, '.live-go').click(); for (let i = 0; i < 40 && !live.outputs().length; i++) await settle(); await settle(); b = t.ctx.wm.windows.get('live').body; const ok = live.outputs().length >= 1 && qa(b, '.live-output').length >= 1 && /Research:/.test(b.textContent) && /audit passed/.test(b.textContent); t.done(); return ok; } },
    { id: 'win.live.ask', title: 'Asking Ultron streams an answer from the real model and keeps the conversation', dom: true, test: async () => { const t = makeTestCtx({ withJob: false }); const live = await fakeLive(t); await live.sync(); let b = openWindow(t.ctx, def(t.ctx), { tab: 'ask' }); q(b, '.live-question').value = 'Who owes me money?'; q(b, '.live-send').click(); for (let i = 0; i < 40 && t.ctx.store.get('live.chat', []).length < 2; i++) await settle(); b = t.ctx.wm.windows.get('live').body; const chat = t.ctx.store.get('live.chat', []); const ok = chat.length === 2 && chat[1].role === 'assistant' && /INV-9/.test(b.textContent); t.done(); return ok; } }
];
