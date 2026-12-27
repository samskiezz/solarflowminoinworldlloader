/**
 * The rest of /api/v1/governance: the parts of the security and governance
 * area that act on the running server rather than keep a register.
 *
 *   keys            the data encryption key ring: rotation, re-encryption (876)
 *   secrets         every read of a server secret is recorded (878)
 *   evidence        breach evidence: type checked from its bytes, archives
 *                   checked before they are kept, stored encrypted (875, 885, 886)
 *   authz           central policies, object-level and attribute checks (852–854)
 *   step-up         sensitive actions need a fresh password check (855)
 *   approvals       a second administrator approves privileged changes (856)
 *   audit           retention and forwarding to an outside receiver (859, 860)
 *   masking         auditors see personal details masked (862)
 *   consent         withdrawing consent takes effect at once (867)
 *   residency       regions, cross-border transfer records (868, 869)
 *   registers       processing inventory, subprocessors, impact assessments (871, 872)
 *   web             cookie sessions with fixation and CSRF protection, a
 *                   nonce-based content policy and trusted HTML for the
 *                   printable report, outbound destination rules (880–884)
 *   supply chain    advisories, licence policy, signed releases, provenance (887–891)
 *   certification   access certification campaigns with sealed evidence (895)
 *   tenancy         per-organisation records and the isolation check (851)
 *
 * Nothing here returns a secret or a key. The data encryption key comes from
 * the environment (DATA_ENCRYPTION_KEY); without it evidence is stored as
 * before and the key routes say so.
 */
'use strict';

const crypto = require('crypto');
const express = require('express');
const fs = require('fs');
const path = require('path');
const { KeyRing } = require('./keyring');
const { SecretVault } = require('./secrets');
const { PolicyEngine } = require('./policy');
const { requireRecentAuth, ApprovalQueue } = require('./stepup');
const { TenantScopedStore, verifyIsolation } = require('./tenancy');
const { ResidencyController, ProcessingInventory, SubprocessorRegister, PiaRegister, REGIONS } = require('./residency');
const { SessionManager, parseCookies, cookieString, csrfProtection, issueCsrfToken, cspNonce, applyNonce, TrustedHtmlPolicyFactory, DestinationPolicy } = require('./web');
const { verifyUpload, checkZipSafety } = require('./uploads');
const { AdvisoryRegister, sbomFromLockfile } = require('./supplychain');
const { AccessCertification } = require('./attestations');
const { maskObject } = require('./sensitive');
const { Register } = require('./register');
const release = require('./release');

const fail = (status, message) => { const e = new Error(message); e.status = status; return e; };
const list = (value) => String(value || '').split(',').map((s) => s.trim()).filter(Boolean);
const text = (value, max = 200) => String(value ?? '').trim().slice(0, max);
const sha256 = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');

const SESSION_COOKIE = 'sf.sid';
const CSRF_COOKIE = 'sf.csrf';
const PURPOSES = ['marketing', 'analytics', 'testimonials', 'third-party-sharing'];
const EVIDENCE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'application/pdf', 'application/zip', 'application/json', 'application/xml', 'text/csv', 'text/plain', 'application/gzip'];
const TEXT_TYPES = new Set(['text/plain', 'text/csv']);
const TEXT_EXT = new Set(['txt', 'log', 'csv', 'md', 'tsv']);

/** The rules the area starts with. They can be added to over HTTP, not removed. */
const BUILT_IN_POLICIES = [
    { id: 'privacy-request-staff', effect: 'allow', actions: ['privacy-request:read'], resources: ['privacy-request'], subjects: { role: ['admin', 'auditor'] } },
    { id: 'privacy-request-own-id', effect: 'allow', actions: ['privacy-request:read'], resources: ['privacy-request'], conditions: [{ attr: 'resource.ownerKey', op: 'exists' }, { attr: 'resource.ownerKey', op: 'eq', value: '${subject.key}' }] },
    { id: 'privacy-request-own-email', effect: 'allow', actions: ['privacy-request:read'], resources: ['privacy-request'], conditions: [{ attr: 'resource.ownerEmail', op: 'exists' }, { attr: 'resource.ownerEmail', op: 'eq', value: '${subject.emailKey}' }] },
    { id: 'tenant-record-read-only-roles', effect: 'deny', priority: 10, actions: ['tenant-record:write', 'tenant-record:delete'], resources: ['tenant-record'], subjects: { role: ['auditor', 'guest'] } },
    { id: 'tenant-record-own-organisation', effect: 'allow', actions: ['tenant-record:*'], resources: ['tenant-record'], conditions: [{ attr: 'subject.orgKey', op: 'exists' }, { attr: 'resource.tenantId', op: 'eq', value: '${subject.orgKey}' }] },
    { id: 'tenant-record-administrator', effect: 'allow', actions: ['tenant-record:*'], resources: ['tenant-record'], subjects: { role: ['admin'] } },
    { id: 'evidence-administrator', effect: 'allow', actions: ['evidence:read'], resources: ['evidence'], subjects: { role: ['admin'] } }
];
const BUILT_IN_IDS = new Set(BUILT_IN_POLICIES.map((p) => p.id));

/**
 * Builds the services. Called before the breach workflow is made, because that needs the evidence cipher.
 */
