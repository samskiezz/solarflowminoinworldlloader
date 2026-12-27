'use strict';

// The reliability pieces that act on the whole server: probes and the dependency summary, request tracing,
// draining on shutdown, the backup timer, and duplicate detection with its review queue.
const { tempDir, startServer } = require('./helpers');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const http = require('http');
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const config = require('../src/config');

const admin = () => jwt.sign({ userId: 1, email: 'root@example.test', role: 'admin' }, config.auth.jwtSecret, { issuer: config.auth.jwtIssuer, expiresIn: '1h' });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The area on its own port, with the same first-in-line middleware the server gives it. */
async function mounted({ env = {}, options = {}, deps = {}, routes = null } = {}) {
    const dataDir = tempDir('reliability-more-');
    fs.mkdirSync(path.join(dataDir, 'state'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'state', 'jobs.json'), JSON.stringify({ jobs: [{ id: 'J1' }] }));
    const mem = new Map();
    const store = { async get(k) { return mem.has(k) ? JSON.parse(mem.get(k)) : null; }, async set(k, v) { mem.set(k, JSON.stringify(v)); return v; } };
    const app = express(); let area = null;
    app.use((req, res, next) => (area ? area.middleware(req, res, next) : next()));
    if (routes) routes(app, () => area);
    area = require('../src/reliability/routes').mount(app, { security: new (require('../src/security/SecurityService'))(), config: { ...config, dataDir }, logger: { info() {}, warn() {}, error() {} }, store, ...deps }, { env, ...options });
    app.use((req, res) => res.status(404).json({ error: 'Not found' }));
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const api = async (method, url, { body, token = admin(), headers = {} } = {}) => {
        const res = await fetch(origin + (url.startsWith('/api') || url === '/live' || url.startsWith('/slow') || url.startsWith('/boom') ? url : `/api/v1/reliability${url}`), { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
        const text = await res.text(); let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
        return { status: res.status, json, text, headers: res.headers };
    };
    return { area, api, dataDir, close: async () => { await area.stop(); await new Promise((resolve) => server.close(resolve)); } };
}

test('reliability.routes.probes liveness and readiness answer anyone without detail; the dependency summary needs an administrator', async () => {
    const site = await mounted({ env: {} });
    try {
        const live = await site.api('GET', '/live', { token: null });
        assert.equal(live.status, 200); assert.equal(live.json.alive, true); assert.equal(live.json.phase, 'running');
        assert.ok(!('pid' in live.json) && !('rssBytes' in live.json), 'no process detail for anonymous callers');
        assert.equal((await site.api('GET', '/api/v1/reliability/live', { token: null })).status, 200);
        const ready = await site.api('GET', '/ready', { token: null });
        assert.equal(ready.status, 200); assert.deepEqual(ready.json, { ready: true, reason: null, phase: 'running' });
        assert.equal((await site.api('GET', '/dependencies', { token: null })).status, 401);
        const summary = await site.api('GET', '/dependencies');
        assert.equal(summary.status, 200, summary.text);
        const by = Object.fromEntries(summary.json.dependencies.map((d) => [d.name, d]));
        assert.equal(by['data folder'].status, 'ok'); assert.equal(by['data folder'].critical, true);
        assert.equal(by.database.status, 'disabled'); assert.equal(by.backups.status, 'disabled'); assert.equal(by.mail.status, 'disabled');
        assert.ok(by.database.latencyMs >= 0);
    } finally { await site.close(); }
});

test('reliability.routes.probes readiness fails while a critical dependency is down and recovers with it', async () => {
    const db = { up: false, isConfigured: () => true, isReady() { return this.up; }, lastError: new Error('connect ECONNREFUSED') };
    const site = await mounted({ deps: { db } });
    try {
        const down = await site.api('GET', '/ready', { token: null });
        assert.equal(down.status, 503); assert.match(down.json.reason, /critical dependency down: database/);
        assert.equal((await site.api('GET', '/live', { token: null })).status, 200, 'the process itself is still alive');
        const summary = await site.api('GET', '/dependencies');
        assert.equal(summary.status, 503); assert.match(summary.json.dependencies.find((d) => d.name === 'database').detail, /ECONNREFUSED/);
        db.up = true;
        assert.equal((await site.api('GET', '/ready', { token: null })).status, 200);
    } finally { await site.close(); }
});

test('reliability.routes.tracing continues a caller\'s trace, starts one when there is none, and files errors under it', async () => {
    const site = await mounted({ routes: (app, area) => app.get('/boom', (req, res) => { area().recordError(Object.assign(new Error('inverter feed unavailable'), { status: 502 }), req); res.status(502).json({ error: 'bad gateway', trace: req.trace.traceId }); }) });
    try {
        const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
        const continued = await site.api('GET', '/live', { token: null, headers: { traceparent: `00-${traceId}-00f067aa0ba902b7-01` } });
        const echoed = /^00-([0-9a-f]{32})-([0-9a-f]{16})-01$/.exec(continued.headers.get('traceparent'));
        assert.ok(echoed, continued.headers.get('traceparent'));
        assert.equal(echoed[1], traceId, 'the same trace'); assert.notEqual(echoed[2], '00f067aa0ba902b7', 'a new span for this hop');
        assert.equal(continued.headers.get('x-trace-id'), traceId);
        const fresh = await site.api('GET', '/live', { token: null, headers: { traceparent: 'not-a-traceparent' } });
        assert.match(fresh.headers.get('x-trace-id'), /^[0-9a-f]{32}$/); assert.notEqual(fresh.headers.get('x-trace-id'), traceId);
        const failed = await site.api('GET', '/boom', { headers: { traceparent: `00-${traceId}-00f067aa0ba902b7-01` } });
        assert.equal(failed.status, 502); assert.equal(failed.json.trace, traceId);
        const found = await site.api('GET', `/errors/trace/${traceId}`);
        assert.equal(found.json.errors.length, 1);
        assert.equal(found.json.errors[0].message, 'inverter feed unavailable'); assert.equal(found.json.errors[0].path, '/boom');
        assert.equal((await site.api('GET', `/errors/trace/${'0'.repeat(32)}`)).json.errors.length, 0);
    } finally { await site.close(); }
});

test('reliability.routes.gracefulShutdown lets the request in flight finish, refuses new ones while draining, then stops', async () => {
    let release; const gate = new Promise((resolve) => { release = resolve; });
    const site = await mounted({ options: { drainTimeoutMs: 3000 }, routes: (app) => app.get('/slow', (req, res) => { gate.then(() => res.json({ finished: true })); }) });
    const slow = site.api('GET', '/slow', { token: null });
    await sleep(60);
    const stopping = site.area.stop();
    await sleep(60);
    const refused = await site.api('GET', '/live', { token: null });
    assert.equal(refused.status, 503); assert.equal(refused.headers.get('retry-after'), '2');
    assert.equal(site.area.lifecycle.liveness().phase, 'draining');
    release();
    assert.deepEqual((await slow).json, { finished: true }, 'the request that was already running completes');
    const report = await stopping;
    assert.equal(report.drained, true); assert.equal(report.forced, false); assert.equal(report.inFlightAtStart, 1);
    assert.equal(site.area.lifecycle.liveness().phase, 'stopped');
    await site.close();
});

test('reliability.routes.backupTimer takes a backup by itself when one is due, not on every restart, and only with a key', async () => {
    const KEY = 'b'.repeat(64);
    const keyless = await mounted({ env: {}, options: { backupCheckEveryMs: 30 } });
    try {
        await sleep(150);
        const state = await keyless.api('GET', '/backups/schedule');
        assert.equal(state.json.timerRunning, true); assert.equal(state.json.keyConfigured, false);
        assert.equal((await keyless.api('GET', '/backups')).json.backups.length, 0, 'nothing is ever written unencrypted');
        assert.equal((await keyless.api('POST', '/backups/schedule/run')).status, 409);
    } finally { await keyless.close(); }
    let clock = Date.parse('2026-12-01T00:00:00Z');
    const site = await mounted({ env: { BACKUP_ENCRYPTION_KEY: KEY, BACKUP_EVERY_HOURS: '24' }, options: { backupCheckEveryMs: 30, now: () => clock } });
    try {
        await sleep(200);
        const first = (await site.api('GET', '/backups')).json.backups;
        assert.equal(first.length, 1, 'one backup, however many times the timer fired');
        assert.equal(first[0].label, 'scheduled'); assert.equal(first[0].type, 'full'); assert.equal(first[0].encrypted, true);
        assert.equal((await site.api('POST', `/backups/${first[0].id}/verify`)).json.ok, true);
        clock += 25 * 3600000;
        fs.writeFileSync(path.join(site.dataDir, 'state', 'jobs.json'), JSON.stringify({ jobs: [{ id: 'J1' }, { id: 'J2' }] }));
        await sleep(200);
        const second = (await site.api('GET', '/backups')).json.backups;
        assert.equal(second.length, 2); assert.equal(second[1].type, 'incremental');
        const schedule = (await site.api('GET', '/backups/schedule')).json;
        assert.equal(schedule.due, false); assert.equal(schedule.history.filter((h) => h.ok).length, 2);
        assert.equal((await site.api('GET', '/dependencies')).json.dependencies.find((d) => d.name === 'backups').status, 'ok');
        const forced = await site.api('POST', '/backups/schedule/run');
        assert.equal(forced.json.ran, true); assert.equal((await site.api('GET', '/backups')).json.backups.length, 3);
    } finally { await site.close(); }
});

test('reliability.routes.duplicates are found in the business records, queued once, reviewed, and closed only when really gone', async () => {
    const model = {
        customers: [
            { id: 'c1', name: 'Jo Citizen', email: 'Jo@Example.test', phone: '0400 111 222' },
            { id: 'c2', name: 'Jo  Citizen', email: 'jo@example.test ', phone: '+61 400 999 000' },
            { id: 'c3', name: 'Sam Other', email: 'sam@example.test', phone: '0400-111-222' },
            { id: 'c4', name: 'No Email', email: null, phone: '' }
        ],
        sites: [{ id: 's1', address: '5 Sun St, Suburb NSW 2000' }, { id: 's2', address: '5 sun st suburb nsw 2000' }],
        staff: [], invoices: [{ id: 'i1', number: 'INV-001' }, { id: 'i2', number: 'INV-002' }], jobs: []
    };
    const site = await mounted({ options: { model: async () => model } });
    try {
        assert.equal((await site.api('POST', '/integrity/scan', { token: null })).status, 401);
        const scan = await site.api('POST', '/integrity/scan');
        assert.equal(scan.status, 200, scan.text);
        const set = (table, column) => scan.json.sets.find((s) => s.table === table && s.columns[0] === column);
        assert.equal(set('customers', 'email').groups, 1); assert.equal(set('customers', 'phone').groups, 1); assert.equal(set('customers', 'name').groups, 1);
        assert.equal(set('sites', 'address').groups, 1); assert.equal(set('invoices', 'number').groups, 0);
        assert.equal(scan.json.queued, 4);
        assert.equal((await site.api('POST', '/integrity/scan')).json.queue.pending, 4, 'scanning again does not queue the same finding twice');
        const queue = await site.api('GET', '/integrity/queue');
        assert.ok(!queue.text.includes('jo@example.test') && !queue.text.includes('0400111222'), 'the queue holds ids and a shortened value, not the customer record');
        const emailItem = queue.json.items.find((i) => i.checkId === 'duplicates.customers.email');
        assert.deepEqual(emailItem.rows, [{ id: 'c1' }, { id: 'c2' }]); assert.equal(emailItem.seen, 2);
        assert.equal((await site.api('POST', `/integrity/queue/${emailItem.id}/apply`)).status, 409, 'nothing is applied before a person approves');
        assert.equal((await site.api('POST', `/integrity/queue/${emailItem.id}/review`, { body: { decision: 'maybe' } })).status, 400);
        const reviewed = await site.api('POST', `/integrity/queue/${emailItem.id}/review`, { body: { decision: 'approve', note: 'same person, two entries' } });
        assert.equal(reviewed.json.item.status, 'approved'); assert.equal(reviewed.json.item.reviewer, 'root@example.test');
        assert.equal((await site.api('POST', `/integrity/queue/${emailItem.id}/apply`)).status, 409, 'still duplicated in the source');
        model.customers = model.customers.filter((c) => c.id !== 'c2');
        const applied = await site.api('POST', `/integrity/queue/${emailItem.id}/apply`);
        assert.equal(applied.status, 200, applied.text); assert.equal(applied.json.item.status, 'applied'); assert.equal(applied.json.item.result.verified, true);
        const siteItem = queue.json.items.find((i) => i.checkId === 'duplicates.sites.address');
        assert.equal((await site.api('POST', `/integrity/queue/${siteItem.id}/review`, { body: { decision: 'reject', note: 'two units at one address' } })).json.item.status, 'rejected');
        assert.deepEqual((await site.api('GET', '/integrity/queue')).json.stats, { total: 4, pending: 2, approved: 0, rejected: 1, applied: 1 });
        const empty = await mounted({});
        try { const none = await empty.api('POST', '/integrity/scan'); assert.equal(none.json.modelAvailable, false); assert.equal(none.json.queued, 0); } finally { await empty.close(); }
    } finally { await site.close(); }
});

test('reliability.routes.server the running server gives every response a trace, serves the probes, and drains on stop', async () => {
    const { server, baseUrl } = await startServer();
    let stopped = false;
    try {
        const health = await fetch(`${baseUrl}/api/health`, { headers: { traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01' } });
        assert.equal(health.headers.get('x-trace-id'), '0af7651916cd43dd8448eb211c80319c');
        assert.ok(health.headers.get('x-request-id'));
        const live = await fetch(`${baseUrl}/live`);
        assert.equal(live.status, 200); assert.equal((await live.json()).alive, true);
        assert.equal((await fetch(`${baseUrl}/api/v1/reliability/ready`)).status, 200);
        const summary = await fetch(`${baseUrl}/api/v1/reliability/dependencies`, { headers: { authorization: `Bearer ${admin()}` } });
        assert.equal(summary.status, 200);
        assert.deepEqual((await summary.json()).dependencies.map((d) => d.name).sort(), ['backups', 'data folder', 'database', 'disk and memory', 'mail']);
        const schedule = await (await fetch(`${baseUrl}/api/v1/reliability/backups/schedule`, { headers: { authorization: `Bearer ${admin()}` } })).json();
        assert.equal(schedule.timerRunning, true, 'the backup timer runs in the real server');
        const maintenance = await (await fetch(`${baseUrl}/api/v1/accounts/admin/maintenance`, { headers: { authorization: `Bearer ${admin()}` } })).json();
        assert.equal(maintenance.everyMinutes, 60, 'so does the hourly accounts housekeeping');
        await server.stop(); stopped = true;
        assert.equal(server.areas.reliability.lifecycle.liveness().phase, 'stopped');
    } finally { if (!stopped) await server.stop(); }
});
