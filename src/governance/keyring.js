/**
 * Envelope encryption key ring (876, 877).
 *
 * Data is encrypted with AES-256-GCM *data keys*; each data key is stored
 * wrapped (again AES-256-GCM) by a *master key* that is never persisted by
 * this module – it is supplied at start-up (environment / HSM / the
 * organisation's own key material via `importMasterKey()`). Rotating a data
 * key makes a new active key while old ones remain decryptable; rotating
 * the master key re-wraps every data key; `reencrypt()` is the job that
 * walks stored envelopes and moves them to the active data key so old keys
 * can finally be retired.
 */
'use strict';

const crypto = require('crypto');

const ALGO = 'aes-256-gcm';
const KEY_BYTES = 32;

function parseKeyMaterial(material) {
    if (Buffer.isBuffer(material)) return material;
    const s = String(material || '').trim();
    if (/^[a-f0-9]{64}$/i.test(s)) return Buffer.from(s, 'hex');
    const b64 = Buffer.from(s, 'base64');
    if (b64.length === KEY_BYTES) return b64;
    const e = new Error('Master key must be 32 bytes (hex or base64)'); e.status = 400; throw e;
}

const fingerprint = (key) => crypto.createHash('sha256').update(key).digest('hex').slice(0, 16);

function seal(key, plaintext, aad) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv(ALGO, key, iv);
    if (aad) cipher.setAAD(Buffer.from(aad));
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    return { iv: iv.toString('base64'), ciphertext: ciphertext.toString('base64'), tag: cipher.getAuthTag().toString('base64') };
}

function unseal(key, box, aad) {
    const decipher = crypto.createDecipheriv(ALGO, key, Buffer.from(box.iv, 'base64'));
    if (aad) decipher.setAAD(Buffer.from(aad));
    decipher.setAuthTag(Buffer.from(box.tag, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(box.ciphertext, 'base64')), decipher.final()]);
}

class KeyRing {
    /**
     * @param {object} options
     * @param {object} [options.store]          persistence for wrapped keys (never plaintext)
     * @param {string} [options.key]
     * @param {Buffer|string} [options.masterKey] 32-byte master key; generated (ephemeral) when absent
     * @param {function} [options.audit]
     */
    constructor(options = {}) {
        this.store = options.store || null;
        this.key = options.key || 'governance_keyring';
        this.audit = options.audit || (() => {});
        this.masters = new Map(); // id -> Buffer, memory only
        this.state = { masterKeys: [], dataKeys: [], activeDataKeyId: null, activeMasterKeyId: null };
        this.initialMaster = options.masterKey ? parseKeyMaterial(options.masterKey) : null;
        this.loaded = false;
    }

    async init() {
        if (this.loaded) return this;
        if (this.store) { const saved = await this.store.get(this.key); if (saved) this.state = saved; }
        if (this.initialMaster) {
            this.registerMaster(this.initialMaster, { source: this.state.masterKeys.length ? 'provided' : 'provided', activate: !this.state.activeMasterKeyId });
        } else if (!this.state.activeMasterKeyId) {
            this.registerMaster(crypto.randomBytes(KEY_BYTES), { source: 'generated', activate: true });
        }
        if (!this.state.activeDataKeyId) await this.rotateDataKey('system');
        this.loaded = true;
        return this;
    }

    registerMaster(material, { source, activate, label, importedBy } = {}) {
        const fp = fingerprint(material);
        let entry = this.state.masterKeys.find((m) => m.fingerprint === fp);
        if (!entry) {
            entry = { id: `mk-${fp}`, fingerprint: fp, source, label: label || null, importedBy: importedBy || null, createdAt: new Date().toISOString(), status: 'active' };
            this.state.masterKeys.push(entry);
        }
        this.masters.set(entry.id, material);
        if (activate) this.state.activeMasterKeyId = entry.id;
        return entry;
    }

    async save() { if (this.store) await this.store.set(this.key, this.state); }

    masterFor(id) {
        const material = this.masters.get(id);
        if (!material) { const e = new Error(`Master key ${id} is not loaded`); e.status = 503; throw e; }
        return material;
    }

    wrapDataKey(plain, dataKeyId, masterKeyId) {
        return { masterKeyId, ...seal(this.masterFor(masterKeyId), plain, dataKeyId) };
    }

    unwrapDataKey(entry) {
        return unseal(this.masterFor(entry.wrapped.masterKeyId), entry.wrapped, entry.id);
    }

    dataKey(id) {
        const entry = this.state.dataKeys.find((k) => k.id === id);
        if (!entry) { const e = new Error(`Unknown data key ${id}`); e.status = 404; throw e; }
        if (entry.status === 'retired') { const e = new Error(`Data key ${id} is retired`); e.status = 410; throw e; }
        return entry;
    }

    /** 876: new active data key; previous key stays usable for decryption. */
    async rotateDataKey(actor = 'system') {
        const version = this.state.dataKeys.length + 1;
        const id = `dk-${version}-${crypto.randomBytes(4).toString('hex')}`;
        const plain = crypto.randomBytes(KEY_BYTES);
        for (const k of this.state.dataKeys) if (k.status === 'active') k.status = 'rotated';
        this.state.dataKeys.push({ id, version, status: 'active', createdAt: new Date().toISOString(), wrapped: this.wrapDataKey(plain, id, this.state.activeMasterKeyId) });
        this.state.activeDataKeyId = id;
        await this.save();
        this.audit({ type: 'keyring.datakey.rotated', actor, target: id, details: { version } });
        return { id, version };
    }

