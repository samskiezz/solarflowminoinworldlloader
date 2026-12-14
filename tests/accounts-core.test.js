'use strict';

const { tempDir } = require('./helpers');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const StateStore = require('../src/data/StateStore');
const { AccountsStore } = require('../src/accounts/store');
const { PolicyService } = require('../src/accounts/policies');
const { UserService, PHOTO_MAX_BYTES } = require('../src/accounts/users');
const { OrgService } = require('../src/accounts/orgs');
const { TokenService } = require('../src/accounts/tokens');

const DAY = 86400000;

async function harness({ persist = false } = {}) {
    let now = Date.parse('2026-03-01T09:00:00Z');
    const clock = () => now;
    const state = persist ? await new StateStore(tempDir()).init() : null;
    const store = new AccountsStore(state, { clock });
    const policies = new PolicyService(store);
    const users = new UserService(store, { bcryptRounds: 4 });
    const orgs = new OrgService(store, users);
    const sent = [];
    const tokens = new TokenService(store, { users, orgs, policies, sender: async (m) => { sent.push(m); } });
    await store.init();
    return { store, policies, users, orgs, tokens, sent, state, advance: (ms) => { now += ms; }, clock };
}

test('accounts.users.create hashes passwords, rejects duplicates and persists through StateStore', async () => {
    const h = await harness({ persist: true });
    const user = await h.users.create({ email: 'Ann@Example.com', password: 'correct horse', name: 'Ann' });
    assert.equal(user.email, 'ann@example.com');
    assert.notEqual(user.passwordHash, 'correct horse');
    assert.ok(await h.users.verifyPassword('ann@example.com', 'correct horse'));
    assert.equal(await h.users.verifyPassword('ann@example.com', 'wrong'), null);
    await assert.rejects(h.users.create({ email: 'ann@example.com', password: 'xxxxxxxx' }), /already registered/);
    await assert.rejects(h.users.create({ email: 'nope', password: 'xxxxxxxx' }), /valid email/);
    await assert.rejects(h.users.create({ email: 'b@example.com', password: 'short' }), /8-72/);
    // A fresh store over the same StateStore sees the record.
    const again = new AccountsStore(h.state, { clock: h.clock });
    const users2 = new UserService(again, { bcryptRounds: 4 });
    await again.init(['users']);
    assert.equal(users2.byEmail('ann@example.com').id, user.id);
    assert.equal(UserService.publicUser(user).passwordHash, undefined);
});

test('accounts.users.temporary contractor, guest and auditor accounts expire and auditors are read-only', async () => {
    const h = await harness();
    const admin = await h.users.create({ email: 'admin@example.com', password: 'password1', role: 'admin' });
    const org = await h.orgs.create({ name: 'Sunny Co', ownerId: admin.id });
    await assert.rejects(h.users.createTemporary({ kind: 'contractor', email: 'c@x.com' }), /need an expiry/);
    const contractor = await h.users.createTemporary({ kind: 'contractor', email: 'c@x.com', company: 'Sparky Pty', scope: 'site-12', expiresAt: new Date(h.clock() + 3 * DAY).toISOString(), createdBy: admin.id });
    const guest = await h.users.createTemporary({ kind: 'guest', email: 'g@x.com', expiresAt: new Date(h.clock() + DAY).toISOString(), createdBy: admin.id });
    const auditor = await h.users.createTemporary({ kind: 'auditor', email: 'a@x.com', expiresAt: new Date(h.clock() + 30 * DAY).toISOString(), createdBy: admin.id });
    await h.orgs.addMember(org.id, contractor.id, 'installer');
    await h.orgs.addMember(org.id, guest.id, 'guest');
    await h.orgs.addMember(org.id, auditor.id, 'auditor');
    assert.equal(h.users.usability(contractor).ok, true);
    assert.equal(h.orgs.can(org.id, auditor.id, 'jobs:read').allowed, true);
    assert.equal(h.orgs.can(org.id, auditor.id, 'jobs:write').allowed, false);
    assert.equal(h.orgs.can(org.id, guest.id, 'customers:read').allowed, false);
    h.advance(DAY + 1);
    assert.equal(h.users.usability(h.users.get(guest.id)).reason, 'expired');
    assert.equal(h.orgs.can(org.id, guest.id, 'jobs:read').allowed, false);
    assert.equal(h.orgs.can(org.id, contractor.id, 'jobs:read').allowed, true);
    await h.users.extendExpiry(guest.id, new Date(h.clock() + DAY).toISOString(), admin.id);
    assert.equal(h.users.usability(h.users.get(guest.id)).ok, true);
    await assert.rejects(h.users.extendExpiry(admin.id, new Date(h.clock() + DAY).toISOString()), /do not expire/);
    assert.equal(h.orgs.directory(org.id).length, 4);
});

