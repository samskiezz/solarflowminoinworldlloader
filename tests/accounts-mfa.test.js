'use strict';

require('./helpers');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { AccountsStore } = require('../src/accounts/store');
const { UserService } = require('../src/accounts/users');
const cbor = require('../src/accounts/cbor');
const { PasskeyService } = require('../src/accounts/passkeys');
const totp = require('../src/accounts/totp');
const { MfaService } = require('../src/accounts/mfa');

const RP_ID = 'app.solarflow.test';
const ORIGIN = `https://${RP_ID}`;
const b64u = (b) => Buffer.from(b).toString('base64url');

async function harness() {
    let now = Date.parse('2026-03-01T09:00:00Z');
    const store = new AccountsStore(null, { clock: () => now });
    const users = new UserService(store, { bcryptRounds: 4 });
    const passkeys = new PasskeyService(store, users, { rpId: RP_ID, origins: [ORIGIN] });
    const mfa = new MfaService(store, users);
    await store.init();
    const user = await users.create({ email: 'pk@example.com', password: 'password1', name: 'Pat' });
    return { store, users, passkeys, mfa, user, advance: (ms) => { now += ms; }, clock: () => now };
}

/** A software authenticator: builds attestation objects and assertions like a real one would. */
function authenticator(kind = 'ec') {
    const pair = kind === 'ec' ? crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }) : crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const jwk = pair.publicKey.export({ format: 'jwk' });
    const alg = kind === 'ec' ? -7 : -257;
    const cose = kind === 'ec'
        ? new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x, 'base64url')], [-3, Buffer.from(jwk.y, 'base64url')]])
        : new Map([[1, 3], [3, -257], [-1, Buffer.from(jwk.n, 'base64url')], [-2, Buffer.from(jwk.e, 'base64url')]]);
    const credentialId = crypto.randomBytes(16);
    const rpIdHash = crypto.createHash('sha256').update(RP_ID).digest();
    const sign = (data) => crypto.sign('sha256', data, alg === -7 ? { key: pair.privateKey, dsaEncoding: 'der' } : pair.privateKey);
    const clientData = (type, challenge) => b64u(JSON.stringify({ type, challenge, origin: ORIGIN, crossOrigin: false }));
    return {
        id: b64u(credentialId), alg,
        register(challenge, { fmt = 'none', counter = 0, flags = 0x41, rpHash = rpIdHash } = {}) {
            const head = Buffer.alloc(37); rpHash.copy(head, 0); head[32] = flags; head.writeUInt32BE(counter, 33);
            const idLen = Buffer.alloc(2); idLen.writeUInt16BE(credentialId.length);
            const authData = Buffer.concat([head, Buffer.alloc(16, 0xab), idLen, credentialId, cbor.encode(cose)]);
            const clientDataJSON = clientData('webauthn.create', challenge);
            const clientHash = crypto.createHash('sha256').update(Buffer.from(clientDataJSON, 'base64url')).digest();
            const attStmt = fmt === 'packed' ? new Map([['alg', alg], ['sig', sign(Buffer.concat([authData, clientHash]))]]) : new Map();
            return { id: this.id, rawId: this.id, type: 'public-key', transports: ['internal'], response: { clientDataJSON, attestationObject: b64u(cbor.encode(new Map([['fmt', fmt], ['attStmt', attStmt], ['authData', authData]]))) } };
        },
        assert(challenge, { counter = 1, flags = 0x05, tamper = false, userHandle = null } = {}) {
            const authData = Buffer.alloc(37); rpIdHash.copy(authData, 0); authData[32] = flags; authData.writeUInt32BE(counter, 33);
            const clientDataJSON = clientData('webauthn.get', challenge);
            const clientHash = crypto.createHash('sha256').update(Buffer.from(clientDataJSON, 'base64url')).digest();
            let signature = sign(Buffer.concat([authData, clientHash]));
            if (tamper) signature = Buffer.concat([signature.subarray(0, -1), Buffer.from([signature.at(-1) ^ 1])]);
            return { id: this.id, rawId: this.id, type: 'public-key', response: { clientDataJSON, authenticatorData: b64u(authData), signature: b64u(signature), userHandle: userHandle && b64u(userHandle) } };
        }
    };
}

