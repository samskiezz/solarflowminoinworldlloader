/**
 * Automation: joins the running town to the notification centre and the
 * workflow engine so neither needs a person to press a button.
 *
 * - World events (a failed task, a town event, a hire, a finished building)
 *   are published into the notification centre and offered to the workflow
 *   engine as `world.<type>` triggers.
 * - Findings from the real business (overdue invoices, stuck jobs) are
 *   published once each, at a severity that follows the finding.
 * - A heartbeat advances both: retries, quiet-hour releases, digests,
 *   escalations, scheduled workflows, delays, approvals timing out.
 * - Storage is kept bounded so a town left running for months stays fast.
 *
 * Nothing here sends anything outside the browser. Email, SMS and push
 * deliveries are queued in `notify.outbox` for a server to drain.
 */
import { centre as centreOf } from '../windows/notifications-centre.js';
import { engine as engineOf } from '../windows/workflows.js';

/** World event type → notification severity. Types not listed are too chatty to notify on. */
export const WORLD_SEVERITY = Object.freeze({
    task_failed: 'warning', event: 'warning', death: 'warning',
    job_created: 'info', hired: 'info', recruit: 'info', level_up: 'info', achievement: 'info', growth: 'info', grown: 'info', workforce: 'info', birth: 'info', elder: 'info'
});
/** Business finding severity → notification severity. */
export const FINDING_SEVERITY = Object.freeze({ critical: 'critical', high: 'critical', medium: 'warning', low: 'info' });
export const LIMITS = Object.freeze({ items: 500, deliveries: 1000, escalations: 200, runs: 300 });
export const REMIND_MS = 7 * 86400000;

const TITLES = { task_failed: 'A task failed', event: 'Town event', death: 'A minion has died', job_created: 'New job', hired: 'New hire', recruit: 'Recruit arrived', level_up: 'Level up', achievement: 'Achievement', growth: 'The town grew', grown: 'A minion came of age', workforce: 'Workforce', birth: 'A minion was born', elder: 'A minion became an elder' };

/** Turn one world log entry into a notification, or null when it is not worth one. */
export function notificationFor(entry) {
    if (!entry || !entry.type) return null;
    const severity = WORLD_SEVERITY[entry.type];
    if (!severity) return null;
    const text = String(entry.text || '').trim();
    if (!text) return null;
    return { event: `world.${entry.type}`, severity, title: TITLES[entry.type] || entry.type, text, projectId: entry.jobId || null, dedupeKey: `world.${entry.type}|${entry.jobId || ''}|${text}` };
}

/** Turn one business finding into a notification. Each finding id is published once per dedupe window. */
export function notificationForFinding(finding) {
    if (!finding || !finding.title) return null;
    return { event: `business.${finding.category || 'finding'}`, severity: FINDING_SEVERITY[finding.severity] || 'warning', title: String(finding.title), text: String(finding.action || finding.detail || finding.text || ''), projectId: (finding.entity && finding.entity.id) || null, dedupeKey: `finding|${finding.id || finding.title}` };
}

/** Trim stored state to its limits, oldest first. Unacknowledged critical alerts are never dropped. */
export function prune(store, limits = LIMITS) {
    const out = { items: 0, deliveries: 0, runs: 0 };
    const s = store.get('notify.centre');
    if (s && Array.isArray(s.items)) {
        if (s.items.length > limits.items) {
            const excess = s.items.length - limits.items; let dropped = 0; const keep = [];
            for (const n of s.items) { if (dropped < excess && !(n.requiresAck && !(n.acks || []).length)) { dropped++; continue; } keep.push(n); }
            const live = new Set(keep.map((n) => n.id));
            out.items = dropped; s.items = keep;
            s.deliveries = (s.deliveries || []).filter((d) => live.has(d.notificationId));
            s.digest = (s.digest || []).filter((d) => live.has(d.notificationId));
        }
        if ((s.deliveries || []).length > limits.deliveries) { out.deliveries = s.deliveries.length - limits.deliveries; s.deliveries = s.deliveries.slice(-limits.deliveries); }
        if ((s.escalations || []).length > limits.escalations) s.escalations = s.escalations.slice(-limits.escalations);
        if (out.items || out.deliveries) store.set('notify.centre', s);
    }
    const w = store.get('workflows.state');
    if (w && Array.isArray(w.runs) && w.runs.length > limits.runs) {
        const finished = (r) => r.status !== 'running' && r.status !== 'waiting';
        const excess = w.runs.length - limits.runs; let dropped = 0;
        w.runs = w.runs.filter((r) => { if (dropped < excess && finished(r)) { dropped++; return false; } return true; });
        out.runs = dropped; if (dropped) store.set('workflows.state', w);
    }
    return out;
}

/**
 * Start the automation for a context. Returns a handle with `tick()` (run one
 * heartbeat now), `stats` and `stop()`.
 */
