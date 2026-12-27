/**
 * Risk registers (892, 893, 899): security exceptions, penetration test
 * findings and control ownership.
 *
 * Exceptions are time-boxed deviations from a control that someone other
 * than the owner approves and that expire. Pentest findings carry a
 * remediation SLA by severity and must be re-tested before they close.
 * Control ownership maps every control to a named owner and a review
 * cadence so coverage gaps (unowned or overdue controls) are visible.
 */
'use strict';

const { Register, addDays } = require('./register');

const RISK_RATINGS = ['low', 'medium', 'high', 'critical'];

/** 892 */
class ExceptionRegister extends Register {
    constructor(options = {}) {
        super({
            store: options.store, key: 'governance_security_exceptions', onChange: options.onChange, statuses: ['proposed', 'approved', 'rejected', 'expired', 'closed'],
            validate: (x) => {
                const errors = [];
                if (!x.title) errors.push('title is required');
                if (!x.control) errors.push('control is required');
                if (!x.justification) errors.push('justification is required');
                if (!x.owner) errors.push('owner is required');
                if (!RISK_RATINGS.includes(x.riskRating)) errors.push('riskRating must be low, medium, high or critical');
                if (!x.expiresAt || Number.isNaN(Date.parse(x.expiresAt))) errors.push('expiresAt is required');
                return errors;
            }
        });
        this.maxDays = Number(options.maxDays || 365);
    }

    async propose(input, actor) {
        const expiresAt = input.expiresAt || addDays(new Date().toISOString(), Number(input.days || 90));
        if (Date.parse(expiresAt) - Date.now() > this.maxDays * 86400000) { const e = new Error(`Exceptions may not exceed ${this.maxDays} days`); e.status = 400; throw e; }
        return this.add({ ...input, expiresAt, compensatingControls: input.compensatingControls || [], status: 'proposed' }, actor);
    }

    async approve(id, approver) {
        const x = await this.require(id);
        if (x.status !== 'proposed') { const e = new Error(`Exception is ${x.status}`); e.status = 409; throw e; }
        if (approver === x.owner || approver === x.createdBy) { const e = new Error('An exception must be approved by someone other than its owner'); e.status = 403; throw e; }
        if (['high', 'critical'].includes(x.riskRating) && !x.compensatingControls.length) { const e = new Error('High-risk exceptions need compensating controls'); e.status = 409; throw e; }
        return this.update(id, { status: 'approved', approvedBy: approver, approvedAt: new Date().toISOString() }, approver, 'approved');
    }

    async reject(id, approver, reason) { return this.update(id, { status: 'rejected', rejectedBy: approver, rejectedReason: reason || '' }, approver, 'rejected'); }
    async close(id, actor, note) { return this.update(id, { status: 'closed', closedAt: new Date().toISOString(), closeNote: note || '' }, actor, 'closed'); }

    /** Marks approved exceptions past their date as expired; returns what changed. */
    async expireStale(now = Date.now()) {
        const expired = [];
        for (const x of await this.list({ status: 'approved' })) {
            if (Date.parse(x.expiresAt) < now) { await this.update(x.id, { status: 'expired' }, 'system', 'expired'); expired.push(x.id); }
        }
        return expired;
    }

    async expiring(now = Date.now(), days = 30) {
        const until = now + days * 86400000;
        return (await this.list({ status: 'approved' })).filter((x) => Date.parse(x.expiresAt) >= now && Date.parse(x.expiresAt) <= until).map((x) => ({ id: x.id, title: x.title, control: x.control, expiresAt: x.expiresAt, owner: x.owner }));
    }
}

/** 893 */
const FINDING_SLA = { critical: 7, high: 30, medium: 90, low: 180, info: 365 };
const FINDING_STATUSES = ['open', 'in_progress', 'remediated', 'verified', 'risk_accepted', 'false_positive'];

class PentestFindingRegister extends Register {
    constructor(options = {}) {
        super({
            store: options.store, key: 'governance_pentest_findings', onChange: options.onChange, statuses: FINDING_STATUSES,
            validate: (f) => {
                const errors = [];
                if (!f.title) errors.push('title is required');
                if (!f.engagement) errors.push('engagement is required');
                if (!FINDING_SLA[f.severity]) errors.push('severity must be critical, high, medium, low or info');
                if (f.cvss !== undefined && f.cvss !== null && !(Number(f.cvss) >= 0 && Number(f.cvss) <= 10)) errors.push('cvss must be 0-10');
                return errors;
            }
        });
    }

    async report(input, actor) {
        const reportedAt = input.reportedAt || new Date().toISOString();
        return this.add({ ...input, status: 'open', reportedAt, dueAt: addDays(reportedAt, FINDING_SLA[input.severity]), owner: input.owner || null }, actor);
    }

    async assign(id, owner, actor) { return this.update(id, { owner, status: 'in_progress' }, actor, 'assigned'); }

    async remediate(id, actor, note) {
        const f = await this.require(id);
        if (!['open', 'in_progress'].includes(f.status)) { const e = new Error(`Finding is ${f.status}`); e.status = 409; throw e; }
        return this.update(id, { status: 'remediated', remediatedAt: new Date().toISOString(), remediatedBy: actor, remediationNote: note || '' }, actor, 'remediated');
    }

