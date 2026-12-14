/**
 * Document workflow on top of DocumentStore (programme items 310, 331–336,
 * 346, 348, 349): approval workflows, share links (expiring, password
 * protected, download-restricted) with access receipts, page-level
 * annotations, clause-to-document cross-links, citation links verified
 * against the extracted text, translation review, and document packages
 * (zip with manifest, custody and optional watermark).
 */
'use strict';

const crypto = require('crypto');
const { buildZip } = require('./zip');
const { watermarkPdf } = require('./redaction');
const { PdfDocument } = require('./pdf');
const { fail, newId } = require('./DocumentStore');

const scryptHash = (password, salt) => crypto.scryptSync(String(password), salt, 32).toString('hex');

class DocumentWorkflow {
    constructor(store) { this.store = store; }
    col(name) { return this.store.collection(name); }
    now() { return this.store.now(); }

    // ------------------------------------------------------------ approvals (310)

    async requestApproval(docId, { approvers = [], by = 'system', note = '' }) {
        const doc = this.store.get(docId);
        if (!approvers.length) throw fail('at least one approver is required', 400);
        const approval = { id: newId('apr'), requestedBy: by, requestedAt: this.now().toISOString(), note, version: doc.version, status: 'pending', decisions: approvers.map((a) => ({ approver: a, decision: 'pending' })) };
        doc.approvals.push(approval); this.store.audit({ action: 'approval.request', docId, by, approvers }); await this.store.save();
        return approval;
    }

    async decide(docId, approvalId, { approver, decision, note = '' }) {
        const doc = this.store.get(docId); const approval = doc.approvals.find((a) => a.id === approvalId); if (!approval) throw fail('approval not found', 404);
        if (approval.status !== 'pending') throw fail(`approval already ${approval.status}`, 409);
        if (approval.version !== doc.version) { approval.status = 'stale'; await this.store.save(); throw fail(`document changed (v${doc.version}) since approval was requested for v${approval.version}; request again`, 409); }
        const slot = approval.decisions.find((d) => d.approver === approver); if (!slot) throw fail(`${approver} is not an approver on this request`, 403);
        if (!['approved', 'rejected'].includes(decision)) throw fail('decision must be approved or rejected', 400);
        Object.assign(slot, { decision, note, at: this.now().toISOString() });
        if (decision === 'rejected') approval.status = 'rejected'; else if (approval.decisions.every((d) => d.decision === 'approved')) approval.status = 'approved';
        if (approval.status !== 'pending') approval.completedAt = this.now().toISOString();
        doc.approvalStatus = approval.status;
        this.store.audit({ action: 'approval.decide', docId, by: approver, decision, note }); await this.store.save();
        return approval;
    }

    // ------------------------------------------------------- share links (331–334)

    async createShareLink(docId, { by = 'system', expiresInDays, password, allowDownload = true, maxAccesses = null, watermark } = {}) {
        const doc = this.store.get(docId);
        const days = Number(expiresInDays || this.store.policies.shareLinkDays || 14); if (!(days > 0) || days > 365) throw fail('expiresInDays must be 1..365', 400);
        const token = crypto.randomBytes(24).toString('base64url'); const salt = crypto.randomBytes(16).toString('hex');
        const link = { id: newId('lnk'), docId, token, createdBy: by, createdAt: this.now().toISOString(), expiresAt: new Date(this.now().getTime() + days * 86400000).toISOString(), passwordHash: password ? scryptHash(password, salt) : null, salt, allowDownload: Boolean(allowDownload), maxAccesses, accesses: 0, revoked: false, watermark: watermark ?? Boolean(this.store.policies.watermark), version: doc.version };
        this.col('share_links').push(link); this.store.audit({ action: 'share.create', docId, by, linkId: link.id, allowDownload, expiresAt: link.expiresAt, passwordProtected: Boolean(password) }); await this.store.save();
        return { ...link, passwordHash: undefined, salt: undefined, passwordProtected: Boolean(password) };
    }

    async revokeShareLink(linkId, by = 'system') { const link = this.col('share_links').find((l) => l.id === linkId); if (!link) throw fail('link not found', 404); link.revoked = true; link.revokedBy = by; link.revokedAt = this.now().toISOString(); this.store.audit({ action: 'share.revoke', docId: link.docId, by, linkId }); await this.store.save(); return link; }
    listShareLinks(docId) { return this.col('share_links').filter((l) => l.docId === docId).map((l) => ({ ...l, token: undefined, passwordHash: undefined, salt: undefined, passwordProtected: Boolean(l.passwordHash), expired: new Date(l.expiresAt) <= this.now() })); }

