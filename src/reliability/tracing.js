/**
 * Structured logging, distributed tracing and trace-to-error navigation
 * (items 922–924).
 *
 * 922 createStructuredLogger(): one JSON object per line with timestamp,
 *     level, message, service, correlation/trace ids from the current async
 *     context and any extra fields; child loggers add bindings.
 * 923 W3C Trace Context: traceparent is parsed/validated/generated, every
 *     request gets a span, the context is carried with AsyncLocalStorage and
 *     propagationHeaders() produces the outbound headers.
 * 924 ErrorIndex keeps the last N errors keyed by trace and correlation id so
 *     an operator can jump from a trace id in a log line to the error.
 */
'use strict';

const crypto = require('crypto');
const { AsyncLocalStorage } = require('async_hooks');

const TRACEPARENT_RE = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;
const LEVELS = { error: 0, warn: 1, info: 2, http: 3, debug: 4 };
const storage = new AsyncLocalStorage();

// ------------------------------------------------------------ 923 trace

function newTraceId() { return crypto.randomBytes(16).toString('hex'); }
function newSpanId() { return crypto.randomBytes(8).toString('hex'); }

/** Parses a traceparent header; null when invalid per W3C Trace Context level 1. */
function parseTraceparent(header) {
    if (typeof header !== 'string') return null;
    const m = TRACEPARENT_RE.exec(header.trim().toLowerCase());
    if (!m) return null;
    const [, version, traceId, parentId, flags] = m;
    if (version === 'ff') return null;
    if (/^0{32}$/.test(traceId) || /^0{16}$/.test(parentId)) return null;
    return { version, traceId, parentId, flags, sampled: (parseInt(flags, 16) & 1) === 1 };
}

function formatTraceparent({ traceId, spanId, sampled = true }) {
    return `00-${traceId}-${spanId}-${sampled ? '01' : '00'}`;
}

/** Builds the trace context for an incoming request from its headers. */
function contextFromHeaders(headers = {}, { generateCorrelation = () => crypto.randomUUID() } = {}) {
    const parent = parseTraceparent(headers.traceparent);
    const traceId = parent ? parent.traceId : newTraceId();
    const correlationId = String(headers['x-correlation-id'] || headers['x-request-id'] || '').trim().slice(0, 128) || generateCorrelation();
    return { traceId, spanId: newSpanId(), parentId: parent ? parent.parentId : null, sampled: parent ? parent.sampled : true, correlationId, tracestate: typeof headers.tracestate === 'string' ? headers.tracestate.slice(0, 512) : null };
}

function getContext() { return storage.getStore() || null; }
function runWithContext(ctx, fn) { return storage.run(ctx, fn); }

/** Headers to add to an outbound HTTP call so the trace continues downstream. */
function propagationHeaders(ctx = getContext()) {
    if (!ctx) return {};
    const headers = { traceparent: formatTraceparent({ traceId: ctx.traceId, spanId: newSpanId(), sampled: ctx.sampled }), 'x-correlation-id': ctx.correlationId };
    if (ctx.tracestate) headers.tracestate = ctx.tracestate;
    return headers;
}

/** Express middleware: establishes the context, echoes ids on the response, logs the request. */
function tracingMiddleware({ logger = null, slowMs = 1000 } = {}) {
    return (req, res, next) => {
        const ctx = contextFromHeaders(req.headers);
        ctx.method = req.method; ctx.path = req.originalUrl || req.url; ctx.startedAt = Date.now();
        req.trace = ctx;
        req.id = req.id || ctx.correlationId;
        res.set('traceparent', formatTraceparent(ctx));
        res.set('x-correlation-id', ctx.correlationId);
        res.set('x-trace-id', ctx.traceId);
        if (logger) {
            res.on('finish', () => {
                const ms = Date.now() - ctx.startedAt;
                const level = res.statusCode >= 500 ? 'error' : ms >= slowMs ? 'warn' : 'http';
                runWithContext(ctx, () => logger[level]('request', { method: req.method, path: ctx.path, status: res.statusCode, ms, ip: req.ip }));
            });
        }
        runWithContext(ctx, () => next());
    };
}

// ------------------------------------------------------ 922 structured log

/**
 * createStructuredLogger({ sink, service, level, bindings })
 * `sink(line, record)` receives the JSON line; default writes to stdout.
 */
