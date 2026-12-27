'use strict';

// The second half of the accounts HTTP surface, each feature driven through the mounted routes:
// passkeys, trusted devices, organisation switching, roles, temporary accounts, deletion, notification
// profiles, consents, identity records, domains, delegation, ownership transfer, access reviews, the
// emergency key, API tokens, SCIM and single sign-on against local stand-in identity providers.
const { tempDir } = require('./helpers');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const express = require('express');
const http = require('http');
const jwt = require('jsonwebtoken');
const config = require('../src/config');
const StateStore = require('../src/data/StateStore');
const { totp } = require('../src/accounts/totp');
const { ssoFromEnv } = require('../src/accounts/routesMore');
const { authenticator, fakeIssuer, selfSignedCert, signElement, buildResponse } = require('./support/identity');

const RP_ID = 'app.solarflow.test'; const ORIGIN = 'https://app.solarflow.test';
const SAML = { entityId: 'https://app.solarflow.test/saml', acsUrl: 'https://app.solarflow.test/api/v1/accounts/sso/saml/acs', idpEntityId: 'https://idp.example/metadata' };
const DAY = 86400000;
let offset = 0; const now = () => Date.now() + offset; const advance = (ms) => { offset += ms; };
const mail = []; const txt = {};
const quiet = { info() {}, warn() {}, error() {} };
const adminToken = () => jwt.sign({ userId: 1, email: 'root@example.test', role: 'admin' }, config.auth.jwtSecret, { issuer: config.auth.jwtIssuer, expiresIn: '1h' });
const lastMail = (template, to) => [...mail].reverse().find((m) => m.template === template && (!to || m.to === to));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** One mounted accounts area on its own port and its own data folder. */
async function mounted(options = {}) {
    const S = StateStore.StateStore || StateStore;
    const store = await new S(tempDir('accounts-more-')).init();
    const app = express();
    const security = new (require('../src/security/SecurityService'))();
    const area = require('../src/accounts/routes').mount(app, { security, config, logger: quiet, store }, { bcryptRounds: 4, clock: now, mailer: async (m) => { mail.push(m); return { sent: true }; }, ...options });
    app.use((req, res) => res.status(404).json({ error: 'Not found' }));
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    await area.ready;
    const base = `http://127.0.0.1:${server.address().port}/api/v1/accounts`;
    const api = async (method, url, { body, token, headers = {}, form } = {}) => {
        const res = await fetch(base + url, {
            method, redirect: 'manual',
            headers: { 'user-agent': 'SolarFlowTest/1.0 (Linux)', ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}), ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}), ...headers },
            body: body ? JSON.stringify(body) : (form ? new URLSearchParams(form).toString() : undefined)
        });
        const text = await res.text(); let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
        return { status: res.status, json, text, headers: res.headers };
    };
    return { area, api, base, close: () => { area.stop(); return new Promise((resolve) => server.close(resolve)); } };
}

let site; let api; let area; let idp; let samlKey;
const people = {};
/** Registers once, then signs in afresh so a test never depends on an earlier test's session. */
async function person(name, extra = {}) {
    const email = `${name}@example.test`; const password = `${name} pass phrase`;
    if (!people[name]) {
        const r = await api('POST', '/register', { body: { email, password, name: name[0].toUpperCase() + name.slice(1) } });
        assert.equal(r.status, 201, r.text);
        people[name] = { id: r.json.user.id, email, password };
    }
    const r = await api('POST', '/login', { body: { email, password, ...extra } });
    assert.equal(r.status, 200, r.text);
    return { ...people[name], token: r.json.token };
}
async function organisation(owner, name, slug) {
    const r = await api('POST', '/orgs', { token: owner.token, body: { name, ...(slug ? { slug } : {}) } });
    assert.equal(r.status, 201, r.text);
    return r.json.organisation.id;
}
const join = (orgId, user, role = 'member') => area.orgs.addMember(orgId, user.id, role, {});

before(async () => {
    idp = await fakeIssuer({ clock: now });
    samlKey = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    site = await mounted({
        rpId: RP_ID, origins: [ORIGIN], resolveTxt: async (domain) => txt[domain] || [],
        sso: {
            org: 'sso-co',
            oidc: { issuer: idp.issuer, clientId: idp.clientId, clientSecret: idp.clientSecret, redirectUri: 'https://app.solarflow.test/api/v1/accounts/sso/oidc/callback' },
            saml: { entityId: SAML.entityId, acsUrl: SAML.acsUrl, idp: { entityId: SAML.idpEntityId, ssoUrl: 'https://idp.example/sso', certificate: selfSignedCert(samlKey.privateKey, samlKey.publicKey) } }
        }
    });
    ({ api, area } = site);
});
after(async () => { await site.close(); await idp.close(); });