    /** Validates a share token (and password) and records an access receipt. Returns { link, doc, receipt }. */
    async accessShareLink(token, { password, ip = '', userAgent = '', action = 'view' } = {}) {
        const link = this.col('share_links').find((l) => l.token === token);
        const receipt = (outcome, extra = {}) => { const r = { id: newId('rcp'), linkId: link ? link.id : null, docId: link ? link.docId : null, at: this.now().toISOString(), ip, userAgent, action, outcome, ...extra }; this.col('access_receipts').push(r); return r; };
        if (!link) { receipt('unknown-link'); await this.store.save(); throw fail('link not found', 404); }
        if (link.revoked) { receipt('revoked'); await this.store.save(); throw fail('link revoked', 410); }
        if (new Date(link.expiresAt) <= this.now()) { receipt('expired'); await this.store.save(); throw fail('link expired', 410); }
        if (link.maxAccesses !== null && link.accesses >= link.maxAccesses) { receipt('limit-reached'); await this.store.save(); throw fail('link access limit reached', 410); }
        if (link.passwordHash) {
            if (!password) { receipt('password-required'); await this.store.save(); throw fail('password required', 401, { passwordRequired: true }); }
            if (!crypto.timingSafeEqual(Buffer.from(scryptHash(password, link.salt), 'hex'), Buffer.from(link.passwordHash, 'hex'))) { receipt('wrong-password'); await this.store.save(); throw fail('wrong password', 403); }
        }
        if (action === 'download' && !link.allowDownload) { receipt('download-blocked'); await this.store.save(); throw fail('downloads are not allowed on this link', 403, { downloadRestricted: true }); }
        const doc = this.store.get(link.docId); link.accesses++; link.lastAccessAt = this.now().toISOString();
        const r = receipt('ok', { version: doc.version, sha256: doc.sha256 }); await this.store.save();
        return { link, doc, receipt: r, warnings: this.store.warnings(doc.id) };
    }
    receipts(docId) { return this.col('access_receipts').filter((r) => r.docId === docId); }

    // ------------------------------------------- annotations, clause links, citations (335, 336, 349)

    async annotate(docId, { page, x = null, y = null, w = null, h = null, note = '', clause = null, standard = null, by = 'system', kind = 'note' }) {
        const doc = this.store.get(docId); const p = Number(page);
        if (!Number.isInteger(p) || p < 1) throw fail('page must be a positive integer', 400);
        if (doc.extraction && doc.extraction.pages && p > doc.extraction.pages) throw fail(`document has ${doc.extraction.pages} page(s)`, 400);
        const ann = { id: newId('ann'), docId, page: p, box: x !== null ? [Number(x), Number(y), Number(w), Number(h)] : null, note, clause, standard, kind, by, at: this.now().toISOString(), version: doc.version };
        this.col('annotations').push(ann); this.store.audit({ action: 'annotate', docId, by, page: p, clause }); await this.store.save();
        return ann;
    }
    annotations(docId, { page } = {}) { return this.col('annotations').filter((a) => a.docId === docId && (!page || a.page === Number(page))); }
    /** Clause-to-document cross-links: every annotation that cites a clause, grouped by standard/clause. */
    byClause(clause, standard) { return this.col('annotations').filter((a) => a.clause && (!clause || a.clause === clause) && (!standard || a.standard === standard)).map((a) => ({ ...a, document: this.store.index.documents[a.docId] ? { id: a.docId, name: this.store.index.documents[a.docId].name } : null })); }
    clauseIndex() { const idx = {}; for (const a of this.col('annotations')) if (a.clause) { const key = `${a.standard || ''}#${a.clause}`; (idx[key] = idx[key] || { standard: a.standard, clause: a.clause, documents: [] }); if (!idx[key].documents.includes(a.docId)) idx[key].documents.push(a.docId); } return Object.values(idx); }

    /** A citation pins a quote to a page and is verified against the extracted text so the link cannot silently rot. */
    async cite(docId, { page, quote, by = 'system', clause = null, standard = null }) {
        const doc = this.store.get(docId); const p = Number(page); if (!quote) throw fail('quote is required', 400);
        const text = doc.extraction ? doc.extraction.text : ''; const pageTexts = text.split('\f'); const pageText = pageTexts[p - 1] || '';
        const norm = (s) => String(s).replace(/\s+/g, ' ').trim().toLowerCase();
        const verified = norm(pageText).includes(norm(quote)) || (!pageText && norm(text).includes(norm(quote)));
        const citation = { id: newId('cit'), docId, page: p, quote, clause, standard, by, at: this.now().toISOString(), version: doc.version, sha256: doc.sha256, verified, link: `/api/v1/documents/${docId}/pages/${p}?cite=${encodeURIComponent(quote.slice(0, 80))}` };
        this.col('citations').push(citation); await this.store.save();
        return citation;
    }
    /** Re-checks citations after a new version: a quote that no longer appears is flagged broken. */
    recheckCitations(docId) { const doc = this.store.get(docId); const text = (doc.extraction && doc.extraction.text || '').replace(/\s+/g, ' ').toLowerCase(); return this.col('citations').filter((c) => c.docId === docId).map((c) => { c.verified = text.includes(c.quote.replace(/\s+/g, ' ').toLowerCase()); c.staleVersion = c.version !== doc.version; return c; }); }
    citations(docId) { return this.col('citations').filter((c) => c.docId === docId); }

