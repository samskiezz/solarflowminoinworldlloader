'use strict';

require('./helpers');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const http = require('http');
const jwt = require('jsonwebtoken');
const { tempDir } = require('./helpers');
const StateStore = require('../src/data/StateStore');
const config = require('../src/config');
const { TenantScopedStore, TenantIsolationError, verifyIsolation, tenantMiddleware } = require('../src/governance/tenancy');
const { PolicyEngine, validatePolicy } = require('../src/governance/policy');
const { requireRecentAuth, checkRecentAuth, issueReauthToken, ApprovalQueue } = require('../src/governance/stepup');

async function listen(app) {
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    return { server, base: `http://127.0.0.1:${server.address().port}` };
}

// ------------------------------------------------------------- 851 tenancy

test('governance.tenancy.scopedStore stamps records and refuses cross-tenant reads', async () => {
    const store = await new StateStore(tempDir()).init();
    const acme = new TenantScopedStore(store, 'acme');
    const globex = new TenantScopedStore(store, 'globex');
    const saved = await acme.set('job-1', { title: 'Roof install' });
    assert.equal(saved.tenantId, 'acme');
    assert.equal((await acme.get('job-1')).title, 'Roof install');
    assert.equal(await globex.get('job-1'), null); // different namespace, not found
    assert.deepEqual(await acme.keys(), ['job-1']);
    assert.deepEqual(await globex.keys(), []);
    // A record pre-stamped for another tenant cannot be written.
    await assert.rejects(() => globex.set('x', { tenantId: 'acme' }), TenantIsolationError);
    // Simulate a bad migration: a record in globex's namespace stamped acme.
    await store.set('tenant__globex__leaked', { tenantId: 'acme', secret: 1 });
    await assert.rejects(() => globex.get('leaked'), (e) => e.status === 403 && e.details.found === 'acme');
    await assert.rejects(() => globex.remove('leaked'), TenantIsolationError);
    assert.throws(() => new TenantScopedStore(store, '../etc'), TenantIsolationError);
});

test('governance.tenancy.verifyIsolation reports leaked records', async () => {
    const store = await new StateStore(tempDir()).init();
    const acme = new TenantScopedStore(store, 'acme');
    await acme.set('a', { v: 1 });
    await acme.set('b', { v: 2 });
    await store.set('unrelated_key', { tenantId: 'zzz' });
    let report = await verifyIsolation(store);
    assert.equal(report.ok, true);
    assert.equal(report.scanned, 2);
    await store.set('tenant__globex__c', { tenantId: 'acme' });
    await store.set('tenant__globex__d', { v: 3 });
    report = await verifyIsolation(store);
    assert.equal(report.ok, false);
    assert.equal(report.leaks.length, 2);
    assert.deepEqual(report.leaks.map((l) => l.stamped).sort(), ['acme', null].sort());
    assert.deepEqual(report.tenants.map((t) => t.tenantId).sort(), ['acme', 'globex']);
});

test('governance.tenancy.middleware derives the tenant from the token before the header', async () => {
    const store = await new StateStore(tempDir()).init();
    const app = express();
    app.get('/t', (req, res, next) => { req.user = req.headers['x-user-tenant'] ? { tenantId: req.headers['x-user-tenant'] } : null; next(); }, tenantMiddleware(store), (req, res) => res.json({ tenantId: req.tenantId }));
    const { server, base } = await listen(app);
    try {
        let r = await fetch(`${base}/t`);
        assert.equal(r.status, 400);
        r = await fetch(`${base}/t`, { headers: { 'x-tenant-id': 'hdr' } });
        assert.equal((await r.json()).tenantId, 'hdr');
        r = await fetch(`${base}/t`, { headers: { 'x-tenant-id': 'hdr', 'x-user-tenant': 'claim' } });
        assert.equal((await r.json()).tenantId, 'claim');
    } finally { server.close(); }
});

// ----------------------------------------------------- 852–854 policy engine

const POLICIES = [
    { id: 'admin-all', effect: 'allow', actions: ['*'], subjects: { role: ['admin'] } },
    { id: 'job-read-any', effect: 'allow', actions: ['job:read'], resources: ['job'], subjects: { role: ['user', 'auditor', 'admin'] } },
    { id: 'job-owner-write', effect: 'allow', actions: ['job:write', 'job:delete'], resources: ['job'], subjects: { role: ['user'] },
        conditions: [{ attr: 'resource.ownerId', op: 'eq', value: '${subject.userId}' }] },
    { id: 'no-delete-locked', effect: 'deny', priority: 10, actions: ['job:delete'], conditions: [{ attr: 'resource.locked', op: 'eq', value: true }] },
    { id: 'au-only-exports', effect: 'allow', actions: ['export:*'], subjects: { role: ['user'] },
        conditions: [{ attr: 'subject.region', op: 'in', value: ['au', 'nz'] }, { attr: 'resource.sizeMb', op: 'lte', value: 50 }] }
];

