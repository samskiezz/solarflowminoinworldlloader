/**
 * People attestations (894, 895, 900): security training
 * acknowledgements, access certification campaigns and governance policy
 * acceptance.
 *
 * Training: each course has a version and a renewal period; an
 * acknowledgement is tied to the version read and expires. Access
 * certification: a reviewer decides keep/revoke on every entry of a
 * campaign (never on their own access); completion seals the decisions
 * into a hashed evidence record. Policy acceptance: publishing a new
 * version invalidates previous acceptances, and acceptance records the
 * hash of the text the person actually saw.
 */
'use strict';

const crypto = require('crypto');
const { Register, addDays } = require('./register');

const sha256 = (v) => crypto.createHash('sha256').update(typeof v === 'string' ? v : JSON.stringify(v)).digest('hex');

/** 894 */
class TrainingRegister {
    constructor(options = {}) {
        this.courses = new Register({ store: options.store, key: 'governance_training_courses', onChange: options.onChange, validate: (c) => (!c.name ? ['name is required'] : []) });
        this.acks = new Register({ store: options.store, key: 'governance_training_acks', onChange: options.onChange });
    }

    async defineCourse(input, actor) {
        return this.courses.add({ version: 1, renewDays: 365, requiredRoles: ['*'], ...input }, actor);
    }

    async republish(courseId, actor, changes = {}) {
        const c = await this.courses.require(courseId);
        return this.courses.update(courseId, { ...changes, version: c.version + 1, publishedAt: new Date().toISOString() }, actor, 'republished');
    }

    /** The acknowledgement records the attestation text the person agreed to. */
    async acknowledge(userId, courseId, { attestation, version, ip } = {}, actor) {
        const course = await this.courses.require(courseId);
        if (!attestation) { const e = new Error('An attestation statement is required'); e.status = 400; throw e; }
        const v = Number(version || course.version);
        if (v !== course.version) { const e = new Error(`Course is at version ${course.version}, not ${v}`); e.status = 409; throw e; }
        const at = new Date().toISOString();
        return this.acks.add({ userId: String(userId), courseId, version: v, attestation, attestationHash: sha256(attestation), ip: ip || null, acknowledgedAt: at, expiresAt: addDays(at, course.renewDays) }, actor || String(userId));
    }

    async status(userId, now = Date.now()) {
        const acks = (await this.acks.list({ userId: String(userId) }));
        return (await this.courses.list()).map((c) => {
            const latest = acks.filter((a) => a.courseId === c.id).sort((a, b) => b.acknowledgedAt.localeCompare(a.acknowledgedAt))[0];
            let state = 'outstanding';
            if (latest && latest.version === c.version && Date.parse(latest.expiresAt) > now) state = 'current';
            else if (latest && latest.version !== c.version) state = 'superseded';
            else if (latest) state = 'expired';
            return { courseId: c.id, course: c.name, version: c.version, state, acknowledgedAt: latest ? latest.acknowledgedAt : null, expiresAt: latest ? latest.expiresAt : null };
        });
    }

    /** `users` = [{ id, role }] – compliance per user and overall. */
    async compliance(users, now = Date.now()) {
        const rows = [];
        for (const u of users) {
            const statuses = (await this.status(u.id, now)).filter((s) => { const c = this.courses.get(s.courseId); return c.requiredRoles.includes('*') || c.requiredRoles.includes(u.role); });
            rows.push({ userId: String(u.id), role: u.role, current: statuses.filter((s) => s.state === 'current').length, outstanding: statuses.filter((s) => s.state !== 'current').map((s) => ({ courseId: s.courseId, state: s.state })), compliant: statuses.every((s) => s.state === 'current') });
        }
        return { generatedAt: new Date(now).toISOString(), users: rows.length, compliant: rows.filter((r) => r.compliant).length, rate: rows.length ? Math.round((rows.filter((r) => r.compliant).length / rows.length) * 100) : 100, rows };
    }
}

/** 895 */
class AccessCertification {
    constructor(options = {}) {
        this.campaigns = new Register({
            store: options.store, key: 'governance_access_certifications', onChange: options.onChange, statuses: ['open', 'completed', 'cancelled'],
            validate: (c) => { const errors = []; if (!c.name) errors.push('name is required'); if (!c.reviewer) errors.push('reviewer is required'); if (!Array.isArray(c.entries) || !c.entries.length) errors.push('entries must be a non-empty array'); return errors; }
        });
    }

    /** `entries` = [{ userId, resource, access }] – the snapshot under review. */
    async start(input, actor) {
        const startedAt = new Date().toISOString();
        const entries = (input.entries || []).map((e) => ({ id: crypto.randomUUID(), userId: String(e.userId), resource: e.resource, access: e.access, decision: 'pending', decidedBy: null, decidedAt: null, note: null }));
        return this.campaigns.add({ name: input.name, scope: input.scope || '', reviewer: input.reviewer, status: 'open', startedAt, dueAt: input.dueAt || addDays(startedAt, Number(input.days || 14)), entries, snapshotHash: sha256(entries.map((e) => [e.userId, e.resource, e.access])) }, actor);
    }

