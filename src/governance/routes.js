/**
 * /api/v1/governance – HTTP surface for the security and governance area
 * (programme items 801–900): the tamper-evident audit log, breach response
 * with its notification clock, privacy requests and their deadlines, the
 * exception / penetration-test finding / control registers, training and
 * policy acknowledgements, a retention dry-run, the software bill of
 * materials with its licence check, and secret / personal-data scanning.
 *
 * Roles: an administrator can do everything; an auditor can read. Any
 * signed-in person can acknowledge training and accept policies for
 * themselves and open a privacy request about themselves.
 *
 * The parts that act on the running server (key ring, evidence, policies,
 * approvals, cookie sessions, residency, supply chain and the rest) are in
 * routesMore.js and are attached to the same router.
 *
 * Every write is appended to the audit log. Two things are deliberately not
 * reachable over HTTP because they change or destroy application data: the
 * privacy-request deletion and correction steps, and retention enforcement.
 * Those are run by an operator on the server.
 */
'use strict';

const express = require('express');
const fs = require('fs');
const path = require('path');
const { AuditLog } = require('./audit');
const { BreachWorkflow } = require('./breach');
const { DataRequestWorkflow } = require('./dsar');
const { ExceptionRegister, PentestFindingRegister, ControlRegister } = require('./riskregisters');
const { TrainingRegister, PolicyAcceptance } = require('./attestations');
const { RetentionEngine } = require('./retention');
const { sbomFromLockfile, checkLicenses } = require('./supplychain');
const { scanText } = require('./secrets');
const { classifyObject, maskObject } = require('./sensitive');
const more = require('./routesMore');

const BASE_PATH = '/api/v1/governance';
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const fail = (status, message) => { const e = new Error(message); e.status = status; return e; };
const who = (req) => (req.user && (req.user.email || String(req.user.userId || req.user.sub || ''))) || 'anonymous';
const uid = (req) => String((req.user && (req.user.userId ?? req.user.sub ?? req.user.email)) ?? '');
const isAdmin = (req) => Boolean(req.user && req.user.role === 'admin');

