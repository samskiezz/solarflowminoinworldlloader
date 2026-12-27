'use strict';

// Accounts HTTP surface: registration, sign-in with lockout, revocable sessions, authenticator app and recovery codes, password reset, organisations and invitations, administration.
const { tempDir } = require('./helpers');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const http = require('http');
const jwt = require('jsonwebtoken');
const config = require('../src/config');
const StateStore = require('../src/data/StateStore');
const { totp } = require('../src/accounts/totp');

let server; let base; let area; let now = Date.parse('2026-12-01T09:00:00Z'); const mail = [];
const adminToken = () => jwt.sign({ userId: 1, email: 'root@example.test', role: 'admin' }, config.auth.jwtSecret, { issuer: config.auth.jwtIssuer, expiresIn: '1h' });
const api = async (method, url, { body, token } = {}) => {
    const res = await fetch(base + url, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const text = await res.text(); let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
    return { status: res.status, json, text, headers: res.headers };
};
const lastMail = (template) => [...mail].reverse().find((m) => m.template === template);

before(async () => {
    const S = StateStore.StateStore || StateStore;
    const store = await new S(tempDir('accounts-routes-')).init();
    const app = express();
    area = require('../src/accounts/routes').mount(app, { security: new (require('../src/security/SecurityService'))(), config, logger: { info() {}, warn() {}, error() {} }, store }, { bcryptRounds: 4, clock: () => now, mailer: async (m) => { mail.push(m); } });
    app.use((req, res) => res.status(404).json({ error: 'Not found' }));
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${server.address().port}/api/v1/accounts`;
    await area.ready;
});
after(async () => { await new Promise((resolve) => server.close(resolve)); });

let ann;
test('registration creates an ordinary user with a live session and never returns secrets', async () => {
    assert.equal((await api('POST', '/register', { body: { email: 'nope', password: 'longenough' } })).status, 400);
    assert.equal((await api('POST', '/register', { body: { email: 'ann@example.test', password: 'short' } })).status, 400);
    const r = await api('POST', '/register', { body: { email: 'Ann@Example.test', password: 'correct horse', name: 'Ann', role: 'admin' } });
    assert.equal(r.status, 201, r.text);
    assert.equal(r.json.user.email, 'ann@example.test');
    assert.equal(r.json.user.role, 'user', 'asking for admin at sign-up is ignored');
    assert.ok(!/passwordHash|\$2[aby]\$/.test(r.text));
    ann = r.json.token;
    assert.equal((await api('POST', '/register', { body: { email: 'ann@example.test', password: 'correct horse' } })).status, 409);
    const me = await api('GET', '/me', { token: ann });
    assert.equal(me.json.user.name, 'Ann');
    assert.equal((await api('GET', '/me')).status, 401);
    assert.equal((await api('GET', '/admin/users', { token: ann })).status, 403);
    assert.ok(lastMail('email-verify'), 'a verification link is handed to the mail sender');
    const verified = await api('POST', '/email/verify', { body: { token: lastMail('email-verify').token } });
    assert.equal(verified.status, 200);
});

test('sign-in answers the same for unknown email and wrong password, then locks out', async () => {
    const a = await api('POST', '/login', { body: { email: 'ghost@example.test', password: 'whatever1' } });
    const b = await api('POST', '/login', { body: { email: 'ann@example.test', password: 'wrong horse' } });
    assert.equal(a.status, 401); assert.equal(b.status, 401);
    assert.equal(a.json.error, b.json.error);
    const ok = await api('POST', '/login', { body: { email: 'ann@example.test', password: 'correct horse' } });
    assert.equal(ok.status, 200);
    assert.ok(ok.json.token && ok.json.session.id);
    let locked = null;
    for (let i = 0; i < 12 && !locked; i++) { const r = await api('POST', '/login', { body: { email: 'lock@example.test', password: 'bad password' } }); if (r.status === 429) locked = r; }
    assert.ok(locked, 'repeated failures are locked out');
    assert.ok(Number(locked.headers.get('retry-after')) > 0);
});

test('sessions are listed, revocable, and time out when idle', async () => {
    const second = (await api('POST', '/login', { body: { email: 'ann@example.test', password: 'correct horse' } })).json.token;
    const list = await api('GET', '/sessions', { token: ann });
    assert.ok(list.json.sessions.length >= 2);
    assert.equal(list.json.sessions.filter((s) => s.current).length, 1);
    await api('POST', '/sessions/revoke-others', { token: ann });
    assert.equal((await api('GET', '/me', { token: second })).status, 401, 'a revoked session stops working at once');
    assert.equal((await api('GET', '/me', { token: ann })).status, 200);
    assert.equal((await api('DELETE', '/sessions/ses_unknown', { token: ann })).status, 404);
    const hist = await api('GET', '/login-history', { token: ann });
    assert.ok(hist.json.history.some((e) => e.success) && hist.json.history.some((e) => !e.success));

    const idle = (await api('POST', '/login', { body: { email: 'ann@example.test', password: 'correct horse' } })).json.token;
    now += 61 * 60000;
    assert.equal((await api('GET', '/me', { token: idle })).status, 401, 'idle sessions time out');
    ann = (await api('POST', '/login', { body: { email: 'ann@example.test', password: 'correct horse' } })).json.token;
});

test('authenticator app: enrol, confirm, required at sign-in, replay refused, recovery code works once', async () => {
    const enrol = await api('POST', '/mfa/totp/enrol', { token: ann });
    assert.equal(enrol.status, 201);
    assert.match(enrol.json.uri, /^otpauth:\/\/totp\//);
    const code = () => totp(enrol.json.secret, { time: now });
    assert.equal((await api('POST', '/mfa/totp/confirm', { token: ann, body: { code: '000000' } })).status, 401);
    const confirmed = await api('POST', '/mfa/totp/confirm', { token: ann, body: { code: code() } });
    assert.equal(confirmed.status, 200, confirmed.text);
    assert.equal(confirmed.json.recoveryCodes.length, 8);
    const me = await api('GET', '/me', { token: ann });
    assert.equal(me.json.user.mfa.totp, true);
    assert.ok(!me.text.includes(enrol.json.secret), 'the authenticator secret is never returned again');

    const need = await api('POST', '/login', { body: { email: 'ann@example.test', password: 'correct horse' } });
    assert.equal(need.status, 401);
    assert.equal(need.json.mfaRequired, true);
    assert.equal((await api('POST', '/login', { body: { email: 'ann@example.test', password: 'correct horse', code: code() } })).status, 401, 'a code already used is refused');
    now += 30000;
    const withCode = await api('POST', '/login', { body: { email: 'ann@example.test', password: 'correct horse', code: code() } });
    assert.equal(withCode.status, 200, withCode.text);
    assert.equal(withCode.json.session && typeof withCode.json.token, 'string');
    const rc = confirmed.json.recoveryCodes[0];
    assert.equal((await api('POST', '/login', { body: { email: 'ann@example.test', password: 'correct horse', recoveryCode: rc } })).status, 200);
    assert.equal((await api('POST', '/login', { body: { email: 'ann@example.test', password: 'correct horse', recoveryCode: rc } })).status, 401, 'a recovery code is single use');

    assert.equal((await api('POST', '/mfa/totp/disable', { token: ann, body: { password: 'nope' } })).status, 401);
    assert.equal((await api('POST', '/mfa/totp/disable', { token: ann, body: { password: 'correct horse' } })).status, 200);
    assert.equal((await api('POST', '/login', { body: { email: 'ann@example.test', password: 'correct horse' } })).status, 200);
});

test('password reset: always 202, the link goes to mail only, and old sessions die', async () => {
    const before = mail.length;
    const ghost = await api('POST', '/password/reset-request', { body: { email: 'ghost@example.test' } });
    assert.equal(ghost.status, 202);
    assert.equal(mail.length, before, 'nothing is sent for an unknown address');
    const real = await api('POST', '/password/reset-request', { body: { email: 'ann@example.test' } });
    assert.equal(real.status, 202);
    assert.deepEqual(real.json, ghost.json, 'the answer does not reveal whether the address exists');
    const link = lastMail('password-reset');
    assert.ok(link && link.token);
    assert.ok(!real.text.includes(link.token));
    assert.equal((await api('POST', '/password/reset', { body: { token: 'made-up', password: 'another horse' } })).status >= 400, true);
    assert.equal((await api('POST', '/password/reset', { body: { token: link.token, password: 'another horse' } })).status, 200);
    assert.equal((await api('GET', '/me', { token: ann })).status, 401);
    assert.equal((await api('POST', '/password/reset', { body: { token: link.token, password: 'third horse!' } })).status >= 400, true, 'a reset link works once');
    ann = (await api('POST', '/login', { body: { email: 'ann@example.test', password: 'another horse' } })).json.token;
    assert.ok(ann);
});

test('organisations: owner invites by mail, invitee joins, roles and membership are enforced', async () => {
    const org = await api('POST', '/orgs', { token: ann, body: { name: 'Sunworks' } });
    assert.equal(org.status, 201, org.text);
    const orgId = org.json.organisation.id;
    const inv = await api('POST', `/orgs/${orgId}/invitations`, { token: ann, body: { email: 'bob@example.test', role: 'member' } });
    assert.equal(inv.status, 201, inv.text);
    const link = lastMail('invitation');
    assert.ok(link.token && !inv.text.includes(link.token), 'the invitation link is mailed, not returned');
    const seen = await api('POST', '/invitations/inspect', { body: { token: link.token } });
    assert.equal(seen.json.invitation.organisation, 'Sunworks');
    assert.equal((await api('POST', '/invitations/inspect', { body: { token: 'made-up' } })).status, 404);
    const joined = await api('POST', '/invitations/accept', { body: { token: link.token, name: 'Bob', password: 'battery staple' } });
    assert.equal(joined.status, 201, joined.text);
    const bob = joined.json.token;
    const members = await api('GET', `/orgs/${orgId}/members`, { token: bob });
    assert.equal(members.json.members.length, 2);
    assert.equal((await api('POST', `/orgs/${orgId}/invitations`, { token: bob, body: { email: 'eve@example.test' } })).status, 403, 'a member cannot invite');
    assert.equal((await api('PUT', `/orgs/${orgId}/members/${joined.json.user.id}/role`, { token: bob, body: { role: 'admin' } })).status, 403, 'a member cannot promote themselves');
    const outsider = (await api('POST', '/register', { body: { email: 'eve@example.test', password: 'outsider pw' } })).json.token;
    assert.equal((await api('GET', `/orgs/${orgId}/members`, { token: outsider })).status, 404, 'non-members cannot see an organisation');
    assert.equal((await api('PUT', `/orgs/${orgId}/members/${joined.json.user.id}/role`, { token: ann, body: { role: 'admin' } })).status, 200);
    assert.equal((await api('DELETE', `/orgs/${orgId}/members/${joined.json.user.id}`, { token: bob })).status, 200, 'a member can leave');
    assert.equal((await api('GET', `/orgs/${orgId}/members`, { token: bob })).status, 404);
});

test('administration: list, suspend (kills sessions), reactivate, policies validated', async () => {
    const root = adminToken();
    const list = await api('GET', '/admin/users?q=ann', { token: root });
    assert.equal(list.json.users.length, 1);
    assert.ok(!/passwordHash/.test(list.text));
    const id = list.json.users[0].id;
    assert.equal((await api('POST', `/admin/users/${id}/suspend`, { token: root, body: { reason: 'left the company' } })).status, 200);
    assert.equal((await api('GET', '/me', { token: ann })).status, 401);
    assert.equal((await api('POST', '/login', { body: { email: 'ann@example.test', password: 'another horse' } })).status, 401);
    assert.equal((await api('POST', `/admin/users/${id}/reactivate`, { token: root })).status, 200);
    assert.equal((await api('POST', '/login', { body: { email: 'ann@example.test', password: 'another horse' } })).status, 200);
    assert.equal((await api('PUT', '/admin/policies/session.timeoutMinutes', { token: root, body: { value: 1 } })).status, 400, 'out-of-range policy refused');
    const set = await api('PUT', '/admin/policies/session.timeoutMinutes', { token: root, body: { value: 30 } });
    assert.equal(set.json.value, 30);
    assert.equal((await api('PUT', '/admin/policies/nope', { token: root, body: { value: 1 } })).status >= 400, true);
    assert.equal((await api('POST', '/admin/maintenance', { token: root })).status, 200);
    assert.equal((await api('GET', '/status')).json.mailConfigured, true);
});
