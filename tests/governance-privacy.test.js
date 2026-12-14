'use strict';

require('./helpers');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const http = require('http');
const { tempDir } = require('./helpers');
const StateStore = require('../src/data/StateStore');
const sensitive = require('../src/governance/sensitive');
const { DataRequestWorkflow } = require('../src/governance/dsar');
const { ResidencyController, ResidencyError, ProcessingInventory, SubprocessorRegister, PiaRegister } = require('../src/governance/residency');
const { BreachWorkflow } = require('../src/governance/breach');

const newStore = async () => new StateStore(tempDir()).init();

// ------------------------------------------------------- 861–863 sensitive

test('governance.sensitive.classify recognises Australian identifiers by shape and check digit', () => {
    const { classifyValue, classifyField, isValidTfn, isValidAbn, luhn } = sensitive;
    assert.equal(isValidTfn('123 456 782'), true);
    assert.equal(isValidTfn('123456789'), false);
    assert.equal(isValidAbn('51 824 753 556'), true);
    assert.equal(isValidAbn('51 824 753 557'), false);
    assert.equal(luhn('4111 1111 1111 1111'), true);
    assert.deepEqual(classifyValue('jane@example.com'), ['email']);
    assert.deepEqual(classifyValue('0412 345 678'), ['phone']);
    assert.deepEqual(classifyValue('+61 2 9876 5432'), ['phone']);
    assert.deepEqual(classifyValue('12 Sunshine Road'), ['address']);
    assert.deepEqual(classifyValue('Unit 3/45 Harbour St'), ['address']);
    assert.deepEqual(classifyValue('123456782'), ['tfn']);
    assert.deepEqual(classifyValue('51824753556'), ['abn']);
    assert.deepEqual(classifyValue('062-000 12345678'), ['bankAccount']);
    assert.deepEqual(classifyValue('4111 1111 1111 1111'), ['card']);
    assert.deepEqual(classifyValue('10.1.2.3'), ['ip']);
    assert.deepEqual(classifyValue('hello world'), []);
    assert.deepEqual(classifyValue(42), []);
    assert.deepEqual(classifyField('dateOfBirth', '1980-01-01'), ['dob']);
    assert.deepEqual(classifyField('password_hash', '$2a$12$abcdefghijklmnopqrstuv'), ['password']);
    assert.deepEqual(classifyField('customerEmail', 'a@b.co').sort(), ['email']);
    const hits = sensitive.classifyObject({ customer: { firstName: 'Jane', email: 'jane@example.com', tfn: '123456782' }, totals: { amount: 1200 }, tags: ['x'] });
    assert.deepEqual(hits.map((h) => h.path), ['customer.firstName', 'customer.email', 'customer.tfn']);
    assert.equal(hits[2].level, 'restricted');
});

test('governance.sensitive.masking keeps values recognisable and the middleware spares privileged roles', async () => {
    const { mask, maskObject, maskingMiddleware } = sensitive;
    assert.equal(mask('jane@example.com', ['email']), 'j***@example.com');
    assert.equal(mask('0412 345 678', ['phone']), '**** *** 678');
    assert.equal(mask('123456782', ['tfn']), '*******82');
    assert.equal(mask('secret', ['password']), '[redacted]');
    const masked = maskObject({ email: 'jane@example.com', phone: '0412345678', amount: 10, nested: [{ address: '12 Sunshine Road' }], abn: '51824753556' });
    assert.equal(masked.email, 'j***@example.com');
    assert.equal(masked.amount, 10);
    assert.equal(masked.nested[0].address, '[address withheld]');
    assert.equal(masked.abn, '********556');
    assert.equal(maskObject({ abn: '51824753556' }, { allowCategories: ['abn'] }).abn, '51824753556');
    const app = express();
    app.use((req, res, next) => { req.user = { role: req.headers['x-role'] }; next(); });
    app.get('/c', maskingMiddleware(), (req, res) => res.json({ email: 'jane@example.com', n: 1 }));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        const u = await fetch(`${base}/c`, { headers: { 'x-role': 'user' } });
        assert.equal(u.headers.get('x-data-masked'), '1');
        assert.equal((await u.json()).email, 'j***@example.com');
        const a = await fetch(`${base}/c`, { headers: { 'x-role': 'admin' } });
        assert.equal(a.headers.get('x-data-masked'), null);
        assert.equal((await a.json()).email, 'jane@example.com');
    } finally { server.close(); }
});

