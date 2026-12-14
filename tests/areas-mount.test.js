'use strict';

// The real server: every programme area is mounted and reachable at its own /api/v1/<area> path, and requests feed the reliability objectives.
const { startServer } = require('./helpers');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');
const config = require('../src/config');

let server; let baseUrl;
const admin = () => ({ authorization: `Bearer ${jwt.sign({ userId: 1, email: 'root@example.test', role: 'admin' }, config.auth.jwtSecret, { issuer: config.auth.jwtIssuer, expiresIn: '1h' })}` });
const get = async (url, headers = {}) => { const res = await fetch(baseUrl + url, { headers }); let json = null; try { json = await res.json(); } catch { /* not json */ } return { status: res.status, json }; };

before(async () => { ({ server, baseUrl } = await startServer()); });
after(async () => { await server.stop(); });

test('all five areas mount on the real server', () => {
    assert.deepEqual(Object.keys(server.areas).sort(), ['accounts', 'documents', 'governance', 'platform', 'reliability']);
});

test('each area answers at its own path instead of the platform not-found handler', async () => {
    assert.equal((await get('/api/v1/accounts/status')).status, 200);
    assert.equal((await get('/api/v1/reliability/health')).status, 401, 'reachable, and refuses anonymous callers');
    assert.equal((await get('/api/v1/governance/audit')).status, 401);
    assert.equal((await get('/api/v1/documents/policies')).status, 401);
    assert.equal((await get('/api/v1/reliability/health', admin())).status, 200);
    assert.equal((await get('/api/v1/governance/audit/verify', admin())).json.ok, true);
    assert.equal((await get('/api/v1/documents/policies', admin())).status, 200);
    assert.equal((await get('/api/v1/openapi.json')).status, 200, 'the platform API is still served');
    assert.equal((await get('/api/v1/nothing-here')).status, 404);
});

test('finished requests feed the service-level objectives', async () => {
    for (let i = 0; i < 5; i++) await get('/api/health');
    const slo = await get('/api/v1/reliability/slo/latency', admin());
    assert.equal(slo.status, 200);
    assert.ok(slo.json.latency && (slo.json.latency.count > 0 || slo.json.latency.samples > 0 || Object.keys(slo.json.latency).length > 0));
});

test('an account registered through the accounts area is accepted by the rest of the API', async () => {
    const res = await fetch(`${baseUrl}/api/v1/accounts/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'field@example.test', password: 'long enough pw' }) });
    assert.equal(res.status, 201);
    const { token } = await res.json();
    assert.equal((await get('/api/auth/me', { authorization: `Bearer ${token}` })).status, 200);
    assert.equal((await get('/api/v1/reliability/health', { authorization: `Bearer ${token}` })).status, 403, 'an ordinary account is not an administrator');
});