test('accounts.routes.passkeys register on a signed-in account, sign in with the passkey, refuse a replay, remove with the password', async () => {
    const pat = await person('pat');
    const key = authenticator({ rpId: RP_ID, origin: ORIGIN });
    assert.deepEqual((await api('GET', '/passkeys', { token: pat.token })).json.passkeys, []);
    const options = await api('POST', '/passkeys/register/options', { token: pat.token });
    assert.equal(options.json.rp.id, RP_ID);
    const saved = await api('POST', '/passkeys/register/verify', { token: pat.token, body: { credential: key.register(options.json.challenge), name: 'Laptop' } });
    assert.equal(saved.status, 201, saved.text);
    assert.equal(saved.json.passkey.name, 'Laptop');
    assert.ok(!saved.text.includes('publicKey'), 'the stored key is never returned');
    // The same answer for an unknown address and for an account without a passkey.
    const unknown = await api('POST', '/passkeys/login/options', { body: { email: 'nobody@example.test' } });
    const none = await api('POST', '/passkeys/login/options', { body: { email: (await person('quinn')).email } });
    assert.equal(unknown.status, 400); assert.equal(unknown.text, none.text);
    const challenge = await api('POST', '/passkeys/login/options', { body: { email: pat.email } });
    assert.equal(challenge.status, 200, challenge.text);
    const assertion = key.assert(challenge.json.challenge);
    const signedIn = await api('POST', '/passkeys/login/verify', { body: { email: pat.email, assertion } });
    assert.equal(signedIn.status, 200, signedIn.text);
    const me = await api('GET', '/me', { token: signedIn.json.token });
    assert.equal(me.json.user.email, pat.email);
    assert.equal(me.json.session.method, 'passkey');
    assert.equal(me.json.session.mfa, true, 'a passkey with user verification counts as two factors');
    assert.equal((await api('POST', '/passkeys/login/verify', { body: { email: pat.email, assertion } })).status, 401, 'a challenge works once');
    assert.equal((await api('GET', '/login-history', { token: pat.token })).json.history.some((h) => h.method === 'passkey' && h.success), true);
    assert.equal((await api('POST', `/passkeys/${key.id}/remove`, { token: pat.token, body: {} })).status, 401);
    assert.equal((await api('POST', `/passkeys/${key.id}/remove`, { token: pat.token, body: { password: pat.password } })).status, 200);
    assert.equal((await api('GET', '/passkeys', { token: pat.token })).json.passkeys.length, 0);
    assert.equal((await api('GET', '/status')).json.policies.passkeys, true);
});

test('accounts.routes.trustedDevices a trusted device stands in for the second factor until it is revoked', async () => {
    const tess = await person('tess');
    assert.equal((await api('POST', '/devices/trust', { token: tess.token, body: {} })).status, 403, 'a password-only session cannot trust a device');
    const enrol = await api('POST', '/mfa/totp/enrol', { token: tess.token });
    assert.equal((await api('POST', '/mfa/totp/confirm', { token: tess.token, body: { code: totp(enrol.json.secret, { time: now() }) } })).status, 200);
    advance(31000);
    const withoutCode = await api('POST', '/login', { body: { email: tess.email, password: tess.password } });
    assert.equal(withoutCode.status, 401); assert.equal(withoutCode.json.mfaRequired, true);
    const strong = await api('POST', '/login', { body: { email: tess.email, password: tess.password, code: totp(enrol.json.secret, { time: now() }) } });
    assert.equal(strong.status, 200, strong.text);
    const trust = await api('POST', '/devices/trust', { token: strong.json.token, body: { name: 'Site tablet' } });
    assert.equal(trust.status, 201, trust.text);
    assert.ok(trust.json.deviceToken && !('tokenHash' in trust.json.device));
    const remembered = await api('POST', '/login', { body: { email: tess.email, password: tess.password, deviceToken: trust.json.deviceToken } });
    assert.equal(remembered.status, 200, remembered.text);
    assert.equal((await api('GET', '/me', { token: remembered.json.token })).json.session.method, 'password+device');
    const elsewhere = await api('POST', '/login', { body: { email: tess.email, password: tess.password, deviceToken: trust.json.deviceToken }, headers: { 'user-agent': 'Mozilla/5.0 (iPhone) Safari' } });
    assert.equal(elsewhere.status, 401, 'the token only works from the device that was trusted');
    const devices = await api('GET', '/devices', { token: remembered.json.token });
    assert.equal(devices.json.devices.length, 1);
    assert.equal((await api('DELETE', `/devices/${devices.json.devices[0].id}`, { token: strong.json.token })).status, 200);
    assert.equal((await api('POST', '/login', { body: { email: tess.email, password: tess.password, deviceToken: trust.json.deviceToken } })).status, 401);
    assert.equal((await api('GET', '/me', { token: remembered.json.token })).status, 401, 'sessions started from the device end with it');
});

test('accounts.routes.switchOrg re-issues the token for another organisation and refuses one the person is not in', async () => {
    const ann = await person('ann'); const bob = await person('bob');
    const first = await organisation(ann, 'Sunworks'); const second = await organisation(ann, 'Sunworks North');
    const switched = await api('POST', '/session/switch-org', { token: ann.token, body: { orgId: second } });
    assert.equal(switched.status, 200, switched.text);
    assert.equal(switched.json.organisation.name, 'Sunworks North');
    assert.equal((await api('GET', '/me', { token: switched.json.token })).json.session.orgId, second);
    assert.equal(jwt.decode(switched.json.token).orgId, second);
    assert.equal((await api('POST', '/session/switch-org', { token: bob.token, body: { orgId: first } })).status, 403);
    people.ann.orgId = first;
});

test('accounts.routes.roles custom roles, project grants and the permission check', async () => {
    const ann = await person('ann'); const bob = await person('bob'); const orgId = people.ann.orgId;
    await join(orgId, bob);
    assert.equal((await api('POST', `/orgs/${orgId}/roles`, { token: bob.token, body: { name: 'Site Lead', permissions: ['jobs:complete'] } })).status, 403);
    const role = await api('POST', `/orgs/${orgId}/roles`, { token: ann.token, body: { name: 'Site Lead', basedOn: 'member', permissions: ['jobs:complete'], fields: { 'jobs.margin': 'hidden' } } });
    assert.equal(role.status, 201, role.text);
    assert.equal(role.json.role.key, 'site_lead');
    assert.equal((await api('POST', `/orgs/${orgId}/roles`, { token: ann.token, body: { name: 'owner', permissions: [] } })).status, 400, 'built-in names are reserved');
    const grant = await api('PUT', `/orgs/${orgId}/members/${bob.id}/projects/job-1042`, { token: ann.token, body: { role: 'site_lead' } });
    assert.equal(grant.status, 200, grant.text);
    const onProject = await api('POST', `/orgs/${orgId}/permissions/check`, { token: bob.token, body: { actions: ['jobs:complete', 'jobs:read', 'billing:read'], projectId: 'job-1042' } });
    assert.deepEqual(onProject.json.matrix, { 'jobs:complete': true, 'jobs:read': true, 'billing:read': false });
    const elsewhere = await api('POST', `/orgs/${orgId}/permissions/check`, { token: bob.token, body: { actions: ['jobs:complete'] } });
    assert.equal(elsewhere.json.matrix['jobs:complete'], false, 'the grant applies to that project only');
    assert.equal((await api('POST', `/orgs/${orgId}/permissions/check`, { token: bob.token, body: { userId: ann.id, actions: ['jobs:read'] } })).status, 403, 'only an administrator checks someone else');
    assert.equal((await api('PUT', `/orgs/${orgId}/roles/site_lead`, { token: ann.token, body: { permissions: ['jobs:read'] } })).json.role.permissions.includes('jobs:complete'), false);
    assert.equal((await api('DELETE', `/orgs/${orgId}/members/${bob.id}/projects/job-1042`, { token: ann.token })).status, 200);
    const history = await api('GET', `/orgs/${orgId}/permission-history`, { token: ann.token });
    assert.ok(history.json.history.some((h) => h.change === 'role.created') && history.json.history.some((h) => h.change === 'project.granted'));
    assert.equal((await api('GET', `/orgs/${orgId}/permission-history`, { token: bob.token })).status, 403);
});

