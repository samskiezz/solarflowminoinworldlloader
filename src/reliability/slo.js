/**
 * Service-level objectives and capacity (items 925–929).
 *
 * 925 SLO dashboard: per objective the measured SLI, target and status.
 * 926 Error budget: allowed failures for the window, consumed, remaining,
 *     burn rate (consumption speed relative to the window).
 * 927 Latency percentiles (p50/p95/p99) from a fixed-size ring buffer.
 * 928 Resource exhaustion alerts: heap, RSS, event-loop lag, file
 *     descriptors, disk free, with injectable samplers.
 * 929 Storage forecast: least-squares regression over size samples gives the
 *     growth rate and the date the capacity is exhausted (policy
 *     reliability.storageForecastDays sets the horizon, default 90).
 */
'use strict';

const fs = require('fs');
const path = require('path');
const v8 = require('v8');

// ------------------------------------------------------ 927 ring buffer

class RingBuffer {
    constructor(size = 1000) {
        this.size = Math.max(1, size);
        this.values = new Float64Array(this.size);
        this.times = new Float64Array(this.size);
        this.index = 0;
        this.count = 0;
    }
    push(value, at = Date.now()) {
        this.values[this.index] = value;
        this.times[this.index] = at;
        this.index = (this.index + 1) % this.size;
        if (this.count < this.size) this.count += 1;
    }
    /** Values recorded at or after `since` (all when omitted). */
    snapshot(since = -Infinity) {
        const out = [];
        for (let i = 0; i < this.count; i += 1) if (this.times[i] >= since) out.push(this.values[i]);
        return out;
    }
    /** Nearest-rank percentiles on a sorted copy (p in 0..100). */
    percentiles(ps = [50, 95, 99], since) {
        const sorted = this.snapshot(since).sort((a, b) => a - b);
        const out = { count: sorted.length };
        for (const p of ps) out[`p${p}`] = sorted.length ? sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))] : null;
        if (sorted.length) { out.min = sorted[0]; out.max = sorted[sorted.length - 1]; out.mean = Math.round((sorted.reduce((s, v) => s + v, 0) / sorted.length) * 100) / 100; }
        return out;
    }
}

// --------------------------------------------------- 925 / 926 SLOs

const DEFAULT_OBJECTIVES = [
    { id: 'api-availability', service: 'api', type: 'availability', target: 0.995, windowMs: 30 * 24 * 3600 * 1000, description: 'non-5xx responses' },
    { id: 'api-latency', service: 'api', type: 'latency', target: 0.99, thresholdMs: 500, windowMs: 30 * 24 * 3600 * 1000, description: 'requests served under 500 ms' },
    { id: 'db-availability', service: 'postgres', type: 'availability', target: 0.999, windowMs: 30 * 24 * 3600 * 1000, description: 'successful queries' },
    { id: 'jobs-success', service: 'jobs', type: 'availability', target: 0.98, windowMs: 7 * 24 * 3600 * 1000, description: 'background jobs completing without dead-lettering' }
];

