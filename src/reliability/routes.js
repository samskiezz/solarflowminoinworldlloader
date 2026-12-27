/**
 * /api/v1/reliability – operations surface for the reliability area
 * (programme items 901–950): service-level objectives, resource alerts,
 * storage forecast, configuration and secret readiness, toolchain checks,
 * encrypted backups with verification and restore drills, runbooks with
 * recovery objectives, the background job queue and the error index, plus
 * the pieces that act on the whole server: liveness and readiness probes
 * with a dependency summary, request tracing (W3C traceparent), draining
 * on shutdown, the backup timer, and duplicate detection with a review
 * queue.
 *
 * Every route needs an administrator, except the two probes (/live and
 * /ready), which answer anyone with no detail. Nothing here returns a secret value:
 * secret readiness reports names only, and backups are written encrypted
 * with BACKUP_ENCRYPTION_KEY, which is read from the environment and never
 * echoed.
 */
'use strict';

const express = require('express');
const path = require('path');
const backups = require('./backups');
const { validateConfig, secretReadiness } = require('./configSchema');
const { createSloTracker, resourceAlerts, createStorageSampler } = require('./slo');
const { createRunbooks, recoveryObjectiveReport } = require('./runbooks');
const { createJobQueue } = require('./jobQueue');
const { createErrorIndex, tracingMiddleware, getContext } = require('./tracing');
const { createLifecycle } = require('./lifecycle');
const { duplicatesInRows, createRepairQueue } = require('./integrity');
const { checkToolchain } = require('./toolchain');

const BASE_PATH = '/api/v1/reliability';
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const fail = (status, message) => { const e = new Error(message); e.status = status; return e; };
const fs = require('fs');

/** Which records in the business model should never coincide, and how their values are compared. */
const DUPLICATE_RULES = [
    { table: 'customers', columns: ['email'], normalise: ['lower', 'trim'] },
    { table: 'customers', columns: ['phone'], normalise: ['digits'] },
    { table: 'customers', columns: ['name'], normalise: ['alnum'] },
    { table: 'sites', columns: ['address'], normalise: ['alnum'] },
    { table: 'staff', columns: ['email'], normalise: ['lower', 'trim'] },
    { table: 'invoices', columns: ['number'], normalise: ['alnum'] },
    { table: 'jobs', columns: ['number'], normalise: ['alnum'] }
];
/** A value is shown shortened in the queue so the review list is not a second copy of the customer file. */
const shortened = (value) => { const text = String(value); return text.length <= 4 ? '…' : `${text.slice(0, 2)}…${text.slice(-2)}`; };

