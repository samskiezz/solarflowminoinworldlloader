/**
 * One-time tokens and the flows built on them: email verification, password
 * reset, team invitations (expiring, domain-restricted) and the account
 * recovery workflow. Tokens are stored hashed and consumed exactly once.
 * Outgoing mail is handed as message objects to an injectable `sender`.
 */
'use strict';

const { HttpError, newId, randomToken, sha256, timingEqual } = require('./store');

const DEFAULT_TTL = { 'email-verify': 24 * 3600000, 'password-reset': 3600000, 'account-recovery': 3600000, invitation: 7 * 86400000 };

class TokenService {
    constructor(store, { users, orgs, policies, sender, baseUrl = 'https://app.solarflow.local', roles = null } = {}) {
        this.store = store;
        this.users = users;
        this.orgs = orgs;
        this.policies = policies;
        this.sender = sender || (async () => ({ queued: true }));
        this.baseUrl = baseUrl;
        this.tokens = store.collection('tokens');
        this.invitations = store.collection('invitations');
        this.outbox = [];
        this.roles = roles;
    }

    async send(message) {
        const envelope = { id: newId('msg'), at: this.store.iso(), ...message };
        this.outbox.push(envelope);
        if (this.outbox.length > 500) this.outbox.shift();
        await this.sender(envelope);
        return envelope;
    }

    async issue(purpose, { userId = null, email = null, meta = {}, ttlMs = DEFAULT_TTL[purpose] || 3600000 }) {
        // One live token per purpose+subject: issuing a new one invalidates the old.
        for (const t of this.tokens.find((t) => t.purpose === purpose && !t.usedAt && ((userId && t.userId === userId) || (email && t.email === email)))) {
            t.supersededAt = this.store.iso(); t.usedAt = t.supersededAt; await this.tokens.put(t);
        }
        const raw = randomToken(32);
        const record = { id: newId('tok'), purpose, userId, email, hash: sha256(raw), meta, createdAt: this.store.iso(), expiresAt: this.store.iso(this.store.now() + ttlMs), usedAt: null };
        await this.tokens.put(record);
        return { raw, record };
    }

    /** Validates and burns a token; a second use fails even inside the TTL. */
    async consume(purpose, raw) {
        const hash = sha256(String(raw || ''));
        const record = this.tokens.findOne((t) => t.purpose === purpose && timingEqual(t.hash, hash));
        if (!record) throw new HttpError(400, 'Invalid or unknown token');
        if (record.usedAt) throw new HttpError(410, 'Token already used');
        if (Date.parse(record.expiresAt) <= this.store.now()) throw new HttpError(410, 'Token expired');
        record.usedAt = this.store.iso();
        await this.tokens.put(record);
        return record;
    }

    link(path, raw) { return `${this.baseUrl}${path}?token=${encodeURIComponent(raw)}`; }

    // --------------------------------------------------- email verification

    /** Item 1 */
    async sendEmailVerification(userId) {
        const user = this.users.require(userId);
        if (user.emailVerified) throw new HttpError(409, 'Email already verified');
        const { raw, record } = await this.issue('email-verify', { userId, email: user.email });
        await this.send({ to: user.email, template: 'email-verify', subject: 'Verify your SolarFlow email', link: this.link('/verify-email', raw), token: raw, expiresAt: record.expiresAt, userId });
        return { expiresAt: record.expiresAt };
    }

    async verifyEmail(raw) {
        const record = await this.consume('email-verify', raw);
        const user = this.users.require(record.userId);
        if (user.email !== record.email) throw new HttpError(409, 'Email changed since the link was sent');
        user.emailVerified = true;
        user.emailVerifiedAt = this.store.iso();
        await this.users.users.put(user);
        await this.store.audit({ type: 'user.emailVerified', userId: user.id });
        return user;
    }

    // --------------------------------------------------------- password reset

