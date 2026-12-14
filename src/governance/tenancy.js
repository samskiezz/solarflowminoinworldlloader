/**
 * Tenant isolation (851).
 *
 * Every record written through a TenantScopedStore is stamped with the
 * tenant it belongs to and stored under a tenant-namespaced key. Reads
 * refuse to return a record stamped for another tenant even if a caller
 * manages to compute the foreign key, and `verifyIsolation()` scans the
 * whole backing store for records whose stamp disagrees with their
 * namespace (the classic "leak" that appears after a bad migration).
 */
'use strict';

const TENANT_ID = /^[a-zA-Z0-9_-]{1,40}$/;
const PREFIX = 'tenant';

class TenantIsolationError extends Error {
    constructor(message, details = {}) {
        super(message);
        this.name = 'TenantIsolationError';
        this.status = 403;
        this.details = details;
    }
}

function assertTenantId(tenantId) {
    if (typeof tenantId !== 'string' || !TENANT_ID.test(tenantId)) {
        throw new TenantIsolationError('Invalid tenant id', { tenantId: String(tenantId).slice(0, 40) });
    }
    return tenantId;
}

/** Parses `tenant__<id>__<key>` back into its parts, or null. */
function parseKey(fullKey) {
    const match = /^tenant__([a-zA-Z0-9_-]+)__(.+)$/.exec(fullKey);
    return match ? { tenantId: match[1], key: match[2] } : null;
}

class TenantScopedStore {
    /**
     * @param {object} store  StateStore-like (get/set/remove/keys)
     * @param {string} tenantId
     */
    constructor(store, tenantId) {
        this.store = store;
        this.tenantId = assertTenantId(tenantId);
    }

    fullKey(key) {
        if (typeof key !== 'string' || !/^[a-zA-Z0-9_.-]{1,60}$/.test(key)) throw new Error('Invalid record key');
        return `${PREFIX}__${this.tenantId}__${key}`;
    }

    async get(key) {
        const record = await this.store.get(this.fullKey(key));
        if (record === null || record === undefined) return null;
        if (!record || typeof record !== 'object' || record.tenantId !== this.tenantId) {
            throw new TenantIsolationError('Cross-tenant access refused', { key, expected: this.tenantId, found: record && record.tenantId });
        }
        return record;
    }

    async set(key, value) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Records must be objects');
        if (value.tenantId !== undefined && value.tenantId !== this.tenantId) {
            throw new TenantIsolationError('Record is stamped for another tenant', { key, expected: this.tenantId, found: value.tenantId });
        }
        const record = { ...value, tenantId: this.tenantId };
        await this.store.set(this.fullKey(key), record);
        return record;
    }

    async remove(key) {
        // A remove must also respect isolation: refuse to delete foreign data.
        await this.get(key);
        return this.store.remove(this.fullKey(key));
    }

    async keys() {
        const all = await this.store.keys();
        const prefix = `${PREFIX}__${this.tenantId}__`;
        return all.filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length));
    }

    async list() {
        const out = [];
        for (const key of await this.keys()) out.push({ key, record: await this.get(key) });
        return out;
    }
}

/**
 * Scans the backing store for tenant records whose stamp does not match the
 * namespace they live in. Returns a report the dashboard can show.
 */
async function verifyIsolation(store) {
    const keys = await store.keys();
    const tenants = new Map();
    const leaks = [];
    let scanned = 0;
    for (const fullKey of keys) {
        const parsed = parseKey(fullKey);
        if (!parsed) continue;
        scanned += 1;
        const record = await store.get(fullKey);
        const found = record && typeof record === 'object' ? record.tenantId : undefined;
        tenants.set(parsed.tenantId, (tenants.get(parsed.tenantId) || 0) + 1);
        if (found !== parsed.tenantId) leaks.push({ key: fullKey, namespace: parsed.tenantId, stamped: found === undefined ? null : found });
    }
    return {
        verifiedAt: new Date().toISOString(),
        scanned,
        tenants: [...tenants].map(([tenantId, records]) => ({ tenantId, records })),
        leaks,
        ok: leaks.length === 0
    };
}

/** Resolves the tenant a request acts for: the token claim wins over the header. */
function tenantOf(req) {
    const claim = req.user && (req.user.tenantId || req.user.tenant);
    const header = req.headers && req.headers['x-tenant-id'];
    const id = claim || header;
    return id && TENANT_ID.test(String(id)) ? String(id) : null;
}

/** Express middleware: attaches `req.tenant` (a TenantScopedStore) or answers 400. */
function tenantMiddleware(store) {
    return (req, res, next) => {
        const tenantId = tenantOf(req);
        if (!tenantId) return res.status(400).json({ error: 'Tenant not identified' });
        req.tenantId = tenantId;
        req.tenant = new TenantScopedStore(store, tenantId);
        return next();
    };
}

module.exports = { TenantScopedStore, TenantIsolationError, verifyIsolation, tenantOf, tenantMiddleware, parseKey, assertTenantId };
