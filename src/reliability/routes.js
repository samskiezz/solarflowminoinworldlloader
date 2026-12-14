/**
 * /api/v1/reliability – operations surface for the reliability area
 * (programme items 901–950): service-level objectives, resource alerts,
 * storage forecast, configuration and secret readiness, toolchain checks,
 * encrypted backups with verification and restore drills, runbooks with
 * recovery objectives, the background job queue and the error index.
 *
 * Every route needs an administrator. Nothing here returns a secret value:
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
const { createErrorIndex } = require('./tracing');
const { checkToolchain } = require('./toolchain');

const BASE_PATH = '/api/v1/reliability';
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const fail = (status, message) => { const e = new Error(message); e.status = status; return e; };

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
    router.use((error, req, res, next) => { errors.record(error, { path: req.originalUrl, method: req.method }); const status = error.status && error.status >= 400 && error.status < 600 ? error.status : 500; if (status >= 500 && logger.error) logger.error('reliability route failed', { message: error.message }); res.status(status).json({ error: status >= 500 ? 'internal error' : error.message }); });
    app.use(BASE_PATH, router);

    return {
        slo, errors, runbooks, jobs, storage, drills,
        /** server.js calls this for every finished request so the objectives describe the whole API, not just this area. */
        observe(req, res, latencyMs) { slo.record({ service: 'api', ok: res.statusCode < 500, latencyMs }); },
        stop() { if (typeof jobs.stop === 'function') jobs.stop(); }
    };
}

module.exports = { mount, BASE_PATH };
