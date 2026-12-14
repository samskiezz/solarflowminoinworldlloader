'use strict';

require('./helpers');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const config = require('../src/config');
const SecurityService = require('../src/security/SecurityService');
const { AccountsStore } = require('../src/accounts/store');
const { PolicyService } = require('../src/accounts/policies');
const { UserService } = require('../src/accounts/users');
const { OrgService } = require('../src/accounts/orgs');
const { SessionService } = require('../src/accounts/sessions');
const { ApiTokenService } = require('../src/accounts/apiTokens');
const { ProvisioningService } = require('../src/accounts/provisioning');

const MIN = 60000; const DAY = 86400000;
const UA_MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_3) Safari/605.1.15';
const UA_PHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_2) Mobile/15E148';

async function harness() {
    let now = Date.parse('2026-03-01T09:00:00Z');
    const store = new AccountsStore(null, { clock: () => now });
    const policies = new PolicyService(store);
    const users = new UserService(store, { bcryptRounds: 4 });
    const orgs = new OrgService(store, users);
    const sent = [];
    const sender = async (m) => { sent.push(m); };
    const sessions = new SessionService(store, { users, orgs, policies, config, sender });
    const apiTokens = new ApiTokenService(store, { users, orgs });
    const provisioning = new ProvisioningService(store, { users, orgs, policies, sessions });
    await store.init();
    const security = new SecurityService();
    const owner = await users.create({ email: 'owner@example.com', password: 'password1', role: 'admin', name: 'Olive' });
    const org = await orgs.create({ name: 'Session Co', ownerId: owner.id });
    return { store, policies, users, orgs, sessions, apiTokens, provisioning, security, sent, owner, org, clock: () => now, advance: (ms) => { now += ms; } };
}

test('accounts.sessions.lifecycle issues JWTs bound to session records, times out idle sessions and revokes remotely', async () => {
    const h = await harness();
    const { session, token } = await h.sessions.create(h.owner, { ip: '203.0.113.5', userAgent: UA_MAC });
    const claims = h.security.validateJWT(token);
    assert.equal(claims.sid, session.id);
    assert.equal(claims.orgId, h.org.id);
    assert.equal((await h.sessions.validate(claims)).user.id, h.owner.id);
    // Idle timeout follows the policy (default 60 minutes).
    h.advance(61 * MIN);
    await assert.rejects(h.sessions.validate(claims), /timed out/);
    assert.equal(h.sessions.list(h.owner.id).length, 0);
    const second = await h.sessions.create(h.owner, { ip: '203.0.113.5', userAgent: UA_PHONE });
    assert.equal(h.sessions.list(h.owner.id).length, 1);
    await h.policies.set('session.timeoutMinutes', 5, h.org.id);
    await h.sessions.validate(h.security.validateJWT(second.token));
    h.advance(6 * MIN);
    await assert.rejects(h.sessions.validate(h.security.validateJWT(second.token)), /timed out/);
    // Remote revocation of everything except the current session.
    const a = await h.sessions.create(h.owner, { userAgent: UA_MAC });
    const b = await h.sessions.create(h.owner, { userAgent: UA_PHONE });
    assert.deepEqual(await h.sessions.revokeAll(h.owner.id, { except: a.session.id, reason: 'lost phone' }), [b.session.id]);
    await assert.rejects(h.sessions.validate(h.security.validateJWT(b.token)), /revoked \(lost phone\)/);
    await h.sessions.validate(h.security.validateJWT(a.token));
    // Absolute lifetime.
    h.advance(8 * DAY);
    await assert.rejects(h.sessions.validate(h.security.validateJWT(a.token)), /expired/);
    assert.equal(await h.sessions.pruneSessions({ olderThanDays: 1 }), 3, 'the session revoked just now is kept');
    // Suspended accounts cannot create or keep sessions.
    await h.users.suspend(h.owner.id, 'test');
    await assert.rejects(h.sessions.create(h.users.get(h.owner.id)), /suspended/);
});