test('governance.sensitive.discovery inventories personal data without copying values', async () => {
    const store = await newStore();
    await store.set('customer_1', { name: 'Jane', email: 'jane@example.com', phone: '0412345678', notes: 'ok' });
    await store.set('customer_2', { name: 'Bob', email: 'bob@example.com', tfn: '123456782' });
    await store.set('job_9', { site: { address: '12 Sunshine Road' }, kw: 6.6 });
    await store.set('governance_audit', { entries: [{ actor: 'x@y.z' }] });
    const report = await sensitive.discoverPersonalData(store, { declared: [{ entity: 'customer', field: 'email', category: 'email' }, { entity: 'customer', field: 'passport' }] });
    assert.equal(report.keys, 3);
    const ids = report.fields.map((f) => f.id).sort();
    assert.deepEqual(ids, ['customer.email', 'customer.name', 'customer.phone', 'customer.tfn', 'job.site.address']);
    assert.equal(report.fields.find((f) => f.id === 'customer.email').occurrences, 2);
    assert.equal(report.fields.find((f) => f.id === 'customer.email').declared, true);
    assert.equal(report.undeclared.length, 4);
    assert.deepEqual(report.missing.map((m) => m.field), ['passport']);
    assert.equal(JSON.stringify(report).includes('jane@example.com'), false);
    assert.equal(report.byCategory.email, 2);
});

// ------------------------------------------------------ 864–867, 898 DSAR

async function seededWorkflow() {
    const store = await newStore();
    const audit = [];
    await store.set('customer_1', { name: 'Jane Citizen', email: 'Jane@Example.com', phone: '0412345678', consents: { marketing: true, analytics: true } });
    await store.set('job_7', { customerId: 1, ownerEmail: 'jane@example.com', site: { address: '12 Sunshine Road' }, kw: 6.6 });
    await store.set('job_8', { customerId: 2, ownerEmail: 'other@example.com', kw: 5 });
    const wf = new DataRequestWorkflow({ store, audit: (e) => audit.push(e.type) });
    return { store, wf, audit };
}

test('governance.dsar.access exports every record about the subject with a 30-day deadline', async () => {
    const { wf, audit } = await seededWorkflow();
    const req = await wf.open({ type: 'access', subject: { email: 'jane@example.com', userId: 1 }, receivedAt: '2026-03-01T00:00:00Z' });
    assert.equal(req.status, 'received');
    assert.equal(req.dueAt, '2026-03-31T00:00:00.000Z');
    await assert.rejects(() => wf.open({ type: 'bogus', subject: { email: 'x@y.z' } }), (e) => e.status === 400);
    const found = await wf.locate(req.subject);
    assert.deepEqual(found.map((m) => m.key).sort(), ['customer_1', 'job_7']);
    assert.deepEqual(found.find((m) => m.key === 'job_7').paths, ['customerId', 'ownerEmail']);
    const pkg = await wf.fulfilAccess(req.id, 'dpo');
    assert.equal(pkg.records.length, 2);
    assert.equal(pkg.records.find((r) => r.key === 'customer_1').data.phone, '0412345678');
    assert.match(pkg.digest, /^[a-f0-9]{64}$/);
    assert.equal(wf.requests.get(req.id).status, 'completed');
    assert.deepEqual(audit, ['privacy.request.opened', 'privacy.access.exported']);
    const deadlines = await wf.deadlines(Date.parse('2026-04-10T00:00:00Z'));
    assert.equal(deadlines.open, 0);
    const late = await wf.open({ type: 'access', subject: { email: 'late@example.com' }, receivedAt: '2026-03-01T00:00:00Z' });
    const d2 = await wf.deadlines(Date.parse('2026-04-10T00:00:00Z'));
    assert.equal(d2.overdue[0].id, late.id);
    assert.equal(d2.overdue[0].daysOverdue, 10);
    await wf.extend(late.id, 30, 'complex request', 'dpo');
    assert.equal((await wf.deadlines(Date.parse('2026-04-10T00:00:00Z'))).overdue.length, 0);
    await assert.rejects(() => wf.extend(late.id, 5, '', 'dpo'), (e) => e.status === 400);
    await wf.transition(late.id, 'rejected', 'dpo', 'identity not verified');
    await assert.rejects(() => wf.transition(late.id, 'completed', 'dpo'), (e) => e.status === 409);
});