test('governance.policy.authorize evaluates attributes with deny-overrides and default deny', () => {
    const engine = new PolicyEngine(POLICIES);
    const owner = { userId: 7, role: 'user', region: 'au' };
    const job = { type: 'job', ownerId: 7 };
    assert.equal(engine.authorize({ subject: owner, action: 'job:write', resource: job }).rule.id, 'job-owner-write');
    assert.equal(engine.authorize({ subject: { ...owner, userId: 8 }, action: 'job:write', resource: job }).effect, 'deny');
    assert.equal(engine.authorize({ subject: { ...owner, userId: 8 }, action: 'job:read', resource: job }).effect, 'allow');
    // Explicit deny beats the owner's allow and even the admin's wildcard.
    const locked = { ...job, locked: true };
    assert.equal(engine.authorize({ subject: owner, action: 'job:delete', resource: locked }).rule.id, 'no-delete-locked');
    assert.equal(engine.authorize({ subject: { role: 'admin' }, action: 'job:delete', resource: locked }).effect, 'deny');
    assert.equal(engine.authorize({ subject: owner, action: 'job:delete', resource: job }).effect, 'allow');
    // ABAC conditions on subject region and resource size.
    assert.equal(engine.authorize({ subject: owner, action: 'export:csv', resource: { type: 'export', sizeMb: 10 } }).effect, 'allow');
    assert.equal(engine.authorize({ subject: { ...owner, region: 'us' }, action: 'export:csv', resource: { type: 'export', sizeMb: 10 } }).effect, 'deny');
    assert.equal(engine.authorize({ subject: owner, action: 'export:csv', resource: { type: 'export', sizeMb: 500 } }).effect, 'deny');
    // Unknown action: nothing matches, default deny, reason explains it.
    const none = engine.authorize({ subject: owner, action: 'nuke:all' });
    assert.equal(none.effect, 'deny');
    assert.equal(none.rule, null);
    assert.match(none.reason, /default deny/);
    assert.deepEqual(validatePolicy({ id: 'x', effect: 'maybe', conditions: [{ op: 'nope' }] }).length, 3);
    assert.throws(() => engine.add({ id: 'bad', effect: 'allow', actions: 'job:read' }), (e) => e.status === 400);
});

test('governance.policy.middleware performs object-level checks through the load hook', async () => {
    const engine = new PolicyEngine(POLICIES);
    const jobs = { 1: { type: 'job', ownerId: 1, title: 'A' }, 2: { type: 'job', ownerId: 2, title: 'B', locked: true } };
    const app = express();
    app.use((req, res, next) => { req.user = { userId: Number(req.headers['x-user'] || 0), role: req.headers['x-role'] || 'user' }; next(); });
    const load = (req) => jobs[req.params.id] || null;
    app.get('/jobs/:id', engine.middleware('job:read', { load }), (req, res) => res.json(req.resource));
    app.put('/jobs/:id', engine.middleware('job:write', { load }), (req, res) => res.json({ ok: true, rule: req.authorization.rule.id }));
    app.delete('/jobs/:id', engine.middleware('job:delete', { load }), (req, res) => res.json({ ok: true }));
    const { server, base } = await listen(app);
    try {
        const call = (method, path, user, role) => fetch(base + path, { method, headers: { 'x-user': user, 'x-role': role || 'user' } });
        assert.equal((await call('GET', '/jobs/1', 2)).status, 200);
        assert.equal((await call('GET', '/jobs/9', 2)).status, 404);
        assert.equal((await call('PUT', '/jobs/1', 1)).status, 200);
        const denied = await call('PUT', '/jobs/1', 2);
        assert.equal(denied.status, 403);
        assert.match((await denied.json()).reason, /default deny/);
        const locked = await call('DELETE', '/jobs/2', 2);
        assert.equal(locked.status, 403);
        assert.equal((await locked.json()).rule, 'no-delete-locked');
        assert.equal((await call('DELETE', '/jobs/1', 99, 'admin')).status, 200);
    } finally { server.close(); }
});

// ------------------------------------------------- 855 step-up, 856 approval

