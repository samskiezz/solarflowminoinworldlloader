/**
 * Document storage: the file-backed core behind /api/v1/documents.
 *
 * Covers programme items 301–312 and 345: batch and resumable chunked
 * uploads, SHA-256 integrity checks, malware scanning, AES-256-GCM at rest
 * with wrapped per-file keys, retention and legal holds, versions and
 * check-out locks, supersession warnings, hash-based duplicate detection
 * and bulk metadata editing with an audit trail.
 *
 * Layout under `dir`: index.json (metadata, atomic writes), blobs/<id>-<v>.bin
 * (ciphertext), chunks/<session>/<n> (resumable upload parts), master.key.
 */
'use strict';

const fs = require('fs');
const fsp = require('fs').promises;
const path = require('path');
const crypto = require('crypto');
const { DocumentCipher } = require('./crypto');
const { MalwareScanner } = require('./scanner');

const DEFAULT_POLICIES = {
    retentionYears: 7, maxUploadMb: 50, allowedTypes: 'pdf,jpg,jpeg,png,heic,csv,xlsx,docx,txt,json', scanUploads: true, encryptAtRest: true,
    shareLinkDays: 14, watermark: false, ocrLanguage: 'en', lowConfidence: 0.8, expiryReminderDays: 30, checkoutHours: 8
};
const EDITABLE_FIELDS = ['name', 'category', 'tags', 'jobId', 'meta', 'expires', 'description', 'language'];
const MIME_BY_EXT = { pdf: 'application/pdf', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', heic: 'image/heic', csv: 'text/csv', txt: 'text/plain', json: 'application/json', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' };

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const id = (prefix) => `${prefix}_${crypto.randomBytes(8).toString('hex')}`;
const fail = (message, status = 400, extra = {}) => Object.assign(new Error(message), { status, ...extra });
const ext = (name) => String(name || '').split('.').pop().toLowerCase();

class DocumentStore {
    constructor({ dir, policies = {}, masterKey, scanner, now } = {}) {
        if (!dir) throw new Error('DocumentStore needs a dir');
        this.dir = dir;
        this.policies = { ...DEFAULT_POLICIES, ...policies };
        this.now = now || (() => new Date());
        this.masterKey = masterKey;
        this.scanner = scanner || new MalwareScanner({ enabled: this.policies.scanUploads });
        this.index = { documents: {}, uploads: {}, audit: [], collections: {} };
        this.writeChain = Promise.resolve();
    }

    async init() {
        await fsp.mkdir(path.join(this.dir, 'blobs'), { recursive: true });
        await fsp.mkdir(path.join(this.dir, 'chunks'), { recursive: true });
        this.cipher = new DocumentCipher({ dir: this.dir, masterKey: this.masterKey });
        try { this.index = { ...this.index, ...JSON.parse(await fsp.readFile(path.join(this.dir, 'index.json'), 'utf8')) }; } catch (error) { if (error.code !== 'ENOENT') throw error; }
        return this;
    }

    /** Atomic, serialised index write. */
    save() {
        const target = path.join(this.dir, 'index.json');
        const payload = JSON.stringify(this.index);
        this.writeChain = this.writeChain.catch(() => {}).then(async () => {
            const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
            await fsp.writeFile(tmp, payload); await fsp.rename(tmp, target);
        });
        return this.writeChain;
    }

    setPolicies(patch) { Object.assign(this.policies, patch); this.scanner.enabled = this.policies.scanUploads !== false; return this.policies; }
    collection(name) { if (!this.index.collections[name]) this.index.collections[name] = []; return this.index.collections[name]; }
    audit(entry) { this.index.audit.push({ at: this.now().toISOString(), ...entry }); if (this.index.audit.length > 20000) this.index.audit.splice(0, this.index.audit.length - 20000); }
    auditFor(docId) { return this.index.audit.filter((e) => e.docId === docId); }

    get(docId) { const doc = this.index.documents[docId]; if (!doc || doc.status === 'disposed') throw fail('document not found', 404); return doc; }
    list({ jobId, category, status, q, includeDisposed = false } = {}) {
        return Object.values(this.index.documents).filter((d) => (includeDisposed || d.status !== 'disposed') && (!jobId || d.jobId === jobId) && (!category || d.category === category) && (!status || d.status === status)
            && (!q || `${d.name} ${d.description || ''} ${(d.tags || []).join(' ')}`.toLowerCase().includes(String(q).toLowerCase())));
    }

