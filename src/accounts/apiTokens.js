/**
 * Service accounts and API tokens (items 35-38): org-scoped machine
 * identities, tokens shown once and stored hashed, expiry, scopes with a
 * `requireScope` check, and a per-token usage history (ring buffer plus
 * counters) recorded on every authenticated request.
 */
'use strict';

const { HttpError, newId, randomToken, sha256, timingEqual } = require('./store');

const SCOPES = ['jobs:read', 'jobs:write', 'customers:read', 'customers:write', 'documents:read', 'documents:write', 'telemetry:write', 'reports:read', 'webhooks:manage', 'scim', 'admin'];
const USAGE_RING = 200;

class ApiTokenService {
    constructor(store, { users, orgs }) {
        this.store = store;
        this.users = users;
        this.orgs = orgs;
        this.accounts = store.collection('service_accounts');
        this.tokens = store.collection('api_tokens');
        this.usage = store.collection('api_token_usage');
    }

    static get SCOPES() { return SCOPES; }

    requireAccount(id) {
        const account = this.accounts.get(id);
        if (!account) throw new HttpError(404, 'Service account not found');
        return account;
    }

    /** Item 35 */
    async createAccount(orgId, { name, description = null, actorId }) {
        this.orgs.require(orgId);
        if (!name || !String(name).trim()) throw new HttpError(400, 'name is required');
        const account = { id: newId('svc'), orgId, name: String(name).trim().slice(0, 80), description: description ? String(description).slice(0, 300) : null, status: 'active', createdBy: actorId, createdAt: this.store.iso() };
        await this.accounts.put(account);
        await this.store.audit({ type: 'serviceAccount.created', orgId, actorId, serviceAccountId: account.id });
        return account;
    }

    listAccounts(orgId) {
        return this.accounts.find((a) => a.orgId === orgId).map((a) => ({ ...a, tokens: this.tokens.find((t) => t.serviceAccountId === a.id && !t.revokedAt).length }));
    }

    async disableAccount(id, actorId) {
        const account = this.requireAccount(id);
        account.status = 'disabled';
        await this.accounts.put(account);
        for (const t of this.tokens.find((t) => t.serviceAccountId === id && !t.revokedAt)) await this.revokeToken(t.id, { actorId, reason: 'service account disabled' });
        await this.store.audit({ type: 'serviceAccount.disabled', orgId: account.orgId, actorId, serviceAccountId: id });
        return account;
    }

    validateScopes(scopes) {
        if (!Array.isArray(scopes) || !scopes.length) throw new HttpError(400, 'At least one scope is required');
        const clean = [...new Set(scopes)];
        for (const s of clean) if (!SCOPES.includes(s)) throw new HttpError(400, `Unknown scope ${s}; valid scopes: ${SCOPES.join(', ')}`);
        return clean;
    }

    /** Items 36-37: the raw token is returned exactly once. */
    async createToken(serviceAccountId, { name = 'token', scopes, expiresInDays = 90, actorId }) {
        const account = this.requireAccount(serviceAccountId);
        if (account.status !== 'active') throw new HttpError(409, 'Service account is disabled');
        const clean = this.validateScopes(scopes);
        if (!Number.isFinite(expiresInDays) || expiresInDays < 1 || expiresInDays > 730) throw new HttpError(400, 'expiresInDays must be 1-730');
        const id = newId('tok');
        const secret = randomToken(32);
        const raw = `sf_${id.slice(4)}_${secret}`;
        const token = { id, serviceAccountId, orgId: account.orgId, name: String(name).slice(0, 80), scopes: clean, prefix: raw.slice(0, 12), hash: sha256(raw), createdBy: actorId, createdAt: this.store.iso(), expiresAt: this.store.iso(this.store.now() + expiresInDays * 86400000), lastUsedAt: null, uses: 0, revokedAt: null };
        await this.tokens.put(token);
        await this.store.audit({ type: 'apiToken.created', orgId: account.orgId, actorId, tokenId: id, scopes: clean, expiresAt: token.expiresAt });
        return { token: this.publicToken(token), raw };
    }

    publicToken(token) { const copy = { ...token, expired: Date.parse(token.expiresAt) <= this.store.now() }; delete copy.hash; return copy; }