    async decide(campaignId, entryId, decision, reviewer, note) {
        const c = await this.campaigns.require(campaignId);
        if (c.status !== 'open') { const e = new Error('Campaign is not open'); e.status = 409; throw e; }
        if (reviewer !== c.reviewer) { const e = new Error('Only the assigned reviewer can certify'); e.status = 403; throw e; }
        if (!['keep', 'revoke'].includes(decision)) { const e = new Error('decision must be keep or revoke'); e.status = 400; throw e; }
        const entry = c.entries.find((x) => x.id === entryId);
        if (!entry) { const e = new Error('Entry not found'); e.status = 404; throw e; }
        if (entry.userId === String(reviewer)) { const e = new Error('Reviewers cannot certify their own access'); e.status = 403; throw e; }
        Object.assign(entry, { decision, decidedBy: reviewer, decidedAt: new Date().toISOString(), note: note || null });
        return this.campaigns.update(campaignId, { entries: c.entries }, reviewer, 'decided');
    }

    /** Seals the campaign; `revoker(entry)` applies revocations and its result is kept as evidence. */
    async complete(campaignId, reviewer, revoker) {
        const c = await this.campaigns.require(campaignId);
        if (reviewer !== c.reviewer) { const e = new Error('Only the assigned reviewer can complete'); e.status = 403; throw e; }
        const pending = c.entries.filter((x) => x.decision === 'pending');
        if (pending.length) { const e = new Error(`${pending.length} entries are still pending`); e.status = 409; throw e; }
        const revocations = [];
        for (const entry of c.entries.filter((x) => x.decision === 'revoke')) {
            try { revocations.push({ entryId: entry.id, userId: entry.userId, resource: entry.resource, ok: true, result: revoker ? await revoker(entry) : 'not applied' }); }
            catch (error) { revocations.push({ entryId: entry.id, userId: entry.userId, resource: entry.resource, ok: false, error: error.message }); }
        }
        const completedAt = new Date().toISOString();
        const evidence = { campaignId, name: c.name, reviewer, startedAt: c.startedAt, completedAt, snapshotHash: c.snapshotHash, kept: c.entries.filter((x) => x.decision === 'keep').length, revoked: revocations.length, revocations, decisionsHash: sha256(c.entries.map((x) => [x.id, x.decision, x.decidedBy, x.decidedAt])) };
        evidence.hash = sha256(evidence);
        return this.campaigns.update(campaignId, { status: 'completed', completedAt, evidence }, reviewer, 'completed');
    }

    async evidence(campaignId) {
        const c = await this.campaigns.require(campaignId);
        if (!c.evidence) { const e = new Error('Campaign not completed'); e.status = 409; throw e; }
        const { hash, ...rest } = c.evidence;
        return { ...c.evidence, intact: sha256(rest) === hash };
    }

    async overdue(now = Date.now()) {
        return (await this.campaigns.list({ status: 'open' })).filter((c) => Date.parse(c.dueAt) < now).map((c) => ({ id: c.id, name: c.name, reviewer: c.reviewer, dueAt: c.dueAt, pending: c.entries.filter((x) => x.decision === 'pending').length }));
    }
}

/** 900 */
class PolicyAcceptance {
    constructor(options = {}) {
        this.policies = new Register({ store: options.store, key: 'governance_policy_documents', onChange: options.onChange, validate: (p) => { const errors = []; if (!p.name) errors.push('name is required'); if (!p.text) errors.push('text is required'); return errors; } });
        this.acceptances = new Register({ store: options.store, key: 'governance_policy_acceptances', onChange: options.onChange });
    }

    async publish(input, actor) {
        const existing = input.id ? this.policies.get(input.id) : null;
        const version = existing ? existing.version + 1 : 1;
        const record = { name: input.name, text: input.text, textHash: sha256(input.text), version, requiredRoles: input.requiredRoles || ['*'], publishedAt: new Date().toISOString(), publishedBy: actor };
        return existing ? this.policies.update(input.id, record, actor, 'republished') : this.policies.add({ id: input.id, ...record }, actor);
    }

    async accept(userId, policyId, { version, textHash, ip } = {}, actor) {
        const p = await this.policies.require(policyId);
        const v = Number(version || p.version);
        if (v !== p.version) { const e = new Error(`Policy is at version ${p.version}, not ${v}`); e.status = 409; throw e; }
        if (textHash && textHash !== p.textHash) { const e = new Error('Accepted text does not match the published policy'); e.status = 409; throw e; }
        return this.acceptances.add({ userId: String(userId), policyId, version: v, textHash: p.textHash, ip: ip || null, acceptedAt: new Date().toISOString() }, actor || String(userId));
    }

    async status(userId) {
        const acks = await this.acceptances.list({ userId: String(userId) });
        return (await this.policies.list()).map((p) => {
            const match = acks.find((a) => a.policyId === p.id && a.version === p.version);
            const older = acks.filter((a) => a.policyId === p.id).sort((a, b) => b.version - a.version)[0];
            return { policyId: p.id, policy: p.name, version: p.version, state: match ? 'accepted' : older ? 'outdated' : 'outstanding', acceptedAt: match ? match.acceptedAt : null, acceptedVersion: older ? older.version : null };
        });
    }

    async report(users) {
        const rows = [];
        for (const u of users) {
            const statuses = (await this.status(u.id)).filter((s) => { const p = this.policies.get(s.policyId); return p.requiredRoles.includes('*') || p.requiredRoles.includes(u.role); });
            rows.push({ userId: String(u.id), role: u.role, outstanding: statuses.filter((s) => s.state !== 'accepted').map((s) => ({ policyId: s.policyId, state: s.state })), complete: statuses.every((s) => s.state === 'accepted') });
        }
        return { generatedAt: new Date().toISOString(), policies: await this.policies.count(), users: rows.length, complete: rows.filter((r) => r.complete).length, rows };
    }
}

module.exports = { TrainingRegister, AccessCertification, PolicyAcceptance };