    // ------------------------------------------------------------- uploads (301, 303, 304, 305, 312)

    allowedType(filename, mime) {
        const allowed = String(this.policies.allowedTypes).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
        const e = ext(filename);
        return allowed.includes(e) || allowed.includes('*') || (mime && allowed.some((a) => MIME_BY_EXT[a] === mime && !e));
    }

    /** Stores one file. Returns { document } or { duplicateOf, document } or throws with .status. */
    async ingest(file, { by = 'system', jobId = null, category = null, meta = {}, tags = [], sha256Claimed, allowDuplicate = false, description, expires } = {}) {
        const data = Buffer.isBuffer(file.data) ? file.data : Buffer.from(file.data || '');
        const filename = file.filename || file.name || 'upload.bin';
        if (!data.length) throw fail(`${filename}: empty file`, 400);
        if (data.length > this.policies.maxUploadMb * 1024 * 1024) throw fail(`${filename}: exceeds the ${this.policies.maxUploadMb} MB upload policy`, 413);
        if (!this.allowedType(filename, file.contentType)) throw fail(`${filename}: type .${ext(filename)} is not in the allowed upload types`, 415);
        const hash = sha256(data);
        if (sha256Claimed && sha256Claimed.toLowerCase() !== hash) throw fail(`${filename}: integrity check failed (client sha256 ${sha256Claimed} ≠ server ${hash})`, 422, { expected: sha256Claimed, actual: hash });
        const duplicates = this.findDuplicates(hash, { filename, size: data.length });
        if (duplicates.exact.length && !allowDuplicate) return { duplicateOf: duplicates.exact[0].id, document: duplicates.exact[0], skipped: true };
        const scan = await this.scanner.scan(data, file.contentType || MIME_BY_EXT[ext(filename)]);
        if (scan.status === 'infected') { this.audit({ action: 'upload.rejected', by, filename, threats: scan.threats }); throw fail(`${filename}: malware detected (${scan.threats.join(', ')})`, 422, { scan }); }
        const docId = id('doc');
        const at = this.now().toISOString();
        const blob = await this.writeBlob(docId, 1, data);
        const retainUntil = new Date(this.now()); retainUntil.setFullYear(retainUntil.getFullYear() + Number(this.policies.retentionYears || 7));
        const doc = {
            id: docId, name: filename, mime: file.contentType || MIME_BY_EXT[ext(filename)] || 'application/octet-stream', size: data.length, sha256: hash, createdAt: at, createdBy: by, updatedAt: at,
            jobId, category, tags, meta, description: description || null, expires: expires || null, status: scan.status === 'unscanned' ? 'quarantined' : 'active', scan,
            version: 1, versions: [{ version: 1, sha256: hash, size: data.length, at, by, note: 'initial upload', blob }], blob,
            retention: { retainUntil: retainUntil.toISOString(), years: Number(this.policies.retentionYears || 7) }, legalHold: { active: false }, lock: null, supersededBy: null, approvals: [],
            possibleDuplicates: duplicates.similar.map((d) => d.id)
        };
        this.index.documents[docId] = doc;
        this.audit({ action: 'upload', docId, by, sha256: hash, size: data.length, scan: scan.status });
        await this.save();
        return { document: doc };
    }

    /** Batch upload (301): every file gets its own result so one bad file never fails the batch. */
    async batch(files, opts = {}) {
        const results = [];
        for (const file of files) {
            try { results.push({ filename: file.filename, ...(await this.ingest(file, { ...opts, sha256Claimed: file.sha256Claimed })) }); } catch (error) { results.push({ filename: file.filename, error: error.message, status: error.status || 500, expected: error.expected, actual: error.actual }); }
        }
        return { results, stored: results.filter((r) => r.document && !r.skipped).length, duplicates: results.filter((r) => r.duplicateOf).length, failed: results.filter((r) => r.error).length };
    }

    findDuplicates(hash, { filename, size } = {}) {
        const docs = Object.values(this.index.documents).filter((d) => d.status !== 'disposed');
        const exact = docs.filter((d) => d.sha256 === hash);
        const similar = docs.filter((d) => d.sha256 !== hash && filename && d.name.toLowerCase() === String(filename).toLowerCase() && (!size || Math.abs(d.size - size) / Math.max(d.size, 1) < 0.02));
        return { exact, similar };
    }