    /** Only the tester (not the remediator) can verify the fix. */
    async verify(id, tester, passed, note) {
        const f = await this.require(id);
        if (f.status !== 'remediated') { const e = new Error('Only remediated findings can be retested'); e.status = 409; throw e; }
        if (tester === f.remediatedBy) { const e = new Error('Retest must be done by someone other than the remediator'); e.status = 403; throw e; }
        const retest = { at: new Date().toISOString(), by: tester, passed: Boolean(passed), note: note || '' };
        return this.update(id, { status: passed ? 'verified' : 'in_progress', retests: [...(f.retests || []), retest] }, tester, passed ? 'verified' : 'retest_failed');
    }

    async acceptRisk(id, approver, rationale, exceptionId) {
        if (!rationale) { const e = new Error('Risk acceptance needs a rationale'); e.status = 400; throw e; }
        return this.update(id, { status: 'risk_accepted', riskAcceptedBy: approver, rationale, exceptionId: exceptionId || null }, approver, 'risk_accepted');
    }

    async overdue(now = Date.now()) {
        return (await this.list()).filter((f) => ['open', 'in_progress'].includes(f.status) && Date.parse(f.dueAt) < now).map((f) => ({ id: f.id, title: f.title, severity: f.severity, dueAt: f.dueAt, daysOverdue: Math.floor((now - Date.parse(f.dueAt)) / 86400000), owner: f.owner }));
    }

    async summary(now = Date.now()) {
        const all = await this.list();
        const open = all.filter((f) => ['open', 'in_progress'].includes(f.status));
        const closed = all.filter((f) => ['verified', 'risk_accepted', 'false_positive'].includes(f.status));
        const ttr = all.filter((f) => f.remediatedAt).map((f) => (Date.parse(f.remediatedAt) - Date.parse(f.reportedAt)) / 86400000);
        return {
            total: all.length, open: open.length, closed: closed.length,
            bySeverity: open.reduce((m, f) => { m[f.severity] = (m[f.severity] || 0) + 1; return m; }, {}),
            byEngagement: all.reduce((m, f) => { m[f.engagement] = (m[f.engagement] || 0) + 1; return m; }, {}),
            overdue: (await this.overdue(now)).length,
            meanDaysToRemediate: ttr.length ? Math.round((ttr.reduce((a, b) => a + b, 0) / ttr.length) * 10) / 10 : null
        };
    }
}

/** 899 */
class ControlRegister extends Register {
    constructor(options = {}) {
        super({
            store: options.store, key: 'governance_control_owners', onChange: options.onChange, statuses: ['planned', 'partial', 'implemented', 'not_applicable'],
            validate: (c) => {
                const errors = [];
                if (!c.id) errors.push('control id is required (e.g. ISO27001:A.8.2)');
                if (!c.name) errors.push('name is required');
                if (!c.framework) errors.push('framework is required');
                if (c.reviewCadenceDays !== undefined && !(Number(c.reviewCadenceDays) > 0)) errors.push('reviewCadenceDays must be positive');
                return errors;
            }
        });
    }

    async define(input, actor) { return this.add({ reviewCadenceDays: 365, status: 'planned', evidence: [], ...input, owner: input.owner || null, deputy: input.deputy || null }, actor); }

    async assign(id, { owner, deputy }, actor) {
        if (!owner) { const e = new Error('owner is required'); e.status = 400; throw e; }
        if (deputy && deputy === owner) { const e = new Error('deputy must differ from owner'); e.status = 400; throw e; }
        return this.update(id, { owner, deputy: deputy || null, assignedAt: new Date().toISOString() }, actor, 'assigned');
    }

    async review(id, reviewer, { status, evidence, notes } = {}) {
        const c = await this.require(id);
        if (reviewer !== c.owner && reviewer !== c.deputy) { const e = new Error('Only the control owner or deputy can record a review'); e.status = 403; throw e; }
        const at = new Date().toISOString();
        return this.update(id, { status: status || c.status, lastReviewedAt: at, lastReviewedBy: reviewer, evidence: [...c.evidence, ...(evidence || []).map((e) => ({ ...e, addedAt: at, by: reviewer }))], reviewNotes: notes || '' }, reviewer, 'reviewed');
    }

    async unowned() { return (await this.list()).filter((c) => !c.owner).map((c) => ({ id: c.id, name: c.name, framework: c.framework })); }

    async dueForReview(now = Date.now()) {
        return (await this.list()).filter((c) => c.status !== 'not_applicable' && (!c.lastReviewedAt || Date.parse(c.lastReviewedAt) + c.reviewCadenceDays * 86400000 <= now))
            .map((c) => ({ id: c.id, name: c.name, owner: c.owner, lastReviewedAt: c.lastReviewedAt || null, dueAt: c.lastReviewedAt ? addDays(c.lastReviewedAt, c.reviewCadenceDays) : null }));
    }

    async coverage(now = Date.now()) {
        const all = await this.list();
        const frameworks = {};
        for (const c of all) {
            const f = frameworks[c.framework] || (frameworks[c.framework] = { controls: 0, owned: 0, implemented: 0, overdue: 0 });
            f.controls += 1;
            if (c.owner) f.owned += 1;
            if (c.status === 'implemented') f.implemented += 1;
            if (c.status !== 'not_applicable' && (!c.lastReviewedAt || Date.parse(c.lastReviewedAt) + c.reviewCadenceDays * 86400000 <= now)) f.overdue += 1;
        }
        const owners = all.reduce((m, c) => { if (c.owner) m[c.owner] = (m[c.owner] || 0) + 1; return m; }, {});
        return { controls: all.length, unowned: all.filter((c) => !c.owner).length, frameworks, owners };
    }
}

module.exports = { ExceptionRegister, PentestFindingRegister, ControlRegister, RISK_RATINGS, FINDING_SLA, FINDING_STATUSES };
