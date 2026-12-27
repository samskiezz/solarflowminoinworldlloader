/**
 * Common connector interface and HTTP plumbing.
 *
 * Every connector is `{ id, kind, name, configure(creds), test(), health(), capabilities() }`
 * plus its domain methods. The HTTP function is injectable: production uses
 * Node http/https (`httpRequest`), tests pass a mock. `asFetch(http)` adapts
 * the same function to the fetch-like signature the existing business
 * adapters (src/business/adapters) expect, so those are reused, not copied.
 */
'use strict';

const http = require('http');
const https = require('https');

/** Minimal HTTP client: `{ status, headers, text, json }`. Throws only on transport errors. */
function httpRequest(url, { method = 'GET', headers = {}, body = null, timeoutMs = 15000 } = {}) {
    return new Promise((resolve, reject) => {
        let target; try { target = new URL(url); } catch { return reject(new Error(`invalid url ${url}`)); }
        const mod = target.protocol === 'https:' ? https : http;
        const payload = body == null ? null : Buffer.isBuffer(body) ? body : typeof body === 'string' ? body : JSON.stringify(body);
        const h = { ...headers };
        if (payload != null && !h['content-type'] && typeof body !== 'string' && !Buffer.isBuffer(body)) h['content-type'] = 'application/json';
        if (payload != null) h['content-length'] = String(payload.length);
        const req = mod.request(target, { method, headers: h }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => { const text = Buffer.concat(chunks).toString('utf8'); let json = null; try { json = text ? JSON.parse(text) : null; } catch { json = null; } resolve({ status: res.statusCode, headers: res.headers, text, json }); });
        });
        req.setTimeout(timeoutMs, () => req.destroy(new Error('timeout')));
        req.on('error', reject);
        req.end(payload);
    });
}

/** Adapt an `http(url, opts)` function to the fetch-like function the business adapters take. */
function asFetch(httpFn) {
    return async (url, init = {}) => {
        const res = await httpFn(String(url), { method: init.method || 'GET', headers: init.headers || {}, body: init.body ?? null });
        return { ok: res.status >= 200 && res.status < 300, status: res.status, headers: res.headers, text: async () => res.text, json: async () => res.json };
    };
}

class ConnectorError extends Error { constructor(code, message, details = null) { super(message); this.code = code; this.details = details; } }

/**
 * Build a connector from a definition:
 *   { id, kind, name, docs, credentials: [{ key, label, secret, required }], capabilities: [{ id, access, data, description }],
 *     test(ctx), health(ctx), methods: { name(ctx, ...args) } }
 * ctx = { creds, http, now, state } where state persists between calls (cached tokens).
 */
function defineConnector(def) {
    const required = def.credentials.filter((c) => c.required !== false).map((c) => c.key);
    return {
        id: def.id, kind: def.kind, name: def.name, docs: def.docs || null,
        credentialFields: def.credentials,
        capabilities: () => def.capabilities,
        create({ http = httpRequest, now = () => Date.now() } = {}) {
            const ctx = { creds: null, http, now, state: {}, lastTest: null, lastHealth: null };
            const api = {
                id: def.id, kind: def.kind, name: def.name,
                capabilities: () => def.capabilities,
                credentialFields: () => def.credentials,
                /** Store credentials; returns which required fields are missing (empty = configured). */
                configure(creds) { ctx.creds = creds && typeof creds === 'object' ? { ...creds } : null; ctx.state = {}; return api.missing(); },
                missing() { return required.filter((k) => !(ctx.creds && ctx.creds[k] !== undefined && ctx.creds[k] !== null && ctx.creds[k] !== '')); },
                isConfigured() { return api.missing().length === 0; },
                /** Connection test: never throws; `{ ok, checkedAt, latencyMs, reason?, detail? }`. */
                async test() {
                    const started = ctx.now(); const missing = api.missing();
                    if (missing.length) return (ctx.lastTest = { ok: false, reason: 'not_configured', missing, checkedAt: new Date(started).toISOString(), latencyMs: 0 });
                    try { const detail = await def.test(ctx); return (ctx.lastTest = { ok: true, detail: detail ?? null, checkedAt: new Date(started).toISOString(), latencyMs: ctx.now() - started }); }
                    catch (e) { return (ctx.lastTest = { ok: false, reason: e.code || 'request_failed', message: e.message, detail: e.details || null, checkedAt: new Date(started).toISOString(), latencyMs: ctx.now() - started }); }
                },
                /** Health: a cheap probe; `{ status: healthy|degraded|failing, ... }`. */
                async health() {
                    const started = ctx.now();
                    if (!api.isConfigured()) return (ctx.lastHealth = { status: 'failing', reason: 'not_configured', checkedAt: new Date(started).toISOString(), latencyMs: 0 });
                    try { const detail = await (def.health || def.test)(ctx); const latencyMs = ctx.now() - started; return (ctx.lastHealth = { status: latencyMs > (def.degradedAfterMs || 5000) ? 'degraded' : 'healthy', detail: detail ?? null, checkedAt: new Date(started).toISOString(), latencyMs }); }
                    catch (e) { return (ctx.lastHealth = { status: 'failing', reason: e.code || 'request_failed', message: e.message, checkedAt: new Date(started).toISOString(), latencyMs: ctx.now() - started }); }
                },
                lastTest: () => ctx.lastTest, lastHealth: () => ctx.lastHealth
            };
            for (const [name, fn] of Object.entries(def.methods || {})) api[name] = (...args) => { if (!api.isConfigured()) throw new ConnectorError('not_configured', `${def.name} connector is not configured (missing: ${api.missing().join(', ')})`); return fn(ctx, ...args); };
            return api;
        }
    };
}

/** Throw a ConnectorError for a non-2xx response, carrying the status and the body's message if any. */
function expectOk(res, what) {
    if (res.status >= 200 && res.status < 300) return res.json ?? res.text;
    const msg = res.json && (res.json.message || res.json.error_description || res.json.error || res.json.Message || (res.json.error && res.json.error.message));
    throw new ConnectorError(res.status === 401 || res.status === 403 ? 'unauthorized' : res.status === 404 ? 'not_found' : res.status === 429 ? 'rate_limited' : 'http_error', `${what} failed with HTTP ${res.status}${msg ? `: ${typeof msg === 'string' ? msg : JSON.stringify(msg)}` : ''}`, { status: res.status });
}

const form = (obj) => new URLSearchParams(obj).toString();
const basic = (user, pass) => `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;

module.exports = { httpRequest, asFetch, defineConnector, ConnectorError, expectOk, form, basic };