    async writeBlob(docId, version, data) {
        const file = `${docId}-${version}.bin`;
        let key = null; let payload = data;
        if (this.policies.encryptAtRest !== false) { const enc = this.cipher.encrypt(data, `${docId}:${version}`); payload = enc.cipherText; key = enc.key; }
        await fsp.writeFile(path.join(this.dir, 'blobs', file), payload, { mode: 0o600 });
        return { file, encrypted: Boolean(key), key };
    }

    async readBlob(docId, version) {
        const doc = this.get(docId);
        const v = version ? doc.versions.find((x) => x.version === Number(version)) : doc;
        if (!v) throw fail('version not found', 404);
        const raw = await fsp.readFile(path.join(this.dir, 'blobs', v.blob.file));
        const data = v.blob.encrypted ? this.cipher.decrypt(raw, v.blob.key, `${docId}:${v.version || doc.version}`) : raw;
        if (sha256(data) !== v.sha256) throw fail('stored file failed its integrity check', 500);
        return data;
    }

    /** Raw ciphertext as stored on disk – used by tests to prove nothing is in clear. */
    readStoredBytes(docId) { return fs.readFileSync(path.join(this.dir, 'blobs', this.get(docId).blob.file)); }

    // -------------------------------------------------- resumable chunked uploads (302)

    async startUpload({ filename, size, sha256: claimed, chunkSize = 1024 * 1024, by = 'system', ...rest }) {
        if (!filename || !Number.isFinite(Number(size)) || Number(size) <= 0) throw fail('filename and size are required', 400);
        if (Number(size) > this.policies.maxUploadMb * 1024 * 1024) throw fail(`exceeds the ${this.policies.maxUploadMb} MB upload policy`, 413);
        if (!this.allowedType(filename)) throw fail(`type .${ext(filename)} is not allowed`, 415);
        const session = { id: id('up'), filename, size: Number(size), sha256: claimed || null, chunkSize: Number(chunkSize), totalChunks: Math.ceil(Number(size) / Number(chunkSize)), received: [], by, createdAt: this.now().toISOString(), options: rest, status: 'open' };
        this.index.uploads[session.id] = session;
        await fsp.mkdir(path.join(this.dir, 'chunks', session.id), { recursive: true });
        await this.save();
        return session;
    }

    uploadStatus(sessionId) {
        const s = this.index.uploads[sessionId]; if (!s) throw fail('upload session not found', 404);
        const missing = []; for (let i = 0; i < s.totalChunks; i++) if (!s.received.includes(i)) missing.push(i);
        return { ...s, missing, complete: missing.length === 0 };
    }

    async putChunk(sessionId, index, buffer) {
        const s = this.index.uploads[sessionId]; if (!s || s.status !== 'open') throw fail('upload session not open', 404);
        const i = Number(index);
        if (!Number.isInteger(i) || i < 0 || i >= s.totalChunks) throw fail(`chunk index out of range (0..${s.totalChunks - 1})`, 400);
        const expected = i === s.totalChunks - 1 ? s.size - i * s.chunkSize : s.chunkSize;
        if (buffer.length !== expected) throw fail(`chunk ${i} should be ${expected} bytes, got ${buffer.length}`, 400);
        await fsp.writeFile(path.join(this.dir, 'chunks', sessionId, String(i)), buffer);
        if (!s.received.includes(i)) s.received.push(i);
        await this.save();
        return this.uploadStatus(sessionId);
    }

    async completeUpload(sessionId, opts = {}) {
        const status = this.uploadStatus(sessionId);
        if (!status.complete) throw fail(`upload incomplete: missing chunks ${status.missing.slice(0, 20).join(',')}`, 409, { missing: status.missing });
        const parts = []; for (let i = 0; i < status.totalChunks; i++) parts.push(await fsp.readFile(path.join(this.dir, 'chunks', sessionId, String(i))));
        const data = Buffer.concat(parts);
        const result = await this.ingest({ filename: status.filename, data }, { ...status.options, ...opts, by: opts.by || status.by, sha256Claimed: status.sha256 || opts.sha256Claimed });
        this.index.uploads[sessionId].status = 'complete';
        await fsp.rm(path.join(this.dir, 'chunks', sessionId), { recursive: true, force: true });
        await this.save();
        return result;
    }