function mount(app, deps = {}, options = {}) {
    const { security, config = {}, logger = console } = deps;
    const store = deps.store;
    if (!store) throw new Error('governance area needs a store');
    const rootDir = options.rootDir || path.resolve(__dirname, '..', '..');
    const sec = config.security || {};

    const audit = new AuditLog({ store, retentionDays: options.auditRetentionDays || sec.auditRetentionDays, forwardUrl: options.auditForwardUrl || sec.auditForwardUrl || null, logger });
    const record = (event) => audit.append(event).catch((error) => logger.error && logger.error('audit append failed', { message: error.message }));
    const gov = more.create({ store, config, logger, env: options.env || process.env, options, record, audit, deps });
    const breaches = new BreachWorkflow({ store, audit: record, notifyWindowHours: options.notifyWindowHours, cipher: gov.evidenceCipher });
    const requests = new DataRequestWorkflow({ store, audit: record, deadlineDays: options.deadlineDays });
    const exceptions = new ExceptionRegister({ store, maxDays: options.exceptionMaxDays });
    const findings = new PentestFindingRegister({ store });
    const controls = new ControlRegister({ store });
    const training = new TrainingRegister({ store });
    const policies = new PolicyAcceptance({ store });

    const base = security.middleware();
    const requireRole = base.requireRole;
    // A token, or a cookie session started from one (then changes also need the CSRF token).
    const cookies = more.cookieAuthentication(gov, base.authenticate);
    const authenticate = cookies.authenticate;
    let extra = null;
    const admin = [authenticate, requireRole('admin')];
    const reader = [authenticate, requireRole(['auditor', 'admin'])];
    const json = express.json({ limit: '2mb' });
    const router = express.Router();
    /** Run a write, then record it. The audit entry never holds the request body. */
    const audited = (type, fn, { status = 200, key = 'record', severity } = {}) => wrap(async (req, res) => {
        const out = await fn(req);
        await record({ type, actor: who(req), target: (out && out.id) || req.params.id || null, severity, details: { route: req.route && req.route.path } });
        res.status(status).json({ [key]: out });
    });

    // ------------------------------------------------------------ audit log
    router.get('/audit', ...reader, wrap(async (req, res) => { const q = req.query; const entries = await audit.list({ type: q.type ? String(q.type) : undefined, actor: q.actor ? String(q.actor) : undefined, since: q.since ? String(q.since) : undefined, limit: Math.min(1000, Number(q.limit) || 200) }); res.json({ entries }); }));
    router.get('/audit/verify', ...reader, wrap(async (req, res) => res.json(await audit.verify())));
    router.get('/audit/dashboard', ...reader, wrap(async (req, res) => res.json(await audit.dashboard({ windowHours: req.query.hours ? Number(req.query.hours) : undefined }))));

    // ------------------------------------------------------------ breach response
    router.get('/breaches', ...reader, wrap(async (req, res) => res.json({ breaches: await breaches.breaches.list(req.query.status ? { status: String(req.query.status) } : {}), dashboard: await breaches.dashboard() })));
    router.post('/breaches', ...admin, json, wrap(async (req, res) => res.status(201).json({ breach: await breaches.open(req.body || {}, who(req)) })));
    router.get('/breaches/:id', ...reader, wrap(async (req, res) => { const b = await breaches.breaches.require(req.params.id); res.json({ breach: b, timer: breaches.timer(b) }); }));
    router.post('/breaches/:id/transition', ...admin, json, wrap(async (req, res) => res.json({ breach: await breaches.transition(req.params.id, String((req.body || {}).to || ''), who(req), String((req.body || {}).note || '')) })));
    router.post('/breaches/:id/assess', ...admin, json, wrap(async (req, res) => res.json({ breach: await breaches.assess(req.params.id, req.body || {}, who(req)) })));
    router.post('/breaches/:id/notify', ...admin, json, wrap(async (req, res) => res.json({ breach: await breaches.notify(req.params.id, req.body || {}, who(req)) })));

    // ------------------------------------------------------------ privacy requests
    // An auditor sees that a request exists and where it stands, with the person's details masked.
    router.get('/privacy/requests', ...reader, wrap(async (req, res) => res.json(extra.masked(req, res, { requests: await requests.requests.list(req.query.status ? { status: String(req.query.status) } : {}), deadlines: await requests.deadlines() }))));
    router.post('/privacy/requests', authenticate, json, wrap(async (req, res) => {
        const body = req.body || {};
        // Anyone may ask about themselves; only an administrator may open a request about somebody else.
        const subject = isAdmin(req) && body.subject ? body.subject : { email: req.user.email, userId: req.user.userId };
        res.status(201).json({ request: await requests.open({ type: body.type, subject, notes: String(body.notes || '').slice(0, 4000), identityVerified: isAdmin(req) && Boolean(body.identityVerified) }, who(req)) });
    }));
    router.post('/privacy/requests/:id/transition', ...admin, json, wrap(async (req, res) => res.json({ request: await requests.transition(req.params.id, String((req.body || {}).to || ''), who(req), String((req.body || {}).note || '')) })));
    router.post('/privacy/requests/:id/extend', ...admin, json, wrap(async (req, res) => res.json({ request: await requests.extend(req.params.id, Number((req.body || {}).days), String((req.body || {}).reason || ''), who(req)) })));

    // ------------------------------------------------------------ exceptions, findings, controls
    router.get('/exceptions', ...reader, wrap(async (req, res) => { await exceptions.expireStale(); res.json({ exceptions: await exceptions.list(req.query.status ? { status: String(req.query.status) } : {}), expiring: await exceptions.expiring(Date.now(), Number(req.query.days) || 30) }); }));
    router.post('/exceptions', ...admin, json, audited('exception.proposed', (req) => exceptions.propose(req.body || {}, who(req)), { status: 201, key: 'exception' }));
    router.post('/exceptions/:id/approve', ...admin, audited('exception.approved', (req) => exceptions.approve(req.params.id, who(req)), { key: 'exception', severity: 'high' }));
    router.post('/exceptions/:id/reject', ...admin, json, audited('exception.rejected', (req) => exceptions.reject(req.params.id, who(req), String((req.body || {}).reason || '')), { key: 'exception' }));
    router.post('/exceptions/:id/close', ...admin, json, audited('exception.closed', (req) => exceptions.close(req.params.id, who(req), String((req.body || {}).note || '')), { key: 'exception' }));

    router.get('/findings', ...reader, wrap(async (req, res) => res.json({ findings: await findings.list(req.query.status ? { status: String(req.query.status) } : {}), summary: await findings.summary(), overdue: await findings.overdue() })));
    router.post('/findings', ...admin, json, audited('finding.reported', (req) => findings.report(req.body || {}, who(req)), { status: 201, key: 'finding', severity: 'high' }));
    router.post('/findings/:id/assign', ...admin, json, audited('finding.assigned', (req) => findings.assign(req.params.id, String((req.body || {}).owner || ''), who(req)), { key: 'finding' }));
    router.post('/findings/:id/remediate', ...admin, json, audited('finding.remediated', (req) => findings.remediate(req.params.id, who(req), String((req.body || {}).note || '')), { key: 'finding' }));
    router.post('/findings/:id/verify', ...admin, json, audited('finding.verified', (req) => findings.verify(req.params.id, who(req), (req.body || {}).passed !== false, String((req.body || {}).note || '')), { key: 'finding' }));

    router.get('/controls', ...reader, wrap(async (req, res) => res.json({ controls: await controls.list(), coverage: await controls.coverage(), unowned: await controls.unowned(), dueForReview: await controls.dueForReview() })));
    router.post('/controls', ...admin, json, audited('control.defined', (req) => controls.define(req.body || {}, who(req)), { status: 201, key: 'control' }));
    router.post('/controls/:id/assign', ...admin, json, audited('control.assigned', (req) => controls.assign(req.params.id, { owner: (req.body || {}).owner, deputy: (req.body || {}).deputy }, who(req)), { key: 'control' }));
    router.post('/controls/:id/review', ...admin, json, audited('control.reviewed', (req) => controls.review(req.params.id, who(req), req.body || {}), { key: 'control' }));

    // ------------------------------------------------------------ training and policy acknowledgements
    router.get('/training', authenticate, wrap(async (req, res) => res.json({ courses: await training.courses.list(), mine: await training.status(uid(req)) })));
    router.post('/training/courses', ...admin, json, audited('training.course.defined', (req) => training.defineCourse(req.body || {}, who(req)), { status: 201, key: 'course' }));
    router.post('/training/courses/:id/republish', ...admin, json, audited('training.course.republished', (req) => training.republish(req.params.id, who(req), req.body || {}), { key: 'course' }));
    router.post('/training/courses/:id/acknowledge', authenticate, json, audited('training.acknowledged', (req) => training.acknowledge(uid(req), req.params.id, { attestation: (req.body || {}).attestation, version: (req.body || {}).version, ip: req.ip }, who(req)), { status: 201, key: 'acknowledgement' }));

    router.get('/policies', authenticate, wrap(async (req, res) => res.json({ policies: (await policies.policies.list()).map((p) => ({ id: p.id, name: p.name, version: p.version, textHash: p.textHash, publishedAt: p.publishedAt, text: p.text })), mine: await policies.status(uid(req)) })));
    router.post('/policies', ...admin, json, audited('policy.published', (req) => policies.publish(req.body || {}, who(req)), { status: 201, key: 'policy' }));
    router.post('/policies/:id/accept', authenticate, json, audited('policy.accepted', (req) => policies.accept(uid(req), req.params.id, { version: (req.body || {}).version, textHash: (req.body || {}).textHash, ip: req.ip }, who(req)), { status: 201, key: 'acceptance' }));

    // ------------------------------------------------------------ retention (dry run only)
    router.post('/retention/simulate', ...admin, json, wrap(async (req, res) => {
        const rules = Array.isArray((req.body || {}).rules) ? req.body.rules : null;
        if (!rules || !rules.length) throw fail(400, 'rules[] is required');
        const engine = new RetentionEngine({ store, rules, legalHolds: Array.isArray(req.body.legalHolds) ? req.body.legalHolds : [], enforced: false });
        res.json({ enforced: false, simulation: await engine.simulate() });
    }));

    // ------------------------------------------------------------ supply chain and scanning
    router.get('/sbom', ...reader, wrap(async (req, res) => {
        const file = path.join(rootDir, 'package-lock.json');
        if (!fs.existsSync(file)) throw fail(404, 'package-lock.json not found');
        const sbom = sbomFromLockfile(JSON.parse(fs.readFileSync(file, 'utf8')));
        const licences = checkLicenses(sbom, await extra.licencePolicy());
        res.json(req.query.full === '1' ? { sbom, licences } : { components: sbom.components.length, licences });
    }));
    router.post('/scan/secrets', ...admin, json, (req, res) => {
        const text = String((req.body || {}).text || '');
        if (!text) throw fail(400, 'text is required');
        // Report where and what kind, never the matched value.
        const found = scanText(text).map((f) => ({ type: f.type, severity: f.severity || null, line: f.line ?? null, column: f.column ?? f.col ?? null, redacted: f.redacted || null, fingerprint: f.fingerprint || null }));
        res.json({ clean: found.length === 0, findings: found });
    });
    router.post('/scan/personal-data', ...admin, json, (req, res) => {
        const data = (req.body || {}).data;
        if (!data || typeof data !== 'object') throw fail(400, 'data (an object) is required');
        res.json({ classification: classifyObject(data), masked: maskObject(data) });
    });

    extra = more.attach(router, gov, { authenticate, admin, reader, json, wrap, who, uid, isAdmin, breaches, requests, rootDir, cookies });

    // eslint-disable-next-line no-unused-vars
    router.use((error, req, res, next) => { const status = error.status && error.status >= 400 && error.status < 600 ? error.status : (error.type === 'entity.parse.failed' ? 400 : 500); if (status >= 500 && logger.error) logger.error('governance route failed', { message: error.message }); res.status(status).json({ error: status >= 500 ? 'internal error' : error.message, details: error.errors }); });
    app.use(BASE_PATH, router);

    if (options.startForwarding !== false && audit.forwardUrl) audit.start();
    return {
        audit, breaches, requests, exceptions, findings, controls, training, policies, record,
        ready: gov.ready, keyring: gov.keyring, vault: gov.vault, engine: gov.engine, approvals: gov.approvals, residency: gov.residency, destinations: gov.destinations, sessions: gov.sessions,
        /** True when this person has withdrawn consent for the purpose; anything that contacts people asks first. */
        suppressed: extra.suppressed, runMaintenance: extra.maintenance,
        async stop() { extra.stop(); audit.stop(); await audit.save(); }
    };
}

module.exports = { mount, BASE_PATH };
