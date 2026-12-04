/**
 * Data subject request workflow (864–867, 898).
 *
 * One register holds every request (access, correction, deletion, consent
 * withdrawal) with a statutory 30-day deadline. Fulfilment works directly
 * on the state store: `locate()` finds every record that mentions the
 * subject's identifiers, access requests export those records, corrections
 * patch them with a before/after audit entry, deletions redact or remove
 * them and `verifyDeletion()` re-scans to prove nothing is left. Consent
 * withdrawals update the consent register and are propagated to every
 * registered purpose handler (mailing lists, analytics, …).
 */
'use strict';

const crypto = require('crypto');
const { Register, assertTransition, addDays } = require('./register');
const { classifyObject } = require('./sensitive');

const TYPES = ['access', 'correction', 'deletion', 'consent_withdrawal'];
const STATUSES = ['received', 'in_progress', 'completed', 'rejected'];
const TRANSITIONS = { received: ['in_progress', 'completed', 'rejected'], in_progress: ['completed', 'rejected'], completed: [], rejected: [] };

const sha256 = (v) => crypto.createHash('sha256').update(typeof v === 'string' ? v : JSON.stringify(v)).digest('hex');

function getPath(obj, path) { return path.split('.').reduce((a, p) => (a && typeof a === 'object' ? a[p] : undefined), obj); }
function setPath(obj, path, value) {
    const parts = path.split('.');
    let node = obj;
    for (const p of parts.slice(0, -1)) { if (!node[p] || typeof node[p] !== 'object') node[p] = {}; node = node[p]; }
    node[parts[parts.length - 1]] = value;
}

class DataRequestWorkflow {
    /**
     * @param {object} options
     * @param {object} options.store          StateStore-like holding the application data
     * @param {function} [options.audit]      (event) => void, e.g. auditLog.append
     * @param {number} [options.deadlineDays] default 30
     * @param {string} [options.skipPrefix]   store keys never treated as subject data
     */
    constructor(options = {}) {
        this.store = options.store;
        this.audit = options.audit || (() => {});
        this.deadlineDays = Number(options.deadlineDays || 30);
        this.skipPrefix = options.skipPrefix || 'governance_';
        this.requests = new Register({
            store: this.store, key: 'governance_data_requests', statuses: STATUSES,
            validate: (r) => {
                const errors = [];
                if (!TYPES.includes(r.type)) errors.push(`type must be one of ${TYPES.join(', ')}`);
                if (!r.subject || (!r.subject.email && r.subject.userId === undefined)) errors.push('subject needs an email or userId');
                return errors;
            }
        });
        this.consents = new Register({ store: this.store, key: 'governance_consents' });
        this.consentHandlers = new Map();
    }

    identifiers(subject) {
        const ids = [];
        if (subject.email) ids.push(String(subject.email).toLowerCase());
        if (subject.userId !== undefined && subject.userId !== null) ids.push(String(subject.userId));
        return ids;
    }

    async open(input, actor = 'subject') {
        const receivedAt = input.receivedAt || new Date().toISOString();
        const record = await this.requests.add({
            type: input.type, subject: input.subject, notes: input.notes || '', requestedBy: input.requestedBy || actor,
            status: 'received', receivedAt, dueAt: addDays(receivedAt, this.deadlineDays), identityVerified: Boolean(input.identityVerified)
        }, actor);
        this.audit({ type: 'privacy.request.opened', actor, target: record.id, details: { type: record.type } });
        return record;
    }

    async transition(id, to, actor, note) {
        const item = await this.requests.require(id);
        assertTransition(TRANSITIONS, item.status, to);
        const patch = { status: to };
        if (to === 'completed') patch.completedAt = new Date().toISOString();
        if (note) patch.notes = `${item.notes ? `${item.notes}\n` : ''}${note}`;
        const updated = await this.requests.update(id, patch, actor, to);
        this.audit({ type: `privacy.request.${to}`, actor, target: id });
        return updated;
    }

    async extend(id, days, reason, actor) {
        const item = await this.requests.require(id);
        if (!reason) { const e = new Error('An extension needs a reason'); e.status = 400; throw e; }
        return this.requests.update(id, { dueAt: addDays(item.dueAt, Number(days)), extensions: [...(item.extensions || []), { days, reason, by: actor, at: new Date().toISOString() }] }, actor, 'extended');
    }