    // ---------------------------------------------- versions and check-out (308, 309, 311)

    assertWritable(doc, by) {
        if (doc.lock && doc.lock.by !== by && new Date(doc.lock.expires) > this.now()) throw fail(`document is checked out by ${doc.lock.by} until ${doc.lock.expires}`, 423, { lock: doc.lock });
        if (doc.legalHold.active) throw fail('document is under legal hold and cannot be modified', 423);
    }

    async addVersion(docId, data, { by = 'system', note = '', sha256Claimed } = {}) {
        const doc = this.get(docId); this.assertWritable(doc, by);
        const hash = sha256(data);
        if (sha256Claimed && sha256Claimed.toLowerCase() !== hash) throw fail('integrity check failed', 422);
        if (hash === doc.sha256) throw fail('new version is identical to the current version', 409);
        const scan = await this.scanner.scan(data, doc.mime);
        if (scan.status === 'infected') throw fail(`malware detected (${scan.threats.join(', ')})`, 422);
        const version = doc.version + 1; const at = this.now().toISOString();
        const blob = await this.writeBlob(docId, version, data);
        doc.versions.push({ version, sha256: hash, size: data.length, at, by, note, blob });
        Object.assign(doc, { version, sha256: hash, size: data.length, blob, updatedAt: at, scan });
        if (doc.lock && doc.lock.by === by) doc.lock = null; // checking in a new version releases the lock
        this.audit({ action: 'version', docId, by, version, note });
        await this.save();
        return doc;
    }

    async checkout(docId, by, hours) {
        const doc = this.get(docId);
        if (doc.lock && doc.lock.by !== by && new Date(doc.lock.expires) > this.now()) throw fail(`already checked out by ${doc.lock.by}`, 409, { lock: doc.lock });
        const expires = new Date(this.now().getTime() + (hours || this.policies.checkoutHours) * 3600 * 1000).toISOString();
        doc.lock = { by, at: this.now().toISOString(), expires };
        this.audit({ action: 'checkout', docId, by, expires }); await this.save();
        return doc.lock;
    }

    async checkin(docId, by, { force = false } = {}) {
        const doc = this.get(docId);
        if (!doc.lock) return null;
        if (doc.lock.by !== by && !force) throw fail(`checked out by ${doc.lock.by}; only they (or an admin with force) can check it in`, 403);
        doc.lock = null; this.audit({ action: 'checkin', docId, by, force }); await this.save();
        return doc;
    }

    async supersede(oldId, newId, by = 'system', reason = '') {
        const old = this.get(oldId); const next = this.get(newId);
        if (oldId === newId) throw fail('a document cannot supersede itself', 400);
        old.supersededBy = { id: newId, name: next.name, at: this.now().toISOString(), by, reason };
        next.supersedes = next.supersedes || []; if (!next.supersedes.includes(oldId)) next.supersedes.push(oldId);
        this.audit({ action: 'supersede', docId: oldId, by, newId, reason }); await this.save();
        return old;
    }

    /** Warnings a reader should see before relying on a document (311, 327, 304). */
    warnings(docId) {
        const doc = this.get(docId); const out = [];
        if (doc.supersededBy) out.push({ code: 'superseded', message: `Superseded by ${doc.supersededBy.name} (${doc.supersededBy.id}) on ${doc.supersededBy.at}`, by: doc.supersededBy.id });
        if (doc.expires && new Date(doc.expires) < this.now()) out.push({ code: 'expired', message: `Expired on ${doc.expires}` });
        if (doc.status === 'quarantined') out.push({ code: 'unscanned', message: doc.scan.reason || 'Not scanned for malware' });
        if (doc.lock && new Date(doc.lock.expires) > this.now()) out.push({ code: 'checked-out', message: `Checked out by ${doc.lock.by}` });
        if (doc.approvals.length && doc.approvals.some((a) => a.status === 'rejected')) out.push({ code: 'rejected', message: 'An approval was rejected' });
        return out;
    }

    // -------------------------------------------------- retention, legal holds (306, 307, 327)

