/**
 * Data residency, transfer records, processing inventory, subprocessors
 * and privacy impact assessments (868–872).
 *
 * Residency: every dataset lives in a region namespace (`region__au__…`).
 * Writing a dataset into a region outside the allowed list is refused
 * unless an *approved* transfer record exists for that dataset and
 * destination, and every such write is logged. The processing inventory is
 * the record of processing activities (ROPA); subprocessors carry DPA and
 * review dates; PIAs score risks (likelihood × impact) and need a reviewer
 * other than the author to approve.
 */
'use strict';

const { Register, addDays } = require('./register');

const REGIONS = ['au', 'nz', 'eu', 'uk', 'us', 'sg', 'jp', 'ca'];
const MECHANISMS = ['adequacy', 'scc', 'consent', 'contract', 'bcr', 'derogation'];
const LAWFUL_BASES = ['consent', 'contract', 'legal_obligation', 'vital_interest', 'public_task', 'legitimate_interest'];
const SENSITIVE_CATEGORIES = ['health', 'biometric', 'financial', 'government_id', 'children', 'location', 'tfn'];

class ResidencyError extends Error {
    constructor(message, details) { super(message); this.name = 'ResidencyError'; this.status = 403; this.details = details; }
}

class ResidencyController {
    /**
     * @param {object} options
     * @param {object} options.store
     * @param {string} [options.homeRegion]       default 'au'
     * @param {string[]} [options.allowedRegions] regions data may live in without a transfer record
     * @param {function} [options.audit]
     */
    constructor(options = {}) {
        this.store = options.store;
        this.homeRegion = options.homeRegion || 'au';
        this.allowedRegions = options.allowedRegions || [this.homeRegion];
        this.audit = options.audit || (() => {});
        this.transfers = new Register({
            store: this.store, key: 'governance_transfers', statuses: ['pending', 'approved', 'rejected', 'revoked'],
            validate: (t) => {
                const errors = [];
                if (!t.dataset) errors.push('dataset is required');
                if (!REGIONS.includes(t.from)) errors.push('from must be a known region');
                if (!REGIONS.includes(t.to)) errors.push('to must be a known region');
                if (!MECHANISMS.includes(t.mechanism)) errors.push(`mechanism must be one of ${MECHANISMS.join(', ')}`);
                return errors;
            }
        });
        this.transferEvents = new Register({ store: this.store, key: 'governance_transfer_log' });
    }

    key(region, key) {
        if (!REGIONS.includes(region)) throw new ResidencyError('Unknown region', { region });
        if (!/^[a-zA-Z0-9_.-]{1,60}$/.test(String(key))) throw new Error('Invalid record key');
        return `region__${region}__${key}`;
    }

    async approvedTransfer(dataset, to) {
        return (await this.transfers.list({ status: 'approved' })).find((t) => t.dataset === dataset && t.to === to) || null;
    }

    /** Writes `value` into `region`; refuses a non-allowed region without an approved transfer. */
    async write(region, key, value, actor = 'system') {
        const dataset = (value && value.dataset) || key.replace(/[-_]?\d+$/, '');
        if (!this.allowedRegions.includes(region)) {
            const transfer = await this.approvedTransfer(dataset, region);
            if (!transfer) {
                this.audit({ type: 'residency.write.refused', actor, severity: 'high', outcome: 'failure', details: { region, dataset } });
                throw new ResidencyError('Data residency policy refuses this region', { region, dataset, allowed: this.allowedRegions });
            }
            await this.transferEvents.add({ dataset, key, from: this.homeRegion, to: region, transferId: transfer.id, mechanism: transfer.mechanism, actor }, actor);
        }
        const record = { ...value, region, dataset };
        await this.store.set(this.key(region, key), record);
        return record;
    }

    async read(region, key) { return this.store.get(this.key(region, key)); }

