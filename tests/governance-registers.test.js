'use strict';

require('./helpers');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { tempDir } = require('./helpers');
const StateStore = require('../src/data/StateStore');
const { ExceptionRegister, PentestFindingRegister, ControlRegister } = require('../src/governance/riskregisters');
const { TrainingRegister, AccessCertification, PolicyAcceptance } = require('../src/governance/attestations');
const { RetentionEngine, referenceDate } = require('../src/governance/retention');

const newStore = async () => new StateStore(tempDir()).init();
const day = 86400000;

// ----------------------------------------------------------- 892 exceptions

test('governance.exceptions.register approves with a second person, expires and warns before expiry', async () => {
    const reg = new ExceptionRegister({ store: await newStore(), maxDays: 180 });
    await assert.rejects(() => reg.propose({ title: 'x', control: 'MFA', justification: 'j', owner: 'alice', riskRating: 'high', days: 400 }, 'alice'), (e) => e.status === 400);
    const hi = await reg.propose({ title: 'Legacy SCADA box without MFA', control: 'ISO27001:A.8.5', justification: 'vendor appliance', owner: 'alice', riskRating: 'high', days: 60 }, 'alice');
    assert.equal(hi.status, 'proposed');
    await assert.rejects(() => reg.approve(hi.id, 'alice'), (e) => e.status === 403);
    await assert.rejects(() => reg.approve(hi.id, 'bob'), (e) => /compensating/.test(e.message));
    await reg.update(hi.id, { compensatingControls: ['network segmentation', 'jump host'] }, 'alice');
    const approved = await reg.approve(hi.id, 'bob');
    assert.equal(approved.status, 'approved');
    assert.equal(approved.approvedBy, 'bob');
    await assert.rejects(() => reg.approve(hi.id, 'bob'), (e) => e.status === 409);
    const soon = await reg.expiring(Date.now(), 90);
    assert.deepEqual(soon.map((s) => s.id), [hi.id]);
    assert.deepEqual(await reg.expiring(Date.now(), 10), []);
    assert.deepEqual(await reg.expireStale(Date.now() + 61 * day), [hi.id]);
    assert.equal(reg.get(hi.id).status, 'expired');
    const low = await reg.propose({ title: 'Test tenancy without rate limits', control: 'RL', justification: 'perf tests', owner: 'carol', riskRating: 'low', expiresAt: new Date(Date.now() + 10 * day).toISOString() }, 'carol');
    await reg.approve(low.id, 'bob');
    assert.equal((await reg.close(low.id, 'carol', 'tests finished')).status, 'closed');
    assert.equal((await reg.reject((await reg.propose({ title: 'n', control: 'c', justification: 'j', owner: 'd', riskRating: 'medium' }, 'd')).id, 'bob', 'no')).status, 'rejected');
});

// ---------------------------------------------------- 893 pentest findings

test('governance.pentest.findings track SLA, remediation and independent retest', async () => {
    const reg = new PentestFindingRegister({ store: await newStore() });
    const f = await reg.report({ title: 'IDOR on /api/jobs/:id', engagement: 'Q1-2026 external', severity: 'high', cvss: 8.1, reportedAt: '2026-02-01T00:00:00Z' }, 'tester');
    assert.equal(f.dueAt, '2026-03-03T00:00:00.000Z');
    await assert.rejects(() => reg.report({ title: 'x', engagement: 'e', severity: 'high', cvss: 11 }), (e) => e.status === 400);
    await reg.assign(f.id, 'dev1', 'lead');
    assert.deepEqual((await reg.overdue(Date.parse('2026-03-10T00:00:00Z'))).map((o) => [o.id, o.daysOverdue]), [[f.id, 7]]);
    await assert.rejects(() => reg.verify(f.id, 'tester', true), (e) => e.status === 409);
    await reg.remediate(f.id, 'dev1', 'object-level policy added');
    await assert.rejects(() => reg.verify(f.id, 'dev1', true), (e) => e.status === 403);
    const failed = await reg.verify(f.id, 'tester', false, 'still reachable via PUT');
    assert.equal(failed.status, 'in_progress');
    await reg.remediate(f.id, 'dev1', 'PUT covered too');
    const ok = await reg.verify(f.id, 'tester', true);
    assert.equal(ok.status, 'verified');
    assert.equal(ok.retests.length, 2);
    const low = await reg.report({ title: 'Verbose server header', engagement: 'Q1-2026 external', severity: 'low', reportedAt: '2026-02-01T00:00:00Z' }, 'tester');
    await assert.rejects(() => reg.acceptRisk(low.id, 'ciso', ''), (e) => e.status === 400);
    await reg.acceptRisk(low.id, 'ciso', 'cosmetic');
    const s = await reg.summary(Date.parse('2026-03-10T00:00:00Z'));
    assert.equal(s.total, 2); assert.equal(s.open, 0); assert.equal(s.closed, 2); assert.equal(s.overdue, 0);
    assert.equal(s.byEngagement['Q1-2026 external'], 2);
    assert.ok(s.meanDaysToRemediate > 0);
});