test('accounts.routes.temporary contractor, guest and auditor accounts need an expiry, and an auditor cannot change anything', async () => {
    const ann = await person('ann'); const orgId = people.ann.orgId;
    const until = new Date(now() + 7 * DAY).toISOString();
    assert.equal((await api('POST', `/orgs/${orgId}/temporary-accounts`, { token: ann.token, body: { kind: 'guest', email: 'guest@example.test' } })).status, 400, 'an expiry is required');
    assert.equal((await api('POST', `/orgs/${orgId}/temporary-accounts`, { token: ann.token, body: { kind: 'boss', email: 'x@example.test', expiresAt: until } })).status, 400);
    const auditor = await api('POST', `/orgs/${orgId}/temporary-accounts`, { token: ann.token, body: { kind: 'auditor', email: 'audit@example.test', name: 'Audit Pty', company: 'Clean Energy Audits', expiresAt: until, password: 'auditor pass phrase' } });
    assert.equal(auditor.status, 201, auditor.text);
    assert.equal(auditor.json.role, 'auditor'); assert.equal(auditor.json.user.readOnly, true);
    const contractor = await api('POST', `/orgs/${orgId}/temporary-accounts`, { token: ann.token, body: { kind: 'contractor', email: 'sparky@example.test', expiresAt: until } });
    assert.equal(contractor.status, 201, contractor.text);
    assert.equal(contractor.json.passwordSetBy, 'mail');
    await sleep(30);
    const reset = lastMail('password-reset', 'sparky@example.test');
    assert.ok(reset && reset.token, 'the contractor sets their own password through the reset mail');
    assert.equal((await api('POST', '/password/reset', { body: { token: reset.token, password: 'sparky pass phrase' } })).status, 200);
    const sparky = await api('POST', '/login', { body: { email: 'sparky@example.test', password: 'sparky pass phrase' } });
    assert.equal(sparky.status, 200, sparky.text);
    assert.equal((await api('POST', '/orgs', { token: sparky.json.token, body: { name: 'Side business' } })).status, 403);
    const session = await api('POST', '/login', { body: { email: 'audit@example.test', password: 'auditor pass phrase' } });
    assert.equal(session.status, 200, session.text);
    assert.equal((await api('GET', `/orgs/${orgId}/members`, { token: session.json.token })).status, 200, 'an auditor can read');
    assert.equal((await api('PATCH', '/me', { token: session.json.token, body: { name: 'Changed' } })).status, 403, 'and cannot change');
    assert.equal((await api('POST', '/orgs', { token: session.json.token, body: { name: 'Nope' } })).status, 403);
    const list = await api('GET', `/orgs/${orgId}/temporary-accounts`, { token: ann.token });
    assert.deepEqual(list.json.accounts.map((a) => a.kind).sort(), ['auditor', 'contractor']);
    const longer = await api('POST', `/orgs/${orgId}/temporary-accounts/${contractor.json.user.id}/extend`, { token: ann.token, body: { expiresAt: new Date(now() + 30 * DAY).toISOString() } });
    assert.equal(longer.status, 200, longer.text);
    advance(8 * DAY);
    assert.equal((await api('POST', '/login', { body: { email: 'audit@example.test', password: 'auditor pass phrase' } })).status, 401, 'the auditor account has expired');
    assert.equal((await api('POST', '/login', { body: { email: 'sparky@example.test', password: 'sparky pass phrase' } })).status, 200, 'the extended contractor still works');
});

test('accounts.routes.deletion waits for the cooling-off period, can be cancelled, and then anonymises the account', async () => {
    const ann = await person('ann');
    assert.equal((await api('POST', '/me/deletion', { token: ann.token, body: { password: ann.password } })).status, 409, 'an owner with other members must transfer first');
    const cara = await person('cara');
    assert.equal((await api('POST', '/me/deletion', { token: cara.token, body: { password: 'wrong' } })).status, 401);
    const asked = await api('POST', '/me/deletion', { token: cara.token, body: { password: cara.password, reason: 'moving on' } });
    assert.equal(asked.status, 202, asked.text);
    assert.ok(Date.parse(asked.json.deletion.scheduledFor) - now() > 13 * DAY);
    assert.ok(lastMail('deletion-requested', cara.email));
    assert.equal((await api('DELETE', '/me/deletion', { token: cara.token })).json.user.status, 'active');
    assert.equal((await api('POST', '/me/deletion', { token: cara.token, body: { password: cara.password } })).status, 202);
    assert.equal((await api('POST', '/admin/maintenance', { token: adminToken() })).json.accountsDeleted, 0, 'nothing is deleted during the cooling-off period');
    advance(15 * DAY);
    const run = await api('POST', '/admin/maintenance', { token: adminToken() });
    assert.equal(run.status, 200, run.text);
    assert.equal(run.json.accountsDeleted, 1);
    assert.equal((await api('POST', '/login', { body: { email: cara.email, password: cara.password } })).status, 401);
    const left = (await api('GET', '/admin/users', { token: adminToken() })).json.users.find((u) => u.id === cara.id);
    assert.equal(left.name, 'Deleted user'); assert.equal(left.status, 'deleted'); assert.ok(!left.email.includes('cara'));
    delete people.cara;
});

