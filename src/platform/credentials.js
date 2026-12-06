/**
 * Scoped integration credentials (806), rotation with a grace period (807),
 * per-integration rate limits keyed by token (808), usage counters per
 * token/route/day (809) and the sandbox flag (824).
 *
 * Token format: `sf_<live|sandbox>_<id>.<secret>`. Only sha256(secret) is
 * stored; the plaintext is shown once at creation/rotation. A rotated token
 * keeps its previous hash until `graceUntil` so integrations can roll over.
 */
'use strict';

const crypto = require('crypto');
const { ApiError } = require('./errors');

const DEFAULT_POLICY = { 'api.rateLimitPerMin': 600, 'api.credentialRotationDays': 90, 'api.webhookRetries': 5, 'api.deprecationNoticeDays': 180 };
const KNOWN_SCOPES = ['projects:read', 'projects:write', 'webhooks:read', 'webhooks:write', 'usage:read', 'integrations:read', 'integrations:manage', 'imports:write', 'telemetry:read', 'telemetry:write', 'operations:read'];
const USER_SCOPES = { admin: ['*'], manager: ['projects:read', 'projects:write', 'webhooks:read', 'webhooks:write', 'usage:read', 'integrations:read', 'imports:write', 'telemetry:read', 'operations:read'], user: ['projects:read', 'usage:read', 'operations:read', 'telemetry:read'] };

const hash = (secret) => crypto.createHash('sha256').update(secret).digest('hex');
const safeEqual = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

function scopeSatisfied(granted, wanted) {
    return granted.includes('*') || granted.includes(wanted) || granted.includes(`${wanted.split(':')[0]}:*`) || (wanted.endsWith(':read') && granted.includes(`${wanted.split(':')[0]}:write`));
}

class CredentialService {
    constructor(store, { security = null, now = () => Date.now() } = {}) {
        this.store = store; this.security = security; this.now = now;
        this.windows = new Map(); // tokenId -> { start, count }
    }

    policy(name) { return this.store.setting(name, DEFAULT_POLICY[name]); }

    publicToken(t) {
        const rotationDays = this.policy('api.credentialRotationDays');
        const since = new Date(t.rotatedAt || t.createdAt).getTime();
        const rotationDueAt = new Date(since + rotationDays * 86400000).toISOString();
        return { id: t.id, name: t.name, scopes: t.scopes, sandbox: t.sandbox, rateLimitPerMin: t.rateLimitPerMin, installId: t.installId || null, createdAt: t.createdAt, rotatedAt: t.rotatedAt || null, expiresAt: t.expiresAt || null, revokedAt: t.revokedAt || null, lastUsedAt: t.lastUsedAt || null, rotationDueAt, rotationDue: this.now() >= new Date(rotationDueAt).getTime(), grace: t.previous ? { until: t.previous.graceUntil } : null, prefix: t.prefix };
    }

    validateScopes(scopes) {
        if (!Array.isArray(scopes) || !scopes.length) throw ApiError.validation({ scopes: 'At least one scope is required' });
        const bad = scopes.filter((s) => !KNOWN_SCOPES.includes(s) && !/^[a-z]+:\*$/.test(s));
        if (bad.length) throw ApiError.validation({ scopes: `Unknown scopes: ${bad.join(', ')}`, known: KNOWN_SCOPES });
        return [...new Set(scopes)];
    }

    mint(id, sandbox) {
        const secret = crypto.randomBytes(24).toString('hex');
        return { plaintext: `sf_${sandbox ? 'sandbox' : 'live'}_${id}.${secret}`, hash: hash(secret) };
    }

