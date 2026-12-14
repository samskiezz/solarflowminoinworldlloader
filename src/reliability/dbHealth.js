/**
 * Database health, pool saturation and transaction retry (items 908–910).
 *
 * Everything takes an injectable `query(sql, params)` (pg Pool/Client
 * compatible) and, for the pool monitor, any object exposing pg's
 * totalCount/idleCount/waitingCount/options.max. Nothing here opens a
 * connection itself, so tests run against in-memory fakes.
 */
'use strict';

/** PostgreSQL SQLSTATE codes worth retrying a whole transaction for. */
const RETRYABLE_CODES = new Set([
    '40001', // serialization_failure
    '40P01', // deadlock_detected
    '55P03', // lock_not_available
    '57P01', // admin_shutdown (connection dropped by server)
    '08006', '08001', '08003' // connection failures
]);

const sleepDefault = (ms) => new Promise((resolve) => { const t = setTimeout(resolve, ms); if (t.unref) t.unref(); });

// ---------------------------------------------------------------- 908

/**
 * One round-trip health check with a timeout. `status` is 'disabled' when no
 * query function is configured, 'ok' or 'down'. Never throws.
 */
async function checkDatabase({ query, timeoutMs = 2000, now = Date.now } = {}) {
    if (!query) return { status: 'disabled', latencyMs: null, error: null, checkedAt: new Date(now()).toISOString() };
    const started = process.hrtime.bigint();
    let timer = null;
    // Not unref'd: it is cleared in `finally`, and it must keep the loop alive while the check is in flight.
    const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`database health check timed out after ${timeoutMs}ms`)), timeoutMs); });
    try {
        const result = await Promise.race([query('SELECT 1 AS ok, now() AS server_time, version() AS version', []), timeout]);
        const row = (result && result.rows && result.rows[0]) || {};
        const latencyMs = Number(process.hrtime.bigint() - started) / 1e6;
        const serverTime = row.server_time ? new Date(row.server_time).getTime() : null;
        const clockSkewMs = serverTime ? Math.round(serverTime - now()) : null;
        return { status: 'ok', latencyMs: Math.round(latencyMs * 100) / 100, error: null, checkedAt: new Date(now()).toISOString(), serverVersion: row.version ? String(row.version).split(' on ')[0] : null, clockSkewMs };
    } catch (error) {
        return { status: 'down', latencyMs: Math.round(Number(process.hrtime.bigint() - started) / 1e4) / 100, error: error.message, code: error.code || null, checkedAt: new Date(now()).toISOString() };
    } finally {
        clearTimeout(timer);
    }
}

// ---------------------------------------------------------------- 909

/** Reads pg pool counters and classifies utilisation. */
function poolSaturation(pool, { warnAt = 0.8, criticalAt = 0.95, maxWaiting = 0 } = {}) {
    if (!pool) return { configured: false, level: 'disabled', alert: null };
    const max = (pool.options && pool.options.max) || pool.max || 10;
    const total = pool.totalCount || 0;
    const idle = pool.idleCount || 0;
    const waiting = pool.waitingCount || 0;
    const active = Math.max(0, total - idle);
    const utilisation = max > 0 ? active / max : 0;
    let level = 'ok';
    let alert = null;
    if (waiting > maxWaiting || utilisation >= criticalAt) {
        level = 'critical';
        alert = waiting > maxWaiting
            ? `connection pool exhausted: ${waiting} request(s) waiting, ${active}/${max} connections busy`
            : `connection pool at ${Math.round(utilisation * 100)}% (${active}/${max})`;
    } else if (utilisation >= warnAt) {
        level = 'warn';
        alert = `connection pool at ${Math.round(utilisation * 100)}% (${active}/${max}); raise DATABASE_POOL_MAX or find slow queries`;
    }
    return { configured: true, max, total, idle, active, waiting, utilisation: Math.round(utilisation * 1000) / 1000, level, alert };
}

/**
 * Periodic sampler that keeps the last `history` samples and emits alerts on
 * level changes (so a saturated pool alerts once, not every second).
 */
function createPoolMonitor({ pool, intervalMs = 5000, history = 60, thresholds = {}, onAlert = () => {}, now = Date.now } = {}) {
    const samples = [];
    let lastLevel = 'ok';
    let timer = null;
    const alerts = [];
    function sample() {
        const s = { ...poolSaturation(pool, thresholds), at: now() };
        samples.push(s);
        if (samples.length > history) samples.shift();
        if (s.level !== lastLevel) {
            const event = { at: s.at, from: lastLevel, to: s.level, message: s.alert || `connection pool back to ${s.level}` };
            alerts.push(event);
            if (alerts.length > history) alerts.shift();
            onAlert(event, s);
            lastLevel = s.level;
        }
        return s;
    }
    function summary() {
        const peak = samples.reduce((m, s) => Math.max(m, s.utilisation || 0), 0);
        const waitingPeak = samples.reduce((m, s) => Math.max(m, s.waiting || 0), 0);
        return { current: samples.at(-1) || poolSaturation(pool, thresholds), peakUtilisation: peak, peakWaiting: waitingPeak, samples: samples.length, alerts: alerts.slice(-10), level: lastLevel };
    }
    return {
        sample, summary, alerts,
        start() { if (!timer) { timer = setInterval(sample, intervalMs); if (timer.unref) timer.unref(); } return this; },
        stop() { clearInterval(timer); timer = null; }
    };
}

// ---------------------------------------------------------------- 910

function isRetryableError(error) {
    if (!error) return false;
    if (error.code && RETRYABLE_CODES.has(String(error.code))) return true;
    return /could not serialize access|deadlock detected|canceling statement due to lock timeout/i.test(error.message || '');
}

/**
 * Runs `fn` until it succeeds or the retry policy is exhausted. Only
 * serialization/deadlock/connection errors are retried; anything else is
 * rethrown at once. Backoff is exponential with full jitter.
 */
async function withRetry(fn, { retries = 5, baseDelayMs = 20, maxDelayMs = 2000, factor = 2, isRetryable = isRetryableError, sleep = sleepDefault, random = Math.random, onRetry = () => {} } = {}) {
    let attempt = 0;
    for (;;) {
        try {
            return await fn(attempt);
        } catch (error) {
            if (!isRetryable(error) || attempt >= retries) {
                if (attempt > 0) error.retries = attempt;
                throw error;
            }
            attempt += 1;
            const cap = Math.min(maxDelayMs, baseDelayMs * factor ** (attempt - 1));
            const delay = Math.round(random() * cap);
            onRetry({ attempt, delay, code: error.code, message: error.message });
            await sleep(delay);
        }
    }
}

/**
 * Serializable transaction with retry. `getClient()` returns an object with
 * query() and release() (pg's pool.connect()). The body receives the client
 * and must be idempotent, because it may run more than once.
 */
async function serializableTransaction(getClient, body, options = {}) {
    const isolation = options.isolation || 'SERIALIZABLE';
    return withRetry(async (attempt) => {
        const client = await getClient();
        try {
            await client.query(`BEGIN ISOLATION LEVEL ${isolation}`);
            const result = await body(client, attempt);
            await client.query('COMMIT');
            return result;
        } catch (error) {
            try { await client.query('ROLLBACK'); } catch (rollbackError) { /* connection may be gone */ }
            throw error;
        } finally {
            client.release();
        }
    }, options);
}

module.exports = { checkDatabase, poolSaturation, createPoolMonitor, withRetry, serializableTransaction, isRetryableError, RETRYABLE_CODES };