test('accounts.sessions.loginHistory flags new devices, new networks and logins after failures and alerts the user', async () => {
    const h = await harness();
    const login = (opts) => h.sessions.recordLogin({ userId: h.owner.id, success: true, ...opts });
    const first = await login({ ip: '203.0.113.5', userAgent: UA_MAC });
    assert.deepEqual(first.flags, []);
    const sameDeviceNewVersion = await login({ ip: '203.0.113.9', userAgent: UA_MAC.replace('14_3', '14_4') });
    assert.deepEqual(sameDeviceNewVersion.flags, []);
    const newDevice = await login({ ip: '198.51.100.7', userAgent: UA_PHONE });
    assert.deepEqual(newDevice.flags, ['new-device', 'new-network']);
    assert.equal(h.sent.at(-1).template, 'suspicious-login');
    for (let i = 0; i < 3; i++) await h.sessions.recordLogin({ userId: h.owner.id, email: 'owner@example.com', success: false, ip: '203.0.113.5', userAgent: UA_MAC, reason: 'bad password' });
    const afterFailures = await login({ ip: '203.0.113.5', userAgent: UA_MAC });
    assert.deepEqual(afterFailures.flags, ['after-failures']);
    const dash = h.sessions.dashboard(h.owner.id);
    assert.equal(dash.total, 7);
    assert.equal(dash.failures, 3);
    assert.equal(dash.suspicious, 2);
    assert.equal(Object.keys(dash.devices).length, 2);
    assert.equal(dash.lastSuccess.ip, '203.0.113.5');
    assert.equal(h.sessions.history(h.owner.id, { limit: 2 }).length, 2);
});

test('accounts.sessions.trustedDevices skip MFA until they expire or are revoked, taking their sessions with them', async () => {
    const h = await harness();
    const { device, token } = await h.sessions.trustDevice(h.owner.id, { userAgent: UA_MAC, name: 'Office iMac' });
    assert.ok(await h.sessions.checkDevice(h.owner.id, token, UA_MAC));
    assert.equal(await h.sessions.checkDevice(h.owner.id, token, UA_PHONE), null, 'a different browser cannot reuse the trust token');
    assert.equal(await h.sessions.checkDevice(h.owner.id, 'nope'), null);
    const s = await h.sessions.create(h.owner, { userAgent: UA_MAC, deviceId: device.id, mfa: false });
    await h.sessions.revokeDevice(h.owner.id, device.id);
    assert.equal(await h.sessions.checkDevice(h.owner.id, token, UA_MAC), null);
    assert.equal(h.sessions.sessions.get(s.session.id).revokedReason, 'device untrusted');
    assert.equal(h.sessions.listDevices(h.owner.id).length, 0);
    const again = await h.sessions.trustDevice(h.owner.id, { userAgent: UA_MAC });
    h.advance(31 * DAY);
    assert.equal(await h.sessions.checkDevice(h.owner.id, again.token, UA_MAC), null);
    assert.equal(h.sessions.listDevices(h.owner.id)[0].expired, true);
    assert.equal(h.sessions.listDevices(h.owner.id)[0].tokenHash, undefined);
});

test('accounts.sessions.switchOrg re-issues the token with the new organisation claim for members only', async () => {
    const h = await harness();
    const other = await h.orgs.create({ name: 'Second Co', ownerId: h.owner.id, slug: 'second' });
    const outsider = await h.users.create({ email: 'out@example.com', password: 'password1' });
    const stranger = await h.orgs.create({ name: 'Stranger Co', ownerId: outsider.id });
    const { token } = await h.sessions.create(h.owner, { orgId: h.org.id });
    const switched = await h.sessions.switchOrg(h.security.validateJWT(token), other.id);
    assert.equal(h.security.validateJWT(switched.token).orgId, other.id);
    assert.equal(switched.org.name, 'Second Co');
    await assert.rejects(h.sessions.switchOrg(h.security.validateJWT(switched.token), stranger.id), /Not a member/);
    await assert.rejects(h.sessions.create(h.owner, { orgId: stranger.id }), /Not a member/);
});

