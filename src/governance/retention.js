/**
 * Retention policy simulation and enforcement (896, 897).
 *
 * Rules say how long each dataset (a store key prefix or pattern) is kept
 * and what happens afterwards: delete, anonymise (personal fields are
 * replaced, business fields stay) or archive (moved under an archive
 * prefix). `simulate()` reports what *would* happen without touching
 * anything; `enforce()` applies the rules only when the policy is enabled
 * (`security.retentionEnforced`) and otherwise behaves as a dry run.
 * Records under legal hold are never touched, and every enforcement run
 * produces a report that is re-verified by scanning the store again.
 */
'use strict';

const crypto = require('crypto');
const { classifyObject } = require('./sensitive');

const ACTIONS = ['delete', 'anonymise', 'archive'];
const ARCHIVE_PREFIX = 'archive__';

function validateRule(rule) {
    const errors = [];
    if (!rule.id) errors.push('id is required');
    if (!rule.dataset) errors.push('dataset (key prefix or /regex/) is required');
    if (!(Number(rule.retainDays) >= 0)) errors.push('retainDays must be a non-negative number');
    if (!ACTIONS.includes(rule.action)) errors.push(`action must be one of ${ACTIONS.join(', ')}`);
    return errors;
}

function matcher(dataset) {
    const m = /^\/(.+)\/$/.exec(dataset);
    if (m) { const re = new RegExp(m[1]); return (key) => re.test(key); }
    return (key) => key.startsWith(dataset);
}

function getPath(obj, path) { return String(path).split('.').reduce((a, p) => (a && typeof a === 'object' ? a[p] : undefined), obj); }
function setPath(obj, path, value) {
    const parts = path.split('.');
    let node = obj;
    for (const p of parts.slice(0, -1)) { if (!node[p] || typeof node[p] !== 'object') return; node = node[p]; }
    node[parts[parts.length - 1]] = value;
}

/** The record's reference date: the rule's field, else updatedAt/createdAt/at. */
function referenceDate(record, rule) {
    const fields = [rule.dateField, 'updatedAt', 'createdAt', 'at', 'timestamp', 'date'].filter(Boolean);
    for (const f of fields) {
        const v = getPath(record, f);
        const t = typeof v === 'number' ? v : Date.parse(v);
        if (Number.isFinite(t)) return t;
    }
    return null;
}

class RetentionEngine {
    /**
     * @param {object} options
     * @param {object} options.store
     * @param {object[]} [options.rules]
     * @param {boolean} [options.enforced]     security.retentionEnforced
     * @param {string[]} [options.legalHolds]  keys or prefixes never touched
     * @param {function} [options.audit]
     */
    constructor(options = {}) {
        this.store = options.store;
        this.rules = [];
        this.enforced = Boolean(options.enforced);
        this.legalHolds = options.legalHolds || [];
        this.skipPrefixes = options.skipPrefixes || ['governance_', ARCHIVE_PREFIX];
        this.audit = options.audit || (() => {});
        for (const r of options.rules || []) this.addRule(r);
    }

    addRule(rule) {
        const errors = validateRule(rule);
        if (errors.length) { const e = new Error(`Invalid retention rule: ${errors.join(', ')}`); e.status = 400; e.errors = errors; throw e; }
        this.rules = this.rules.filter((r) => r.id !== rule.id).concat([{ ...rule, retainDays: Number(rule.retainDays) }]);
        return rule;
    }

    removeRule(id) { this.rules = this.rules.filter((r) => r.id !== id); }

    onHold(key) { return this.legalHolds.some((h) => key === h || (h.endsWith('*') && key.startsWith(h.slice(0, -1)))); }