test('accounts.routes.consents record acceptance and withdrawal of each published version', async () => {
    const dan = await person('dan');
    assert.equal((await api('POST', '/admin/legal', { token: dan.token, body: { document: 'terms', version: '2026-12' } })).status, 403);
    assert.equal((await api('POST', '/admin/legal', { token: adminToken(), body: { document: 'terms', version: '2026-12', url: 'http://plain.example/terms' } })).status, 400);
    assert.equal((await api('POST', '/admin/legal', { token: adminToken(), body: { document: 'terms', version: '2026-12', url: 'https://solarflow.example/terms', summary: 'First issue' } })).status, 201);
    assert.equal((await api('GET', '/legal')).json.documents.terms.version, '2026-12');
    assert.deepEqual((await api('GET', '/me/consents', { token: dan.token })).json.outstanding, ['terms']);
    const accepted = await api('POST', '/me/consents', { token: dan.token, body: { document: 'terms' } });
    assert.equal(accepted.status, 201, accepted.text);
    assert.equal(accepted.json.status.terms.accepted, true);
    advance(1000);
    assert.equal((await api('POST', '/admin/legal', { token: adminToken(), body: { document: 'terms', version: '2027-01' } })).status, 201);
    assert.deepEqual((await api('GET', '/me/consents', { token: dan.token })).json.outstanding, ['terms'], 'a new version must be accepted again');
    assert.equal((await api('POST', '/me/consents', { token: dan.token, body: { document: 'terms', version: '2026-12' } })).status, 409);
    advance(1000);
    assert.equal((await api('POST', '/me/consents', { token: dan.token, body: { document: 'terms', version: '2027-01' } })).status, 201);
    advance(1000);
    const withdrawn = await api('POST', '/me/consents', { token: dan.token, body: { document: 'terms', accepted: false } });
    assert.equal(withdrawn.json.status.terms.accepted, false);
    const history = (await api('GET', '/me/consents', { token: dan.token })).json.history;
    assert.deepEqual(history.map((h) => [h.version, h.accepted]), [['2027-01', false], ['2027-01', true], ['2026-12', true]], 'the history is kept, newest first');
});

test('accounts.routes.identity is decided by an administrator; expiry reminders go out once and respect the notification profile', async () => {
    const eve = await person('eve'); const finn = await person('finn');
    assert.equal((await api('POST', '/me/identity', { token: eve.token, body: { documentType: 'drivers_licence', documentLast4: '12345678' } })).status, 400, 'only the last characters are kept');
    const sent = await api('POST', '/me/identity', { token: eve.token, body: { documentType: 'drivers_licence', documentLast4: '4821', issuer: 'NSW' } });
    assert.equal(sent.status, 201, sent.text);
    const queue = await api('GET', '/admin/identity', { token: adminToken() });
    assert.equal(queue.json.records.find((r) => r.id === sent.json.record.id).email, eve.email);
    assert.equal((await api('GET', '/admin/identity', { token: eve.token })).status, 403);
    assert.equal((await api('POST', `/admin/identity/${sent.json.record.id}/decide`, { token: adminToken(), body: { outcome: 'verified', note: 'sighted in person' } })).json.record.status, 'verified');
    const soon = { type: 'CEC installer', number: 'A1234567', issuedAt: new Date(now() - 300 * DAY).toISOString(), expiresAt: new Date(now() + 20 * DAY).toISOString() };
    assert.equal((await api('POST', '/me/accreditations', { token: eve.token, body: soon })).status, 201);
    assert.equal((await api('POST', '/me/accreditations', { token: finn.token, body: { ...soon, number: 'B7654321' } })).status, 201);
    assert.equal((await api('POST', '/me/accreditations', { token: eve.token, body: { ...soon, type: 'Juggling' } })).status, 400);
    const credentials = (await api('GET', '/me/credentials', { token: eve.token })).json;
    assert.equal(credentials.identity, true); assert.equal(credentials.accreditations[0].state, 'expiring'); assert.equal(credentials.canInstall, true);
    // Finn turns reminder mail off; security mail cannot be turned off.
    const profile = await api('PUT', '/me/notifications', { token: finn.token, body: { preset: 'none', overrides: { 'security.alert': { email: false } } } });
    assert.equal(profile.json.matrix['accreditation.expiry'].email, false); assert.equal(profile.json.matrix['security.alert'].email, true);
    assert.equal((await api('PUT', '/me/notifications', { token: finn.token, body: { preset: 'loud' } })).status, 400);
    const before = mail.length;
    assert.equal((await api('POST', '/admin/maintenance', { token: adminToken() })).json.accreditationReminders, 2);
    const reminders = mail.slice(before).filter((m) => m.template === 'accreditation-expiring');
    assert.deepEqual(reminders.map((m) => m.to), [eve.email], 'only the person who wants the mail gets it');
    assert.equal((await api('POST', '/admin/maintenance', { token: adminToken() })).json.accreditationReminders, 0, 'one reminder per horizon');
});

