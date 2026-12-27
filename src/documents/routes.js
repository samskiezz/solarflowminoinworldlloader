/**
 * /api/v1/documents – HTTP surface for the documents and evidence area
 * (programme items 301–350). Mounted by server.js through mount(app, deps).
 *
 * Authentication: every route needs a JWT except the public share-link and
 * e-signature token endpoints, which authenticate by their one-time tokens.
 */
'use strict';

const express = require('express');
const path = require('path');
const { DocumentStore } = require('./DocumentStore');
const { parseMultipart } = require('./multipart');
const { MalwareScanner } = require('./scanner');
const { OcrService, ExtractionRegistry, classify, setPageRotation, confidenceDisplay } = require('./ocr');
const { redactPdf, verifyRedaction, watermarkPdf } = require('./redaction');
const { DocumentWorkflow } = require('./workflow');
const { SignatureService } = require('./signatures');
const { EvidenceService } = require('./evidence');
const { buildPdf } = require('./pdfWriter');
const { PdfDocument } = require('./pdf');
const accessibility = require('./accessibility');

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const who = (req) => (req.user && (req.user.email || req.user.userId || req.user.sub)) || 'anonymous';

function mount(app, deps) {
    const { security, config, logger } = deps;
    const dir = (deps.documentsDir) || path.join(config.dataDir, 'documents');
    const policies = { ...(config.documents || {}), ...(deps.documentPolicies || {}) };
    const store = new DocumentStore({ dir, policies, scanner: deps.scanner || new MalwareScanner({ enabled: policies.scanUploads !== false, clamscanPath: deps.clamscanPath }) });
    const ocr = deps.ocr || new OcrService({ tesseractPath: deps.tesseractPath, handwriting: deps.handwriting, language: store.policies.ocrLanguage, lowConfidence: store.policies.lowConfidence });
    const extraction = new ExtractionRegistry(store, ocr);
    const workflow = new DocumentWorkflow(store);
    let signatures; let evidence;
    const ready = store.init().then(() => { signatures = new SignatureService(store); evidence = new EvidenceService(store); return store.save(); });
    const { authenticate, requireRole } = security.middleware();
    const router = express.Router();
    router.use(wrap(async (req, res, next) => { await ready; next(); }));
    const json = express.json({ limit: `${Math.max(1, store.policies.maxUploadMb * 1.4)}mb` });
    const raw = express.raw({ type: '*/*', limit: `${store.policies.maxUploadMb + 1}mb` });
    const opts = (req) => ({ by: who(req), jobId: req.body.jobId || req.query.jobId || null, category: req.body.category || null, tags: [].concat(req.body.tags || []).filter(Boolean), meta: req.body.meta || {}, description: req.body.description, expires: req.body.expires, allowDuplicate: req.body.allowDuplicate === true || req.body.allowDuplicate === 'true' });
    const sendFile = (res, doc, data, { download = true, filename } = {}) => { res.setHeader('content-type', doc.mime); res.setHeader('x-sha256', doc.sha256); res.setHeader('x-document-version', String(doc.version)); const w = store.warnings(doc.id); if (w.length) res.setHeader('x-document-warnings', w.map((x) => x.code).join(',')); if (download) res.setHeader('content-disposition', `attachment; filename="${encodeURIComponent(filename || doc.name)}"`); res.send(data); };

    // ------------------------------------------------------------ policies, engines, listing
    router.get('/policies', authenticate, (req, res) => res.json({ policies: store.policies, scanEngines: store.scanner.engines, ocrEngines: ocr.engines }));
    router.put('/policies', authenticate, requireRole('admin'), json, (req, res) => { const p = store.setPolicies(req.body || {}); ocr.language = p.ocrLanguage; ocr.lowConfidence = p.lowConfidence; res.json({ policies: p }); });
    router.get('/', authenticate, (req, res) => res.json({ documents: store.list(req.query).map(summary) }));
    router.get('/review-queue', authenticate, (req, res) => res.json({ queue: extraction.reviewQueue(), threshold: store.policies.lowConfidence }));
    router.get('/expiring', authenticate, (req, res) => res.json({ expiring: store.expiring(req.query.days) }));
    router.get('/retention/sweep', authenticate, requireRole('admin'), (req, res) => res.json(store.retentionSweep()));
    router.get('/duplicates', authenticate, (req, res) => { const d = store.findDuplicates(String(req.query.sha256 || '').toLowerCase(), { filename: req.query.filename, size: Number(req.query.size) }); res.json({ exact: d.exact.map(summary), similar: d.similar.map(summary) }); });
    router.get('/clauses', authenticate, (req, res) => res.json({ clauses: workflow.clauseIndex() }));
    router.get('/clauses/:clause', authenticate, (req, res) => res.json({ links: workflow.byClause(req.params.clause, req.query.standard) }));
    router.get('/categories', authenticate, (req, res) => res.json({ categories: store.collection('document_categories') }));
    router.post('/categories', authenticate, json, wrap(async (req, res) => { const { name, keywords = [], description = '' } = req.body || {}; if (!name) return res.status(400).json({ error: 'name is required' }); const cats = store.collection('document_categories'); const existing = cats.find((c) => c.id === name); const rec = existing || { id: name, name, description, keywords: [], createdBy: who(req), createdAt: store.now().toISOString() }; rec.keywords = [...new Set([...rec.keywords, ...keywords])]; if (!existing) cats.push(rec); await store.save(); res.status(201).json(rec); }));
    router.get('/signing-key', authenticate, (req, res) => res.json({ publicKey: signatures.publicKey }));

    // ------------------------------------------------------------ uploads (301–305, 312)
    router.post('/upload', authenticate, wrap(async (req, res) => {
        const maxFileBytes = store.policies.maxUploadMb * 1024 * 1024;
        const { fields, files } = await parseMultipart(req, { maxFileBytes, maxTotalBytes: maxFileBytes * 20 });
        req.body = fields;
        const claimed = (f) => fields[`sha256:${f.filename}`] || fields[`sha256:${f.field}`] || (files.length === 1 ? (fields.sha256 || req.headers['x-content-sha256']) : undefined);
        const result = await store.batch(files.map((f) => ({ ...f, sha256Claimed: claimed(f) })), opts(req));
        res.status(result.failed && !result.stored ? 422 : 201).json({ ...result, results: result.results.map((r) => ({ ...r, document: r.document ? summary(r.document) : undefined })) });
    }));
    router.post('/upload/json', authenticate, json, wrap(async (req, res) => {
        const files = [].concat(req.body.files || []).map((f) => ({ filename: f.filename || f.name, contentType: f.contentType, data: Buffer.from(String(f.base64 || f.data || ''), 'base64'), sha256Claimed: f.sha256 }));
        if (!files.length) return res.status(400).json({ error: 'files[] with base64 content required' });
        const result = await store.batch(files, opts(req));
        res.status(result.failed && !result.stored ? 422 : 201).json({ ...result, results: result.results.map((r) => ({ ...r, document: r.document ? summary(r.document) : undefined })) });
    }));
    router.post('/uploads', authenticate, json, wrap(async (req, res) => res.status(201).json(await store.startUpload({ ...req.body, by: who(req) }))));
    router.get('/uploads/:id', authenticate, (req, res) => res.json(store.uploadStatus(req.params.id)));
    router.put('/uploads/:id/chunks/:n', authenticate, raw, wrap(async (req, res) => res.json(await store.putChunk(req.params.id, req.params.n, Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0)))));
    router.post('/uploads/:id/complete', authenticate, json, wrap(async (req, res) => { const r = await store.completeUpload(req.params.id, opts(req)); res.status(201).json({ ...r, document: summary(r.document) }); }));

    // ------------------------------------------------------------ public share and signing endpoints (token auth)
    router.get('/share/:token', wrap(async (req, res) => {
        const download = req.query.download === '1' || req.query.download === 'true';
        const { link, doc, receipt, warnings } = await workflow.accessShareLink(req.params.token, { password: req.query.password || req.headers['x-share-password'], ip: req.ip, userAgent: req.headers['user-agent'] || '', action: download ? 'download' : 'view' });
        if (!download) return res.json({ document: summary(doc), warnings, receipt: receipt.id, allowDownload: link.allowDownload, expiresAt: link.expiresAt });
        let data = await store.readBlob(doc.id);
        if (link.watermark && doc.mime === 'application/pdf' && PdfDocument.isPdf(data)) data = watermarkPdf(data, { text: `Shared with ${req.ip || 'recipient'} ${receipt.at.slice(0, 10)}` }).buffer;
        sendFile(res, doc, data);
    }));
    router.get('/sign/:token', wrap(async (req, res) => res.json(await signatures.recordView(req.params.token, { ip: req.ip }))));
    router.post('/sign/:token', json, wrap(async (req, res) => res.json(await signatures.signWithToken(req.params.token, { ...req.body, ip: req.ip }))));
    router.post('/sign/:token/decline', json, wrap(async (req, res) => res.json(await signatures.decline(req.params.token, req.body || {}))));
    router.get('/sign-requests/:rid/tracking', authenticate, (req, res) => res.json(signatures.tracking(req.params.rid)));
    router.get('/sign-requests/:rid/verify', authenticate, wrap(async (req, res) => res.json(await signatures.verifyRequest(req.params.rid))));
    router.delete('/share/:linkId', authenticate, wrap(async (req, res) => res.json(await workflow.revokeShareLink(req.params.linkId, who(req)))));
    router.post('/translations/:tid/review', authenticate, json, wrap(async (req, res) => res.json(await workflow.reviewTranslation(req.params.tid, { reviewer: who(req), ...req.body }))));
    router.post('/bulk', authenticate, json, wrap(async (req, res) => res.json(await store.bulkUpdate([].concat(req.body.ids || []), req.body.patch || {}, { by: who(req), dryRun: Boolean(req.body.dryRun) }))));
    router.post('/packages', authenticate, json, wrap(async (req, res) => { const { zip, manifest } = await workflow.buildPackage([].concat(req.body.ids || []), { by: who(req), name: req.body.name, watermark: req.body.watermark || null, includeAudit: req.body.includeAudit !== false }); res.setHeader('content-type', 'application/zip'); res.setHeader('x-package-sha256', manifest.sha256); res.setHeader('content-disposition', `attachment; filename="${encodeURIComponent(manifest.name)}.zip"`); res.send(zip); }));

    // ------------------------------------------------------------ per-document
    router.get('/:id', authenticate, (req, res) => { const doc = store.get(req.params.id); res.json({ document: { ...doc, blob: undefined, versions: doc.versions.map((v) => ({ ...v, blob: undefined })) }, warnings: store.warnings(doc.id) }); });
    router.get('/:id/content', authenticate, wrap(async (req, res) => { const doc = store.get(req.params.id); const data = await store.readBlob(doc.id, req.query.version); sendFile(res, doc, data, { download: req.query.inline !== '1' }); }));
    router.get('/:id/audit', authenticate, (req, res) => res.json({ audit: store.auditFor(req.params.id) }));
    router.get('/:id/warnings', authenticate, (req, res) => res.json({ warnings: store.warnings(req.params.id) }));
    router.post('/:id/versions', authenticate, wrap(async (req, res) => {
        let data; let claimed; let note;
        if (/multipart\/form-data/i.test(req.headers['content-type'] || '')) { const { fields, files } = await parseMultipart(req, { maxFileBytes: store.policies.maxUploadMb * 1024 * 1024 }); if (!files.length) return res.status(400).json({ error: 'file required' }); data = files[0].data; claimed = fields.sha256; note = fields.note; }
        else { await new Promise((r, j) => json(req, res, (e) => (e ? j(e) : r()))); data = Buffer.from(String(req.body.base64 || ''), 'base64'); claimed = req.body.sha256; note = req.body.note; }
        res.status(201).json({ document: summary(await store.addVersion(req.params.id, data, { by: who(req), note, sha256Claimed: claimed })) });
    }));
    router.post('/:id/checkout', authenticate, json, wrap(async (req, res) => res.json({ lock: await store.checkout(req.params.id, who(req), req.body.hours) })));
    router.post('/:id/checkin', authenticate, json, wrap(async (req, res) => { const force = Boolean(req.body.force) && req.user.role === 'admin'; await store.checkin(req.params.id, who(req), { force }); res.json({ ok: true }); }));
    router.post('/:id/retention', authenticate, requireRole('admin'), json, wrap(async (req, res) => res.json({ retention: await store.setRetention(req.params.id, { ...req.body, by: who(req) }) })));
    router.post('/:id/hold', authenticate, requireRole('admin'), json, wrap(async (req, res) => res.json({ legalHold: await store.setLegalHold(req.params.id, { active: req.body.active !== false, reason: req.body.reason, matter: req.body.matter, by: who(req) }) })));
    router.delete('/:id', authenticate, json, wrap(async (req, res) => { const force = Boolean(req.query.force) && req.user.role === 'admin'; res.json({ document: summary(await store.dispose(req.params.id, { by: who(req), force, reason: req.query.reason || '' })) }); }));
    router.post('/:id/supersede', authenticate, json, wrap(async (req, res) => res.json({ document: summary(await store.supersede(req.params.id, req.body.newId, who(req), req.body.reason)) })));

    // ------------------------------------------------------------ extraction (313–323)
    router.post('/:id/extract', authenticate, json, wrap(async (req, res) => {
        const doc = store.get(req.params.id); const data = await store.readBlob(doc.id);
        const result = await ocr.extract(data, { mime: doc.mime, language: req.body.language || doc.language || store.policies.ocrLanguage, handwriting: Boolean(req.body.handwriting) });
        const fields = Object.fromEntries(Object.entries(req.body.fields || {}).map(([k, re]) => { const m = new RegExp(re, 'i').exec(result.text || ''); return [k, m ? (m[1] || m[0]).trim() : null]; }));
        const record = await extraction.record(doc.id, result, fields);
        const suggestions = classify(result.text || '', { filename: doc.name, categories: store.collection('document_categories') });
        res.json({ extraction: { ...record, text: undefined }, display: confidenceDisplay(record.confidence, record.threshold), text: result.text, pages: result.pages.map((p) => ({ ...p, words: undefined })), tables: result.tables, regions: result.regions, rotation: result.rotation, limit: result.limit || null, classification: suggestions });
    }));
    router.get('/:id/extraction', authenticate, (req, res) => { const doc = store.get(req.params.id); if (!doc.extraction) return res.status(404).json({ error: 'not extracted yet' }); res.json({ extraction: doc.extraction, display: confidenceDisplay(doc.extraction.confidence, doc.extraction.threshold), corrections: extraction.history(doc.id) }); });
    router.post('/:id/corrections', authenticate, json, wrap(async (req, res) => res.status(201).json(await extraction.correct(req.params.id, { ...req.body, by: who(req) }))));
    router.get('/:id/corrections', authenticate, (req, res) => res.json({ corrections: extraction.history(req.params.id) }));
    router.post('/:id/review', authenticate, json, wrap(async (req, res) => res.json({ extraction: await extraction.markReviewed(req.params.id, who(req), req.body.accepted !== false) })));
    router.get('/:id/classify', authenticate, (req, res) => { const doc = store.get(req.params.id); res.json(classify((doc.extraction && doc.extraction.text) || '', { filename: doc.name, categories: store.collection('document_categories') })); });
    router.post('/:id/rotate', authenticate, json, wrap(async (req, res) => { const doc = store.get(req.params.id); if (doc.mime !== 'application/pdf') return res.status(415).json({ error: 'only PDFs can be rotated' }); const data = setPageRotation(await store.readBlob(doc.id), req.body.pages || {}); res.status(201).json({ document: summary(await store.addVersion(doc.id, data, { by: who(req), note: `rotation corrected: ${JSON.stringify(req.body.pages)}` })) }); }));
    router.post('/:id/searchable-pdf', authenticate, json, wrap(async (req, res) => {
        const doc = store.get(req.params.id); if (!doc.extraction) return res.status(409).json({ error: 'extract first' });
        const data = await store.readBlob(doc.id); const src = PdfDocument.isPdf(data) ? new PdfDocument(data) : null;
        const pages = doc.extraction.text.split('\f').map((text, i) => {
            const page = src && src.pages[i]; const img = page && src.extractPage(page).images.find((im) => im.filter === 'DCTDecode');
            const lines = text.split('\n').map((t, j) => ({ x: 40, y: (page ? page.height : 842) - 60 - j * 14, size: 11, text: t.trim() })).filter((l) => l.text);
            return { width: page ? page.width : 595, height: page ? page.height : 842, lines, invisibleText: Boolean(img), image: img ? { jpeg: src.objects.get(img.objectNumber).stream, width: img.pixelWidth, height: img.pixelHeight, x: img.x, y: img.y, w: img.w, h: img.h, alt: `Scanned page ${i + 1}` } : null };
        });
        const pdf = buildPdf({ pages, title: doc.name.replace(/\.[^.]+$/, ''), lang: doc.extraction.language || 'en' });
        if (req.body.store) { const r = await store.ingest({ filename: doc.name.replace(/\.[^.]+$/, '') + '.searchable.pdf', contentType: 'application/pdf', data: pdf }, { by: who(req), jobId: doc.jobId, category: doc.category, allowDuplicate: true, meta: { derivedFrom: doc.id } }); return res.status(201).json({ document: summary(r.document) }); }
        res.setHeader('content-type', 'application/pdf'); res.send(pdf);
    }));

    // ------------------------------------------------------------ redaction, watermark, accessibility (328–330, 350)
    router.post('/:id/redact', authenticate, json, wrap(async (req, res) => {
        const doc = store.get(req.params.id); if (doc.mime !== 'application/pdf') return res.status(415).json({ error: 'only PDFs can be redacted' });
        const spec = { regions: req.body.regions || [], terms: req.body.terms || [] }; const result = redactPdf(await store.readBlob(doc.id), spec); const verification = verifyRedaction(result.buffer, spec);
        if (!verification.verified) return res.status(422).json({ error: 'redaction could not be verified', verification, redacted: result.redacted });
        if (req.body.preview) { res.setHeader('x-redaction-verified', 'true'); return sendFile(res, doc, result.buffer, { download: false }); }
        const redactedDoc = req.body.asCopy === false ? await store.addVersion(doc.id, result.buffer, { by: who(req), note: `redacted ${result.dropped} item(s)` }) : (await store.ingest({ filename: doc.name.replace(/(\.pdf)?$/i, '.redacted.pdf'), contentType: 'application/pdf', data: result.buffer }, { by: who(req), jobId: doc.jobId, category: doc.category, allowDuplicate: true, meta: { redactedFrom: doc.id } })).document;
        const rec = { id: `red_${Date.now().toString(36)}`, docId: doc.id, resultId: redactedDoc.id, spec, by: who(req), at: store.now().toISOString(), dropped: result.dropped, imageWarnings: result.images, verification: { verified: true, issues: verification.issues } };
        store.collection('redactions').push(rec); store.audit({ action: 'redact', docId: doc.id, by: who(req), resultId: redactedDoc.id, dropped: result.dropped }); await store.save();
        res.status(201).json({ redaction: rec, document: summary(redactedDoc) });
    }));
    router.post('/:id/redact/verify', authenticate, json, wrap(async (req, res) => { const doc = store.get(req.params.id); res.json(verifyRedaction(await store.readBlob(doc.id), { regions: req.body.regions || [], terms: req.body.terms || [] })); }));
    router.get('/:id/redactions', authenticate, (req, res) => res.json({ redactions: store.collection('redactions').filter((r) => r.docId === req.params.id || r.resultId === req.params.id) }));
    router.post('/:id/watermark', authenticate, json, wrap(async (req, res) => { const doc = store.get(req.params.id); if (doc.mime !== 'application/pdf') return res.status(415).json({ error: 'only PDFs can be watermarked' }); const out = watermarkPdf(await store.readBlob(doc.id), { text: req.body.text || 'CONFIDENTIAL', opacity: req.body.opacity }); store.audit({ action: 'watermark', docId: doc.id, by: who(req), text: out.text }); await store.save(); sendFile(res, doc, out.buffer, { download: false }); }));
    router.get('/:id/accessibility', authenticate, wrap(async (req, res) => { const doc = store.get(req.params.id); if (doc.mime !== 'application/pdf') return res.status(415).json({ error: 'only PDFs are checked' }); res.json(accessibility.report(await store.readBlob(doc.id))); }));
    router.post('/:id/accessibility/remediate', authenticate, json, wrap(async (req, res) => { const doc = store.get(req.params.id); const r = accessibility.remediate(await store.readBlob(doc.id), { lang: req.body.lang || store.policies.ocrLanguage, title: req.body.title || doc.name.replace(/\.[^.]+$/, ''), alt: req.body.alt || {} }); const updated = await store.addVersion(doc.id, r.buffer, { by: who(req), note: `accessibility remediation: ${r.applied.join('; ')}` }); res.status(201).json({ document: summary(updated), before: r.before, after: r.after, applied: r.applied, remaining: r.remaining }); }));

    // ------------------------------------------------------------ workflow (310, 331–336, 348, 349)
    router.post('/:id/approvals', authenticate, json, wrap(async (req, res) => res.status(201).json(await workflow.requestApproval(req.params.id, { ...req.body, by: who(req) }))));
    router.post('/:id/approvals/:aid/decide', authenticate, json, wrap(async (req, res) => res.json(await workflow.decide(req.params.id, req.params.aid, { approver: req.body.approver || who(req), decision: req.body.decision, note: req.body.note }))));
    router.post('/:id/share', authenticate, json, wrap(async (req, res) => res.status(201).json(await workflow.createShareLink(req.params.id, { ...req.body, by: who(req) }))));
    router.get('/:id/share', authenticate, (req, res) => res.json({ links: workflow.listShareLinks(req.params.id) }));
    router.get('/:id/receipts', authenticate, (req, res) => res.json({ receipts: workflow.receipts(req.params.id) }));
    router.post('/:id/annotations', authenticate, json, wrap(async (req, res) => res.status(201).json(await workflow.annotate(req.params.id, { ...req.body, by: who(req) }))));
    router.get('/:id/annotations', authenticate, (req, res) => res.json({ annotations: workflow.annotations(req.params.id, req.query) }));
    router.post('/:id/citations', authenticate, json, wrap(async (req, res) => res.status(201).json(await workflow.cite(req.params.id, { ...req.body, by: who(req) }))));
    router.get('/:id/citations', authenticate, (req, res) => res.json({ citations: req.query.recheck ? workflow.recheckCitations(req.params.id) : workflow.citations(req.params.id) }));
    router.post('/:id/translations', authenticate, json, wrap(async (req, res) => res.status(201).json(await workflow.addTranslation(req.params.id, { ...req.body, translator: req.body.translator || who(req) }))));
    router.get('/:id/translations', authenticate, (req, res) => res.json({ translations: workflow.translations(req.params.id) }));

    // ------------------------------------------------------------ signatures and evidence (338–344)
    router.post('/:id/signatures', authenticate, json, wrap(async (req, res) => res.status(201).json(req.body.privateKey ? await signatures.sign(req.params.id, { ...req.body, by: who(req) }) : await signatures.attachSignature(req.params.id, { ...req.body, by: who(req) }))));
    router.get('/:id/signatures/verify', authenticate, wrap(async (req, res) => res.json(await signatures.verify(req.params.id))));
    router.post('/:id/sign-requests', authenticate, json, wrap(async (req, res) => res.status(201).json(await signatures.createRequest(req.params.id, { ...req.body, by: who(req) }))));
    router.get('/:id/sign-requests', authenticate, (req, res) => res.json({ requests: signatures.requests(req.params.id) }));
    router.post('/:id/evidence', authenticate, json, wrap(async (req, res) => res.status(201).json({ evidence: await evidence.register(req.params.id, { ...req.body, by: who(req) }) })));
    router.get('/:id/evidence', authenticate, wrap(async (req, res) => { const doc = store.get(req.params.id); if (!doc.evidence) return res.status(404).json({ error: 'not registered as evidence' }); res.json({ evidence: doc.evidence, custody: evidence.chain(doc.id) }); }));
    router.get('/:id/evidence/metadata', authenticate, wrap(async (req, res) => res.json(await evidence.verifyMetadata(req.params.id))));
    router.post('/:id/custody', authenticate, json, wrap(async (req, res) => res.status(201).json(await evidence.record(req.params.id, { ...req.body, by: req.body.by || who(req) }))));
    router.get('/:id/custody/verify', authenticate, wrap(async (req, res) => res.json(await evidence.verifyChain(req.params.id))));

    router.use((error, req, res, _next) => { const status = error.status || (error.type === 'entity.too.large' ? 413 : 500); if (status >= 500 && logger) logger.error('documents route error', { message: error.message, stack: error.stack }); res.status(status).json({ error: error.message, ...(error.expected ? { expected: error.expected, actual: error.actual } : {}), ...(error.missing ? { missing: error.missing } : {}), ...(error.lock ? { lock: error.lock } : {}), ...(error.scan ? { scan: error.scan } : {}) }); });
    app.use('/api/v1/documents', router);
    return { store, ocr, workflow, extraction, ready, get signatures() { return signatures; }, get evidence() { return evidence; }, stop() { return store.writeChain; } };
}

function summary(doc) { return { id: doc.id, name: doc.name, mime: doc.mime, size: doc.size, sha256: doc.sha256, version: doc.version, status: doc.status, jobId: doc.jobId, category: doc.category, tags: doc.tags, createdAt: doc.createdAt, createdBy: doc.createdBy, updatedAt: doc.updatedAt, scan: doc.scan && { status: doc.scan.status, engine: doc.scan.engine, threats: doc.scan.threats }, lock: doc.lock, legalHold: doc.legalHold, retention: doc.retention, supersededBy: doc.supersededBy, approvalStatus: doc.approvalStatus || null, expires: doc.expires, possibleDuplicates: doc.possibleDuplicates, extraction: doc.extraction ? { engine: doc.extraction.engine, confidence: doc.extraction.confidence, needsReview: doc.extraction.needsReview, reviewed: doc.extraction.reviewed } : null, evidence: doc.evidence ? { tamper: doc.evidence.tamper.verdict, captured: doc.evidence.timestamps.captured } : null }; }

module.exports = { mount, summary };