    create({ name, scopes, sandbox = false, rateLimitPerMin = null, expiresInDays = null, installId = null, createdBy = null }) {
        if (!name || typeof name !== 'string') throw ApiError.validation({ name: 'A name is required' });
        const id = `tok_${crypto.randomBytes(6).toString('hex')}`;
        const { plaintext, hash: h } = this.mint(id, Boolean(sandbox));
        const createdAt = new Date(this.now()).toISOString();
        const row = this.store.insert('tokens', { id, name: name.trim().slice(0, 120), scopes: this.validateScopes(scopes), sandbox: Boolean(sandbox), rateLimitPerMin: rateLimitPerMin ? Math.max(1, Math.min(100000, Number(rateLimitPerMin))) : null, hash: h, prefix: plaintext.slice(0, plaintext.indexOf('.') + 5), createdAt, createdBy, installId, expiresAt: expiresInDays ? new Date(this.now() + Number(expiresInDays) * 86400000).toISOString() : null, revokedAt: null, previous: null, lastUsedAt: null });
        return { token: plaintext, ...this.publicToken(row) };
    }

    list({ installId = null, includeRevoked = false } = {}) {
        return this.store.col('tokens').filter((t) => (includeRevoked || !t.revokedAt) && (!installId || t.installId === installId)).map((t) => this.publicToken(t));
    }

    revoke(id, reason = 'revoked') {
        const t = this.store.get('tokens', id);
        if (!t) throw ApiError.notFound('Token');
        if (!t.revokedAt) this.store.update('tokens', id, { revokedAt: new Date(this.now()).toISOString(), revokedReason: reason, previous: null });
        return this.publicToken(t);
    }

    /** New secret now; the old secret keeps working until graceUntil (default 24h, max 30 days). */
    rotate(id, { graceSeconds = 86400 } = {}) {
        const t = this.store.get('tokens', id);
        if (!t || t.revokedAt) throw ApiError.notFound('Token');
        const grace = Math.max(0, Math.min(30 * 86400, Number(graceSeconds) || 0));
        const { plaintext, hash: h } = this.mint(id, t.sandbox);
        const nowIso = new Date(this.now()).toISOString();
        this.store.update('tokens', id, { previous: grace > 0 ? { hash: t.hash, graceUntil: new Date(this.now() + grace * 1000).toISOString() } : null, hash: h, prefix: plaintext.slice(0, plaintext.indexOf('.') + 5), rotatedAt: nowIso });
        return { token: plaintext, ...this.publicToken(t) };
    }

    /** Resolve a bearer value to an auth context, or throw 401. */
    authenticate(bearer) {
        if (!bearer) throw ApiError.unauthorized();
        if (bearer.startsWith('sf_')) {
            const m = bearer.match(/^sf_(live|sandbox)_(tok_[0-9a-f]+)\.([0-9a-f]+)$/);
            if (!m) throw ApiError.unauthorized('Malformed integration token');
            const t = this.store.get('tokens', m[2]);
            if (!t) throw ApiError.unauthorized('Unknown integration token');
            if (t.revokedAt) throw new ApiError(401, 'token_revoked', 'Integration token has been revoked');
            if (t.expiresAt && this.now() >= new Date(t.expiresAt).getTime()) throw new ApiError(401, 'token_expired', 'Integration token has expired');
            const h = hash(m[3]);
            let viaGrace = false;
            if (!safeEqual(h, t.hash)) {
                const prev = t.previous;
                if (prev && safeEqual(h, prev.hash) && this.now() < new Date(prev.graceUntil).getTime()) viaGrace = true;
                else throw ApiError.unauthorized('Invalid integration token');
            }
            if ((m[1] === 'sandbox') !== Boolean(t.sandbox)) throw ApiError.unauthorized('Token environment mismatch');
            t.lastUsedAt = new Date(this.now()).toISOString();
            return { kind: 'token', id: t.id, name: t.name, scopes: t.scopes, sandbox: Boolean(t.sandbox), namespace: t.sandbox ? 'sandbox' : 'live', rateLimitPerMin: t.rateLimitPerMin || this.policy('api.rateLimitPerMin'), viaGrace, installId: t.installId || null };
        }
        if (!this.security) throw ApiError.unauthorized('Integration token required');
        const user = this.security.validateJWT(bearer); // throws { status: 401 }
        const scopes = USER_SCOPES[user.role] || USER_SCOPES.user;
        return { kind: 'user', id: `user_${user.userId}`, name: user.email || String(user.userId), role: user.role, scopes, sandbox: false, namespace: 'live', rateLimitPerMin: this.policy('api.rateLimitPerMin'), user };
    }