    listTokens(serviceAccountId) { return this.tokens.find((t) => t.serviceAccountId === serviceAccountId).map((t) => this.publicToken(t)); }

    async revokeToken(tokenId, { actorId = null, reason = 'revoked' } = {}) {
        const token = this.tokens.get(tokenId);
        if (!token) throw new HttpError(404, 'Token not found');
        if (token.revokedAt) return this.publicToken(token);
        token.revokedAt = this.store.iso(); token.revokedReason = reason;
        await this.tokens.put(token);
        await this.store.audit({ type: 'apiToken.revoked', orgId: token.orgId, actorId, tokenId, reason });
        return this.publicToken(token);
    }

    /** Rotation: a new token with the same scopes; the old one keeps working for `graceMinutes`. */
    async rotateToken(tokenId, { actorId, graceMinutes = 60, expiresInDays = 90 }) {
        const old = this.tokens.get(tokenId);
        if (!old || old.revokedAt) throw new HttpError(404, 'Token not found');
        const fresh = await this.createToken(old.serviceAccountId, { name: old.name, scopes: old.scopes, expiresInDays, actorId });
        old.expiresAt = this.store.iso(Math.min(Date.parse(old.expiresAt), this.store.now() + graceMinutes * 60000));
        old.rotatedTo = fresh.token.id;
        await this.tokens.put(old);
        return fresh;
    }

    /** Resolves a bearer token to its principal, or throws 401 with the precise reason (expired, revoked, unknown). */
    async authenticate(raw) {
        const value = String(raw || '');
        if (!value.startsWith('sf_')) throw new HttpError(401, 'Not an API token');
        const hash = sha256(value);
        const token = this.tokens.findOne((t) => timingEqual(t.hash, hash));
        if (!token) throw new HttpError(401, 'Unknown API token');
        if (token.revokedAt) throw new HttpError(401, 'API token revoked');
        if (Date.parse(token.expiresAt) <= this.store.now()) throw new HttpError(401, 'API token expired');
        const account = this.accounts.get(token.serviceAccountId);
        if (!account || account.status !== 'active') throw new HttpError(401, 'Service account disabled');
        return { tokenId: token.id, serviceAccountId: account.id, orgId: account.orgId, scopes: token.scopes, name: account.name, kind: 'service' };
    }

    hasScope(principal, scope) {
        return principal.scopes.includes('admin') || principal.scopes.includes(scope) || principal.scopes.includes(`${scope.split(':')[0]}:write`) && scope.endsWith(':read');
    }

    requireScope(principal, scope) {
        if (!this.hasScope(principal, scope)) throw new HttpError(403, `Token lacks the ${scope} scope`);
    }

    /** Item 38: usage history per token. */
    async recordUsage(tokenId, { method, path, status, ip = null }) {
        const token = this.tokens.get(tokenId);
        if (!token) return null;
        token.uses += 1; token.lastUsedAt = this.store.iso(); token.lastIp = ip;
        await this.tokens.put(token);
        const log = this.usage.get(tokenId) || { id: tokenId, entries: [], byDay: {} };
        log.entries.push({ at: token.lastUsedAt, method, path: String(path).slice(0, 200), status, ip });
        if (log.entries.length > USAGE_RING) log.entries.splice(0, log.entries.length - USAGE_RING);
        const day = token.lastUsedAt.slice(0, 10);
        log.byDay[day] = (log.byDay[day] || 0) + 1;
        await this.usage.put(log);
        return log;
    }

    usageHistory(tokenId, { limit = 50 } = {}) {
        const token = this.tokens.get(tokenId);
        if (!token) throw new HttpError(404, 'Token not found');
        const log = this.usage.get(tokenId) || { entries: [], byDay: {} };
        return { tokenId, uses: token.uses, lastUsedAt: token.lastUsedAt, lastIp: token.lastIp || null, byDay: log.byDay, recent: log.entries.slice(-limit).reverse() };
    }

    /** Tokens expiring within `days`, for reminders. */
    expiring(orgId, { days = 14 } = {}) {
        const horizon = this.store.now() + days * 86400000;
        return this.tokens.find((t) => t.orgId === orgId && !t.revokedAt && Date.parse(t.expiresAt) > this.store.now() && Date.parse(t.expiresAt) <= horizon).map((t) => this.publicToken(t));
    }
}

module.exports = { ApiTokenService, SCOPES };
