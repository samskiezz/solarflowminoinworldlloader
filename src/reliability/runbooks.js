/**
 * Disaster recovery runbooks (items 935–937).
 *
 * 935 Runbooks per service with ordered steps, owners, dependencies, RTO/RPO
 *     targets and the last test date; persisted through a StateStore.
 * 936 recoveryObjectiveReport(): the achievable RPO (age of the newest
 *     verified backup) and the measured RTO (last restore drill duration)
 *     against each runbook's targets, with met / at-risk / breached.
 * 937 crossRegionPlan(): primary/secondary region per service, replication
 *     mode and lag budget, failover order derived from dependencies
 *     (topological), and the gaps (no secondary, untested, residency).
 */
'use strict';

const HOUR = 3600 * 1000;

/** The services this deployment actually runs (server.js + docs site). */
const DEFAULT_RUNBOOKS = [
    {
        id: 'postgres', service: 'PostgreSQL database', owner: 'platform', rtoHours: 4, rpoHours: 24, dependencies: [], region: { primary: 'ap-southeast-2', secondary: null, replication: 'none' },
        steps: ['Confirm the outage: GET /api/v1/ops/db/health and the provider status page', 'Pick the recovery point: GET /api/v1/ops/backups and choose the chain at or before the incident', 'Provision a fresh instance in the same region (or the secondary during a regional outage)', 'Restore with POST /api/v1/ops/backups/restore-drill?keep=true, then copy the restored data directory into place', 'Run migrations: POST /api/v1/ops/migrations/up', 'Point DATABASE_URL at the new instance and restart the API', 'Verify: /ready returns 200 and the integrity checks pass'],
        lastTested: null, lastTestDurationMinutes: null
    },
    {
        id: 'api', service: 'SolarFlow API (server.js)', owner: 'platform', rtoHours: 1, rpoHours: 0, dependencies: ['postgres', 'state-store'], region: { primary: 'ap-southeast-2', secondary: 'ap-southeast-4', replication: 'stateless (redeploy)' },
        steps: ['Check /live and /ready on every instance', 'If the process is wedged, restart it (systemd restarts automatically; otherwise `npm start`)', 'If the host is lost, deploy the last known good release with the blue/green controller: POST /api/v1/ops/deploy/switch', 'Confirm the canary percentage is 0 while recovering', 'Watch the SLO dashboard until the error budget stops burning'],
        lastTested: null, lastTestDurationMinutes: null
    },
    {
        id: 'state-store', service: 'File-backed shared state (data/state)', owner: 'platform', rtoHours: 2, rpoHours: 24, dependencies: [], region: { primary: 'ap-southeast-2', secondary: null, replication: 'encrypted backups' },
        steps: ['Stop writes: set ALLOW_ANONYMOUS_STATE_WRITES=false and restart', 'Restore the data directory from the newest verified backup chain', 'Verify sha256 of every restored file matches the manifest', 'Re-enable writes and inform users which hours of changes were lost (RPO)'],
        lastTested: null, lastTestDurationMinutes: null
    },
    {
        id: 'static-site', service: 'Static site (GitHub Pages docs/)', owner: 'platform', rtoHours: 1, rpoHours: 0, dependencies: [], region: { primary: 'github-pages', secondary: 'api-served docs/', replication: 'git' },
        steps: ['Confirm the Pages deployment status', 'If Pages is down, serve docs/ from the API host (server.js serves docs/ by default)', 'Re-run the Pages build from the last green commit'],
        lastTested: null, lastTestDurationMinutes: null
    },
    {
        id: 'websocket', service: 'Realtime WebSocket feed', owner: 'platform', rtoHours: 1, rpoHours: 0, dependencies: ['api'], region: { primary: 'ap-southeast-2', secondary: 'ap-southeast-4', replication: 'stateless' },
        steps: ['Clients reconnect automatically; verify the API recovery first', 'Check the heartbeat interval and client count on /api/v1/ops/health'],
        lastTested: null, lastTestDurationMinutes: null
    }
];