function createSloTracker({ objectives = DEFAULT_OBJECTIVES, bufferSize = 5000, now = Date.now } = {}) {
    const services = new Map(); // service -> { latency: RingBuffer, events: RingBuffer(1 ok / 0 fail), latencyOk: RingBuffer }
    const alertsSeen = new Map();

    function bucket(service) {
        if (!services.has(service)) services.set(service, { latency: new RingBuffer(bufferSize), ok: new RingBuffer(bufferSize), firstAt: now(), total: 0, failed: 0 });
        return services.get(service);
    }

    /** Records one event: success flag and latency. */
    function record({ service = 'api', ok = true, latencyMs = null, at = now() }) {
        const b = bucket(service);
        b.total += 1; if (!ok) b.failed += 1;
        b.ok.push(ok ? 1 : 0, at);
        if (latencyMs !== null && latencyMs !== undefined) b.latency.push(latencyMs, at);
    }

    function evaluate(objective) {
        const b = services.get(objective.service);
        const since = now() - objective.windowMs;
        const okValues = b ? b.ok.snapshot(since) : [];
        const latencies = b ? b.latency.snapshot(since) : [];
        let good; let total;
        if (objective.type === 'latency') { total = latencies.length; good = latencies.filter((l) => l <= objective.thresholdMs).length; }
        else { total = okValues.length; good = okValues.reduce((s, v) => s + v, 0); }
        const sli = total ? good / total : null;
        const allowedFailures = total * (1 - objective.target);
        const failures = total - good;
        const consumed = allowedFailures > 0 ? failures / allowedFailures : (failures > 0 ? Infinity : 0);
        const elapsedFraction = b ? Math.min(1, Math.max(1e-9, (now() - Math.max(b.firstAt, since)) / objective.windowMs)) : 0;
        const burnRate = allowedFailures > 0 && elapsedFraction > 0 ? consumed / elapsedFraction : (failures > 0 ? Infinity : 0);
        const status = sli === null ? 'no-data' : sli >= objective.target ? (burnRate > 2 ? 'at-risk' : 'met') : 'breached';
        return {
            id: objective.id, service: objective.service, type: objective.type, description: objective.description, target: objective.target, thresholdMs: objective.thresholdMs || null, windowMs: objective.windowMs,
            sli: sli === null ? null : Math.round(sli * 1e5) / 1e5, sliPct: sli === null ? null : Math.round(sli * 1e4) / 100, good, total, failures,
            errorBudget: { allowedFailures: Math.round(allowedFailures * 100) / 100, consumedFailures: failures, consumedFraction: Number.isFinite(consumed) ? Math.round(consumed * 1000) / 1000 : consumed, remainingFraction: Number.isFinite(consumed) ? Math.max(0, Math.round((1 - consumed) * 1000) / 1000) : 0, burnRate: Number.isFinite(burnRate) ? Math.round(burnRate * 100) / 100 : burnRate },
            latency: objective.type === 'latency' && b ? b.latency.percentiles([50, 95, 99], since) : undefined,
            status
        };
    }

    return {
        record,
        /** Express middleware recording status and latency for the `api` service. */
        middleware(service = 'api') {
            return (req, res, next) => {
                const started = process.hrtime.bigint();
                res.on('finish', () => record({ service, ok: res.statusCode < 500, latencyMs: Number(process.hrtime.bigint() - started) / 1e6 }));
                next();
            };
        },
        objective: (id) => { const o = objectives.find((x) => x.id === id); return o ? evaluate(o) : null; },
        /** 925: the dashboard. */
        dashboard() {
            const rows = objectives.map(evaluate);
            return { generatedAt: new Date(now()).toISOString(), objectives: rows, summary: { met: rows.filter((r) => r.status === 'met').length, atRisk: rows.filter((r) => r.status === 'at-risk').length, breached: rows.filter((r) => r.status === 'breached').length, noData: rows.filter((r) => r.status === 'no-data').length }, services: [...services.keys()].map((s) => ({ service: s, total: services.get(s).total, failed: services.get(s).failed })) };
        },
        /** 927: latency percentiles for a service, over an optional window. */
        latency(service = 'api', { windowMs = null, percentiles = [50, 95, 99] } = {}) {
            const b = services.get(service);
            if (!b) return { service, count: 0 };
            return { service, ...b.latency.percentiles(percentiles, windowMs ? now() - windowMs : undefined) };
        },
        /** Fires once per status change per objective, e.g. for a pager. */
        alerts() {
            const out = [];
            for (const row of objectives.map(evaluate)) {
                const prev = alertsSeen.get(row.id);
                if (prev !== row.status) { alertsSeen.set(row.id, row.status); if (row.status === 'breached' || row.status === 'at-risk' || prev) out.push({ id: row.id, from: prev || 'none', to: row.status, burnRate: row.errorBudget.burnRate, at: now() }); }
            }
            return out;
        },
        objectives
    };
}

// ------------------------------------------------ 928 resource alerts

const DEFAULT_RESOURCE_THRESHOLDS = { heapFraction: 0.85, rssBytes: 1.5 * 1024 ** 3, eventLoopLagMs: 500, fdFraction: 0.8, diskFreeFraction: 0.1, diskFreeBytes: 500 * 1024 ** 2 };