test('accounts.cbor round-trips the structures WebAuthn uses', () => {
    const value = new Map([['fmt', 'none'], ['n', 1000000], ['neg', -5], ['bytes', Buffer.from([1, 2, 3])], ['list', [true, false, null]], [-2, 'intkey']]);
    const decoded = cbor.decode(cbor.encode(value));
    assert.equal(decoded.get('fmt'), 'none');
    assert.equal(decoded.get('n'), 1000000);
    assert.equal(decoded.get('neg'), -5);
    assert.deepEqual([...decoded.get('bytes')], [1, 2, 3]);
    assert.deepEqual(decoded.get('list'), [true, false, null]);
    assert.equal(decoded.get(-2), 'intkey');
    assert.throws(() => cbor.decode(Buffer.from([0x5f])), /indefinite/);
    assert.throws(() => cbor.decode(Buffer.from([0x01, 0x02])), /trailing/);
});

test('accounts.passkeys.register accepts none and packed self-attestation for ES256 and RS256 keys', async () => {
    const h = await harness();
    const ec = authenticator('ec');
    const options = await h.passkeys.createRegistrationOptions(h.user.id);
    assert.equal(options.rp.id, RP_ID);
    assert.deepEqual(options.pubKeyCredParams.map((p) => p.alg), [-7, -257]);
    const registered = await h.passkeys.verifyRegistration(h.user.id, ec.register(options.challenge, { fmt: 'packed' }), { name: 'Laptop' });
    assert.equal(registered.alg, -7);
    assert.equal(registered.fmt, 'packed');
    const rsa = authenticator('rsa');
    const second = await h.passkeys.createRegistrationOptions(h.user.id);
    assert.equal(second.excludeCredentials[0].id, ec.id);
    const rsaReg = await h.passkeys.verifyRegistration(h.user.id, rsa.register(second.challenge, { fmt: 'none' }), { name: 'Key' });
    assert.equal(rsaReg.alg, -257);
    assert.equal(h.passkeys.list(h.user.id).length, 2);
    assert.equal(h.passkeys.list(h.user.id)[0].publicKey, undefined);
    assert.equal(h.mfa.status(h.users.get(h.user.id)).passkeys, 2);
});

test('accounts.passkeys.register rejects wrong challenge, RP hash, origin, missing presence, bad self-attestation and expired challenges', async () => {
    const h = await harness();
    const ec = authenticator('ec');
    let options = await h.passkeys.createRegistrationOptions(h.user.id);
    await assert.rejects(h.passkeys.verifyRegistration(h.user.id, ec.register('other-challenge')), /Challenge mismatch/);
    options = await h.passkeys.createRegistrationOptions(h.user.id);
    await assert.rejects(h.passkeys.verifyRegistration(h.user.id, ec.register(options.challenge, { rpHash: Buffer.alloc(32, 1) })), /RP ID hash/);
    options = await h.passkeys.createRegistrationOptions(h.user.id);
    await assert.rejects(h.passkeys.verifyRegistration(h.user.id, ec.register(options.challenge, { flags: 0x40 })), /presence/);
    options = await h.passkeys.createRegistrationOptions(h.user.id);
    const packed = ec.register(options.challenge, { fmt: 'packed' });
    const forged = authenticator('ec').register(options.challenge, { fmt: 'packed' });
    // Swap in another key's attestation statement: the self-attestation signature no longer matches the credential key.
    const att = cbor.decode(Buffer.from(packed.response.attestationObject, 'base64url'));
    att.set('attStmt', cbor.decode(Buffer.from(forged.response.attestationObject, 'base64url')).get('attStmt'));
    packed.response.attestationObject = b64u(cbor.encode(att));
    await assert.rejects(h.passkeys.verifyRegistration(h.user.id, packed), /Self attestation signature invalid/);
    options = await h.passkeys.createRegistrationOptions(h.user.id);
    const wrongOrigin = ec.register(options.challenge);
    wrongOrigin.response.clientDataJSON = b64u(JSON.stringify({ type: 'webauthn.create', challenge: options.challenge, origin: 'https://evil.test' }));
    await assert.rejects(h.passkeys.verifyRegistration(h.user.id, wrongOrigin), /Origin/);
    options = await h.passkeys.createRegistrationOptions(h.user.id);
    h.advance(6 * 60000);
    await assert.rejects(h.passkeys.verifyRegistration(h.user.id, ec.register(options.challenge)), /expired/);
});