test('accounts.users.profile photo size limit, time zone, language and localisation', async () => {
    const h = await harness();
    const user = await h.users.create({ email: 'p@example.com', password: 'password1' });
    const png = `data:image/png;base64,${Buffer.alloc(1024, 1).toString('base64')}`;
    await h.users.setPhoto(user.id, png);
    assert.equal(h.users.get(user.id).profile.photo.bytes, 1024);
    await assert.rejects(h.users.setPhoto(user.id, `data:image/png;base64,${Buffer.alloc(PHOTO_MAX_BYTES + 1).toString('base64')}`), /at most/);
    await assert.rejects(h.users.setPhoto(user.id, 'data:text/html;base64,PGI+'), /type must be/);
    await assert.rejects(h.users.setPhoto(user.id, 'http://x/y.png'), /data URI/);
    await h.users.updateProfile(user.id, { timezone: 'Australia/Perth', language: 'en-AU', title: 'Lead installer' });
    await assert.rejects(h.users.updateProfile(user.id, { timezone: 'Mars/Olympus' }), /time zone/);
    await assert.rejects(h.users.updateProfile(user.id, { language: 'xx' }), /language/);
    const local = h.users.localise(h.users.get(user.id), '2026-01-01T00:00:00Z');
    assert.equal(local.timeZone, 'Australia/Perth');
    assert.match(local.text, /8:00/);
});

test('accounts.users.notificationProfiles resolve presets and overrides; security alerts stay on', async () => {
    const h = await harness();
    const user = await h.users.create({ email: 'n@example.com', password: 'password1' });
    const resolved = await h.users.setNotificationProfile(user.id, { preset: 'digest', overrides: { 'invoice.due': { sms: true }, 'security.alert': { email: false, sms: false } } });
    assert.equal(resolved.matrix['digest.weekly'].email, true);
    assert.equal(resolved.matrix['invoice.due'].sms, true);
    assert.equal(resolved.matrix['invoice.due'].email, false);
    assert.equal(resolved.matrix['security.alert'].email, true);
    await assert.rejects(h.users.setNotificationProfile(user.id, { preset: 'loud' }), /preset/);
    await assert.rejects(h.users.setNotificationProfile(user.id, { overrides: { 'nope.event': {} } }), /Unknown notification event/);
});

test('accounts.users.inactiveSuspension suspends idle accounts and recovery reactivates them', async () => {
    const h = await harness();
    const idle = await h.users.create({ email: 'idle@example.com', password: 'password1' });
    const active = await h.users.create({ email: 'active@example.com', password: 'password1' });
    h.advance(100 * DAY);
    await h.users.touch(active.id);
    const suspended = await h.users.suspendInactive({ days: h.policies.get('auth.inactiveSuspendDays') });
    assert.deepEqual(suspended, [idle.id]);
    assert.equal(h.users.usability(h.users.get(idle.id)).reason, 'suspended');
    await h.users.reactivate(idle.id);
    assert.equal(h.users.usability(h.users.get(idle.id)).ok, true);
});