function defaultSampler({ dataDir = null, lagMs = 0 } = {}) {
    const mem = process.memoryUsage();
    const heap = v8.getHeapStatistics();
    let fds = null;
    try { const open = fs.readdirSync('/proc/self/fd').length; const limit = (() => { try { const limits = fs.readFileSync('/proc/self/limits', 'utf8'); const m = /Max open files\s+(\d+)/.exec(limits); return m ? Number(m[1]) : null; } catch (error) { return null; } })(); fds = { open, limit }; } catch (error) { fds = null; }
    let disk = null;
    if (dataDir && typeof fs.statfsSync === 'function') { try { const s = fs.statfsSync(dataDir); disk = { freeBytes: Number(s.bavail) * Number(s.bsize), totalBytes: Number(s.blocks) * Number(s.bsize) }; } catch (error) { disk = null; } }
    return { heapUsed: mem.heapUsed, heapLimit: heap.heap_size_limit, rss: mem.rss, eventLoopLagMs: lagMs, fds, disk };
}

/** Evaluates one sample against thresholds; returns the alerts and the sample. */
function resourceAlerts({ sample = null, thresholds = {}, dataDir = null, lagMs = 0 } = {}) {
    const t = { ...DEFAULT_RESOURCE_THRESHOLDS, ...thresholds };
    const s = sample || defaultSampler({ dataDir, lagMs });
    const alerts = [];
    const heapFraction = s.heapLimit ? s.heapUsed / s.heapLimit : 0;
    if (heapFraction >= t.heapFraction) alerts.push({ resource: 'heap', level: heapFraction >= 0.95 ? 'critical' : 'warn', message: `heap at ${Math.round(heapFraction * 100)}% of ${Math.round(s.heapLimit / 1048576)} MB limit` });
    if (s.rss >= t.rssBytes) alerts.push({ resource: 'rss', level: 'warn', message: `resident memory ${Math.round(s.rss / 1048576)} MB exceeds ${Math.round(t.rssBytes / 1048576)} MB` });
    if (s.eventLoopLagMs >= t.eventLoopLagMs) alerts.push({ resource: 'event-loop', level: s.eventLoopLagMs >= t.eventLoopLagMs * 4 ? 'critical' : 'warn', message: `event loop lag ${Math.round(s.eventLoopLagMs)} ms (threshold ${t.eventLoopLagMs} ms)` });
    if (s.fds && s.fds.limit && s.fds.open / s.fds.limit >= t.fdFraction) alerts.push({ resource: 'file-descriptors', level: 'critical', message: `${s.fds.open} of ${s.fds.limit} file descriptors in use` });
    if (s.disk && s.disk.totalBytes) {
        const free = s.disk.freeBytes / s.disk.totalBytes;
        if (free <= t.diskFreeFraction || s.disk.freeBytes <= t.diskFreeBytes) alerts.push({ resource: 'disk', level: s.disk.freeBytes <= t.diskFreeBytes ? 'critical' : 'warn', message: `${Math.round(s.disk.freeBytes / 1048576)} MB free (${Math.round(free * 100)}%) on the data volume` });
    }
    return { ok: alerts.length === 0, level: alerts.some((a) => a.level === 'critical') ? 'critical' : alerts.length ? 'warn' : 'ok', alerts, sample: { heapUsed: s.heapUsed, heapLimit: s.heapLimit, heapFraction: Math.round(heapFraction * 1000) / 1000, rss: s.rss, eventLoopLagMs: s.eventLoopLagMs, fds: s.fds, disk: s.disk }, thresholds: t };
}

// ------------------------------------------------ 929 storage forecast

/** Total bytes under a directory (files only, symlinks skipped). */
function measureDirSize(dir) {
    let bytes = 0; let files = 0;
    const walk = (d) => {
        let entries = [];
        try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch (error) { return; }
        for (const e of entries) {
            const p = path.join(d, e.name);
            if (e.isDirectory()) walk(p);
            else if (e.isFile()) { try { bytes += fs.statSync(p).size; files += 1; } catch (error) { /* vanished */ } }
        }
    };
    walk(dir);
    return { bytes, files };
}

/** Ordinary least squares over {at(ms), bytes} samples. */
function linearRegression(samples) {
    const n = samples.length;
    if (n < 2) return null;
    const x0 = samples[0].at;
    const xs = samples.map((s) => (s.at - x0) / 86400000); // days
    const ys = samples.map((s) => s.bytes);
    const mx = xs.reduce((a, b) => a + b, 0) / n;
    const my = ys.reduce((a, b) => a + b, 0) / n;
    let sxy = 0; let sxx = 0; let syy = 0;
    for (let i = 0; i < n; i += 1) { sxy += (xs[i] - mx) * (ys[i] - my); sxx += (xs[i] - mx) ** 2; syy += (ys[i] - my) ** 2; }
    if (sxx === 0) return null;
    const slope = sxy / sxx; // bytes per day
    const intercept = my - slope * mx;
    const r2 = syy === 0 ? 1 : (sxy * sxy) / (sxx * syy);
    return { slopeBytesPerDay: slope, intercept, r2, x0 };
}

