/**
 * /api/v1/accounts – the second half of the accounts area: everything that
 * was built and tested as a library and is now reachable over HTTP.
 *
 *   passkeys (WebAuthn)            /passkeys/...
 *   trusted devices                /devices/...
 *   organisation switching         /session/switch-org
 *   custom roles, project grants   /orgs/:orgId/roles, .../members/:userId/projects/:projectId
 *   temporary accounts             /orgs/:orgId/temporary-accounts
 *   account deletion               /me/deletion
 *   notification profile, photo    /me/notifications, /me/photo
 *   terms and privacy consents     /legal, /me/consents
 *   identity and accreditations    /me/credentials, /me/identity, /me/accreditations
 *   domains, branding              /orgs/:orgId/domains, /orgs/:orgId/branding
 *   delegated administration       /orgs/:orgId/members/:userId/delegation
 *   ownership transfer             /orgs/:orgId/transfer, /transfers/:id/...
 *   access reviews                 /orgs/:orgId/access-reviews
 *   emergency administrator key    /admin/break-glass, /break-glass
 *   service accounts, API tokens   /orgs/:orgId/service-accounts, /orgs/:orgId/api-tokens
 *   directory provisioning (SCIM)  /scim/v2/:orgId/Users
 *   single sign-on                 /sso/oidc/..., /sso/saml/...
 *
 * Single sign-on is switched on by configuration only (see ssoFromEnv). With
 * nothing configured those routes answer 404 "not configured"; nothing is
 * guessed. SCIM needs an API token with the `scim` scope and the organisation
 * policy `org.autoProvision`.
 *
 * Secrets are shown exactly once, to the person who created them: an API
 * token, a trusted-device token, an emergency key. Only hashes are stored.
 */
'use strict';

const dns = require('dns');
const fs = require('fs');
const express = require('express');
const { HttpError } = require('./store');
const { issueReauthToken } = require('../governance/stepup');
const { ApiTokenService, SCOPES } = require('./apiTokens');
const { PasskeyService } = require('./passkeys');
const { RecordsService, DOCUMENTS, ACCREDITATION_TYPES, IDENTITY_DOCUMENTS } = require('./records');
const { ProvisioningService, ScimError, SCIM_ERROR } = require('./provisioning');
const { OidcClient } = require('./oidc');
const { SamlServiceProvider } = require('./saml');

const TEMPORARY_ROLE = { contractor: 'installer', guest: 'guest', auditor: 'auditor' };
/** Mail templates a person can switch off in their notification profile. Security mail is never listed here. */
const TEMPLATE_EVENT = { 'accreditation-expiring': 'accreditation.expiry', 'accreditation-expired': 'accreditation.expiry' };

/** Single sign-on settings from the environment. Nothing is on unless every required value is present. */
function ssoFromEnv(env = process.env) {
    const out = { org: env.SSO_ORG || null, oidc: null, saml: null };
    if (env.OIDC_ISSUER && env.OIDC_CLIENT_ID && env.OIDC_REDIRECT_URI) {
        out.oidc = { issuer: env.OIDC_ISSUER, clientId: env.OIDC_CLIENT_ID, clientSecret: env.OIDC_CLIENT_SECRET || null, redirectUri: env.OIDC_REDIRECT_URI };
    }
    let certificate = env.SAML_IDP_CERT ? String(env.SAML_IDP_CERT).replace(/\\n/g, '\n') : null;
    if (!certificate && env.SAML_IDP_CERT_FILE) { try { certificate = fs.readFileSync(env.SAML_IDP_CERT_FILE, 'utf8'); } catch { certificate = null; } }
    if (env.SAML_ENTITY_ID && env.SAML_ACS_URL && env.SAML_IDP_ENTITY_ID && env.SAML_IDP_SSO_URL && certificate) {
        out.saml = { entityId: env.SAML_ENTITY_ID, acsUrl: env.SAML_ACS_URL, idp: { entityId: env.SAML_IDP_ENTITY_ID, ssoUrl: env.SAML_IDP_SSO_URL, certificate } };
    }
    return out;
}

/** The passkey relying party: the host people sign in on. */
function passkeyConfig(options = {}, env = process.env) {
    const rpId = options.rpId || env.PASSKEY_RP_ID || 'localhost';
    const origins = options.origins || (env.PASSKEY_ORIGINS ? env.PASSKEY_ORIGINS.split(',').map((s) => s.trim()).filter(Boolean) : null);
    return { rpId, rpName: options.issuer || env.PASSKEY_RP_NAME || 'SolarFlow', ...(origins ? { origins } : {}) };
}

/**
 * Builds the services. Call this before the store is initialised so their
 * collections are loaded with the rest.
 */
