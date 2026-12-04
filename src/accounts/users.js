/**
 * Users: credentials, profiles (photo, time zone, language), notification
 * preference profiles, temporary accounts (contractor / customer guest /
 * auditor) with expiry, inactive suspension, deletion with a cooling-off
 * period and the per-user data export.
 */
'use strict';

const bcrypt = require('bcryptjs');
const validator = require('validator');
const { HttpError, newId } = require('./store');

const KINDS = ['standard', 'contractor', 'guest', 'auditor', 'service'];
const PHOTO_MAX_BYTES = 256 * 1024;
const PHOTO_TYPES = ['image/png', 'image/jpeg', 'image/webp'];
const LANGUAGES = ['en-AU', 'en-NZ', 'en-GB', 'en-US', 'zh-CN', 'vi-VN', 'ar-AU', 'it-IT', 'el-GR', 'hi-IN', 'ko-KR'];
const TIMEZONES = new Set(Intl.supportedValuesOf('timeZone'));

/** Notification preference profiles: a preset plus optional per-event overrides. */
const NOTIFICATION_EVENTS = ['job.updated', 'document.signed', 'invoice.due', 'security.alert', 'accreditation.expiry', 'digest.weekly'];
const NOTIFICATION_PRESETS = {
    all: { email: NOTIFICATION_EVENTS, sms: ['security.alert'], push: NOTIFICATION_EVENTS },
    important: { email: ['invoice.due', 'security.alert', 'accreditation.expiry'], sms: ['security.alert'], push: ['security.alert', 'invoice.due'] },
    digest: { email: ['digest.weekly', 'security.alert'], sms: [], push: [] },
    none: { email: ['security.alert'], sms: [], push: [] }
};

function publicUser(user) {
    if (!user) return null;
    const rest = { ...user };
    delete rest.passwordHash;
    delete rest.mfa;
    return rest;
}

class UserService {
    constructor(store, options = {}) {
        this.store = store;
        this.users = store.collection('users');
        this.bcryptRounds = options.bcryptRounds || 10;
    }

    static get KINDS() { return KINDS; }
    static get NOTIFICATION_PRESETS() { return NOTIFICATION_PRESETS; }
    static publicUser(user) { return publicUser(user); }

    normaliseEmail(email) {
        const value = String(email || '').trim().toLowerCase();
        if (!validator.isEmail(value)) throw new HttpError(400, 'A valid email is required');
        return value;
    }

    byEmail(email) {
        const value = String(email || '').trim().toLowerCase();
        return this.users.findOne((u) => u.email === value);
    }

    get(id) { return this.users.get(id); }

    require(id) {
        const user = this.users.get(id);
        if (!user) throw new HttpError(404, 'User not found');
        return user;
    }

    async hashPassword(password) {
        if (typeof password !== 'string' || password.length < 8 || password.length > 72) throw new HttpError(400, 'Password must be 8-72 characters');
        return bcrypt.hash(password, this.bcryptRounds);
    }

    async create({ email, password, name, role = 'user', kind = 'standard', expiresAt = null, company = null, scope = null, createdBy = null, emailVerified = false }) {
        const normalised = this.normaliseEmail(email);
        if (this.byEmail(normalised)) throw new HttpError(409, 'Email already registered');
        if (!KINDS.includes(kind)) throw new HttpError(400, `kind must be one of ${KINDS.join(', ')}`);
        if (kind !== 'standard' && kind !== 'service' && !expiresAt) throw new HttpError(400, `${kind} accounts need an expiry`);
        if (expiresAt && !(Date.parse(expiresAt) > this.store.now())) throw new HttpError(400, 'expiresAt must be in the future');
        const user = {
            id: newId('usr'), email: normalised, name: name || normalised.split('@')[0], role, kind,
            status: 'active', emailVerified: Boolean(emailVerified), passwordHash: password ? await this.hashPassword(password) : null,
            expiresAt: expiresAt ? new Date(Date.parse(expiresAt)).toISOString() : null, company, scope, createdBy,
            createdAt: this.store.iso(), lastActiveAt: this.store.iso(),
            profile: { photo: null, timezone: null, language: null, title: null, phone: null },
            notifications: { preset: 'important', overrides: {} },
            mfa: { totp: null, recoveryCodes: [], passkeys: [] },
            deletion: null
        };
        await this.users.put(user);
        await this.store.audit({ type: 'user.created', userId: user.id, actorId: createdBy, kind });
        return user;
    }

    /** Temporary accounts (items 14-16): contractor / customer guest / auditor, each with a mandatory expiry. */
    async createTemporary({ kind, email, name, company, scope, expiresAt, createdBy, password }) {
        const roles = { contractor: 'user', guest: 'user', auditor: 'auditor' };
        if (!roles[kind]) throw new HttpError(400, 'kind must be contractor, guest or auditor');
        const user = await this.create({ email, name, company, scope, kind, expiresAt, createdBy, password, role: roles[kind] });
        if (kind === 'auditor') user.readOnly = true;
        if (kind === 'guest') user.guestOf = createdBy || null;
        await this.users.put(user);
        return user;
    }