test('governance.dsar.correction patches the record and audits before/after hashes', async () => {
    const { wf, store, audit } = await seededWorkflow();
    const req = await wf.open({ type: 'correction', subject: { email: 'jane@example.com' } });
    const done = await wf.applyCorrection(req.id, [{ key: 'customer_1', path: 'phone', value: '0499999999' }, { key: 'job_7', path: 'site.address', value: '14 Sunshine Road' }], 'dpo');
    assert.equal(done.status, 'completed');
    assert.equal(done.corrections[0].before, '0412345678');
    assert.equal((await store.get('customer_1')).phone, '0499999999');
    assert.equal((await store.get('job_7')).site.address, '14 Sunshine Road');
    assert.equal(audit.filter((t) => t === 'privacy.correction.applied').length, 2);
    await assert.rejects(() => wf.applyCorrection(req.id, { key: 'nope', path: 'x', value: 1 }, 'dpo'), (e) => e.status === 404);
});

test('governance.dsar.deletion redacts personal fields and the verification report proves it', async () => {
    const { wf, store } = await seededWorkflow();
    const req = await wf.open({ type: 'deletion', subject: { email: 'jane@example.com', userId: 1 } });
    await assert.rejects(() => wf.verifyDeletion(req.id, 'dpo'), (e) => e.status === 409);
    const executed = await wf.executeDeletion(req.id, 'dpo');
    assert.equal(executed.deletion.manifest.length, 2);
    const customer = await store.get('customer_1');
    assert.equal(customer.email, '[deleted]');
    assert.equal(customer.phone, '[deleted]');
    assert.equal(customer.name, '[deleted]');
    const job = await store.get('job_7');
    assert.equal(job.kw, 6.6); // business data survives
    assert.equal(job.ownerEmail, '[deleted]');
    assert.equal(job.site.address, '[deleted]');
    assert.equal((await store.get('job_8')).ownerEmail, 'other@example.com');
    const report = await wf.verifyDeletion(req.id, 'dpo');
    assert.equal(report.verified, true);
    assert.equal(report.residual.length, 0);
    assert.match(report.attestation, /^[a-f0-9]{64}$/);
    assert.equal(wf.requests.get(req.id).status, 'completed');
    // A residual copy makes the report fail honestly.
    await store.set('backup_1', { email: 'jane@example.com' });
    const bad = await wf.verifyDeletion(req.id, 'dpo').catch((e) => e);
    assert.equal(bad.verified, false);
    assert.deepEqual(bad.residual.map((r) => r.key), ['backup_1']);
    // Remove mode deletes whole records.
    const req2 = await wf.open({ type: 'deletion', subject: { email: 'other@example.com' } });
    await wf.executeDeletion(req2.id, 'dpo', { mode: 'remove' });
    assert.equal(await store.get('job_8'), null);
});