    /** Re-wraps every data key under a new master key (generated or supplied). */
    async rotateMasterKey(actor = 'system', material = null, meta = {}) {
        const next = this.registerMaster(material ? parseKeyMaterial(material) : crypto.randomBytes(KEY_BYTES), { source: material ? 'imported' : 'generated', activate: false, ...meta });
        const previous = this.state.activeMasterKeyId;
        for (const k of this.state.dataKeys) {
            if (k.status === 'retired') continue;
            const plain = this.unwrapDataKey(k);
            k.wrapped = this.wrapDataKey(plain, k.id, next.id);
            plain.fill(0);
        }
        this.state.activeMasterKeyId = next.id;
        for (const m of this.state.masterKeys) if (m.id !== next.id && m.status === 'active') m.status = 'retired';
        await this.save();
        this.audit({ type: 'keyring.masterkey.rotated', actor, target: next.id, severity: 'high', details: { previous, rewrapped: this.state.dataKeys.length } });
        return { id: next.id, fingerprint: next.fingerprint, previous };
    }

    /** 877: the organisation supplies its own master key; everything is re-wrapped under it. */
    async importMasterKey(material, { importedBy, label } = {}) {
        return this.rotateMasterKey(importedBy || 'org', material, { label, importedBy });
    }

    async retireDataKey(id, actor = 'system') {
        const entry = this.dataKey(id);
        if (entry.status === 'active') { const e = new Error('Cannot retire the active data key'); e.status = 409; throw e; }
        entry.status = 'retired';
        entry.retiredAt = new Date().toISOString();
        await this.save();
        this.audit({ type: 'keyring.datakey.retired', actor, target: id });
    }

    // ---------------------------------------------------------------- envelopes

    encrypt(plaintext, aad) {
        const entry = this.dataKey(this.state.activeDataKeyId);
        const key = this.unwrapDataKey(entry);
        const box = seal(key, Buffer.isBuffer(plaintext) ? plaintext : Buffer.from(String(plaintext), 'utf8'), aad);
        key.fill(0);
        return { v: 1, keyId: entry.id, aad: aad || null, ...box };
    }

    decrypt(envelope) {
        if (!envelope || envelope.v !== 1) { const e = new Error('Not an envelope'); e.status = 400; throw e; }
        const key = this.unwrapDataKey(this.dataKey(envelope.keyId));
        try { return unseal(key, envelope, envelope.aad || undefined); }
        catch { const e = new Error('Decryption failed (tampered or wrong key)'); e.status = 400; throw e; }
        finally { key.fill(0); }
    }

    encryptJson(value, aad) { return this.encrypt(JSON.stringify(value), aad); }
    decryptJson(envelope) { return JSON.parse(this.decrypt(envelope).toString('utf8')); }

    /**
     * Re-encryption job: `read()` yields { ref, envelope }, `write(ref, env)`
     * stores the new envelope. Items already on the active key are skipped.
     */
    async reencrypt(read, write, options = {}) {
        const active = this.state.activeDataKeyId;
        const result = { startedAt: new Date().toISOString(), activeKeyId: active, processed: 0, reencrypted: 0, skipped: 0, failed: [], dryRun: Boolean(options.dryRun) };
        for await (const item of read()) {
            result.processed += 1;
            if (!item.envelope || item.envelope.keyId === active) { result.skipped += 1; continue; }
            try {
                const plain = this.decrypt(item.envelope);
                if (!options.dryRun) await write(item.ref, this.encrypt(plain, item.envelope.aad || undefined));
                result.reencrypted += 1;
            } catch (error) { result.failed.push({ ref: item.ref, error: error.message }); }
        }
        result.finishedAt = new Date().toISOString();
        this.audit({ type: 'keyring.reencrypt', actor: options.actor || 'system', outcome: result.failed.length ? 'failure' : 'success', details: { processed: result.processed, reencrypted: result.reencrypted, failed: result.failed.length } });
        return result;
    }

    /** Walks a store and re-encrypts `field` on every record whose key matches. */
    async reencryptStore(store, options = {}) {
        const field = options.field || 'envelope';
        const match = options.match || (() => true);
        const read = async function* () {
            for (const key of await store.keys()) {
                if (!match(key)) continue;
                const record = await store.get(key);
                if (record && record[field]) yield { ref: key, envelope: record[field] };
            }
        };
        const write = async (key, envelope) => { const record = await store.get(key); record[field] = envelope; await store.set(key, record); };
        return this.reencrypt(read, write, options);
    }

    status() {
        return {
            activeDataKeyId: this.state.activeDataKeyId, activeMasterKeyId: this.state.activeMasterKeyId,
            masterKeys: this.state.masterKeys.map((m) => ({ ...m, loaded: this.masters.has(m.id) })),
            dataKeys: this.state.dataKeys.map(({ wrapped, ...rest }) => ({ ...rest, wrappedBy: wrapped.masterKeyId }))
        };
    }
}

module.exports = { KeyRing, parseKeyMaterial, fingerprint, seal, unseal, KEY_BYTES };