test('accounts.routes.domains verify by DNS TXT record and then restrict invitations; branding is validated', async () => {
    const gil = await person('gil'); const orgId = await organisation(gil, 'Sunny Solar');
    const claim = await api('POST', `/orgs/${orgId}/domains`, { token: gil.token, body: { domain: 'Sunny.Example' } });
    assert.equal(claim.status, 201, claim.text);
    assert.deepEqual(claim.json.dns, { type: 'TXT', name: 'sunny.example', value: claim.json.domain.token });
    assert.equal((await api('POST', `/orgs/${orgId}/domains`, { token: gil.token, body: { domain: 'not a domain' } })).status, 400);
    assert.equal((await api('POST', `/orgs/${orgId}/domains/sunny.example/verify`, { token: gil.token })).json.domain.verified, false, 'no record yet');
    txt['sunny.example'] = [['v=spf1 -all'], [claim.json.domain.token]];
    assert.equal((await api('POST', `/orgs/${orgId}/domains/sunny.example/verify`, { token: gil.token })).json.domain.verified, true);
    assert.equal((await api('PUT', '/admin/policies/auth.inviteDomainsOnly', { token: adminToken(), body: { value: true } })).status, 200);
    const outsider = await api('POST', `/orgs/${orgId}/invitations`, { token: gil.token, body: { email: 'mate@elsewhere.example' } });
    assert.equal(outsider.status, 403, outsider.text);
    assert.equal((await api('POST', `/orgs/${orgId}/invitations`, { token: gil.token, body: { email: 'kim@sunny.example' } })).status, 201);
    assert.equal((await api('PUT', '/admin/policies/auth.inviteDomainsOnly', { token: adminToken(), body: { value: false } })).status, 200);
    assert.equal((await api('PUT', `/orgs/${orgId}/branding`, { token: gil.token, body: { primaryColour: 'orange' } })).status, 400);
    const branding = await api('PUT', `/orgs/${orgId}/branding`, { token: gil.token, body: { primaryColour: '#ff8800', displayName: 'Sunny Solar', tagline: 'Power from the roof' } });
    assert.equal(branding.status, 200, branding.text);
    assert.equal((await api('GET', `/orgs/${orgId}/branding`, { token: gil.token })).json.branding.primaryColour, '#ff8800');
    assert.equal((await api('GET', `/orgs/${orgId}/branding`, { token: (await person('bob')).token })).status, 404, 'other organisations cannot read it');
});

test('accounts.routes.delegation lets a member administer only the delegated scope until it is revoked', async () => {
    const hal = await person('hal'); const ivy = await person('ivy'); const orgId = await organisation(hal, 'Delegation Co');
    await join(orgId, ivy);
    assert.equal((await api('GET', `/orgs/${orgId}/invitations`, { token: ivy.token })).status, 403);
    assert.equal((await api('PUT', `/orgs/${orgId}/members/${hal.id}/delegation`, { token: ivy.token, body: { scopes: ['members'] } })).status, 403, 'a member cannot delegate');
    assert.equal((await api('PUT', `/orgs/${orgId}/members/${ivy.id}/delegation`, { token: hal.token, body: { scopes: ['telepathy'] } })).status, 400);
    const given = await api('PUT', `/orgs/${orgId}/members/${ivy.id}/delegation`, { token: hal.token, body: { scopes: ['members'], expiresAt: new Date(now() + 2 * DAY).toISOString() } });
    assert.equal(given.status, 200, given.text);
    assert.equal((await api('GET', `/orgs/${orgId}/invitations`, { token: ivy.token })).status, 200);
    assert.equal((await api('PUT', `/orgs/${orgId}/branding`, { token: ivy.token, body: { tagline: 'mine now' } })).status, 403, 'only the delegated scope');
    assert.equal((await api('GET', `/orgs/${orgId}/service-accounts`, { token: ivy.token })).status, 403, 'delegation never reaches service accounts');
    assert.equal((await api('DELETE', `/orgs/${orgId}/members/${ivy.id}/delegation`, { token: hal.token })).status, 200);
    assert.equal((await api('GET', `/orgs/${orgId}/invitations`, { token: ivy.token })).status, 403);
});

test('accounts.routes.ownershipTransfer needs the named new owner to accept with the mailed code', async () => {
    const jan = await person('jan'); const kai = await person('kai'); const lee = await person('lee'); const orgId = await organisation(jan, 'Handover Co');
    await join(orgId, kai); await join(orgId, lee);
    assert.equal((await api('POST', `/orgs/${orgId}/transfer`, { token: kai.token, body: { toUserId: lee.id, password: kai.password } })).status, 403, 'only the owner starts a transfer');
    assert.equal((await api('POST', `/orgs/${orgId}/transfer`, { token: jan.token, body: { toUserId: kai.id } })).status, 401, 'the password is asked again');
    const started = await api('POST', `/orgs/${orgId}/transfer`, { token: jan.token, body: { toUserId: kai.id, password: jan.password } });
    assert.equal(started.status, 201, started.text);
    assert.equal(started.json.sent, true); assert.ok(!('handOverCode' in started.json), 'with mail configured the code is never returned');
    const code = lastMail('ownership-transfer', kai.email).token;
    assert.ok(!started.text.includes(code));
    const id = started.json.transfer.id;
    assert.equal((await api('GET', `/orgs/${orgId}/transfer`, { token: lee.token })).json.transfer.id, id);
    assert.equal((await api('POST', `/transfers/${id}/accept`, { token: lee.token, body: { token: code } })).status, 403, 'someone else cannot accept');
    assert.equal((await api('POST', `/transfers/${id}/accept`, { token: kai.token, body: { token: 'guess' } })).status, 403);
    const done = await api('POST', `/transfers/${id}/accept`, { token: kai.token, body: { token: code } });
    assert.equal(done.status, 200, done.text);
    assert.equal(done.json.organisation.ownerId, kai.id);
    const roles = Object.fromEntries((await api('GET', `/orgs/${orgId}/members`, { token: kai.token })).json.members.map((m) => [m.userId, m.role]));
    assert.equal(roles[kai.id], 'owner'); assert.equal(roles[jan.id], 'admin');
    assert.equal((await api('GET', `/orgs/${orgId}/transfer`, { token: kai.token })).json.transfer, null);
});