    async verifyPassword(email, password) {
        const user = this.byEmail(email);
        if (!user || !user.passwordHash) return null;
        const ok = await bcrypt.compare(String(password || ''), user.passwordHash);
        return ok ? user : null;
    }

    async setPassword(userId, password) {
        const user = this.require(userId);
        user.passwordHash = await this.hashPassword(password);
        user.passwordChangedAt = this.store.iso();
        await this.users.put(user);
        return user;
    }

    /** Whether the account may sign in right now (status, kind expiry, deletion). */
    usability(user, now = this.store.now()) {
        if (!user) return { ok: false, reason: 'unknown' };
        if (user.status === 'suspended') return { ok: false, reason: 'suspended' };
        if (user.status === 'deleted') return { ok: false, reason: 'deleted' };
        if (user.expiresAt && Date.parse(user.expiresAt) <= now) return { ok: false, reason: 'expired' };
        if (user.deletion && user.deletion.scheduledFor && Date.parse(user.deletion.scheduledFor) <= now) return { ok: false, reason: 'deleted' };
        return { ok: true, reason: null };
    }

    async touch(userId) {
        const user = this.users.get(userId);
        if (!user) return null;
        user.lastActiveAt = this.store.iso();
        await this.users.put(user);
        return user;
    }

    async extendExpiry(userId, expiresAt, actorId) {
        const user = this.require(userId);
        if (user.kind === 'standard') throw new HttpError(400, 'Standard accounts do not expire');
        if (!(Date.parse(expiresAt) > this.store.now())) throw new HttpError(400, 'expiresAt must be in the future');
        user.expiresAt = new Date(Date.parse(expiresAt)).toISOString();
        await this.users.put(user);
        await this.store.audit({ type: 'user.expiryExtended', userId, actorId, expiresAt: user.expiresAt });
        return user;
    }

    // ------------------------------------------------------------ profile