    /** Item 2: never reveals whether the address exists. */
    async requestPasswordReset(email) {
        const user = this.users.byEmail(email);
        if (user && this.users.usability(user).ok) {
            const { raw, record } = await this.issue('password-reset', { userId: user.id, email: user.email });
            await this.send({ to: user.email, template: 'password-reset', subject: 'Reset your SolarFlow password', link: this.link('/reset-password', raw), token: raw, expiresAt: record.expiresAt, userId: user.id });
        }
        return { accepted: true };
    }

    async resetPassword(raw, newPassword, { onReset } = {}) {
        const record = await this.consume('password-reset', raw);
        const user = await this.users.setPassword(record.userId, newPassword);
        if (onReset) await onReset(user);
        await this.store.audit({ type: 'user.passwordReset', userId: user.id });
        await this.send({ to: user.email, template: 'password-changed', subject: 'Your SolarFlow password was changed', userId: user.id });
        return user;
    }

    // ------------------------------------------------------------ invitations

    /** Items 8, 9, 32: invitation links expire after the policy's days and may be restricted to verified domains. */
    async invite(orgId, { email, role = 'member', invitedBy, projectId = null, message = null }) {
        const org = this.orgs.require(orgId);
        const clean = this.users.normaliseEmail(email);
        this.orgs.resolveRole(orgId, role);
        if (role === 'owner') throw new HttpError(400, 'Owners are assigned by transfer, not invitation');
        this.orgs.assertInvitableEmail(orgId, clean, this.policies.get('auth.inviteDomainsOnly', orgId));
        const existingUser = this.users.byEmail(clean);
        if (existingUser && this.orgs.membership(orgId, existingUser.id)) throw new HttpError(409, 'Already a member');
        for (const inv of this.invitations.find((i) => i.orgId === orgId && i.email === clean && i.status === 'pending')) { inv.status = 'superseded'; await this.invitations.put(inv); }
        const days = this.policies.get('auth.inviteExpiryDays', orgId);
        const { raw, record } = await this.issue('invitation', { email: clean, meta: { orgId }, ttlMs: days * 86400000 });
        const invitation = { id: newId('inv'), orgId, email: clean, role, projectId, invitedBy, status: 'pending', tokenId: record.id, createdAt: this.store.iso(), expiresAt: record.expiresAt };
        await this.invitations.put(invitation);
        await this.send({ to: clean, template: 'invitation', subject: `You are invited to ${org.name} on SolarFlow`, link: this.link('/accept-invitation', raw), token: raw, orgId, role, message, expiresAt: record.expiresAt });
        return { invitation, token: raw };
    }

    inspectInvitation(raw) {
        const hash = sha256(String(raw || ''));
        const token = this.tokens.findOne((t) => t.purpose === 'invitation' && timingEqual(t.hash, hash));
        const invitation = token && this.invitations.findOne((i) => i.tokenId === token.id);
        if (!invitation) return null;
        const expired = Date.parse(invitation.expiresAt) <= this.store.now();
        const org = this.orgs.orgs.get(invitation.orgId);
        return { id: invitation.id, org: org && { id: org.id, name: org.name, branding: org.branding }, email: invitation.email, role: invitation.role, status: expired && invitation.status === 'pending' ? 'expired' : invitation.status, expiresAt: invitation.expiresAt };
    }

    /** Accepts as an existing user, or creates the account from `{ name, password }` for a new one. */
    async acceptInvitation(raw, { userId = null, name = null, password = null } = {}) {
        let token;
        try { token = await this.consume('invitation', raw); } catch (error) {
            if (error.status === 410) { const inv = this.inspectInvitation(raw); if (inv) { const rec = this.invitations.get(inv.id); if (rec.status === 'pending') { rec.status = 'expired'; await this.invitations.put(rec); } } }
            throw error;
        }
        const invitation = this.invitations.findOne((i) => i.tokenId === token.id);
        if (!invitation || invitation.status !== 'pending') throw new HttpError(410, 'Invitation no longer valid');
        let user = userId ? this.users.require(userId) : this.users.byEmail(invitation.email);
        if (user && user.email !== invitation.email) throw new HttpError(403, 'Invitation was sent to a different email');
        if (!user) user = await this.users.create({ email: invitation.email, name, password, emailVerified: true });
        else if (!user.emailVerified) { user.emailVerified = true; user.emailVerifiedAt = this.store.iso(); await this.users.users.put(user); }
        const membership = await this.orgs.addMember(invitation.orgId, user.id, invitation.role, { actorId: invitation.invitedBy });
        if (invitation.projectId) await this.orgs.grantProject(invitation.orgId, user.id, invitation.projectId, invitation.role, invitation.invitedBy);
        invitation.status = 'accepted'; invitation.acceptedAt = this.store.iso(); invitation.userId = user.id;
        await this.invitations.put(invitation);
        return { user, membership, invitation };
    }