test('accounts.routes.accessReview snapshots members and applies keep, reduce and remove', async () => {
    const max = await person('max'); const nia = await person('nia'); const oli = await person('oli'); const pia = await person('pia'); const orgId = await organisation(max, 'Review Co');
    await join(orgId, nia, 'manager'); await join(orgId, oli); await join(orgId, pia);
    assert.equal((await api('POST', `/orgs/${orgId}/access-reviews`, { token: oli.token, body: {} })).status, 403);
    const started = await api('POST', `/orgs/${orgId}/access-reviews`, { token: max.token, body: { dueDays: 7 } });
    assert.equal(started.status, 201, started.text);
    assert.equal(started.json.review.items.length, 3, 'everyone but the owner is reviewed');
    assert.equal((await api('POST', `/orgs/${orgId}/access-reviews`, { token: max.token, body: {} })).status, 409);
    const rid = started.json.review.id; const decide = (userId, body) => api('POST', `/orgs/${orgId}/access-reviews/${rid}/decisions`, { token: max.token, body: { userId, ...body } });
    assert.equal((await decide(nia.id, { decision: 'reduce' })).status, 400, 'a reduction names the new role');
    assert.equal((await decide(nia.id, { decision: 'reduce', newRole: 'viewer', note: 'no longer runs jobs' })).status, 200);
    assert.equal((await decide(oli.id, { decision: 'remove' })).status, 200);
    assert.equal((await api('POST', `/orgs/${orgId}/access-reviews/${rid}/complete`, { token: max.token, body: {} })).status, 409, 'undecided members block completion');
    assert.equal((await decide(pia.id, { decision: 'keep' })).status, 200);
    assert.equal((await api('POST', `/orgs/${(await organisation(max, 'Other Co'))}/access-reviews/${rid}/complete`, { token: max.token, body: {} })).status, 404, 'a review belongs to its organisation');
    const done = await api('POST', `/orgs/${orgId}/access-reviews/${rid}/complete`, { token: max.token, body: {} });
    assert.equal(done.status, 200, done.text);
    assert.deepEqual(done.json.review.applied, { kept: 1, reduced: 1, removed: 1 });
    const roles = Object.fromEntries((await api('GET', `/orgs/${orgId}/members`, { token: max.token })).json.members.map((m) => [m.userId, m.role]));
    assert.equal(roles[nia.id], 'viewer'); assert.equal(roles[oli.id], undefined); assert.equal(roles[pia.id], 'member');
    assert.equal((await api('GET', `/orgs/${orgId}/access-reviews`, { token: max.token })).json.reviews[0].status, 'completed');
});

test('accounts.routes.breakGlass an emergency key works once, opens a short administrator session and is audited', async () => {
    const rex = await person('rex'); const orgOwner = await person('max');
    assert.equal((await api('POST', '/admin/break-glass', { token: adminToken(), body: { adminUserId: rex.id } })).status, 400, 'keys are issued to administrators only');
    assert.equal((await api('POST', `/admin/users/${rex.id}/role`, { token: rex.token, body: { role: 'admin' } })).status, 403);
    assert.equal((await api('POST', `/admin/users/${rex.id}/role`, { token: adminToken(), body: { role: 'admin' } })).json.user.role, 'admin');
    assert.equal((await api('GET', '/me', { token: rex.token })).status, 401, 'a role change ends the old sessions');
    const issued = await api('POST', '/admin/break-glass', { token: adminToken(), body: { adminUserId: rex.id } });
    assert.equal(issued.status, 201, issued.text);
    assert.ok(issued.json.secret.startsWith('bg_') && !('keyHash' in issued.json.key));
    assert.equal((await api('POST', '/break-glass', { body: { key: issued.json.secret, reason: 'help' } })).status, 400, 'a real reason is required');
    assert.equal((await api('POST', '/break-glass', { body: { key: 'bg_wrong', reason: 'identity provider is down, need access' } })).status, 401);
    const before = mail.length;
    const used = await api('POST', '/break-glass', { body: { key: issued.json.secret, reason: 'identity provider is down, need access' } });
    assert.equal(used.status, 200, used.text);
    assert.equal((await api('GET', '/admin/users', { token: used.json.token })).status, 200, 'the emergency session is an administrator session');
    assert.ok(mail.slice(before).some((m) => m.template === 'break-glass-used' && m.to === orgOwner.email), 'every organisation owner is told');
    assert.equal((await api('POST', '/break-glass', { body: { key: issued.json.secret, reason: 'identity provider is down, need access' } })).status, 401, 'the key is burnt');
    const audit = (await api('GET', '/admin/break-glass/audit', { token: adminToken() })).json.events.map((e) => e.type);
    for (const type of ['breakGlass.provisioned', 'breakGlass.used', 'breakGlass.rejected']) assert.ok(audit.includes(type), type);
    advance(61 * 60000);
    assert.equal((await api('GET', '/admin/users', { token: used.json.token })).status, 401, 'the emergency session closes after an hour');
});

