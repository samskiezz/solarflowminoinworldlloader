/**
 * Idempotency keys with stored responses (813), bulk operations with
 * per-item results (815) and asynchronous operations polled at
 * /operations/:id (816).
 */
'use strict';

const crypto = require('crypto');
const { ApiError } = require('./errors');

const IDEMPOTENCY_TTL_MS = 24 * 3600 * 1000;

const bodyHash = (body) => crypto.createHash('sha256').update(JSON.stringify(body === undefined ? null : body)).digest('hex');

/**
 * Express middleware for routes declared `idempotent: true`.
 * Same key + same body → the stored response is replayed (header
 * `Idempotent-Replayed: true`); same key + different body → 409; a key whose
 * first request is still running → 409 `idempotency_in_progress`.
 */
function idempotency(store, routeId, { now = () => Date.now() } = {}) {
    return (req, res, next) => {
        const key = String(req.get('Idempotency-Key') || '').trim();
        if (!key) return next();
        if (key.length > 255) return next(ApiError.badRequest('Idempotency-Key must be at most 255 characters'));
        const principal = req.auth ? req.auth.id : 'anon';
        const id = `idem_${crypto.createHash('sha256').update(`${principal}|${routeId}|${key}`).digest('hex').slice(0, 32)}`;
        const h = bodyHash(req.body);
        const existing = store.get('idempotency', id);
        if (existing && new Date(existing.expiresAt).getTime() > now()) {
            if (existing.bodyHash !== h) return next(ApiError.conflict('Idempotency-Key was already used with a different request body', { key, code: 'idempotency_key_reused' }));
            if (existing.status === 'in_progress') return next(new ApiError(409, 'idempotency_in_progress', 'A request with this Idempotency-Key is still being processed', { key }));
            res.setHeader('Idempotent-Replayed', 'true');
            for (const [k, v] of Object.entries(existing.headers || {})) res.setHeader(k, v);
            return res.status(existing.statusCode).json(existing.body);
        }
        if (existing) store.remove('idempotency', id);
        store.insert('idempotency', { id, key, principal, route: routeId, bodyHash: h, status: 'in_progress', createdAt: new Date(now()).toISOString(), expiresAt: new Date(now() + IDEMPOTENCY_TTL_MS).toISOString() });
        const json = res.json.bind(res);
        res.json = (body) => {
            const statusCode = res.statusCode;
            const headers = {}; for (const name of ['ETag', 'Location']) { const v = res.getHeader(name); if (v) headers[name] = String(v); }
            if (statusCode < 500) store.update('idempotency', id, { status: 'done', statusCode, body, headers });
            else store.remove('idempotency', id); // server errors are retryable
            return json(body);
        };
        res.on('close', () => { const row = store.get('idempotency', id); if (row && row.status === 'in_progress') store.remove('idempotency', id); });
        next();
    };
}

/** Drop expired idempotency records. */
function sweepIdempotency(store, now = Date.now()) {
    for (const row of [...store.col('idempotency')]) if (new Date(row.expiresAt).getTime() <= now) store.remove('idempotency', row.id);
}

/**
 * Bulk: run `handler(item, index)` for each item and report per-item results.
 * Never throws for item failures; `atomic` rolls back through `undo(result)`
 * for items that succeeded when any item fails.
 */
async function runBulk(items, handler, { maxItems = 100, atomic = false, undo = null } = {}) {
    if (!Array.isArray(items) || !items.length) throw ApiError.validation({ items: 'A non-empty array of items is required' });
    if (items.length > maxItems) throw ApiError.validation({ items: `At most ${maxItems} items per bulk request` });
    const results = [];
    for (let i = 0; i < items.length; i++) {
        try { results.push({ index: i, ok: true, status: 200, result: await handler(items[i], i) }); }
        catch (e) { const status = e.status || 500; results.push({ index: i, ok: false, status, error: { code: e.code || (status === 500 ? 'internal_error' : 'error'), message: status === 500 && !e.code ? 'Internal error' : e.message, details: e.details || null } }); if (atomic) break; }
    }
    const failed = results.filter((r) => !r.ok).length;
    if (atomic && failed && undo) { for (const r of results.filter((x) => x.ok)) { try { await undo(r.result); } catch { /* best effort */ } r.ok = false; r.status = 409; r.error = { code: 'rolled_back', message: 'Rolled back because another item failed', details: null }; r.result = undefined; }
        for (let i = results.length; i < items.length; i++) results.push({ index: i, ok: false, status: 409, error: { code: 'not_attempted', message: 'Not attempted because an earlier item failed', details: null } }); }
    return { summary: { total: items.length, succeeded: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length, atomic }, results };
}

class OperationService {
    constructor(store, { now = () => Date.now(), logger = null } = {}) { this.store = store; this.now = now; this.logger = logger; this.running = new Map(); }

    /** Start `work(ctx)` in the background; ctx.progress(done,total) and ctx.cancelled() are available to it. */
    start({ kind, principal = null, namespace = 'live', input = null }, work) {
        const op = this.store.insert('operations', { id: `op_${crypto.randomBytes(6).toString('hex')}`, kind, principal, namespace, input, status: 'queued', progress: { done: 0, total: null }, result: null, error: null, createdAt: new Date(this.now()).toISOString(), startedAt: null, finishedAt: null, cancelRequested: false });
        const ctx = { progress: (done, total = null) => this.store.update('operations', op.id, { progress: { done, total } }), cancelled: () => Boolean(this.store.get('operations', op.id)?.cancelRequested), id: op.id };
        const promise = Promise.resolve().then(() => { this.store.update('operations', op.id, { status: 'running', startedAt: new Date(this.now()).toISOString() }); return work(ctx); })
            .then((result) => { const cur = this.store.get('operations', op.id); this.store.update('operations', op.id, { status: cur && cur.cancelRequested ? 'cancelled' : 'succeeded', result: result === undefined ? null : result, finishedAt: new Date(this.now()).toISOString() }); })
            .catch((e) => { this.store.update('operations', op.id, { status: 'failed', error: { code: e.code || 'operation_failed', message: e.message, details: e.details || null }, finishedAt: new Date(this.now()).toISOString() }); if (this.logger) this.logger.warn('operation failed', { id: op.id, kind, message: e.message }); })
            .finally(() => this.running.delete(op.id));
        this.running.set(op.id, promise);
        return op;
    }

    get(id) { return this.store.get('operations', id); }
    list({ principal = null, namespace = null } = {}) { return this.store.col('operations').filter((o) => (!principal || o.principal === principal) && (!namespace || o.namespace === namespace)); }
    cancel(id) { const op = this.get(id); if (!op) throw ApiError.notFound('Operation'); if (['succeeded', 'failed', 'cancelled'].includes(op.status)) throw ApiError.conflict(`Operation already ${op.status}`); return this.store.update('operations', id, { cancelRequested: true }); }
    async wait(id) { const p = this.running.get(id); if (p) await p; return this.get(id); }
    static isDone(op) { return ['succeeded', 'failed', 'cancelled'].includes(op.status); }
}

module.exports = { idempotency, sweepIdempotency, runBulk, OperationService, bodyHash, IDEMPOTENCY_TTL_MS };
