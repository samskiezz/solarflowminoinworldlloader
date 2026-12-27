/**
 * Governance records: periodic user access reviews whose decisions are
 * applied to memberships (item 41, with the permission journal from
 * orgs.js covering 42), terms acceptance and privacy consent history with
 * document versions (43-44), installer identity verification records,
 * accreditation profiles and expiry reminders (45-47).
 */
'use strict';

const { HttpError, newId } = require('./store');

const DOCUMENTS = ['terms', 'privacy', 'dpa', 'marketing'];
const ACCREDITATION_TYPES = ['CEC installer', 'CEC designer', 'Electrical licence', 'Battery endorsement', 'Working at heights', 'First aid', 'White card', 'Public liability insurance'];
const IDENTITY_DOCUMENTS = ['drivers_licence', 'passport', 'medicare', 'proof_of_age'];

class RecordsService {
    constructor(store, { users, orgs, sender }) {
        this.store = store;
        this.users = users;
        this.orgs = orgs;
        this.sender = sender || (async () => {});
        this.reviews = store.collection('access_reviews');
        this.consents = store.collection('consents');
        this.documents = store.collection('legal_documents');
        this.identity = store.collection('identity_checks');
        this.accreditations = store.collection('accreditations');
        this.reminders = store.collection('accreditation_reminders');
    }

    // ------------------------------------------------------- access reviews

    /** Item 41: snapshots every membership for a reviewer to keep, reduce or remove. */
    async startReview(orgId, { reviewerId, dueDays = 14, scope = 'all' }) {
        this.orgs.require(orgId);
        if (!this.orgs.canAdminister(orgId, reviewerId, 'members')) throw new HttpError(403, 'Reviewer must administer members');
        if (this.reviews.findOne((r) => r.orgId === orgId && r.status === 'open')) throw new HttpError(409, 'A review is already open');
        const items = this.orgs.members(orgId).filter((m) => m.role !== 'owner' && (scope === 'all' || (scope === 'elevated' && ['admin', 'manager'].includes(m.role)))).map((m) => {
            const u = this.users.get(m.userId) || {};
            return { userId: m.userId, email: u.email, role: m.role, kind: u.kind, lastActiveAt: u.lastActiveAt, projects: (m.projectGrants || []).map((g) => g.projectId), delegated: m.delegated ? m.delegated.scopes : null, decision: null, newRole: null, note: null };
        });
        const review = { id: newId('rev'), orgId, reviewerId, scope, status: 'open', createdAt: this.store.iso(), dueAt: this.store.iso(this.store.now() + dueDays * 86400000), items, completedAt: null };
        await this.reviews.put(review);
        await this.store.audit({ type: 'accessReview.started', orgId, actorId: reviewerId, reviewId: review.id, members: items.length });
        return review;
    }

    async decide(reviewId, userId, { decision, newRole = null, note = null, actorId }) {
        const review = this.reviews.get(reviewId);
        if (!review || review.status !== 'open') throw new HttpError(404, 'No open review');
        if (actorId !== review.reviewerId && !this.orgs.canAdminister(review.orgId, actorId, 'members', true)) throw new HttpError(403, 'Only the reviewer can decide');
        const item = review.items.find((i) => i.userId === userId);
        if (!item) throw new HttpError(404, 'User is not in this review');
        if (!['keep', 'reduce', 'remove'].includes(decision)) throw new HttpError(400, 'decision must be keep, reduce or remove');
        if (decision === 'reduce') { if (!newRole) throw new HttpError(400, 'reduce needs newRole'); this.orgs.resolveRole(review.orgId, newRole); }
        Object.assign(item, { decision, newRole: decision === 'reduce' ? newRole : null, note, decidedAt: this.store.iso() });
        await this.reviews.put(review);
        return item;
    }

    /** Applies every decision; undecided members block completion unless `force` treats them as keep. */
    async completeReview(reviewId, { actorId, force = false }) {
        const review = this.reviews.get(reviewId);
        if (!review || review.status !== 'open') throw new HttpError(404, 'No open review');
        const undecided = review.items.filter((i) => !i.decision);
        if (undecided.length && !force) throw new HttpError(409, `${undecided.length} member(s) still undecided`);
        const applied = { kept: 0, reduced: 0, removed: 0 };
        for (const item of review.items) {
            const decision = item.decision || 'keep';
            if (decision === 'keep') applied.kept++;
            else if (decision === 'reduce') { await this.orgs.setRole(review.orgId, item.userId, item.newRole, actorId); applied.reduced++; }
            else if (this.orgs.membership(review.orgId, item.userId)) { await this.orgs.removeMember(review.orgId, item.userId, actorId); applied.removed++; }
        }
        review.status = 'completed'; review.completedAt = this.store.iso(); review.applied = applied;
        await this.reviews.put(review);
        await this.store.audit({ type: 'accessReview.completed', orgId: review.orgId, actorId, reviewId, ...applied });
        return review;
    }