    /** Every store record that mentions one of the subject's identifiers. */
    async locate(subject) {
        const ids = this.identifiers(subject);
        const matches = [];
        for (const key of await this.store.keys()) {
            if (key.startsWith(this.skipPrefix)) continue;
            const value = await this.store.get(key);
            const paths = [];
            const walk = (node, path) => {
                if (node && typeof node === 'object') { for (const [k, v] of Object.entries(node)) walk(v, path ? `${path}.${k}` : k); return; }
                if (node === null || node === undefined) return;
                const s = String(node).toLowerCase();
                if (ids.includes(s)) paths.push(path);
            };
            walk(value, '');
            if (paths.length) matches.push({ key, paths });
        }
        return matches;
    }

    /** 864: build the access export (JSON package, with a digest for the cover letter). */
    async fulfilAccess(id, actor) {
        const item = await this.requests.require(id);
        if (item.type !== 'access') { const e = new Error('Not an access request'); e.status = 400; throw e; }
        const matches = await this.locate(item.subject);
        const records = [];
        for (const m of matches) records.push({ key: m.key, matchedPaths: m.paths, data: await this.store.get(m.key) });
        const pkg = { requestId: id, subject: item.subject, generatedAt: new Date().toISOString(), format: 'json', records, consents: await this.consentStatus(item.subject) };
        pkg.digest = sha256(pkg.records);
        await this.requests.update(id, { status: 'completed', completedAt: pkg.generatedAt, export: { records: records.length, digest: pkg.digest } }, actor, 'completed');
        this.audit({ type: 'privacy.access.exported', actor, target: id, details: { records: records.length } });
        return pkg;
    }

    /** 865: apply one or more corrections with a before/after audit trail. */
    async applyCorrection(id, corrections, actor) {
        const item = await this.requests.require(id);
        if (item.type !== 'correction') { const e = new Error('Not a correction request'); e.status = 400; throw e; }
        const applied = [];
        for (const c of Array.isArray(corrections) ? corrections : [corrections]) {
            const record = await this.store.get(c.key);
            if (record === null) { const e = new Error(`Record ${c.key} not found`); e.status = 404; throw e; }
            const before = getPath(record, c.path);
            setPath(record, c.path, c.value);
            await this.store.set(c.key, record);
            applied.push({ key: c.key, path: c.path, before, after: c.value, at: new Date().toISOString(), by: actor });
            this.audit({ type: 'privacy.correction.applied', actor, target: id, details: { key: c.key, path: c.path, beforeHash: sha256(String(before)), afterHash: sha256(String(c.value)) } });
        }
        return this.requests.update(id, { status: 'completed', completedAt: new Date().toISOString(), corrections: [...(item.corrections || []), ...applied] }, actor, 'completed');
    }

    /**
     * 866: delete the subject's data. `mode: 'remove'` deletes whole records;
     * the default redacts identifiers and classified personal fields in
     * place so non-personal business data (invoice totals) survives.
     */
    async executeDeletion(id, actor, options = {}) {
        const item = await this.requests.require(id);
        if (item.type !== 'deletion') { const e = new Error('Not a deletion request'); e.status = 400; throw e; }
        const manifest = [];
        for (const m of await this.locate(item.subject)) {
            const record = await this.store.get(m.key);
            const beforeHash = sha256(record);
            if (options.mode === 'remove' || (options.removeKeys || []).includes(m.key)) {
                await this.store.remove(m.key);
                manifest.push({ key: m.key, action: 'removed', beforeHash });
                continue;
            }
            const redacted = new Set(m.paths);
            for (const hit of classifyObject(record)) if (hit.level !== 'business') redacted.add(hit.path);
            for (const p of redacted) {
                if (getPath(record, p) === undefined) continue;
                setPath(record, p, '[deleted]');
            }
            await this.store.set(m.key, record);
            manifest.push({ key: m.key, action: 'redacted', paths: [...redacted], beforeHash, afterHash: sha256(record) });
        }
        const updated = await this.requests.update(id, { status: 'in_progress', deletion: { executedAt: new Date().toISOString(), by: actor, manifest } }, actor, 'deletion_executed');
        this.audit({ type: 'privacy.deletion.executed', actor, target: id, details: { records: manifest.length } });
        return updated;
    }