// --------------------------------------------------- 899 control ownership

test('governance.controls.ownership shows unowned and overdue controls per framework', async () => {
    const reg = new ControlRegister({ store: await newStore() });
    await reg.define({ id: 'E8:MFA', name: 'Multi-factor authentication', framework: 'Essential Eight', reviewCadenceDays: 90 }, 'ciso');
    await reg.define({ id: 'E8:PATCH', name: 'Patch applications', framework: 'Essential Eight', owner: 'ops', reviewCadenceDays: 30, status: 'implemented', lastReviewedAt: '2026-01-01T00:00:00Z' }, 'ciso');
    await reg.define({ id: 'ISO:A.5.1', name: 'Policies for information security', framework: 'ISO 27001', owner: 'ciso', deputy: 'grc', status: 'implemented' }, 'ciso');
    await assert.rejects(() => reg.define({ id: 'x', name: 'y' }), (e) => e.status === 400);
    assert.deepEqual((await reg.unowned()).map((c) => c.id), ['E8:MFA']);
    await assert.rejects(() => reg.assign('E8:MFA', { owner: 'sec', deputy: 'sec' }, 'ciso'), (e) => e.status === 400);
    await reg.assign('E8:MFA', { owner: 'sec', deputy: 'ops' }, 'ciso');
    assert.deepEqual(await reg.unowned(), []);
    await assert.rejects(() => reg.review('E8:MFA', 'random', { status: 'implemented' }), (e) => e.status === 403);
    await reg.review('E8:MFA', 'ops', { status: 'partial', evidence: [{ type: 'screenshot', ref: 'mfa-2026-03.png' }] });
    assert.equal(reg.get('E8:MFA').evidence.length, 1);
    const now = Date.parse('2026-03-01T00:00:00Z');
    const due = await reg.dueForReview(now);
    assert.deepEqual(due.map((d) => d.id).sort(), ['E8:PATCH', 'ISO:A.5.1']);
    const cov = await reg.coverage(now);
    assert.equal(cov.controls, 3);
    assert.deepEqual(cov.frameworks['Essential Eight'], { controls: 2, owned: 2, implemented: 1, overdue: 1 });
    assert.deepEqual(cov.owners, { ops: 1, ciso: 1, sec: 1 });
});

// ----------------------------------------------------------- 894 training

test('governance.training.acknowledgements expire and are invalidated by a new course version', async () => {
    const reg = new TrainingRegister({ store: await newStore() });
    const course = await reg.defineCourse({ name: 'Security awareness', renewDays: 365, requiredRoles: ['*'] }, 'grc');
    const admins = await reg.defineCourse({ name: 'Privileged access handling', requiredRoles: ['admin'] }, 'grc');
    await assert.rejects(() => reg.acknowledge(1, course.id, {}), (e) => e.status === 400);
    await assert.rejects(() => reg.acknowledge(1, course.id, { attestation: 'I have read it', version: 7 }), (e) => e.status === 409);
    const ack = await reg.acknowledge(1, course.id, { attestation: 'I have completed the course and will follow the policy', ip: '203.0.113.1' });
    assert.equal(ack.version, 1);
    assert.match(ack.attestationHash, /^[a-f0-9]{64}$/);
    let st = await reg.status(1);
    assert.deepEqual(st.map((s) => s.state), ['current', 'outstanding']);
    assert.equal((await reg.status(1, Date.now() + 366 * day))[0].state, 'expired');
    await reg.republish(course.id, 'grc', { name: 'Security awareness 2027' });
    st = await reg.status(1);
    assert.equal(st[0].state, 'superseded');
    assert.equal(st[0].version, 2);
    const c = await reg.compliance([{ id: 1, role: 'user' }, { id: 2, role: 'admin' }]);
    assert.equal(c.compliant, 0);
    assert.deepEqual(c.rows[0].outstanding, [{ courseId: course.id, state: 'superseded' }]);
    assert.equal(c.rows[1].outstanding.length, 2);
    await reg.acknowledge(1, course.id, { attestation: 'read v2' });
    assert.equal((await reg.compliance([{ id: 1, role: 'user' }])).rate, 100);
    assert.ok(admins.id);
});

// --------------------------------------------------- 895 access certification