test('accounts.users.deletion waits for the cooling-off period, can be cancelled, then anonymises', async () => {
    const h = await harness();
    const user = await h.users.create({ email: 'bye@example.com', password: 'password1', name: 'Bye' });
    const req = await h.users.requestDeletion(user.id, { coolingOffDays: 14 });
    assert.equal(Date.parse(req.scheduledFor) - h.clock(), 14 * DAY);
    assert.equal(h.users.usability(h.users.get(user.id)).ok, true);
    assert.deepEqual(await h.users.processDeletions(), []);
    await h.users.cancelDeletion(user.id);
    await h.users.requestDeletion(user.id, { coolingOffDays: 1 });
    h.advance(DAY + 1);
    const hooked = [];
    assert.deepEqual(await h.users.processDeletions({ onDelete: (u) => hooked.push(u.email) }), [user.id]);
    assert.deepEqual(hooked, ['bye@example.com']);
    const gone = h.users.get(user.id);
    assert.equal(gone.status, 'deleted');
    assert.equal(gone.name, 'Deleted user');
    assert.equal(h.users.byEmail('bye@example.com'), null);
    await assert.rejects(h.users.cancelDeletion(user.id), /already deleted/);
});

test('accounts.users.export collects every collection that references the user', async () => {
    const h = await harness();
    const owner = await h.users.create({ email: 'o@example.com', password: 'password1' });
    const org = await h.orgs.create({ name: 'Export Co', ownerId: owner.id });
    await h.tokens.sendEmailVerification(owner.id);
    const dump = h.users.exportData(owner.id);
    assert.equal(dump.user.email, 'o@example.com');
    assert.equal(dump.user.passwordHash, undefined);
    assert.equal(dump.collections.memberships[0].orgId, org.id);
    assert.ok(dump.collections.tokens.length >= 1);
    assert.ok(dump.collections.audit.length >= 1);
});

test('accounts.orgs.roles custom roles, project grants and the matrix evaluator with explicit denies', async () => {
    const h = await harness();
    const owner = await h.users.create({ email: 'own@example.com', password: 'password1' });
    const bob = await h.users.create({ email: 'bob@example.com', password: 'password1' });
    const org = await h.orgs.create({ name: 'Matrix Co', ownerId: owner.id });
    await h.orgs.addMember(org.id, bob.id, 'viewer', { actorId: owner.id });
    assert.equal(h.orgs.can(org.id, bob.id, 'jobs:write').allowed, false);
    assert.equal(h.orgs.can(org.id, owner.id, 'org:delete').allowed, true);
    await assert.rejects(h.orgs.createRole(org.id, { name: 'admin', permissions: ['x:y'] }), /reserved/);
    await assert.rejects(h.orgs.createRole(org.id, { name: 'bad', permissions: ['jobs:read:extra'] }), /Invalid permission/);
    const estimator = await h.orgs.createRole(org.id, { name: 'Estimator', basedOn: 'viewer', permissions: ['quotes:*', '!quotes:delete'], fields: { 'jobs.price': 'write' }, actorId: owner.id });
    assert.equal(estimator.key, 'estimator');
    await h.orgs.setRole(org.id, bob.id, 'estimator', owner.id);
    assert.equal(h.orgs.can(org.id, bob.id, 'quotes:create').allowed, true);
    assert.equal(h.orgs.can(org.id, bob.id, 'quotes:delete').reason, 'denied by estimator');
    assert.equal(h.orgs.fieldAccess(org.id, bob.id, 'jobs', 'price'), 'write');
    assert.equal(h.orgs.fieldAccess(org.id, bob.id, 'jobs', 'margin'), 'hidden');
    // Project-specific grant: manager on project P1 only.
    await h.orgs.grantProject(org.id, bob.id, 'P1', 'manager', owner.id);
    assert.equal(h.orgs.can(org.id, bob.id, 'jobs:write', { projectId: 'P1' }).allowed, true);
    assert.equal(h.orgs.can(org.id, bob.id, 'jobs:write', { projectId: 'P2' }).allowed, false);
    assert.equal(h.orgs.can(org.id, bob.id, 'jobs:write').allowed, false);
    assert.equal(h.orgs.fieldAccess(org.id, bob.id, 'jobs', 'margin', { projectId: 'P1' }), 'write');
    const { record, writable } = h.orgs.redact(org.id, bob.id, 'jobs', { id: 'J1', price: 100, margin: 20, address: 'x' });
    assert.deepEqual(record, { id: 'J1', price: 100, address: 'x' });
    assert.deepEqual(writable, ['price']);
    assert.deepEqual(h.orgs.matrix(org.id, bob.id, ['jobs:read', 'org:delete']), { 'jobs:read': true, 'org:delete': false });
    await assert.rejects(h.orgs.deleteRole(org.id, 'estimator'), /still assigned/);
    await h.orgs.revokeProject(org.id, bob.id, 'P1', owner.id);
    const history = h.orgs.permissionHistory(org.id, { userId: bob.id });
    assert.deepEqual(history.map((e) => e.change), ['project.revoked', 'project.granted', 'member.role', 'member.added']);
    assert.ok(h.orgs.listRoles(org.id).some((r) => r.key === 'estimator' && !r.builtin));
});