test('accounts.sessions.breakGlass single-use emergency key creates an audited short-lived admin session and alerts owners', async () => {
    const h = await harness();
    const user = await h.users.create({ email: 'u@example.com', password: 'password1' });
    await assert.rejects(h.sessions.provisionBreakGlass({ adminUserId: user.id, actorId: h.owner.id }), /admin accounts only/);
    const { secret } = await h.sessions.provisionBreakGlass({ adminUserId: h.owner.id, actorId: h.owner.id });
    assert.match(secret, /^bg_/);
    await h.users.suspend(h.owner.id, 'locked out by mistake');
    await assert.rejects(h.sessions.useBreakGlass(secret, { reason: 'short' }), /at least 10/);
    await assert.rejects(h.sessions.useBreakGlass('bg_wrong', { reason: 'production outage, admin locked out' }), /Invalid/);
    const result = await h.sessions.useBreakGlass(secret, { reason: 'production outage, admin locked out', ip: '203.0.113.1', userAgent: UA_MAC });
    const claims = h.security.validateJWT(result.token);
    assert.equal(claims.breakGlass, true);
    assert.equal(h.users.get(h.owner.id).status, 'active');
    await assert.rejects(h.sessions.useBreakGlass(secret, { reason: 'trying the key again later' }), /already used/);
    assert.equal(h.sent.filter((m) => m.template === 'break-glass-used').length, 1);
    const audit = h.sessions.breakGlassAudit().map((a) => a.type);
    assert.deepEqual(audit.sort(), ['breakGlass.provisioned', 'breakGlass.rejected', 'breakGlass.rejected', 'breakGlass.used']);
    h.advance(61 * MIN);
    await assert.rejects(h.sessions.validate(claims), /Break-glass session expired/);
});

test('accounts.apiTokens scopes, expiry, rotation, revocation and usage history', async () => {
    const h = await harness();
    const account = await h.apiTokens.createAccount(h.org.id, { name: 'Monitoring bot', actorId: h.owner.id });
    await assert.rejects(h.apiTokens.createToken(account.id, { scopes: ['nope'], actorId: h.owner.id }), /Unknown scope/);
    await assert.rejects(h.apiTokens.createToken(account.id, { scopes: ['jobs:read'], expiresInDays: 0, actorId: h.owner.id }), /1-730/);
    const { token, raw } = await h.apiTokens.createToken(account.id, { name: 'prod', scopes: ['jobs:write', 'telemetry:write'], expiresInDays: 30, actorId: h.owner.id });
    assert.match(raw, /^sf_/);
    assert.equal(token.hash, undefined);
    const principal = await h.apiTokens.authenticate(raw);
    assert.equal(principal.orgId, h.org.id);
    assert.equal(h.apiTokens.hasScope(principal, 'jobs:read'), true, 'write implies read');
    assert.equal(h.apiTokens.hasScope(principal, 'customers:read'), false);
    assert.throws(() => h.apiTokens.requireScope(principal, 'scim'), /lacks the scim scope/);
    await h.apiTokens.recordUsage(token.id, { method: 'GET', path: '/api/v1/jobs', status: 200, ip: '203.0.113.5' });
    await h.apiTokens.recordUsage(token.id, { method: 'POST', path: '/api/v1/telemetry', status: 202, ip: '203.0.113.5' });
    const usage = h.apiTokens.usageHistory(token.id);
    assert.equal(usage.uses, 2);
    assert.equal(usage.recent[0].path, '/api/v1/telemetry');
    assert.deepEqual(Object.values(usage.byDay), [2]);
    await assert.rejects(h.apiTokens.authenticate('sf_bogus'), /Unknown/);
    await assert.rejects(h.apiTokens.authenticate('Bearer x'), /Not an API token/);
    h.advance(20 * DAY);
    assert.equal(h.apiTokens.expiring(h.org.id, { days: 14 }).length, 1);
    const rotated = await h.apiTokens.rotateToken(token.id, { actorId: h.owner.id, graceMinutes: 30 });
    await h.apiTokens.authenticate(raw);
    h.advance(31 * MIN);
    await assert.rejects(h.apiTokens.authenticate(raw), /expired/);
    assert.equal((await h.apiTokens.authenticate(rotated.raw)).tokenId, rotated.token.id);
    await h.apiTokens.revokeToken(rotated.token.id, { actorId: h.owner.id });
    await assert.rejects(h.apiTokens.authenticate(rotated.raw), /revoked/);
    const another = await h.apiTokens.createToken(account.id, { scopes: ['scim'], actorId: h.owner.id });
    await h.apiTokens.disableAccount(account.id, h.owner.id);
    await assert.rejects(h.apiTokens.authenticate(another.raw), /revoked|disabled/);
    assert.equal(h.apiTokens.listAccounts(h.org.id)[0].tokens, 0);
});

