/**
 * Breach response workflow, notification timer and evidence storage
 * (873–875).
 *
 * A breach moves detected → triage → contained → assessed → notified →
 * closed (or straight to closed as a false positive). The 72-hour
 * notification clock starts at detection; `timer()` reports what is left
 * and `notify()` records whether the regulator was told in time. Evidence
 * is stored content-addressed (SHA-256) with a chain of custody, and
 * `verifyEvidence()` re-hashes the stored bytes so tampering shows.
 */
'use strict';

const crypto = require('crypto');
const { Register, assertTransition, addHours } = require('./register');

const STATUSES = ['detected', 'triage', 'contained', 'assessed', 'notified', 'closed'];
const TRANSITIONS = {
    detected: ['triage', 'closed'], triage: ['contained', 'closed'], contained: ['assessed', 'closed'],
    assessed: ['notified', 'closed'], notified: ['closed'], closed: []
};
const SEVERITIES = ['low', 'medium', 'high', 'critical'];

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

class BreachWorkflow {
    /**
     * @param {object} options
     * @param {object} options.store
     * @param {function} [options.audit]
     * @param {number} [options.notifyWindowHours]   default 72
     * @param {number} [options.maxEvidenceBytes]    default 5 MB
     */
    constructor(options = {}) {
        this.store = options.store;
        this.audit = options.audit || (() => {});
        this.notifyWindowHours = Number(options.notifyWindowHours || 72);
        this.maxEvidenceBytes = Number(options.maxEvidenceBytes || 5 * 1024 * 1024);
        // Optional { seal(buffer) -> envelope, open(envelope) -> buffer }: with it, evidence is encrypted where it is stored.
        this.cipher = options.cipher || null;
        this.breaches = new Register({
            store: this.store, key: 'governance_breaches', statuses: STATUSES,
            validate: (b) => {
                const errors = [];
                if (!b.title) errors.push('title is required');
                if (!SEVERITIES.includes(b.severity)) errors.push(`severity must be one of ${SEVERITIES.join(', ')}`);
                if (b.detectedAt && Number.isNaN(Date.parse(b.detectedAt))) errors.push('detectedAt must be a date');
                return errors;
            }
        });
    }

    async open(input, actor) {
        const detectedAt = input.detectedAt || new Date().toISOString();
        const record = await this.breaches.add({
            title: input.title, description: input.description || '', severity: input.severity || 'medium', detectedAt,
            discoveredBy: input.discoveredBy || actor, categories: input.categories || [], affectedRecords: Number(input.affectedRecords || 0),
            status: 'detected', notifyBy: addHours(detectedAt, this.notifyWindowHours), timeline: [{ at: detectedAt, by: actor, event: 'detected' }], evidence: []
        }, actor);
        this.audit({ type: 'breach.opened', actor, target: record.id, severity: record.severity === 'critical' ? 'critical' : 'high', details: { title: record.title } });
        return record;
    }

    async transition(id, to, actor, note = '') {
        const b = await this.breaches.require(id);
        assertTransition(TRANSITIONS, b.status, to);
        const at = new Date().toISOString();
        const patch = { status: to, timeline: [...b.timeline, { at, by: actor, event: to, note }] };
        if (to === 'contained') patch.containedAt = at;
        if (to === 'closed') patch.closedAt = at;
        const updated = await this.breaches.update(id, patch, actor, to);
        this.audit({ type: `breach.${to}`, actor, target: id });
        return updated;
    }

    /** The assessment decides whether the breach is notifiable (eligible data breach). */
    async assess(id, assessment, actor) {
        const b = await this.breaches.require(id);
        assertTransition(TRANSITIONS, b.status, 'assessed');
        const notifiable = Boolean(assessment.likelyHarm) && !assessment.remediatedBeforeHarm;
        const at = new Date().toISOString();
        return this.breaches.update(id, {
            status: 'assessed', affectedRecords: Number(assessment.affectedCount ?? b.affectedRecords), categories: assessment.categories || b.categories,
            assessment: { ...assessment, notifiable, assessedAt: at, assessedBy: actor },
            timeline: [...b.timeline, { at, by: actor, event: 'assessed', note: notifiable ? 'notifiable' : 'not notifiable' }]
        }, actor, 'assessed');
    }

    /** Records the regulator / individual notifications and whether they were on time. */
    async notify(id, notice, actor) {
        const b = await this.breaches.require(id);
        assertTransition(TRANSITIONS, b.status, 'notified');
        const sentAt = notice.sentAt || new Date().toISOString();
        const onTime = Date.parse(sentAt) <= Date.parse(b.notifyBy);
        const updated = await this.breaches.update(id, {
            status: 'notified',
            notification: { authority: notice.authority || 'OAIC', reference: notice.reference || null, sentAt, onTime, individualsNotified: Number(notice.individualsNotified || 0), lateReason: onTime ? null : (notice.lateReason || 'not given') },
            timeline: [...b.timeline, { at: sentAt, by: actor, event: 'notified', note: onTime ? 'within window' : 'LATE' }]
        }, actor, 'notified');
        this.audit({ type: 'breach.notified', actor, target: id, outcome: onTime ? 'success' : 'failure', details: { onTime, authority: updated.notification.authority } });
        return updated;
    }