function create({ store, users, orgs, policies, sessions, sender, options = {}, logger = console }) {
    const apiTokens = new ApiTokenService(store, { users, orgs });
    const passkeys = new PasskeyService(store, users, passkeyConfig(options));
    // A person's notification profile decides whether the reminder mail goes out; security mail is never filtered.
    const filtered = async (message) => {
        const event = TEMPLATE_EVENT[message.template];
        const user = event && message.userId ? users.get(message.userId) : null;
        if (user && !users.resolveNotifications(user).matrix[event].email) return { suppressed: true };
        return sender(message);
    };
    const records = new RecordsService(store, { users, orgs, sender: filtered });
    const provisioning = new ProvisioningService(store, { users, orgs, policies, sessions, baseUrl: options.baseUrl || undefined });
    const sso = { ...ssoFromEnv(), ...(options.sso || {}) };
    let oidc = null; let saml = null;
    try { if (sso.oidc) oidc = new OidcClient(store, sso.oidc); } catch (error) { if (logger.warn) logger.warn('accounts: OpenID Connect settings rejected', { message: error.message }); }
    try { if (sso.saml) saml = new SamlServiceProvider(store, sso.saml); } catch (error) { if (logger.warn) logger.warn('accounts: SAML settings rejected', { message: error.message }); }
    return { apiTokens, passkeys, records, provisioning, oidc, saml, sso };
}

