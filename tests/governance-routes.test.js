'use strict';

// Governance HTTP surface: roles, the audit chain, breach clock, privacy requests, registers, acknowledgements, dry-run retention, SBOM and scanning.
const { tempDir } = require('./helpers');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const http = require('http');
const jwt = require('jsonwebtoken');
const config = require('../src/config');
const StateStore = require('../src/data/StateStore');

let server; let base; let area; let store;
const token = (role, id) => jwt.sign({ userId: id, email: `${role}${id}@example.test`, role }, config.auth.jwtSecret, { issuer: config.auth.jwtIssuer, expiresIn: '1h' });
const api = async (method, url, { body, role = 'admin', id = role === 'admin' ? 1 : role === 'auditor' ? 3 : 2, anonymous = false } = {}) => {
    const res = await fetch(base + url, { method, headers: { ...(anonymous ? {} : { authorization: `Bearer ${token(role, id)}` }), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const text = await res.text(); let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
    return { status: res.status, json, text };
};

before(async () => {
    const S = StateStore.StateStore || StateStore;
    store = await new S(tempDir('governance-routes-')).init();
    await store.set('customers', [{ id: 1, email: 'someone@example.test', updatedAt: '2019-01-01T00:00:00Z' }]);
    const app = express();
    area = require('../src/governance/routes').mount(app, { security: new (require('../src/security/SecurityService'))(), config, logger: { info() {}, warn() {}, error() {} }, store });
    app.use((req, res) => res.status(404).json({ error: 'Not found' }));
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${server.address().port}/api/v1/governance`;
});
after(async () => { await area.stop(); await new Promise((resolve) => server.close(resolve)); });

test('roles: anonymous refused, users cannot read registers, auditors read but cannot write', async () => {
    assert.equal((await api('GET', '/audit', { anonymous: true })).status, 401);
    assert.equal((await api('GET', '/audit', { role: 'user' })).status, 403);
    assert.equal((await api('GET', '/audit', { role: 'auditor' })).status, 200);
    assert.equal((await api('POST', '/breaches', { role: 'auditor', body: { title: 'x', severity: 'low' } })).status, 403);
    assert.equal((await api('GET', '/breaches', { role: 'user' })).status, 403);
});

test('a breach opens with a notification deadline, moves through its states and is audited', async () => {
    const bad = await api('POST', '/breaches', { body: { severity: 'high' } });
    assert.equal(bad.status, 400);
    const opened = await api('POST', '/breaches', { body: { title: 'Laptop lost', severity: 'high', affectedRecords: 12, detectedAt: '2026-12-01T00:00:00Z' } });
    assert.equal(opened.status, 201);
    const b = opened.json.breach;
    assert.equal(b.status, 'detected');
    assert.equal(b.notifyBy, '2026-12-04T00:00:00.000Z');
    const one = await api('GET', `/breaches/${b.id}`, { role: 'auditor' });
    assert.equal(one.json.breach.title, 'Laptop lost');
    assert.ok(one.json.timer);
    assert.equal((await api('POST', `/breaches/${b.id}/transition`, { body: { to: 'not-a-state' } })).status >= 400, true);
    const list = await api('GET', '/breaches', { role: 'auditor' });
    assert.equal(list.json.breaches.length, 1);
    assert.equal(list.json.dashboard.open, 1);
    const audit = await api('GET', '/audit?type=breach.*', { role: 'auditor' });
    assert.ok(audit.json.entries.some((e) => e.type === 'breach.opened' && e.target === b.id));
    assert.equal((await api('GET', '/breaches/unknown')).status, 404);
});

test('the audit chain verifies and detects tampering', async () => {
    const ok = await api('GET', '/audit/verify', { role: 'auditor' });
    assert.equal(ok.json.ok, true);
    assert.equal((await api('GET', '/audit/dashboard', { role: 'auditor' })).status, 200);
    area.audit.state.entries[0].actor = 'someone-else';
    const tampered = await api('GET', '/audit/verify', { role: 'auditor' });
    assert.equal(tampered.json.ok, false);
});

test('privacy requests: people ask about themselves, admins about anyone, with a deadline', async () => {
    const mine = await api('POST', '/privacy/requests', { role: 'user', id: 7, body: { type: 'access', subject: { email: 'someone@example.test' } } });
    assert.equal(mine.status, 201);
    assert.equal(mine.json.request.subject.email, 'user7@example.test', 'a user cannot open a request about somebody else');
    assert.equal(mine.json.request.identityVerified, false);
    const other = await api('POST', '/privacy/requests', { body: { type: 'deletion', subject: { email: 'someone@example.test' }, identityVerified: true } });
    assert.equal(other.json.request.subject.email, 'someone@example.test');
    assert.ok(other.json.request.dueAt);
    assert.equal((await api('POST', '/privacy/requests', { body: { type: 'nonsense' } })).status, 400);
    const list = await api('GET', '/privacy/requests', { role: 'auditor' });
    assert.equal(list.json.requests.length, 2);
    assert.equal(list.json.deadlines.open, 2);
    assert.equal((await api('GET', '/privacy/requests', { role: 'user' })).status, 403);
    // Deletion is deliberately not reachable over HTTP: the customer record is untouched.
    assert.equal((await api('POST', `/privacy/requests/${other.json.request.id}/delete`, { body: {} })).status, 404);
    assert.equal((await store.get('customers')).length, 1);
});

test('exceptions, findings and controls are recorded, listed and audited', async () => {
    const ex = await api('POST', '/exceptions', { body: { title: 'Legacy TLS on the test rig', control: 'NET-1', justification: 'vendor firmware', owner: 'ops', riskRating: 'low', expiresAt: new Date(Date.now() + 20 * 86400000).toISOString() } });
    assert.equal(ex.status, 201, ex.text);
    const exList = await api('GET', '/exceptions', { role: 'auditor' });
    assert.equal(exList.json.exceptions.length, 1);

    const f = await api('POST', '/findings', { body: { title: 'Verbose error page', engagement: '2026 annual test', severity: 'medium', description: 'stack trace shown' } });
    assert.equal(f.status, 201, f.text);
    const assigned = await api('POST', `/findings/${f.json.finding.id}/assign`, { body: { owner: 'dev' } });
    assert.equal(assigned.json.finding.status, 'in_progress');
    const fl = await api('GET', '/findings', { role: 'auditor' });
    assert.equal(fl.json.findings.length, 1);
    assert.ok(fl.json.summary);

    const c = await api('POST', '/controls', { body: { id: 'INT:BK-1', name: 'Backups are encrypted', framework: 'internal' } });
    assert.equal(c.status, 201, c.text);
    const cl = await api('GET', '/controls', { role: 'auditor' });
    assert.equal(cl.json.controls.length, 1);
    assert.equal(cl.json.unowned.length, 1);

    const audit = await api('GET', '/audit', { role: 'auditor' });
    const types = audit.json.entries.map((e) => e.type);
    for (const t of ['exception.proposed', 'finding.reported', 'finding.assigned', 'control.defined']) assert.ok(types.includes(t), `${t} audited`);
    assert.ok(!audit.text.includes('vendor firmware'), 'audit entries never hold request bodies');
});

test('training and policies: admins publish, each person acknowledges for themselves', async () => {
    const course = await api('POST', '/training/courses', { body: { name: 'Working at heights', renewDays: 365 } });
    assert.equal(course.status, 201);
    assert.equal((await api('POST', '/training/courses', { role: 'user', body: { name: 'x' } })).status, 403);
    assert.equal((await api('POST', `/training/courses/${course.json.course.id}/acknowledge`, { role: 'user', id: 9, body: {} })).status, 400);
    const ack = await api('POST', `/training/courses/${course.json.course.id}/acknowledge`, { role: 'user', id: 9, body: { attestation: 'I have read and understood the course.' } });
    assert.equal(ack.status, 201);
    assert.equal(ack.json.acknowledgement.userId, '9');
    assert.equal((await api('GET', '/training', { role: 'user', id: 9 })).json.mine[0].state, 'current');
    assert.equal((await api('GET', '/training', { role: 'user', id: 10 })).json.mine[0].state, 'outstanding');

    const pol = await api('POST', '/policies', { body: { name: 'Acceptable use', text: 'Use the system for work.' } });
    assert.equal(pol.status, 201);
    assert.equal((await api('POST', `/policies/${pol.json.policy.id}/accept`, { role: 'user', id: 9, body: { textHash: 'wrong' } })).status, 409);
    assert.equal((await api('POST', `/policies/${pol.json.policy.id}/accept`, { role: 'user', id: 9, body: {} })).status, 201);
    assert.equal((await api('GET', '/policies', { role: 'user', id: 9 })).json.mine[0].state, 'accepted');
});

test('retention is a dry run: it reports what would go and changes nothing', async () => {
    assert.equal((await api('POST', '/retention/simulate', { body: {} })).status, 400);
    const sim = await api('POST', '/retention/simulate', { body: { rules: [{ id: 'old-customers', dataset: 'customers', retainDays: 365, action: 'delete', dateField: 'updatedAt' }] } });
    assert.equal(sim.status, 200, sim.text);
    assert.equal(sim.json.enforced, false);
    assert.equal((await store.get('customers')).length, 1);
});

test('the bill of materials, secret scan and personal-data scan answer without leaking values', async () => {
    const sbom = await api('GET', '/sbom', { role: 'auditor' });
    assert.equal(sbom.status, 200);
    assert.ok(sbom.json.components > 10 && typeof sbom.json.licences.ok === 'boolean');
    const secret = 'AKIA' + 'ABCDEFGHIJKLMNOP';
    const scan = await api('POST', '/scan/secrets', { body: { text: `line one\naws_key = ${secret}\n` } });
    assert.equal(scan.json.clean, false);
    assert.ok(scan.json.findings.some((f) => f.type === 'aws_access_key'));
    assert.ok(!scan.text.includes(secret), 'the matched secret is not echoed back');
    assert.equal((await api('POST', '/scan/secrets', { body: {} })).status, 400);
    const pd = await api('POST', '/scan/personal-data', { body: { data: { name: 'Jo', email: 'jo@example.test', note: 'ok' } } });
    assert.equal(pd.status, 200);
    assert.ok(!JSON.stringify(pd.json.masked).includes('jo@example.test'));
});