test('governance.dsar.consentWithdrawal propagates to handlers and stored consent flags', async () => {
    const { wf, store } = await seededWorkflow();
    const unsubscribed = [];
    wf.onConsentWithdrawn('marketing', async (subject) => { unsubscribed.push(subject.email); return 'removed from list'; });
    wf.onConsentWithdrawn('analytics', async () => { throw new Error('analytics vendor down'); });
    await wf.recordConsent({ email: 'jane@example.com' }, 'marketing', true);
    const req = await wf.open({ type: 'consent_withdrawal', subject: { email: 'jane@example.com' } });
    const done = await wf.withdrawConsent(req.id, ['marketing', 'analytics'], 'dpo');
    assert.equal(done.status, 'in_progress'); // analytics handler failed, so not complete
    assert.deepEqual(unsubscribed, ['jane@example.com']);
    assert.equal(done.withdrawal[0].recordsUpdated, 1);
    assert.equal(done.withdrawal[1].ok, false);
    assert.deepEqual((await store.get('customer_1')).consents, { marketing: false, analytics: false });
    const status = await wf.consentStatus({ email: 'jane@example.com' });
    assert.deepEqual(status.map((s) => [s.purpose, s.status]).sort(), [['analytics', 'withdrawn'], ['marketing', 'withdrawn']]);
    assert.equal((await wf.consents.list()).length, 2);
});

// ------------------------------------------------------ 868–872 residency

test('governance.residency.enforce refuses offshore writes without an approved transfer and logs transfers', async () => {
    const store = await newStore();
    const events = [];
    const rc = new ResidencyController({ store, homeRegion: 'au', allowedRegions: ['au', 'nz'], audit: (e) => events.push(e.type) });
    await rc.write('au', 'customer_1', { name: 'Jane' });
    await rc.write('nz', 'customer_2', { name: 'Kiri' });
    assert.equal((await rc.read('au', 'customer_1')).region, 'au');
    await assert.rejects(() => rc.write('us', 'customer_3', { name: 'Bob' }), ResidencyError);
    assert.deepEqual(events, ['residency.write.refused']);
    await assert.rejects(() => rc.recordTransfer({ dataset: 'customer', from: 'au', to: 'us', mechanism: 'handshake' }, 'dpo'), (e) => e.status === 400);
    const t = await rc.recordTransfer({ dataset: 'customer', from: 'au', to: 'us', mechanism: 'scc', purpose: 'support tooling', recipient: 'HelpDesk Inc' }, 'dpo');
    assert.equal(t.status, 'pending');
    await assert.rejects(() => rc.write('us', 'customer_3', { name: 'Bob' }), ResidencyError); // pending is not approved
    await assert.rejects(() => rc.approveTransfer(t.id, 'dpo'), (e) => e.status === 403);
    await rc.approveTransfer(t.id, 'ciso');
    await rc.write('us', 'customer_3', { name: 'Bob' }, 'support');
    const log = await rc.transferLog();
    assert.equal(log.length, 1);
    assert.equal(log[0].transferId, t.id);
    assert.equal(log[0].mechanism, 'scc');
    await rc.revokeTransfer(t.id, 'ciso', 'vendor dropped');
    await assert.rejects(() => rc.write('us', 'customer_4', { name: 'Zed' }), ResidencyError);
    const s = await rc.summary();
    assert.deepEqual(s.recordsByRegion, { au: 1, nz: 1, us: 1 });
    assert.equal(s.transferEvents, 1);
    assert.deepEqual(await rc.keys('au'), ['customer_1']);
});