    requireScopes(auth, scopes) {
        const missing = scopes.filter((s) => !scopeSatisfied(auth.scopes, s));
        if (missing.length) throw ApiError.forbidden('Token lacks the required scope', { required: scopes, missing, granted: auth.scopes });
    }

    /** Fixed one-minute window per principal; returns headers and throws 429 when exhausted. */
    rateLimit(auth) {
        const limit = auth.rateLimitPerMin;
        const now = this.now();
        const minute = Math.floor(now / 60000);
        let w = this.windows.get(auth.id);
        if (!w || w.minute !== minute) { w = { minute, count: 0 }; this.windows.set(auth.id, w); }
        w.count++;
        const resetAt = (minute + 1) * 60;
        const headers = { 'X-RateLimit-Limit': String(limit), 'X-RateLimit-Remaining': String(Math.max(0, limit - w.count)), 'X-RateLimit-Reset': String(resetAt) };
        if (w.count > limit) throw ApiError.rateLimited(Math.max(1, resetAt - Math.floor(now / 1000)), { limit, windowSeconds: 60, principal: auth.id });
        if (this.windows.size > 10000) for (const [k, v] of this.windows) if (v.minute !== minute) this.windows.delete(k);
        return headers;
    }

    /** Usage counter per token/route/day (persisted). */
    recordUsage(auth, route, statusCode, ms) {
        const day = new Date(this.now()).toISOString().slice(0, 10);
        const id = `use_${day}_${auth ? auth.id : 'anon'}_${route}`;
        const row = this.store.get('usage', id);
        const isError = statusCode >= 400;
        if (row) { row.count++; if (isError) row.errors++; row.ms += ms; row.lastAt = new Date(this.now()).toISOString(); row.lastStatus = statusCode; this.store.save(); }
        else this.store.insert('usage', { id, day, principal: auth ? auth.id : 'anon', principalName: auth ? auth.name : null, kind: auth ? auth.kind : 'anon', sandbox: Boolean(auth && auth.sandbox), route, count: 1, errors: isError ? 1 : 0, ms, lastAt: new Date(this.now()).toISOString(), lastStatus: statusCode });
    }

    usage({ principal = null, from = null, to = null, groupBy = 'route' } = {}) {
        const rows = this.store.col('usage').filter((r) => (!principal || r.principal === principal) && (!from || r.day >= from) && (!to || r.day <= to));
        const key = { route: (r) => r.route, day: (r) => r.day, token: (r) => r.principal, principal: (r) => r.principal }[groupBy] || ((r) => r.route);
        const groups = {};
        for (const r of rows) { const k = key(r); const g = groups[k] || (groups[k] = { key: k, count: 0, errors: 0, ms: 0, name: r.principalName || null }); g.count += r.count; g.errors += r.errors; g.ms += r.ms; }
        const series = Object.values(groups).map((g) => ({ ...g, avgMs: g.count ? Math.round(g.ms / g.count) : 0, errorRate: g.count ? Number((g.errors / g.count).toFixed(4)) : 0 })).sort((a, b) => b.count - a.count);
        return { groupBy, from, to, principal, totals: { requests: rows.reduce((s, r) => s + r.count, 0), errors: rows.reduce((s, r) => s + r.errors, 0) }, series };
    }
}

module.exports = { CredentialService, KNOWN_SCOPES, USER_SCOPES, DEFAULT_POLICY, scopeSatisfied, hash };