test('governance.accessCertification.campaign seals reviewer decisions into hashed evidence', async () => {
    const ac = new AccessCertification({ store: await newStore() });
    const c = await ac.start({ name: 'Q1 admin review', reviewer: 'alice', entries: [{ userId: 'bob', resource: 'prod-db', access: 'admin' }, { userId: 'alice', resource: 'prod-db', access: 'admin' }, { userId: 'carol', resource: 'billing', access: 'read' }] }, 'grc');
    assert.equal(c.status, 'open');
    assert.equal(c.entries.length, 3);
    const [bob, alice, carol] = c.entries;
    await assert.rejects(() => ac.decide(c.id, bob.id, 'keep', 'mallory'), (e) => e.status === 403);
    await assert.rejects(() => ac.decide(c.id, alice.id, 'keep', 'alice'), (e) => /own access/.test(e.message));
    await assert.rejects(() => ac.decide(c.id, bob.id, 'maybe', 'alice'), (e) => e.status === 400);
    await ac.decide(c.id, bob.id, 'revoke', 'alice', 'left the team');
    await ac.decide(c.id, carol.id, 'keep', 'alice');
    await assert.rejects(() => ac.complete(c.id, 'alice'), (e) => /pending/.test(e.message));
    // Alice's own entry needs another reviewer: reassign and decide.
    await ac.campaigns.update(c.id, { reviewer: 'dave' }, 'grc');
    await ac.decide(c.id, alice.id, 'keep', 'dave');
    const revoked = [];
    const done = await ac.complete(c.id, 'dave', async (entry) => { revoked.push(entry.userId); return 'revoked'; });
    assert.equal(done.status, 'completed');
    assert.deepEqual(revoked, ['bob']);
    assert.equal(done.evidence.kept, 2);
    assert.equal(done.evidence.revoked, 1);
    const ev = await ac.evidence(c.id);
    assert.equal(ev.intact, true);
    assert.match(ev.hash, /^[a-f0-9]{64}$/);
    assert.deepEqual(await ac.overdue(Date.now() + 30 * day), []);
    const late = await ac.start({ name: 'late', reviewer: 'x', entries: [{ userId: 'y', resource: 'r', access: 'a' }], days: 1 }, 'grc');
    assert.deepEqual((await ac.overdue(Date.now() + 3 * day)).map((o) => [o.id, o.pending]), [[late.id, 1]]);
});

// ------------------------------------------------------ 900 policy acceptance

test('governance.policyAcceptance.tracking invalidates acceptances when a policy is republished', async () => {
    const pa = new PolicyAcceptance({ store: await newStore() });
    const aup = await pa.publish({ id: 'aup', name: 'Acceptable use', text: 'Do not share credentials.', requiredRoles: ['*'] }, 'grc');
    await pa.publish({ id: 'admin-code', name: 'Administrator code of conduct', text: 'Use break-glass only when needed.', requiredRoles: ['admin'] }, 'grc');
    assert.equal(aup.version, 1);
    await assert.rejects(() => pa.accept(1, 'aup', { textHash: 'deadbeef' }), (e) => e.status === 409);
    const acc = await pa.accept(1, 'aup', { textHash: aup.textHash, ip: '203.0.113.9' });
    assert.equal(acc.textHash, aup.textHash);
    assert.deepEqual((await pa.status(1)).map((s) => s.state), ['accepted', 'outstanding']);
    const v2 = await pa.publish({ id: 'aup', name: 'Acceptable use', text: 'Do not share credentials. Report phishing.' }, 'grc');
    assert.equal(v2.version, 2);
    assert.notEqual(v2.textHash, aup.textHash);
    assert.equal((await pa.status(1))[0].state, 'outdated');
    await assert.rejects(() => pa.accept(1, 'aup', { version: 1 }), (e) => e.status === 409);
    const report = await pa.report([{ id: 1, role: 'user' }, { id: 2, role: 'admin' }]);
    assert.equal(report.policies, 2);
    assert.equal(report.complete, 0);
    assert.deepEqual(report.rows[0].outstanding, [{ policyId: 'aup', state: 'outdated' }]);
    assert.equal(report.rows[1].outstanding.length, 2);
    await pa.accept(1, 'aup', {});
    assert.equal((await pa.report([{ id: 1, role: 'user' }])).complete, 1);
});

// ------------------------------------------------------ 896, 897 retention