    listReviews(orgId) {
        return this.reviews.find((r) => r.orgId === orgId).map((r) => ({ ...r, overdue: r.status === 'open' && Date.parse(r.dueAt) < this.store.now() })).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    }

    // ------------------------------------------------------------ consents

    /** Publishes a document version; users must accept the current version again. */
    async publishDocument({ document, version, url = null, summary = null, actorId = null, requiresAcceptance = true }) {
        if (!DOCUMENTS.includes(document)) throw new HttpError(400, `document must be one of ${DOCUMENTS.join(', ')}`);
        if (!version || !/^[\w.-]{1,20}$/.test(version)) throw new HttpError(400, 'version is required (e.g. 2026-03)');
        const record = { id: `${document}:${version}`, document, version, url, summary, requiresAcceptance, publishedAt: this.store.iso(), publishedBy: actorId };
        await this.documents.put(record);
        return record;
    }

    currentVersion(document) {
        return this.documents.find((d) => d.document === document).sort((a, b) => b.publishedAt.localeCompare(a.publishedAt))[0] || null;
    }

    /** Items 43-44: an acceptance (or withdrawal) is appended, never edited. */
    async record(userId, { document, version = null, accepted = true, ip = null, userAgent = null, channel = 'web' }) {
        this.users.require(userId);
        if (!DOCUMENTS.includes(document)) throw new HttpError(400, `document must be one of ${DOCUMENTS.join(', ')}`);
        const current = this.currentVersion(document);
        const resolved = version || (current && current.version);
        if (!resolved) throw new HttpError(400, `No published version of ${document}`);
        if (accepted && current && resolved !== current.version) throw new HttpError(409, `Version ${resolved} is not current (${current.version})`);
        const entry = { id: newId('con'), seq: this.consents.count() + 1, userId, document, version: resolved, accepted: Boolean(accepted), at: this.store.iso(), ip, userAgent: userAgent ? String(userAgent).slice(0, 200) : null, channel };
        await this.consents.put(entry);
        return entry;
    }

    history(userId, document = null) {
        return this.consents.find((c) => c.userId === userId && (!document || c.document === document)).sort((a, b) => b.at.localeCompare(a.at) || b.seq - a.seq);
    }

    /** Current state per document: whether the latest published version is accepted and not withdrawn. */
    status(userId) {
        const out = {};
        for (const document of DOCUMENTS) {
            const current = this.currentVersion(document);
            const latest = this.history(userId, document)[0] || null;
            const accepted = Boolean(current && latest && latest.accepted && latest.version === current.version);
            out[document] = { currentVersion: current ? current.version : null, accepted, acceptedAt: accepted ? latest.at : null, outstanding: Boolean(current && current.requiresAcceptance && !accepted) };
        }
        return out;
    }

    outstanding(userId) { return Object.entries(this.status(userId)).filter(([, s]) => s.outstanding).map(([d]) => d); }

    // ------------------------------------------------- installer identity

    /** Item 45: identity verification record (document type, last digits only, who checked, outcome). */
    async submitIdentity(userId, { documentType, documentLast4, issuer = null, expiresAt = null, evidenceRef = null }) {
        this.users.require(userId);
        if (!IDENTITY_DOCUMENTS.includes(documentType)) throw new HttpError(400, `documentType must be one of ${IDENTITY_DOCUMENTS.join(', ')}`);
        if (!/^[A-Za-z0-9]{2,4}$/.test(String(documentLast4 || ''))) throw new HttpError(400, 'Provide only the last 2-4 characters of the document number');
        if (expiresAt && Date.parse(expiresAt) <= this.store.now()) throw new HttpError(400, 'Identity document has expired');
        const record = { id: newId('idv'), userId, documentType, documentLast4: String(documentLast4).toUpperCase(), issuer, expiresAt, evidenceRef, status: 'pending', submittedAt: this.store.iso(), checkedBy: null, checkedAt: null, note: null };
        await this.identity.put(record);
        return record;
    }