function attach(router, services, ctx) {
    const { apiTokens, passkeys, records, provisioning, oidc, saml, sso } = services;
    const { store, policies, users, orgs, tokens, sessions, security, sender, mailer, signedIn, admin, json, wrap, str, meta, view, orgAdmin, member, config, options = {} } = ctx;
    const body = (req) => req.body || {};
    const orgId = (req) => req.params.orgId;
    const adminId = (req) => String(req.user.userId);
    const clamp = (value, low, high, fallback) => { const n = Number(value); return Number.isFinite(n) ? Math.min(high, Math.max(low, n)) : fallback; };

    /** Confirms a sensitive change: the password again, or, for an account without one, a sign-in in the last ten minutes. */
    const confirm = wrap(async (req, res, next) => {
        if (req.account.passwordHash) {
            if (!(await users.verifyPassword(req.account.email, String(body(req).password || '')))) throw new HttpError(401, 'Enter your password to confirm');
        } else if (store.now() - Date.parse(req.session.createdAt) > 10 * 60000) throw new HttpError(401, 'Sign in again to confirm');
        next();
    });
    /** Owner or administrator of the organisation; delegation is not enough. */
    const full = (req) => { member(req); if (!orgs.canAdminister(orgId(req), req.account.id, 'members', true)) throw new HttpError(403, 'Only an owner or administrator can do this'); };
    const gate = (req, res, identifier) => {
        const ip = req.ip || 'unknown'; const state = security.checkBruteForce(ip, identifier);
        if (!state.allowed) { res.setHeader('Retry-After', String(Math.ceil(state.remaining / 1000))); throw new HttpError(429, 'Too many failed attempts – try again later'); }
        return { fail: () => security.recordFailedAttempt(ip, identifier), clear: () => security.clearFailedAttempts(ip, identifier) };
    };

    // ------------------------------------------------------------ passkeys
    const passkeysOn = () => { if (!policies.get('auth.passkeys')) throw new HttpError(403, 'Passkeys are turned off by policy'); };
    router.get('/passkeys', signedIn, (req, res) => res.json({ enabled: Boolean(policies.get('auth.passkeys')), rpId: passkeys.rpId, passkeys: passkeys.list(req.account.id) }));
    router.post('/passkeys/register/options', signedIn, wrap(async (req, res) => { passkeysOn(); res.json(await passkeys.createRegistrationOptions(req.account.id)); }));
    router.post('/passkeys/register/verify', signedIn, json, wrap(async (req, res) => {
        passkeysOn();
        const saved = await passkeys.verifyRegistration(req.account.id, body(req).credential, { name: str(body(req).name, 60) || 'Passkey' });
        res.status(201).json({ passkey: passkeys.list(req.account.id).find((p) => p.id === saved.id) });
    }));
    router.post('/passkeys/login/options', json, wrap(async (req, res) => {
        passkeysOn();
        const user = users.byEmail(str(body(req).email, 254).trim().toLowerCase());
        // The same answer for an unknown address and an account without a passkey.
        if (!user || !(user.mfa.passkeys || []).length || !users.usability(user).ok) throw new HttpError(400, 'Passkey sign-in is not available for this account');
        res.json(await passkeys.createAuthenticationOptions(user.id));
    }));
    router.post('/passkeys/login/verify', json, wrap(async (req, res) => {
        passkeysOn();
        const b = body(req); const email = str(b.email, 254).trim().toLowerCase(); const attempt = gate(req, res, email);
        const user = email ? users.byEmail(email) : null;
        const refuse = async (reason) => { attempt.fail(); await sessions.recordLogin({ userId: user ? user.id : null, email, ...meta(req), success: false, reason }); throw new HttpError(401, 'Passkey sign-in failed'); };
        if (!user || !users.usability(user).ok) await refuse('unknown or unavailable account');
        let result = null;
        try { result = await passkeys.verifyAuthentication(user.id, b.assertion); } catch (error) { await refuse(`passkey: ${error.message}`.slice(0, 120)); }
        if (policies.get('auth.mfaRequired') && !result.userVerified) await refuse('passkey without user verification');
        attempt.clear();
        const { session, token } = await sessions.create(user, { ...meta(req), orgId: b.orgId || null, method: 'passkey', mfa: Boolean(result.userVerified) });
        const event = await sessions.recordLogin({ userId: user.id, email: user.email, ...meta(req), success: true, method: 'passkey' });
        res.json({ user: view(user), token, session: { id: session.id, orgId: session.orgId, createdAt: session.createdAt }, flags: event.flags });
    }));
    router.post('/passkeys/:id/remove', signedIn, json, confirm, wrap(async (req, res) => { await passkeys.remove(req.account.id, req.params.id); res.json({ ok: true }); }));

    // ------------------------------------------------------ trusted devices
    router.get('/devices', signedIn, (req, res) => res.json({ devices: sessions.listDevices(req.account.id) }));
    router.post('/devices/trust', signedIn, json, wrap(async (req, res) => {
        if (!req.session.mfa) throw new HttpError(403, 'Sign in with your second factor before trusting this device');
        const out = await sessions.trustDevice(req.account.id, { userAgent: meta(req).userAgent, name: str(body(req).name, 60) || null, orgId: req.session.orgId });
        const device = { ...out.device }; delete device.tokenHash;
        res.status(201).json({ device, deviceToken: out.token });
    }));
    router.delete('/devices/:id', signedIn, wrap(async (req, res) => { await sessions.revokeDevice(req.account.id, req.params.id, req.account.id); res.json({ ok: true }); }));

    // ------------------------------------------------ organisation switching
    // ------------------------------------------- a fresh password check for sensitive actions
    // Other areas ask for this proof (header X-Reauth-Token) before a privileged change. It lasts five minutes.
    router.post('/reauth', signedIn, json, wrap(async (req, res) => {
        const ip = req.ip || 'unknown'; const email = String(req.user.email || '');
        const gate = security.checkBruteForce(ip, email);
        if (!gate.allowed) { res.setHeader('Retry-After', String(Math.ceil(gate.remaining / 1000))); throw new HttpError(429, 'Too many failed attempts – try again later'); }
        const user = await users.verifyPassword(email, str(body(req).password, 500));
        if (!user || String(user.id) !== String(req.user.userId)) { security.recordFailedAttempt(ip, email); throw new HttpError(401, 'That password is not right'); }
        security.clearFailedAttempts(ip, email);
        const ttlSeconds = 300;
        await store.audit({ action: 'reauth', userId: user.id, ...meta(req) });
        res.json({ reauthToken: issueReauthToken({ userId: user.id, email: user.email, role: user.role }, { secret: config.auth.jwtSecret, issuer: config.auth.jwtIssuer, ttlSeconds }), header: 'X-Reauth-Token', expiresInSeconds: ttlSeconds });
    }));

    router.post('/session/switch-org', signedIn, json, wrap(async (req, res) => {
        const out = await sessions.switchOrg(req.user, str(body(req).orgId, 80));
        res.json({ token: out.token, session: { id: out.session.id, orgId: out.session.orgId }, organisation: out.org ? { id: out.org.id, name: out.org.name, slug: out.org.slug } : null });
    }));

    // ------------------------------------------- custom roles, project grants
    router.post('/orgs/:orgId/roles', signedIn, json, wrap(async (req, res) => {
        member(req); orgAdmin(req, 'roles'); const b = body(req);
        res.status(201).json({ role: await orgs.createRole(orgId(req), { name: str(b.name, 60), permissions: b.permissions, fields: b.fields || {}, basedOn: b.basedOn ? str(b.basedOn, 60) : null, actorId: req.account.id }) });
    }));
    router.put('/orgs/:orgId/roles/:key', signedIn, json, wrap(async (req, res) => { member(req); orgAdmin(req, 'roles'); res.json({ role: await orgs.updateRole(orgId(req), req.params.key, { permissions: body(req).permissions, fields: body(req).fields, actorId: req.account.id }) }); }));
    router.delete('/orgs/:orgId/roles/:key', signedIn, wrap(async (req, res) => { member(req); orgAdmin(req, 'roles'); await orgs.deleteRole(orgId(req), req.params.key, req.account.id); res.json({ ok: true }); }));
    router.put('/orgs/:orgId/members/:userId/projects/:projectId', signedIn, json, wrap(async (req, res) => { member(req); orgAdmin(req, 'roles'); res.json({ membership: await orgs.grantProject(orgId(req), req.params.userId, str(req.params.projectId, 120), str(body(req).role, 60), req.account.id) }); }));
    router.delete('/orgs/:orgId/members/:userId/projects/:projectId', signedIn, wrap(async (req, res) => { member(req); orgAdmin(req, 'roles'); await orgs.revokeProject(orgId(req), req.params.userId, str(req.params.projectId, 120), req.account.id); res.json({ ok: true }); }));
    router.post('/orgs/:orgId/permissions/check', signedIn, json, (req, res) => {
        member(req); const b = body(req);
        let target = req.account.id;
        if (b.userId && b.userId !== req.account.id) { orgAdmin(req, 'roles'); target = str(b.userId, 80); }
        const projectId = b.projectId ? str(b.projectId, 120) : null;
        const actions = Array.isArray(b.actions) ? b.actions.slice(0, 100).map((a) => str(a, 80)) : [];
        res.json({ userId: target, projectId, roles: orgs.effectiveRoles(orgId(req), target, projectId).map((r) => r.key), matrix: orgs.matrix(orgId(req), target, actions, { projectId }) });
    });
    router.get('/orgs/:orgId/permission-history', signedIn, (req, res) => { member(req); orgAdmin(req, 'roles'); res.json({ history: orgs.permissionHistory(orgId(req), { userId: req.query.userId ? str(req.query.userId, 80) : null, limit: clamp(req.query.limit, 1, 500, 100) }) }); });

    // ---------------------------------------------------- temporary accounts
    const temporaryView = (entry) => { const user = users.get(entry.userId) || {}; return { ...entry, company: user.company || null, scope: user.scope || null, expiresAt: user.expiresAt || null, readOnly: Boolean(user.readOnly), usable: users.usability(user).ok }; };
    router.get('/orgs/:orgId/temporary-accounts', signedIn, (req, res) => { member(req); orgAdmin(req); res.json({ accounts: orgs.directory(orgId(req), { includeExpired: true }).filter((e) => e.kind && e.kind !== 'standard').map(temporaryView) }); });
    router.post('/orgs/:orgId/temporary-accounts', signedIn, json, wrap(async (req, res) => {
        member(req); orgAdmin(req); const b = body(req); const kind = str(b.kind, 20);
        if (!TEMPORARY_ROLE[kind]) throw new HttpError(400, 'kind must be contractor, guest or auditor');
        const user = await users.createTemporary({ kind, email: b.email, name: str(b.name, 120) || undefined, company: b.company ? str(b.company, 120) : null, scope: b.scope ? str(b.scope, 300) : null, expiresAt: b.expiresAt, createdBy: req.account.id, password: b.password ? String(b.password) : undefined });
        await orgs.addMember(orgId(req), user.id, TEMPORARY_ROLE[kind], { actorId: req.account.id });
        // Without a password from the administrator, the person sets their own through the reset mail.
        if (!b.password) tokens.requestPasswordReset(user.email).catch(() => null);
        res.status(201).json({ user: view(users.get(user.id)), role: TEMPORARY_ROLE[kind], passwordSetBy: b.password ? 'administrator' : (mailer ? 'mail' : 'nobody yet – no mail sender is configured') });
    }));
    router.post('/orgs/:orgId/temporary-accounts/:userId/extend', signedIn, json, wrap(async (req, res) => {
        member(req); orgAdmin(req);
        if (!orgs.membership(orgId(req), req.params.userId)) throw new HttpError(404, 'Account not found in this organisation');
        res.json({ user: view(await users.extendExpiry(req.params.userId, body(req).expiresAt, req.account.id)) });
    }));

    // ------------------------------------------------------ account deletion
    router.post('/me/deletion', signedIn, json, confirm, wrap(async (req, res) => {
        const owned = orgs.orgsFor(req.account.id).filter((o) => o.ownerId === req.account.id && orgs.members(o.id).length > 1);
        if (owned.length) throw new HttpError(409, `Transfer ownership first: ${owned.map((o) => o.name).join(', ')}`);
        const deletion = await users.requestDeletion(req.account.id, { coolingOffDays: policies.get('auth.deletionCoolingOffDays'), reason: body(req).reason ? str(body(req).reason, 300) : null });
        sender({ to: req.account.email, template: 'deletion-requested', subject: 'Your account is scheduled for deletion', userId: req.account.id, scheduledFor: deletion.scheduledFor }).catch(() => null);
        res.status(202).json({ deletion });
    }));
    router.delete('/me/deletion', signedIn, wrap(async (req, res) => res.json({ user: view(await users.cancelDeletion(req.account.id)) })));
    const onDelete = async (user) => {
        await sessions.revokeAll(user.id, { reason: 'account deleted' });
        for (const device of sessions.listDevices(user.id)) await sessions.revokeDevice(user.id, device.id);
        // An owner stays on record until the organisation is transferred or closed.
        for (const org of orgs.orgsFor(user.id)) { try { await orgs.removeMember(org.id, user.id, null); } catch { /* kept */ } }
    };

    // ------------------------------------------ notification profile, photo
    router.get('/me/notifications', signedIn, (req, res) => res.json(users.resolveNotifications(req.account)));
    router.put('/me/notifications', signedIn, json, wrap(async (req, res) => res.json(await users.setNotificationProfile(req.account.id, { preset: body(req).preset, overrides: body(req).overrides }))));
    router.put('/me/photo', signedIn, json, wrap(async (req, res) => res.json({ user: view(await users.setPhoto(req.account.id, body(req).photo === null ? null : String(body(req).photo || ''))) })));

    // ------------------------------------------- terms and privacy consents
    const published = (doc) => (doc ? { document: doc.document, version: doc.version, url: doc.url, summary: doc.summary, requiresAcceptance: doc.requiresAcceptance, publishedAt: doc.publishedAt } : null);
    router.get('/legal', (req, res) => res.json({ documents: Object.fromEntries(DOCUMENTS.map((d) => [d, published(records.currentVersion(d))])) }));
    router.post('/admin/legal', ...admin, json, wrap(async (req, res) => {
        const b = body(req);
        if (b.url && !/^https:\/\//.test(String(b.url))) throw new HttpError(400, 'url must start with https://');
        res.status(201).json({ document: published(await records.publishDocument({ document: str(b.document, 20), version: str(b.version, 20), url: b.url ? str(b.url, 500) : null, summary: b.summary ? str(b.summary, 1000) : null, actorId: adminId(req), requiresAcceptance: b.requiresAcceptance !== false })) });
    }));
    router.get('/me/consents', signedIn, (req, res) => res.json({ status: records.status(req.account.id), outstanding: records.outstanding(req.account.id), history: records.history(req.account.id) }));
    router.post('/me/consents', signedIn, json, wrap(async (req, res) => {
        const b = body(req);
        const entry = await records.record(req.account.id, { document: str(b.document, 20), version: b.version ? str(b.version, 20) : null, accepted: b.accepted !== false, ...meta(req), channel: 'web' });
        res.status(201).json({ entry, status: records.status(req.account.id) });
    }));

    // -------------------------------------------- identity, accreditations
    router.get('/me/credentials', signedIn, (req, res) => res.json({ ...records.profile(req.account.id), identityRecords: records.identityStatus(req.account.id), accreditationTypes: ACCREDITATION_TYPES, identityDocuments: IDENTITY_DOCUMENTS }));
    router.post('/me/identity', signedIn, json, wrap(async (req, res) => {
        const b = body(req);
        res.status(201).json({ record: await records.submitIdentity(req.account.id, { documentType: str(b.documentType, 40), documentLast4: str(b.documentLast4, 8), issuer: b.issuer ? str(b.issuer, 80) : null, expiresAt: b.expiresAt || null, evidenceRef: b.evidenceRef ? str(b.evidenceRef, 200) : null }) });
    }));
    router.post('/me/accreditations', signedIn, json, wrap(async (req, res) => {
        const b = body(req);
        res.status(201).json({ accreditation: await records.addAccreditation(req.account.id, { type: str(b.type, 60), number: str(b.number, 60), issuedAt: b.issuedAt, expiresAt: b.expiresAt, issuer: b.issuer ? str(b.issuer, 80) : null, evidenceRef: b.evidenceRef ? str(b.evidenceRef, 200) : null, classes: Array.isArray(b.classes) ? b.classes.slice(0, 20).map((c) => str(c, 60)) : [] }) });
    }));
    router.delete('/me/accreditations/:id', signedIn, wrap(async (req, res) => { await records.removeAccreditation(req.account.id, req.params.id); res.json({ ok: true }); }));
    router.get('/admin/identity', ...admin, (req, res) => {
        const status = str(req.query.status, 20) || 'pending';
        res.json({ records: records.identity.find((r) => status === 'all' || r.status === status).map((r) => ({ ...r, email: (users.get(r.userId) || {}).email || null })) });
    });
    router.post('/admin/identity/:id/decide', ...admin, json, wrap(async (req, res) => res.json({ record: await records.decideIdentity(req.params.id, { verifierId: adminId(req), outcome: str(body(req).outcome, 20), note: body(req).note ? str(body(req).note, 500) : null }) })));

    // ----------------------------------------------------- domains, branding
    const resolveTxt = options.resolveTxt || ((domain) => dns.promises.resolveTxt(domain));
    router.get('/orgs/:orgId/domains', signedIn, (req, res) => { member(req); orgAdmin(req); res.json({ domains: orgs.domains.find((d) => d.orgId === orgId(req)), inviteDomainsOnly: Boolean(policies.get('auth.inviteDomainsOnly', orgId(req))) }); });
    router.post('/orgs/:orgId/domains', signedIn, json, wrap(async (req, res) => {
        member(req); orgAdmin(req);
        const record = await orgs.addDomain(orgId(req), str(body(req).domain, 253), req.account.id);
        res.status(201).json({ domain: record, dns: { type: 'TXT', name: record.domain, value: record.token } });
    }));
    router.post('/orgs/:orgId/domains/:domain/verify', signedIn, wrap(async (req, res) => { member(req); orgAdmin(req); res.json({ domain: await orgs.verifyDomain(orgId(req), str(req.params.domain, 253).toLowerCase(), resolveTxt) }); }));
    router.get('/orgs/:orgId/branding', signedIn, (req, res) => { member(req); res.json({ branding: orgs.require(orgId(req)).branding || {} }); });
    router.put('/orgs/:orgId/branding', signedIn, json, wrap(async (req, res) => { member(req); orgAdmin(req, 'branding'); res.json({ branding: await orgs.setBranding(orgId(req), body(req), req.account.id) }); }));

    // ---------------------------------------------- delegated administration
    router.put('/orgs/:orgId/members/:userId/delegation', signedIn, json, wrap(async (req, res) => { member(req); res.json({ membership: await orgs.delegateAdmin(orgId(req), req.params.userId, { scopes: body(req).scopes, expiresAt: body(req).expiresAt || null, actorId: req.account.id }) }); }));
    router.delete('/orgs/:orgId/members/:userId/delegation', signedIn, wrap(async (req, res) => { full(req); await orgs.revokeDelegation(orgId(req), req.params.userId, req.account.id); res.json({ ok: true }); }));

    // ---------------------------------------------------- ownership transfer
    const transferView = (t) => (t ? { id: t.id, orgId: t.orgId, fromUserId: t.fromUserId, toUserId: t.toUserId, status: t.status, createdAt: t.createdAt, expiresAt: t.expiresAt } : null);
    router.get('/orgs/:orgId/transfer', signedIn, (req, res) => { member(req); res.json({ transfer: transferView(orgs.transfers.findOne((t) => t.orgId === orgId(req) && t.status === 'pending')) }); });
    router.post('/orgs/:orgId/transfer', signedIn, json, confirm, wrap(async (req, res) => {
        member(req);
        const { transfer, token } = await orgs.initiateTransfer(orgId(req), req.account.id, str(body(req).toUserId, 80), {});
        const to = users.require(transfer.toUserId);
        await sender({ to: to.email, template: 'ownership-transfer', subject: `You have been offered ownership of ${orgs.require(orgId(req)).name}`, userId: to.id, transferId: transfer.id, token, expiresAt: transfer.expiresAt });
        // The code only works for the named new owner while signed in. Without mail, the current owner hands it over in person.
        res.status(201).json({ transfer: transferView(transfer), sent: Boolean(mailer), ...(mailer ? {} : { handOverCode: token }) });
    }));
    router.post('/transfers/:id/accept', signedIn, json, wrap(async (req, res) => { const org = await orgs.acceptTransfer(req.params.id, req.account.id, str(body(req).token, 200)); res.json({ organisation: { id: org.id, name: org.name, ownerId: org.ownerId } }); }));
    router.post('/transfers/:id/cancel', signedIn, wrap(async (req, res) => res.json({ transfer: transferView(await orgs.cancelTransfer(req.params.id, req.account.id)) })));

    // -------------------------------------------------------- access reviews
    const review = (req) => { const found = records.reviews.get(req.params.reviewId); if (!found || found.orgId !== orgId(req)) throw new HttpError(404, 'Review not found'); return found; };
    router.get('/orgs/:orgId/access-reviews', signedIn, (req, res) => { member(req); orgAdmin(req); res.json({ reviews: records.listReviews(orgId(req)) }); });
    router.post('/orgs/:orgId/access-reviews', signedIn, json, wrap(async (req, res) => { member(req); res.status(201).json({ review: await records.startReview(orgId(req), { reviewerId: req.account.id, dueDays: clamp(body(req).dueDays, 1, 90, 14), scope: body(req).scope === 'elevated' ? 'elevated' : 'all' }) }); }));
    router.post('/orgs/:orgId/access-reviews/:reviewId/decisions', signedIn, json, wrap(async (req, res) => {
        member(req); review(req); const b = body(req);
        res.json({ item: await records.decide(req.params.reviewId, str(b.userId, 80), { decision: str(b.decision, 20), newRole: b.newRole ? str(b.newRole, 60) : null, note: b.note ? str(b.note, 500) : null, actorId: req.account.id }) });
    }));
    router.post('/orgs/:orgId/access-reviews/:reviewId/complete', signedIn, json, wrap(async (req, res) => { member(req); orgAdmin(req); review(req); res.json({ review: await records.completeReview(req.params.reviewId, { actorId: req.account.id, force: body(req).force === true }) }); }));

    // ------------------------------------- server roles, emergency admin key
    router.post('/admin/users/:id/role', ...admin, json, wrap(async (req, res) => {
        const role = str(body(req).role, 20);
        if (!['user', 'admin'].includes(role)) throw new HttpError(400, 'role must be user or admin');
        const user = users.require(req.params.id); const before = user.role;
        user.role = role;
        await users.users.put(user);
        await store.audit({ type: 'user.roleChanged', userId: user.id, actorId: adminId(req), before, after: role });
        await sessions.revokeAll(user.id, { reason: 'role changed', actorId: adminId(req) });
        res.json({ user: view(user) });
    }));
    router.post('/admin/break-glass', ...admin, json, wrap(async (req, res) => {
        const out = await sessions.provisionBreakGlass({ adminUserId: str(body(req).adminUserId, 80), actorId: adminId(req), ...(body(req).label ? { label: str(body(req).label, 80) } : {}) });
        const key = { ...out.key }; delete key.keyHash;
        res.status(201).json({ key, secret: out.secret });
    }));
    router.get('/admin/break-glass/audit', ...admin, (req, res) => res.json({ events: sessions.breakGlassAudit().slice(0, 200) }));
    router.post('/break-glass', json, wrap(async (req, res) => {
        const attempt = gate(req, res, 'break-glass');
        try {
            const out = await sessions.useBreakGlass(String(body(req).key || ''), { reason: str(body(req).reason, 500), ...meta(req) });
            attempt.clear();
            res.json({ token: out.token, expiresInMinutes: out.expiresInMinutes, session: { id: out.session.id } });
        } catch (error) { if (error.status === 401) attempt.fail(); throw error; }
    }));

    // ------------------------------------------ service accounts, API tokens
    const serviceAccount = (req) => { const account = apiTokens.requireAccount(req.params.id); if (account.orgId !== orgId(req)) throw new HttpError(404, 'Service account not found'); return account; };
    const apiToken = (req) => { const token = apiTokens.tokens.get(req.params.tokenId); if (!token || token.orgId !== orgId(req)) throw new HttpError(404, 'Token not found'); return token; };
    router.get('/orgs/:orgId/service-accounts', signedIn, (req, res) => { full(req); res.json({ scopes: SCOPES, accounts: apiTokens.listAccounts(orgId(req)) }); });
    router.post('/orgs/:orgId/service-accounts', signedIn, json, wrap(async (req, res) => { full(req); res.status(201).json({ account: await apiTokens.createAccount(orgId(req), { name: str(body(req).name, 80), description: body(req).description ? str(body(req).description, 300) : null, actorId: req.account.id }) }); }));
    router.post('/orgs/:orgId/service-accounts/:id/disable', signedIn, wrap(async (req, res) => { full(req); serviceAccount(req); res.json({ account: await apiTokens.disableAccount(req.params.id, req.account.id) }); }));
    router.get('/orgs/:orgId/service-accounts/:id/tokens', signedIn, (req, res) => { full(req); serviceAccount(req); res.json({ tokens: apiTokens.listTokens(req.params.id) }); });
    router.post('/orgs/:orgId/service-accounts/:id/tokens', signedIn, json, wrap(async (req, res) => {
        full(req); serviceAccount(req); const b = body(req);
        const out = await apiTokens.createToken(req.params.id, { name: str(b.name, 80) || 'token', scopes: b.scopes, expiresInDays: b.expiresInDays === undefined ? 90 : Number(b.expiresInDays), actorId: req.account.id });
        res.status(201).json({ token: out.token, secret: out.raw });
    }));
    router.get('/orgs/:orgId/api-tokens/expiring', signedIn, (req, res) => { full(req); res.json({ tokens: apiTokens.expiring(orgId(req), { days: clamp(req.query.days, 1, 365, 14) }) }); });
    router.get('/orgs/:orgId/api-tokens/:tokenId/usage', signedIn, (req, res) => { full(req); apiToken(req); res.json(apiTokens.usageHistory(req.params.tokenId, { limit: clamp(req.query.limit, 1, 200, 50) })); });
    router.post('/orgs/:orgId/api-tokens/:tokenId/rotate', signedIn, json, wrap(async (req, res) => {
        full(req); apiToken(req); const b = body(req);
        const out = await apiTokens.rotateToken(req.params.tokenId, { actorId: req.account.id, graceMinutes: clamp(b.graceMinutes, 0, 1440, 60), expiresInDays: b.expiresInDays === undefined ? 90 : Number(b.expiresInDays) });
        res.status(201).json({ token: out.token, secret: out.raw });
    }));
    router.delete('/orgs/:orgId/api-tokens/:tokenId', signedIn, wrap(async (req, res) => { full(req); apiToken(req); res.json({ token: await apiTokens.revokeToken(req.params.tokenId, { actorId: req.account.id, reason: 'revoked by administrator' }) }); }));

    /** A request signed with an API token (`Authorization: Bearer sf_…`). Every use is written to the token's history. */
    const service = (scope) => wrap(async (req, res, next) => {
        const header = req.get('Authorization') || '';
        const principal = await apiTokens.authenticate(header.startsWith('Bearer ') ? header.slice(7).trim() : '');
        res.on('finish', () => { apiTokens.recordUsage(principal.tokenId, { method: req.method, path: String(req.originalUrl || '').split('?')[0], status: res.statusCode, ip: req.ip || null }).catch(() => null); });
        if (scope) apiTokens.requireScope(principal, scope);
        req.service = principal;
        next();
    });
    router.get('/service/whoami', service(null), (req, res) => {
        const token = apiTokens.tokens.get(req.service.tokenId);
        res.json({ serviceAccount: { id: req.service.serviceAccountId, name: req.service.name }, orgId: req.service.orgId, scopes: req.service.scopes, expiresAt: token.expiresAt });
    });

    // ------------------------------------------ directory provisioning (SCIM)
    const scim = express.Router({ mergeParams: true });
    const scimJson = express.json({ limit: '200kb', type: ['application/json', 'application/scim+json'] });
    const actor = (req) => `svc:${req.service.serviceAccountId}`;
    scim.use(service('scim'), (req, res, next) => {
        if (req.service.orgId !== orgId(req)) return next(new ScimError(404, 'Organisation not found'));
        res.type('application/scim+json');
        return next();
    });
    scim.get('/ServiceProviderConfig', (req, res) => res.json(provisioning.serviceProviderConfig()));
    scim.get('/Users', (req, res) => res.json(provisioning.scimList(orgId(req), { filter: req.query.filter ? str(req.query.filter, 300) : null, startIndex: req.query.startIndex, count: req.query.count })));
    scim.post('/Users', scimJson, wrap(async (req, res) => res.status(201).json(await provisioning.scimCreate(orgId(req), body(req), actor(req)))));
    scim.get('/Users/:id', (req, res) => res.json(provisioning.scimGet(orgId(req), req.params.id)));
    scim.put('/Users/:id', scimJson, wrap(async (req, res) => res.json(await provisioning.scimReplace(orgId(req), req.params.id, body(req), actor(req)))));
    scim.patch('/Users/:id', scimJson, wrap(async (req, res) => res.json(await provisioning.scimPatch(orgId(req), req.params.id, body(req), actor(req)))));
    scim.delete('/Users/:id', wrap(async (req, res) => { await provisioning.scimDelete(orgId(req), req.params.id, actor(req)); res.status(204).end(); }));
    // eslint-disable-next-line no-unused-vars
    scim.use((error, req, res, next) => {
        const status = error.status && error.status >= 400 && error.status < 600 ? error.status : (error.type === 'entity.parse.failed' ? 400 : 500);
        res.status(status).type('application/scim+json').json(error.scim || { schemas: [SCIM_ERROR], status: String(status), detail: status >= 500 ? 'Internal error' : error.message });
    });
    router.use('/scim/v2/:orgId', scim);

    // -------------------------------------------------------- single sign-on
    const configured = (client, name) => { if (!client) throw new HttpError(404, `${name} sign-in is not configured on this server`); return client; };
    const ssoOrg = () => {
        const org = sso.org ? (orgs.orgs.get(sso.org) || orgs.orgs.findOne((o) => o.slug === sso.org)) : null;
        if (!org) throw new HttpError(503, 'Single sign-on has no organisation to sign people in to (SSO_ORG)');
        return org;
    };
    /** A verified identity from the provider becomes an account, a membership and a session. */
    const federated = async (req, identity, source) => {
        const email = String(identity.email || '').trim().toLowerCase();
        if (!email) throw new HttpError(403, 'The identity provider did not release an email address');
        const org = ssoOrg();
        const { user, created } = await provisioning.provisionFromIdentity(org.id, { ...identity, email }, { source });
        const { session, token } = await sessions.create(user, { ...meta(req), orgId: org.id, method: source, mfa: false });
        await sessions.recordLogin({ userId: user.id, email: user.email, ...meta(req), success: true, method: source });
        return { user: view(user), token, created, session: { id: session.id, orgId: session.orgId } };
    };
    router.get('/sso', (req, res) => { let organisation = null; try { organisation = ssoOrg().name; } catch { organisation = null; } res.json({ oidc: Boolean(oidc), saml: Boolean(saml), organisation }); });
    router.get('/sso/oidc/start', wrap(async (req, res) => {
        configured(oidc, 'OpenID Connect'); ssoOrg();
        const { url } = await oidc.createAuthorizationUrl({ loginHint: req.query.login_hint ? str(req.query.login_hint, 254) : null });
        if (req.query.json) return res.json({ url });
        return res.redirect(302, url);
    }));
    router.get('/sso/oidc/callback', wrap(async (req, res) => {
        configured(oidc, 'OpenID Connect');
        const q = req.query;
        const out = await oidc.handleCallback({ code: q.code ? str(q.code, 2000) : null, state: q.state ? str(q.state, 200) : null, error: q.error ? str(q.error, 100) : null, error_description: q.error_description ? str(q.error_description, 300) : null });
        const profile = OidcClient.profileFrom(out.claims);
        if (!profile.emailVerified) throw new HttpError(403, 'The identity provider has not verified this email address');
        res.json(await federated(req, { email: profile.email, name: profile.name, subject: profile.subject, groups: profile.groups || [] }, 'oidc'));
    }));
    router.get('/sso/saml/metadata', (req, res) => { configured(saml, 'SAML'); res.type('application/samlmetadata+xml').send(saml.metadata()); });
    router.get('/sso/saml/login', wrap(async (req, res) => {
        configured(saml, 'SAML'); ssoOrg();
        const login = await saml.createLoginRequest({});
        if (req.query.json) return res.json({ url: login.url, binding: login.binding, form: login.form, redirect: login.redirect });
        return res.redirect(302, login.redirect);
    }));
    router.post('/sso/saml/acs', express.urlencoded({ extended: false, limit: '600kb' }), wrap(async (req, res) => {
        configured(saml, 'SAML');
        const b = body(req);
        const assertion = await saml.consumeResponse(String(b.SAMLResponse || ''), { relayState: b.RelayState ? str(b.RelayState, 200) : null });
        const name = assertion.name || [assertion.firstName, assertion.lastName].filter(Boolean).join(' ') || null;
        res.json(await federated(req, { email: assertion.email || null, name, groups: assertion.groups || [], nameId: assertion.nameId }, 'saml'));
    }));

    /** The housekeeping these routes add to the area's maintenance run. */
    const maintenance = async () => {
        const deleted = await users.processDeletions({ onDelete });
        const reminders = await records.sendExpiryReminders({});
        if (saml) await saml.expireRequests();
        let expiring = 0;
        for (const org of orgs.orgs.all()) expiring += apiTokens.expiring(org.id, { days: 14 }).length;
        return { accountsDeleted: deleted.length, accreditationReminders: reminders.length, apiTokensExpiringSoon: expiring };
    };
    const status = () => ({ passkeys: Boolean(policies.get('auth.passkeys')), sso: Boolean(oidc || saml), oidc: Boolean(oidc), saml: Boolean(saml) });
    return { maintenance, status, service };
}

module.exports = { create, attach, ssoFromEnv, passkeyConfig };
