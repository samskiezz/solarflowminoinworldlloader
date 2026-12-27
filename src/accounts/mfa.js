/**
 * Second factors on the user record: authenticator-app TOTP enrolment with
 * replay protection (item 4), hashed single-use recovery codes (item 5) and
 * the MFA requirement check that sessions consult.
 */
'use strict';

const crypto = require('crypto');
const { HttpError, sha256, timingEqual } = require('./store');
const { generateSecret, otpauthUri, verifyTotp } = require('./totp');

class MfaService {
    constructor(store, users, { issuer = 'SolarFlow', window = 1 } = {}) {
        this.store = store;
        this.users = users;
        this.issuer = issuer;
        this.window = window;
    }

    status(user) {
        const mfa = user.mfa || {};
        return {
            totp: Boolean(mfa.totp && mfa.totp.confirmedAt),
            passkeys: (mfa.passkeys || []).length,
            recoveryCodesLeft: (mfa.recoveryCodes || []).filter((c) => !c.usedAt).length,
            enrolled: Boolean(mfa.totp && mfa.totp.confirmedAt) || (mfa.passkeys || []).length > 0
        };
    }

    /** Starts enrolment: secret + otpauth URI; nothing is enforced until the first code confirms it. */
    async enrolTotp(userId) {
        const user = this.users.require(userId);
        if (user.mfa.totp && user.mfa.totp.confirmedAt) throw new HttpError(409, 'Authenticator app already enrolled');
        const secret = generateSecret(20);
        user.mfa.totp = { secret, algorithm: 'sha1', digits: 6, period: 30, createdAt: this.store.iso(), confirmedAt: null, lastCounter: null };
        await this.users.users.put(user);
        return { secret, uri: otpauthUri({ secret, label: user.email, issuer: this.issuer }) };
    }

    async confirmTotp(userId, code) {
        const user = this.users.require(userId);
        const totp = user.mfa.totp;
        if (!totp || totp.confirmedAt) throw new HttpError(409, 'No enrolment in progress');
        const match = this.check(totp, code);
        if (!match) throw new HttpError(401, 'Invalid authenticator code');
        totp.confirmedAt = this.store.iso();
        totp.lastCounter = match.counter;
        await this.users.users.put(user);
        await this.store.audit({ type: 'mfa.totpEnrolled', userId });
        const codes = await this.generateRecoveryCodes(userId);
        return { confirmed: true, recoveryCodes: codes };
    }

    check(totp, code) {
        return verifyTotp(totp.secret, code, { time: this.store.now(), step: totp.period, digits: totp.digits, algorithm: totp.algorithm, window: this.window });
    }

    /** Verifies a login code; a code for a step already used is rejected (replay). */
    async verifyTotp(userId, code) {
        const user = this.users.require(userId);
        const totp = user.mfa.totp;
        if (!totp || !totp.confirmedAt) throw new HttpError(409, 'Authenticator app not enrolled');
        const match = this.check(totp, code);
        if (!match) { await this.store.audit({ type: 'mfa.totpFailed', userId }); return false; }
        if (totp.lastCounter !== null && match.counter <= totp.lastCounter) { await this.store.audit({ type: 'mfa.totpReplay', userId }); return false; }
        totp.lastCounter = match.counter;
        totp.lastUsedAt = this.store.iso();
        await this.users.users.put(user);
        return true;
    }

    async disableTotp(userId) {
        const user = this.users.require(userId);
        user.mfa.totp = null;
        await this.users.users.put(user);
        await this.store.audit({ type: 'mfa.totpDisabled', userId });
    }

    /** Item 5: `count` codes shown once; only SHA-256 hashes are stored; each is single-use. */
    async generateRecoveryCodes(userId, count = 8) {
        const user = this.users.require(userId);
        const codes = [];
        for (let i = 0; i < count; i++) {
            const raw = crypto.randomBytes(5).toString('hex');
            codes.push(`${raw.slice(0, 5)}-${raw.slice(5)}`);
        }
        user.mfa.recoveryCodes = codes.map((c) => ({ hash: sha256(c.replace('-', '')), usedAt: null }));
        user.mfa.recoveryCodesIssuedAt = this.store.iso();
        await this.users.users.put(user);
        await this.store.audit({ type: 'mfa.recoveryCodesIssued', userId, count });
        return codes;
    }

    async consumeRecoveryCode(userId, code) {
        const user = this.users.require(userId);
        const hash = sha256(String(code || '').toLowerCase().replace(/[\s-]/g, ''));
        let matched = null;
        for (const entry of user.mfa.recoveryCodes || []) if (!entry.usedAt && timingEqual(entry.hash, hash) && !matched) matched = entry;
        if (!matched) { await this.store.audit({ type: 'mfa.recoveryCodeFailed', userId }); return false; }
        matched.usedAt = this.store.iso();
        await this.users.users.put(user);
        await this.store.audit({ type: 'mfa.recoveryCodeUsed', userId, remaining: this.status(user).recoveryCodesLeft });
        return true;
    }

    /** Clears every factor (used by account recovery and break-glass). */
    async reset(userId) {
        const user = this.users.require(userId);
        user.mfa = { totp: null, recoveryCodes: [], passkeys: [] };
        await this.users.users.put(user);
        await this.store.audit({ type: 'mfa.reset', userId });
    }

    /** Whether a login must still complete a second factor, given the policy and the device trust. */
    requiresSecondFactor(user, { mfaRequired = false, trustedDevice = false } = {}) {
        const status = this.status(user);
        if (trustedDevice) return false;
        if (status.enrolled) return true;
        return Boolean(mfaRequired);
    }
}

module.exports = { MfaService };
