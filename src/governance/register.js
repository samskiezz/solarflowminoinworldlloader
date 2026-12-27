/**
 * A small persisted register: an ordered list of records under one store
 * key with validation, history and filtering. Every governance register
 * (subprocessors, PIAs, findings, exceptions, …) builds on this so they all
 * persist, audit and paginate the same way.
 */
'use strict';

const crypto = require('crypto');

class Register {
    /**
     * @param {object} options
     * @param {object} [options.store]       StateStore-like
     * @param {string} options.key            storage key
     * @param {function} [options.validate]   (record, existing) => string[] of errors
     * @param {function} [options.onChange]   (event) hook (audit)
     * @param {string[]} [options.statuses]   allowed status values
     */
    constructor(options = {}) {
        this.store = options.store || null;
        this.key = options.key;
        this.validate = options.validate || (() => []);
        this.onChange = options.onChange || (() => {});
        this.statuses = options.statuses || null;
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

    fail(message, status = 400, errors) {
        const e = new Error(message); e.status = status; if (errors) e.errors = errors; throw e;
    }

    async add(input, actor = 'system') {
        await this.load();
        const errors = this.validate(input, null);
        if (errors.length) this.fail(`Invalid record: ${errors.join(', ')}`, 400, errors);
        if (this.statuses && input.status && !this.statuses.includes(input.status)) this.fail(`status must be one of ${this.statuses.join(', ')}`);
        const now = new Date().toISOString();
        const record = { ...input, id: input.id || crypto.randomUUID(), createdAt: now, updatedAt: now, createdBy: actor, history: [{ at: now, by: actor, event: 'created' }] };
        if (this.items.some((i) => i.id === record.id)) this.fail('Duplicate id', 409);
        this.items.push(record);
        await this.save();
        this.onChange({ type: `${this.key}.created`, id: record.id, actor });
        return record;
    }

    get(id) { return this.items.find((i) => i.id === id) || null; }

    async require(id) {
        await this.load();
        const item = this.get(id);
        if (!item) this.fail('Not found', 404);
        return item;
    }

    async update(id, patch, actor = 'system', event = 'updated') {
        const item = await this.require(id);
        const next = { ...item, ...patch, id: item.id, createdAt: item.createdAt, history: item.history };
        const errors = this.validate(next, item);
        if (errors.length) this.fail(`Invalid record: ${errors.join(', ')}`, 400, errors);
        if (this.statuses && next.status && !this.statuses.includes(next.status)) this.fail(`status must be one of ${this.statuses.join(', ')}`);
        next.updatedAt = new Date().toISOString();
        next.history = [...item.history, { at: next.updatedAt, by: actor, event, changes: Object.keys(patch) }];
        this.items[this.items.indexOf(item)] = next;
        await this.save();
        this.onChange({ type: `${this.key}.${event}`, id, actor });
        return next;
    }

    async remove(id, actor = 'system') {
        const item = await this.require(id);
        this.items = this.items.filter((i) => i !== item);
        await this.save();
        this.onChange({ type: `${this.key}.removed`, id, actor });
        return true;
    }

    async list(filter = {}) {
        await this.load();
        return this.items.filter((i) => Object.entries(filter).every(([k, v]) => v === undefined || v === '' || i[k] === v)).map((i) => ({ ...i }));
    }

    async count() { await this.load(); return this.items.length; }
}

/** Transition helper shared by workflow registers (breaches, DSARs). */
function assertTransition(transitions, from, to) {
    const allowed = transitions[from] || [];
    if (!allowed.includes(to)) { const e = new Error(`Cannot move from ${from} to ${to}`); e.status = 409; throw e; }
}

const addDays = (iso, days) => new Date(Date.parse(iso) + days * 86400000).toISOString();
const addHours = (iso, hours) => new Date(Date.parse(iso) + hours * 3600000).toISOString();

module.exports = { Register, assertTransition, addDays, addHours };