let scimOrg; let scimSecret;
test('accounts.routes.apiTokens scopes, expiry, rotation, revocation and usage history over HTTP', async () => {
    const sam = await person('sam'); const tom = await person('tom'); const orgId = await organisation(sam, 'Token Co'); scimOrg = orgId;
    await join(orgId, tom);
    assert.equal((await api('GET', `/orgs/${orgId}/service-accounts`, { token: tom.token })).status, 403);
    const account = await api('POST', `/orgs/${orgId}/service-accounts`, { token: sam.token, body: { name: 'Monitoring bridge', description: 'reads job status' } });
    assert.equal(account.status, 201, account.text);
    const sid = account.json.account.id;
    assert.equal((await api('POST', `/orgs/${orgId}/service-accounts/${sid}/tokens`, { token: sam.token, body: { scopes: ['jobs:fly'] } })).status, 400);
    assert.equal((await api('POST', `/orgs/${orgId}/service-accounts/${sid}/tokens`, { token: sam.token, body: { scopes: ['jobs:read'], expiresInDays: 0 } })).status, 400);
    const made = await api('POST', `/orgs/${orgId}/service-accounts/${sid}/tokens`, { token: sam.token, body: { name: 'bridge', scopes: ['jobs:read'], expiresInDays: 7 } });
    assert.equal(made.status, 201, made.text);
    assert.ok(made.json.secret.startsWith('sf_') && !('hash' in made.json.token));
    const who = await api('GET', '/service/whoami', { token: made.json.secret });
    assert.equal(who.status, 200, who.text);
    assert.deepEqual(who.json.scopes, ['jobs:read']); assert.equal(who.json.orgId, orgId);
    assert.equal((await api('GET', `/scim/v2/${orgId}/Users`, { token: made.json.secret })).status, 403, 'the token lacks the scim scope');
    await sleep(40);
    const usage = await api('GET', `/orgs/${orgId}/api-tokens/${made.json.token.id}/usage`, { token: sam.token });
    assert.equal(usage.json.uses, 2);
    assert.deepEqual(usage.json.recent.map((u) => u.status).sort(), [200, 403]);
    assert.ok(!(await api('GET', `/orgs/${orgId}/service-accounts/${sid}/tokens`, { token: sam.token })).text.includes(made.json.secret), 'the secret is shown once');
    assert.equal((await api('GET', `/orgs/${orgId}/api-tokens/expiring?days=14`, { token: sam.token })).json.tokens.length, 1);
    const other = await organisation(sam, 'Token Co Two');
    assert.equal((await api('GET', `/orgs/${other}/api-tokens/${made.json.token.id}/usage`, { token: sam.token })).status, 404, 'a token belongs to its organisation');
    const rotated = await api('POST', `/orgs/${orgId}/api-tokens/${made.json.token.id}/rotate`, { token: sam.token, body: { graceMinutes: 30 } });
    assert.equal(rotated.status, 201, rotated.text);
    assert.equal((await api('GET', '/service/whoami', { token: made.json.secret })).status, 200, 'the old token works during the grace period');
    advance(31 * 60000);
    const expired = await api('GET', '/service/whoami', { token: made.json.secret });
    assert.equal(expired.status, 401); assert.match(expired.json.error, /expired/);
    assert.equal((await api('GET', '/service/whoami', { token: rotated.json.secret })).status, 200);
    assert.equal((await api('DELETE', `/orgs/${orgId}/api-tokens/${rotated.json.token.id}`, { token: sam.token })).status, 200);
    assert.match((await api('GET', '/service/whoami', { token: rotated.json.secret })).json.error, /revoked/);
    assert.equal((await api('GET', '/service/whoami', { token: 'sf_made_up' })).status, 401);
    const scim = await api('POST', `/orgs/${orgId}/service-accounts/${sid}/tokens`, { token: sam.token, body: { name: 'directory', scopes: ['scim'] } });
    scimSecret = scim.json.secret;
    assert.equal((await api('POST', `/orgs/${orgId}/service-accounts/${sid}/disable`, { token: (await person('tom')).token })).status, 403);
});