function createRunbooks({ store = null, key = 'reliability-runbooks', now = Date.now, defaults = DEFAULT_RUNBOOKS } = {}) {
    let books = defaults.map((b) => JSON.parse(JSON.stringify(b)));
    let loaded = !store;
    async function load() { if (loaded) return; const saved = await store.get(key); if (Array.isArray(saved) && saved.length) books = saved; loaded = true; }
    async function persist() { if (store) await store.set(key, books); }

    function validate(book) {
        const errors = [];
        if (!book.id || !/^[a-z0-9-]+$/.test(book.id)) errors.push('id must be lower-case letters, digits and dashes');
        if (!book.service) errors.push('service is required');
        if (!Array.isArray(book.steps) || !book.steps.length) errors.push('at least one step is required');
        for (const f of ['rtoHours', 'rpoHours']) if (typeof book[f] !== 'number' || book[f] < 0) errors.push(`${f} must be a non-negative number`);
        if (!book.region || !book.region.primary) errors.push('region.primary is required');
        return errors;
    }

    return {
        async list() { await load(); return books.map((b) => ({ ...b })); },
        async get(id) { await load(); return books.find((b) => b.id === id) || null; },
        async upsert(book) {
            await load();
            const merged = { lastTested: null, lastTestDurationMinutes: null, dependencies: [], owner: 'platform', ...(books.find((b) => b.id === book.id) || {}), ...book };
            const errors = validate(merged);
            if (errors.length) { const e = new Error(`invalid runbook: ${errors.join('; ')}`); e.status = 400; throw e; }
            const idx = books.findIndex((b) => b.id === merged.id);
            if (idx >= 0) books[idx] = merged; else books.push(merged);
            await persist();
            return merged;
        },
        /** Records a drill/test of the runbook (936 uses the duration as the measured RTO). */
        async recordTest(id, { durationMinutes, outcome = 'pass', notes = '', at = now() }) {
            await load();
            const book = books.find((b) => b.id === id);
            if (!book) { const e = new Error(`runbook ${id} not found`); e.status = 404; throw e; }
            book.lastTested = new Date(at).toISOString();
            book.lastTestDurationMinutes = durationMinutes;
            book.lastTestOutcome = outcome;
            book.tests = [...(book.tests || []).slice(-19), { at: book.lastTested, durationMinutes, outcome, notes }];
            await persist();
            return book;
        },
        validate
    };
}

// ------------------------------------------------------------- 936

/**
 * recoveryObjectiveReport({ runbooks, backups, drills, now })
 * backups: manifests (verified ones count); drills: restore drill results.
 */
function recoveryObjectiveReport({ runbooks, backups = [], drills = [], now = Date.now, testMaxAgeDays = 90 }) {
    const verified = backups.filter((b) => b.verified !== false).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const newest = verified[0] || null;
    const lastDrill = drills.filter((d) => d.ok).sort((a, b) => (b.at || 0) - (a.at || 0))[0] || null;
    const rows = runbooks.map((rb) => {
        const needsBackup = rb.rpoHours > 0 || rb.region.replication === 'encrypted backups';
        const rpoAchievableHours = needsBackup ? (newest ? Math.round(((now() - Date.parse(newest.createdAt)) / HOUR) * 100) / 100 : null) : 0;
        const rpoStatus = !needsBackup ? 'met' : rpoAchievableHours === null ? 'breached' : rpoAchievableHours <= rb.rpoHours ? 'met' : rpoAchievableHours <= rb.rpoHours * 1.5 ? 'at-risk' : 'breached';
        const measuredRtoHours = rb.lastTestDurationMinutes !== null && rb.lastTestDurationMinutes !== undefined ? rb.lastTestDurationMinutes / 60 : (rb.id === 'postgres' || rb.id === 'state-store') && lastDrill ? lastDrill.durationMs / HOUR : null;
        const rtoStatus = measuredRtoHours === null ? 'untested' : measuredRtoHours <= rb.rtoHours ? 'met' : measuredRtoHours <= rb.rtoHours * 1.5 ? 'at-risk' : 'breached';
        const testAgeDays = rb.lastTested ? (now() - Date.parse(rb.lastTested)) / (24 * HOUR) : null;
        const testStatus = testAgeDays === null ? 'never' : testAgeDays <= testMaxAgeDays ? 'current' : 'stale';
        const status = [rpoStatus, rtoStatus].includes('breached') ? 'breached' : [rpoStatus, rtoStatus].includes('at-risk') || rtoStatus === 'untested' || testStatus !== 'current' ? 'at-risk' : 'met';
        return { id: rb.id, service: rb.service, owner: rb.owner, rto: { targetHours: rb.rtoHours, measuredHours: measuredRtoHours === null ? null : Math.round(measuredRtoHours * 100) / 100, status: rtoStatus }, rpo: { targetHours: rb.rpoHours, achievableHours: rpoAchievableHours, status: rpoStatus, newestBackup: needsBackup && newest ? newest.id : null }, test: { lastTested: rb.lastTested, ageDays: testAgeDays === null ? null : Math.round(testAgeDays * 10) / 10, status: testStatus }, status };
    });
    return { generatedAt: new Date(now()).toISOString(), summary: { met: rows.filter((r) => r.status === 'met').length, atRisk: rows.filter((r) => r.status === 'at-risk').length, breached: rows.filter((r) => r.status === 'breached').length }, newestVerifiedBackup: newest ? { id: newest.id, createdAt: newest.createdAt } : null, lastSuccessfulDrill: lastDrill ? { at: lastDrill.at, durationMs: lastDrill.durationMs } : null, services: rows };
}

