/**
 * Sessions and sign-in security: server-side session records behind the
 * JWT (items 17, 18, 21), login history with new-device / new-network /
 * post-failure heuristics that raise alerts (19, 20), trusted devices (22),
 * organisation switching through a token claim (10) and the audited
 * break-glass emergency administrator path (50).
 */
'use strict';

const jwt = require('jsonwebtoken');
const { HttpError, newId, randomToken, sha256, timingEqual } = require('./store');

const fingerprint = (userAgent) => sha256(String(userAgent || 'unknown').toLowerCase().replace(/[\d.]+/g, '#')).slice(0, 16);
const network = (ip) => {
    const v4 = /^(?:::ffff:)?(\d+\.\d+\.\d+)\.\d+$/.exec(String(ip || ''));
    if (v4) return `${v4[1]}.0/24`;
    return String(ip || '').split(':').slice(0, 4).join(':') || 'unknown';
};

class SessionService {
    constructor(store, { users, orgs, policies, config, sender }) {
        this.store = store;
        this.users = users;
        this.orgs = orgs;
        this.policies = policies;
        this.config = config;
        this.sender = sender || (async () => {});
        this.sessions = store.collection('sessions');
        this.events = store.collection('security_events');
        this.devices = store.collection('trusted_devices');
        this.breakGlass = store.collection('break_glass');
    }

    // --------------------------------------------------------------- tokens

    sign(user, session, extra = {}) {
        const payload = { userId: user.id, email: user.email, role: user.role, sid: session.id, orgId: session.orgId || null, ...extra };
        const hours = this.policies.get('session.absoluteHours', session.orgId);
        return jwt.sign(payload, this.config.auth.jwtSecret, { issuer: this.config.auth.jwtIssuer, expiresIn: `${hours}h` });
    }

    /** Item 17: every login creates a session record the token points at. */
    async create(user, { ip = null, userAgent = null, orgId = null, deviceId = null, method = 'password', mfa = false, breakGlass = false } = {}) {
        const usable = this.users.usability(user);
        if (!usable.ok) throw new HttpError(403, `Account ${usable.reason}`);
        if (orgId && !this.orgs.membership(orgId, user.id)) throw new HttpError(403, 'Not a member of that organisation');
        const resolvedOrg = orgId || (this.orgs.orgsFor(user.id)[0] || {}).id || null;
        const session = { id: newId('ses'), userId: user.id, orgId: resolvedOrg, ip, userAgent, device: fingerprint(userAgent), deviceId, method, mfa, breakGlass, createdAt: this.store.iso(), lastSeenAt: this.store.iso(), revokedAt: null, revokedReason: null };
        await this.sessions.put(session);
        await this.users.touch(user.id);
        return { session, token: this.sign(user, session, breakGlass ? { breakGlass: true } : {}) };
    }

    /**
     * Validates the session referenced by a verified JWT payload against idle
     * and absolute timeouts (item 21) and revocation (18). Touches lastSeenAt.
     */
    async validate(claims) {
        const session = claims && claims.sid ? this.sessions.get(claims.sid) : null;
        if (!session) throw new HttpError(401, 'Session not found');
        if (session.revokedAt) throw new HttpError(401, `Session revoked${session.revokedReason ? ` (${session.revokedReason})` : ''}`);
        const now = this.store.now();
        if (now - Date.parse(session.createdAt) > this.policies.get('session.absoluteHours', session.orgId) * 3600000) {
            await this.revoke(session.id, { reason: 'absolute timeout' });
            throw new HttpError(401, 'Session expired');
        }
        if (session.breakGlass && now - Date.parse(session.createdAt) > this.policies.get('auth.breakGlassMinutes') * 60000) {
            await this.revoke(session.id, { reason: 'break-glass window closed' });
            throw new HttpError(401, 'Break-glass session expired');
        }
        const idleMs = this.policies.get('session.timeoutMinutes', session.orgId) * 60000;
        if (now - Date.parse(session.lastSeenAt) > idleMs) {
            await this.revoke(session.id, { reason: 'idle timeout' });
            throw new HttpError(401, 'Session timed out');
        }
        const user = this.users.get(session.userId);
        const usable = this.users.usability(user);
        if (!usable.ok) throw new HttpError(401, `Account ${usable.reason}`);
        session.lastSeenAt = this.store.iso();
        await this.sessions.put(session);
        return { session, user };
    }