test('accounts.provisioning.scim creates, lists with filters, patches active=false to deprovision and reactivates', async () => {
    const h = await harness();
    await assert.rejects(h.provisioning.scimCreate(h.org.id, { userName: 'x@example.com' }), /disabled/);
    await h.policies.set('org.autoProvision', true, h.org.id);
    const created = await h.provisioning.scimCreate(h.org.id, { schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'], userName: 'Ann@Sunny.example', externalId: 'okta-1', name: { givenName: 'Ann', familyName: 'Nguyen' }, emails: [{ value: 'ann@sunny.example', primary: true }], groups: [{ value: 'installers' }] });
    assert.equal(created.userName, 'ann@sunny.example');
    assert.equal(created.active, true);
    assert.equal(created.roles[0].value, 'member');
    assert.equal(created.name.givenName, 'Ann');
    await assert.rejects(h.provisioning.scimCreate(h.org.id, { userName: 'ann@sunny.example' }), /already exists/);
    const list = h.provisioning.scimList(h.org.id, { filter: 'userName eq "ann@sunny.example"' });
    assert.equal(list.totalResults, 1);
    assert.equal(list.schemas[0], 'urn:ietf:params:scim:api:messages:2.0:ListResponse');
    assert.equal(h.provisioning.scimList(h.org.id, { filter: 'externalId eq "okta-1"' }).totalResults, 1);
    assert.throws(() => h.provisioning.scimList(h.org.id, { filter: 'title co "x"' }), /Only/);
    const { token } = await h.sessions.create(h.users.get(created.id));
    const patched = await h.provisioning.scimPatch(h.org.id, created.id, { schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'], Operations: [{ op: 'Replace', path: 'active', value: false }] });
    assert.equal(patched.active, false);
    assert.equal(h.users.get(created.id).status, 'suspended');
    assert.equal(h.orgs.membership(h.org.id, created.id), null);
    await assert.rejects(h.sessions.validate(h.security.validateJWT(token)), /revoked/);
    assert.equal(h.provisioning.scimList(h.org.id, { filter: 'active eq false' }).totalResults, 1);
    const back = await h.provisioning.scimReplace(h.org.id, created.id, { userName: 'ann@sunny.example', active: true, displayName: 'Ann N.' });
    assert.equal(back.active, true);
    assert.equal(h.users.get(created.id).status, 'active');
    assert.equal(back.displayName, 'Ann N.');
    await assert.rejects(h.provisioning.scimReplace(h.org.id, created.id, { userName: 'other@sunny.example' }), /cannot be changed/);
    await assert.rejects(h.provisioning.scimDelete(h.org.id, h.owner.id), /not found/);
    assert.equal(await h.provisioning.scimDelete(h.org.id, created.id), true);
    assert.equal(h.provisioning.scimGet(h.org.id, created.id).active, false);
    assert.equal(h.provisioning.serviceProviderConfig().patch.supported, true);
});

test('accounts.provisioning.jit links SSO identities, maps groups to roles and enforces verified domains', async () => {
    const h = await harness();
    await h.policies.set('org.autoProvision', true, h.org.id);
    const org = h.orgs.orgs.get(h.org.id); org.settings.groupRoles = { admins: 'admin', installers: 'installer' }; await h.orgs.orgs.put(org);
    const claim = await h.orgs.addDomain(h.org.id, 'sunny.example', h.owner.id);
    await h.orgs.verifyDomain(h.org.id, 'sunny.example', async () => [[claim.token]]);
    await assert.rejects(h.provisioning.provisionFromIdentity(h.org.id, { email: 'eve@evil.example', groups: [] }, { source: 'oidc' }), /not a verified domain/);
    const first = await h.provisioning.provisionFromIdentity(h.org.id, { email: 'bob@sunny.example', name: 'Bob', groups: ['installers'], subject: 'sub-1' }, { source: 'oidc' });
    assert.equal(first.created, true);
    assert.equal(h.orgs.membership(h.org.id, first.user.id).role, 'installer');
    const again = await h.provisioning.provisionFromIdentity(h.org.id, { email: 'bob@sunny.example', groups: ['admins'] }, { source: 'saml' });
    assert.equal(again.created, false);
    assert.equal(h.orgs.membership(h.org.id, first.user.id).role, 'installer', 'existing membership roles are not silently escalated');
    await h.policies.set('org.autoProvision', false, h.org.id);
    await assert.rejects(h.provisioning.provisionFromIdentity(h.org.id, { email: 'new@sunny.example' }, { source: 'oidc' }), /disabled/);
    const existing = await h.provisioning.provisionFromIdentity(h.org.id, { email: 'bob@sunny.example' }, { source: 'oidc' });
    assert.equal(existing.user.email, 'bob@sunny.example');
});