    async decideIdentity(recordId, { verifierId, outcome, note = null }) {
        const record = this.identity.get(recordId);
        if (!record) throw new HttpError(404, 'Identity record not found');
        if (record.userId === verifierId) throw new HttpError(403, 'Cannot verify your own identity');
        if (!['verified', 'rejected'].includes(outcome)) throw new HttpError(400, 'outcome must be verified or rejected');
        Object.assign(record, { status: outcome, checkedBy: verifierId, checkedAt: this.store.iso(), note });
        await this.identity.put(record);
        await this.store.audit({ type: `identity.${outcome}`, userId: record.userId, actorId: verifierId, recordId });
        return record;
    }

    identityStatus(userId) {
        const records = this.identity.find((r) => r.userId === userId).sort((a, b) => b.submittedAt.localeCompare(a.submittedAt));
        const verified = records.find((r) => r.status === 'verified' && (!r.expiresAt || Date.parse(r.expiresAt) > this.store.now()));
        return { verified: Boolean(verified), latest: records[0] || null, records };
    }

    // ------------------------------------------------------ accreditations

    /** Item 46 */
    async addAccreditation(userId, { type, number, issuedAt, expiresAt, issuer = null, evidenceRef = null, classes = [] }) {
        this.users.require(userId);
        if (!ACCREDITATION_TYPES.includes(type)) throw new HttpError(400, `type must be one of ${ACCREDITATION_TYPES.join(', ')}`);
        if (!number || !String(number).trim()) throw new HttpError(400, 'number is required');
        if (!issuedAt || !expiresAt || !(Date.parse(expiresAt) > Date.parse(issuedAt))) throw new HttpError(400, 'expiresAt must be after issuedAt');
        const existing = this.accreditations.findOne((a) => a.userId === userId && a.type === type && a.number === String(number).trim());
        const record = existing || { id: newId('acc'), userId, type, number: String(number).trim(), createdAt: this.store.iso() };
        Object.assign(record, { issuedAt, expiresAt, issuer, evidenceRef, classes: Array.isArray(classes) ? classes : [], updatedAt: this.store.iso() });
        await this.accreditations.put(record);
        return record;
    }

    async removeAccreditation(userId, id) {
        const record = this.accreditations.get(id);
        if (!record || record.userId !== userId) throw new HttpError(404, 'Accreditation not found');
        await this.accreditations.remove(id);
    }

    profile(userId) {
        const now = this.store.now();
        const list = this.accreditations.find((a) => a.userId === userId).map((a) => {
            const daysLeft = Math.ceil((Date.parse(a.expiresAt) - now) / 86400000);
            return { ...a, daysLeft, state: daysLeft < 0 ? 'expired' : daysLeft <= 30 ? 'expiring' : 'current' };
        }).sort((a, b) => a.expiresAt.localeCompare(b.expiresAt));
        return { userId, identity: this.identityStatus(userId).verified, accreditations: list, current: list.filter((a) => a.state !== 'expired').length, expired: list.filter((a) => a.state === 'expired').length, canInstall: this.identityStatus(userId).verified && list.some((a) => a.type === 'CEC installer' && a.state !== 'expired') };
    }

    /**
     * Item 47: reminders at each horizon (days before expiry), sent once per
     * accreditation per horizon; expired ones get a final notice once.
     */
    async sendExpiryReminders({ horizons = [60, 30, 7, 0], now = this.store.now() } = {}) {
        const sent = [];
        for (const acc of this.accreditations.all()) {
            const daysLeft = Math.ceil((Date.parse(acc.expiresAt) - now) / 86400000);
            const due = [...horizons].sort((a, b) => a - b).find((h) => daysLeft <= h);
            if (due === undefined) continue;
            const key = `${acc.id}:${due}`;
            if (this.reminders.get(key)) continue;
            const user = this.users.get(acc.userId);
            if (!user || user.status === 'deleted') continue;
            await this.sender({ to: user.email, template: daysLeft < 0 ? 'accreditation-expired' : 'accreditation-expiring', subject: daysLeft < 0 ? `${acc.type} has expired` : `${acc.type} expires in ${daysLeft} day(s)`, userId: user.id, accreditationId: acc.id, type: acc.type, number: acc.number, expiresAt: acc.expiresAt, daysLeft });
            await this.reminders.put({ id: key, accreditationId: acc.id, horizon: due, sentAt: this.store.iso(now) });
            sent.push({ accreditationId: acc.id, horizon: due, daysLeft });
        }
        return sent;
    }
}

module.exports = { RecordsService, DOCUMENTS, ACCREDITATION_TYPES, IDENTITY_DOCUMENTS };
