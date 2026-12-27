/**
 * PlatformStore: the integration platform's collections (tokens, webhook
 * subscriptions, deliveries, operations, idempotency keys, usage counters,
 * connector installs, import queues, resource records) kept in memory and
 * persisted as one JSON document through the shared StateStore
 * (`src/data/StateStore.js`) so the platform works without a database.
 *
 * Every collection is an array of plain objects with an `id`; mutations go
 * through insert/update/remove so the document is written after each change.
 * Writes are coalesced: many mutations in one tick produce one file write.
 */
'use strict';

const crypto = require('crypto');

const KEY = 'platform';
const COLLECTIONS = ['tokens', 'subscriptions', 'deliveries', 'deadLetters', 'operations', 'idempotency', 'usage', 'installs', 'imports', 'records', 'events', 'telemetry', 'devices', 'chargers'];

class PlatformStore {
    constructor(stateStore, { key = KEY } = {}) {
        this.state = stateStore;
        this.key = key;
        this.doc = { version: 1, settings: {} };
        for (const c of COLLECTIONS) this.doc[c] = [];
        this.pending = null;
        this.loaded = false;
    }

    async load() {
        if (this.state) {
            const saved = await this.state.get(this.key);
            if (saved && typeof saved === 'object') {
                for (const c of COLLECTIONS) if (Array.isArray(saved[c])) this.doc[c] = saved[c];
                if (saved.settings && typeof saved.settings === 'object') this.doc.settings = saved.settings;
            }
        }
        this.loaded = true;
        return this;
    }

    /** Coalesced persist: resolves once the current batch of mutations is on disk. */
    save() {
        if (!this.state) return Promise.resolve();
        if (!this.pending) {
            this.pending = new Promise((resolve) => setImmediate(() => {
                const snapshot = JSON.parse(JSON.stringify(this.doc));
                this.pending = null;
                resolve(this.state.set(this.key, snapshot).catch(() => null));
            }));
        }
        return this.pending;
    }

    col(name) {
        if (!Array.isArray(this.doc[name])) this.doc[name] = [];
        return this.doc[name];
    }

    /** Settings (policies such as api.rateLimitPerMin) with defaults supplied by the caller. */
    setting(name, fallback) { const v = this.doc.settings[name]; return v === undefined || v === null ? fallback : v; }
    setSetting(name, value) { this.doc.settings[name] = value; this.save(); return value; }

    static id(prefix = 'id') { return `${prefix}_${crypto.randomBytes(8).toString('hex')}`; }

    find(name, predicate) { return this.col(name).filter(predicate); }
    get(name, id) { return this.col(name).find((r) => r.id === id) || null; }

    insert(name, record) {
        const row = { id: record.id || PlatformStore.id(name.slice(0, 3)), ...record };
        this.col(name).push(row);
        this.save();
        return row;
    }

    update(name, id, patch) {
        const row = this.get(name, id);
        if (!row) return null;
        Object.assign(row, typeof patch === 'function' ? patch(row) || {} : patch);
        this.save();
        return row;
    }

    remove(name, id) {
        const rows = this.col(name);
        const index = rows.findIndex((r) => r.id === id);
        if (index < 0) return false;
        rows.splice(index, 1);
        this.save();
        return true;
    }
}

module.exports = { PlatformStore, COLLECTIONS };