    /** 874: the notification clock. */
    timer(breach, now = Date.now()) {
        const deadline = Date.parse(breach.notifyBy);
        const stoppedAt = breach.notification ? Date.parse(breach.notification.sentAt) : (breach.status === 'closed' ? Date.parse(breach.closedAt) : null);
        const reference = stoppedAt || now;
        const remainingMs = deadline - reference;
        return {
            detectedAt: breach.detectedAt, notifyBy: breach.notifyBy, windowHours: this.notifyWindowHours,
            elapsedHours: Math.round(((reference - Date.parse(breach.detectedAt)) / 3600000) * 10) / 10,
            remainingHours: Math.round((remainingMs / 3600000) * 10) / 10,
            overdue: remainingMs < 0 && !breach.notification, running: !stoppedAt,
            stage: remainingMs < 0 ? 'overdue' : remainingMs < 24 * 3600000 ? 'urgent' : 'open'
        };
    }

    // ---------------------------------------------------------------- evidence

    evidenceKey(hash) { return `governance_evidence_${hash.slice(0, 40)}`; }

    /** 875: stores a file content-addressed with its chain of custody. */
    async attachEvidence(id, input, actor) {
        const b = await this.breaches.require(id);
        if (b.status === 'closed') { const e = new Error('Breach is closed'); e.status = 409; throw e; }
        const content = Buffer.isBuffer(input.content) ? input.content : Buffer.from(String(input.content || ''), input.encoding || 'utf8');
        if (!content.length) { const e = new Error('Evidence is empty'); e.status = 400; throw e; }
        if (content.length > this.maxEvidenceBytes) { const e = new Error('Evidence too large'); e.status = 413; throw e; }
        const hash = sha256(content);
        const at = new Date().toISOString();
        const stored = await this.store.get(this.evidenceKey(hash));
        if (!stored) await this.store.set(this.evidenceKey(hash), { sha256: hash, contentType: input.contentType || 'application/octet-stream', storedAt: at, ...(this.cipher ? { envelope: await this.cipher.seal(content) } : { base64: content.toString('base64') }) });
        const item = { id: crypto.randomUUID(), name: input.name || 'evidence', sha256: hash, size: content.length, contentType: input.contentType || 'application/octet-stream', collectedBy: input.collectedBy || actor, collectedAt: input.collectedAt || at, custody: [{ at, by: actor, event: 'attached' }] };
        await this.breaches.update(id, { evidence: [...b.evidence, item] }, actor, 'evidence_attached');
        this.audit({ type: 'breach.evidence.attached', actor, target: id, details: { sha256: hash, size: content.length } });
        return item;
    }

    /** The stored bytes, decrypted when they were stored encrypted. */
    async evidenceBytes(stored) {
        if (!stored.envelope) return Buffer.from(stored.base64, 'base64');
        if (!this.cipher) { const e = new Error('Evidence is encrypted and no encryption key is loaded'); e.status = 503; throw e; }
        return this.cipher.open(stored.envelope);
    }

    async getEvidence(id, evidenceId, actor) {
        const b = await this.breaches.require(id);
        const item = b.evidence.find((e) => e.id === evidenceId);
        if (!item) { const e = new Error('Evidence not found'); e.status = 404; throw e; }
        const stored = await this.store.get(this.evidenceKey(item.sha256));
        if (!stored) { const e = new Error('Evidence content missing'); e.status = 410; throw e; }
        item.custody.push({ at: new Date().toISOString(), by: actor || 'system', event: 'accessed' });
        await this.breaches.update(id, { evidence: b.evidence }, actor, 'evidence_accessed');
        return { ...item, content: await this.evidenceBytes(stored) };
    }

    /** Re-hashes the stored bytes; a mismatch means the evidence was altered. */
    async verifyEvidence(id) {
        const b = await this.breaches.require(id);
        const results = [];
        for (const item of b.evidence) {
            const stored = await this.store.get(this.evidenceKey(item.sha256));
            let actual = null; let error;
            try { actual = stored ? sha256(await this.evidenceBytes(stored)) : null; } catch (e) { error = e.message; }
            results.push({ id: item.id, name: item.name, expected: item.sha256, actual, ok: actual === item.sha256, encrypted: Boolean(stored && stored.envelope), ...(error ? { error } : {}) });
        }
        return { breachId: id, verifiedAt: new Date().toISOString(), ok: results.every((r) => r.ok), evidence: results };
    }

    async dashboard(now = Date.now()) {
        const all = await this.breaches.list();
        const open = all.filter((b) => b.status !== 'closed');
        return {
            total: all.length, open: open.length,
            byStatus: all.reduce((m, b) => { m[b.status] = (m[b.status] || 0) + 1; return m; }, {}),
            bySeverity: all.reduce((m, b) => { m[b.severity] = (m[b.severity] || 0) + 1; return m; }, {}),
            timers: open.map((b) => ({ id: b.id, title: b.title, severity: b.severity, status: b.status, ...this.timer(b, now) })),
            overdueNotifications: open.filter((b) => this.timer(b, now).overdue).length,
            lateNotifications: all.filter((b) => b.notification && !b.notification.onTime).length
        };
    }
}

module.exports = { BreachWorkflow, STATUSES, TRANSITIONS, SEVERITIES };