test('accounts.routes.scim creates, lists, patches and deactivates members with a scim token, only when the policy allows', async () => {
    const scim = (method, path, body) => api(method, `/scim/v2/${scimOrg}${path}`, { token: scimSecret, body, headers: body ? { 'content-type': 'application/scim+json' } : {} });
    assert.equal((await api('GET', `/scim/v2/${scimOrg}/Users`)).status, 401);
    const config0 = await scim('GET', '/ServiceProviderConfig');
    assert.equal(config0.status, 200); assert.match(config0.headers.get('content-type'), /application\/scim\+json/); assert.equal(config0.json.patch.supported, true);
    const refused = await scim('POST', '/Users', { userName: 'uma@example.test', displayName: 'Uma' });
    assert.equal(refused.status, 403); assert.equal(refused.json.schemas[0], 'urn:ietf:params:scim:api:messages:2.0:Error');
    assert.equal((await api('PUT', '/admin/policies/org.autoProvision', { token: adminToken(), body: { value: true } })).status, 200);
    const created = await scim('POST', '/Users', { userName: 'uma@example.test', name: { givenName: 'Uma', familyName: 'Ng' }, externalId: 'hr-77' });
    assert.equal(created.status, 201, created.text);
    assert.equal(created.json.active, true);
    assert.equal((await scim('POST', '/Users', { userName: 'uma@example.test' })).status, 409);
    const found = await scim('GET', `/Users?filter=${encodeURIComponent('userName eq "uma@example.test"')}`);
    assert.equal(found.json.totalResults, 1); assert.equal(found.json.Resources[0].id, created.json.id);
    assert.equal((await scim('GET', `/Users/${created.json.id}`)).json.externalId, 'hr-77');
    const off = await scim('PATCH', `/Users/${created.json.id}`, { schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'], Operations: [{ op: 'replace', path: 'active', value: false }] });
    assert.equal(off.status, 200, off.text);
    assert.equal(off.json.active, false);
    assert.equal(area.orgs.membership(scimOrg, created.json.id), null, 'deactivating removes the membership');
    assert.equal(area.users.get(created.json.id).status, 'suspended');
    assert.equal((await scim('DELETE', `/Users/${created.json.id}`)).status, 204);
    assert.equal((await scim('GET', '/Users/usr_missing')).status, 404);
    const elsewhere = await organisation(await person('sam'), 'Not Yours');
    assert.equal((await api('GET', `/scim/v2/${elsewhere}/Users`, { token: scimSecret })).status, 404, 'a token only reaches its own organisation');
});

test('accounts.routes.oidc signs a person in through the identity provider and creates their account and membership', async () => {
    assert.equal((await api('GET', '/sso')).json.organisation, null);
    assert.equal((await api('GET', '/sso/oidc/start?json=1')).status, 503, 'no organisation to sign in to yet');
    const owner = await person('vic'); const orgId = await organisation(owner, 'SSO Co', 'sso-co');
    assert.deepEqual((await api('GET', '/sso')).json, { oidc: true, saml: true, organisation: 'SSO Co' });
    await area.policies.set('org.autoProvision', true);
    const redirect = await api('GET', '/sso/oidc/start');
    assert.equal(redirect.status, 302);
    assert.ok(redirect.headers.get('location').startsWith(`${idp.issuer}/authorize?`));
    const granted = idp.authorise(redirect.headers.get('location'));
    const back = await api('GET', `/sso/oidc/callback?code=${granted.code}&state=${granted.state}`);
    assert.equal(back.status, 200, back.text);
    assert.equal(back.json.created, true); assert.equal(back.json.user.email, 'ann@sunny.example'); assert.equal(back.json.user.emailVerified, true);
    const me = await api('GET', '/me', { token: back.json.token });
    assert.equal(me.json.session.method, 'oidc'); assert.equal(me.json.session.orgId, orgId);
    assert.ok(area.orgs.membership(orgId, back.json.user.id));
    assert.equal((await api('GET', `/sso/oidc/callback?code=${granted.code}&state=${granted.state}`)).status, 401, 'a state works once');
    assert.equal((await api('GET', '/sso/oidc/callback?error=access_denied')).status, 401);
    // Second sign-in links to the same account rather than creating another.
    const again = idp.authorise((await api('GET', '/sso/oidc/start?json=1')).json.url);
    const second = await api('GET', `/sso/oidc/callback?code=${again.code}&state=${again.state}`);
    assert.equal(second.json.created, false); assert.equal(second.json.user.id, back.json.user.id);
});

test('accounts.routes.saml accepts a signed response from the identity provider and refuses a tampered or replayed one', async () => {
    const metadata = await api('GET', '/sso/saml/metadata');
    assert.equal(metadata.status, 200); assert.ok(metadata.text.includes(SAML.acsUrl));
    const post = async (document, relay) => api('POST', '/sso/saml/acs', { form: { SAMLResponse: Buffer.from(document).toString('base64'), RelayState: relay } });
    const begin = async () => { const login = (await api('GET', '/sso/saml/login?json=1')).json; return { relay: login.form.RelayState, id: /ID="([^"]+)"/.exec(Buffer.from(login.form.SAMLRequest, 'base64').toString())[1] }; };
    const response = (requestId, nameId) => signElement(buildResponse({ sp: SAML, idpEntityId: SAML.idpEntityId, requestId, now: now(), nameId, attributes: { displayName: 'Wes Tan', groups: ['installers'] } }), '_assert1', samlKey.privateKey);
    assert.equal((await api('GET', '/sso/saml/login')).status, 302);
    const first = await begin();
    const good = response(first.id, 'wes@sunny.example');
    const tampered = await post(good.replace('wes@sunny.example', 'root@sunny.example'), first.relay);
    assert.ok([400, 401, 403].includes(tampered.status), tampered.text);
    const second = await begin();
    const signedIn = await post(response(second.id, 'wes@sunny.example'), second.relay);
    assert.equal(signedIn.status, 200, signedIn.text);
    assert.equal(signedIn.json.user.email, 'wes@sunny.example'); assert.equal(signedIn.json.user.name, 'Wes Tan');
    assert.equal((await api('GET', '/me', { token: signedIn.json.token })).json.session.method, 'saml');
    const replay = await post(response(second.id, 'wes@sunny.example'), second.relay);
    assert.ok([400, 401, 403].includes(replay.status), 'a request id works once');
    const { publicKey: _unused, privateKey: stranger } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const third = await begin();
    const forged = await post(signElement(buildResponse({ sp: SAML, idpEntityId: SAML.idpEntityId, requestId: third.id, now: now(), nameId: 'boss@sunny.example' }), '_assert1', stranger), third.relay);
    assert.ok([400, 401, 403].includes(forged.status), 'a response signed by another key is refused');
    assert.ok(_unused);
});

test('accounts.routes.unconfigured single sign-on answers "not configured", and housekeeping runs by itself on a timer', async () => {
    assert.deepEqual(ssoFromEnv({}), { org: null, oidc: null, saml: null });
    assert.equal(ssoFromEnv({ OIDC_ISSUER: 'https://id.example', OIDC_CLIENT_ID: 'x' }).oidc, null, 'half a configuration switches nothing on');
    assert.equal(ssoFromEnv({ SSO_ORG: 'acme', OIDC_ISSUER: 'https://id.example', OIDC_CLIENT_ID: 'x', OIDC_REDIRECT_URI: 'https://app.example/cb' }).oidc.clientId, 'x');
    const plain = await mounted({ maintenanceEveryMs: 40 });
    try {
        assert.deepEqual((await plain.api('GET', '/sso')).json, { oidc: false, saml: false, organisation: null });
        for (const path of ['/sso/oidc/start', '/sso/oidc/callback?code=a&state=b', '/sso/saml/metadata', '/sso/saml/login']) {
            const r = await plain.api('GET', path);
            assert.equal(r.status, 404, path); assert.match(r.json.error, /not configured/);
        }
        assert.equal((await plain.api('POST', '/sso/saml/acs', { form: { SAMLResponse: 'x' } })).status, 404);
        assert.equal((await plain.api('GET', '/status')).json.policies.sso, false);
        const idle = await plain.api('POST', '/register', { body: { email: 'idle@example.test', password: 'idle pass phrase' } });
        assert.equal(idle.status, 201, idle.text);
        advance(91 * DAY);
        await sleep(200);
        const state = await plain.api('GET', '/admin/maintenance', { token: adminToken() });
        assert.ok(state.json.last && state.json.last.ranAt, 'the timer has run');
        const login = await plain.api('POST', '/login', { body: { email: 'idle@example.test', password: 'idle pass phrase' } });
        assert.equal(login.status, 401, 'an account idle for more than 90 days is suspended without anyone asking');
        assert.equal(plain.area.users.byEmail('idle@example.test').status, 'suspended');
    } finally { await plain.close(); }
});
