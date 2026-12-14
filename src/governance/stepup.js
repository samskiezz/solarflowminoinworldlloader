/**
 * Privileged action re-authentication (855) and two-person administrator
 * approval (856).
 *
 * Step-up: a privileged route is wrapped with `requireRecentAuth()`. The
 * request passes when the bearer token's `auth_time` claim is recent
 * enough, or when the caller presents an `X-Reauth-Token` – a short-lived
 * JWT with `purpose: 'reauth'` minted by `issueReauthToken()` after the
 * user re-entered their password. Otherwise the answer is 401 with
 * `error: 'step_up_required'` so the client knows to prompt.
 *
 * Approval queue: an administrator proposes an action; a *different*
 * administrator must approve before `execute()` runs the handler. Requests
 * expire, can be rejected, and every transition is recorded.
 */
'use strict';

const crypto = require('crypto');
const jwt = require('jsonwebtoken');

const nowSeconds = () => Math.floor(Date.now() / 1000);

function userKey(user) {
    return user ? String(user.userId ?? user.id ?? user.sub ?? user.email ?? '') : '';
}

/**
 * Mints a re-authentication proof for `user`. Callers verify the password
 * (or a second factor) before calling this.
 */
function issueReauthToken(user, options = {}) {
    const ttl = Number(options.ttlSeconds || 300);
    const payload = { purpose: 'reauth', userId: user.userId ?? user.id, email: user.email, role: user.role, auth_time: nowSeconds() };
    return jwt.sign(payload, options.secret, { expiresIn: ttl, issuer: options.issuer, jwtid: crypto.randomBytes(8).toString('hex') });
}

/**
 * @param {object} options
 * @param {number} options.maxAgeSeconds   how fresh the authentication must be
 * @param {string} options.secret           JWT secret (config.auth.jwtSecret)
 * @param {string} [options.issuer]
 * @param {function} [options.onDecision]   (req, decision) hook for audit logging
 */
function requireRecentAuth(options = {}) {
    const maxAge = Number(options.maxAgeSeconds || 300);
    return (req, res, next) => {
        const decision = checkRecentAuth(req, { ...options, maxAgeSeconds: maxAge });
        if (typeof options.onDecision === 'function') options.onDecision(req, decision);
        if (decision.ok) { req.stepUp = decision; return next(); }
        return res.status(401).json({ error: 'step_up_required', reason: decision.reason, maxAgeSeconds: maxAge });
    };
}

/** Pure decision function used by the middleware (and tests). */
function checkRecentAuth(req, options) {
    const user = req.user;
    if (!user) return { ok: false, reason: 'not_authenticated' };
    const now = typeof options.now === 'function' ? options.now() : nowSeconds();
    const maxAge = Number(options.maxAgeSeconds || 300);
    if (Number.isFinite(Number(user.auth_time)) && now - Number(user.auth_time) <= maxAge) {
        return { ok: true, method: 'auth_time', ageSeconds: now - Number(user.auth_time) };
    }
    const header = req.headers && (req.headers['x-reauth-token'] || '');
    if (!header) return { ok: false, reason: user.auth_time ? 'auth_time_too_old' : 'no_auth_time' };
    try {
        const claims = jwt.verify(String(header), options.secret, options.issuer ? { issuer: options.issuer } : {});
        if (claims.purpose !== 'reauth') return { ok: false, reason: 'wrong_token_purpose' };
        if (userKey(claims) !== userKey(user)) return { ok: false, reason: 'reauth_token_subject_mismatch' };
        if (now - Number(claims.auth_time || 0) > maxAge) return { ok: false, reason: 'reauth_token_too_old' };
        return { ok: true, method: 'reauth_token', ageSeconds: now - Number(claims.auth_time) };
    } catch (error) {
        return { ok: false, reason: error.name === 'TokenExpiredError' ? 'reauth_token_expired' : 'reauth_token_invalid' };
    }
}

// ----------------------------------------------------------- approval queue

const STATES = ['pending', 'approved', 'rejected', 'executed', 'expired', 'failed'];