test('governance.residency.inventory flags activities needing a PIA and subprocessors due for review', async () => {
    const store = await newStore();
    const inv = new ProcessingInventory({ store, allowedRegions: ['au'] });
    await assert.rejects(() => inv.add({ name: 'x', purpose: 'y', lawfulBasis: 'vibes', categories: [], retention: '1y' }), (e) => e.errors.length === 2);
    await inv.add({ name: 'Billing', purpose: 'invoice customers', lawfulBasis: 'contract', categories: ['contact', 'financial'], retention: '7 years', region: 'au' });
    await inv.add({ name: 'Analytics', purpose: 'usage stats', lawfulBasis: 'legitimate_interest', categories: ['usage'], retention: '2 years', recipients: [{ name: 'Metrics Co', region: 'us' }], subjectsEstimate: 20000 });
    await inv.add({ name: 'Newsletter', purpose: 'marketing', lawfulBasis: 'consent', categories: ['contact'], retention: 'until withdrawn' });
    const needs = await inv.requiringPia();
    assert.deepEqual(needs.map((n) => [n.name, n.reasons]), [['Billing', ['sensitive categories']], ['Analytics', ['offshore recipient', 'large scale']]]);
    assert.equal((await inv.export()).byLawfulBasis.consent, 1);

    const subs = new SubprocessorRegister({ store, reviewIntervalDays: 365 });
    const a = await subs.add({ name: 'CloudHost', service: 'hosting', location: 'au', status: 'active', dpaSigned: true, dpaDate: '2025-01-01', reviewedAt: '2025-01-01T00:00:00Z' });
    await subs.add({ name: 'MailSend', service: 'email', location: 'us', status: 'active', dpaSigned: false });
    await assert.rejects(() => subs.add({ name: 'X', service: 'y', location: 'au', dpaSigned: true }), (e) => e.status === 400);
    assert.deepEqual((await subs.withoutDpa()).map((s) => s.name), ['MailSend']);
    const due = await subs.dueForReview('2026-06-01T00:00:00Z');
    assert.deepEqual(due.map((d) => d.name).sort(), ['CloudHost', 'MailSend']);
    await subs.review(a.id, 'ciso', 'fine');
    assert.deepEqual((await subs.dueForReview('2026-06-01T00:00:00Z')).map((d) => d.name), ['MailSend']);
});

test('governance.residency.pia scores risks and needs an independent approver', async () => {
    const store = await newStore();
    const pias = new PiaRegister({ store });
    const pia = await pias.add({ name: 'Smart meter ingestion', risks: [
        { description: 'Re-identification from interval data', likelihood: 4, impact: 4 },
        { description: 'Vendor breach', likelihood: 2, impact: 5, mitigation: 'encryption at rest', residualLikelihood: 1, residualImpact: 3 }
    ] }, 'alice');
    let a = pias.assess(pia);
    assert.equal(a.inherentScore, 16); assert.equal(a.inherentRating, 'critical');
    assert.equal(a.residualScore, 16); assert.equal(a.unmitigated, 1);
    await assert.rejects(() => pias.approve(pia.id, 'bob'), (e) => e.status === 409); // not in review
    await pias.submit(pia.id, 'alice');
    await assert.rejects(() => pias.approve(pia.id, 'alice'), (e) => e.status === 403);
    await assert.rejects(() => pias.approve(pia.id, 'bob'), (e) => /no mitigation/.test(e.message));
    const risks = pia.risks.map((r, i) => (i === 0 ? { ...r, mitigation: 'aggregate to hourly', residualLikelihood: 2, residualImpact: 2 } : r));
    await pias.update(pia.id, { risks }, 'alice');
    const approved = await pias.approve(pia.id, 'bob');
    assert.equal(approved.status, 'approved');
    assert.equal(approved.residualRating, 'low');
    a = pias.assess(approved);
    assert.equal(a.residualScore, 4);
    await assert.rejects(() => pias.add({ name: 'bad', risks: [{ likelihood: 9, impact: 0 }] }), (e) => e.errors.length === 3);
});

// ---------------------------------------------------------- 873–875 breach

