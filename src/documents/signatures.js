/**
 * Signed-document verification and electronic signature requests
 * (programme items 338–340).
 *
 * Two kinds of signature live here:
 *  - Detached Ed25519 signatures over the document bytes: a signer (a
 *    manufacturer, a certifier, this server) signs the SHA-256 of the
 *    file; verification recomputes the hash of the stored version and
 *    checks it against the signer's public key, so a modified file or a
 *    wrong key fails loudly.
 *  - Electronic signature requests: each signer gets a one-time token,
 *    their view/sign/decline events are recorded, and on signing the
 *    server produces an Ed25519 attestation over (document hash, signer,
 *    time) with its own key so completed requests are verifiable later.
 */
'use strict';

const crypto = require('crypto');
const { fail, newId } = require('./DocumentStore');

function generateKeyPair() {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    return { publicKey: publicKey.export({ type: 'spki', format: 'pem' }), privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }) };
}
const digest = (data) => crypto.createHash('sha256').update(data).digest();
function signBuffer(data, privateKeyPem) { return crypto.sign(null, digest(data), crypto.createPrivateKey(privateKeyPem)).toString('base64'); }
function verifyBuffer(data, signatureB64, publicKeyPem) { try { return crypto.verify(null, digest(data), crypto.createPublicKey(publicKeyPem), Buffer.from(signatureB64, 'base64')); } catch { return false; } }
const fingerprint = (publicKeyPem) => crypto.createHash('sha256').update(crypto.createPublicKey(publicKeyPem).export({ type: 'spki', format: 'der' })).digest('hex').slice(0, 32);

class SignatureService {
    constructor(store, { serverKey } = {}) {
        this.store = store;
        this.serverKey = serverKey || this.loadServerKey();
    }
    col(name) { return this.store.collection(name); }

    /** The server's attestation key is persisted in the index so attestations stay verifiable across restarts. */
    loadServerKey() {
        const keys = this.store.index.serverKeys || (this.store.index.serverKeys = {});
        if (!keys.signing) { keys.signing = { ...generateKeyPair(), createdAt: new Date().toISOString() }; }
        return keys.signing;
    }
    get publicKey() { return this.serverKey.publicKey; }

    // ------------------------------------------------- detached signatures (338)

    /** Attaches a detached signature made elsewhere (or by `sign()` below). */
    async attachSignature(docId, { signer, publicKey, signature, algorithm = 'ed25519', by = 'system' }) {
        const doc = this.store.get(docId); if (!publicKey || !signature) throw fail('publicKey and signature are required', 400);
        const data = await this.store.readBlob(docId); const valid = verifyBuffer(data, signature, publicKey);
        const rec = { id: newId('sig'), docId, signer, algorithm, publicKey, fingerprint: fingerprint(publicKey), signature, version: doc.version, sha256: doc.sha256, attachedBy: by, at: this.store.now().toISOString(), validAtAttach: valid };
        this.col('signatures').push(rec); this.store.audit({ action: 'signature.attach', docId, by, signer, valid }); await this.store.save();
        return rec;
    }
    /** Signs the current version with a caller-supplied private key (kept out of the store) and attaches the result. */
    async sign(docId, { signer, privateKey, publicKey, by }) { const data = await this.store.readBlob(docId); return this.attachSignature(docId, { signer, publicKey, signature: signBuffer(data, privateKey), by: by || signer }); }

    /** Verifies every signature on the document against the bytes currently stored. */
    async verify(docId) {
        const doc = this.store.get(docId); const data = await this.store.readBlob(docId); const currentHash = crypto.createHash('sha256').update(data).digest('hex');
        const results = this.col('signatures').filter((s) => s.docId === docId).map((s) => {
            const valid = verifyBuffer(data, s.signature, s.publicKey);
            return { id: s.id, signer: s.signer, fingerprint: s.fingerprint, signedVersion: s.version, currentVersion: doc.version, valid, reason: valid ? 'signature matches the stored bytes' : s.version !== doc.version ? `signed version ${s.version} but the document is now version ${doc.version}` : s.sha256 !== currentHash ? 'stored bytes differ from the signed bytes' : 'signature does not verify with the recorded public key' };
        });
        return { docId, sha256: currentHash, signatures: results, allValid: results.length > 0 && results.every((r) => r.valid), count: results.length };
    }

    // -------------------------------------------------- e-signature requests (339, 340)

    async createRequest(docId, { signers = [], by = 'system', message = '', expiresInDays = 14 }) {
        const doc = this.store.get(docId); if (!signers.length) throw fail('at least one signer is required', 400);
        const req = { id: newId('esr'), docId, version: doc.version, sha256: doc.sha256, requestedBy: by, requestedAt: this.store.now().toISOString(), expiresAt: new Date(this.store.now().getTime() + expiresInDays * 86400000).toISOString(), message, status: 'sent',
            signers: signers.map((s) => ({ name: s.name, email: s.email || null, role: s.role || 'signer', order: s.order || 0, token: crypto.randomBytes(18).toString('base64url'), status: 'sent', events: [{ type: 'sent', at: this.store.now().toISOString() }] })) };
        this.col('sign_requests').push(req); this.store.audit({ action: 'esign.request', docId, by, signers: signers.map((s) => s.name) }); await this.store.save();
        return this.publicView(req, true);
    }