    // --------------------------------------------------------- translations (348)

    async addTranslation(docId, { language, text, translator = 'system', engine = 'human' }) {
        const doc = this.store.get(docId); if (!language || !text) throw fail('language and text are required', 400);
        const source = doc.extraction ? doc.extraction.text : ''; const checks = translationChecks(source, text);
        const t = { id: newId('tr'), docId, language, text, translator, engine, at: this.now().toISOString(), sourceVersion: doc.version, status: checks.issues.length ? 'needs-review' : 'pending-review', checks };
        this.col('translations').push(t); await this.store.save(); return t;
    }
    async reviewTranslation(id, { reviewer, approved, notes = '', corrections = [] }) {
        const t = this.col('translations').find((x) => x.id === id); if (!t) throw fail('translation not found', 404);
        for (const c of corrections) { if (c.from && t.text.includes(c.from)) t.text = t.text.split(c.from).join(c.to || ''); }
        t.review = { reviewer, approved: Boolean(approved), notes, corrections: corrections.length, at: this.now().toISOString() }; t.status = approved ? 'approved' : 'rejected';
        this.store.audit({ action: 'translation.review', docId: t.docId, by: reviewer, approved }); await this.store.save(); return t;
    }
    translations(docId) { return this.col('translations').filter((t) => t.docId === docId); }

    // -------------------------------------------------------- packages (346)

    /** Builds a zip of the documents (decrypted) with a manifest, hashes, custody and optional watermark on PDFs. */
    async buildPackage(ids, { by = 'system', name = 'package', watermark = null, includeAudit = true } = {}) {
        const entries = []; const manifest = { name, createdAt: this.now().toISOString(), createdBy: by, documents: [] }; const seen = new Set();
        for (const docId of ids) {
            const doc = this.store.get(docId); let data = await this.store.readBlob(docId);
            let marked = false; if (watermark && doc.mime === 'application/pdf' && PdfDocument.isPdf(data)) { data = watermarkPdf(data, { text: watermark }).buffer; marked = true; }
            let fileName = doc.name; let n = 1; while (seen.has(fileName)) fileName = doc.name.replace(/(\.[^.]+)?$/, ` (${++n})$1`); seen.add(fileName);
            entries.push({ name: `documents/${fileName}`, data, mtime: doc.updatedAt });
            manifest.documents.push({ id: doc.id, file: `documents/${fileName}`, name: doc.name, sha256: doc.sha256, size: doc.size, version: doc.version, category: doc.category, jobId: doc.jobId, watermarked: marked, warnings: this.store.warnings(doc.id), approvalStatus: doc.approvalStatus || null });
            if (includeAudit) entries.push({ name: `audit/${doc.id}.json`, data: JSON.stringify(this.store.auditFor(doc.id), null, 1) });
        }
        manifest.sha256 = crypto.createHash('sha256').update(JSON.stringify(manifest.documents)).digest('hex');
        entries.unshift({ name: 'manifest.json', data: JSON.stringify(manifest, null, 1) });
        const zip = buildZip(entries); this.store.audit({ action: 'package', by, ids, name, bytes: zip.length }); await this.store.save();
        return { zip, manifest };
    }
}

/** Mechanical checks a reviewer wants before reading: paragraph alignment, numbers preserved, untranslated segments. */
function translationChecks(source, translation) {
    const segs = (s) => String(s).split(/\n\s*\n|\n/).map((x) => x.trim()).filter(Boolean);
    const a = segs(source); const b = segs(translation); const issues = [];
    if (a.length && Math.abs(a.length - b.length) > Math.max(1, a.length * 0.25)) issues.push({ code: 'segment-count', detail: `${a.length} source segments vs ${b.length} translated` });
    const nums = (s) => [...String(s).matchAll(/\d[\d.,]*/g)].map((m) => m[0].replace(/[.,]$/, ''));
    const missing = nums(source).filter((n) => !nums(translation).includes(n)); if (missing.length) issues.push({ code: 'numbers-missing', detail: `numbers absent from translation: ${[...new Set(missing)].slice(0, 10).join(', ')}` });
    const untranslated = b.filter((seg) => seg.length > 20 && a.includes(seg)); if (untranslated.length) issues.push({ code: 'untranslated-segments', detail: `${untranslated.length} segment(s) identical to the source` });
    if (!String(translation).trim()) issues.push({ code: 'empty', detail: 'translation is empty' });
    return { sourceSegments: a.length, translatedSegments: b.length, issues };
}

module.exports = { DocumentWorkflow, translationChecks };