// ------------------------------------------------------------- 937

/** Dependency-ordered recovery sequence (dependencies first). */
function failoverOrder(runbooks) {
    const byId = new Map(runbooks.map((r) => [r.id, r]));
    const order = [];
    const seen = new Set();
    const visiting = new Set();
    const visit = (id) => {
        if (seen.has(id)) return;
        if (visiting.has(id)) throw new Error(`dependency cycle at ${id}`);
        visiting.add(id);
        for (const dep of (byId.get(id) || {}).dependencies || []) if (byId.has(dep)) visit(dep);
        visiting.delete(id); seen.add(id); order.push(id);
    };
    for (const r of runbooks) visit(r.id);
    return order;
}

function crossRegionPlan({ runbooks, residency = 'AU', regionCountry = { 'ap-southeast-2': 'AU', 'ap-southeast-4': 'AU', 'github-pages': 'GLOBAL' }, now = Date.now }) {
    const order = failoverOrder(runbooks);
    const gaps = [];
    const services = order.map((id) => {
        const rb = runbooks.find((r) => r.id === id);
        const secondary = rb.region.secondary;
        const stateful = rb.rpoHours > 0;
        const replicationLagBudgetHours = stateful ? rb.rpoHours : 0;
        if (!secondary) gaps.push({ id, gap: 'no secondary region', impact: `a regional outage of ${rb.region.primary} takes ${rb.service} down for the full RTO (${rb.rtoHours}h) plus provisioning`, remedy: stateful ? 'replicate backups to a second region and script the restore' : 'add a standby deployment in a second region' });
        for (const region of [rb.region.primary, secondary].filter(Boolean)) {
            const country = regionCountry[region] || 'UNKNOWN';
            if (stateful && residency && country !== residency && country !== 'GLOBAL') gaps.push({ id, gap: `data residency: ${region} is in ${country}, policy requires ${residency}`, remedy: 'choose a secondary region inside the residency boundary' });
        }
        if (!rb.lastTested) gaps.push({ id, gap: 'failover never tested', remedy: 'run the runbook as a drill and record it with recordTest()' });
        return { id, service: rb.service, primary: rb.region.primary, secondary: secondary || null, replication: rb.region.replication, stateful, replicationLagBudgetHours, failoverSteps: secondary ? [`Promote ${rb.service} in ${secondary}`, ...(stateful ? [`Restore the newest backup chain (RPO ${rb.rpoHours}h)`] : []), 'Repoint DNS / configuration', 'Verify readiness probes'] : ['No secondary: rebuild in a healthy region from backups'], dependencies: rb.dependencies };
    });
    return { generatedAt: new Date(now()).toISOString(), residency, failoverOrder: order, services, gaps, ready: gaps.filter((g) => g.gap === 'no secondary region').length === 0 };
}

module.exports = { DEFAULT_RUNBOOKS, createRunbooks, recoveryObjectiveReport, crossRegionPlan, failoverOrder };