test('governance.retention.simulate reports expiries per rule without changing anything', async () => {
    const store = await newStore();
    const now = Date.parse('2026-06-01T00:00:00Z');
    const at = (d) => new Date(now - d * day).toISOString();
    await store.set('log_1', { msg: 'a', at: at(100) });
    await store.set('log_2', { msg: 'b', at: at(10) });
    await store.set('log_3', { msg: 'undated' });
    await store.set('lead_1', { email: 'x@y.co', name: 'X', createdAt: at(800), value: 10 });
    await store.set('lead_2', { email: 'z@y.co', createdAt: at(800) });
    await store.set('job_1', { kw: 6.6, updatedAt: at(3000) });
    await store.set('governance_audit', { entries: [] });
    const engine = new RetentionEngine({ store, legalHolds: ['lead_2'], rules: [
        { id: 'logs-90d', dataset: 'log_', retainDays: 90, action: 'delete', dateField: 'at' },
        { id: 'leads-2y', dataset: '/^lead_/', retainDays: 730, action: 'anonymise' },
        { id: 'jobs-7y', dataset: 'job_', retainDays: 2555, action: 'archive' }
    ] });
    assert.throws(() => engine.addRule({ id: 'bad', dataset: 'x', retainDays: -1, action: 'shred' }), (e) => e.errors.length === 2);
    assert.equal(referenceDate({ updatedAt: '2026-01-01T00:00:00Z' }, {}), Date.parse('2026-01-01T00:00:00Z'));
    const sim = await engine.simulate(now);
    assert.equal(sim.scanned, 6);
    assert.equal(sim.unmatched, 0);
    assert.equal(sim.enforced, false);
    const byRule = Object.fromEntries(sim.rules.map((r) => [r.rule, r]));
    assert.deepEqual([byRule['logs-90d'].matched, byRule['logs-90d'].expired, byRule['logs-90d'].undated], [3, 1, 1]);
    assert.deepEqual([byRule['leads-2y'].expired, byRule['leads-2y'].held], [1, 1]);
    assert.equal(byRule['jobs-7y'].expired, 1);
    assert.equal(sim.actions, 3);
    assert.ok(sim.bytesReclaimable > 0);
    assert.deepEqual(sim.candidates.map((c) => [c.key, c.action]), [['job_1', 'archive'], ['lead_1', 'anonymise'], ['lead_2', 'hold'], ['log_1', 'delete'], ['log_3', 'skip']]);
    assert.equal((await store.keys()).length, 7); // untouched
    assert.equal((await store.get('log_1')).msg, 'a');
});

test('governance.retention.enforce is a dry run unless enabled, then applies and verifies', async () => {
    const store = await newStore();
    const audit = [];
    const now = Date.parse('2026-06-01T00:00:00Z');
    const at = (d) => new Date(now - d * day).toISOString();
    await store.set('log_1', { msg: 'a', at: at(100) });
    await store.set('lead_1', { email: 'x@y.co', phone: '0412345678', name: 'X', createdAt: at(800), value: 10 });
    await store.set('job_1', { kw: 6.6, updatedAt: at(3000) });
    const rules = [
        { id: 'logs-90d', dataset: 'log_', retainDays: 90, action: 'delete' },
        { id: 'leads-2y', dataset: 'lead_', retainDays: 730, action: 'anonymise' },
        { id: 'jobs-7y', dataset: 'job_', retainDays: 2555, action: 'archive' }
    ];
    const off = new RetentionEngine({ store, rules, enforced: false, audit: (e) => audit.push(e) });
    const dry = await off.enforce({ now });
    assert.equal(dry.dryRun, true);
    assert.equal(dry.planned, 3);
    assert.equal(dry.applied, 0);
    assert.equal(dry.verified, null);
    assert.equal((await store.get('log_1')).msg, 'a');
    const on = new RetentionEngine({ store, rules, enforced: true, audit: (e) => audit.push(e) });
    assert.equal((await on.enforce({ now, dryRun: true })).applied, 0);
    const run = await on.enforce({ now, actor: 'scheduler' });
    assert.equal(run.dryRun, false);
    assert.equal(run.applied, 3);
    assert.deepEqual(run.byAction, { archive: 1, anonymise: 1, delete: 1 });
    assert.equal(run.verified, true);
    assert.deepEqual(run.residual, []);
    assert.match(run.hash, /^[a-f0-9]{64}$/);
    assert.equal(await store.get('log_1'), null);
    assert.equal(await store.get('job_1'), null);
    assert.equal((await store.get('archive__job_1')).kw, 6.6);
    const lead = await store.get('lead_1');
    assert.equal(lead.email, '[expired]');
    assert.equal(lead.phone, '[expired]');
    assert.equal(lead.value, 10);
    assert.ok(lead.anonymisedAt);
    assert.equal((await on.enforce({ now })).planned, 0);
    assert.deepEqual(audit.map((e) => [e.type, e.details.dryRun]), [['retention.enforced', true], ['retention.enforced', true], ['retention.enforced', false], ['retention.enforced', false]]);
    // force applies even when the policy is off (an operator-confirmed run).
    await store.set('log_9', { at: at(500) });
    assert.equal((await off.enforce({ now, force: true })).applied, 1);
});