function mount(app, deps = {}, options = {}) {
    const { security, config = {}, logger = console } = deps;
    const now = options.now || Date.now;
    const env = options.env || process.env;
    const store = deps.store || null;
    const dataDir = options.dataDir || config.dataDir;
    const outDir = options.backupDir || path.join(dataDir, 'backups', 'encrypted');
    const rootDir = options.rootDir || path.resolve(__dirname, '..', '..');

    const slo = createSloTracker({ now });
    const errors = createErrorIndex({ now });
    const runbooks = createRunbooks({ store, now });
    const jobs = createJobQueue({ store, now, logger });
    const storage = createStorageSampler({ dir: dataDir, store, now });
    const drills = [];
    const repairs = createRepairQueue({ store, now });
    const lifecycle = createLifecycle({ logger, now, timeoutMs: options.drainTimeoutMs !== undefined ? options.drainTimeoutMs : Math.min(5000, config.shutdownTimeoutMs || 5000) });
    const trace = tracingMiddleware({});
    const track = lifecycle.middleware();
    const everyHours = Math.max(1, Number(env.BACKUP_EVERY_HOURS) || 24);
    const key = () => env.BACKUP_ENCRYPTION_KEY || (config.backup && config.backup.encryptionKey) || null;
    const needKey = () => { const k = key(); if (!k) throw fail(409, 'BACKUP_ENCRYPTION_KEY is not set – backups are always encrypted, so set the key in the server environment first'); return k; };
    const manifests = () => backups.listManifests(outDir);
    const publicManifest = (m) => ({ id: m.id, type: m.type, label: m.label, createdAt: m.createdAt, archive: m.archive, archiveBytes: m.archiveBytes, archiveSha256: m.archiveSha256, cipher: m.cipher, encrypted: m.encrypted, baseId: m.baseId, sequence: m.sequence, files: Array.isArray(m.files) ? m.files.length : 0, totalFiles: m.totalFiles, totalBytes: m.totalBytes, durationMs: m.durationMs });

    const { authenticate, requireRole } = security.middleware();
    const admin = [authenticate, requireRole('admin')];
    const json = express.json({ limit: '1mb' });
    const router = express.Router();

    // ------------------------------------------------------------ health, objectives, resources
    const resources = () => resourceAlerts({ dataDir, thresholds: options.thresholds || {} });

    // ------------------------------------------------------------ probes and the dependency summary
    const db = deps.db || null;
    lifecycle.registerDependency('data folder', () => {
        const probe = path.join(dataDir, `.probe-${process.pid}`);
        fs.mkdirSync(dataDir, { recursive: true }); fs.writeFileSync(probe, 'ok'); fs.unlinkSync(probe);
        return { status: 'ok' };
    }, { critical: true });
    lifecycle.registerDependency('database', () => {
        if (!db || typeof db.isConfigured !== 'function' || !db.isConfigured()) return { status: 'disabled', detail: 'PostgreSQL is not configured; the server keeps its records in the data folder' };
        return db.isReady() ? { status: 'ok' } : { status: 'down', detail: db.lastError ? String(db.lastError.message).slice(0, 200) : 'not connected' };
    }, { critical: Boolean(db && typeof db.isConfigured === 'function' && db.isConfigured()) });
    lifecycle.registerDependency('disk and memory', () => { const r = resources(); return { status: r.level === 'critical' ? 'degraded' : 'ok', detail: r.alerts.length ? `${r.alerts.length} alert(s), worst: ${r.level}` : 'no alerts' }; });
    lifecycle.registerDependency('backups', () => {
        if (!key()) return { status: 'disabled', detail: 'BACKUP_ENCRYPTION_KEY is not set, so no backups are taken' };
        const latest = manifests().at(-1);
        if (!latest) return { status: 'degraded', detail: 'no backup has been taken yet' };
        const ageHours = Math.round((now() - Date.parse(latest.createdAt)) / 3600000);
        return { status: ageHours > 2 * everyHours ? 'degraded' : 'ok', detail: `latest backup is ${ageHours} hour(s) old` };
    });
    lifecycle.registerDependency('mail', () => (env.SMTP_HOST && env.MAIL_FROM ? { status: 'ok', detail: 'a mail server is configured (not contacted by this check)' } : { status: 'disabled', detail: 'SMTP_HOST and MAIL_FROM are not set, so no mail is sent' }));
    lifecycle.markRunning();
    const live = (req, res) => { const l = lifecycle.liveness(); res.status(l.alive ? 200 : 503).json({ alive: l.alive, status: l.status, phase: l.phase, uptimeMs: l.uptimeMs, eventLoopLagP99Ms: l.eventLoopLagP99Ms }); };
    const ready = (req, res) => { lifecycle.readiness().then((r) => res.status(r.status).json({ ready: r.ready, reason: r.reason || null, phase: r.phase })).catch(() => res.status(503).json({ ready: false, reason: 'check failed' })); };
    router.get('/live', live);
    router.get('/ready', ready);
    app.get('/live', live);
    router.get('/dependencies', ...admin, wrap(async (req, res) => { const h = await lifecycle.health(); res.status(h.status === 'down' ? 503 : 200).json(h); }));
    router.get('/health', ...admin, (req, res) => {
        const r = resources(); const dash = slo.dashboard();
        res.json({ ok: r.level !== 'critical' && dash.summary.breached === 0, generatedAt: new Date(now()).toISOString(), resources: { level: r.level, alerts: r.alerts }, objectives: dash.summary, uptimeSeconds: Math.round(process.uptime()) });
    });
    router.get('/slo', ...admin, (req, res) => res.json(slo.dashboard()));
    router.get('/slo/latency', ...admin, (req, res) => res.json({ service: String(req.query.service || 'api'), latency: slo.latency(String(req.query.service || 'api'), { windowMs: req.query.windowMs ? Number(req.query.windowMs) : null }) }));
    router.get('/resources', ...admin, (req, res) => res.json(resources()));
    router.get('/storage', ...admin, wrap(async (req, res) => { if (req.query.sample !== '0') await storage.sample(); res.json({ forecast: await storage.forecast({ horizonDays: req.query.horizonDays ? Number(req.query.horizonDays) : undefined }), samples: storage.samples().length }); }));

    // ------------------------------------------------------------ configuration, secrets, toolchain
    router.get('/config', ...admin, (req, res) => { const report = validateConfig(config, { env }); res.json({ ok: report.ok, errors: report.errors, warnings: report.warnings, unknownKeys: report.unknownKeys, checked: report.checked, secrets: secretReadiness(config, { env }) }); });
    router.get('/toolchain', ...admin, (req, res) => res.json(checkToolchain({ rootDir })));

    // ------------------------------------------------------------ backups
    router.get('/backups', ...admin, (req, res) => res.json({ encrypted: true, keyConfigured: Boolean(key()), backups: manifests().map(publicManifest) }));
    router.post('/backups', ...admin, json, wrap(async (req, res) => {
        const k = needKey(); const list = manifests(); const body = req.body || {};
        const incremental = Boolean(body.incremental) && list.length > 0;
        const manifest = backups.createBackup({ dataDir, outDir, key: k, label: String(body.label || 'manual').slice(0, 60), incremental, previous: incremental ? list.at(-1) : null, now });
        logger.info && logger.info('reliability backup created', { id: manifest.id, incremental });
        res.status(201).json({ backup: publicManifest(manifest) });
    }));
    router.post('/backups/:id/verify', ...admin, wrap(async (req, res) => {
        const k = needKey(); const manifest = manifests().find((m) => m.id === req.params.id);
        if (!manifest) throw fail(404, `backup ${req.params.id} not found`);
        res.json({ id: manifest.id, ...backups.verifyBackup({ outDir, manifest, key: k }) });
    }));
    router.post('/backups/drill', ...admin, json, wrap(async (req, res) => {
        const k = needKey(); const started = now();
        const drill = backups.restoreDrill({ outDir, key: k, at: (req.body && Number(req.body.at)) || now(), compareWith: req.body && req.body.compare === false ? undefined : dataDir, now });
        const entry = { ok: Boolean(drill.ok), at: started, durationMs: drill.durationMs ?? (now() - started), rtoSeconds: drill.rtoSeconds ?? null, recoveryPoint: drill.recoveryPoint || null, chain: (drill.chain || []).map((m) => m.id || m), reason: drill.reason || null };
        drills.push(entry); if (drills.length > 50) drills.shift();
        res.status(drill.ok ? 200 : 422).json({ drill: entry });
    }));

    // ------------------------------------------------------------ the backup timer
    // A backup is due when the newest one on disk is older than the interval, so a restart never takes an extra one.
    const scheduler = backups.createBackupScheduler({
        everyHours, fullEvery: Number(env.BACKUP_FULL_EVERY) || 7, retention: Number(env.BACKUP_RETENTION) || 30, outDir, now, logger: logger.info ? logger : null,
        run: async ({ incremental, previous }) => backups.createBackup({ dataDir, outDir, key: needKey(), label: 'scheduled', incremental, previous: incremental ? previous : null, now })
    });
    const backupDue = () => { const latest = manifests().at(-1); return !latest || now() - Date.parse(latest.createdAt) >= everyHours * 3600000; };
    const backupTick = async ({ force = false } = {}) => {
        if (!key()) return { ran: false, reason: 'BACKUP_ENCRYPTION_KEY is not set' };
        if (!force && !backupDue()) return { ran: false, reason: 'not due' };
        return scheduler.tick(now(), { force: true });
    };
    const timerEveryMs = options.backupCheckEveryMs !== undefined ? Number(options.backupCheckEveryMs) || 0 : (deps.server ? 10 * 60000 : 0);
    let backupTimer = null;
    if (timerEveryMs > 0) { backupTimer = setInterval(() => { backupTick().catch(() => null); }, timerEveryMs); if (backupTimer.unref) backupTimer.unref(); }
    router.get('/backups/schedule', ...admin, (req, res) => res.json({ timerRunning: Boolean(backupTimer), keyConfigured: Boolean(key()), due: Boolean(key()) && backupDue(), ...scheduler.state() }));
    router.post('/backups/schedule/run', ...admin, wrap(async (req, res) => { needKey(); res.json(await backupTick({ force: true })); }));

    // ------------------------------------------------------------ duplicate records and the repair queue
    const business = deps.business || null;
    const scanDuplicates = async () => {
        const model = options.model ? await options.model() : (business && typeof business.model === 'function' ? await business.model() : null);
        const reports = [];
        for (const rule of DUPLICATE_RULES) {
            const rows = model && Array.isArray(model[rule.table]) ? model[rule.table] : [];
            const found = duplicatesInRows(rows, rule.columns, { normalise: rule.normalise });
            // The queue keeps ids and a shortened value, never the whole record.
            reports.push({ table: rule.table, columns: rule.columns, rowsChecked: rows.length, groups: found.groups, extraRows: found.extraRows, duplicates: found.duplicates.map((d) => ({ key: d.key.map(shortened), count: d.count, ids: d.rows.map((r) => r.id ?? r.uuid ?? null).filter((v) => v !== null).slice(0, 20), exact: d.key })) });
        }
        return { modelAvailable: Boolean(model), reports };
    };
    router.post('/integrity/scan', ...admin, wrap(async (req, res) => {
        const scan = await scanDuplicates();
        let queued = 0;
        for (const report of scan.reports) for (const group of report.duplicates) {
            await repairs.enqueue({ checkId: `duplicates.${report.table}.${report.columns.join('+')}`, table: report.table, description: `${group.count} ${report.table} share the same ${report.columns.join(' + ')} (${group.key.join(' / ')})`, rows: group.ids.map((id) => ({ id })), proposedFix: 'Merge them in the system they came from, then sync and scan again', severity: 'medium', source: 'duplicates' });
            queued += 1;
        }
        res.json({ modelAvailable: scan.modelAvailable, queued, sets: scan.reports.map((r) => ({ table: r.table, columns: r.columns, rowsChecked: r.rowsChecked, groups: r.groups, extraRows: r.extraRows })), queue: await repairs.stats() });
    }));
    router.get('/integrity/queue', ...admin, wrap(async (req, res) => res.json({ stats: await repairs.stats(), items: await repairs.list({ status: req.query.status ? String(req.query.status) : null, limit: Math.min(500, Number(req.query.limit) || 100) }) })));
    router.post('/integrity/queue/:id/review', ...admin, json, wrap(async (req, res) => { const b = req.body || {}; res.json({ item: await repairs.review(req.params.id, { decision: String(b.decision || ''), reviewer: String(req.user.email || req.user.userId), note: String(b.note || '').slice(0, 500) }) }); }));
    // "Apply" checks the source again: the item closes only when the duplicate is really gone.
    router.post('/integrity/queue/:id/apply', ...admin, wrap(async (req, res) => {
        const item = await repairs.apply(req.params.id, async (entry) => {
            const scan = await scanDuplicates();
            const ids = new Set(entry.rows.map((r) => String(r.id)));
            const still = scan.reports.some((r) => `duplicates.${r.table}.${r.columns.join('+')}` === entry.checkId && r.duplicates.some((d) => d.ids.filter((id) => ids.has(String(id))).length > 1));
            if (still) throw fail(409, 'The duplicate is still there – merge the records in the system they came from, sync, then apply again');
            return { verified: true, checkedAt: new Date(now()).toISOString() };
        });
        res.json({ item });
    }));

    // ------------------------------------------------------------ runbooks and recovery objectives
    router.get('/runbooks', ...admin, wrap(async (req, res) => res.json({ runbooks: await runbooks.list() })));
    router.put('/runbooks/:id', ...admin, json, wrap(async (req, res) => res.json({ runbook: await runbooks.upsert({ ...(req.body || {}), id: req.params.id }) })));
    router.post('/runbooks/:id/tests', ...admin, json, wrap(async (req, res) => { const b = req.body || {}; if (!Number.isFinite(Number(b.durationMinutes))) throw fail(400, 'durationMinutes is required'); res.status(201).json({ runbook: await runbooks.recordTest(req.params.id, { durationMinutes: Number(b.durationMinutes), outcome: b.outcome === 'fail' ? 'fail' : 'pass', notes: String(b.notes || '').slice(0, 2000), at: now() }) }); }));
    router.get('/recovery', ...admin, wrap(async (req, res) => res.json(recoveryObjectiveReport({ runbooks: await runbooks.list(), backups: manifests().map(publicManifest), drills, now }))));

    // ------------------------------------------------------------ jobs and errors
    router.get('/jobs', ...admin, wrap(async (req, res) => res.json({ stats: await jobs.stats(), jobs: (await jobs.list({ status: req.query.status ? String(req.query.status) : null })).slice(0, 200) })));
    router.get('/errors', ...admin, (req, res) => res.json({ summary: errors.summary(req.query.windowMs ? Number(req.query.windowMs) : undefined), recent: errors.recent(Math.min(200, Number(req.query.limit) || 50)) }));
    router.get('/errors/trace/:traceId', ...admin, (req, res) => res.json({ traceId: req.params.traceId, errors: errors.byTrace(req.params.traceId) }));

    // eslint-disable-next-line no-unused-vars
    router.use((error, req, res, next) => { errors.record(error, { ...(getContext() || req.trace || {}), path: req.originalUrl, method: req.method }); const status = error.status && error.status >= 400 && error.status < 600 ? error.status : 500; if (status >= 500 && logger.error) logger.error('reliability route failed', { message: error.message }); res.status(status).json({ error: status >= 500 ? 'internal error' : error.message }); });
    app.use(BASE_PATH, router);

    return {
        slo, errors, runbooks, jobs, storage, drills, lifecycle, repairs, scheduler, backupTick,
        /** server.js runs this first on every request: counts it for draining and gives it a trace. */
        middleware(req, res, next) { track(req, res, (error) => (error ? next(error) : trace(req, res, next))); },
        /** Any part of the server can file an error under the request's trace. */
        recordError(error, req) { return errors.record(error, { ...((req && req.trace) || getContext() || {}), path: req ? req.originalUrl : null, method: req ? req.method : null }); },
        /** server.js calls this for every finished request so the objectives describe the whole API, not just this area. */
        observe(req, res, latencyMs) { slo.record({ service: 'api', ok: res.statusCode < 500, latencyMs }); },
        /** New requests are refused and the ones in flight finish (or the drain time runs out) before the server closes. */
        async stop() {
            if (backupTimer) { clearInterval(backupTimer); backupTimer = null; }
            scheduler.stop();
            const report = await lifecycle.shutdown({ signal: 'stop' });
            if (typeof jobs.stop === 'function') jobs.stop();
            lifecycle.dispose();
            return report;
        }
    };
}

module.exports = { mount, BASE_PATH };