function createStructuredLogger({ sink = null, service = 'solarflow', level = 'info', bindings = {}, now = () => new Date(), redact = ['password', 'token', 'secret', 'authorization', 'apiKey'] } = {}) {
    const write = sink || ((line) => process.stdout.write(`${line}\n`));
    const threshold = LEVELS[level] === undefined ? LEVELS.info : LEVELS[level];
    const recent = [];

    function scrub(value, depth = 0) {
        if (!value || typeof value !== 'object' || depth > 4) return value;
        if (value instanceof Error) return { name: value.name, message: value.message, stack: value.stack, code: value.code };
        if (Array.isArray(value)) return value.slice(0, 50).map((v) => scrub(v, depth + 1));
        const out = {};
        for (const [k, v] of Object.entries(value)) out[k] = redact.some((r) => k.toLowerCase().includes(r.toLowerCase())) ? '[redacted]' : scrub(v, depth + 1);
        return out;
    }

    function make(extraBindings) {
        const bound = { ...bindings, ...extraBindings };
        const log = (lvl, message, fields = {}) => {
            if (LEVELS[lvl] > threshold) return null;
            const ctx = getContext();
            const record = { time: now().toISOString(), level: lvl, service, msg: String(message), ...bound };
            if (ctx) { record.traceId = ctx.traceId; record.spanId = ctx.spanId; record.correlationId = ctx.correlationId; if (ctx.parentId) record.parentId = ctx.parentId; }
            Object.assign(record, scrub(fields));
            const line = JSON.stringify(record);
            recent.push(record);
            if (recent.length > 200) recent.shift();
            write(line, record);
            return record;
        };
        const api = { level, service, child: (b) => make({ ...bound, ...b }), recent: () => recent.slice() };
        for (const lvl of Object.keys(LEVELS)) api[lvl] = (message, fields) => log(lvl, message, fields);
        return api;
    }
    return make({});
}

// ------------------------------------------------------ 924 error index

/** Bounded index of errors by trace id and correlation id, newest first. */
function createErrorIndex({ max = 500, now = Date.now } = {}) {
    const entries = [];
    const byTrace = new Map();
    const byCorrelation = new Map();

    function remember(key, map, entry) {
        if (!key) return;
        if (!map.has(key)) map.set(key, []);
        map.get(key).push(entry);
    }
    function forget(entry) {
        for (const [key, map] of [[entry.traceId, byTrace], [entry.correlationId, byCorrelation]]) {
            if (!key || !map.has(key)) continue;
            const list = map.get(key).filter((e) => e !== entry);
            if (list.length) map.set(key, list); else map.delete(key);
        }
    }

    function record(error, context = getContext() || {}) {
        const entry = {
            id: crypto.randomUUID(), at: now(), traceId: context.traceId || null, spanId: context.spanId || null, correlationId: context.correlationId || null,
            method: context.method || null, path: context.path || null, status: error && error.status ? error.status : 500,
            name: error && error.name ? error.name : 'Error', message: error && error.message ? error.message : String(error), code: error && error.code ? error.code : null,
            stack: error && error.stack ? String(error.stack).split('\n').slice(0, 12).join('\n') : null, fingerprint: crypto.createHash('sha1').update(`${error && error.name}|${error && error.message}|${context.path || ''}`).digest('hex').slice(0, 12)
        };
        entries.unshift(entry);
        remember(entry.traceId, byTrace, entry);
        remember(entry.correlationId, byCorrelation, entry);
        while (entries.length > max) forget(entries.pop());
        return entry;
    }

    /** Express error handler: records then hands over (never swallows). */
    function middleware() {
        return (error, req, res, next) => { record(error, req.trace || {}); if (res.headersSent) return next(error); res.set('x-trace-id', (req.trace && req.trace.traceId) || ''); return next(error); };
    }

    return {
        record, middleware,
        /** Chronological (oldest first) so a trace reads as a story. */
        byTrace: (traceId) => (byTrace.get(traceId) || []).slice(),
        byCorrelation: (id) => (byCorrelation.get(id) || []).slice(),
        recent: (n = 50) => entries.slice(0, n),
        /** Groups recent errors by fingerprint for a quick "what is failing" view. */
        summary(windowMs = 60 * 60 * 1000) {
            const since = now() - windowMs;
            const groups = new Map();
            for (const e of entries) {
                if (e.at < since) continue;
                const g = groups.get(e.fingerprint) || { fingerprint: e.fingerprint, name: e.name, message: e.message, path: e.path, count: 0, lastAt: e.at, traceIds: [] };
                g.count += 1; if (g.traceIds.length < 5 && e.traceId) g.traceIds.push(e.traceId);
                groups.set(e.fingerprint, g);
            }
            return { windowMs, total: [...groups.values()].reduce((s, g) => s + g.count, 0), groups: [...groups.values()].sort((a, b) => b.count - a.count) };
        },
        size: () => entries.length
    };
}

module.exports = { parseTraceparent, formatTraceparent, contextFromHeaders, getContext, runWithContext, propagationHeaders, tracingMiddleware, createStructuredLogger, createErrorIndex, newTraceId, newSpanId, LEVELS };