test('accounts.orgs.delegatedAdmin scopes expire and only owners/admins can delegate', async () => {
    const h = await harness();
    const owner = await h.users.create({ email: 'o2@example.com', password: 'password1' });
    const lead = await h.users.create({ email: 'lead@example.com', password: 'password1' });
    const org = await h.orgs.create({ name: 'Delegate Co', ownerId: owner.id });
    await h.orgs.addMember(org.id, lead.id, 'manager');
    await assert.rejects(h.orgs.delegateAdmin(org.id, lead.id, { scopes: ['members'], actorId: lead.id }), /Only the owner/);
    await h.orgs.delegateAdmin(org.id, lead.id, { scopes: ['members', 'invitations', 'bogus'], expiresAt: new Date(h.clock() + DAY).toISOString(), actorId: owner.id });
    assert.equal(h.orgs.canAdminister(org.id, lead.id, 'members'), true);
    assert.equal(h.orgs.canAdminister(org.id, lead.id, 'billing'), false);
    assert.equal(h.orgs.canAdminister(org.id, lead.id, 'members', true), false);
    h.advance(DAY + 1);
    assert.equal(h.orgs.canAdminister(org.id, lead.id, 'members'), false);
    await h.orgs.revokeDelegation(org.id, lead.id, owner.id);
    assert.equal(h.orgs.membership(org.id, lead.id).delegated, null);
});

test('accounts.orgs.ownershipTransfer requires acceptance with the token before expiry', async () => {
    const h = await harness();
    const owner = await h.users.create({ email: 'o3@example.com', password: 'password1' });
    const next = await h.users.create({ email: 'next@example.com', password: 'password1' });
    const org = await h.orgs.create({ name: 'Transfer Co', ownerId: owner.id });
    await assert.rejects(h.orgs.initiateTransfer(org.id, owner.id, next.id), /must already be a member/);
    await h.orgs.addMember(org.id, next.id, 'admin');
    await assert.rejects(h.orgs.initiateTransfer(org.id, next.id, owner.id), /Only the owner/);
    const { transfer, token } = await h.orgs.initiateTransfer(org.id, owner.id, next.id, { ttlDays: 2 });
    await assert.rejects(h.orgs.acceptTransfer(transfer.id, owner.id, token), /another user/);
    await assert.rejects(h.orgs.acceptTransfer(transfer.id, next.id, 'wrong'), /Invalid transfer token/);
    await h.orgs.acceptTransfer(transfer.id, next.id, token);
    assert.equal(h.orgs.orgs.get(org.id).ownerId, next.id);
    assert.equal(h.orgs.membership(org.id, owner.id).role, 'admin');
    assert.equal(h.orgs.membership(org.id, next.id).role, 'owner');
    const second = await h.orgs.initiateTransfer(org.id, next.id, owner.id, { ttlDays: 1 });
    h.advance(2 * DAY);
    await assert.rejects(h.orgs.acceptTransfer(second.transfer.id, owner.id, second.token), /expired/);
});