    async setPhoto(userId, dataUri) {
        const user = this.require(userId);
        if (dataUri === null) { user.profile.photo = null; await this.users.put(user); return user; }
        const match = /^data:([a-z]+\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUri || ''));
        if (!match) throw new HttpError(400, 'Photo must be a base64 data URI');
        if (!PHOTO_TYPES.includes(match[1])) throw new HttpError(400, `Photo type must be one of ${PHOTO_TYPES.join(', ')}`);
        const bytes = Buffer.from(match[2], 'base64');
        if (bytes.length > PHOTO_MAX_BYTES) throw new HttpError(413, `Photo must be at most ${PHOTO_MAX_BYTES} bytes`);
        if (bytes.length === 0) throw new HttpError(400, 'Photo is empty');
        user.profile.photo = { dataUri, type: match[1], bytes: bytes.length, updatedAt: this.store.iso() };
        await this.users.put(user);
        return user;
    }

    async updateProfile(userId, patch = {}) {
        const user = this.require(userId);
        if (patch.timezone !== undefined) {
            if (patch.timezone !== null && !TIMEZONES.has(patch.timezone)) throw new HttpError(400, 'Unknown IANA time zone');
            user.profile.timezone = patch.timezone;
        }
        if (patch.language !== undefined) {
            if (patch.language !== null && !LANGUAGES.includes(patch.language)) throw new HttpError(400, `language must be one of ${LANGUAGES.join(', ')}`);
            user.profile.language = patch.language;
        }
        for (const field of ['title', 'phone']) {
            if (patch[field] !== undefined) user.profile[field] = patch[field] === null ? null : String(patch[field]).slice(0, 120);
        }
        if (patch.name !== undefined) user.name = String(patch.name).trim().slice(0, 120) || user.name;
        await this.users.put(user);
        return user;
    }

    /** Formats an instant in the user's own zone and language (falls back to policy defaults). */
    localise(user, instant, defaults = {}) {
        const timeZone = (user.profile && user.profile.timezone) || defaults.timezone || 'Australia/Sydney';
        const locale = (user.profile && user.profile.language) || defaults.language || 'en-AU';
        return { timeZone, locale, text: new Intl.DateTimeFormat(locale, { timeZone, dateStyle: 'medium', timeStyle: 'short' }).format(new Date(instant)) };
    }

    async setNotificationProfile(userId, { preset, overrides } = {}) {
        const user = this.require(userId);
        if (preset !== undefined) {
            if (!NOTIFICATION_PRESETS[preset]) throw new HttpError(400, `preset must be one of ${Object.keys(NOTIFICATION_PRESETS).join(', ')}`);
            user.notifications.preset = preset;
        }
        if (overrides !== undefined) {
            const clean = {};
            for (const [event, channels] of Object.entries(overrides || {})) {
                if (!NOTIFICATION_EVENTS.includes(event)) throw new HttpError(400, `Unknown notification event ${event}`);
                clean[event] = {};
                for (const channel of ['email', 'sms', 'push']) if (channels && typeof channels[channel] === 'boolean') clean[event][channel] = channels[channel];
            }
            user.notifications.overrides = clean;
        }
        await this.users.put(user);
        return this.resolveNotifications(user);
    }

    /** The effective channel matrix for a user: preset then overrides; security alerts can never be silenced by email. */
    resolveNotifications(user) {
        const preset = NOTIFICATION_PRESETS[user.notifications.preset] || NOTIFICATION_PRESETS.important;
        const matrix = {};
        for (const event of NOTIFICATION_EVENTS) {
            matrix[event] = { email: preset.email.includes(event), sms: preset.sms.includes(event), push: preset.push.includes(event) };
            const override = user.notifications.overrides[event];
            if (override) Object.assign(matrix[event], override);
        }
        matrix['security.alert'].email = true;
        return { preset: user.notifications.preset, matrix };
    }

    // ---------------------------------------------------- lifecycle jobs

    async suspend(userId, reason, actorId = null) {
        const user = this.require(userId);
        user.status = 'suspended';
        user.suspended = { reason, at: this.store.iso(), by: actorId };
        await this.users.put(user);
        await this.store.audit({ type: 'user.suspended', userId, actorId, reason });
        return user;
    }

    async reactivate(userId, actorId = null) {
        const user = this.require(userId);
        user.status = 'active';
        user.suspended = null;
        user.lastActiveAt = this.store.iso();
        await this.users.put(user);
        await this.store.audit({ type: 'user.reactivated', userId, actorId });
        return user;
    }

    /** Item 40: suspends every active human account idle for longer than `days`. */
    async suspendInactive({ days, now = this.store.now() }) {
        const cutoff = now - days * 86400000;
        const suspended = [];
        for (const user of this.users.all()) {
            if (user.status !== 'active' || user.kind === 'service') continue;
            if (Date.parse(user.lastActiveAt || user.createdAt) < cutoff) {
                await this.suspend(user.id, `inactive for more than ${days} days`);
                suspended.push(user.id);
            }
        }
        return suspended;
    }

    /** Item 24: deletion is requested, then executed after a cooling-off period unless cancelled. */
    async requestDeletion(userId, { coolingOffDays = 14, reason = null } = {}) {
        const user = this.require(userId);
        if (user.deletion) throw new HttpError(409, 'Deletion already requested');
        const scheduledFor = this.store.iso(this.store.now() + coolingOffDays * 86400000);
        user.deletion = { requestedAt: this.store.iso(), scheduledFor, reason, coolingOffDays };
        user.status = 'pending_deletion';
        await this.users.put(user);
        await this.store.audit({ type: 'user.deletionRequested', userId, scheduledFor });
        return user.deletion;
    }

    async cancelDeletion(userId) {
        const user = this.require(userId);
        if (!user.deletion) throw new HttpError(409, 'No deletion pending');
        if (user.status === 'deleted') throw new HttpError(409, 'Account already deleted');
        user.deletion = null;
        user.status = 'active';
        await this.users.put(user);
        await this.store.audit({ type: 'user.deletionCancelled', userId });
        return user;
    }

    /** Runs due deletions: personal data is replaced with tombstones, the id is kept for referential integrity. */
    async processDeletions({ now = this.store.now(), onDelete } = {}) {
        const deleted = [];
        for (const user of this.users.all()) {
            if (!user.deletion || user.status === 'deleted' || Date.parse(user.deletion.scheduledFor) > now) continue;
            const anonymised = {
                id: user.id, email: `deleted+${user.id}@invalid.local`, name: 'Deleted user', role: 'user', kind: user.kind,
                status: 'deleted', emailVerified: false, passwordHash: null, expiresAt: null, createdAt: user.createdAt,
                lastActiveAt: user.lastActiveAt, profile: { photo: null, timezone: null, language: null, title: null, phone: null },
                notifications: { preset: 'none', overrides: {} }, mfa: { totp: null, recoveryCodes: [], passkeys: [] },
                deletion: { ...user.deletion, completedAt: this.store.iso(now) }
            };
            await this.users.put(anonymised);
            if (onDelete) await onDelete(user);
            await this.store.audit({ type: 'user.deleted', userId: user.id });
            deleted.push(user.id);
        }
        return deleted;
    }

    /** Item 25: everything the platform holds about a user, from every collection that references them. */
    exportData(userId, extra = {}) {
        const user = this.require(userId);
        const out = { exportedAt: this.store.iso(), user: publicUser(user), collections: {} };
        for (const [name, collection] of this.store.collections) {
            if (name === 'users') continue;
            const rows = collection.find((r) => r.userId === userId || r.actorId === userId || r.ownerId === userId);
            if (rows.length) out.collections[name] = rows;
        }
        Object.assign(out, extra);
        return out;
    }
}

module.exports = { UserService, publicUser, PHOTO_MAX_BYTES, LANGUAGES, NOTIFICATION_EVENTS, NOTIFICATION_PRESETS };
