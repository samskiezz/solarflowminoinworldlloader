'use strict';

const { tempDir } = require('./helpers');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const path = require('path');
const express = require('express');

const { createLifecycle } = require('../src/reliability/lifecycle');
const tracing = require('../src/reliability/tracing');
const slo = require('../src/reliability/slo');

async function listen(app) {
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    return { server, base: `http://127.0.0.1:${server.address().port}` };
}

// ------------------------------------------------- 918 / 919 / 920 / 921

test('reliability.lifecycle.probes: liveness reports loop lag, readiness follows phase and critical dependencies, health rolls up', async () => {
    const lifecycle = createLifecycle({ dependencyTimeoutMs: 50 });
    let dbUp = true;
    lifecycle.registerDependency('postgres', async () => ({ status: dbUp ? 'ok' : 'down', error: dbUp ? null : 'refused' }), { critical: true });
    lifecycle.registerDependency('cache', () => true);
    lifecycle.registerDependency('slow', () => new Promise(() => {}), { timeoutMs: 20 });
    lifecycle.registerDependency('disabled', () => ({ status: 'disabled' }));
    assert.throws(() => lifecycle.registerDependency('bad', 'nope'), /needs a check function/);

    const starting = await lifecycle.readiness();
    assert.equal(starting.ready, false);
    assert.equal(starting.reason, 'starting');
    lifecycle.markRunning();
    const health = await lifecycle.health();
    assert.equal(health.status, 'degraded', 'a non-critical timeout degrades');
    assert.equal(health.dependencies.find((d) => d.name === 'slow').status, 'down');
    assert.match(health.dependencies.find((d) => d.name === 'slow').detail, /timed out after 20ms/);
    assert.deepEqual(health.summary, { total: 4, ok: 2, degraded: 1, down: 1, disabled: 1 });
    assert.equal((await lifecycle.readiness()).ready, true, 'degraded is still ready');
    dbUp = false;
    const notReady = await lifecycle.readiness();
    assert.equal(notReady.ready, false);
    assert.equal(notReady.status, 503);
    assert.match(notReady.reason, /critical dependency down: postgres/);
    const live = lifecycle.liveness();
    assert.equal(live.alive, true);
    assert.equal(typeof live.eventLoopLagP99Ms, 'number');
    assert.ok(live.rssBytes > 0);
    lifecycle.dispose();
});

test('reliability.lifecycle.gracefulShutdown: in-flight requests finish, new ones get 503, hooks run in reverse, server closes', async () => {
    const app = express();
    const order = [];
    const lifecycle = createLifecycle({ timeoutMs: 2000 });
    app.use(lifecycle.middleware());
    app.get('/live', lifecycle.liveHandler());
    app.get('/ready', lifecycle.readyHandler());
    app.get('/health', lifecycle.healthHandler());
    let release;
    app.get('/slow', (req, res) => { new Promise((resolve) => { release = resolve; }).then(() => res.json({ done: true })); });
    const { server, base } = await listen(app);
    const withServer = createLifecycle({ server, timeoutMs: 2000 });
    // share the counters: the http server lifecycle drives shutdown, the middleware one counts
    withServer.state.inFlight = lifecycle.state.inFlight;
    lifecycle.markRunning();
    withServer.markRunning();
    lifecycle.onShutdown('first', async () => { order.push('first'); });
    lifecycle.onShutdown('second', async () => { order.push('second'); throw new Error('cleanup failed'); });

    assert.equal((await fetch(`${base}/ready`)).status, 200);
    assert.equal((await fetch(`${base}/health`)).status, 200);
    const pending = fetch(`${base}/slow`);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(lifecycle.state.inFlight, 1);
    const shutdownPromise = lifecycle.shutdown({ signal: 'SIGTERM' });
    await new Promise((resolve) => setTimeout(resolve, 10));
    const refused = await fetch(`${base}/ready`);
    assert.equal(refused.status, 503);
    assert.equal(refused.headers.get('connection'), 'close');
    assert.equal(refused.headers.get('retry-after'), '2');
    release();
    assert.equal((await pending).status, 200, 'the in-flight request completed');
    const report = await lifecycle.shutdown(); // idempotent: same report
    assert.equal(report, await shutdownPromise);
    assert.equal(report.drained, true);
    assert.equal(report.forced, false);
    assert.deepEqual(order, ['second', 'first']);
    assert.deepEqual(report.hooks.map((h) => [h.name, h.ok]), [['second', false], ['first', true]]);
    assert.equal(lifecycle.state.phase, 'stopped');
    assert.equal((await lifecycle.readiness()).reason, 'shutting down');

    const closing = await withServer.shutdown({ signal: 'test' });
    assert.equal(closing.serverClosed, true);
    assert.equal(server.listening, false);
    lifecycle.dispose(); withServer.dispose();

    // Timeout path: an in-flight request that never finishes is forced after timeoutMs.
    const stuck = createLifecycle({ timeoutMs: 30 });
    stuck.markRunning();
    stuck.state.inFlight = 1;
    const forced = await stuck.shutdown();
    assert.equal(forced.drained, false);
    assert.equal(forced.forced, true);
    stuck.dispose();
});