/**
 * storageForecast({ samples, capacityBytes, horizonDays, now })
 * samples: [{ at, bytes }] sorted by time. Returns the growth rate, the
 * projected size at the horizon and the days until the capacity is reached.
 */
function storageForecast({ samples, capacityBytes, horizonDays = 90, now = Date.now } = {}) {
    const sorted = (samples || []).filter((s) => Number.isFinite(s.at) && Number.isFinite(s.bytes)).sort((a, b) => a.at - b.at);
    const latest = sorted.at(-1) || null;
    const fit = linearRegression(sorted);
    const base = { samples: sorted.length, horizonDays, capacityBytes: capacityBytes || null, currentBytes: latest ? latest.bytes : null, usedFraction: latest && capacityBytes ? Math.round((latest.bytes / capacityBytes) * 1000) / 1000 : null };
    if (!fit) return { ...base, status: sorted.length < 2 ? 'insufficient-data' : 'flat', growthBytesPerDay: 0, projectedBytesAtHorizon: latest ? latest.bytes : null, daysUntilFull: null, fullAt: null, r2: null };
    const daysSinceFirst = (now() - fit.x0) / 86400000;
    const projectedNow = fit.intercept + fit.slopeBytesPerDay * daysSinceFirst;
    const projectedBytesAtHorizon = Math.max(0, projectedNow + fit.slopeBytesPerDay * horizonDays);
    let daysUntilFull = null;
    if (capacityBytes && fit.slopeBytesPerDay > 0) daysUntilFull = Math.max(0, (capacityBytes - projectedNow) / fit.slopeBytesPerDay);
    const status = daysUntilFull === null ? (fit.slopeBytesPerDay > 0 ? 'growing' : 'stable') : daysUntilFull <= horizonDays ? (daysUntilFull <= horizonDays / 3 ? 'critical' : 'warning') : 'ok';
    return { ...base, status, growthBytesPerDay: Math.round(fit.slopeBytesPerDay), growthBytesPerWeek: Math.round(fit.slopeBytesPerDay * 7), r2: Math.round(fit.r2 * 1000) / 1000, projectedBytesAtHorizon: Math.round(projectedBytesAtHorizon), projectedFractionAtHorizon: capacityBytes ? Math.round((projectedBytesAtHorizon / capacityBytes) * 1000) / 1000 : null, daysUntilFull: daysUntilFull === null ? null : Math.round(daysUntilFull * 10) / 10, fullAt: daysUntilFull === null ? null : new Date(now() + daysUntilFull * 86400000).toISOString(), exhaustsWithinHorizon: daysUntilFull !== null && daysUntilFull <= horizonDays };
}

/** Keeps size samples for a directory (persisted through a StateStore when given). */
function createStorageSampler({ dir, store = null, key = 'reliability-storage-samples', capacityBytes = null, horizonDays = 90, now = Date.now, maxSamples = 2000 } = {}) {
    let samples = [];
    let loaded = !store;
    async function load() { if (loaded) return; const saved = await store.get(key); samples = Array.isArray(saved) ? saved : []; loaded = true; }
    return {
        async sample() {
            await load();
            const size = measureDirSize(dir);
            samples.push({ at: now(), bytes: size.bytes, files: size.files });
            if (samples.length > maxSamples) samples = samples.slice(-maxSamples);
            if (store) await store.set(key, samples);
            return samples.at(-1);
        },
        async forecast(options = {}) {
            await load();
            let capacity = options.capacityBytes || capacityBytes;
            if (!capacity && typeof fs.statfsSync === 'function') { try { const s = fs.statfsSync(dir); capacity = Number(s.blocks) * Number(s.bsize); } catch (error) { capacity = null; } }
            return storageForecast({ samples, capacityBytes: capacity, horizonDays: options.horizonDays || horizonDays, now });
        },
        samples: () => samples.slice()
    };
}

module.exports = { RingBuffer, DEFAULT_OBJECTIVES, createSloTracker, DEFAULT_RESOURCE_THRESHOLDS, resourceAlerts, defaultSampler, measureDirSize, linearRegression, storageForecast, createStorageSampler };