    async revokeInvitation(invitationId, actorId) {
        const invitation = this.invitations.get(invitationId);
        if (!invitation || invitation.status !== 'pending') throw new HttpError(404, 'No pending invitation');
        invitation.status = 'revoked'; invitation.revokedBy = actorId; await this.invitations.put(invitation);
        const token = this.tokens.get(invitation.tokenId);
        if (token) { token.usedAt = this.store.iso(); await this.tokens.put(token); }
        return invitation;
    }

    listInvitations(orgId) {
        const now = this.store.now();
        return this.invitations.find((i) => i.orgId === orgId).map((i) => ({ ...i, status: i.status === 'pending' && Date.parse(i.expiresAt) <= now ? 'expired' : i.status }));
    }

    /** Housekeeping: marks pending invitations past their expiry. */
    async expireInvitations(now = this.store.now()) {
        const expired = [];
        for (const inv of this.invitations.find((i) => i.status === 'pending' && Date.parse(i.expiresAt) <= now)) { inv.status = 'expired'; await this.invitations.put(inv); expired.push(inv.id); }
        return expired;
    }

    // -------------------------------------------------------- account recovery

    /**
     * Item 23: recovery for a locked-out user. Step 1 mails a recovery token;
     * step 2 needs the token plus, when MFA is enrolled, a valid recovery code.
     * On success the password is replaced, every session is revoked and
     * (optionally) MFA is reset so the user can re-enrol.
     */
    async startRecovery(email) {
        const user = this.users.byEmail(email);
        if (user && user.status !== 'deleted') {
            const { raw, record } = await this.issue('account-recovery', { userId: user.id, email: user.email });
            await this.send({ to: user.email, template: 'account-recovery', subject: 'Recover your SolarFlow account', link: this.link('/recover', raw), token: raw, expiresAt: record.expiresAt, userId: user.id });
        }
        return { accepted: true };
    }

    async completeRecovery(raw, { newPassword, recoveryCode = null, resetMfa = false, mfa, sessions }) {
        const record = await this.consume('account-recovery', raw);
        const user = this.users.require(record.userId);
        const mfaEnrolled = Boolean(user.mfa && (user.mfa.totp && user.mfa.totp.confirmedAt || (user.mfa.passkeys || []).length));
        if (mfaEnrolled) {
            if (!recoveryCode) throw new HttpError(401, 'A recovery code is required for accounts with MFA');
            const ok = await mfa.consumeRecoveryCode(user.id, recoveryCode);
            if (!ok) throw new HttpError(401, 'Invalid recovery code');
        }
        await this.users.setPassword(user.id, newPassword);
        if (user.status === 'suspended' && user.suspended && /inactive/.test(user.suspended.reason || '')) await this.users.reactivate(user.id);
        if (resetMfa && mfa) await mfa.reset(user.id);
        if (sessions) await sessions.revokeAll(user.id, { reason: 'account recovery' });
        await this.store.audit({ type: 'user.recovered', userId: user.id, mfaReset: Boolean(resetMfa) });
        await this.send({ to: user.email, template: 'account-recovered', subject: 'Your SolarFlow account was recovered', userId: user.id });
        return this.users.get(user.id);
    }
}

module.exports = { TokenService, DEFAULT_TTL };