    list(userId, { includeRevoked = false } = {}) {
        return this.sessions.find((s) => s.userId === userId && (includeRevoked || !s.revokedAt)).map((s) => ({ ...s, current: false })).sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt));
    }

    async revoke(sessionId, { reason = 'user request', actorId = null } = {}) {
        const session = this.sessions.get(sessionId);
        if (!session) throw new HttpError(404, 'Session not found');
        if (session.revokedAt) return session;
        session.revokedAt = this.store.iso();
        session.revokedReason = reason;
        await this.sessions.put(session);
        await this.store.audit({ type: 'session.revoked', userId: session.userId, actorId, sessionId, reason });
        return session;
    }

    /** Item 18: remote revocation of every other session (password change, lost device, admin action). */
    async revokeAll(userId, { except = null, reason = 'revoke all', actorId = null } = {}) {
        const revoked = [];
        for (const s of this.sessions.find((s) => s.userId === userId && !s.revokedAt && s.id !== except)) { await this.revoke(s.id, { reason, actorId }); revoked.push(s.id); }
        return revoked;
    }

    async pruneSessions({ olderThanDays = 30, now = this.store.now() } = {}) {
        let removed = 0;
        for (const s of this.sessions.find((s) => s.revokedAt && now - Date.parse(s.revokedAt) > olderThanDays * 86400000)) { await this.sessions.remove(s.id); removed++; }
        return removed;
    }

    // ----------------------------------------------- login history & alerts

    /**
     * Items 19-20: records a sign-in attempt and flags it when the device or
     * network is new for that user, or when it follows a burst of failures.
     * Suspicious successes raise an alert handed to the sender.
     */
    async recordLogin({ userId, email = null, ip = null, userAgent = null, success, method = 'password', reason = null }) {
        const device = fingerprint(userAgent);
        const net = network(ip);
        const history = this.events.find((e) => e.kind === 'login' && (userId ? e.userId === userId : e.email === email));
        const flags = [];
        if (success && userId) {
            const successes = history.filter((e) => e.success);
            if (successes.length && !successes.some((e) => e.device === device)) flags.push('new-device');
            if (successes.length && !successes.some((e) => e.network === net)) flags.push('new-network');
            const recentFailures = history.filter((e) => !e.success && this.store.now() - Date.parse(e.at) < 15 * 60000);
            if (recentFailures.length >= 3) flags.push('after-failures');
            const hour = new Date(this.store.now()).getUTCHours();
            if (successes.length >= 5 && !successes.some((e) => Math.abs(new Date(e.at).getUTCHours() - hour) <= 2)) flags.push('unusual-hour');
        }
        const event = { id: newId('evt'), kind: 'login', userId, email, ip, network: net, device, userAgent: userAgent ? String(userAgent).slice(0, 200) : null, success: Boolean(success), method, reason, flags, suspicious: flags.length > 0, at: this.store.iso() };
        await this.events.put(event);
        if (event.suspicious) {
            const user = this.users.get(userId);
            await this.store.audit({ type: 'login.suspicious', userId, flags, ip });
            if (user) await this.sender({ to: user.email, template: 'suspicious-login', subject: 'New sign-in to your SolarFlow account', userId, flags, ip, userAgent: event.userAgent, at: event.at });
        }
        return event;
    }

    history(userId, { limit = 50 } = {}) {
        return this.events.find((e) => e.kind === 'login' && e.userId === userId).sort((a, b) => b.at.localeCompare(a.at)).slice(0, limit);
    }

    /** Dashboard figures for the login history window. */
    dashboard(userId, { days = 30 } = {}) {
        const since = this.store.now() - days * 86400000;
        const events = this.events.find((e) => e.kind === 'login' && e.userId === userId && Date.parse(e.at) >= since);
        const byDay = {}; const devices = {}; const networks = {};
        for (const e of events) {
            const day = e.at.slice(0, 10);
            byDay[day] = byDay[day] || { success: 0, failure: 0 };
            byDay[day][e.success ? 'success' : 'failure']++;
            if (e.success) { devices[e.device] = (devices[e.device] || 0) + 1; networks[e.network] = (networks[e.network] || 0) + 1; }
        }
        const lastSuccess = events.filter((e) => e.success).sort((a, b) => b.at.localeCompare(a.at))[0] || null;
        return { days, total: events.length, successes: events.filter((e) => e.success).length, failures: events.filter((e) => !e.success).length, suspicious: events.filter((e) => e.suspicious).length, byDay, devices, networks, lastSuccess, activeSessions: this.list(userId).length };
    }

    // ------------------------------------------------------ trusted devices

    /** Item 22: a device the user trusts skips the second factor until the trust expires or is revoked. */
    async trustDevice(userId, { userAgent = null, name = null, orgId = null }) {
        const token = randomToken(24);
        const days = this.policies.get('auth.trustedDeviceDays', orgId);
        const device = { id: newId('dev'), userId, name: name || 'This device', device: fingerprint(userAgent), userAgent: userAgent ? String(userAgent).slice(0, 200) : null, tokenHash: sha256(token), createdAt: this.store.iso(), lastSeenAt: this.store.iso(), expiresAt: this.store.iso(this.store.now() + days * 86400000), revokedAt: null };
        await this.devices.put(device);
        await this.store.audit({ type: 'device.trusted', userId, deviceId: device.id });
        return { device, token };
    }

    async checkDevice(userId, token, userAgent = null) {
        if (!token) return null;
        const hash = sha256(String(token));
        const device = this.devices.findOne((d) => d.userId === userId && timingEqual(d.tokenHash, hash));
        if (!device || device.revokedAt || Date.parse(device.expiresAt) <= this.store.now()) return null;
        if (userAgent && device.device !== fingerprint(userAgent)) return null;
        device.lastSeenAt = this.store.iso();
        await this.devices.put(device);
        return device;
    }

    listDevices(userId) {
        return this.devices.find((d) => d.userId === userId && !d.revokedAt).map((d) => { const copy = { ...d, expired: Date.parse(d.expiresAt) <= this.store.now() }; delete copy.tokenHash; return copy; });
    }

    async revokeDevice(userId, deviceId, actorId = null) {
        const device = this.devices.findOne((d) => d.id === deviceId && d.userId === userId);
        if (!device) throw new HttpError(404, 'Device not found');
        device.revokedAt = this.store.iso();
        await this.devices.put(device);
        // Sessions started from that device go too.
        for (const s of this.sessions.find((s) => s.userId === userId && !s.revokedAt && s.deviceId === deviceId)) await this.revoke(s.id, { reason: 'device untrusted', actorId });
        await this.store.audit({ type: 'device.revoked', userId, actorId, deviceId });
        return device;
    }

    // ------------------------------------------------------ org switching

    /** Item 10: re-issues the token with a different active organisation claim; the session follows. */
    async switchOrg(claims, orgId) {
        const { session, user } = await this.validate(claims);
        if (!this.orgs.membership(orgId, user.id)) throw new HttpError(403, 'Not a member of that organisation');
        session.orgId = orgId;
        session.switchedAt = this.store.iso();
        await this.sessions.put(session);
        await this.store.audit({ type: 'session.orgSwitched', userId: user.id, sessionId: session.id, orgId });
        return { token: this.sign(user, session), session, org: this.orgs.orgs.get(orgId) };
    }

    // ---------------------------------------------------------- break glass

    /**
     * Item 50: a pre-provisioned, single-use emergency key for a named admin.
     * Using it creates a short-lived admin session, notifies every org owner
     * and leaves a full audit trail; the key is burnt and must be re-issued.
     */
    async provisionBreakGlass({ adminUserId, actorId, label = 'Emergency administrator key' }) {
        const admin = this.users.require(adminUserId);
        if (admin.role !== 'admin') throw new HttpError(400, 'Break-glass keys are issued to admin accounts only');
        for (const existing of this.breakGlass.find((k) => k.userId === adminUserId && !k.usedAt && !k.revokedAt)) { existing.revokedAt = this.store.iso(); await this.breakGlass.put(existing); }
        const secret = `bg_${randomToken(32)}`;
        const record = { id: newId('bgk'), userId: adminUserId, label, keyHash: sha256(secret), issuedBy: actorId, issuedAt: this.store.iso(), usedAt: null, revokedAt: null };
        await this.breakGlass.put(record);
        await this.store.audit({ type: 'breakGlass.provisioned', userId: adminUserId, actorId, keyId: record.id });
        return { key: record, secret };
    }

    async useBreakGlass(secret, { reason, ip = null, userAgent = null }) {
        if (!reason || String(reason).trim().length < 10) throw new HttpError(400, 'A reason of at least 10 characters is required');
        const hash = sha256(String(secret || ''));
        const key = this.breakGlass.findOne((k) => timingEqual(k.keyHash, hash));
        if (!key || key.usedAt || key.revokedAt) {
            await this.store.audit({ type: 'breakGlass.rejected', ip, reason: String(reason).slice(0, 200) });
            throw new HttpError(401, 'Invalid or already used break-glass key');
        }
        key.usedAt = this.store.iso(); key.usedFrom = ip; key.reason = String(reason).slice(0, 500);
        await this.breakGlass.put(key);
        const admin = this.users.require(key.userId);
        // The emergency path works even when the admin account is locked out or suspended.
        if (admin.status === 'suspended') await this.users.reactivate(admin.id);
        await this.revokeAll(admin.id, { reason: 'break-glass takeover' });
        const { session, token } = await this.create(this.users.get(admin.id), { ip, userAgent, method: 'break-glass', mfa: false, breakGlass: true });
        await this.store.audit({ type: 'breakGlass.used', userId: admin.id, keyId: key.id, sessionId: session.id, ip, reason: key.reason });
        const owners = this.orgs.orgs.all().map((o) => this.users.get(o.ownerId)).filter(Boolean);
        for (const owner of new Set(owners)) await this.sender({ to: owner.email, template: 'break-glass-used', subject: 'Emergency administrator access was used', userId: owner.id, adminId: admin.id, reason: key.reason, ip, at: key.usedAt });
        return { session, token, expiresInMinutes: this.policies.get('auth.breakGlassMinutes') };
    }

    breakGlassAudit() {
        return this.store.collection('audit').find((a) => /^breakGlass\./.test(a.type)).sort((a, b) => b.at.localeCompare(a.at));
    }
}

module.exports = { SessionService, fingerprint, network };
