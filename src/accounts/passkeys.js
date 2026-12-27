/**
 * WebAuthn relying party (item 3) built on Node crypto: registration
 * ceremonies with `none` and packed self-attestation, assertion verification
 * for ES256 and RS256 over authenticatorData || SHA-256(clientDataJSON),
 * RP ID hash / flag / origin / challenge checks and signature-counter
 * clone detection. Credentials live on the user's `mfa.passkeys` list.
 */
'use strict';

const crypto = require('crypto');
const cbor = require('./cbor');
const { HttpError, randomToken } = require('./store');

const ALGS = { '-7': { name: 'ES256', hash: 'sha256' }, '-257': { name: 'RS256', hash: 'sha256' } };
const FLAG_UP = 0x01; const FLAG_UV = 0x04; const FLAG_AT = 0x40;
const b64u = (buf) => Buffer.from(buf).toString('base64url');
const fromB64u = (value, field) => {
    if (typeof value !== 'string' || !/^[A-Za-z0-9_-]*$/.test(value)) throw new HttpError(400, `${field} must be base64url`);
    return Buffer.from(value, 'base64url');
};

/** COSE_Key (RFC 9053) → Node KeyObject. Only P-256 EC2 and RSA keys are accepted. */
function coseToPublicKey(cose) {
    const kty = cose.get(1); const alg = cose.get(3);
    if (!ALGS[String(alg)]) throw new HttpError(400, `Unsupported COSE algorithm ${alg}`);
    if (kty === 2) {
        if (cose.get(-1) !== 1) throw new HttpError(400, 'Only P-256 passkeys are supported');
        const x = cose.get(-2); const y = cose.get(-3);
        if (!Buffer.isBuffer(x) || !Buffer.isBuffer(y) || x.length !== 32 || y.length !== 32) throw new HttpError(400, 'Malformed EC2 key');
        if (alg !== -7) throw new HttpError(400, 'EC2 keys must use ES256');
        return { key: crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: b64u(x), y: b64u(y) }, format: 'jwk' }), alg };
    }
    if (kty === 3) {
        const n = cose.get(-1); const e = cose.get(-2);
        if (!Buffer.isBuffer(n) || !Buffer.isBuffer(e) || n.length < 256) throw new HttpError(400, 'Malformed RSA key (2048-bit minimum)');
        if (alg !== -257) throw new HttpError(400, 'RSA keys must use RS256');
        return { key: crypto.createPublicKey({ key: { kty: 'RSA', n: b64u(n), e: b64u(e) }, format: 'jwk' }), alg };
    }
    throw new HttpError(400, `Unsupported COSE key type ${kty}`);
}

function parseAuthData(authData) {
    if (authData.length < 37) throw new HttpError(400, 'authenticatorData too short');
    const out = { rpIdHash: authData.subarray(0, 32), flags: authData[32], counter: authData.readUInt32BE(33) };
    out.userPresent = Boolean(out.flags & FLAG_UP); out.userVerified = Boolean(out.flags & FLAG_UV);
    if (out.flags & FLAG_AT) {
        if (authData.length < 55) throw new HttpError(400, 'attested credential data truncated');
        out.aaguid = authData.subarray(37, 53);
        const idLen = authData.readUInt16BE(53);
        out.credentialId = authData.subarray(55, 55 + idLen);
        if (out.credentialId.length !== idLen) throw new HttpError(400, 'credential id truncated');
        const { value, bytesRead } = cbor.decode(authData.subarray(55 + idLen), { allowTrailing: true });
        out.cose = value; out.extensionsStart = 55 + idLen + bytesRead;
    }
    return out;
}

function verifySignature(publicKey, alg, data, signature) {
    const spec = ALGS[String(alg)];
    const verifier = crypto.createVerify(spec.hash);
    verifier.update(data);
    return verifier.verify(alg === -7 ? { key: publicKey, dsaEncoding: 'der' } : publicKey, signature);
}

class PasskeyService {
    constructor(store, users, { rpId = 'localhost', rpName = 'SolarFlow', origins = null, challengeTtlMs = 5 * 60000 } = {}) {
        this.store = store;
        this.users = users;
        this.rpId = rpId;
        this.rpName = rpName;
        this.origins = origins || [`https://${rpId}`, `http://${rpId}:3000`];
        this.challengeTtlMs = challengeTtlMs;
        this.challenges = store.collection('challenges');
    }

    get rpIdHash() { return crypto.createHash('sha256').update(this.rpId).digest(); }

