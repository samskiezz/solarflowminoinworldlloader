/**
 * Server lifecycle (items 918–921): graceful shutdown, readiness and
 * liveness probes, and a dependency health summary.
 *
 * Usage from server.js (see the manifest notes):
 *   const lifecycle = createLifecycle({ server: httpServer, logger, timeoutMs: config.shutdownTimeoutMs });
 *   app.use(lifecycle.middleware());               // counts in-flight requests, 503s while draining
 *   lifecycle.registerDependency('postgres', () => dbHealth.checkDatabase(...), { critical: true });
 *   lifecycle.onShutdown('jobs', () => jobQueue.stop());
 *   app.get('/live', lifecycle.liveHandler()); app.get('/ready', lifecycle.readyHandler());
 *   lifecycle.bindSignals(process);                // SIGTERM/SIGINT -> shutdown()
 */
'use strict';

const { performance, monitorEventLoopDelay } = require('perf_hooks');

function createLifecycle({ server = null, logger = null, timeoutMs = 10000, now = Date.now, dependencyTimeoutMs = 2000, lagThresholdMs = 1000 } = {}) {
    const dependencies = new Map();
    const hooks = [];
    const state = { phase: 'starting', startedAt: now(), inFlight: 0, drainingSince: null, shutdownResult: null };
    let idleResolvers = [];
    let lagMonitor = null;
    try { lagMonitor = monitorEventLoopDelay({ resolution: 20 }); lagMonitor.enable(); } catch (error) { lagMonitor = null; }

    const log = (level, msg, meta) => { if (logger && typeof logger[level] === 'function') logger[level](msg, meta); };

    function eventLoopLagMs() {
        if (!lagMonitor) return 0;
        const p99 = Number(lagMonitor.percentile(99)) / 1e6; // ns -> ms
        return Number.isFinite(p99) ? Math.round(p99 * 100) / 100 : 0;
    }

    // --------------------------------------------------------- 921 deps

    function registerDependency(name, check, { critical = false, timeoutMs: depTimeout = dependencyTimeoutMs } = {}) {
        if (typeof check !== 'function') throw new Error(`dependency ${name} needs a check function`);
        dependencies.set(name, { name, check, critical, timeoutMs: depTimeout, last: null });
        return lifecycle;
    }

    async function checkDependency(dep) {
        const started = performance.now();
        let timer = null;
        try {
            const result = await Promise.race([
                Promise.resolve().then(() => dep.check()),
                new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`timed out after ${dep.timeoutMs}ms`)), dep.timeoutMs); })
            ]);
            clearTimeout(timer);
            const normalised = typeof result === 'object' && result !== null ? result : { status: result === false ? 'down' : 'ok' };
            const status = normalised.status === 'disabled' ? 'disabled' : normalised.status === 'degraded' ? 'degraded' : (normalised.status === 'ok' || normalised.ok === true || normalised.status === undefined) ? 'ok' : 'down';
            dep.last = { name: dep.name, status, critical: dep.critical, latencyMs: Math.round((performance.now() - started) * 100) / 100, checkedAt: new Date(now()).toISOString(), detail: normalised.detail || normalised.error || null };
        } catch (error) {
            clearTimeout(timer);
            dep.last = { name: dep.name, status: 'down', critical: dep.critical, latencyMs: Math.round((performance.now() - started) * 100) / 100, checkedAt: new Date(now()).toISOString(), detail: error.message };
        }
        return dep.last;
    }

    /** Runs every dependency check in parallel and rolls them up. */
    async function health() {
        const results = await Promise.all([...dependencies.values()].map(checkDependency));
        const criticalDown = results.filter((r) => r.critical && r.status === 'down');
        const degraded = results.filter((r) => r.status === 'degraded' || (!r.critical && r.status === 'down'));
        const status = criticalDown.length ? 'down' : degraded.length ? 'degraded' : 'ok';
        return { status, phase: state.phase, uptimeMs: now() - state.startedAt, checkedAt: new Date(now()).toISOString(), dependencies: results, summary: { total: results.length, ok: results.filter((r) => r.status === 'ok').length, degraded: degraded.length, down: results.filter((r) => r.status === 'down').length, disabled: results.filter((r) => r.status === 'disabled').length } };
    }

    // ------------------------------------------------- 919 / 920 probes

    /** Liveness: the process is running and its event loop is responsive. */
    function liveness() {
        const lag = eventLoopLagMs();
        const alive = lag < lagThresholdMs;
        const mem = process.memoryUsage();
        return { alive, status: alive ? 'ok' : 'blocked', pid: process.pid, uptimeMs: now() - state.startedAt, eventLoopLagP99Ms: lag, rssBytes: mem.rss, heapUsedBytes: mem.heapUsed, phase: state.phase };
    }

    /** Readiness: started, not draining, and no critical dependency down. */
    async function readiness() {
        if (state.phase !== 'running') return { ready: false, status: 503, reason: state.phase === 'starting' ? 'starting' : 'shutting down', phase: state.phase, inFlight: state.inFlight };
        const h = await health();
        const ready = h.status !== 'down';
        return { ready, status: ready ? 200 : 503, reason: ready ? null : `critical dependency down: ${h.dependencies.filter((d) => d.critical && d.status === 'down').map((d) => d.name).join(', ')}`, phase: state.phase, inFlight: state.inFlight, health: h };
    }

    const liveHandler = () => (req, res) => { const l = liveness(); res.status(l.alive ? 200 : 503).json(l); };
    const readyHandler = () => (req, res) => { readiness().then((r) => res.status(r.status).json(r)).catch((error) => res.status(503).json({ ready: false, reason: error.message })); };
    const healthHandler = () => (req, res) => { health().then((h) => res.status(h.status === 'down' ? 503 : 200).json(h)).catch((error) => res.status(503).json({ status: 'down', error: error.message })); };

    // ----------------------------------------------- 918 shutdown

    /** Tracks in-flight requests; while draining new requests get 503 + Connection: close. */
    function middleware() {
        return (req, res, next) => {
            if (state.phase === 'draining' || state.phase === 'stopped') {
                res.set('Connection', 'close');
                res.set('Retry-After', '2');
                return res.status(503).json({ error: 'Server is shutting down' });
            }
            state.inFlight += 1;
            let done = false;
            const finish = () => {
                if (done) return;
                done = true;
                state.inFlight -= 1;
                if (state.inFlight === 0) { const r = idleResolvers; idleResolvers = []; r.forEach((fn) => fn()); }
            };
            res.on('finish', finish);
            res.on('close', finish);
            return next();
        };
    }

    function onShutdown(name, fn) { hooks.push({ name, fn }); return lifecycle; }

    function waitForIdle(limitMs) {
        if (state.inFlight === 0) return Promise.resolve(true);
        return new Promise((resolve) => {
            const timer = setTimeout(() => resolve(false), limitMs);
            idleResolvers.push(() => { clearTimeout(timer); resolve(true); });
        });
    }

    /**
     * Ordered shutdown: stop accepting -> wait for in-flight (bounded) ->
     * run hooks in reverse registration order -> close the server. Idempotent.
     */
    async function shutdown({ signal = 'manual' } = {}) {
        if (state.shutdownResult) return state.shutdownResult;
        const started = now();
        state.phase = 'draining';
        state.drainingSince = started;
        log('info', 'shutdown started', { signal, inFlight: state.inFlight });
        const report = { signal, drained: false, inFlightAtStart: state.inFlight, hooks: [], serverClosed: false, durationMs: 0, forced: false };
        state.shutdownResult = (async () => {
            report.drained = await waitForIdle(timeoutMs);
            if (!report.drained) { report.forced = true; log('warn', 'shutdown timeout: forcing', { inFlight: state.inFlight }); }
            for (const hook of hooks.slice().reverse()) {
                const t0 = now();
                try { await Promise.race([hook.fn(), new Promise((_, reject) => setTimeout(() => reject(new Error('hook timed out')), timeoutMs).unref())]); report.hooks.push({ name: hook.name, ok: true, ms: now() - t0 }); }
                catch (error) { report.hooks.push({ name: hook.name, ok: false, error: error.message, ms: now() - t0 }); log('warn', 'shutdown hook failed', { hook: hook.name, message: error.message }); }
            }
            if (server && typeof server.close === 'function') {
                await new Promise((resolve) => {
                    const timer = setTimeout(() => { if (server.closeAllConnections) server.closeAllConnections(); report.forced = true; resolve(); }, timeoutMs);
                    if (timer.unref) timer.unref();
                    server.close(() => { clearTimeout(timer); report.serverClosed = true; resolve(); });
                });
            }
            if (lagMonitor) { try { lagMonitor.disable(); } catch (error) { /* already disabled */ } }
            state.phase = 'stopped';
            report.durationMs = now() - started;
            log('info', 'shutdown complete', report);
            return report;
        })();
        return state.shutdownResult;
    }

    function bindSignals(proc = process, { exit = true } = {}) {
        const handler = (signal) => { shutdown({ signal }).then(() => { if (exit) proc.exit(0); }).catch(() => { if (exit) proc.exit(1); }); };
        proc.once('SIGTERM', () => handler('SIGTERM'));
        proc.once('SIGINT', () => handler('SIGINT'));
        return lifecycle;
    }

    const lifecycle = {
        state,
        markRunning() { state.phase = 'running'; return lifecycle; },
        registerDependency, health, liveness, readiness, liveHandler, readyHandler, healthHandler, middleware, onShutdown, shutdown, bindSignals, eventLoopLagMs,
        dependencies: () => [...dependencies.keys()],
        dispose() { if (lagMonitor) { try { lagMonitor.disable(); } catch (error) { /* ignore */ } } }
    };
    return lifecycle;
}

module.exports = { createLifecycle };