export function startAutomation(ctx, { intervalMs = 60000, setTimer = typeof setInterval === 'function' ? setInterval : null, clearTimer = typeof clearInterval === 'function' ? clearInterval : null, limits = LIMITS } = {}) {
    const centre = centreOf(ctx); const engine = engineOf(ctx);
    const stats = { published: 0, workflowsStarted: 0, ticks: 0, findings: 0, lastTick: null, errors: 0 };
    const allowed = () => !(ctx.policies && typeof ctx.policies.automationAllowed === 'function' && !ctx.policies.automationAllowed());
    const safely = (fn) => { try { return fn(); } catch (error) { stats.errors++; return null; } };

    const offWorld = ctx.bus.on('world:event', (entry) => safely(() => {
        const n = notificationFor(entry);
        if (n) { const r = centre.publish(n); if (r.ok && !r.deduped) { stats.published++; ctx.bus.emit('notifications:new', { id: r.item.id, severity: r.item.severity }); } }
        if (entry && entry.type && allowed()) stats.workflowsStarted += engine.emit(`world.${entry.type}`, { text: entry.text || '', jobId: entry.jobId || null, agent: entry.agent || entry.who || null }).length;
    }));

    const publishFindings = () => safely(() => {
        const findings = (ctx.world && ctx.world.findings) || [];
        // A finding that stays open is raised again after a week, not on every sync.
        const at = ctx.now(); const seen = ctx.store.get('automation.findingsSeen') || {}; let touched = false;
        for (const key of Object.keys(seen)) if (at - seen[key] > REMIND_MS * 4) { delete seen[key]; touched = true; }
        for (const f of findings.slice(0, 40)) { const n = notificationForFinding(f); if (!n) continue; if (seen[n.dedupeKey] && at - seen[n.dedupeKey] < REMIND_MS) continue; const r = centre.publish(n); seen[n.dedupeKey] = at; touched = true; if (r.ok && !r.deduped) { stats.published++; stats.findings++; } }
        if (touched) ctx.store.set('automation.findingsSeen', seen);
        if (findings.length && allowed()) stats.workflowsStarted += engine.emit('business.synced', { findings: findings.length }).length;
    });
    const offBusiness = ctx.bus.on('business:loaded', publishFindings);
    const offLive = ctx.bus.on('live:sync', (e) => { if (e && e.phase === 'done') publishFindings(); });

    const tick = () => safely(() => {
        const at = ctx.now();
        const c = centre.tick(at);
        const w = allowed() ? engine.tick(at) : { started: [], advanced: 0 };
        stats.workflowsStarted += w.started.length;
        const pruned = prune(ctx.store, limits);
        stats.ticks++; stats.lastTick = at;
        const changed = c.retried + c.deferred + c.digests.length + c.escalated.length + w.started.length;
        if (changed) { ctx.bus.emit('automation:tick', { at, notifications: c, workflows: { started: w.started.length, advanced: w.advanced }, pruned }); }
        return { notifications: c, workflows: w, pruned };
    });

    publishFindings(); // a model cached from the last session
    const timer = setTimer && intervalMs > 0 ? setTimer(tick, intervalMs) : null;
    return { centre, engine, stats, tick, publishFindings, stop() { offWorld(); offBusiness(); offLive(); if (timer && clearTimer) clearTimer(timer); } };
}