test('accounts.passkeys.assert verifies ES256 and RS256 signatures and detects stale counters', async () => {
    const h = await harness();
    for (const kind of ['ec', 'rsa']) {
        const auth = authenticator(kind);
        const reg = await h.passkeys.createRegistrationOptions(h.user.id);
        await h.passkeys.verifyRegistration(h.user.id, auth.register(reg.challenge, { counter: 5 }));
        let opts = await h.passkeys.createAuthenticationOptions(h.user.id);
        assert.ok(opts.allowCredentials.some((c) => c.id === auth.id));
        await assert.rejects(h.passkeys.verifyAuthentication(h.user.id, auth.assert(opts.challenge, { counter: 6, tamper: true })), /signature invalid/);
        opts = await h.passkeys.createAuthenticationOptions(h.user.id);
        await assert.rejects(h.passkeys.verifyAuthentication(h.user.id, auth.assert(opts.challenge, { counter: 5 })), /counter did not increase/);
        assert.ok(h.users.get(h.user.id).mfa.passkeys.find((p) => p.id === auth.id).cloneWarning);
        opts = await h.passkeys.createAuthenticationOptions(h.user.id);
        const result = await h.passkeys.verifyAuthentication(h.user.id, auth.assert(opts.challenge, { counter: 6, userHandle: h.user.id }));
        assert.equal(result.userVerified, true);
        assert.equal(result.passkey.counter, 6);
        opts = await h.passkeys.createAuthenticationOptions(h.user.id);
        await assert.rejects(h.passkeys.verifyAuthentication(h.user.id, auth.assert(opts.challenge, { counter: 7, userHandle: 'someone-else' })), /userHandle/);
        // A challenge is single use: replaying the last assertion fails.
        await assert.rejects(h.passkeys.verifyAuthentication(h.user.id, auth.assert(opts.challenge, { counter: 8 })), /No pending/);
    }
    await h.passkeys.remove(h.user.id, h.passkeys.list(h.user.id)[0].id);
    assert.equal(h.passkeys.list(h.user.id).length, 1);
});