    findByToken(token) { for (const r of this.col('sign_requests')) { const s = r.signers.find((x) => x.token === token); if (s) return { request: r, signer: s }; } throw fail('signing link not found', 404); }

    async recordView(token, { ip = '' } = {}) { const { request, signer } = this.findByToken(token); this.assertOpen(request); if (signer.status === 'sent') signer.status = 'viewed'; signer.events.push({ type: 'viewed', at: this.store.now().toISOString(), ip }); await this.store.save(); return this.publicView(request); }

    async signWithToken(token, { name, ip = '', consent = true, method = 'typed' }) {
        const { request, signer } = this.findByToken(token); this.assertOpen(request);
        if (signer.status === 'signed') throw fail('already signed', 409); if (!consent) throw fail('consent to sign electronically is required', 400);
        if (signer.order) { const earlier = request.signers.filter((s) => s.order && s.order < signer.order && s.status !== 'signed'); if (earlier.length) throw fail(`waiting for ${earlier.map((s) => s.name).join(', ')} to sign first`, 409); }
        const doc = this.store.get(request.docId); if (doc.sha256 !== request.sha256) throw fail('document changed since the request was sent; a new request is needed', 409);
        const at = this.store.now().toISOString(); const payload = JSON.stringify({ docId: doc.id, sha256: doc.sha256, signer: name || signer.name, email: signer.email, at, method });
        signer.status = 'signed'; signer.signedAt = at; signer.signedName = name || signer.name; signer.attestation = { payload, signature: signBuffer(Buffer.from(payload), this.serverKey.privateKey), serverKeyFingerprint: fingerprint(this.serverKey.publicKey) };
        signer.events.push({ type: 'signed', at, ip, method });
        this.updateCompletion(request); this.store.audit({ action: 'esign.sign', docId: doc.id, by: signer.signedName, requestId: request.id }); await this.store.save();
        return this.publicView(request);
    }

    async decline(token, { reason = '' } = {}) { const { request, signer } = this.findByToken(token); this.assertOpen(request); signer.status = 'declined'; signer.events.push({ type: 'declined', at: this.store.now().toISOString(), reason }); request.status = 'declined'; request.completedAt = this.store.now().toISOString(); await this.store.save(); return this.publicView(request); }

    assertOpen(request) { if (['completed', 'declined', 'cancelled'].includes(request.status)) throw fail(`request is ${request.status}`, 410); if (new Date(request.expiresAt) <= this.store.now()) { request.status = 'expired'; throw fail('request expired', 410); } }
    updateCompletion(request) { const signed = request.signers.filter((s) => s.status === 'signed').length; request.status = signed === request.signers.length ? 'completed' : signed ? 'partial' : request.status; if (request.status === 'completed') request.completedAt = this.store.now().toISOString(); }

    /** Completion tracking: counts, who is outstanding, the next signer in an ordered flow, and overdue state. */
    tracking(requestId) {
        const r = this.col('sign_requests').find((x) => x.id === requestId); if (!r) throw fail('request not found', 404);
        const signed = r.signers.filter((s) => s.status === 'signed'); const outstanding = r.signers.filter((s) => s.status !== 'signed' && s.status !== 'declined');
        const next = outstanding.slice().sort((a, b) => a.order - b.order)[0] || null;
        return { id: r.id, docId: r.docId, status: r.status, total: r.signers.length, signed: signed.length, outstanding: outstanding.map((s) => ({ name: s.name, status: s.status, lastEvent: s.events[s.events.length - 1] })), next: next ? next.name : null, percent: Math.round(signed.length / r.signers.length * 100), expiresAt: r.expiresAt, overdue: new Date(r.expiresAt) <= this.store.now() && r.status !== 'completed', completedAt: r.completedAt || null };
    }

    /** Verifies the server attestations of a completed request against the stored bytes. */
    async verifyRequest(requestId) {
        const r = this.col('sign_requests').find((x) => x.id === requestId); if (!r) throw fail('request not found', 404);
        const data = await this.store.readBlob(r.docId); const hash = crypto.createHash('sha256').update(data).digest('hex');
        const signers = r.signers.filter((s) => s.attestation).map((s) => ({ name: s.signedName, at: s.signedAt, attestationValid: verifyBuffer(Buffer.from(s.attestation.payload), s.attestation.signature, this.serverKey.publicKey), hashMatches: JSON.parse(s.attestation.payload).sha256 === hash }));
        return { requestId, status: r.status, documentUnchanged: hash === r.sha256, signers, valid: r.status === 'completed' && hash === r.sha256 && signers.every((s) => s.attestationValid && s.hashMatches) };
    }

    publicView(r, withTokens = false) { return { ...r, signers: r.signers.map((s) => ({ ...s, token: withTokens ? s.token : undefined, attestation: s.attestation ? { serverKeyFingerprint: s.attestation.serverKeyFingerprint, signature: s.attestation.signature } : undefined })) }; }
    requests(docId) { return this.col('sign_requests').filter((r) => r.docId === docId).map((r) => this.publicView(r)); }
}

module.exports = { SignatureService, generateKeyPair, signBuffer, verifyBuffer, fingerprint };
