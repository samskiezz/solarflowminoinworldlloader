'use strict';

// Reliability HTTP surface: admin-only, objectives, config and secret readiness without values, encrypted backups, drills, runbooks, recovery objectives.
const { tempDir } = require('./helpers');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const jwt = require('jsonwebtoken');
const config = require('../src/config');

let server; let base; let area; let dataDir; const env = {};
const KEY = 'a'.repeat(64);
const token = (role) => jwt.sign({ userId: role === 'admin' ? 1 : 2, email: `${role}@example.test`, role }, config.auth.jwtSecret, { issuer: config.auth.jwtIssuer, expiresIn: '1h' });
const api = async (method, url, { body, role = 'admin', anonymous = false } = {}) => {
    const res = await fetch(base + url, { method, headers: { ...(anonymous ? {} : { authorization: `Bearer ${token(role)}` }), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const text = await res.text(); let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
    return { status: res.status, json, text };
};

before(async () => {
    dataDir = tempDir('reliability-routes-');
    fs.mkdirSync(path.join(dataDir, 'state'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'state', 'jobs.json'), JSON.stringify({ jobs: [{ id: 'J1' }] }));
    const mem = new Map();
    const store = { async get(k) { return mem.has(k) ? JSON.parse(mem.get(k)) : null; }, async set(k, v) { mem.set(k, JSON.stringify(v)); return v; } };
    const app = express();
    area = require('../src/reliability/routes').mount(app, { security: new (require('../src/security/SecurityService'))(), config: { ...config, dataDir }, logger: { info() {}, warn() {}, error() {} }, store }, { env });
    app.use((req, res) => res.status(404).json({ error: 'Not found' }));
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${server.address().port}/api/v1/reliability`;
});
after(async () => { area.stop(); await new Promise((resolve) => server.close(resolve)); });

test('every reliability route needs an administrator', async () => {
    assert.equal((await api('GET', '/health', { anonymous: true })).status, 401);
    assert.equal((await api('GET', '/health', { role: 'user' })).status, 403);
    assert.equal((await api('POST', '/backups', { role: 'user', body: {} })).status, 403);
    assert.equal((await api('GET', '/health')).status, 200);
});

test('objectives follow observed requests and resources report alerts', async () => {
    for (let i = 0; i < 40; i++) area.observe({}, { statusCode: 200 }, 20 + i);
    area.observe({}, { statusCode: 503 }, 900);
    const slo = await api('GET', '/slo');
    assert.equal(slo.status, 200);
    assert.ok(Array.isArray(slo.json.objectives) && slo.json.objectives.length >= 1);
    const lat = await api('GET', '/slo/latency');
    assert.equal(lat.json.service, 'api');
    assert.ok(lat.json.latency);
    const res = await api('GET', '/resources');
    assert.ok(res.json.sample && Array.isArray(res.json.alerts));
    const storage = await api('GET', '/storage');
    assert.equal(storage.status, 200);
    assert.ok(storage.json.samples >= 1);
});

test('configuration and secret readiness never return a secret value', async () => {
    env.BACKUP_ENCRYPTION_KEY = KEY;
    const r = await api('GET', '/config');
    assert.equal(r.status, 200);
    assert.ok(Array.isArray(r.json.errors) && typeof r.json.secrets.ready === 'boolean');
    assert.ok(r.json.secrets.present.includes('BACKUP_ENCRYPTION_KEY'));
    assert.ok(!r.text.includes(KEY), 'the key value must not appear in the response');
    assert.ok(!r.text.includes(config.auth.jwtSecret), 'the JWT secret must not appear in the response');
    delete env.BACKUP_ENCRYPTION_KEY;
});

test('backups refuse to run unencrypted, then create, list, verify and drill with the key', async () => {
    const refused = await api('POST', '/backups', { body: { label: 'no key' } });
    assert.equal(refused.status, 409);
    assert.match(refused.json.error, /BACKUP_ENCRYPTION_KEY/);
    assert.equal((await api('GET', '/backups')).json.keyConfigured, false);

    env.BACKUP_ENCRYPTION_KEY = KEY;
    const made = await api('POST', '/backups', { body: { label: 'first' } });
    assert.equal(made.status, 201);
    assert.equal(made.json.backup.encrypted, true);
    assert.ok(made.json.backup.totalFiles >= 1);
    assert.ok(!made.text.includes(KEY));
    const archive = fs.readFileSync(path.join(dataDir, 'backups', 'encrypted', made.json.backup.archive));
    assert.ok(!archive.includes(Buffer.from('"J1"')), 'the archive on disk must not contain plaintext data');

    fs.writeFileSync(path.join(dataDir, 'state', 'more.json'), '{"x":1}');
    const inc = await api('POST', '/backups', { body: { label: 'second', incremental: true } });
    assert.equal(inc.json.backup.type, 'incremental');
    assert.equal(inc.json.backup.baseId, made.json.backup.id);

    const list = await api('GET', '/backups');
    assert.equal(list.json.backups.length, 2);
    assert.equal(list.json.keyConfigured, true);

    const verify = await api('POST', `/backups/${made.json.backup.id}/verify`);
    assert.equal(verify.json.ok, true);
    assert.equal(verify.json.integrity, 'ok');
    assert.equal((await api('POST', '/backups/nope/verify')).status, 404);

    const drill = await api('POST', '/backups/drill', { body: {} });
    assert.equal(drill.status, 200);
    assert.equal(drill.json.drill.ok, true);
    assert.equal(drill.json.drill.chain.length, 2);
});

test('runbooks record tests and the recovery report uses backups and drills', async () => {
    const books = await api('GET', '/runbooks');
    assert.ok(books.json.runbooks.length >= 1);
    const id = books.json.runbooks[0].id;
    assert.equal((await api('POST', `/runbooks/${id}/tests`, { body: {} })).status, 400);
    const tested = await api('POST', `/runbooks/${id}/tests`, { body: { durationMinutes: 42, notes: 'tabletop' } });
    assert.equal(tested.status, 201);
    assert.equal(tested.json.runbook.lastTestDurationMinutes, 42);
    assert.equal((await api('POST', '/runbooks/missing/tests', { body: { durationMinutes: 1 } })).status, 404);
    const recovery = await api('GET', '/recovery');
    assert.equal(recovery.status, 200);
    assert.ok(Array.isArray(recovery.json.services) && recovery.json.services.length >= 1);
});

test('jobs and the error index are readable; failures are indexed without leaking internals', async () => {
    const jobs = await api('GET', '/jobs');
    assert.equal(jobs.status, 200);
    assert.ok(jobs.json.stats && Array.isArray(jobs.json.jobs));
    const errs = await api('GET', '/errors');
    assert.equal(errs.status, 200);
    assert.ok(Array.isArray(errs.json.recent));
    assert.ok(errs.json.recent.some((e) => /not found|BACKUP_ENCRYPTION_KEY|durationMinutes/.test(e.message || '')));
});