    /** 896: what each rule would do right now, with nothing changed. */
    async simulate(now = Date.now()) {
        const keys = (await this.store.keys()).filter((k) => !this.skipPrefixes.some((p) => k.startsWith(p)));
        const candidates = [];
        const perRule = Object.fromEntries(this.rules.map((r) => [r.id, { rule: r.id, action: r.action, dataset: r.dataset, matched: 0, expired: 0, held: 0, undated: 0, bytes: 0 }]));
        let unmatched = 0;
        for (const key of keys) {
            const rule = this.rules.find((r) => matcher(r.dataset)(key));
            if (!rule) { unmatched += 1; continue; }
            const stats = perRule[rule.id];
            stats.matched += 1;
            const record = await this.store.get(key);
            // Already anonymised under this rule: nothing more to strip.
            if (rule.action === 'anonymise' && record && record.anonymisedAt) continue;
            const ref = referenceDate(record, rule);
            if (ref === null) { stats.undated += 1; candidates.push({ key, rule: rule.id, action: 'skip', reason: 'no reference date' }); continue; }
            const ageDays = Math.floor((now - ref) / 86400000);
            if (ageDays < rule.retainDays) continue;
            if (this.onHold(key)) { stats.held += 1; candidates.push({ key, rule: rule.id, action: 'hold', ageDays, reason: 'legal hold' }); continue; }
            stats.expired += 1;
            stats.bytes += Buffer.byteLength(JSON.stringify(record));
            candidates.push({ key, rule: rule.id, action: rule.action, ageDays, expiredDays: ageDays - rule.retainDays });
        }
        return { simulatedAt: new Date(now).toISOString(), enforced: this.enforced, scanned: keys.length, unmatched, rules: Object.values(perRule), candidates, actions: candidates.filter((c) => ACTIONS.includes(c.action)).length, bytesReclaimable: Object.values(perRule).reduce((n, r) => n + r.bytes, 0) };
    }

    async anonymise(key, record) {
        const paths = classifyObject(record).filter((h) => h.level !== 'business').map((h) => h.path);
        for (const p of paths) setPath(record, p, '[expired]');
        record.anonymisedAt = new Date().toISOString();
        await this.store.set(key, record);
        return paths;
    }

    /**
     * 897: applies the simulation. A dry run (the default unless the policy
     * is enforced, or `force` is set) reports the plan with nothing changed.
     */
    async enforce(options = {}) {
        const now = options.now || Date.now();
        const dryRun = options.force ? false : !this.enforced || Boolean(options.dryRun);
        const plan = await this.simulate(now);
        const results = [];
        for (const c of plan.candidates) {
            if (!ACTIONS.includes(c.action)) { results.push({ ...c, applied: false }); continue; }
            if (dryRun) { results.push({ ...c, applied: false, dryRun: true }); continue; }
            try {
                const record = await this.store.get(c.key);
                const beforeHash = crypto.createHash('sha256').update(JSON.stringify(record)).digest('hex');
                if (c.action === 'delete') await this.store.remove(c.key);
                else if (c.action === 'archive') { await this.store.set(`${ARCHIVE_PREFIX}${c.key}`, { ...record, archivedAt: new Date(now).toISOString(), archivedFrom: c.key }); await this.store.remove(c.key); }
                else c.fields = await this.anonymise(c.key, record);
                results.push({ ...c, applied: true, beforeHash });
            } catch (error) { results.push({ ...c, applied: false, error: error.message }); }
        }
        // Verification pass: nothing applied should still be expired.
        const after = dryRun ? null : await this.simulate(now);
        const report = {
            ranAt: new Date().toISOString(), dryRun, enforced: this.enforced, planned: plan.actions,
            applied: results.filter((r) => r.applied).length, failed: results.filter((r) => r.error).length, held: plan.candidates.filter((c) => c.action === 'hold').length,
            byAction: results.filter((r) => r.applied).reduce((m, r) => { m[r.action] = (m[r.action] || 0) + 1; return m; }, {}),
            results, verified: after ? after.actions === 0 : null, residual: after ? after.candidates.filter((c) => ACTIONS.includes(c.action)).map((c) => c.key) : null
        };
        report.hash = crypto.createHash('sha256').update(JSON.stringify(report.results)).digest('hex');
        this.audit({ type: 'retention.enforced', actor: options.actor || 'system', outcome: report.failed ? 'failure' : 'success', details: { dryRun, applied: report.applied, planned: report.planned } });
        return report;
    }
}

module.exports = { RetentionEngine, validateRule, referenceDate, ACTIONS, ARCHIVE_PREFIX };