    async keys(region) {
        const prefix = `region__${region}__`;
        return (await this.store.keys()).filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length));
    }

    /** 869: a cross-border transfer record (the legal basis for moving data). */
    async recordTransfer(input, actor) {
        const record = await this.transfers.add({ ...input, status: input.approvedBy ? 'approved' : 'pending', recordedAt: new Date().toISOString() }, actor);
        this.audit({ type: 'residency.transfer.recorded', actor, target: record.id, details: { dataset: record.dataset, to: record.to, status: record.status } });
        return record;
    }

    async approveTransfer(id, approver) {
        const t = await this.transfers.require(id);
        if (t.createdBy === approver) { const e = new Error('Transfer must be approved by someone other than the recorder'); e.status = 403; throw e; }
        return this.transfers.update(id, { status: 'approved', approvedBy: approver, approvedAt: new Date().toISOString() }, approver, 'approved');
    }

    async revokeTransfer(id, actor, reason) { return this.transfers.update(id, { status: 'revoked', revokedReason: reason }, actor, 'revoked'); }

    async transferLog(filter = {}) { return this.transferEvents.list(filter); }

    async summary() {
        const transfers = await this.transfers.list();
        const regions = {};
        for (const k of await this.store.keys()) { const m = /^region__([a-z]+)__/.exec(k); if (m) regions[m[1]] = (regions[m[1]] || 0) + 1; }
        return { homeRegion: this.homeRegion, allowedRegions: this.allowedRegions, recordsByRegion: regions, transfers: { total: transfers.length, approved: transfers.filter((t) => t.status === 'approved').length, pending: transfers.filter((t) => t.status === 'pending').length }, transferEvents: await this.transferEvents.count() };
    }
}

/** 870: record of processing activities. */
class ProcessingInventory extends Register {
    constructor(options = {}) {
        super({
            store: options.store, key: 'governance_processing', onChange: options.onChange,
            validate: (a) => {
                const errors = [];
                if (!a.name) errors.push('name is required');
                if (!a.purpose) errors.push('purpose is required');
                if (!LAWFUL_BASES.includes(a.lawfulBasis)) errors.push(`lawfulBasis must be one of ${LAWFUL_BASES.join(', ')}`);
                if (!Array.isArray(a.categories) || !a.categories.length) errors.push('categories must be a non-empty array');
                if (!a.retention) errors.push('retention is required');
                if (a.region && !REGIONS.includes(a.region)) errors.push('region must be a known region');
                return errors;
            }
        });
        this.allowedRegions = options.allowedRegions || ['au'];
    }

    /** Activities that need a PIA: sensitive categories, cross-border or large scale. */
    async requiringPia() {
        return (await this.list()).map((a) => {
            const reasons = [];
            if ((a.categories || []).some((c) => SENSITIVE_CATEGORIES.includes(c))) reasons.push('sensitive categories');
            if (a.region && !this.allowedRegions.includes(a.region)) reasons.push('cross-border');
            if ((a.recipients || []).some((r) => r.region && !this.allowedRegions.includes(r.region))) reasons.push('offshore recipient');
            if (a.largeScale || Number(a.subjectsEstimate) >= 10000) reasons.push('large scale');
            if (a.automatedDecisions) reasons.push('automated decisions');
            return { id: a.id, name: a.name, reasons, piaId: a.piaId || null };
        }).filter((a) => a.reasons.length);
    }

    async export() {
        const items = await this.list();
        return { generatedAt: new Date().toISOString(), activities: items.length, byLawfulBasis: items.reduce((m, a) => { m[a.lawfulBasis] = (m[a.lawfulBasis] || 0) + 1; return m; }, {}), items };
    }
}

/** 871: subprocessors with DPA status and review cadence. */
class SubprocessorRegister extends Register {
    constructor(options = {}) {
        super({
            store: options.store, key: 'governance_subprocessors', onChange: options.onChange, statuses: ['proposed', 'active', 'offboarded'],
            validate: (s) => {
                const errors = [];
                if (!s.name) errors.push('name is required');
                if (!s.service) errors.push('service is required');
                if (!REGIONS.includes(s.location)) errors.push('location must be a known region');
                if (s.dpaSigned && !s.dpaDate) errors.push('dpaDate is required when dpaSigned');
                return errors;
            }
        });
        this.reviewIntervalDays = Number(options.reviewIntervalDays || 365);
    }

