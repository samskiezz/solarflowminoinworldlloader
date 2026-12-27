/**
 * Encryption at rest for stored documents (programme item 305).
 *
 * Every file gets its own random 256-bit data key (DEK). The file body is
 * AES-256-GCM encrypted with the DEK; the DEK is then "wrapped" (itself
 * AES-256-GCM encrypted) with the key-encryption key (KEK) so that rotating
 * the KEK only means re-wrapping small keys, never re-encrypting files.
 *
 * KEK resolution order: explicit option → DOCUMENTS_MASTER_KEY env (hex, 64
 * chars) → a key file in the document directory, generated once with
 * mode 0600. Ciphertext layout: 12-byte IV ‖ ciphertext ‖ 16-byte tag.
 */
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const ALGO = 'aes-256-gcm';
const IV_BYTES = 12;
const TAG_BYTES = 16;

function resolveMasterKey(dir, explicit) {
    if (explicit) return Buffer.isBuffer(explicit) ? explicit : Buffer.from(String(explicit), 'hex');
    const env = process.env.DOCUMENTS_MASTER_KEY;
    if (env && /^[0-9a-fA-F]{64}$/.test(env)) return Buffer.from(env, 'hex');
    const file = path.join(dir, 'master.key');
    try {
        const raw = fs.readFileSync(file, 'utf8').trim();
        if (/^[0-9a-fA-F]{64}$/.test(raw)) return Buffer.from(raw, 'hex');
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
    }
    const key = crypto.randomBytes(32);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, key.toString('hex'), { mode: 0o600 });
    return key;
}

class DocumentCipher {
    constructor({ dir, masterKey } = {}) {
        this.kek = resolveMasterKey(dir || process.cwd(), masterKey);
        if (this.kek.length !== 32) throw new Error('document master key must be 32 bytes');
        this.kekId = crypto.createHash('sha256').update(this.kek).digest('hex').slice(0, 16);
    }

    /** Encrypts `plain` with a fresh DEK. Returns { cipherText, key } where key is the wrapped-key record. */
    encrypt(plain, aad = '') {
        const dek = crypto.randomBytes(32);
        const iv = crypto.randomBytes(IV_BYTES);
        const cipher = crypto.createCipheriv(ALGO, dek, iv);
        if (aad) cipher.setAAD(Buffer.from(aad));
        const body = Buffer.concat([cipher.update(plain), cipher.final()]);
        const cipherText = Buffer.concat([iv, body, cipher.getAuthTag()]);
        return { cipherText, key: this.wrap(dek) };
    }

    decrypt(cipherText, key, aad = '') {
        if (cipherText.length < IV_BYTES + TAG_BYTES) throw new Error('ciphertext too short');
        const dek = this.unwrap(key);
        const iv = cipherText.subarray(0, IV_BYTES);
        const tag = cipherText.subarray(cipherText.length - TAG_BYTES);
        const body = cipherText.subarray(IV_BYTES, cipherText.length - TAG_BYTES);
        const decipher = crypto.createDecipheriv(ALGO, dek, iv);
        if (aad) decipher.setAAD(Buffer.from(aad));
        decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(body), decipher.final()]);
    }

    wrap(dek) {
        const iv = crypto.randomBytes(IV_BYTES);
        const cipher = crypto.createCipheriv(ALGO, this.kek, iv);
        const wrapped = Buffer.concat([cipher.update(dek), cipher.final()]);
        return { algo: ALGO, kekId: this.kekId, iv: iv.toString('base64'), wrapped: wrapped.toString('base64'), tag: cipher.getAuthTag().toString('base64') };
    }

    unwrap(key) {
        if (!key || key.kekId !== this.kekId) throw Object.assign(new Error('file key was wrapped with a different master key'), { status: 500 });
        const decipher = crypto.createDecipheriv(ALGO, this.kek, Buffer.from(key.iv, 'base64'));
        decipher.setAuthTag(Buffer.from(key.tag, 'base64'));
        return Buffer.concat([decipher.update(Buffer.from(key.wrapped, 'base64')), decipher.final()]);
    }

    /** Re-wraps a file key under a new master key without touching the file body. */
    rewrap(key, newCipher) {
        return newCipher.wrap(this.unwrap(key));
    }
}

module.exports = { DocumentCipher, ALGO };