test('governance.stepup.requireRecentAuth accepts fresh auth_time or a reauth token', async () => {
    const secret = config.auth.jwtSecret;
    const now = () => 1_000_000;
    const opts = { maxAgeSeconds: 300, secret, now };
    const user = { userId: 5, email: 'a@b.co', role: 'admin' };
    assert.equal(checkRecentAuth({ user: { ...user, auth_time: 999_900 }, headers: {} }, opts).ok, true);
    assert.equal(checkRecentAuth({ user: { ...user, auth_time: 990_000 }, headers: {} }, opts).reason, 'auth_time_too_old');
    assert.equal(checkRecentAuth({ user, headers: {} }, opts).reason, 'no_auth_time');
    // A reauth token for the same user passes; one for another user does not.
    const token = issueReauthToken(user, { secret, issuer: config.auth.jwtIssuer, ttlSeconds: 300 });
    const real = { maxAgeSeconds: 300, secret, issuer: config.auth.jwtIssuer };
    assert.equal(checkRecentAuth({ user, headers: { 'x-reauth-token': token } }, real).method, 'reauth_token');
    assert.equal(checkRecentAuth({ user: { ...user, userId: 6 }, headers: { 'x-reauth-token': token } }, real).reason, 'reauth_token_subject_mismatch');
    const notReauth = jwt.sign({ userId: 5, purpose: 'session' }, secret, { issuer: config.auth.jwtIssuer });
    assert.equal(checkRecentAuth({ user, headers: { 'x-reauth-token': notReauth } }, real).reason, 'wrong_token_purpose');
    assert.equal(checkRecentAuth({ user, headers: { 'x-reauth-token': 'garbage' } }, real).reason, 'reauth_token_invalid');

    const app = express();
    const decisions = [];
    app.use((req, res, next) => { req.user = user; next(); });
    app.post('/danger', requireRecentAuth({ ...real, onDecision: (req, d) => decisions.push(d.ok) }), (req, res) => res.json({ done: true, via: req.stepUp.method }));
    const { server, base } = await listen(app);
    try {
        const r1 = await fetch(`${base}/danger`, { method: 'POST' });
        assert.equal(r1.status, 401);
        assert.equal((await r1.json()).error, 'step_up_required');
        const r2 = await fetch(`${base}/danger`, { method: 'POST', headers: { 'x-reauth-token': token } });
        assert.equal((await r2.json()).via, 'reauth_token');
        assert.deepEqual(decisions, [false, true]);
    } finally { server.close(); }
});

test('governance.approvals.twoPerson requires a second administrator before execution', async () => {
    const store = await new StateStore(tempDir()).init();
    const events = [];
    const queue = new ApprovalQueue({ store, onEvent: (e) => events.push(e.type) });
    const executed = [];
    queue.register('user.delete', async (params) => { executed.push(params.userId); return { deleted: params.userId }; });
    const alice = { userId: 1, role: 'admin' };
    const bob = { userId: 2, role: 'admin' };
    await assert.rejects(() => queue.request({ action: 'unknown', requestedBy: alice }), (e) => e.status === 400);
    const item = await queue.request({ action: 'user.delete', params: { userId: 42 }, requestedBy: alice, reason: 'offboarding' });
    assert.equal(item.status, 'pending');
    await assert.rejects(() => queue.execute(item.id, alice), (e) => e.status === 409);
    await assert.rejects(() => queue.approve(item.id, alice), (e) => e.status === 403);
    await assert.rejects(() => queue.approve(item.id, { userId: 3, role: 'user' }), (e) => e.status === 403);
    const approved = await queue.approve(item.id, bob);
    assert.equal(approved.status, 'approved');
    assert.equal(approved.approvedBy, '2');
    const done = await queue.execute(item.id, alice);
    assert.equal(done.status, 'executed');
    assert.deepEqual(done.result, { deleted: 42 });
    assert.deepEqual(executed, [42]);
    await assert.rejects(() => queue.execute(item.id, alice), (e) => e.status === 409);
    assert.deepEqual(events, ['approval.requested', 'approval.approved', 'approval.executed']);
    // Persistence and expiry.
    const reloaded = new ApprovalQueue({ store, ttlMs: -1 });
    const stale = await reloaded.request({ action: 'noop', requestedBy: bob }).catch(() => null);
    assert.equal(stale, null); // noop not registered on this queue
    reloaded.register('noop', async () => 1);
    const s = await reloaded.request({ action: 'noop', requestedBy: bob });
    const list = await reloaded.list();
    assert.equal(list.length, 2);
    assert.equal(list.find((i) => i.id === s.id).status, 'expired');
    const rejected = await queue.request({ action: 'user.delete', params: { userId: 1 }, requestedBy: bob });
    assert.equal((await queue.reject(rejected.id, alice, 'no')).status, 'rejected');
});