    async setRetention(docId, { years, retainUntil, by = 'system' }) {
        const doc = this.get(docId);
        if (doc.legalHold.active) throw fail('retention cannot be changed while a legal hold is active', 423);
        const until = retainUntil ? new Date(retainUntil) : (() => { const d = new Date(doc.createdAt); d.setFullYear(d.getFullYear() + Number(years)); return d; })();
        if (Number.isNaN(until.getTime())) throw fail('invalid retention date', 400);
        doc.retention = { retainUntil: until.toISOString(), years: years || doc.retention.years };
        this.audit({ action: 'retention', docId, by, retainUntil: doc.retention.retainUntil }); await this.save();
        return doc.retention;
    }

    async setLegalHold(docId, { active, reason = '', by = 'system', matter = null }) {
        const doc = this.get(docId);
        doc.legalHold = active ? { active: true, reason, matter, by, at: this.now().toISOString() } : { active: false, releasedBy: by, releasedAt: this.now().toISOString(), previous: doc.legalHold };
        this.audit({ action: active ? 'hold.apply' : 'hold.release', docId, by, reason, matter }); await this.save();
        return doc.legalHold;
    }

    /** Disposal honours the hold and the retention date unless an admin forces it (which is audited). */
    async dispose(docId, { by = 'system', force = false, reason = '' } = {}) {
        const doc = this.get(docId);
        if (doc.legalHold.active) throw fail(`legal hold active (${doc.legalHold.reason || 'no reason recorded'}); disposal blocked`, 423);
        if (new Date(doc.retention.retainUntil) > this.now() && !force) throw fail(`retention period runs until ${doc.retention.retainUntil}`, 423);
        for (const v of doc.versions) await fsp.rm(path.join(this.dir, 'blobs', v.blob.file), { force: true });
        doc.status = 'disposed'; doc.disposed = { at: this.now().toISOString(), by, force, reason };
        this.audit({ action: 'dispose', docId, by, force, reason }); await this.save();
        return doc;
    }

    retentionSweep() {
        const now = this.now();
        const docs = Object.values(this.index.documents).filter((d) => d.status !== 'disposed');
        return {
            disposable: docs.filter((d) => !d.legalHold.active && new Date(d.retention.retainUntil) <= now).map((d) => ({ id: d.id, name: d.name, retainUntil: d.retention.retainUntil })),
            held: docs.filter((d) => d.legalHold.active).map((d) => ({ id: d.id, name: d.name, reason: d.legalHold.reason })),
            expiring: this.expiring()
        };
    }

    expiring(withinDays) {
        const days = Number(withinDays || this.policies.expiryReminderDays); const now = this.now(); const horizon = new Date(now.getTime() + days * 86400 * 1000);
        return Object.values(this.index.documents).filter((d) => d.status !== 'disposed' && d.expires && new Date(d.expires) <= horizon)
            .map((d) => ({ id: d.id, name: d.name, expires: d.expires, daysLeft: Math.ceil((new Date(d.expires) - now) / 86400000), expired: new Date(d.expires) < now }));
    }

    // -------------------------------------------------------------- metadata (345)

    async bulkUpdate(ids, patch, { by = 'system', dryRun = false } = {}) {
        const unknown = Object.keys(patch).filter((k) => !EDITABLE_FIELDS.includes(k));
        if (unknown.length) throw fail(`fields not editable in bulk: ${unknown.join(', ')}`, 400);
        const results = [];
        for (const docId of ids) {
            try {
                const doc = this.get(docId); this.assertWritable(doc, by);
                const before = {}; for (const k of Object.keys(patch)) before[k] = doc[k];
                if (!dryRun) {
                    for (const [k, v] of Object.entries(patch)) {
                        if (k === 'tags') doc.tags = [...new Set([].concat(v).map(String))];
                        else if (k === 'meta') doc.meta = { ...(doc.meta || {}), ...v };
                        else doc[k] = v;
                    }
                    doc.updatedAt = this.now().toISOString();
                    this.audit({ action: 'bulk.update', docId, by, before, patch });
                }
                results.push({ id: docId, ok: true, before });
            } catch (error) { results.push({ id: docId, ok: false, error: error.message, status: error.status }); }
        }
        if (!dryRun) await this.save();
        return { dryRun, updated: results.filter((r) => r.ok).length, skipped: results.filter((r) => !r.ok).length, results };
    }

    async patch(docId, fields) { const doc = this.get(docId); Object.assign(doc, fields, { updatedAt: this.now().toISOString() }); await this.save(); return doc; }
}

module.exports = { DocumentStore, DEFAULT_POLICIES, EDITABLE_FIELDS, sha256, newId: id, fail };