    async newChallenge(purpose, userId) {
        for (const c of this.challenges.find((c) => c.purpose === purpose && c.userId === userId)) await this.challenges.remove(c.id);
        const challenge = randomToken(32);
        await this.challenges.put({ id: `${purpose}:${userId}`, purpose, userId, challenge, expiresAt: this.store.iso(this.store.now() + this.challengeTtlMs) });
        return challenge;
    }

    async takeChallenge(purpose, userId) {
        const record = this.challenges.get(`${purpose}:${userId}`);
        if (!record) throw new HttpError(400, 'No pending passkey challenge');
        await this.challenges.remove(record.id);
        if (Date.parse(record.expiresAt) <= this.store.now()) throw new HttpError(410, 'Passkey challenge expired');
        return record.challenge;
    }

    parseClientData(raw, expectedType, expectedChallenge) {
        let data;
        try { data = JSON.parse(fromB64u(raw, 'clientDataJSON').toString('utf8')); } catch { throw new HttpError(400, 'clientDataJSON is not valid JSON'); }
        if (data.type !== expectedType) throw new HttpError(400, `clientData type must be ${expectedType}`);
        if (data.challenge !== expectedChallenge) throw new HttpError(400, 'Challenge mismatch');
        if (!this.origins.includes(data.origin)) throw new HttpError(400, `Origin ${data.origin} is not allowed`);
        return data;
    }

    // --------------------------------------------------------- registration

    async createRegistrationOptions(userId) {
        const user = this.users.require(userId);
        const challenge = await this.newChallenge('register', userId);
        return {
            challenge, rp: { id: this.rpId, name: this.rpName },
            user: { id: b64u(Buffer.from(user.id)), name: user.email, displayName: user.name },
            pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
            timeout: this.challengeTtlMs, attestation: 'none',
            authenticatorSelection: { residentKey: 'preferred', userVerification: 'preferred' },
            excludeCredentials: (user.mfa.passkeys || []).map((p) => ({ type: 'public-key', id: p.id }))
        };
    }

    async verifyRegistration(userId, credential, { name = 'Passkey' } = {}) {
        const user = this.users.require(userId);
        if (!credential || credential.type !== 'public-key' || !credential.response) throw new HttpError(400, 'Malformed credential');
        const challenge = await this.takeChallenge('register', userId);
        const clientData = this.parseClientData(credential.response.clientDataJSON, 'webauthn.create', challenge);
        let attestation;
        try { attestation = cbor.decode(fromB64u(credential.response.attestationObject, 'attestationObject')); } catch (error) { throw new HttpError(400, `attestationObject: ${error.message}`); }
        if (!(attestation instanceof Map)) throw new HttpError(400, 'attestationObject must be a CBOR map');
        const fmt = attestation.get('fmt'); const authDataRaw = attestation.get('authData'); const attStmt = attestation.get('attStmt') || new Map();
        if (!Buffer.isBuffer(authDataRaw)) throw new HttpError(400, 'authData missing');
        const authData = parseAuthData(authDataRaw);
        if (!authData.rpIdHash.equals(this.rpIdHash)) throw new HttpError(400, 'RP ID hash mismatch');
        if (!authData.userPresent) throw new HttpError(400, 'User presence flag not set');
        if (!authData.cose) throw new HttpError(400, 'No attested credential data');
        const { key, alg } = coseToPublicKey(authData.cose);
        const clientDataHash = crypto.createHash('sha256').update(fromB64u(credential.response.clientDataJSON, 'clientDataJSON')).digest();
        if (fmt === 'packed') {
            // Self attestation: no x5c, signature by the credential key itself over authData || clientDataHash.
            if (attStmt.get('x5c')) throw new HttpError(400, 'Packed attestation with certificates is not supported; use self attestation or none');
            if (attStmt.get('alg') !== alg) throw new HttpError(400, 'attStmt alg does not match the credential key');
            if (!verifySignature(key, alg, Buffer.concat([authDataRaw, clientDataHash]), attStmt.get('sig') || Buffer.alloc(0))) throw new HttpError(400, 'Self attestation signature invalid');
        } else if (fmt !== 'none') {
            throw new HttpError(400, `Attestation format ${fmt} is not supported`);
        }
        const id = b64u(authData.credentialId);
        if (credential.id !== id && credential.rawId !== id) throw new HttpError(400, 'Credential id does not match attested data');
        if (this.findCredential(id)) throw new HttpError(409, 'Passkey already registered');
        const passkey = {
            id, name, alg, fmt, publicKey: key.export({ type: 'spki', format: 'pem' }), counter: authData.counter,
            aaguid: authData.aaguid.toString('hex'), userVerified: authData.userVerified, transports: Array.isArray(credential.transports) ? credential.transports.slice(0, 6) : [],
            createdAt: this.store.iso(), lastUsedAt: null, origin: clientData.origin
        };
        user.mfa.passkeys = [...(user.mfa.passkeys || []), passkey];
        await this.users.users.put(user);
        await this.store.audit({ type: 'passkey.registered', userId, credentialId: id, fmt });
        return passkey;
    }