    /** 898: prove the deletion by re-scanning; residual matches fail the report. */
    async verifyDeletion(id, actor) {
        const item = await this.requests.require(id);
        if (!item.deletion) { const e = new Error('Deletion has not been executed'); e.status = 409; throw e; }
        const residual = await this.locate(item.subject);
        const report = {
            requestId: id, verifiedAt: new Date().toISOString(), verifiedBy: actor,
            manifest: item.deletion.manifest, recordsProcessed: item.deletion.manifest.length,
            residual, verified: residual.length === 0,
            attestation: null
        };
        report.attestation = sha256({ requestId: id, manifest: report.manifest, residual, verifiedAt: report.verifiedAt });
        await this.requests.update(id, { status: report.verified ? 'completed' : 'in_progress', completedAt: report.verified ? report.verifiedAt : undefined, verification: report }, actor, 'deletion_verified');
        this.audit({ type: 'privacy.deletion.verified', actor, target: id, outcome: report.verified ? 'success' : 'failure', details: { residual: residual.length } });
        return report;
    }

    // ------------------------------------------------------------ consent (867)

    /** Registers what must happen when consent for `purpose` is withdrawn. */
    onConsentWithdrawn(purpose, handler) {
        const list = this.consentHandlers.get(purpose) || [];
        list.push(handler);
        this.consentHandlers.set(purpose, list);
        return this;
    }

    async recordConsent(subject, purpose, granted, actor = 'subject') {
        const existing = (await this.consents.list()).find((c) => c.purpose === purpose && this.identifiers(c.subject).some((i) => this.identifiers(subject).includes(i)));
        const patch = { subject, purpose, status: granted ? 'granted' : 'withdrawn', changedAt: new Date().toISOString() };
        return existing ? this.consents.update(existing.id, patch, actor, patch.status) : this.consents.add(patch, actor);
    }

    async consentStatus(subject) {
        const ids = this.identifiers(subject);
        return (await this.consents.list()).filter((c) => this.identifiers(c.subject).some((i) => ids.includes(i))).map((c) => ({ purpose: c.purpose, status: c.status, changedAt: c.changedAt }));
    }

    /** Withdraws consent for each purpose and propagates to handlers and stored consent flags. */
    async withdrawConsent(id, purposes, actor) {
        const item = await this.requests.require(id);
        if (item.type !== 'consent_withdrawal') { const e = new Error('Not a consent withdrawal request'); e.status = 400; throw e; }
        const results = [];
        for (const purpose of purposes) {
            await this.recordConsent(item.subject, purpose, false, actor);
            const propagated = [];
            for (const handler of this.consentHandlers.get(purpose) || []) {
                try { propagated.push({ ok: true, result: await handler(item.subject, purpose) }); }
                catch (error) { propagated.push({ ok: false, error: error.message }); }
            }
            // Flip consent flags stored on the subject's own records.
            let flagged = 0;
            for (const m of await this.locate(item.subject)) {
                const record = await this.store.get(m.key);
                const flags = record && (record.consents || record.consent);
                if (flags && typeof flags === 'object' && flags[purpose]) { flags[purpose] = false; await this.store.set(m.key, record); flagged += 1; }
            }
            results.push({ purpose, handlers: propagated, recordsUpdated: flagged, ok: propagated.every((p) => p.ok) });
        }
        const allOk = results.every((r) => r.ok);
        const updated = await this.requests.update(id, { status: allOk ? 'completed' : 'in_progress', completedAt: allOk ? new Date().toISOString() : undefined, withdrawal: results }, actor, 'consent_withdrawn');
        this.audit({ type: 'privacy.consent.withdrawn', actor, target: id, outcome: allOk ? 'success' : 'failure', details: { purposes } });
        return updated;
    }

    // ---------------------------------------------------------------- deadlines

    async deadlines(now = Date.now()) {
        const open = (await this.requests.list()).filter((r) => !['completed', 'rejected'].includes(r.status));
        const due = (r) => Date.parse(r.dueAt);
        const soon = now + 7 * 86400000;
        return {
            open: open.length,
            overdue: open.filter((r) => due(r) < now).map((r) => ({ id: r.id, type: r.type, dueAt: r.dueAt, daysOverdue: Math.floor((now - due(r)) / 86400000) })),
            dueSoon: open.filter((r) => due(r) >= now && due(r) <= soon).map((r) => ({ id: r.id, type: r.type, dueAt: r.dueAt })),
            deadlineDays: this.deadlineDays
        };
    }
}

module.exports = { DataRequestWorkflow, TYPES, STATUSES, TRANSITIONS, getPath, setPath };
