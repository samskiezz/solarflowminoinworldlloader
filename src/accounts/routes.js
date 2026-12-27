/**
 * /api/v1/accounts – HTTP surface for the accounts area (programme items
 * 1–50): registration and sign-in with a revocable session, an authenticator
 * app and single-use recovery codes, password reset, profile, sign-in
 * history, organisations with members, roles and invitations, and the
 * account policies.
 *
 * Tokens are signed with the server's JWT secret, so a token issued here is
 * also accepted by the rest of the API; the routes below additionally check
 * the session record, so a revoked or timed-out session stops working at
 * once.
 *
 * Safety rules built in:
 * - Public registration always creates an ordinary user. Nobody becomes an
 *   administrator by signing up.
 * - Sign-in failures are counted per address and identity, and answer the
 *   same way for an unknown email and a wrong password.
 * - Password-reset requests always answer 202, whether or not the email is
 *   known. The reset link is handed to the mail sender only; without a
 *   configured sender it is discarded, never logged or returned.
 * - Password hashes and authenticator secrets never leave the server (the
 *   authenticator secret is shown once, at enrolment, to its owner).
 *
 * Passkeys, trusted devices, roles, temporary accounts, consents, identity
 * records, domains, ownership transfer, access reviews, the emergency key,
 * service-account tokens, directory provisioning (SCIM) and single sign-on
 * (SAML, OpenID Connect) are mounted from routesMore.js. Single sign-on only
 * answers once an identity provider is configured in the environment.
 *
 * Housekeeping (idle accounts, due deletions, expired invitations, expiry
 * reminders) runs hourly in the running server and on request through
 * POST /admin/maintenance.
 */
'use strict';

const express = require('express');
const bcrypt = require('bcryptjs');
const { AccountsStore, HttpError } = require('./store');
const { PolicyService, DEFINITIONS } = require('./policies');
const { UserService, publicUser } = require('./users');
const { OrgService } = require('./orgs');
const { TokenService } = require('./tokens');
const { SessionService } = require('./sessions');
const { MfaService } = require('./mfa');
const more = require('./routesMore');

const BASE_PATH = '/api/v1/accounts';
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const str = (v, max = 200) => String(v ?? '').slice(0, max);
/** What a read-only (auditor) account may still change: its own sign-in, sessions, factors and consents. */
const READ_ONLY_MAY = /^\/(logout|session\/switch-org|sessions(\/|$)|me\/(password|consents|notifications)|mfa\/|passkeys\/|devices(\/|$))/;