test('accounts.totp matches the RFC 6238 and RFC 4226 test vectors', () => {
    const sha1Secret = Buffer.from('12345678901234567890');
    const vectors = [[59, '94287082'], [1111111109, '07081804'], [1111111111, '14050471'], [1234567890, '89005924'], [2000000000, '69279037'], [20000000000, '65353130']];
    for (const [t, expected] of vectors) assert.equal(totp.totp(sha1Secret, { time: t * 1000, digits: 8 }), expected);
    assert.equal(totp.totp(Buffer.from('12345678901234567890123456789012'), { time: 59 * 1000, digits: 8, algorithm: 'sha256' }), '46119246');
    assert.equal(totp.totp(Buffer.from('1234567890123456789012345678901234567890123456789012345678901234'), { time: 1111111109 * 1000, digits: 8, algorithm: 'sha512' }), '25091201');
    const hotpVectors = ['755224', '287082', '359152', '969429', '338314', '254676', '287922', '162583', '399871', '520489'];
    hotpVectors.forEach((code, counter) => assert.equal(totp.hotp(sha1Secret, counter), code));
    // base32 and the otpauth URI
    const encoded = totp.base32Encode(sha1Secret);
    assert.equal(encoded, 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
    assert.deepEqual(totp.base32Decode(encoded), sha1Secret);
    assert.equal(totp.totp(encoded, { time: 59 * 1000, digits: 8 }), '94287082');
    assert.match(totp.otpauthUri({ secret: encoded, label: 'a@b.c', issuer: 'Solar Flow' }), /^otpauth:\/\/totp\/Solar%20Flow:a%40b\.c\?secret=GEZD.*&issuer=Solar%20Flow&algorithm=SHA1&digits=6&period=30$/);
    // Drift window: the previous and next step are accepted, two steps away are not.
    const now = 1111111111 * 1000;
    assert.equal(totp.verifyTotp(sha1Secret, totp.totp(sha1Secret, { time: now - 30000 }), { time: now }).delta, -1);
    assert.equal(totp.verifyTotp(sha1Secret, totp.totp(sha1Secret, { time: now + 30000 }), { time: now }).delta, 1);
    assert.equal(totp.verifyTotp(sha1Secret, totp.totp(sha1Secret, { time: now + 90000 }), { time: now }), null);
    assert.equal(totp.verifyTotp(sha1Secret, '12', { time: now }), null);
});

test('accounts.mfa.totpEnrolment confirms with a live code, blocks replay and issues recovery codes', async () => {
    const h = await harness();
    const { secret, uri } = await h.mfa.enrolTotp(h.user.id);
    assert.match(uri, /^otpauth:\/\/totp\/SolarFlow:pk%40example\.com\?secret=/);
    await assert.rejects(h.mfa.confirmTotp(h.user.id, '000000'), /Invalid authenticator code/);
    const code = totp.totp(secret, { time: h.clock() });
    const confirmed = await h.mfa.confirmTotp(h.user.id, code);
    assert.equal(confirmed.recoveryCodes.length, 8);
    assert.equal(h.mfa.status(h.users.get(h.user.id)).totp, true);
    // The same step was consumed by confirmation: a replay fails, the next step passes.
    assert.equal(await h.mfa.verifyTotp(h.user.id, code), false);
    h.advance(30000);
    assert.equal(await h.mfa.verifyTotp(h.user.id, totp.totp(secret, { time: h.clock() })), true);
    assert.equal(h.mfa.requiresSecondFactor(h.users.get(h.user.id)), true);
    assert.equal(h.mfa.requiresSecondFactor(h.users.get(h.user.id), { trustedDevice: true }), false);
    const fresh = await h.users.create({ email: 'fresh@example.com', password: 'password1' });
    assert.equal(h.mfa.requiresSecondFactor(fresh), false);
    assert.equal(h.mfa.requiresSecondFactor(fresh, { mfaRequired: true }), true);
});

test('accounts.mfa.recoveryCodes are stored hashed and work exactly once', async () => {
    const h = await harness();
    const codes = await h.mfa.generateRecoveryCodes(h.user.id, 10);
    assert.equal(codes.length, 10);
    assert.match(codes[0], /^[0-9a-f]{5}-[0-9a-f]{5}$/);
    const stored = h.users.get(h.user.id).mfa.recoveryCodes;
    assert.equal(stored.length, 10);
    assert.ok(stored.every((c) => !codes.includes(c.hash) && c.hash.length === 64));
    assert.equal(await h.mfa.consumeRecoveryCode(h.user.id, codes[3].toUpperCase().replace('-', ' ')), true);
    assert.equal(await h.mfa.consumeRecoveryCode(h.user.id, codes[3]), false);
    assert.equal(await h.mfa.consumeRecoveryCode(h.user.id, 'nope'), false);
    assert.equal(h.mfa.status(h.users.get(h.user.id)).recoveryCodesLeft, 9);
    await h.mfa.reset(h.user.id);
    assert.equal(h.mfa.status(h.users.get(h.user.id)).recoveryCodesLeft, 0);
    assert.ok(h.store.collection('audit').find((a) => a.type === 'mfa.recoveryCodeUsed').length === 1);
});
