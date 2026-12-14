'use strict';

require('./helpers');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { AccountsStore } = require('../src/accounts/store');
const { UserService } = require('../src/accounts/users');
const { OrgService } = require('../src/accounts/orgs');
const { RecordsService } = require('../src/accounts/records');

const DAY = 86400000;

async function harness() {
    let now = Date.parse('2026-03-01T09:00:00Z');
    const store = new AccountsStore(null, { clock: () => now });
    const users = new UserService(store, { bcryptRounds: 4 });
    const orgs = new OrgService(store, users);
    const sent = [];
    const records = new RecordsService(store, { users, orgs, sender: async (m) => { sent.push(m); } });
    await store.init();
    const owner = await users.create({ email: 'owner@example.com', password: 'password1', name: 'Olive' });
    const org = await orgs.create({ name: 'Review Co', ownerId: owner.id });
    return { store, users, orgs, records, sent, owner, org, clock: () => now, advance: (ms) => { now += ms; } };
}

test('accounts.records.accessReview snapshots members, applies keep/reduce/remove and journals the changes', async () => {
    const h = await harness();
    const mk = async (email, role) => { const u = await h.users.create({ email, password: 'password1' }); await h.orgs.addMember(h.org.id, u.id, role, { actorId: h.owner.id }); return u; };
    const keep = await mk('keep@example.com', 'member');
    const reduce = await mk('reduce@example.com', 'admin');
    const remove = await mk('remove@example.com', 'manager');
    await assert.rejects(h.records.startReview(h.org.id, { reviewerId: keep.id }), /administer/);
    const review = await h.records.startReview(h.org.id, { reviewerId: h.owner.id, dueDays: 7 });
    assert.equal(review.items.length, 3, 'the owner is not reviewed');
    await assert.rejects(h.records.startReview(h.org.id, { reviewerId: h.owner.id }), /already open/);
    await assert.rejects(h.records.decide(review.id, keep.id, { decision: 'maybe', actorId: h.owner.id }), /decision must be/);
    await assert.rejects(h.records.decide(review.id, reduce.id, { decision: 'reduce', actorId: h.owner.id }), /needs newRole/);
    await assert.rejects(h.records.decide(review.id, keep.id, { decision: 'keep', actorId: keep.id }), /Only the reviewer/);
    await h.records.decide(review.id, keep.id, { decision: 'keep', actorId: h.owner.id });
    await h.records.decide(review.id, reduce.id, { decision: 'reduce', newRole: 'viewer', actorId: h.owner.id });
    await assert.rejects(h.records.completeReview(review.id, { actorId: h.owner.id }), /1 member\(s\) still undecided/);
    await h.records.decide(review.id, remove.id, { decision: 'remove', note: 'left the company', actorId: h.owner.id });
    const done = await h.records.completeReview(review.id, { actorId: h.owner.id });
    assert.deepEqual(done.applied, { kept: 1, reduced: 1, removed: 1 });
    assert.equal(h.orgs.membership(h.org.id, reduce.id).role, 'viewer');
    assert.equal(h.orgs.membership(h.org.id, remove.id), null);
    const changes = h.orgs.permissionHistory(h.org.id).map((e) => e.change);
    assert.ok(changes.includes('member.removed') && changes.includes('member.role'));
    const second = await h.records.startReview(h.org.id, { reviewerId: h.owner.id, dueDays: 1 });
    h.advance(2 * DAY);
    assert.equal(h.records.listReviews(h.org.id).find((r) => r.id === second.id).overdue, true);
});

test('accounts.records.consents track terms and privacy versions with an append-only history and withdrawal', async () => {
    const h = await harness();
    await assert.rejects(h.records.record(h.owner.id, { document: 'terms' }), /No published version/);
    await h.records.publishDocument({ document: 'terms', version: '2026-01', actorId: h.owner.id });
    await h.records.publishDocument({ document: 'privacy', version: '3.0', actorId: h.owner.id });
    await h.records.publishDocument({ document: 'marketing', version: '1', requiresAcceptance: false });
    assert.deepEqual(h.records.outstanding(h.owner.id), ['terms', 'privacy']);
    await h.records.record(h.owner.id, { document: 'terms', ip: '203.0.113.5', userAgent: 'UA' });
    await h.records.record(h.owner.id, { document: 'privacy', version: '3.0' });
    await h.records.record(h.owner.id, { document: 'marketing' });
    assert.deepEqual(h.records.outstanding(h.owner.id), []);
    await h.records.record(h.owner.id, { document: 'marketing', accepted: false });
    assert.equal(h.records.status(h.owner.id).marketing.accepted, false);
    assert.equal(h.records.status(h.owner.id).marketing.outstanding, false, 'marketing consent is optional');
    h.advance(DAY);
    await h.records.publishDocument({ document: 'terms', version: '2026-03' });
    assert.deepEqual(h.records.outstanding(h.owner.id), ['terms']);
    await assert.rejects(h.records.record(h.owner.id, { document: 'terms', version: '2026-01' }), /not current/);
    await h.records.record(h.owner.id, { document: 'terms' });
    const history = h.records.history(h.owner.id, 'terms');
    assert.deepEqual(history.map((c) => c.version), ['2026-03', '2026-01']);
    assert.equal(h.records.history(h.owner.id).length, 5);
    await assert.rejects(h.records.publishDocument({ document: 'eula', version: '1' }), /document must be/);
});