function create({ store, config = {}, logger = console, env = process.env, options = {}, record, audit, deps = {} }) {
    const auth = config.auth || {};
    const settings = { auditRetentionDays: null, auditForwardUrl: null };
    const saveSettings = () => store.set('governance_settings', settings);

    // ------------------------------------------------------------ secrets
    const vault = new SecretVault({ audit: record });
    vault.register('DATA_ENCRYPTION_KEY', () => env.DATA_ENCRYPTION_KEY, { allow: ['system'], description: 'Wraps the keys that encrypt stored evidence' });
    vault.register('DATA_ENCRYPTION_KEY_NEXT', () => env.DATA_ENCRYPTION_KEY_NEXT, { allow: ['system'], description: 'The key a master key rotation moves to' });
    vault.register('AUDIT_FORWARD_TOKEN', () => env.AUDIT_FORWARD_TOKEN, { allow: ['system'], description: 'Sent to the outside audit receiver' });
    const secret = (name, purpose) => vault.get(name, { actor: 'system', role: 'system', purpose });

    // ------------------------------------------------------------ outbound destinations
    const ports = list(env.OUTBOUND_ALLOW_PORTS).map(Number).filter((n) => Number.isInteger(n) && n > 0 && n < 65536);
    const destinations = new DestinationPolicy({ allowHosts: list(env.OUTBOUND_ALLOW_HOSTS), allowPorts: ports.length ? ports : [80, 443], allowPrivate: env.OUTBOUND_ALLOW_PRIVATE === 'true', audit: record, ...(options.destinations || {}) });
    // The audit forwarder only ever posts to a destination the policy accepts, with the receiver's token when one is set.
    const send = audit.post;
    let forwardToken;
    audit.post = async (url, body, opts = {}) => {
        const decision = await destinations.check(url, 'audit-forwarder');
        if (!decision.ok) throw new Error(`destination refused (${decision.reason})`);
        if (forwardToken === undefined) forwardToken = env.AUDIT_FORWARD_TOKEN ? await secret('AUDIT_FORWARD_TOKEN', 'send audit entries to the outside receiver') : null;
        return send(url, body, { ...opts, headers: { ...(opts.headers || {}), ...(forwardToken ? { authorization: `Bearer ${forwardToken}` } : {}) } });
    };

    // ------------------------------------------------------------ key ring
    const keysOn = Boolean(env.DATA_ENCRYPTION_KEY);
    let keyring = null; let startError = null;
    const usable = () => Boolean(keyring && keyring.masters.has(keyring.state.activeMasterKeyId));
    const needKeys = () => { if (!keysOn) throw fail(409, 'DATA_ENCRYPTION_KEY is not set, so there is no key ring on this server'); if (!usable()) throw fail(503, 'The data encryption key in the environment is not the one this data was encrypted with'); return keyring; };

    // ------------------------------------------------------------ policies, approvals
    const engine = new PolicyEngine(BUILT_IN_POLICIES);
    const customPolicies = () => engine.list().filter((p) => !BUILT_IN_IDS.has(p.id));
    const approvals = new ApprovalQueue({ store, ttlMs: options.approvalTtlMs, onEvent: (e) => record({ type: e.type, actor: String(e.by || 'system'), target: e.id, details: { action: e.action } }) });
    const checks = {
        'audit.setRetention': (p) => { const days = Number(p.days); if (!Number.isInteger(days) || days < 30 || days > 3650) throw fail(400, 'days must be a whole number from 30 to 3650'); return { days }; },
        'audit.setForwarding': (p) => { const url = p.url ? text(p.url, 500) : null; if (url && !/^https?:\/\//i.test(url)) throw fail(400, 'url must start with http:// or https://'); return { url }; },
        'keys.rotateMaster': () => ({})
    };
    approvals.register('audit.setRetention', async ({ days }) => { settings.auditRetentionDays = days; audit.retentionDays = days; await saveSettings(); return { retentionDays: days }; });
    approvals.register('audit.setForwarding', async ({ url }) => {
        if (url) { const decision = await destinations.check(url, 'approval'); if (!decision.ok) throw fail(422, `That destination is refused (${decision.reason})`); }
        settings.auditForwardUrl = url || ''; audit.stop(); audit.forwardUrl = url || null; if (url && options.startForwarding !== false) audit.start();
        await saveSettings();
        return { configured: Boolean(url), host: url ? new URL(url).host : null };
    });
    approvals.register('keys.rotateMaster', async (params, { executor }) => {
        const ring = needKeys();
        if (!env.DATA_ENCRYPTION_KEY_NEXT) throw fail(409, 'Set DATA_ENCRYPTION_KEY_NEXT to the new key first; a key the server made up would be lost at the next restart');
        const out = await ring.rotateMasterKey(String((executor && (executor.email || executor.userId)) || 'system'), await secret('DATA_ENCRYPTION_KEY_NEXT', 'rotate the master key'), { label: 'rotated' });
        return { ...out, next: 'Set DATA_ENCRYPTION_KEY to the new key and remove DATA_ENCRYPTION_KEY_NEXT before the next restart' };
    });

    const ready = (async () => {
        try {
            Object.assign(settings, (await store.get('governance_settings')) || {});
            if (settings.auditRetentionDays) audit.retentionDays = Number(settings.auditRetentionDays);
            if (typeof settings.auditForwardUrl === 'string') { audit.forwardUrl = settings.auditForwardUrl || null; if (audit.forwardUrl && options.startForwarding !== false) audit.start(); }
            for (const policy of (await store.get('governance_policies')) || []) { try { engine.add(policy); } catch (error) { if (logger.warn) logger.warn('governance: a saved policy was skipped', { id: policy && policy.id, message: error.message }); } }
            if (keysOn) {
                const ring = new KeyRing({ store, masterKey: await secret('DATA_ENCRYPTION_KEY', 'load the data encryption key'), audit: record });
                await ring.init();
                if (env.DATA_ENCRYPTION_KEY_NEXT) { const { parseKeyMaterial } = require('./keyring'); ring.registerMaster(parseKeyMaterial(await secret('DATA_ENCRYPTION_KEY_NEXT', 'load the next data encryption key')), { source: 'provided', activate: false, label: 'next' }); }
                keyring = ring;
            }
        } catch (error) { startError = error.message; if (logger.error) logger.error('governance: start-up step failed', { message: error.message }); }
    })();

    const evidenceCipher = keysOn ? {
        seal: async (buffer) => { await ready; return needKeys().encrypt(buffer, 'breach-evidence'); },
        open: async (envelope) => { await ready; if (!keyring) throw fail(503, 'The data encryption key is not loaded'); return keyring.decrypt(envelope); }
    } : null;

    // ------------------------------------------------------------ registers
    const homeRegion = REGIONS.includes(String(env.DATA_REGION || '').toLowerCase()) ? String(env.DATA_REGION).toLowerCase() : 'au';
    const allowedRegions = [...new Set([homeRegion, ...list(env.DATA_ALLOWED_REGIONS).map((r) => r.toLowerCase()).filter((r) => REGIONS.includes(r))])];
    const residency = new ResidencyController({ store, homeRegion, allowedRegions, audit: record });
    const processing = new ProcessingInventory({ store, allowedRegions });
    const subprocessors = new SubprocessorRegister({ store });
    const pias = new PiaRegister({ store });
    const advisories = new AdvisoryRegister({ store });
    const certifications = new AccessCertification({ store });
    const suppressions = new Register({ store, key: 'governance_suppressions' });
    const sessions = new SessionManager({ ttlMs: options.sessionTtlMs || 8 * 3600000, audit: record });
    const html = new TrustedHtmlPolicyFactory({});

    return { store, config, logger, env, options, record, audit, deps, auth, settings, saveSettings, vault, destinations, keysOn, usable, needKeys, keyring: () => keyring, startError: () => startError, engine, customPolicies, approvals, checks, ready, evidenceCipher, homeRegion, allowedRegions, residency, processing, subprocessors, pias, advisories, certifications, suppressions, sessions, html };
}

/** People signed in with a cookie session are accepted like token holders, and their changes need the CSRF token. */
function cookieAuthentication(services, baseAuthenticate) {
    const { sessions, auth, config, options } = services;
    const secure = options.secureCookies !== undefined ? Boolean(options.secureCookies) : config.env === 'production';
    const csrfSecret = crypto.createHmac('sha256', String(auth.jwtSecret || 'governance')).update('governance-csrf').digest('hex');
    const csrf = csrfProtection({ secret: csrfSecret, cookieName: CSRF_COOKIE, secure });
    const authenticate = (req, res, next) => {
        if (req.headers.authorization) return baseAuthenticate(req, res, next);
        const session = sessions.get(parseCookies(req.headers.cookie)[SESSION_COOKIE]);
        const user = session && session.authenticated ? session.data.user : null;
        if (!user || (user.exp && user.exp * 1000 < Date.now())) return baseAuthenticate(req, res, next);
        req.user = { ...user }; req.viaCookie = true; req.cookieSession = session;
        return csrf(req, res, next);
    };
    return { authenticate, secure, csrfSecret };
}

function attach(router, services, ctx) {
    const { store, env, options, record, audit, deps, auth, vault, destinations, keysOn, usable, needKeys, engine, customPolicies, approvals, checks, ready, residency, processing, subprocessors, pias, advisories, certifications, suppressions, sessions, html } = services;
    const { authenticate, admin, reader, json, wrap, who, uid, isAdmin, breaches, requests, rootDir, cookies } = ctx;
    const body = (req) => (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body) ? req.body : {});
    const masked = (req, res, payload) => { if (isAdmin(req)) return payload; res.setHeader('X-Data-Masked', '1'); return maskObject(payload); };
    const accounts = () => (deps.server && deps.server.areas && deps.server.areas.accounts && typeof deps.server.areas.accounts === 'object' ? deps.server.areas.accounts : (options.accounts || null));

    // ------------------------------------------------------------ step-up
    const stepUp = requireRecentAuth({
        maxAgeSeconds: options.stepUpSeconds || 300, secret: auth.jwtSecret, issuer: auth.jwtIssuer,
        onDecision: (req, decision) => { if (!decision.ok) record({ type: 'stepup.required', actor: who(req), outcome: 'failure', details: { reason: decision.reason, route: String(req.originalUrl || '').split('?')[0] } }); }
    });
    const sensitive = [...admin, stepUp];

    // ------------------------------------------------------------ cookie sessions
    // A page trades its token for a cookie session once; the session id is new at every sign-in, so an id planted beforehand is useless.
    router.post('/web/session', (req, res, next) => (req.headers.authorization ? authenticate(req, res, next) : res.status(401).json({ error: 'Sign in with a token to start a browser session' })), (req, res) => {
        const u = req.user;
        const session = sessions.login(parseCookies(req.headers.cookie)[SESSION_COOKIE], { userId: u.userId, email: u.email, role: u.role, orgId: u.orgId || null, sid: u.sid || null, exp: u.exp || null });
        const csrfToken = issueCsrfToken(cookies.csrfSecret);
        const maxAge = Math.max(60, Math.min(Math.floor(sessions.ttlMs / 1000), u.exp ? u.exp - Math.floor(Date.now() / 1000) : Infinity));
        res.setHeader('Set-Cookie', [cookieString(SESSION_COOKIE, session.id, { secure: cookies.secure, sameSite: 'Strict', maxAge }), `${CSRF_COOKIE}=${csrfToken}; Path=/; SameSite=Strict; Max-Age=${maxAge}${cookies.secure ? '; Secure' : ''}`]);
        res.status(201).json({ csrfToken, csrfHeader: 'X-CSRF-Token', expiresInSeconds: maxAge });
    });
    router.get('/web/session', authenticate, (req, res) => res.json({ user: { email: req.user.email, role: req.user.role }, signedInWith: req.viaCookie ? 'cookie' : 'token' }));
    router.delete('/web/session', authenticate, (req, res) => {
        if (req.cookieSession) sessions.destroy(req.cookieSession.id);
        res.setHeader('Set-Cookie', [cookieString(SESSION_COOKIE, '', { secure: cookies.secure, sameSite: 'Strict', maxAge: 0 }), `${CSRF_COOKIE}=; Path=/; SameSite=Strict; Max-Age=0`]);
        res.json({ ok: true });
    });

    // ------------------------------------------------------------ approvals (two people)
    router.get('/approvals', ...reader, wrap(async (req, res) => res.json({ actions: Object.keys(checks), approvals: await approvals.list(req.query.status ? { status: String(req.query.status) } : {}) })));
    router.post('/approvals', ...admin, json, wrap(async (req, res) => {
        const b = body(req); const action = text(b.action, 60);
        if (!checks[action]) throw fail(400, `action must be one of ${Object.keys(checks).join(', ')}`);
        const params = checks[action](b.params && typeof b.params === 'object' ? b.params : {});
        if (!text(b.reason, 500)) throw fail(400, 'reason is required');
        res.status(201).json({ approval: await approvals.request({ action, params, reason: text(b.reason, 500), requestedBy: req.user }) });
    }));
    router.post('/approvals/:id/approve', ...admin, wrap(async (req, res) => res.json({ approval: await approvals.approve(req.params.id, req.user) })));
    router.post('/approvals/:id/reject', ...admin, json, wrap(async (req, res) => res.json({ approval: await approvals.reject(req.params.id, req.user, text(body(req).reason, 500)) })));
    router.post('/approvals/:id/execute', ...sensitive, wrap(async (req, res) => { await ready; res.json({ approval: await approvals.execute(req.params.id, req.user) }); }));

    // ------------------------------------------------------------ audit retention and forwarding
    let lastMaintenance = null;
    const maintenance = async () => {
        await ready;
        const retention = await audit.applyRetention();
        const waiting = (await approvals.list({ status: 'pending' })).length;
        if (retention.removed) await record({ type: 'audit.retention.applied', actor: 'system', details: { removed: retention.removed, retentionDays: retention.retentionDays } });
        lastMaintenance = { at: new Date().toISOString(), retention: { removed: retention.removed, kept: retention.kept, retentionDays: retention.retentionDays }, approvalsWaiting: waiting };
        return lastMaintenance;
    };
    const everyMs = options.maintenanceEveryMs !== undefined ? Number(options.maintenanceEveryMs) || 0 : (deps.server ? 24 * 3600000 : 0);
    let timer = null;
    if (everyMs > 0) { timer = setInterval(() => { maintenance().catch(() => null); }, everyMs); if (timer.unref) timer.unref(); }
    router.get('/audit/retention', ...reader, wrap(async (req, res) => { await ready; res.json({ retentionDays: audit.retentionDays, automatic: Boolean(timer), lastRun: lastMaintenance, wouldRemoveNow: (await audit.applyRetention(Date.now(), { dryRun: true })).removed, change: 'Ask for approval of action audit.setRetention' }); }));
    router.post('/audit/retention/apply', ...sensitive, wrap(async (req, res) => { const out = await maintenance(); await record({ type: 'audit.retention.run', actor: who(req), details: out.retention }); res.json(out); }));
    router.get('/audit/forwarding', ...reader, wrap(async (req, res) => {
        await ready; await audit.load();
        res.json({ configured: Boolean(audit.forwardUrl), host: audit.forwardUrl ? new URL(audit.forwardUrl).host : null, running: Boolean(audit.timer), waiting: audit.forwardUrl ? audit.pendingForward().length : 0, failures: audit.state.forwardFailures, lastForwardAt: audit.state.lastForwardAt, tokenConfigured: Boolean(env.AUDIT_FORWARD_TOKEN), change: 'Ask for approval of action audit.setForwarding' });
    }));
    router.post('/audit/forwarding/flush', ...admin, wrap(async (req, res) => { await ready; res.json(await audit.flush()); }));

    // ------------------------------------------------------------ outbound destinations
    router.get('/destinations', ...reader, (req, res) => res.json({ allowHosts: destinations.allowHosts, allowPorts: destinations.allowPorts, privateAddressesAllowed: destinations.allowPrivate }));
    router.post('/destinations/check', ...admin, json, wrap(async (req, res) => { const d = await destinations.check(text(body(req).url, 500), who(req)); res.json({ ok: d.ok, reason: d.reason || null, host: d.host || null, port: d.port || null }); }));

    // ------------------------------------------------------------ keys and secrets
    router.get('/keys', ...reader, wrap(async (req, res) => {
        await ready;
        const ring = services.keyring();
        if (!keysOn) return res.json({ configured: false, evidenceEncrypted: false, reason: 'DATA_ENCRYPTION_KEY is not set; evidence is stored in the data folder without encryption' });
        if (!ring) return res.status(503).json({ configured: true, usable: false, reason: services.startError() || 'The key ring did not start' });
        return res.json({ configured: true, usable: usable(), evidenceEncrypted: usable(), nextKeyProvided: Boolean(env.DATA_ENCRYPTION_KEY_NEXT), ...ring.status() });
    }));
    router.post('/keys/data/rotate', ...sensitive, wrap(async (req, res) => { await ready; res.status(201).json({ key: await needKeys().rotateDataKey(who(req)) }); }));
    router.post('/keys/reencrypt', ...admin, json, wrap(async (req, res) => { await ready; res.json(await needKeys().reencryptStore(store, { match: (key) => key.startsWith('governance_evidence_'), actor: who(req), dryRun: Boolean(body(req).dryRun) })); }));
    router.get('/secrets', ...reader, (req, res) => res.json({ secrets: vault.inventory().map((s) => ({ ...s, set: Boolean(env[s.name]) })) }));
    router.get('/secrets/access-log', ...reader, (req, res) => res.json({ accesses: vault.accessLog({ target: req.query.name ? String(req.query.name) : undefined, outcome: req.query.outcome ? String(req.query.outcome) : undefined }) }));

    // ------------------------------------------------------------ central policies
    const keyed = (req, res, next) => { req.user.key = uid(req); req.user.emailKey = String(req.user.email || '').toLowerCase(); req.user.orgKey = req.user.orgId ? String(req.user.orgId) : undefined; next(); };
    const denied = (req, decision) => record({ type: 'authz.denied', actor: who(req), outcome: 'failure', severity: 'medium', details: { reason: decision.reason, route: String(req.originalUrl || '').split('?')[0] } });
    const authorize = (action, opts = {}) => [authenticate, keyed, engine.middleware(action, { onDeny: denied, ...opts })];
    router.get('/authz/policies', ...reader, wrap(async (req, res) => { await ready; res.json({ policies: engine.list().map((p) => ({ ...p, builtIn: BUILT_IN_IDS.has(p.id) })) }); }));
    router.put('/authz/policies/:id', ...sensitive, json, wrap(async (req, res) => {
        await ready;
        if (BUILT_IN_IDS.has(req.params.id)) throw fail(409, 'Built-in policies cannot be replaced; add a policy with a higher priority instead');
        const b = body(req);
        const policy = engine.add({ id: text(req.params.id, 80), effect: b.effect, actions: b.actions, resources: b.resources, subjects: b.subjects, conditions: b.conditions, priority: Number(b.priority) || 0, description: text(b.description, 300), disabled: Boolean(b.disabled) });
        await store.set('governance_policies', customPolicies());
        await record({ type: 'authz.policy.saved', actor: who(req), target: policy.id, severity: 'high' });
        res.json({ policy });
    }));
    router.delete('/authz/policies/:id', ...sensitive, wrap(async (req, res) => {
        await ready;
        if (BUILT_IN_IDS.has(req.params.id)) throw fail(409, 'Built-in policies cannot be removed');
        if (!engine.remove(req.params.id)) throw fail(404, 'Policy not found');
        await store.set('governance_policies', customPolicies());
        await record({ type: 'authz.policy.removed', actor: who(req), target: req.params.id, severity: 'high' });
        res.json({ ok: true });
    }));
    router.post('/authz/check', ...admin, json, wrap(async (req, res) => { await ready; const d = engine.authorize(body(req)); res.json({ effect: d.effect, rule: d.rule ? d.rule.id : null, reason: d.reason, evaluated: d.evaluated }); }));

    // A person reads their own privacy request; staff read any; nobody else can, whatever id they try.
    router.get('/privacy/requests/:id', ...authorize('privacy-request:read', {
        resourceType: 'privacy-request',
        load: async (req) => { await requests.requests.load(); const r = requests.requests.get(req.params.id); return r ? { ownerKey: r.subject && r.subject.userId !== undefined && r.subject.userId !== null ? String(r.subject.userId) : undefined, ownerEmail: r.subject && r.subject.email ? String(r.subject.email).toLowerCase() : undefined, record: r } : null; }
    }), (req, res) => { const r = req.resource.record; const own = req.authorization.rule && req.authorization.rule.id.startsWith('privacy-request-own'); res.json({ request: own ? r : masked(req, res, r) }); });

    // ------------------------------------------------------------ tenancy
    router.get('/tenancy/verify', ...reader, wrap(async (req, res) => res.json(await verifyIsolation(store))));
    const tenant = (req, res, next) => {
        const asked = req.headers['x-tenant-id'] ? String(req.headers['x-tenant-id']) : null;
        const id = isAdmin(req) && asked ? asked : (req.user.orgId ? String(req.user.orgId) : null);
        if (!id || !/^[a-zA-Z0-9_-]{1,40}$/.test(id)) return res.status(400).json({ error: 'This session has no organisation selected' });
        if (req.params.key !== undefined && !/^[a-zA-Z0-9_.-]{1,60}$/.test(String(req.params.key))) return res.status(400).json({ error: 'A record name uses letters, digits, dot, dash and underscore only' });
        req.tenantId = id; req.tenant = new TenantScopedStore(store, id);
        return next();
    };
    const tenantRule = (action) => [authenticate, tenant, keyed, engine.middleware(action, { onDeny: denied, resourceType: 'tenant-record', load: async (req) => ({ tenantId: req.tenantId }) })];
    router.get('/tenant/records', ...tenantRule('tenant-record:read'), wrap(async (req, res) => res.json({ organisation: req.tenantId, records: await req.tenant.list() })));
    router.get('/tenant/records/:key', ...tenantRule('tenant-record:read'), wrap(async (req, res) => { const r = await req.tenant.get(req.params.key); if (!r) throw fail(404, 'Not found'); res.json({ record: r }); }));
    router.put('/tenant/records/:key', ...tenantRule('tenant-record:write'), json, wrap(async (req, res) => {
        const b = body(req);
        if (JSON.stringify(b).length > 16384) throw fail(413, 'A record can hold at most 16 KB');
        const { tenantId: ignored, ...value } = b; void ignored;
        res.json({ record: await req.tenant.set(req.params.key, { ...value, updatedAt: new Date().toISOString(), updatedBy: who(req) }) });
    }));
    router.delete('/tenant/records/:key', ...tenantRule('tenant-record:delete'), wrap(async (req, res) => { if (!(await req.tenant.get(req.params.key))) throw fail(404, 'Not found'); await req.tenant.remove(req.params.key); res.json({ ok: true }); }));

    // ------------------------------------------------------------ residency
    router.get('/residency', ...reader, wrap(async (req, res) => res.json({ regions: REGIONS, ...(await residency.summary()) })));
    router.get('/residency/transfers', ...reader, wrap(async (req, res) => res.json({ transfers: await residency.transfers.list(req.query.status ? { status: String(req.query.status) } : {}), movements: await residency.transferLog() })));
    router.post('/residency/transfers', ...admin, json, wrap(async (req, res) => { const b = body(req); res.status(201).json({ transfer: await residency.recordTransfer({ dataset: text(b.dataset, 80), from: text(b.from || residency.homeRegion, 8), to: text(b.to, 8), mechanism: text(b.mechanism, 30), recipient: text(b.recipient, 200), purpose: text(b.purpose, 500) }, who(req)) }); }));
    router.post('/residency/transfers/:id/approve', ...admin, wrap(async (req, res) => { const t = await residency.approveTransfer(req.params.id, who(req)); await record({ type: 'residency.transfer.approved', actor: who(req), target: t.id, severity: 'high' }); res.json({ transfer: t }); }));
    router.post('/residency/transfers/:id/revoke', ...admin, json, wrap(async (req, res) => { const t = await residency.revokeTransfer(req.params.id, who(req), text(body(req).reason, 500)); await record({ type: 'residency.transfer.revoked', actor: who(req), target: t.id }); res.json({ transfer: t }); }));
    router.put('/residency/records/:region/:key', ...admin, json, wrap(async (req, res) => res.json({ record: await residency.write(String(req.params.region), String(req.params.key), body(req), who(req)) })));
    router.get('/residency/records/:region/:key', ...reader, wrap(async (req, res) => { const r = await residency.read(String(req.params.region), String(req.params.key)); if (!r) throw fail(404, 'Not found'); res.json({ record: r }); }));

    // ------------------------------------------------------------ processing inventory, subprocessors, impact assessments
    const pick = (b, fields) => Object.fromEntries(fields.filter((f) => b[f] !== undefined).map((f) => [f, b[f]]));
    const PROCESSING = ['name', 'purpose', 'lawfulBasis', 'categories', 'retention', 'region', 'recipients', 'largeScale', 'subjectsEstimate', 'automatedDecisions', 'piaId', 'owner'];
    router.get('/privacy/processing', ...reader, wrap(async (req, res) => res.json({ ...(await processing.export()), needImpactAssessment: await processing.requiringPia() })));
    router.post('/privacy/processing', ...admin, json, wrap(async (req, res) => res.status(201).json({ activity: await processing.add(pick(body(req), PROCESSING), who(req)) })));
    router.put('/privacy/processing/:id', ...admin, json, wrap(async (req, res) => res.json({ activity: await processing.update(req.params.id, pick(body(req), PROCESSING), who(req)) })));
    const SUBPROCESSOR = ['name', 'service', 'location', 'dataCategories', 'dpaSigned', 'dpaDate', 'contact', 'reviewIntervalDays', 'status', 'notes'];
    router.get('/subprocessors', ...reader, wrap(async (req, res) => res.json({ subprocessors: await subprocessors.list(req.query.status ? { status: String(req.query.status) } : {}), dueForReview: await subprocessors.dueForReview(), withoutAgreement: await subprocessors.withoutDpa() })));
    router.post('/subprocessors', ...admin, json, wrap(async (req, res) => res.status(201).json({ subprocessor: await subprocessors.add({ status: 'proposed', ...pick(body(req), SUBPROCESSOR) }, who(req)) })));
    router.put('/subprocessors/:id', ...admin, json, wrap(async (req, res) => res.json({ subprocessor: await subprocessors.update(req.params.id, pick(body(req), SUBPROCESSOR), who(req)) })));
    router.post('/subprocessors/:id/review', ...admin, json, wrap(async (req, res) => res.json({ subprocessor: await subprocessors.review(req.params.id, who(req), text(body(req).notes, 1000)) })));
    const PIA = ['name', 'description', 'activityId', 'risks', 'necessity', 'consultation'];
    router.get('/privacy/impact-assessments', ...reader, wrap(async (req, res) => res.json({ assessments: (await pias.list(req.query.status ? { status: String(req.query.status) } : {})).map((p) => ({ ...p, assessment: pias.assess(p) })) })));
    router.post('/privacy/impact-assessments', ...admin, json, wrap(async (req, res) => { const p = await pias.add({ status: 'draft', risks: [], ...pick(body(req), PIA) }, who(req)); res.status(201).json({ assessment: { ...p, assessment: pias.assess(p) } }); }));
    router.put('/privacy/impact-assessments/:id', ...admin, json, wrap(async (req, res) => { const current = await pias.require(req.params.id); if (current.status === 'approved') throw fail(409, 'An approved assessment is not edited; start a new one'); const p = await pias.update(req.params.id, { ...pick(body(req), PIA), status: 'draft' }, who(req)); res.json({ assessment: { ...p, assessment: pias.assess(p) } }); }));
    router.post('/privacy/impact-assessments/:id/submit', ...admin, wrap(async (req, res) => res.json({ assessment: await pias.submit(req.params.id, who(req)) })));
    router.post('/privacy/impact-assessments/:id/approve', ...admin, wrap(async (req, res) => { const p = await pias.approve(req.params.id, who(req)); await record({ type: 'privacy.pia.approved', actor: who(req), target: p.id }); res.json({ assessment: p }); }));

    // ------------------------------------------------------------ consent
    const subjectOf = (req) => ({ email: req.user.email, userId: req.user.userId });
    const subjectKey = (subject) => sha256(String(subject.email || subject.userId || '').toLowerCase());
    for (const purpose of PURPOSES) {
        requests.onConsentWithdrawn(purpose, async (subject) => {
            const key = subjectKey(subject);
            if (!(await suppressions.list()).some((s) => s.key === key && s.purpose === purpose)) await suppressions.add({ key, email: subject.email || null, userId: subject.userId ?? null, purpose }, 'system');
            return 'suppressed';
        });
    }
    /** Anything that contacts or profiles a person asks this first. */
    const suppressed = async (subject, purpose) => { const key = subjectKey(typeof subject === 'string' ? { email: subject } : subject); return (await suppressions.list()).some((s) => s.key === key && s.purpose === purpose); };
    router.get('/privacy/consents', authenticate, wrap(async (req, res) => res.json({ purposes: PURPOSES, consents: await requests.consentStatus(subjectOf(req)) })));
    router.put('/privacy/consents/:purpose', authenticate, json, wrap(async (req, res) => {
        const purpose = String(req.params.purpose); const subject = subjectOf(req);
        if (!PURPOSES.includes(purpose)) throw fail(400, `purpose must be one of ${PURPOSES.join(', ')}`);
        if (typeof body(req).granted !== 'boolean') throw fail(400, 'granted must be true or false');
        if (body(req).granted) {
            await requests.recordConsent(subject, purpose, true, who(req));
            const key = subjectKey(subject);
            for (const s of (await suppressions.list()).filter((x) => x.key === key && x.purpose === purpose)) await suppressions.remove(s.id, who(req));
            await record({ type: 'privacy.consent.granted', actor: who(req), details: { purpose } });
            return res.json({ purpose, status: 'granted' });
        }
        // Saying no is one call and takes effect before the answer comes back.
        const opened = await requests.open({ type: 'consent_withdrawal', subject, notes: `Withdrawn for ${purpose}`, identityVerified: true }, who(req));
        const done = await requests.withdrawConsent(opened.id, [purpose], who(req));
        return res.json({ purpose, status: 'withdrawn', requestId: done.id, effect: done.withdrawal.map((w) => ({ purpose: w.purpose, ok: w.ok, recordsUpdated: w.recordsUpdated })) });
    }));
    router.get('/privacy/suppressions', ...reader, wrap(async (req, res) => res.json(masked(req, res, { suppressions: (await suppressions.list()).map((s) => ({ email: s.email, purpose: s.purpose, since: s.createdAt })) }))));

    // ------------------------------------------------------------ breach evidence
    const raw = express.raw({ type: () => true, limit: '6mb' });
    const publicEvidence = (e) => ({ id: e.id, name: e.name, sha256: e.sha256, size: e.size, contentType: e.contentType, collectedBy: e.collectedBy, collectedAt: e.collectedAt, custody: e.custody });
    router.post('/breaches/:id/evidence', ...admin, raw, wrap(async (req, res) => {
        if (!Buffer.isBuffer(req.body) || !req.body.length) throw fail(415, 'Send the file itself as the request body, with Content-Type application/octet-stream and ?filename=');
        const filename = path.basename(text(req.query.filename || req.headers['x-filename'], 120)) || 'evidence';
        const declared = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
        const check = verifyUpload({ buffer: req.body, filename, declaredType: declared && declared !== 'application/octet-stream' ? declared : undefined, allowedTypes: EVIDENCE_TYPES, maxBytes: breaches.maxEvidenceBytes });
        // A log or note is plain text whatever its extension says.
        const reasons = check.reasons.filter((r) => !(r === 'extension_mismatch' && TEXT_TYPES.has(check.detected) && TEXT_EXT.has(check.extension)));
        if (check.detected === 'application/octet-stream') reasons.push('unrecognised_binary');
        if (reasons.length) { await record({ type: 'breach.evidence.refused', actor: who(req), target: req.params.id, outcome: 'failure', details: { reasons, detected: check.detected } }); return res.status(reasons.includes('too_large') ? 413 : 415).json({ error: 'This file was not accepted', reasons, detected: check.detected }); }
        let archive = null;
        if (check.detected === 'application/zip') {
            archive = checkZipSafety(req.body, { maxEntries: 2000, maxTotalUncompressed: 200 * 1024 * 1024, maxRatio: 100 });
            if (!archive.ok) { await record({ type: 'breach.evidence.refused', actor: who(req), target: req.params.id, outcome: 'failure', details: { reasons: archive.issues.map((i) => i.issue).slice(0, 10) } }); return res.status(422).json({ error: 'This archive is not safe to keep', issues: archive.issues.slice(0, 20) }); }
        }
        const item = await breaches.attachEvidence(req.params.id, { content: req.body, name: filename, contentType: check.detected, collectedBy: who(req) }, who(req));
        return res.status(201).json({ evidence: publicEvidence(item), detected: check.detected, encrypted: Boolean(breaches.cipher), archive: archive ? { entries: archive.entries, names: archive.names.slice(0, 50) } : null });
    }));
    router.get('/breaches/:id/evidence', ...reader, wrap(async (req, res) => { const b = await breaches.breaches.require(req.params.id); res.json({ evidence: (b.evidence || []).map(publicEvidence), verification: await breaches.verifyEvidence(req.params.id) }); }));
    router.get('/breaches/:id/evidence/:evidenceId', ...authorize('evidence:read', { resourceType: 'evidence' }), wrap(async (req, res) => {
        const item = await breaches.getEvidence(req.params.id, req.params.evidenceId, who(req));
        res.setHeader('Content-Type', 'application/octet-stream'); res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Content-Disposition', `attachment; filename="${String(item.name).replace(/[^a-zA-Z0-9._-]/g, '_')}"`); res.setHeader('X-Evidence-Sha256', item.sha256);
        res.send(item.content);
    }));

    // ------------------------------------------------------------ advisories, licence policy, release
    const sbom = () => { const file = path.join(rootDir, 'package-lock.json'); return fs.existsSync(file) ? sbomFromLockfile(JSON.parse(fs.readFileSync(file, 'utf8'))) : { components: [] }; };
    router.get('/advisories', ...reader, wrap(async (req, res) => res.json({ advisories: await advisories.list(req.query.status ? { status: String(req.query.status) } : {}), overdue: await advisories.overdue(), affectingThisBuild: await advisories.matchSbom(sbom()) })));
    router.post('/advisories', ...admin, json, wrap(async (req, res) => { const b = body(req); res.status(201).json({ advisory: await advisories.record({ advisoryId: text(b.advisoryId, 60), package: text(b.package, 214), affectedRange: text(b.affectedRange, 120), severity: text(b.severity, 12), summary: text(b.summary, 1000), url: /^https:\/\//.test(String(b.url || '')) ? text(b.url, 500) : null }, who(req)) }); }));
    router.post('/advisories/:id/triage', ...admin, json, wrap(async (req, res) => { const b = body(req); const a = await advisories.triage(req.params.id, { status: text(b.status, 20), rationale: text(b.rationale, 1000), owner: text(b.owner, 120), fixedVersion: text(b.fixedVersion, 40) }, who(req)); await record({ type: 'vulnerability.triaged', actor: who(req), target: a.id, details: { status: a.status } }); res.json({ advisory: a }); }));
    const licencePolicy = async () => (await store.get('governance_licence_policy')) || options.licencePolicy || {};
    router.get('/sbom/licence-policy', ...reader, wrap(async (req, res) => res.json({ policy: await licencePolicy(), custom: Boolean(await store.get('governance_licence_policy')) })));
    router.put('/sbom/licence-policy', ...admin, json, wrap(async (req, res) => {
        const b = body(req); const names = (v) => (Array.isArray(v) ? v.map((x) => text(x, 60)).filter(Boolean).slice(0, 200) : null);
        const allow = names(b.allow); const deny = names(b.deny);
        if (!allow || !allow.length) throw fail(400, 'allow must list at least one licence');
        const policy = { allow, deny: deny || [], unknown: b.unknown === 'fail' ? 'fail' : 'warn' };
        await store.set('governance_licence_policy', policy);
        await record({ type: 'licence.policy.saved', actor: who(req), details: { allow: allow.length, deny: policy.deny.length } });
        res.json({ policy });
    }));
    const publicKey = () => { if (env.RELEASE_PUBLIC_KEY) return String(env.RELEASE_PUBLIC_KEY).replace(/\\n/g, '\n'); if (env.RELEASE_PUBLIC_KEY_FILE) { try { return fs.readFileSync(env.RELEASE_PUBLIC_KEY_FILE, 'utf8'); } catch { return null; } } return null; };
    router.get('/release', ...reader, (req, res) => res.json(release.verifyRelease({ rootDir, publicKeyPem: publicKey(), builderId: env.RELEASE_BUILDER_ID || null })));

    // ------------------------------------------------------------ access certification
    const reviewerOrStaff = wrap(async (req, res, next) => { const c = await certifications.campaigns.require(req.params.id); if (c.reviewer !== who(req) && !['admin', 'auditor'].includes(req.user.role)) throw fail(403, 'Only the reviewer or staff can see this campaign'); req.campaign = c; next(); });
    router.get('/access-certifications', ...reader, wrap(async (req, res) => res.json({ campaigns: (await certifications.campaigns.list(req.query.status ? { status: String(req.query.status) } : {})).map((c) => ({ id: c.id, name: c.name, reviewer: c.reviewer, status: c.status, dueAt: c.dueAt, entries: c.entries.length, pending: c.entries.filter((e) => e.decision === 'pending').length })), overdue: await certifications.overdue() })));
    router.post('/access-certifications', ...admin, json, wrap(async (req, res) => {
        const b = body(req); let entries = Array.isArray(b.entries) ? b.entries.slice(0, 2000).map((e) => ({ userId: text(e.userId, 80), resource: text(e.resource, 120), access: text(e.access, 60) })) : null;
        const orgId = text(b.orgId, 80);
        if (!entries && orgId) { const a = accounts(); if (!a || !a.orgs) throw fail(409, 'The accounts area is not available; send entries instead'); entries = a.orgs.members(orgId).map((m) => ({ userId: String(m.userId), resource: `org:${orgId}`, access: String(m.role) })); }
        if (!entries || !entries.length) throw fail(400, 'Send entries, or orgId to review that organisation\'s members');
        const c = await certifications.start({ name: text(b.name, 120), scope: text(b.scope, 300), reviewer: text(b.reviewer, 200), days: Number(b.days) || 14, entries }, who(req));
        await record({ type: 'access.certification.started', actor: who(req), target: c.id, details: { entries: entries.length, reviewer: c.reviewer } });
        res.status(201).json({ campaign: c });
    }));
    router.get('/access-certifications/:id', authenticate, reviewerOrStaff, (req, res) => res.json({ campaign: req.campaign }));
    router.post('/access-certifications/:id/entries/:entryId/decide', authenticate, json, wrap(async (req, res) => res.json({ campaign: await certifications.decide(req.params.id, req.params.entryId, text(body(req).decision, 10), who(req), text(body(req).note, 500)) })));
    router.post('/access-certifications/:id/complete', authenticate, wrap(async (req, res) => {
        const a = accounts();
        const c = await certifications.complete(req.params.id, who(req), async (entry) => {
            const org = /^org:(.+)$/.exec(String(entry.resource));
            if (org && a && a.orgs && typeof a.orgs.removeMember === 'function') { await a.orgs.removeMember(org[1], entry.userId, null); return 'membership removed'; }
            return 'recorded only: remove this access in the system that grants it';
        });
        await record({ type: 'access.certification.completed', actor: who(req), target: c.id, severity: 'high', details: { kept: c.evidence.kept, revoked: c.evidence.revoked, hash: c.evidence.hash } });
        res.json({ campaign: c });
    }));
    router.get('/access-certifications/:id/evidence', authenticate, reviewerOrStaff, wrap(async (req, res) => res.json({ evidence: await certifications.evidence(req.params.id) })));

    // ------------------------------------------------------------ the printable report
    // Built on the server. Every piece of text that came from a person goes through an HTML policy first, and the
    // page's only script and style run under a one-time nonce: anything injected has no nonce and does not run.
    const plain = (value) => html.sanitize('plain', String(value ?? ''));
    const inline = (value) => html.sanitize('inline', String(value ?? ''));
    router.get('/report', ...reader, cspNonce({}), wrap(async (req, res) => {
        await ready;
        const chain = await audit.verify();
        const openBreaches = (await breaches.breaches.list()).filter((b) => b.status !== 'closed');
        const deadlines = await requests.deadlines();
        const waiting = await approvals.list({ status: 'pending' });
        const row = (cells) => `<tr>${cells.map((c) => `<td>${html.render(c)}</td>`).join('')}</tr>`;
        const page = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Governance report</title>
<style>body{font:14px/1.5 system-ui,sans-serif;margin:2rem auto;max-width:60rem;padding:0 1rem;color:#1a2230}h1{font-size:1.4rem}h2{font-size:1.05rem;margin-top:2rem}table{border-collapse:collapse;width:100%}td,th{border-bottom:1px solid #d5dbe3;padding:.35rem .5rem;text-align:left;vertical-align:top}.ok{color:#1b6e3c}.bad{color:#a12222}small{color:#5b6675}</style>
</head><body>
<h1>Governance report</h1>
<p><small>Prepared for ${html.render(plain(who(req)))} at <span id="when">${html.render(plain(new Date().toISOString()))}</span></small></p>
<h2>Audit log</h2>
<p class="${chain.ok ? 'ok' : 'bad'}">${html.render(plain(chain.ok ? `The chain of ${chain.entries} entries is intact.` : 'The audit chain does not verify. Treat the log as altered.'))}</p>
<p>Entries are kept for ${html.render(plain(audit.retentionDays))} days. Forwarding to an outside receiver is ${html.render(plain(audit.forwardUrl ? 'on' : 'off'))}.</p>
<h2>Open breaches (${html.render(plain(openBreaches.length))})</h2>
<table><tr><th>Title</th><th>Severity</th><th>Status</th><th>Notes</th><th>Notify by</th></tr>
${openBreaches.map((b) => row([plain(b.title), plain(b.severity), plain(b.status), inline(b.description || ''), plain(b.notification ? 'sent' : (b.notifyBy || ''))])).join('\n') || '<tr><td colspan="5">None.</td></tr>'}
</table>
<h2>Privacy requests</h2>
<p>${html.render(plain(`${deadlines.open} open, ${deadlines.overdue.length} overdue, ${deadlines.dueSoon.length} due within a week.`))}</p>
<h2>Waiting for a second administrator (${html.render(plain(waiting.length))})</h2>
<table><tr><th>Action</th><th>Reason</th><th>Asked</th></tr>
${waiting.map((a) => row([plain(a.action), inline(a.reason), plain(a.createdAt)])).join('\n') || '<tr><td colspan="3">Nothing.</td></tr>'}
</table>
<h2>Encryption</h2>
<p>${html.render(plain(keysOn ? (usable() ? 'Evidence is encrypted; the key ring is loaded.' : 'A key is configured but it is not the one the data was encrypted with.') : 'No data encryption key is configured; evidence is stored without encryption.'))}</p>
<script>document.getElementById('when').textContent = new Date(document.getElementById('when').textContent).toLocaleString();</script>
</body></html>`;
        res.setHeader('Content-Type', 'text/html; charset=utf-8'); res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('Cache-Control', 'no-store');
        res.send(applyNonce(page, res.locals.cspNonce));
    }));

    return {
        maintenance, suppressed, licencePolicy, masked,
        stop() { if (timer) { clearInterval(timer); timer = null; } }
    };
}

module.exports = { create, attach, cookieAuthentication, BUILT_IN_POLICIES, PURPOSES, EVIDENCE_TYPES };
