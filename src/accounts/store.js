/**
 * Accounts persistence: named collections of records kept in the shared
 * StateStore (one JSON document per collection, written through on every
 * change) with an in-memory index for reads. No database is required.
 */
'use strict';

const crypto = require('crypto');

class HttpError extends Error {
    constructor(status, message, details) {
        super(message);
        this.status = status;
        if (details) this.details = details;
    }
}

const newId = (prefix = 'id') => `${prefix}_${crypto.randomBytes(9).toString('base64url')}`;
const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');
const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');
const timingEqual = (a, b) => {
    const x = Buffer.from(String(a)); const y = Buffer.from(String(b));
    return x.length === y.length && crypto.timingSafeEqual(x, y);
};

class Collection {
    constructor(parent, name) {
        this.parent = parent;
        this.name = name;
        this.key = `${parent.prefix}.${name}`;
        this.records = new Map();
        this.loaded = false;
    }

    async load() {
        if (this.loaded) return this;
        const data = this.parent.state ? await this.parent.state.get(this.key) : null;
        this.records = new Map((Array.isArray(data) ? data : []).map((r) => [r.id, r]));
        this.loaded = true;
        return this;
    }

    async save() {
        if (!this.parent.state) return;
        await this.parent.state.set(this.key, [...this.records.values()]);
    }

    all() { return [...this.records.values()]; }
    get(id) { return this.records.get(id) || null; }
    find(fn) { return this.all().filter(fn); }
    findOne(fn) { return this.all().find(fn) || null; }
    count() { return this.records.size; }

    async put(record) {
        if (!record || !record.id) throw new Error('record needs an id');
        this.records.set(record.id, record);
        await this.save();
        return record;
    }

    async putMany(records) {
        for (const record of records) this.records.set(record.id, record);
        await this.save();
        return records;
    }

    async remove(id) {
        const existed = this.records.delete(id);
        if (existed) await this.save();
        return existed;
    }
}

/**
 * Holds the collections for the accounts area. `state` is a StateStore (or
 * null for a purely in-memory store, handy in unit tests). `clock` returns
 * the current epoch milliseconds and is injectable so expiry logic is testable.
 */
class AccountsStore {
    constructor(state, options = {}) {
        this.state = state || null;
        this.prefix = options.prefix || 'accounts';
        this.clock = options.clock || (() => Date.now());
        this.collections = new Map();
    }

    now() { return this.clock(); }
    iso(ms = this.now()) { return new Date(ms).toISOString(); }

    collection(name) {
        if (!this.collections.has(name)) this.collections.set(name, new Collection(this, name));
        return this.collections.get(name);
    }

    /** Preloads the named collections (plus everything already registered). */
    async init(names = []) {
        for (const name of names) this.collection(name);
        await Promise.all([...this.collections.values()].map((c) => c.load()));
        return this;
    }

    /** Append-only audit trail shared by every accounts service. */
    async audit(entry) {
        const audit = this.collection('audit');
        await audit.load();
        const record = { id: newId('aud'), at: this.iso(), ...entry };
        await audit.put(record);
        return record;
    }
}

module.exports = { AccountsStore, Collection, HttpError, newId, sha256, randomToken, timingEqual };