    findCredential(id) {
        for (const user of this.users.users.all()) {
            const passkey = (user.mfa && user.mfa.passkeys || []).find((p) => p.id === id);
            if (passkey) return { user, passkey };
        }
        return null;
    }

    // ------------------------------------------------------- authentication

    async createAuthenticationOptions(userId) {
        const user = this.users.require(userId);
        if (!(user.mfa.passkeys || []).length) throw new HttpError(404, 'No passkeys registered');
        const challenge = await this.newChallenge('assert', userId);
        return { challenge, rpId: this.rpId, timeout: this.challengeTtlMs, userVerification: 'preferred', allowCredentials: user.mfa.passkeys.map((p) => ({ type: 'public-key', id: p.id, transports: p.transports })) };
    }

    async verifyAuthentication(userId, assertion) {
        const user = this.users.require(userId);
        if (!assertion || assertion.type !== 'public-key' || !assertion.response) throw new HttpError(400, 'Malformed assertion');
        const passkey = (user.mfa.passkeys || []).find((p) => p.id === assertion.id);
        if (!passkey) throw new HttpError(404, 'Unknown passkey');
        const challenge = await this.takeChallenge('assert', userId);
        this.parseClientData(assertion.response.clientDataJSON, 'webauthn.get', challenge);
        const authDataRaw = fromB64u(assertion.response.authenticatorData, 'authenticatorData');
        const authData = parseAuthData(authDataRaw);
        if (!authData.rpIdHash.equals(this.rpIdHash)) throw new HttpError(400, 'RP ID hash mismatch');
        if (!authData.userPresent) throw new HttpError(400, 'User presence flag not set');
        if (assertion.response.userHandle) {
            const handle = fromB64u(assertion.response.userHandle, 'userHandle').toString('utf8');
            if (handle !== user.id) throw new HttpError(400, 'userHandle does not match');
        }
        const clientDataHash = crypto.createHash('sha256').update(fromB64u(assertion.response.clientDataJSON, 'clientDataJSON')).digest();
        const ok = verifySignature(crypto.createPublicKey(passkey.publicKey), passkey.alg, Buffer.concat([authDataRaw, clientDataHash]), fromB64u(assertion.response.signature, 'signature'));
        if (!ok) throw new HttpError(401, 'Passkey signature invalid');
        // Counter: authenticators that support it must strictly increase; a stale value means a cloned key.
        if ((authData.counter !== 0 || passkey.counter !== 0) && authData.counter <= passkey.counter) {
            passkey.cloneWarning = this.store.iso();
            await this.users.users.put(user);
            await this.store.audit({ type: 'passkey.cloneSuspected', userId, credentialId: passkey.id, counter: authData.counter, stored: passkey.counter });
            throw new HttpError(401, 'Passkey signature counter did not increase (possible cloned authenticator)');
        }
        passkey.counter = authData.counter;
        passkey.lastUsedAt = this.store.iso();
        passkey.userVerified = authData.userVerified;
        await this.users.users.put(user);
        return { passkey, userVerified: authData.userVerified };
    }

    async remove(userId, credentialId) {
        const user = this.users.require(userId);
        const before = (user.mfa.passkeys || []).length;
        user.mfa.passkeys = (user.mfa.passkeys || []).filter((p) => p.id !== credentialId);
        if (user.mfa.passkeys.length === before) throw new HttpError(404, 'Unknown passkey');
        await this.users.users.put(user);
        await this.store.audit({ type: 'passkey.removed', userId, credentialId });
    }

    list(userId) {
        return (this.users.require(userId).mfa.passkeys || []).map((p) => { const copy = { ...p }; delete copy.publicKey; return copy; });
    }
}

module.exports = { PasskeyService, coseToPublicKey, parseAuthData, ALGS, FLAG_UP, FLAG_UV, FLAG_AT };