test('governance.breach.workflow walks the states and the 72-hour timer tracks notification', async () => {
    const store = await newStore();
    const audit = [];
    const wf = new BreachWorkflow({ store, audit: (e) => audit.push(e) });
    const b = await wf.open({ title: 'Leaked export', severity: 'high', detectedAt: '2026-05-01T00:00:00Z', categories: ['contact'], affectedRecords: 120 }, 'oncall');
    assert.equal(b.status, 'detected');
    assert.equal(b.notifyBy, '2026-05-04T00:00:00.000Z');
    let t = wf.timer(b, Date.parse('2026-05-02T12:00:00Z'));
    assert.equal(t.elapsedHours, 36); assert.equal(t.remainingHours, 36); assert.equal(t.stage, 'open');
    t = wf.timer(b, Date.parse('2026-05-03T12:00:00Z'));
    assert.equal(t.stage, 'urgent');
    t = wf.timer(b, Date.parse('2026-05-05T00:00:00Z'));
    assert.equal(t.overdue, true); assert.equal(t.stage, 'overdue');
    await assert.rejects(() => wf.transition(b.id, 'notified', 'oncall'), (e) => e.status === 409);
    await wf.transition(b.id, 'triage', 'oncall');
    await wf.transition(b.id, 'contained', 'oncall', 'bucket made private');
    await assert.rejects(() => wf.notify(b.id, {}, 'dpo'), (e) => e.status === 409);
    const assessed = await wf.assess(b.id, { likelyHarm: true, affectedCount: 118, rationale: 'contact details exposed' }, 'dpo');
    assert.equal(assessed.assessment.notifiable, true);
    assert.equal(assessed.affectedRecords, 118);
    const notified = await wf.notify(b.id, { authority: 'OAIC', reference: 'NDB-1', sentAt: '2026-05-03T20:00:00Z', individualsNotified: 118 }, 'dpo');
    assert.equal(notified.notification.onTime, true);
    assert.equal(wf.timer(notified, Date.parse('2026-06-01T00:00:00Z')).running, false);
    await wf.transition(b.id, 'closed', 'dpo');
    assert.equal(wf.breaches.get(b.id).timeline.map((e) => e.event).join('>'), 'detected>triage>contained>assessed>notified>closed');
    // A late notification is recorded as late, not hidden.
    const late = await wf.open({ title: 'Lost laptop', severity: 'medium', detectedAt: '2026-05-01T00:00:00Z' }, 'oncall');
    await wf.transition(late.id, 'triage', 'x'); await wf.transition(late.id, 'contained', 'x');
    await wf.assess(late.id, { likelyHarm: true }, 'dpo');
    const ln = await wf.notify(late.id, { sentAt: '2026-05-06T00:00:00Z', lateReason: 'forensics' }, 'dpo');
    assert.equal(ln.notification.onTime, false);
    const dash = await wf.dashboard(Date.parse('2026-05-10T00:00:00Z'));
    assert.equal(dash.total, 2); assert.equal(dash.lateNotifications, 1); assert.equal(dash.byStatus.closed, 1);
    assert.ok(audit.some((e) => e.type === 'breach.notified' && e.outcome === 'failure'));
});

test('governance.breach.evidence is content-addressed with custody and tamper verification', async () => {
    const store = await newStore();
    const wf = new BreachWorkflow({ store, maxEvidenceBytes: 1024 });
    const b = await wf.open({ title: 'Phish', severity: 'low' }, 'oncall');
    const ev = await wf.attachEvidence(b.id, { name: 'headers.txt', content: 'Received: from evil.example', contentType: 'text/plain', collectedBy: 'forensics' }, 'oncall');
    assert.match(ev.sha256, /^[a-f0-9]{64}$/);
    assert.equal(ev.size, 27);
    await assert.rejects(() => wf.attachEvidence(b.id, { name: 'empty', content: '' }, 'x'), (e) => e.status === 400);
    await assert.rejects(() => wf.attachEvidence(b.id, { name: 'big', content: Buffer.alloc(2048) }, 'x'), (e) => e.status === 413);
    const got = await wf.getEvidence(b.id, ev.id, 'auditor');
    assert.equal(got.content.toString(), 'Received: from evil.example');
    assert.deepEqual(wf.breaches.get(b.id).evidence[0].custody.map((c) => c.event), ['attached', 'accessed']);
    assert.equal((await wf.verifyEvidence(b.id)).ok, true);
    const key = wf.evidenceKey(ev.sha256);
    const stored = await store.get(key);
    stored.base64 = Buffer.from('Received: from nice.example').toString('base64');
    await store.set(key, stored);
    const v = await wf.verifyEvidence(b.id);
    assert.equal(v.ok, false);
    assert.notEqual(v.evidence[0].actual, v.evidence[0].expected);
    await wf.transition(b.id, 'closed', 'x');
    await assert.rejects(() => wf.attachEvidence(b.id, { name: 'late', content: 'x' }, 'x'), (e) => e.status === 409);
});