// ------------------------------------------------------ 922 / 923 / 924

test('reliability.tracing.traceparent: W3C headers are validated, generated and propagated with correlation ids', () => {
    const ok = tracing.parseTraceparent('00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01');
    assert.deepEqual(ok, { version: '00', traceId: '4bf92f3577b34da6a3ce929d0e0e4736', parentId: '00f067aa0ba902b7', flags: '01', sampled: true });
    assert.equal(tracing.parseTraceparent('00-00000000000000000000000000000000-00f067aa0ba902b7-01'), null, 'all-zero trace id is invalid');
    assert.equal(tracing.parseTraceparent('ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01'), null, 'version ff is invalid');
    assert.equal(tracing.parseTraceparent('garbage'), null);
    const ctx = tracing.contextFromHeaders({ traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-00', 'x-correlation-id': 'corr-1' });
    assert.equal(ctx.traceId, '4bf92f3577b34da6a3ce929d0e0e4736');
    assert.equal(ctx.parentId, '00f067aa0ba902b7');
    assert.equal(ctx.sampled, false);
    assert.equal(ctx.correlationId, 'corr-1');
    assert.match(ctx.spanId, /^[0-9a-f]{16}$/);
    const fresh = tracing.contextFromHeaders({});
    assert.match(fresh.traceId, /^[0-9a-f]{32}$/);
    assert.equal(fresh.parentId, null);
    assert.match(fresh.correlationId, /^[0-9a-f-]{36}$/);
    const out = tracing.runWithContext(ctx, () => tracing.propagationHeaders());
    assert.match(out.traceparent, /^00-4bf92f3577b34da6a3ce929d0e0e4736-[0-9a-f]{16}-00$/);
    assert.equal(out['x-correlation-id'], 'corr-1');
    assert.deepEqual(tracing.propagationHeaders(null), {});
    assert.equal(tracing.getContext(), null);
});

test('reliability.tracing.structuredLogs: JSON lines carry trace ids from the async context and redact secrets', async () => {
    const lines = [];
    const logger = tracing.createStructuredLogger({ sink: (line) => lines.push(JSON.parse(line)), service: 'test', level: 'http', now: () => new Date('2026-01-02T03:04:05Z') });
    logger.info('plain', { user: 'u1', password: 'hunter2', nested: { apiKey: 'k', fine: 1 } });
    assert.equal(lines[0].time, '2026-01-02T03:04:05.000Z');
    assert.equal(lines[0].password, '[redacted]');
    assert.equal(lines[0].nested.apiKey, '[redacted]');
    assert.equal(lines[0].nested.fine, 1);
    assert.equal(lines[0].traceId, undefined);
    logger.debug('hidden');
    assert.equal(lines.length, 1, 'below the level threshold');
    const child = logger.child({ component: 'jobs' });
    const ctx = tracing.contextFromHeaders({ traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01', 'x-request-id': 'req-9' });
    await tracing.runWithContext(ctx, async () => { await Promise.resolve(); child.warn('inside', { error: new Error('boom') }); });
    const rec = lines[1];
    assert.equal(rec.component, 'jobs');
    assert.equal(rec.traceId, '4bf92f3577b34da6a3ce929d0e0e4736');
    assert.equal(rec.parentId, '00f067aa0ba902b7');
    assert.equal(rec.correlationId, 'req-9');
    assert.equal(rec.error.message, 'boom');
    assert.equal(logger.recent().length, 2);

    // Through express: ids are echoed on the response and the request log is traced.
    const app = express();
    app.use(tracing.tracingMiddleware({ logger }));
    app.get('/x', (req, res) => { res.json({ trace: req.trace.traceId, ctx: tracing.getContext().correlationId }); });
    const { server, base } = await listen(app);
    const res = await fetch(`${base}/x`, { headers: { traceparent: '00-abcdefabcdefabcdefabcdefabcdefab-1234567890abcdef-01', 'x-correlation-id': 'c-77' } });
    const body = await res.json();
    assert.equal(body.trace, 'abcdefabcdefabcdefabcdefabcdefab');
    assert.equal(body.ctx, 'c-77');
    assert.match(res.headers.get('traceparent'), /^00-abcdefabcdefabcdefabcdefabcdefab-[0-9a-f]{16}-01$/);
    assert.equal(res.headers.get('x-correlation-id'), 'c-77');
    await new Promise((resolve) => setTimeout(resolve, 10));
    const reqLog = lines.find((l) => l.msg === 'request');
    assert.equal(reqLog.traceId, 'abcdefabcdefabcdefabcdefabcdefab');
    assert.equal(reqLog.status, 200);
    server.close();
});

test('reliability.tracing.errorIndex: errors are findable by trace and correlation id, bounded, and grouped by fingerprint', async () => {
    let t = 0;
    const index = tracing.createErrorIndex({ max: 3, now: () => (t += 1) });
    const ctx = { traceId: 'a'.repeat(32), correlationId: 'c1', path: '/jobs' };
    index.record(new Error('first'), ctx);
    index.record(Object.assign(new Error('second'), { status: 400 }), { ...ctx, correlationId: 'c2' });
    assert.equal(index.byTrace(ctx.traceId).length, 2);
    assert.deepEqual(index.byTrace(ctx.traceId).map((e) => e.message), ['first', 'second']);
    assert.equal(index.byCorrelation('c2')[0].status, 400);
    index.record(new Error('third'), { traceId: 'b'.repeat(32) });
    index.record(new Error('fourth'), { traceId: 'b'.repeat(32) });
    assert.equal(index.size(), 3, 'bounded');
    assert.deepEqual(index.byTrace(ctx.traceId).map((e) => e.message), ['second'], 'evicted entries leave the index');
    const summary = index.summary();
    assert.equal(summary.total, 3);
    assert.equal(summary.groups.length, 3);

    const app = express();
    app.use(tracing.tracingMiddleware());
    app.get('/boom', () => { throw new Error('handler exploded'); });
    app.use(index.middleware());
    app.use((error, req, res, _next) => res.status(500).json({ error: error.message }));
    const { server, base } = await listen(app);
    const res = await fetch(`${base}/boom`);
    assert.equal(res.status, 500);
    const traceId = res.headers.get('x-trace-id');
    assert.equal(index.byTrace(traceId)[0].message, 'handler exploded');
    assert.equal(index.byTrace(traceId)[0].path, '/boom');
    server.close();
});

// ------------------------------------------- 925 / 926 / 927 / 928 / 929

test('reliability.slo.latencyPercentiles: ring buffer keeps the last N values and computes p50/p95/p99 over a window', () => {
    const ring = new slo.RingBuffer(100);
    for (let i = 1; i <= 100; i += 1) ring.push(i, i);
    assert.deepEqual(ring.percentiles([50, 95, 99]), { count: 100, p50: 50, p95: 95, p99: 99, min: 1, max: 100, mean: 50.5 });
    ring.push(1000, 101); // overwrites the oldest (1)
    assert.equal(ring.percentiles([99]).p99, 100);
    assert.equal(ring.percentiles([100]).max, 1000);
    assert.equal(ring.percentiles([50], 90).count, 12, 'window filter');
    assert.equal(new slo.RingBuffer(5).percentiles().p50, null);
});

test('reliability.slo.dashboardAndBudget: SLIs, error budgets and burn rates per objective, with status transitions', () => {
    let t = 1_000_000;
    const tracker = slo.createSloTracker({ now: () => t, objectives: [
        { id: 'avail', service: 'api', type: 'availability', target: 0.99, windowMs: 1000 },
        { id: 'lat', service: 'api', type: 'latency', target: 0.9, thresholdMs: 100, windowMs: 1000 }
    ] });
    assert.equal(tracker.dashboard().objectives[0].status, 'no-data');
    for (let i = 0; i < 200; i += 1) tracker.record({ service: 'api', ok: i !== 0, latencyMs: i < 190 ? 50 : 500 });
    t += 500;
    const dash = tracker.dashboard();
    const avail = dash.objectives.find((o) => o.id === 'avail');
    assert.equal(avail.sli, 0.995);
    assert.equal(avail.status, 'met');
    assert.equal(avail.errorBudget.allowedFailures, 2);
    assert.equal(avail.errorBudget.consumedFraction, 0.5);
    assert.equal(avail.errorBudget.remainingFraction, 0.5);
    assert.equal(avail.errorBudget.burnRate, 1, 'half the budget in half the window');
    const lat = dash.objectives.find((o) => o.id === 'lat');
    assert.equal(lat.sli, 0.95);
    assert.equal(lat.latency.p99, 500, '10 of 200 samples are slow: p99 lands on them, p95 does not');
    assert.equal(lat.latency.p95, 50);
    assert.equal(lat.latency.p50, 50);
    assert.equal(dash.summary.met, 2);
    assert.equal(tracker.latency('api').count, 200);
    assert.equal(tracker.latency('nope').count, 0);
    assert.deepEqual(tracker.alerts(), [], 'nothing to page while met');
    for (let i = 0; i < 10; i += 1) tracker.record({ service: 'api', ok: false, latencyMs: 10 });
    const breached = tracker.objective('avail');
    assert.equal(breached.status, 'breached');
    assert.ok(breached.errorBudget.burnRate > 1);
    assert.equal(breached.errorBudget.remainingFraction, 0);
    const alerts = tracker.alerts();
    assert.deepEqual(alerts.map((a) => `${a.id}:${a.from}->${a.to}`), ['avail:met->breached']);
    t += 2000; // window rolls: everything expires
    assert.equal(tracker.objective('avail').status, 'no-data');
    assert.equal(tracker.alerts()[0].to, 'no-data');
});

test('reliability.slo.resourceAlerts: heap, RSS, loop lag, file descriptors and disk are judged against thresholds', () => {
    const healthy = slo.resourceAlerts({ sample: { heapUsed: 100, heapLimit: 1000, rss: 1000, eventLoopLagMs: 5, fds: { open: 10, limit: 1024 }, disk: { freeBytes: 50e9, totalBytes: 100e9 } } });
    assert.equal(healthy.ok, true);
    assert.equal(healthy.level, 'ok');
    const bad = slo.resourceAlerts({ sample: { heapUsed: 960, heapLimit: 1000, rss: 2 * 1024 ** 3, eventLoopLagMs: 2500, fds: { open: 900, limit: 1024 }, disk: { freeBytes: 100 * 1024 ** 2, totalBytes: 100e9 } } });
    assert.equal(bad.level, 'critical');
    assert.deepEqual(bad.alerts.map((a) => `${a.resource}:${a.level}`), ['heap:critical', 'rss:warn', 'event-loop:critical', 'file-descriptors:critical', 'disk:critical']);
    assert.match(bad.alerts[0].message, /heap at 96%/);
    const live = slo.resourceAlerts({ dataDir: tempDir() });
    assert.ok(live.sample.heapLimit > live.sample.heapUsed);
    assert.equal(typeof live.level, 'string');
});

test('reliability.slo.storageForecast: linear regression projects growth, days until full and the horizon status', async () => {
    const day = 86400000;
    const start = Date.parse('2026-01-01T00:00:00Z');
    const samples = Array.from({ length: 10 }, (_, i) => ({ at: start + i * day, bytes: 1000 + i * 100 })); // +100 bytes/day
    const now = () => start + 9 * day;
    const f = slo.storageForecast({ samples, capacityBytes: 10000, horizonDays: 90, now });
    assert.equal(f.growthBytesPerDay, 100);
    assert.equal(f.r2, 1);
    assert.equal(f.currentBytes, 1900);
    assert.equal(f.daysUntilFull, 81);
    assert.equal(f.fullAt, new Date(now() + 81 * day).toISOString());
    assert.equal(f.exhaustsWithinHorizon, true);
    assert.equal(f.status, 'warning');
    assert.equal(f.projectedBytesAtHorizon, 1900 + 9000);
    assert.equal(slo.storageForecast({ samples, capacityBytes: 10000, horizonDays: 30, now }).status, 'ok');
    assert.equal(slo.storageForecast({ samples, capacityBytes: 3000, horizonDays: 90, now }).status, 'critical');
    assert.equal(slo.storageForecast({ samples: samples.slice(0, 1), capacityBytes: 1 }).status, 'insufficient-data');
    assert.equal(slo.storageForecast({ samples: samples.map((s) => ({ ...s, bytes: 5 })), capacityBytes: 10, now }).status, 'stable');
    assert.equal(slo.storageForecast({ samples: samples.map((s) => ({ ...s, at: start })), capacityBytes: 10, now }).status, 'flat', 'no time spread: nothing to fit');
    const shrinking = slo.storageForecast({ samples: samples.map((s, i) => ({ ...s, bytes: 2000 - i * 10 })), capacityBytes: 10000, now });
    assert.equal(shrinking.daysUntilFull, null);
    assert.equal(shrinking.status, 'stable');

    const dir = tempDir();
    fs.writeFileSync(path.join(dir, 'a.json'), 'x'.repeat(1000));
    fs.mkdirSync(path.join(dir, 'sub'));
    fs.writeFileSync(path.join(dir, 'sub', 'b.json'), 'y'.repeat(500));
    assert.deepEqual(slo.measureDirSize(dir), { bytes: 1500, files: 2 });
    let t = start;
    const StateStore = require('../src/data/StateStore');
    const store = new StateStore(tempDir()); await store.init();
    const sampler = slo.createStorageSampler({ dir, store, capacityBytes: 100000, horizonDays: 30, now: () => t });
    await sampler.sample();
    t += day; fs.writeFileSync(path.join(dir, 'c.json'), 'z'.repeat(1500));
    await sampler.sample();
    const sf = await sampler.forecast();
    assert.equal(sf.growthBytesPerDay, 1500);
    assert.equal(sf.samples, 2);
    assert.equal((await store.get('reliability-storage-samples')).length, 2);
});