class ApprovalQueue {
    /**
     * @param {object} options
     * @param {object} [options.store]        StateStore-like; persisted under `key`
     * @param {string} [options.key]
     * @param {number} [options.ttlMs]        how long a request may wait (default 24h)
     * @param {function} [options.onEvent]    (event) hook for the audit log
     */
    constructor(options = {}) {
        this.store = options.store || null;
        this.key = options.key || 'governance_approvals';
        this.ttlMs = Number(options.ttlMs || 24 * 3600 * 1000);
        this.onEvent = options.onEvent || (() => {});
        this.handlers = new Map();
        this.items = [];
        this.loaded = !this.store;
    }

    async load() {
        if (this.loaded) return this.items;
        this.items = (await this.store.get(this.key)) || [];
        this.loaded = true;
        return this.items;
    }

    async save() { if (this.store) await this.store.set(this.key, this.items); }

    /** Registers the privileged operation that an approved request will run. */
    register(action, handler) { this.handlers.set(action, handler); return this; }

    async request(input) {
        await this.load();
        if (!input || !input.action || !this.handlers.has(input.action)) { const e = new Error('Unknown privileged action'); e.status = 400; throw e; }
        const requestedBy = userKey(input.requestedBy);
        if (!requestedBy) { const e = new Error('requestedBy is required'); e.status = 400; throw e; }
        const item = {
            id: crypto.randomUUID(), action: input.action, params: input.params || {}, reason: input.reason || '',
            requestedBy, status: 'pending', createdAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + this.ttlMs).toISOString(), history: [{ at: new Date().toISOString(), by: requestedBy, to: 'pending' }]
        };
        this.items.push(item);
        await this.save();
        this.onEvent({ type: 'approval.requested', id: item.id, action: item.action, by: requestedBy });
        return item;
    }

    get(id) { return this.items.find((i) => i.id === id) || null; }

    async list(filter = {}) {
        await this.load();
        this.expireStale();
        return this.items.filter((i) => !filter.status || i.status === filter.status).map((i) => ({ ...i }));
    }

    expireStale() {
        const now = Date.now();
        for (const item of this.items) {
            if (item.status === 'pending' && Date.parse(item.expiresAt) < now) this.transition(item, 'expired', 'system');
        }
    }

    transition(item, to, by, extra = {}) {
        if (!STATES.includes(to)) throw new Error(`Unknown state ${to}`);
        item.status = to;
        item.history.push({ at: new Date().toISOString(), by, to, ...extra });
        this.onEvent({ type: `approval.${to}`, id: item.id, action: item.action, by });
    }

    async approve(id, approver) {
        await this.load();
        this.expireStale();
        const item = this.get(id);
        const by = userKey(approver);
        if (!item) { const e = new Error('Approval request not found'); e.status = 404; throw e; }
        if (item.status !== 'pending') { const e = new Error(`Request is ${item.status}`); e.status = 409; throw e; }
        // The two-person rule: the proposer can never approve their own request.
        if (by === item.requestedBy) { const e = new Error('Requester cannot approve their own request'); e.status = 403; throw e; }
        if (!approver || approver.role !== 'admin') { const e = new Error('Approver must be an administrator'); e.status = 403; throw e; }
        item.approvedBy = by;
        this.transition(item, 'approved', by);
        await this.save();
        return item;
    }

    async reject(id, approver, reason = '') {
        await this.load();
        const item = this.get(id);
        if (!item) { const e = new Error('Approval request not found'); e.status = 404; throw e; }
        if (item.status !== 'pending') { const e = new Error(`Request is ${item.status}`); e.status = 409; throw e; }
        this.transition(item, 'rejected', userKey(approver), { reason });
        await this.save();
        return item;
    }

    /** Runs the registered handler once the request is approved. */
    async execute(id, executor) {
        await this.load();
        const item = this.get(id);
        if (!item) { const e = new Error('Approval request not found'); e.status = 404; throw e; }
        if (item.status !== 'approved') { const e = new Error(`Request is ${item.status}, not approved`); e.status = 409; throw e; }
        const handler = this.handlers.get(item.action);
        try {
            const result = await handler(item.params, { request: item, executor });
            item.result = result === undefined ? null : result;
            this.transition(item, 'executed', userKey(executor));
        } catch (error) {
            item.error = error.message;
            this.transition(item, 'failed', userKey(executor), { error: error.message });
            await this.save();
            throw error;
        }
        await this.save();
        return item;
    }
}

module.exports = { requireRecentAuth, checkRecentAuth, issueReauthToken, ApprovalQueue, STATES, userKey };