/* ---------- self-tests ---------- */
const mkCtx = async () => { const { createContext } = await import('./context.js'); let t = 1767600000000; const ctx = createContext({ now: () => t, seed: 5 }); ctx.advance = (ms) => { t += ms; }; return ctx; };
export const FEATURES = [
    { id: 'automation.worldMap', title: 'World events worth knowing become notifications; chatter does not', test: () => { const a = notificationFor({ type: 'task_failed', text: 'Volt failed the string test', jobId: 'J1' }); const b = notificationFor({ type: 'assigned', text: 'x' }); const c = notificationFor({ type: 'growth', text: 'The town grew: bakery built' }); return a.severity === 'warning' && a.event === 'world.task_failed' && a.projectId === 'J1' && b === null && c.severity === 'info' && notificationFor({ type: 'event', text: '' }) === null; } },
    { id: 'automation.findingMap', title: 'Business findings map to severities and dedupe on the finding id', test: () => { const hi = notificationForFinding({ id: 'ar.overdue:INV-1', category: 'receivables', severity: 'high', title: 'INV-1 is 40 days overdue', action: 'Call today' }); const lo = notificationForFinding({ id: 'x', severity: 'low', title: 'Tidy' }); return hi.severity === 'critical' && hi.event === 'business.receivables' && hi.dedupeKey === 'finding|ar.overdue:INV-1' && hi.text === 'Call today' && lo.severity === 'info' && notificationForFinding({}) === null; } },
    { id: 'automation.publishes', title: 'A failed task in the world lands in the notification centre without anyone pressing a button', test: async () => { const ctx = await mkCtx(); const a = startAutomation(ctx, { setTimer: null }); ctx.notify('task_failed', 'Volt failed the insulation test', { jobId: 'J7' }); ctx.notify('assigned', 'Volt took a task'); const inbox = a.centre.inbox(); a.stop(); return inbox.length === 1 && inbox[0].event === 'world.task_failed' && inbox[0].projectId === 'J7' && a.stats.published === 1; } },
    { id: 'automation.findings', title: 'Real-business findings are published once each sync and raised again only after a week', test: async () => { const ctx = await mkCtx(); const a = startAutomation(ctx, { setTimer: null }); ctx.world.findings = [{ id: 'ar.overdue:INV-9', category: 'receivables', severity: 'high', title: 'INV-9 overdue', action: 'Call the customer' }, { id: 'jobs.stuck:77', category: 'jobs', severity: 'medium', title: 'Job 77 has not moved' }]; ctx.bus.emit('live:sync', { phase: 'done' }); ctx.bus.emit('live:sync', { phase: 'done' }); const first = a.centre.inbox().length; ctx.advance(8 * 86400000); a.publishFindings(); const inbox = a.centre.inbox(); a.stop(); return first === 2 && a.stats.findings === 4 && inbox.length === 4 && inbox.some((n) => n.severity === 'critical' && n.requiresAck) && inbox.every((n) => n.count === 1); } },
    { id: 'automation.workflowTrigger', title: 'A published workflow with an event trigger runs when the world raises that event', test: async () => { const ctx = await mkCtx(); const a = startAutomation(ctx, { setTimer: null }); const e = a.engine; const saved = e.saveDefinition({ name: 'Flag failures', trigger: { kind: 'event', event: 'world.task_failed' }, steps: [{ id: 's1', type: 'action', action: 'log', params: { note: 'seen' } }] }); if (!saved.ok) return false; e.requestPublication(saved.workflow.id); e.approvePublication(saved.workflow.id, { by: 'approver' }); ctx.notify('task_failed', 'Ohm failed the earth test'); const runs = e.runs({ workflowId: saved.workflow.id }); a.stop(); return runs.length === 1 && /event:world\.task_failed/.test(runs[0].trigger) && a.stats.workflowsStarted === 1; } },
    { id: 'automation.tick', title: 'The heartbeat releases digests and advances workflows on its own', test: async () => { const ctx = await mkCtx(); const a = startAutomation(ctx, { setTimer: null }); ctx.notify('event', 'A storm is coming'); const before = a.centre.summary().digestQueued; ctx.advance(8 * 86400000); const r = a.tick(); a.stop(); return before >= 1 && r.notifications.digests.length >= 1 && a.centre.summary().digestQueued === 0 && a.stats.ticks === 1; } },
    { id: 'automation.prune', title: 'Stored notifications stay bounded and unacknowledged critical alerts are kept', test: () => { const data = {}; const store = { get: (k) => data[k], set: (k, v) => { data[k] = v; } }; const items = []; for (let i = 0; i < 30; i++) items.push({ id: `N${i}`, requiresAck: i === 0, acks: [] }); data['notify.centre'] = { items, deliveries: items.map((n, i) => ({ id: `D${i}`, notificationId: n.id })), digest: [], escalations: [] }; data['workflows.state'] = { runs: Array.from({ length: 12 }, (_, i) => ({ id: i, status: i === 0 ? 'waiting' : 'done' })) }; const r = prune(store, { items: 10, deliveries: 1000, escalations: 5, runs: 5 }); const s = data['notify.centre']; return r.items === 20 && s.items.length === 10 && s.items[0].id === 'N0' && s.deliveries.length === 10 && r.runs === 7 && data['workflows.state'].runs.length === 5 && data['workflows.state'].runs[0].status === 'waiting'; } },
    { id: 'automation.emergencyStop', title: 'The emergency stop holds workflows while alerts still arrive', test: async () => { const ctx = await mkCtx(); const a = startAutomation(ctx, { setTimer: null }); const e = a.engine; const saved = e.saveDefinition({ name: 'On fail', trigger: { kind: 'event', event: 'world.task_failed' }, steps: [{ id: 's1', type: 'action', action: 'log', params: {} }] }); e.requestPublication(saved.workflow.id); e.approvePublication(saved.workflow.id, { by: 'approver' }); ctx.policies.set('automation.emergencyStop', true); ctx.notify('task_failed', 'Amp failed the polarity test'); ctx.policies.set('automation.emergencyStop', false); const runs = e.runs({ workflowId: saved.workflow.id }); a.stop(); return runs.length === 0 && a.centre.inbox().length === 1; } }
];