function mount(app, deps = {}, options = {}) {
    const { security, config = {}, logger = console } = deps;
    // The mail server comes from the environment (SMTP_HOST, MAIL_FROM, ...); see src/mail. Tests pass their own.
    const mailer = options.mailer !== undefined ? options.mailer : (deps.mailer || require('../mail').fromEnv());
    // Links and codes go to the mail sender only. With none configured the message is dropped; only its kind is noted.
    // A mail server that is down never breaks the action that wanted to send: the failure is logged without the code.
    const sender = async (message) => {
        if (!mailer) { if (logger.warn) logger.warn('accounts: no mail sender configured, message dropped', { template: message.template }); return { dropped: true }; }
        try { return await mailer(message); } catch (error) { if (logger.error) logger.error('accounts: mail could not be sent', { template: message.template, message: error.message }); return { failed: true }; }
    };

    const store = new AccountsStore(deps.store || null, options.clock ? { clock: options.clock } : {});
    const policies = new PolicyService(store);
    const users = new UserService(store, { bcryptRounds: options.bcryptRounds || (config.auth && config.auth.bcryptRounds) || 12 });
    const orgs = new OrgService(store, users);
    const tokens = new TokenService(store, { users, orgs, policies, sender, baseUrl: options.baseUrl || config.publicUrl || undefined });
    const sessions = new SessionService(store, { users, orgs, policies, config, sender });
    const mfa = new MfaService(store, users, { issuer: options.issuer || 'SolarFlow' });
    const extra = more.create({ store, users, orgs, policies, sessions, sender, options, logger });
    const ready = store.init();
    const decoy = users.hashPassword('decoy-password-never-used');

    const { authenticate, requireRole } = security.middleware();
    /** An administrator token that belongs to an accounts session stops working the moment that session is revoked. */
    const sessionLive = wrap(async (req, res, next) => { if (req.user && req.user.sid) await sessions.validate(req.user); next(); });
    const admin = [authenticate, requireRole('admin'), sessionLive];
    const json = express.json({ limit: '600kb' });
    const router = express.Router();
    router.use(wrap(async (req, res, next) => { await ready; next(); }));

    /** A signed token whose session record is still live. Sets req.account and req.session. */
    const signedIn = wrap(async (req, res, next) => {
        const header = req.get('Authorization') || '';
        const bearer = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
        if (!bearer) throw new HttpError(401, 'Sign in first');
        const claims = security.validateJWT(bearer);
        const { session, user } = await sessions.validate(claims);
        if (user.readOnly && !['GET', 'HEAD'].includes(req.method) && !READ_ONLY_MAY.test(req.path)) throw new HttpError(403, 'This is a read-only account');
        req.account = user; req.session = session; req.user = claims;
        next();
    });
    const meta = (req) => ({ ip: req.ip || null, userAgent: str(req.get('User-Agent'), 300) || null });
    const view = (user) => ({ ...publicUser(user), mfa: mfa.status(user) });
    const orgAdmin = (req, scope = 'members') => { if (!orgs.canAdminister(req.params.orgId, req.account.id, scope)) throw new HttpError(403, 'You do not administer this organisation'); };
    const member = (req) => { if (!orgs.membership(req.params.orgId, req.account.id)) throw new HttpError(404, 'Organisation not found'); };

    // ------------------------------------------------------------ registration and sign-in
    router.get('/status', (req, res) => res.json({ ok: true, mailConfigured: Boolean(mailer), policies: { mfaRequired: policies.get('auth.mfaRequired'), ...routes.status() } }));

    router.post('/register', json, wrap(async (req, res) => {
        const b = req.body || {};
        const user = await users.create({ email: b.email, password: b.password, name: str(b.name, 120) || undefined, role: 'user' });
        const { token } = await sessions.create(user, { ...meta(req), method: 'password' });
        await sessions.recordLogin({ userId: user.id, email: user.email, ...meta(req), success: true, method: 'register' });
        tokens.sendEmailVerification(user.id).catch(() => null);
        res.status(201).json({ user: view(user), token });
    }));

    router.post('/login', json, wrap(async (req, res) => {
        const b = req.body || {}; const email = str(b.email, 254).trim().toLowerCase(); const ip = req.ip || 'unknown';
        const gate = security.checkBruteForce(ip, email);
        if (!gate.allowed) { res.setHeader('Retry-After', String(Math.ceil(gate.remaining / 1000))); throw new HttpError(429, 'Too many failed sign-in attempts – try again later'); }
        // The failure is filed under the real account when there is one, so its owner sees it in their history; the caller is told nothing either way.
        const refuse = async (reason, userId = null) => { security.recordFailedAttempt(ip, email); const known = userId || (email && users.byEmail(email) ? users.byEmail(email).id : null); await sessions.recordLogin({ userId: known, email, ...meta(req), success: false, reason }); throw new HttpError(401, 'Email or password is incorrect'); };
        // An unknown address costs the same password-hash work as a known one, so timing does not reveal which emails exist.
        if (email && b.password && !users.byEmail(email)) await bcrypt.compare(String(b.password), await decoy);
        const user = email && b.password ? await users.verifyPassword(email, String(b.password)) : null;
        if (!user) await refuse('bad credentials');
        const usable = users.usability(user);
        if (!usable.ok) await refuse(`account ${usable.reason}`, user.id);
        let usedMfa = false;
        // A device the person trusted earlier stands in for the second factor until that trust expires or is revoked.
        const trusted = b.deviceToken ? await sessions.checkDevice(user.id, str(b.deviceToken, 200), meta(req).userAgent) : null;
        if (!trusted && mfa.requiresSecondFactor(user, { mfaRequired: policies.get('auth.mfaRequired') })) {
            const status = mfa.status(user);
            if (!status.enrolled) throw new HttpError(403, 'This server requires an authenticator app. Ask an administrator to turn the requirement off long enough for you to enrol.');
            if (!b.code && !b.recoveryCode) return res.status(401).json({ error: 'A second factor is required', mfaRequired: true, methods: [status.totp ? 'totp' : null, status.recoveryCodesLeft ? 'recoveryCode' : null].filter(Boolean) });
            const ok = b.code ? await mfa.verifyTotp(user.id, str(b.code, 12)) : await mfa.consumeRecoveryCode(user.id, str(b.recoveryCode, 40));
            if (!ok) await refuse('bad second factor', user.id);
            usedMfa = true;
        }
        security.clearFailedAttempts(ip, email);
        const { session, token } = await sessions.create(user, { ...meta(req), orgId: b.orgId || null, deviceId: trusted ? trusted.id : null, method: trusted ? 'password+device' : 'password', mfa: usedMfa });
        const event = await sessions.recordLogin({ userId: user.id, email: user.email, ...meta(req), success: true, method: usedMfa ? 'password+mfa' : (trusted ? 'password+device' : 'password') });
        res.json({ user: view(user), token, session: { id: session.id, orgId: session.orgId, createdAt: session.createdAt }, flags: event.flags });
    }));

    router.post('/logout', signedIn, wrap(async (req, res) => { await sessions.revoke(req.session.id, { reason: 'signed out', actorId: req.account.id }); res.json({ ok: true }); }));

    // ------------------------------------------------------------ password reset and email verification
    router.post('/password/reset-request', json, wrap(async (req, res) => { await tokens.requestPasswordReset(str((req.body || {}).email, 254)).catch(() => null); res.status(202).json({ accepted: true }); }));
    router.post('/password/reset', json, wrap(async (req, res) => {
        const b = req.body || {};
        const user = await tokens.resetPassword(str(b.token, 400), String(b.password || ''), { onReset: (u) => sessions.revokeAll(u.id, { reason: 'password reset' }) });
        res.json({ ok: true, email: user.email });
    }));
    router.post('/email/verify', json, wrap(async (req, res) => { const user = await tokens.verifyEmail(str((req.body || {}).token, 400)); res.json({ ok: true, email: user.email }); }));

    // ------------------------------------------------------------ me
    router.get('/me', signedIn, (req, res) => res.json({ user: view(req.account), session: { id: req.session.id, orgId: req.session.orgId, method: req.session.method, mfa: req.session.mfa }, organisations: orgs.orgsFor(req.account.id).map((o) => ({ id: o.id, name: o.name, slug: o.slug })) }));
    router.patch('/me', signedIn, json, wrap(async (req, res) => res.json({ user: view(await users.updateProfile(req.account.id, req.body || {})) })));
    router.post('/me/password', signedIn, json, wrap(async (req, res) => {
        const b = req.body || {};
        if (!(await users.verifyPassword(req.account.email, String(b.current || '')))) throw new HttpError(401, 'Current password is incorrect');
        await users.setPassword(req.account.id, String(b.password || ''));
        const revoked = await sessions.revokeAll(req.account.id, { except: req.session.id, reason: 'password changed', actorId: req.account.id });
        res.json({ ok: true, otherSessionsRevoked: Array.isArray(revoked) ? revoked.length : Number(revoked) || 0 });
    }));
    router.get('/me/export', signedIn, (req, res) => res.json(users.exportData(req.account.id, { sessions: sessions.list(req.account.id, { includeRevoked: true }).length })));

    // ------------------------------------------------------------ sessions and sign-in history
    router.get('/sessions', signedIn, (req, res) => res.json({ current: req.session.id, sessions: sessions.list(req.account.id).map((s) => ({ id: s.id, device: s.device, userAgent: s.userAgent ? String(s.userAgent).slice(0, 200) : null, ip: s.ip, method: s.method, mfa: s.mfa, createdAt: s.createdAt, lastSeenAt: s.lastSeenAt, current: s.id === req.session.id })) }));
    router.delete('/sessions/:id', signedIn, wrap(async (req, res) => {
        const target = sessions.list(req.account.id).find((s) => s.id === req.params.id);
        if (!target) throw new HttpError(404, 'Session not found');
        await sessions.revoke(target.id, { reason: 'user request', actorId: req.account.id });
        res.json({ ok: true });
    }));
    router.post('/sessions/revoke-others', signedIn, wrap(async (req, res) => { await sessions.revokeAll(req.account.id, { except: req.session.id, reason: 'revoke others', actorId: req.account.id }); res.json({ ok: true, sessions: sessions.list(req.account.id).length }); }));
    router.get('/login-history', signedIn, (req, res) => res.json({ history: sessions.history(req.account.id, { limit: Math.min(200, Number(req.query.limit) || 50) }), dashboard: sessions.dashboard(req.account.id) }));

    // ------------------------------------------------------------ authenticator app and recovery codes
    router.get('/mfa', signedIn, (req, res) => res.json({ mfa: mfa.status(req.account), required: policies.get('auth.mfaRequired') }));
    router.post('/mfa/totp/enrol', signedIn, wrap(async (req, res) => res.status(201).json(await mfa.enrolTotp(req.account.id))));
    router.post('/mfa/totp/confirm', signedIn, json, wrap(async (req, res) => res.json(await mfa.confirmTotp(req.account.id, str((req.body || {}).code, 12)))));
    /** Turning a factor off, or minting new codes, needs the password again. */
    const reauth = wrap(async (req, res, next) => { if (!(await users.verifyPassword(req.account.email, String((req.body || {}).password || '')))) throw new HttpError(401, 'Enter your password to confirm'); next(); });
    router.post('/mfa/totp/disable', signedIn, json, reauth, wrap(async (req, res) => { if (policies.get('auth.mfaRequired')) throw new HttpError(409, 'An authenticator app is required by policy'); await mfa.disableTotp(req.account.id); res.json({ ok: true }); }));
    router.post('/mfa/recovery-codes', signedIn, json, reauth, wrap(async (req, res) => { if (!mfa.status(req.account).enrolled) throw new HttpError(409, 'Enrol an authenticator app first'); res.status(201).json({ recoveryCodes: await mfa.generateRecoveryCodes(req.account.id, policies.get('auth.recoveryCodes')) }); }));

    // ------------------------------------------------------------ organisations, members, invitations
    router.get('/orgs', signedIn, (req, res) => res.json({ organisations: orgs.orgsFor(req.account.id).map((o) => ({ id: o.id, name: o.name, slug: o.slug, role: (orgs.membership(o.id, req.account.id) || {}).role })) }));
    router.post('/orgs', signedIn, json, wrap(async (req, res) => { if (req.account.kind && req.account.kind !== 'standard') throw new HttpError(403, 'Temporary accounts cannot create organisations'); res.status(201).json({ organisation: await orgs.create({ name: str((req.body || {}).name, 120), ownerId: req.account.id, slug: (req.body || {}).slug ? str(req.body.slug, 60) : undefined }) }); }));
    router.get('/orgs/:orgId/members', signedIn, (req, res) => { member(req); res.json({ members: orgs.directory(req.params.orgId, { q: str(req.query.q, 80), role: req.query.role ? str(req.query.role, 60) : null }), roles: orgs.listRoles(req.params.orgId) }); });
    router.put('/orgs/:orgId/members/:userId/role', signedIn, json, wrap(async (req, res) => { member(req); orgAdmin(req); res.json({ membership: await orgs.setRole(req.params.orgId, req.params.userId, str((req.body || {}).role, 60), req.account.id) }); }));
    router.delete('/orgs/:orgId/members/:userId', signedIn, wrap(async (req, res) => { member(req); if (req.params.userId !== req.account.id) orgAdmin(req); await orgs.removeMember(req.params.orgId, req.params.userId, req.account.id); res.json({ ok: true }); }));
    router.get('/orgs/:orgId/invitations', signedIn, (req, res) => { member(req); orgAdmin(req); res.json({ invitations: tokens.listInvitations(req.params.orgId).map((i) => ({ id: i.id, email: i.email, role: i.role, status: i.status, expiresAt: i.expiresAt, invitedBy: i.invitedBy })) }); });
    router.post('/orgs/:orgId/invitations', signedIn, json, wrap(async (req, res) => {
        member(req); orgAdmin(req); const b = req.body || {};
        const out = await tokens.invite(req.params.orgId, { email: str(b.email, 254), role: str(b.role || 'member', 60), invitedBy: req.account.id, message: b.message ? str(b.message, 1000) : null });
        const inv = out.invitation || out;
        // The link itself goes to the invitee by mail; it is never returned to the inviter.
        res.status(201).json({ invitation: { id: inv.id, email: inv.email, role: inv.role, status: inv.status, expiresAt: inv.expiresAt }, sent: Boolean(mailer) });
    }));
    router.delete('/orgs/:orgId/invitations/:id', signedIn, wrap(async (req, res) => { member(req); orgAdmin(req); if (!tokens.listInvitations(req.params.orgId).some((i) => i.id === req.params.id)) throw new HttpError(404, 'Invitation not found'); await tokens.revokeInvitation(req.params.id, req.account.id); res.json({ ok: true }); }));
    router.post('/invitations/inspect', json, wrap(async (req, res) => { const i = tokens.inspectInvitation(str((req.body || {}).token, 400)); if (!i) throw new HttpError(404, 'Invitation not found'); res.json({ invitation: { email: i.email, role: i.role, status: i.status, organisation: i.org ? i.org.name : null, expiresAt: i.expiresAt } }); }));
    router.post('/invitations/accept', json, wrap(async (req, res) => {
        const b = req.body || {};
        const out = await tokens.acceptInvitation(str(b.token, 400), { name: b.name ? str(b.name, 120) : null, password: b.password ? String(b.password) : null });
        const user = out.user || users.require(out.userId);
        const { token } = await sessions.create(user, { ...meta(req), orgId: (out.membership && out.membership.orgId) || out.orgId || null, method: 'invitation' });
        res.status(201).json({ user: view(user), token });
    }));

    // ------------------------------------------------------------ administration
    router.get('/admin/users', ...admin, (req, res) => { const q = str(req.query.q, 80).toLowerCase(); const all = users.users.find((u) => !q || u.email.includes(q) || String(u.name || '').toLowerCase().includes(q)); res.json({ total: all.length, users: all.slice(0, 500).map(view) }); });
    router.post('/admin/users/:id/suspend', ...admin, json, wrap(async (req, res) => { const u = await users.suspend(req.params.id, str((req.body || {}).reason, 300) || 'suspended by administrator', String(req.user.userId)); await sessions.revokeAll(req.params.id, { reason: 'account suspended', actorId: String(req.user.userId) }); res.json({ user: view(u) }); }));
    router.post('/admin/users/:id/reactivate', ...admin, wrap(async (req, res) => res.json({ user: view(await users.reactivate(req.params.id, String(req.user.userId))) })));
    router.post('/admin/users/:id/mfa/reset', ...admin, wrap(async (req, res) => { users.require(req.params.id); await mfa.reset(req.params.id); await sessions.revokeAll(req.params.id, { reason: 'second factor reset', actorId: String(req.user.userId) }); res.json({ ok: true }); }));
    router.get('/admin/policies', ...admin, (req, res) => res.json({ policies: policies.all(), definitions: DEFINITIONS }));
    router.put('/admin/policies/:key', ...admin, json, wrap(async (req, res) => { await policies.set(req.params.key, (req.body || {}).value); res.json({ key: req.params.key, value: policies.get(req.params.key) }); }));
    const routes = more.attach(router, extra, { store, policies, users, orgs, tokens, sessions, security, sender, mailer, signedIn, admin, json, wrap, str, meta, view, orgAdmin, member, config, options });

    const count = (value) => (Array.isArray(value) ? value.length : Number(value) || 0);
    /** Housekeeping: idle accounts, stale sessions, expired invitations, due deletions, expiry reminders. */
    const runMaintenance = async () => {
        await ready;
        const suspended = await users.suspendInactive({ days: policies.get('auth.inactiveSuspendDays') });
        const pruned = await sessions.pruneSessions({});
        const invitations = await tokens.expireInvitations();
        return { suspendedInactive: count(suspended), sessionsPruned: count(pruned), invitationsExpired: count(invitations), ...(await routes.maintenance()), ranAt: store.iso() };
    };
    router.get('/admin/mail', ...admin, (req, res) => res.json({ configured: Boolean(mailer), server: mailer && mailer.describe ? mailer.describe() : null, sent: mailer && typeof mailer.sent === 'number' ? mailer.sent : null }));
    router.post('/admin/mail/test', ...admin, json, wrap(async (req, res) => {
        if (!mailer) throw new HttpError(409, 'No mail server is configured (SMTP_HOST and MAIL_FROM)');
        try { res.json({ ok: true, ...(await mailer({ to: str((req.body || {}).to, 254), template: 'test', subject: 'SolarFlow test message' })) }); } catch (error) { res.status(502).json({ ok: false, error: str(error.message, 300), stage: error.stage || null }); }
    }));
    let lastMaintenance = null;
    router.post('/admin/maintenance', ...admin, wrap(async (req, res) => { lastMaintenance = await runMaintenance(); res.json(lastMaintenance); }));
    router.get('/admin/maintenance', ...admin, (req, res) => res.json({ everyMinutes: every ? Math.round(every / 60000) : null, last: lastMaintenance }));
    // In the running server the housekeeping repeats by itself; the timer never keeps the process alive.
    const every = options.maintenanceEveryMs !== undefined ? Number(options.maintenanceEveryMs) || 0 : (deps.server ? 3600000 : 0);
    let timer = null;
    if (every > 0) {
        timer = setInterval(() => { runMaintenance().then((out) => { lastMaintenance = out; }).catch((error) => { if (logger.error) logger.error('accounts maintenance failed', { message: error.message }); }); }, every);
        if (timer.unref) timer.unref();
    }

    // eslint-disable-next-line no-unused-vars
    router.use((error, req, res, next) => { const status = error.status && error.status >= 400 && error.status < 600 ? error.status : (error.type === 'entity.parse.failed' ? 400 : 500); if (status >= 500 && logger.error) logger.error('accounts route failed', { message: error.message }); res.status(status).json({ error: status >= 500 ? 'internal error' : error.message, details: error.errors }); });
    app.use(BASE_PATH, router);

    return { store, policies, users, orgs, tokens, sessions, mfa, ready, ...extra, service: routes.service, runMaintenance, stop: () => { if (timer) clearInterval(timer); timer = null; } };
}

module.exports = { mount, BASE_PATH };