test('accounts.orgs.domains verify through DNS TXT and gate invitations when the policy is on', async () => {
    const h = await harness();
    const owner = await h.users.create({ email: 'o4@example.com', password: 'password1' });
    const org = await h.orgs.create({ name: 'Domain Co', ownerId: owner.id });
    await assert.rejects(h.orgs.addDomain(org.id, 'not a domain'), /Invalid domain/);
    const claim = await h.orgs.addDomain(org.id, 'Sunny.example.com', owner.id);
    assert.match(claim.token, /^solarflow-verify=/);
    let record = await h.orgs.verifyDomain(org.id, 'sunny.example.com', async () => [['v=spf1 -all']]);
    assert.equal(record.verified, false);
    record = await h.orgs.verifyDomain(org.id, 'sunny.example.com', async () => [['v=spf1 -all'], [claim.token]]);
    assert.equal(record.verified, true);
    await h.policies.set('auth.inviteDomainsOnly', true, org.id);
    await assert.rejects(h.tokens.invite(org.id, { email: 'x@elsewhere.com', invitedBy: owner.id }), /verified domains/);
    const { invitation } = await h.tokens.invite(org.id, { email: 'x@sunny.example.com', invitedBy: owner.id });
    assert.equal(invitation.status, 'pending');
});

test('accounts.orgs.branding validates colours and logo size; directory searches members', async () => {
    const h = await harness();
    const owner = await h.users.create({ email: 'o5@example.com', password: 'password1', name: 'Zed Owner' });
    const org = await h.orgs.create({ name: 'Brand Co', ownerId: owner.id });
    await assert.rejects(h.orgs.setBranding(org.id, { primaryColour: 'red' }), /#rrggbb/);
    await assert.rejects(h.orgs.setBranding(org.id, { logo: `data:image/png;base64,${Buffer.alloc(129 * 1024).toString('base64')}` }), /128 KB/);
    const branding = await h.orgs.setBranding(org.id, { primaryColour: '#ff8800', displayName: 'Brand Co Solar', logo: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=' }, owner.id);
    assert.equal(branding.primaryColour, '#ff8800');
    const amy = await h.users.create({ email: 'amy@example.com', password: 'password1', name: 'Amy Installer' });
    await h.orgs.addMember(org.id, amy.id, 'installer');
    await h.users.updateProfile(amy.id, { title: 'Senior electrician' });
    assert.deepEqual(h.orgs.directory(org.id).map((e) => e.name), ['Amy Installer', 'Zed Owner']);
    assert.equal(h.orgs.directory(org.id, { q: 'electrician' })[0].email, 'amy@example.com');
    assert.equal(h.orgs.directory(org.id, { role: 'owner' }).length, 1);
});

test('accounts.tokens.emailVerification hands a message to the sender and burns the token once', async () => {
    const h = await harness();
    const user = await h.users.create({ email: 'v@example.com', password: 'password1' });
    await h.tokens.sendEmailVerification(user.id);
    assert.equal(h.sent.length, 1);
    assert.equal(h.sent[0].template, 'email-verify');
    assert.match(h.sent[0].link, /verify-email\?token=/);
    await assert.rejects(h.tokens.verifyEmail('bogus'), /Invalid/);
    const verified = await h.tokens.verifyEmail(h.sent[0].token);
    assert.equal(verified.emailVerified, true);
    await assert.rejects(h.tokens.verifyEmail(h.sent[0].token), /already used/);
    await assert.rejects(h.tokens.sendEmailVerification(user.id), /already verified/);
});

test('accounts.tokens.passwordReset does not leak existence, expires and supersedes older tokens', async () => {
    const h = await harness();
    const user = await h.users.create({ email: 'r@example.com', password: 'password1' });
    assert.deepEqual(await h.tokens.requestPasswordReset('nobody@example.com'), { accepted: true });
    assert.equal(h.sent.length, 0);
    await h.tokens.requestPasswordReset('r@example.com');
    const first = h.sent[0].token;
    await h.tokens.requestPasswordReset('r@example.com');
    const second = h.sent[1].token;
    await assert.rejects(h.tokens.resetPassword(first, 'newpassword1'), /already used/);
    h.advance(2 * 3600000);
    await assert.rejects(h.tokens.resetPassword(second, 'newpassword1'), /expired/);
    await h.tokens.requestPasswordReset('r@example.com');
    const revoked = [];
    await h.tokens.resetPassword(h.sent[2].token, 'newpassword1', { onReset: (u) => revoked.push(u.id) });
    assert.deepEqual(revoked, [user.id]);
    assert.ok(await h.users.verifyPassword('r@example.com', 'newpassword1'));
    assert.equal(h.sent.at(-1).template, 'password-changed');
});

test('accounts.tokens.invitations expire after the policy days, can be revoked and create accounts on acceptance', async () => {
    const h = await harness();
    const owner = await h.users.create({ email: 'o6@example.com', password: 'password1' });
    const org = await h.orgs.create({ name: 'Invite Co', ownerId: owner.id });
    await h.policies.set('auth.inviteExpiryDays', 3, org.id);
    const { invitation, token } = await h.tokens.invite(org.id, { email: 'new@example.com', role: 'member', invitedBy: owner.id, projectId: 'P9' });
    assert.equal(Date.parse(invitation.expiresAt) - h.clock(), 3 * DAY);
    assert.equal(h.tokens.inspectInvitation(token).org.name, 'Invite Co');
    const accepted = await h.tokens.acceptInvitation(token, { name: 'New Person', password: 'password1' });
    assert.equal(accepted.user.emailVerified, true);
    assert.equal(accepted.membership.role, 'member');
    assert.equal(h.orgs.membership(org.id, accepted.user.id).projectGrants[0].projectId, 'P9');
    await assert.rejects(h.tokens.acceptInvitation(token, {}), /already used/);
    const late = await h.tokens.invite(org.id, { email: 'late@example.com', invitedBy: owner.id });
    h.advance(4 * DAY);
    assert.equal(h.tokens.inspectInvitation(late.token).status, 'expired');
    await assert.rejects(h.tokens.acceptInvitation(late.token, { password: 'password1' }), /expired/);
    assert.equal(h.tokens.listInvitations(org.id).find((i) => i.id === late.invitation.id).status, 'expired');
    const rev = await h.tokens.invite(org.id, { email: 'rev@example.com', invitedBy: owner.id });
    await h.tokens.revokeInvitation(rev.invitation.id, owner.id);
    await assert.rejects(h.tokens.acceptInvitation(rev.token, { password: 'password1' }), /already used/);
    await assert.rejects(h.tokens.invite(org.id, { email: 'x@example.com', role: 'owner', invitedBy: owner.id }), /transfer/);
});

test('accounts.policies validate ranges and layer org overrides over platform defaults', async () => {
    const h = await harness();
    assert.equal(h.policies.get('auth.inviteExpiryDays'), 7);
    await assert.rejects(h.policies.set('auth.inviteExpiryDays', 500), /between/);
    await assert.rejects(h.policies.set('nope.key', 1), /Unknown policy/);
    await h.policies.set('auth.inviteExpiryDays', 14);
    await h.policies.set('auth.inviteExpiryDays', 2, 'org_x');
    assert.equal(h.policies.get('auth.inviteExpiryDays'), 14);
    assert.equal(h.policies.get('auth.inviteExpiryDays', 'org_x'), 2);
    assert.equal(h.policies.get('auth.inviteExpiryDays', 'org_y'), 14);
    assert.equal(h.policies.all('org_x')['auth.mfaRequired'], false);
});