test('accounts.records.identity verification records are decided by someone else and feed the accreditation profile', async () => {
    const h = await harness();
    const installer = await h.users.create({ email: 'inst@example.com', password: 'password1' });
    await assert.rejects(h.records.submitIdentity(installer.id, { documentType: 'drivers_licence', documentLast4: '12345678' }), /last 2-4/);
    const record = await h.records.submitIdentity(installer.id, { documentType: 'drivers_licence', documentLast4: '7a2b', issuer: 'VicRoads', expiresAt: new Date(h.clock() + 365 * DAY).toISOString() });
    assert.equal(record.documentLast4, '7A2B');
    assert.equal(h.records.identityStatus(installer.id).verified, false);
    await assert.rejects(h.records.decideIdentity(record.id, { verifierId: installer.id, outcome: 'verified' }), /own identity/);
    await h.records.decideIdentity(record.id, { verifierId: h.owner.id, outcome: 'verified', note: 'sighted in person' });
    assert.equal(h.records.identityStatus(installer.id).verified, true);
    assert.equal(h.records.profile(installer.id).canInstall, false, 'no CEC accreditation yet');
    await assert.rejects(h.records.addAccreditation(installer.id, { type: 'Bungee', number: '1', issuedAt: '2025-01-01', expiresAt: '2026-01-01' }), /type must be/);
    await assert.rejects(h.records.addAccreditation(installer.id, { type: 'CEC installer', number: 'A1', issuedAt: '2026-01-01', expiresAt: '2025-01-01' }), /after issuedAt/);
    await h.records.addAccreditation(installer.id, { type: 'CEC installer', number: 'A1234', issuedAt: '2025-06-01', expiresAt: new Date(h.clock() + 20 * DAY).toISOString(), classes: ['grid-connect', 'battery'] });
    await h.records.addAccreditation(installer.id, { type: 'Electrical licence', number: 'E999', issuedAt: '2020-01-01', expiresAt: new Date(h.clock() - DAY).toISOString() });
    const profile = h.records.profile(installer.id);
    assert.equal(profile.canInstall, true);
    assert.equal(profile.expired, 1);
    assert.deepEqual(profile.accreditations.map((a) => a.state), ['expired', 'expiring']);
    // Re-adding the same number updates in place.
    await h.records.addAccreditation(installer.id, { type: 'CEC installer', number: 'A1234', issuedAt: '2025-06-01', expiresAt: new Date(h.clock() + 400 * DAY).toISOString() });
    assert.equal(h.records.profile(installer.id).accreditations.length, 2);
});

test('accounts.records.expiryReminders fire once per horizon and once more after expiry', async () => {
    const h = await harness();
    const installer = await h.users.create({ email: 'rem@example.com', password: 'password1' });
    await h.records.addAccreditation(installer.id, { type: 'CEC installer', number: 'A1', issuedAt: '2025-01-01', expiresAt: new Date(h.clock() + 31 * DAY).toISOString() });
    assert.deepEqual(await h.records.sendExpiryReminders(), [{ accreditationId: h.records.profile(installer.id).accreditations[0].id, horizon: 60, daysLeft: 31 }]);
    assert.deepEqual(await h.records.sendExpiryReminders(), [], 'no duplicate for the same horizon');
    h.advance(2 * DAY);
    assert.equal((await h.records.sendExpiryReminders())[0].horizon, 30);
    h.advance(25 * DAY);
    assert.equal((await h.records.sendExpiryReminders())[0].horizon, 7);
    h.advance(3 * DAY);
    assert.deepEqual(await h.records.sendExpiryReminders(), [], 'inside the 7-day horizon, already sent');
    h.advance(3 * DAY);
    const final = await h.records.sendExpiryReminders();
    assert.equal(final[0].horizon, 0);
    assert.ok(final[0].daysLeft < 0);
    assert.equal(h.sent.at(-1).template, 'accreditation-expired');
    assert.equal(h.sent.length, 4);
    assert.deepEqual(await h.records.sendExpiryReminders(), []);
});
