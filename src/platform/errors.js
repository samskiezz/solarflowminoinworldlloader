/**
 * The one error envelope for /api/v1 (812), request correlation ids (810),
 * the opaque-cursor pagination helper (811) and ETag helpers (814).
 *
 * Every error leaves the API as
 *   { error: { code, message, details, requestId } }
 * with a stable machine-readable `code` and the correlation id of the request.
 */
'use strict';

const crypto = require('crypto');

class ApiError extends Error {
    constructor(status, code, message, details = null) {
        super(message);
        this.status = status;
        this.code = code;
        this.details = details;
    }
    static badRequest(message, details) { return new ApiError(400, 'bad_request', message, details); }
    static unauthorized(message = 'Authentication required') { return new ApiError(401, 'unauthorized', message); }
    static forbidden(message = 'Insufficient scope', details) { return new ApiError(403, 'forbidden', message, details); }
    static notFound(what = 'Resource') { return new ApiError(404, 'not_found', `${what} not found`); }
    static conflict(message, details) { return new ApiError(409, 'conflict', message, details); }
    static precondition(message, details) { return new ApiError(412, 'precondition_failed', message, details); }
    static validation(details) { return new ApiError(422, 'validation_failed', 'Request validation failed', details); }
    static rateLimited(retryAfterSeconds, details) { const e = new ApiError(429, 'rate_limited', 'Rate limit exceeded', details); e.retryAfter = retryAfterSeconds; return e; }
}

/** Correlation id: honour X-Request-Id / X-Correlation-Id (bounded, printable), else mint one; echo both back. */
function correlation() {
    return (req, res, next) => {
        const given = String(req.get('X-Correlation-Id') || req.get('X-Request-Id') || req.id || '').trim();
        const id = /^[A-Za-z0-9._:-]{1,128}$/.test(given) ? given : crypto.randomUUID();
        req.requestId = id;
        if (!req.id) req.id = id;
        res.setHeader('X-Request-Id', id);
        res.setHeader('X-Correlation-Id', id);
        next();
    };
}

function envelope(err, req) {
    const status = Number.isInteger(err.status) && err.status >= 400 && err.status < 600 ? err.status : 500;
    const code = err.code || (status === 400 && err.type === 'entity.parse.failed' ? 'invalid_json' : status === 500 ? 'internal_error' : 'error');
    const message = status === 500 && !err.code ? 'Internal server error' : err.message;
    return { status, body: { error: { code, message, details: err.details ?? null, requestId: req.requestId || req.id || null } } };
}

/** Express error handler producing the envelope; must be mounted after the routes. */
function errorHandler(logger) {
    // eslint-disable-next-line no-unused-vars
    return (err, req, res, next) => {
        const { status, body } = envelope(err, req);
        if (status >= 500 && logger) logger.error('platform error', { message: err.message, stack: err.stack, requestId: req.requestId });
        if (err.retryAfter) res.setHeader('Retry-After', String(err.retryAfter));
        if (res.headersSent) return;
        res.status(status).json(body);
    };
}

function notFoundHandler() {
    return (req, res) => res.status(404).json(envelope(ApiError.notFound(`Route ${req.method} ${req.path}`), req).body);
}

const asyncRoute = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// ----------------------------------------------------------------- pagination

const b64url = (s) => Buffer.from(s).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64url = (s) => Buffer.from(String(s).replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');

/**
 * Opaque cursors: the cursor encodes the sort key + id of the last item and
 * a checksum of the filter so a cursor from one query cannot be replayed on
 * another. Items must be pre-sorted by `sortKey` then `id`.
 */
function encodeCursor(payload, secret) {
    const data = JSON.stringify(payload);
    const mac = crypto.createHmac('sha256', secret).update(data).digest('hex').slice(0, 16);
    return b64url(`${mac}.${data}`);
}

function decodeCursor(cursor, secret) {
    try {
        const raw = unb64url(cursor);
        const dot = raw.indexOf('.');
        const mac = raw.slice(0, dot); const data = raw.slice(dot + 1);
        const expected = crypto.createHmac('sha256', secret).update(data).digest('hex').slice(0, 16);
        if (mac.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(expected))) return null;
        return JSON.parse(data);
    } catch { return null; }
}

function paginate(items, { cursor = null, limit = 50, maxLimit = 200, sortKey = 'createdAt', filterKey = '', secret = 'cursor' } = {}) {
    const size = Math.max(1, Math.min(maxLimit, Number(limit) || 50));
    const sorted = [...items].sort((a, b) => (String(a[sortKey]) < String(b[sortKey]) ? -1 : String(a[sortKey]) > String(b[sortKey]) ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    let start = 0;
    if (cursor) {
        const c = decodeCursor(cursor, secret);
        if (!c || c.f !== filterKey) throw ApiError.badRequest('Invalid or expired cursor', { cursor: 'The cursor is not valid for this query' });
        start = sorted.findIndex((r) => String(r[sortKey]) === c.k && r.id === c.i);
        start = start < 0 ? sorted.findIndex((r) => String(r[sortKey]) > c.k || (String(r[sortKey]) === c.k && r.id > c.i)) : start + 1;
        if (start < 0) start = sorted.length;
    }
    const page = sorted.slice(start, start + size);
    const last = page[page.length - 1];
    const hasMore = start + size < sorted.length;
    return { data: page, nextCursor: hasMore && last ? encodeCursor({ k: String(last[sortKey]), i: last.id, f: filterKey }, secret) : null, hasMore, total: sorted.length };
}

// ----------------------------------------------------------------------- etag

function etagOf(record) {
    const copy = { ...record }; delete copy.etag;
    return `"${crypto.createHash('sha256').update(JSON.stringify(copy)).digest('hex').slice(0, 24)}"`;
}

/** If-Match evaluation: missing header is allowed unless `required`; `*` matches any existing record. */
function checkIfMatch(req, currentEtag, { required = false } = {}) {
    const header = req.get('If-Match');
    if (!header) { if (required) throw ApiError.precondition('If-Match header required for updates'); return; }
    const tags = header.split(',').map((t) => t.trim().replace(/^W\//, ''));
    if (tags.includes('*') || tags.includes(currentEtag)) return;
    throw ApiError.precondition('Resource has changed since it was read', { currentEtag, ifMatch: header });
}

module.exports = { ApiError, correlation, envelope, errorHandler, notFoundHandler, asyncRoute, paginate, encodeCursor, decodeCursor, etagOf, checkIfMatch };