    async dueForReview(now = new Date().toISOString()) {
        return (await this.list({ status: 'active' })).filter((s) => !s.reviewedAt || addDays(s.reviewedAt, s.reviewIntervalDays || this.reviewIntervalDays) <= now)
            .map((s) => ({ id: s.id, name: s.name, reviewedAt: s.reviewedAt || null, dueAt: s.reviewedAt ? addDays(s.reviewedAt, s.reviewIntervalDays || this.reviewIntervalDays) : null }));
    }

    async withoutDpa() { return (await this.list({ status: 'active' })).filter((s) => !s.dpaSigned).map((s) => ({ id: s.id, name: s.name })); }

    async review(id, actor, notes) { return this.update(id, { reviewedAt: new Date().toISOString(), reviewedBy: actor, reviewNotes: notes || '' }, actor, 'reviewed'); }
}

/** 872: privacy impact assessments with scored risks. */
function scoreRisk(r, residual = false) {
    const l = Number(residual ? (r.residualLikelihood ?? r.likelihood) : r.likelihood);
    const i = Number(residual ? (r.residualImpact ?? r.impact) : r.impact);
    return Math.max(1, Math.min(5, l)) * Math.max(1, Math.min(5, i));
}
function rating(score) { return score >= 15 ? 'critical' : score >= 10 ? 'high' : score >= 5 ? 'medium' : 'low'; }

class PiaRegister extends Register {
    constructor(options = {}) {
        super({
            store: options.store, key: 'governance_pias', onChange: options.onChange, statuses: ['draft', 'in_review', 'approved', 'rejected'],
            validate: (p) => {
                const errors = [];
                if (!p.name) errors.push('name is required');
                if (!Array.isArray(p.risks)) errors.push('risks must be an array');
                for (const r of p.risks || []) {
                    if (!r.description) errors.push('risk description is required');
                    for (const f of ['likelihood', 'impact']) if (!(Number(r[f]) >= 1 && Number(r[f]) <= 5)) errors.push(`risk ${f} must be 1-5`);
                }
                return errors;
            }
        });
    }

    assess(pia) {
        const risks = (pia.risks || []).map((r) => ({ ...r, score: scoreRisk(r), residualScore: scoreRisk(r, true) }));
        const inherent = risks.reduce((m, r) => Math.max(m, r.score), 0);
        const residual = risks.reduce((m, r) => Math.max(m, r.residualScore), 0);
        return { id: pia.id, name: pia.name, status: pia.status, risks, inherentScore: inherent, inherentRating: rating(inherent), residualScore: residual, residualRating: rating(residual), unmitigated: risks.filter((r) => r.score >= 10 && !r.mitigation).length };
    }

    async submit(id, actor) { return this.update(id, { status: 'in_review', submittedBy: actor }, actor, 'submitted'); }

    async approve(id, reviewer) {
        const pia = await this.require(id);
        if (pia.status !== 'in_review') { const e = new Error('PIA is not in review'); e.status = 409; throw e; }
        if (reviewer === pia.createdBy || reviewer === pia.submittedBy) { const e = new Error('A PIA must be approved by someone other than its author'); e.status = 403; throw e; }
        const assessment = this.assess(pia);
        if (assessment.unmitigated > 0) { const e = new Error(`${assessment.unmitigated} high risk(s) have no mitigation`); e.status = 409; throw e; }
        return this.update(id, { status: 'approved', approvedBy: reviewer, approvedAt: new Date().toISOString(), residualRating: assessment.residualRating }, reviewer, 'approved');
    }
}

module.exports = { ResidencyController, ResidencyError, ProcessingInventory, SubprocessorRegister, PiaRegister, scoreRisk, rating, REGIONS, MECHANISMS, LAWFUL_BASES, SENSITIVE_CATEGORIES };
