'use strict';

const { tempDir } = require('./helpers');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const http = require('http');
const jwt = require('jsonwebtoken');

const SecurityService = require('../src/security/SecurityService');
const StateStore = require('../src/data/StateStore');
const config = require('../src/config');
const logger = require('../src/logger');
const { mount } = require('../src/platform/routes');

let server; let base; let handle; let store;
const adminJwt = () => jwt.sign({ userId: 1, email: 'admin@example.test', role: 'admin' }, config.auth.jwtSecret, { issuer: config.auth.jwtIssuer, expiresIn: '1h' });
const userJwt = () => jwt.sign({ userId: 2, email: 'user@example.test', role: 'user' }, config.auth.jwtSecret, { issuer: config.auth.jwtIssuer, expiresIn: '1h' });
const api = async (path, { method = 'GET', token = null, body, headers = {} } = {}) => {
    const h = { ...headers }; if (token) h.authorization = `Bearer ${token}`; if (body !== undefined) h['content-type'] = 'application/json';
    const res = await fetch(`${base}/api/v1${path}`, { method, headers: h, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) });
    const text = await res.text(); let json = null; try { json = text ? JSON.parse(text) : null; } catch { json = null; }
    return { status: res.status, headers: res.headers, json, text };
};

before(async () => {
    const app = express();
    store = new StateStore(tempDir('platform-')); await store.init();
    handle = mount(app, { security: new SecurityService(), store, config, logger }, { startWorkers: false });
    await handle.ready;
    server = http.createServer(app); await new Promise((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { await handle.stop(); server.close(); });

test('platform.openapi: the OpenAPI 3 document is generated from the route registry with scopes, error schema and deprecations', async () => {
    const { status, json } = await api('/openapi.json');
    assert.equal(status, 200);
    assert.equal(json.openapi, '3.0.3');
    assert.ok(json.paths['/projects'].get && json.paths['/projects'].post && json.paths['/projects/{id}'].patch);
    assert.deepEqual(json.paths['/projects'].post['x-scopes'], ['projects:write']);
    assert.equal(json.paths['/projects'].post['x-idempotency-key'], true);
    assert.ok(json.components.schemas.Error.properties.error.properties.requestId);
    assert.equal(json.paths['/legacy/projects'].get.deprecated, true);
    assert.equal(json['x-deprecations'][0].successorPath, '/api/v1/projects');
    assert.equal(json.components.securitySchemes.bearerAuth.scheme, 'bearer');
    assert.ok(handle.registry.routes.length > 50);
});

test('platform.docs: the interactive docs page is served as HTML and points at the spec', async () => {
    const res = await fetch(`${base}/api/v1/docs`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /text\/html/);
    const html = await res.text();
    assert.ok(html.includes('/api/v1/openapi.json') && html.includes('Send request') && html.includes('<title>'));
});

test('platform.correlation: X-Request-Id / X-Correlation-Id are echoed back and minted when absent', async () => {
    const given = await api('/status', { headers: { 'X-Correlation-Id': 'corr-123' } });
    assert.equal(given.headers.get('x-correlation-id'), 'corr-123');
    assert.equal(given.headers.get('x-request-id'), 'corr-123');
    assert.equal(given.json.requestId, 'corr-123');
    const viaRequestId = await api('/status', { headers: { 'X-Request-Id': 'req-9' } });
    assert.equal(viaRequestId.json.requestId, 'req-9');
    const minted = await api('/status');
    assert.match(minted.headers.get('x-request-id'), /^[0-9a-f-]{36}$/);
    const bad = await api('/status', { headers: { 'X-Request-Id': 'not valid!! <script>' } });
    assert.match(bad.headers.get('x-request-id'), /^[0-9a-f-]{36}$/);
});

test('platform.errors: one envelope { error: { code, message, details, requestId } } for 404, 401, 403, 422 and invalid JSON', async () => {
    const nf = await api('/nope', { headers: { 'X-Request-Id': 'r1' } });
    assert.equal(nf.status, 404);
    assert.deepEqual(Object.keys(nf.json.error).sort(), ['code', 'details', 'message', 'requestId']);
    assert.equal(nf.json.error.code, 'not_found'); assert.equal(nf.json.error.requestId, 'r1');
    const unauth = await api('/projects'); assert.equal(unauth.status, 401); assert.equal(unauth.json.error.code, 'unauthorized');
    const forbidden = await api('/integrations/tokens', { method: 'POST', token: userJwt(), body: { name: 'x', scopes: ['projects:read'] } });
    assert.equal(forbidden.status, 403); assert.equal(forbidden.json.error.code, 'forbidden'); assert.deepEqual(forbidden.json.error.details.missing, ['integrations:manage']);
    const invalid = await api('/projects', { method: 'POST', token: adminJwt(), body: { systemKw: 'lots' } });
    assert.equal(invalid.status, 422); assert.equal(invalid.json.error.code, 'validation_failed'); assert.ok(invalid.json.error.details.name && invalid.json.error.details.systemKw);
    const badJson = await api('/projects', { method: 'POST', token: adminJwt(), body: '{not json' });
    assert.equal(badJson.status, 400); assert.equal(badJson.json.error.code, 'invalid_json');
});

let tokenPlain; let tokenId; let sandboxToken;
test('platform.tokens: scoped tokens are created once in plaintext, stored hashed, listed without secrets and enforce scopes', async () => {
    const created = await api('/integrations/tokens', { method: 'POST', token: adminJwt(), body: { name: 'Zapier', scopes: ['projects:write', 'webhooks:write', 'usage:read', 'operations:read', 'imports:write', 'telemetry:write'] } });
    assert.equal(created.status, 201);
    tokenPlain = created.json.token; tokenId = created.json.id;
    assert.match(tokenPlain, /^sf_live_tok_[0-9a-f]+\.[0-9a-f]{48}$/);
    const raw = handle.services.store.get('tokens', tokenId);
    assert.ok(raw.hash && !JSON.stringify(raw).includes(tokenPlain.split('.')[1]));
    const list = await api('/integrations/tokens', { token: adminJwt() });
    assert.equal(list.json.length, 1); assert.equal(list.json[0].token, undefined); assert.equal(list.json[0].rotationDue, false);
    const me = await api('/me', { token: tokenPlain });
    assert.equal(me.json.kind, 'token'); assert.equal(me.json.namespace, 'live');
    const noScope = await api('/integrations/tokens', { token: tokenPlain });
    assert.equal(noScope.status, 403);
    const unknownScope = await api('/integrations/tokens', { method: 'POST', token: adminJwt(), body: { name: 'bad', scopes: ['everything'] } });
    assert.equal(unknownScope.status, 422);
    const sb = await api('/integrations/tokens', { method: 'POST', token: adminJwt(), body: { name: 'Sandbox app', scopes: ['projects:write', 'webhooks:write'], sandbox: true } });
    sandboxToken = sb.json.token; assert.match(sandboxToken, /^sf_sandbox_/);
});

test('platform.tokens.rotate: rotation issues a new secret and keeps the old one working only during the grace period', async () => {
    const rotated = await api(`/integrations/tokens/${tokenId}/rotate`, { method: 'POST', token: adminJwt(), body: { graceSeconds: 60 } });
    assert.equal(rotated.status, 200);
    const fresh = rotated.json.token; assert.notEqual(fresh, tokenPlain); assert.ok(rotated.json.grace.until);
    const old = await api('/me', { token: tokenPlain }); assert.equal(old.status, 200); assert.equal(old.headers.get('x-solarflow-token-rotation'), 'grace-period');
    assert.equal((await api('/me', { token: fresh })).status, 200);
    handle.services.store.get('tokens', tokenId).previous.graceUntil = new Date(Date.now() - 1000).toISOString();
    assert.equal((await api('/me', { token: tokenPlain })).status, 401);
    tokenPlain = fresh;
    const revokeTarget = await api('/integrations/tokens', { method: 'POST', token: adminJwt(), body: { name: 'temp', scopes: ['projects:read'] } });
    const revoked = await api(`/integrations/tokens/${revokeTarget.json.id}`, { method: 'DELETE', token: adminJwt() });
    assert.ok(revoked.json.revokedAt);
    const after = await api('/me', { token: revokeTarget.json.token }); assert.equal(after.status, 401); assert.equal(after.json.error.code, 'token_revoked');
});

test('platform.rateLimit: per-token limits return X-RateLimit headers and 429 with Retry-After', async () => {
    const limited = await api('/integrations/tokens', { method: 'POST', token: adminJwt(), body: { name: 'tiny', scopes: ['projects:read'], rateLimitPerMin: 2 } });
    const t = limited.json.token;
    const a = await api('/projects', { token: t }); assert.equal(a.status, 200); assert.equal(a.headers.get('x-ratelimit-limit'), '2'); assert.equal(a.headers.get('x-ratelimit-remaining'), '1');
    await api('/projects', { token: t });
    const c = await api('/projects', { token: t });
    assert.equal(c.status, 429); assert.equal(c.json.error.code, 'rate_limited'); assert.ok(Number(c.headers.get('retry-after')) >= 1);
});

let projectId; let etag;
test('platform.projects.crud: create returns 201 + ETag + Location, get honours If-None-Match, update needs If-Match (428/412)', async () => {
    const created = await api('/projects', { method: 'POST', token: tokenPlain, body: { name: 'Smith residence', systemKw: 6.6, postcode: '2000', customerEmail: 'Smith@Example.com' } });
    assert.equal(created.status, 201); projectId = created.json.id; etag = created.headers.get('etag');
    assert.equal(created.headers.get('location'), `/api/v1/projects/${projectId}`); assert.equal(created.json.status, 'lead'); assert.equal(created.json.customerEmail, 'smith@example.com');
    const got = await api(`/projects/${projectId}`, { token: tokenPlain }); assert.equal(got.headers.get('etag'), etag);
    const notModified = await api(`/projects/${projectId}`, { token: tokenPlain, headers: { 'If-None-Match': etag } }); assert.equal(notModified.status, 304);
    const missing = await api(`/projects/${projectId}`, { method: 'PATCH', token: tokenPlain, body: { status: 'quoted' } }); assert.equal(missing.status, 428);
    const stale = await api(`/projects/${projectId}`, { method: 'PATCH', token: tokenPlain, body: { status: 'quoted' }, headers: { 'If-Match': '"stale"' } });
    assert.equal(stale.status, 412); assert.equal(stale.json.error.code, 'precondition_failed'); assert.equal(stale.json.error.details.currentEtag, etag);
    const ok = await api(`/projects/${projectId}`, { method: 'PATCH', token: tokenPlain, body: { status: 'quoted' }, headers: { 'If-Match': etag } });
    assert.equal(ok.status, 200); assert.equal(ok.json.status, 'quoted'); assert.notEqual(ok.headers.get('etag'), etag); etag = ok.headers.get('etag');
    const again = await api(`/projects/${projectId}`, { method: 'PATCH', token: tokenPlain, body: { status: 'approved' }, headers: { 'If-Match': '"old", ' + etag } }); assert.equal(again.status, 200);
    const badEnum = await api(`/projects/${projectId}`, { method: 'PATCH', token: tokenPlain, body: { status: 'flying' }, headers: { 'If-Match': '*' } }); assert.equal(badEnum.status, 422);
});

test('platform.pagination: opaque cursors walk the whole list in order and are bound to their query', async () => {
    for (let i = 0; i < 7; i++) await api('/projects', { method: 'POST', token: tokenPlain, body: { name: `P${i}`, status: i % 2 ? 'quoted' : 'lead' } });
    const seen = []; let cursor = null; let pages = 0;
    do { const page = await api(`/projects?limit=3${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`, { token: tokenPlain }); assert.equal(page.status, 200); seen.push(...page.json.data.map((p) => p.id)); cursor = page.json.nextCursor; pages++; assert.equal(page.json.hasMore, Boolean(cursor)); } while (cursor);
    assert.equal(pages, 3); assert.equal(new Set(seen).size, 8); assert.equal(seen.length, 8);
    const first = await api('/projects?limit=2', { token: tokenPlain });
    const wrongQuery = await api(`/projects?limit=2&status=quoted&cursor=${encodeURIComponent(first.json.nextCursor)}`, { token: tokenPlain });
    assert.equal(wrongQuery.status, 400); assert.equal(wrongQuery.json.error.code, 'bad_request');
    const tampered = await api(`/projects?limit=2&cursor=${encodeURIComponent(first.json.nextCursor.slice(0, -4) + 'AAAA')}`, { token: tokenPlain });
    assert.equal(tampered.status, 400);
    const capped = await api('/projects?limit=9999', { token: tokenPlain }); assert.equal(capped.json.data.length, 8);
});

test('platform.idempotency: the same key replays the stored response, a different body conflicts, keys are per principal', async () => {
    const key = 'idem-abc';
    const first = await api('/projects', { method: 'POST', token: tokenPlain, body: { name: 'Idem' }, headers: { 'Idempotency-Key': key } });
    const replay = await api('/projects', { method: 'POST', token: tokenPlain, body: { name: 'Idem' }, headers: { 'Idempotency-Key': key } });
    assert.equal(replay.status, 201); assert.equal(replay.json.id, first.json.id); assert.equal(replay.headers.get('idempotent-replayed'), 'true'); assert.equal(replay.headers.get('etag'), first.headers.get('etag'));
    const conflict = await api('/projects', { method: 'POST', token: tokenPlain, body: { name: 'Different' }, headers: { 'Idempotency-Key': key } });
    assert.equal(conflict.status, 409); assert.equal(conflict.json.error.code, 'conflict'); assert.equal(conflict.json.error.details.code, 'idempotency_key_reused');
    const other = await api('/projects', { method: 'POST', token: adminJwt(), body: { name: 'Idem' }, headers: { 'Idempotency-Key': key } });
    assert.equal(other.status, 201); assert.notEqual(other.json.id, first.json.id);
    assert.equal((await api('/projects', { token: tokenPlain })).json.total, 10);
});

test('platform.bulk: per-item results with 207, failures do not abort the batch unless atomic', async () => {
    const res = await api('/projects/bulk', { method: 'POST', token: tokenPlain, body: { operations: [{ op: 'create', data: { name: 'B1' } }, { op: 'update', id: 'prj_missing', data: { name: 'x' } }, { op: 'create', data: { systemKw: -1 } }, { op: 'update', id: projectId, data: { address: '1 Test St' } }, { op: 'delete', id: projectId }] } });
    assert.equal(res.status, 207);
    assert.deepEqual(res.json.summary, { total: 5, succeeded: 3, failed: 2, atomic: false });
    assert.equal(res.json.results[1].status, 404); assert.equal(res.json.results[2].error.code, 'validation_failed'); assert.equal(res.json.results[4].result.deleted, true);
    assert.equal((await api(`/projects/${projectId}`, { token: tokenPlain })).status, 404);
    const before = (await api('/projects', { token: tokenPlain })).json.total;
    const atomic = await api('/projects/bulk', { method: 'POST', token: tokenPlain, body: { atomic: true, operations: [{ op: 'create', data: { name: 'A1' } }, { op: 'create', data: {} }, { op: 'create', data: { name: 'A3' } }] } });
    assert.equal(atomic.json.summary.succeeded, 0); assert.equal(atomic.json.results[0].error.code, 'rolled_back'); assert.equal(atomic.json.results[2].error.code, 'not_attempted');
    assert.equal((await api('/projects', { token: tokenPlain })).json.total, before);
    const tooMany = await api('/projects/bulk', { method: 'POST', token: tokenPlain, body: { operations: Array.from({ length: 101 }, () => ({ op: 'create', data: { name: 'x' } })) } });
    assert.equal(tooMany.status, 422);
});

test('platform.operations: async export returns 202 + Location and is polled at /operations/:id until it succeeds', async () => {
    const started = await api('/projects/export', { method: 'POST', token: tokenPlain, body: { format: 'csv', fields: ['id', 'name', 'status'] } });
    assert.equal(started.status, 202); assert.equal(started.json.status, 'queued'); assert.equal(started.headers.get('location'), `/api/v1/operations/${started.json.id}`);
    let op; for (let i = 0; i < 50; i++) { op = await api(`/operations/${started.json.id}`, { token: tokenPlain }); if (op.json.status === 'succeeded') break; assert.equal(op.headers.get('retry-after'), '1'); await new Promise((r) => setTimeout(r, 5)); }
    assert.equal(op.json.status, 'succeeded'); assert.equal(op.headers.get('retry-after'), null);
    assert.equal(op.json.result.count, 10); assert.ok(op.json.result.body.startsWith('id,name,status\r\n'));
    assert.deepEqual(op.json.progress, { done: 10, total: 10 });
    const list = await api('/operations', { token: tokenPlain }); assert.equal(list.json.data.length, 1);
    const cancelDone = await api(`/operations/${started.json.id}/cancel`, { method: 'POST', token: tokenPlain }); assert.equal(cancelDone.status, 409);
    assert.equal((await api('/operations/op_nope', { token: tokenPlain })).status, 404);
});

test('platform.deprecation: deprecated routes carry Deprecation, Sunset and Link headers; routes past sunset answer 410', async () => {
    // The deprecation table is data: re-date the built-in entry relative to now so the test never depends on the calendar.
    const deprecatedAt = new Date(Date.now() - 86400000); deprecatedAt.setUTCMilliseconds(0);
    handle.registry.deprecate({ routeId: 'projects.legacyList', deprecatedAt, successor: 'projects.list', reason: 'test' });
    const legacy = await api('/legacy/projects', { token: tokenPlain });
    assert.equal(legacy.status, 200); assert.ok(Array.isArray(legacy.json.items));
    assert.equal(legacy.headers.get('deprecation'), `@${Math.floor(deprecatedAt.getTime() / 1000)}`);
    assert.equal(legacy.headers.get('sunset'), new Date(deprecatedAt.getTime() + 180 * 86400000).toUTCString());
    assert.equal(legacy.headers.get('link'), '</api/v1/projects>; rel="successor-version"');
    const policy = await api('/policies', { method: 'PUT', token: adminJwt(), body: { 'api.deprecationNoticeDays': 0.5 } });
    assert.equal(policy.json['api.deprecationNoticeDays'], 0.5);
    const sunset = await api('/legacy/projects', { token: tokenPlain });
    assert.equal(sunset.status, 410); assert.equal(sunset.json.error.code, 'sunset'); assert.equal(sunset.json.error.details.successor, '/api/v1/projects'); assert.ok(sunset.headers.get('sunset'));
    const table = await api('/deprecations'); assert.equal(table.json.deprecations[0].noticeDays, 0.5);
    await api('/policies', { method: 'PUT', token: adminJwt(), body: { 'api.deprecationNoticeDays': 180 } });
    const compat = await api('/compatibility'); assert.equal(compat.json.currentVersion, 'v1'); assert.ok(compat.json.policy.headers.Sunset);
    assert.equal((await api('/policies', { method: 'PUT', token: adminJwt(), body: { 'api.unknown': 1 } })).status, 422);
});

test('platform.usage: counts per token/route/day feed the usage endpoint and dashboard; tokens only see their own usage', async () => {
    const own = await api('/usage?groupBy=route', { token: tokenPlain });
    assert.equal(own.status, 200); assert.equal(own.json.principal, tokenId);
    const list = own.json.series.find((r) => r.key === 'projects.list'); assert.ok(list && list.count >= 5);
    const admin = await api('/usage?groupBy=token', { token: adminJwt() });
    assert.ok(admin.json.series.some((r) => r.key === tokenId) && admin.json.series.some((r) => r.key === 'user_1'));
    const byDay = await api(`/usage?groupBy=day&principal=${tokenId}`, { token: adminJwt() });
    assert.equal(byDay.json.series.length, 1); assert.equal(byDay.json.series[0].key, new Date().toISOString().slice(0, 10)); assert.ok(byDay.json.series[0].errors >= 3);
    const dash = await api('/usage/dashboard', { token: adminJwt() });
    assert.ok(dash.json.totals.requests > 20 && dash.json.byRoute.length && dash.json.byDay.length === 1 && dash.json.tokens.length >= 3);
    const persisted = await store.get('platform'); assert.ok(persisted.usage.length >= 5);
});

test('platform.sandbox: sandbox tokens see a separate namespace, users opt in with X-SolarFlow-Environment', async () => {
    const live = await api('/projects', { token: tokenPlain }); assert.ok(live.json.total > 0);
    const sb = await api('/projects', { token: sandboxToken }); assert.equal(sb.json.total, 0); assert.equal(sb.headers.get('x-solarflow-environment'), 'sandbox');
    const created = await api('/projects', { method: 'POST', token: sandboxToken, body: { name: 'Sandbox only' } }); assert.equal(created.status, 201);
    assert.equal((await api(`/projects/${created.json.id}`, { token: tokenPlain })).status, 404);
    const userSb = await api('/projects', { token: adminJwt(), headers: { 'X-SolarFlow-Environment': 'sandbox' } }); assert.equal(userSb.json.total, 1);
    const wrongEnv = await api('/me', { token: sandboxToken.replace('sf_sandbox_', 'sf_live_') }); assert.equal(wrongEnv.status, 401);
});

test('platform.persistence: the platform document survives a remount from the same StateStore', async () => {
    await handle.services.store.save();
    const app2 = express(); const h2 = mount(app2, { security: new SecurityService(), store, config, logger }, { startWorkers: false }); await h2.ready;
    assert.equal(h2.services.credentials.list().length, handle.services.credentials.list().length);
    assert.ok(h2.services.store.col('records').length > 0);
    await h2.stop();
});
