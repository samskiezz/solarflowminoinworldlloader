'use strict';

// The governance pieces that act on the running server: key ring and encrypted evidence, upload and archive checks,
// central policies, step-up, two-person approvals, audit retention and forwarding, outbound destinations, cookie
// sessions with CSRF, the nonce-protected report, consent, residency, registers, supply chain, access certification
// and tenancy.
const { tempDir, startServer } = require('./helpers');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const express = require('express');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { execFileSync } = require('child_process');
const jwt = require('jsonwebtoken');
const config = require('../src/config');
const StateStore = require('../src/data/StateStore');
const { issueReauthToken } = require('../src/governance/stepup');
const { buildZip } = require('../src/governance/uploads');
const release = require('../src/governance/release');

const S = StateStore.StateStore || StateStore;
const person = (role, id, extra = {}) => ({ userId: id, email: `${role}${id}@example.test`, role, ...extra });
const ADMIN = person('admin', 1); const ADMIN2 = person('admin', 9); const AUDITOR = person('auditor', 3); const USER = person('user', 2); const OTHER = person('user', 5);
const token = (who) => jwt.sign(who, config.auth.jwtSecret, { issuer: config.auth.jwtIssuer, expiresIn: '1h' });
const fresh = (who) => issueReauthToken(who, { secret: config.auth.jwtSecret, issuer: config.auth.jwtIssuer });
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), crypto.randomBytes(64)]);

/** The area on its own port. `dir` lets a second copy start on the same data, as after a restart. */
async function mounted({ env = {}, options = {}, dir = tempDir('governance-more-') } = {}) {
    const store = await new S(dir).init();
    const app = express();
    const area = require('../src/governance/routes').mount(app, { security: new (require('../src/security/SecurityService'))(), config, logger: { info() {}, warn() {}, error() {} }, store }, { env, startForwarding: false, ...options });
    app.use((req, res) => res.status(404).json({ error: 'Not found' }));
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    await area.ready;
    const base = `http://127.0.0.1:${server.address().port}/api/v1/governance`;
    const api = async (method, url, { as = ADMIN, body, raw, headers = {}, stepUp = false, anonymous = false } = {}) => {
        const res = await fetch(base + url, {
            method,
            headers: { ...(anonymous || as === null ? {} : { authorization: `Bearer ${token(as)}` }), ...(body ? { 'content-type': 'application/json' } : {}), ...(raw ? { 'content-type': 'application/octet-stream' } : {}), ...(stepUp ? { 'x-reauth-token': fresh(stepUp === true ? as : stepUp) } : {}), ...headers },
            body: raw || (body ? JSON.stringify(body) : undefined)
        });
        const bytes = Buffer.from(await res.arrayBuffer()); const text = bytes.toString('utf8'); let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
        return { status: res.status, json, text, bytes, headers: res.headers };
    };
    /** Ask, have the second administrator approve, then run it. */
    const approved = async (action, params, reason = 'agreed change') => {
        const asked = await api('POST', '/approvals', { body: { action, params, reason } });
        assert.equal(asked.status, 201, asked.text);
        assert.equal((await api('POST', `/approvals/${asked.json.approval.id}/approve`, { as: ADMIN2 })).status, 200);
        return api('POST', `/approvals/${asked.json.approval.id}/execute`, { stepUp: true });
    };
    return { area, api, approved, store, dir, base, close: async () => { await area.stop(); await new Promise((resolve) => server.close(resolve)); } };
}
const breach = async (site, extra = {}) => (await site.api('POST', '/breaches', { body: { title: 'Laptop lost', severity: 'high', ...extra } })).json.breach;

test('governance.routes.keys evidence is stored encrypted, stays readable across data key and master key rotation, and a wrong key is refused', async () => {
    const KEY = crypto.randomBytes(32).toString('hex'); const NEXT = crypto.randomBytes(32).toString('hex');
    const env = { DATA_ENCRYPTION_KEY: KEY };
    const site = await mounted({ env });
    try {
        const b = await breach(site);
        const first = await site.api('POST', `/breaches/${b.id}/evidence?filename=screen.png`, { raw: PNG });
        assert.equal(first.status, 201, first.text); assert.equal(first.json.encrypted, true);
        const onDisk = fs.readdirSync(site.dir, { recursive: true }).filter((f) => String(f).includes('governance_evidence_')).map((f) => fs.readFileSync(path.join(site.dir, String(f)), 'utf8')).join('');
        assert.ok(onDisk.includes('"envelope"') && !onDisk.includes(PNG.toString('base64')), 'the bytes on disk are not the file');
        const got = await site.api('GET', `/breaches/${b.id}/evidence/${first.json.evidence.id}`);
        assert.equal(got.status, 200); assert.ok(got.bytes.equals(PNG)); assert.equal(got.headers.get('x-evidence-sha256'), first.json.evidence.sha256);

        assert.equal((await site.api('POST', '/keys/data/rotate')).json.error, 'step_up_required', 'rotation needs a fresh password check');
        const rotated = await site.api('POST', '/keys/data/rotate', { stepUp: true });
        assert.equal(rotated.status, 201); assert.equal(rotated.json.key.version, 2);
        const log = Buffer.from('10:02 login from unknown device\n10:03 export started\n');
        const second = await site.api('POST', `/breaches/${b.id}/evidence?filename=access.log`, { raw: log });
        assert.equal(second.status, 201, second.text);
        assert.ok((await site.api('GET', `/breaches/${b.id}/evidence/${first.json.evidence.id}`)).bytes.equals(PNG), 'the old key still opens old evidence');
        const dry = await site.api('POST', '/keys/reencrypt', { body: { dryRun: true } });
        assert.equal(dry.json.reencrypted, 1); assert.equal(dry.json.skipped, 1);
        assert.equal((await site.api('POST', '/keys/reencrypt', { body: {} })).json.reencrypted, 1);
        assert.equal((await site.api('POST', '/keys/reencrypt', { body: {} })).json.reencrypted, 0, 'everything is on the current key');

        // The master key changes only with a second administrator and the new key supplied in the environment.
        const asked = await site.api('POST', '/approvals', { body: { action: 'keys.rotateMaster', reason: 'yearly rotation' } });
        assert.equal((await site.api('POST', `/approvals/${asked.json.approval.id}/approve`)).status, 403, 'the person who asked cannot approve');
        assert.equal((await site.api('POST', `/approvals/${asked.json.approval.id}/approve`, { as: AUDITOR })).status, 403);
        assert.equal((await site.api('POST', `/approvals/${asked.json.approval.id}/approve`, { as: ADMIN2 })).status, 200);
        env.DATA_ENCRYPTION_KEY_NEXT = NEXT;
        const done = await site.api('POST', `/approvals/${asked.json.approval.id}/execute`, { stepUp: true });
        assert.equal(done.status, 200, done.text); assert.equal(done.json.approval.status, 'executed');
        const status = (await site.api('GET', '/keys', { as: AUDITOR })).json;
        assert.equal(status.usable, true); assert.equal(status.activeMasterKeyId, done.json.approval.result.id);
        assert.ok(!JSON.stringify(status).includes(KEY) && !JSON.stringify(status).includes(NEXT) && !JSON.stringify(status).includes('"wrapped"') && !JSON.stringify(status).includes('ciphertext'), 'no key material is returned');
        assert.equal((await site.api('GET', `/breaches/${b.id}/evidence`, { as: AUDITOR })).json.verification.ok, true);

        const secrets = await site.api('GET', '/secrets', { as: AUDITOR });
        assert.deepEqual(secrets.json.secrets.map((s) => [s.name, s.set]), [['DATA_ENCRYPTION_KEY', true], ['DATA_ENCRYPTION_KEY_NEXT', true], ['AUDIT_FORWARD_TOKEN', false]]);
        const reads = await site.api('GET', '/secrets/access-log?name=DATA_ENCRYPTION_KEY', { as: AUDITOR });
        assert.equal(reads.json.accesses[0].details.purpose, 'load the data encryption key'); assert.equal(reads.json.accesses[0].outcome, 'success');
        assert.ok(!secrets.text.includes(KEY) && !reads.text.includes(KEY));

        // After a restart with the new key in place everything opens; with a wrong key nothing does.
        const restarted = await mounted({ env: { DATA_ENCRYPTION_KEY: NEXT }, dir: site.dir });
        try { assert.ok((await restarted.api('GET', `/breaches/${b.id}/evidence/${first.json.evidence.id}`)).bytes.equals(PNG)); } finally { await restarted.close(); }
        const wrong = await mounted({ env: { DATA_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex') }, dir: site.dir });
        try {
            assert.equal((await wrong.api('GET', '/keys')).json.usable, false);
            assert.equal((await wrong.api('GET', `/breaches/${b.id}/evidence/${first.json.evidence.id}`)).status, 503);
            assert.equal((await wrong.api('POST', '/keys/data/rotate', { stepUp: true })).status, 503);
        } finally { await wrong.close(); }
    } finally { await site.close(); }
    const plain = await mounted({});
    try {
        assert.equal((await plain.api('GET', '/keys')).json.configured, false);
        const b = await breach(plain);
        assert.equal((await plain.api('POST', `/breaches/${b.id}/evidence?filename=screen.png`, { raw: PNG })).json.encrypted, false);
        assert.equal((await plain.api('POST', '/keys/data/rotate', { stepUp: true })).status, 409);
    } finally { await plain.close(); }
});

test('governance.routes.evidence the real file type is read from the bytes, unsafe archives are refused, and custody is recorded', async () => {
    const site = await mounted({});
    try {
        const b = await breach(site); const up = (name, raw, headers) => site.api('POST', `/breaches/${b.id}/evidence?filename=${encodeURIComponent(name)}`, { raw, headers });
        const exe = Buffer.concat([Buffer.from('MZ'), crypto.randomBytes(40)]);
        const disguised = await up('holiday.png', exe);
        assert.equal(disguised.status, 415); assert.ok(disguised.json.reasons.includes('executable_content') && disguised.json.reasons.includes('extension_mismatch'));
        assert.ok((await up('report.pdf.exe', PNG)).json.reasons.includes('dangerous_extension'));
        assert.ok((await up('scan.png', PNG, { 'content-type': 'application/pdf' })).json.reasons.includes('declared_type_mismatch'));
        assert.ok((await up('blob.dat', Buffer.concat([Buffer.from([1, 0, 2, 0]), crypto.randomBytes(30)]))).json.reasons.includes('unrecognised_binary'));
        assert.ok((await up('page.html', Buffer.from('<!doctype html><script>alert(1)</script>'))).json.reasons.includes('active_content'));
        assert.equal((await up('empty.txt', Buffer.alloc(0))).status, 415);
        assert.equal((await up('notes.png', PNG, {})).status, 201);
        assert.equal((await site.api('POST', `/breaches/${b.id}/evidence?filename=notes.png`, { as: AUDITOR, raw: PNG })).status, 403);

        const traversal = await up('logs.zip', buildZip([{ name: '../../etc/cron.d/job', content: Buffer.from('x') }]));
        assert.equal(traversal.status, 422); assert.equal(traversal.json.issues[0].issue, 'path_traversal');
        const bomb = await up('logs.zip', buildZip([{ name: 'big.txt', content: Buffer.from('a'), declaredUncompressed: 900 * 1024 * 1024 }]));
        assert.equal(bomb.status, 422); assert.ok(bomb.json.issues.some((i) => ['entry_too_large', 'bomb_ratio', 'total_too_large'].includes(i.issue)));
        const nested = await up('logs.zip', buildZip([{ name: 'inner.zip', content: Buffer.from('x') }]));
        assert.equal(nested.status, 422); assert.equal(nested.json.issues[0].issue, 'nested_archive');
        const good = await up('logs.zip', buildZip([{ name: 'auth/access.log', content: Buffer.from('line one\n') }, { name: 'readme.txt', content: Buffer.from('collected by ops') }]));
        assert.equal(good.status, 201, good.text); assert.deepEqual(good.json.archive.names, ['auth/access.log', 'readme.txt']);

        const listed = await site.api('GET', `/breaches/${b.id}/evidence`, { as: AUDITOR });
        assert.equal(listed.json.evidence.length, 2); assert.equal(listed.json.verification.ok, true); assert.ok(!('content' in listed.json.evidence[0]));
        assert.equal((await site.api('GET', `/breaches/${b.id}/evidence/${good.json.evidence.id}`, { as: AUDITOR })).status, 403, 'policy: only an administrator takes evidence out');
        const taken = await site.api('GET', `/breaches/${b.id}/evidence/${good.json.evidence.id}`);
        assert.equal(taken.headers.get('content-type'), 'application/octet-stream'); assert.equal(taken.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(crypto.createHash('sha256').update(taken.bytes).digest('hex'), good.json.evidence.sha256);
        const custody = (await site.api('GET', `/breaches/${b.id}/evidence`)).json.evidence.find((e) => e.id === good.json.evidence.id).custody;
        assert.deepEqual(custody.map((c) => c.event).slice(-1), ['accessed']); assert.equal(custody.at(-1).by, ADMIN.email);
        const refused = (await site.api('GET', '/audit?type=breach.evidence.refused')).json.entries;
        assert.ok(refused.length >= 8, 'every refusal is in the audit log');
        // Altering the stored bytes is caught.
        const key = site.area.breaches.evidenceKey(good.json.evidence.sha256); const stored = await site.store.get(key);
        await site.store.set(key, { ...stored, base64: Buffer.from('altered').toString('base64') });
        const check = (await site.api('GET', `/breaches/${b.id}/evidence`)).json.verification;
        assert.equal(check.ok, false); assert.equal(check.evidence.find((e) => e.id === good.json.evidence.id).ok, false);
    } finally { await site.close(); }
});

test('governance.routes.authz one policy engine decides object by object: your own request, staff with masking, and rules added later', async () => {
    const dir = tempDir('governance-authz-');
    const site = await mounted({ dir });
    try {
        const mine = (await site.api('POST', '/privacy/requests', { as: USER, body: { type: 'access' } })).json.request;
        const own = await site.api('GET', `/privacy/requests/${mine.id}`, { as: USER });
        assert.equal(own.status, 200); assert.equal(own.json.request.subject.email, USER.email);
        const stranger = await site.api('GET', `/privacy/requests/${mine.id}`, { as: OTHER });
        assert.equal(stranger.status, 403); assert.match(stranger.json.reason, /no matching rule/);
        assert.equal((await site.api('GET', `/privacy/requests/${crypto.randomUUID()}`, { as: OTHER })).status, 404);
        assert.equal((await site.api('GET', `/privacy/requests/${mine.id}`, { anonymous: true })).status, 401);
        const byEmail = (await site.api('POST', '/privacy/requests', { body: { type: 'access', subject: { email: OTHER.email.toUpperCase() } } })).json.request;
        assert.equal((await site.api('GET', `/privacy/requests/${byEmail.id}`, { as: OTHER })).status, 200, 'a request filed about you by email is yours too');
        const auditor = await site.api('GET', `/privacy/requests/${mine.id}`, { as: AUDITOR });
        assert.equal(auditor.status, 200); assert.equal(auditor.headers.get('x-data-masked'), '1');
        assert.ok(!auditor.text.includes(USER.email) && auditor.json.request.subject.email.includes('***'));
        const listForAuditor = await site.api('GET', '/privacy/requests', { as: AUDITOR });
        assert.ok(!listForAuditor.text.includes(USER.email)); assert.equal(listForAuditor.json.requests.length, 2);
        assert.ok((await site.api('GET', '/privacy/requests')).text.includes(USER.email), 'an administrator sees the full record');
        assert.ok((await site.api('GET', '/audit?type=authz.denied')).json.entries.some((e) => e.actor === OTHER.email));

        // A rule added later takes effect at once; a deny beats every allow.
        const rule = { effect: 'deny', priority: 50, actions: ['privacy-request:read'], resources: ['privacy-request'], subjects: { role: ['auditor'] }, description: 'Auditors work from the masked list only' };
        assert.equal((await site.api('PUT', '/authz/policies/auditors-list-only', { body: rule })).json.error, 'step_up_required');
        assert.equal((await site.api('PUT', '/authz/policies/auditors-list-only', { body: { ...rule, effect: 'maybe' }, stepUp: true })).status, 400);
        assert.equal((await site.api('PUT', '/authz/policies/auditors-list-only', { body: rule, stepUp: true })).status, 200);
        assert.equal((await site.api('GET', `/privacy/requests/${mine.id}`, { as: AUDITOR })).json.rule, 'auditors-list-only');
        const check = await site.api('POST', '/authz/check', { body: { subject: { role: 'user', key: '2' }, action: 'privacy-request:read', resource: { type: 'privacy-request', ownerKey: '2' } } });
        assert.deepEqual([check.json.effect, check.json.rule], ['allow', 'privacy-request-own-id']);
        assert.equal((await site.api('POST', '/authz/check', { body: { subject: { role: 'user', key: '2' }, action: 'privacy-request:read', resource: { type: 'privacy-request', ownerKey: '7' } } })).json.effect, 'deny');
        assert.equal((await site.api('DELETE', '/authz/policies/privacy-request-staff', { stepUp: true })).status, 409, 'built-in rules stay');
        const again = await mounted({ dir });
        try { assert.ok((await again.api('GET', '/authz/policies', { as: AUDITOR })).json.policies.some((p) => p.id === 'auditors-list-only' && !p.builtIn), 'the rule survives a restart'); } finally { await again.close(); }
        assert.equal((await site.api('DELETE', '/authz/policies/auditors-list-only', { stepUp: true })).status, 200);
        assert.equal((await site.api('GET', `/privacy/requests/${mine.id}`, { as: AUDITOR })).status, 200);
    } finally { await site.close(); }
});

test('governance.routes.approvals a privileged change needs a second administrator and a fresh password check, and old audit entries are pruned without breaking the chain', async () => {
    const site = await mounted({});
    try {
        assert.equal((await site.api('POST', '/approvals', { body: { action: 'audit.setRetention', params: { days: 5 }, reason: 'x' } })).status, 400);
        assert.equal((await site.api('POST', '/approvals', { body: { action: 'drop.everything', reason: 'x' } })).status, 400);
        assert.equal((await site.api('POST', '/approvals', { body: { action: 'audit.setRetention', params: { days: 90 } } })).status, 400, 'a reason is required');
        assert.equal((await site.api('POST', '/approvals', { as: AUDITOR, body: { action: 'audit.setRetention', params: { days: 90 }, reason: 'x' } })).status, 403);
        const asked = (await site.api('POST', '/approvals', { body: { action: 'audit.setRetention', params: { days: 90 }, reason: 'policy says 90 days' } })).json.approval;
        assert.equal((await site.api('POST', `/approvals/${asked.id}/execute`, { stepUp: true })).status, 409, 'nothing runs before approval');
        assert.equal((await site.api('POST', `/approvals/${asked.id}/approve`)).status, 403);
        assert.equal((await site.api('POST', `/approvals/${asked.id}/approve`, { as: ADMIN2 })).status, 200);
        assert.equal((await site.api('POST', `/approvals/${asked.id}/execute`)).json.error, 'step_up_required');
        assert.equal((await site.api('POST', `/approvals/${asked.id}/execute`, { stepUp: ADMIN2 })).json.reason, 'reauth_token_subject_mismatch', 'somebody else\'s proof does not count');
        const ran = await site.api('POST', `/approvals/${asked.id}/execute`, { stepUp: true });
        assert.equal(ran.status, 200); assert.deepEqual(ran.json.approval.result, { retentionDays: 90 });
        assert.equal((await site.api('POST', `/approvals/${asked.id}/execute`, { stepUp: true })).status, 409, 'an approval runs once');
        const other = (await site.api('POST', '/approvals', { body: { action: 'audit.setRetention', params: { days: 30 }, reason: 'shorter' } })).json.approval;
        assert.equal((await site.api('POST', `/approvals/${other.id}/reject`, { as: ADMIN2, body: { reason: 'too short' } })).json.approval.status, 'rejected');
        const types = (await site.api('GET', '/audit?type=approval.*')).json.entries.map((e) => e.type);
        for (const t of ['approval.requested', 'approval.approved', 'approval.executed', 'approval.rejected']) assert.ok(types.includes(t), t);
        assert.ok((await site.api('GET', '/audit?type=stepup.required')).json.entries.length >= 2);

        // Retention: age the oldest entries, prune, and the chain still verifies from its anchor.
        const before = (await site.api('GET', '/audit/retention', { as: AUDITOR })).json;
        assert.equal(before.retentionDays, 90); assert.equal(before.wouldRemoveNow, 0);
        const old = new Date(Date.now() - 200 * 86400000).toISOString();
        site.area.audit.state.entries.slice(0, 4).forEach((e) => { e.at = old; });
        assert.equal((await site.api('GET', '/audit/retention')).json.wouldRemoveNow, 4);
        assert.equal((await site.api('POST', '/audit/retention/apply')).json.error, 'step_up_required');
        const applied = await site.api('POST', '/audit/retention/apply', { stepUp: true });
        assert.equal(applied.json.retention.removed, 4);
        const verified = (await site.api('GET', '/audit/verify')).json;
        assert.equal(verified.ok, true); assert.equal(verified.anchor.seq, 4);
        const timed = await mounted({ options: { maintenanceEveryMs: 30 } });
        try {
            timed.area.audit.retentionDays = 30;
            await timed.api('POST', '/breaches', { body: { title: 'x', severity: 'low' } });
            timed.area.audit.state.entries.forEach((e) => { e.at = old; });
            // The timer prunes and then writes its own audit entry; wait for that entry rather than for a fixed time,
            // because on a busy machine the write can land after any fixed pause.
            let applied = []; const deadline = Date.now() + 8000;
            while (!applied.length && Date.now() < deadline) { await new Promise((resolve) => setTimeout(resolve, 40)); applied = (await timed.api('GET', '/audit?type=audit.retention.applied')).json.entries; }
            const state = (await timed.api('GET', '/audit/retention')).json;
            assert.equal(state.automatic, true); assert.ok(state.lastRun, 'the timer ran by itself');
            assert.ok(applied.length >= 1, 'the automatic run recorded what it removed');
        } finally { await timed.close(); }
    } finally { await site.close(); }
});

test('governance.routes.forwarding audit entries go to an approved outside receiver with its token, and never to a private or disallowed address', async () => {
    const got = [];
    const receiver = http.createServer((req, res) => { let data = ''; req.on('data', (c) => { data += c; }); req.on('end', () => { got.push({ auth: req.headers.authorization, body: JSON.parse(data) }); res.writeHead(202).end('{}'); }); });
    await new Promise((resolve) => receiver.listen(0, '127.0.0.1', resolve));
    const port = receiver.address().port; const url = `http://127.0.0.1:${port}/ingest`;
    const dir = tempDir('governance-forward-');
    const site = await mounted({ dir, env: { AUDIT_FORWARD_TOKEN: 'receiver-token-123' }, options: { destinations: { allowHosts: ['127.0.0.1'], allowPorts: [port], allowPrivate: true } } });
    const strict = await mounted({});
    try {
        assert.equal((await site.api('GET', '/audit/forwarding', { as: AUDITOR })).json.configured, false);
        assert.equal((await site.api('POST', '/approvals', { body: { action: 'audit.setForwarding', params: { url: 'ftp://files.example.test/x' }, reason: 'x' } })).status, 400);
        const set = await site.approved('audit.setForwarding', { url });
        assert.equal(set.status, 200, set.text); assert.deepEqual(set.json.approval.result, { configured: true, host: `127.0.0.1:${port}` });
        const flushed = await site.api('POST', '/audit/forwarding/flush');
        assert.ok(flushed.json.forwarded >= 3, flushed.text);
        assert.equal(got[0].auth, 'Bearer receiver-token-123'); assert.equal(got[0].body.source, 'solarflow');
        assert.ok(got[0].body.entries.some((e) => e.type === 'approval.executed') && got[0].body.head);
        const state = (await site.api('GET', '/audit/forwarding', { as: AUDITOR })).json;
        assert.equal(state.host, `127.0.0.1:${port}`); assert.equal(state.failures, 0); assert.ok(state.lastForwardAt); assert.equal(state.tokenConfigured, true);
        assert.ok(!JSON.stringify(state).includes('receiver-token-123') && !JSON.stringify(state).includes('/ingest'));
        const quiet = got.length; await site.api('POST', '/audit/forwarding/flush'); await site.api('POST', '/audit/forwarding/flush');
        assert.ok(got.length <= quiet + 1, 'forwarding does not feed itself');
        const again = await mounted({ dir, env: { AUDIT_FORWARD_TOKEN: 'receiver-token-123' }, options: { destinations: { allowHosts: ['127.0.0.1'], allowPorts: [port], allowPrivate: true } } });
        try { assert.equal((await again.api('GET', '/audit/forwarding')).json.configured, true, 'the setting survives a restart'); } finally { await again.close(); }
        assert.deepEqual((await site.approved('audit.setForwarding', { url: null })).json.approval.result, { configured: false, host: null });

        // The default rules: nothing private, no address literals, no odd schemes or ports, no credentials in the URL.
        const refused = await strict.approved('audit.setForwarding', { url });
        assert.equal(refused.status, 422); assert.match(refused.json.error, /destination is refused/);
        assert.equal((await strict.api('GET', '/audit/forwarding')).json.configured, false);
        const check = async (u) => (await strict.api('POST', '/destinations/check', { body: { url: u } })).json.reason;
        assert.equal(await check('http://169.254.169.254/latest/meta-data/'), 'ip_literal_not_allowed');
        assert.equal(await check('http://localhost/admin'), 'private_address');
        assert.equal(await check('file:///etc/passwd'), 'scheme_not_allowed');
        assert.equal(await check('https://user:pw@example.com/'), 'credentials_in_url');
        assert.equal(await check('https://example.com:8443/'), 'port_not_allowed');
        assert.ok((await strict.api('GET', '/audit?type=ssrf.blocked')).json.entries.length >= 5);
        assert.equal((await strict.api('POST', '/destinations/check', { as: AUDITOR, body: { url } })).status, 403);
    } finally { await site.close(); await strict.close(); await new Promise((resolve) => receiver.close(resolve)); }
});

test('governance.routes.web a cookie session gets a new id at sign-in, changes need the CSRF token, and the report runs only nonce-carrying script', async () => {
    const site = await mounted({});
    try {
        const cookieOf = (res, name) => { const hit = res.headers.getSetCookie().find((c) => c.startsWith(`${name}=`)); return hit ? hit.split(';')[0].slice(name.length + 1) : null; };
        const planted = 'attacker-chosen-session-id';
        assert.equal((await site.api('POST', '/web/session', { anonymous: true })).status, 401);
        const login = await site.api('POST', '/web/session', { headers: { cookie: `sf.sid=${planted}` } });
        assert.equal(login.status, 201);
        const sid = cookieOf(login, 'sf.sid'); const csrf = cookieOf(login, 'sf.csrf');
        assert.ok(sid && sid !== planted && sid.length >= 40);
        assert.match(login.headers.getSetCookie().find((c) => c.startsWith('sf.sid=')), /HttpOnly; SameSite=Strict/);
        assert.equal(login.json.csrfToken, csrf);
        const jar = `sf.sid=${sid}; sf.csrf=${csrf}`;
        assert.equal((await site.api('GET', '/audit', { as: null, headers: { cookie: `sf.sid=${planted}` } })).status, 401, 'the planted id was never signed in');
        const viaCookie = await site.api('GET', '/web/session', { as: null, headers: { cookie: jar } });
        assert.deepEqual(viaCookie.json, { user: { email: ADMIN.email, role: 'admin' }, signedInWith: 'cookie' });
        assert.equal((await site.api('GET', '/audit', { as: null, headers: { cookie: jar } })).status, 200);
        const advisory = { advisoryId: 'GHSA-test-0001', package: 'left-pad', affectedRange: '<1.3.1', severity: 'high' };
        assert.equal((await site.api('POST', '/advisories', { as: null, body: advisory, headers: { cookie: jar } })).json.error, 'csrf_token_invalid');
        assert.equal((await site.api('POST', '/advisories', { as: null, body: advisory, headers: { cookie: jar, 'x-csrf-token': 'forged.token' } })).status, 403);
        assert.equal((await site.api('POST', '/advisories', { as: null, body: advisory, headers: { cookie: `sf.sid=${sid}`, 'x-csrf-token': csrf } })).status, 403, 'the header alone, without the cookie, is not enough');
        assert.equal((await site.api('POST', '/advisories', { as: null, body: advisory, headers: { cookie: jar, 'x-csrf-token': csrf } })).status, 201);
        const second = await site.api('POST', '/web/session', { headers: { cookie: jar } });
        const sid2 = cookieOf(second, 'sf.sid');
        assert.notEqual(sid2, sid);
        assert.equal((await site.api('GET', '/audit', { as: null, headers: { cookie: jar } })).status, 401, 'the earlier id died at the new sign-in');
        const jar2 = `sf.sid=${sid2}; sf.csrf=${cookieOf(second, 'sf.csrf')}`;
        assert.equal((await site.api('DELETE', '/web/session', { as: null, headers: { cookie: jar2, 'x-csrf-token': cookieOf(second, 'sf.csrf') } })).status, 200);
        assert.equal((await site.api('GET', '/audit', { as: null, headers: { cookie: jar2 } })).status, 401);

        await breach(site, { title: '<img src=x onerror=alert(1)>Stolen phone', description: '<b>Finance</b> team<script>alert(2)</script> <a href="javascript:alert(3)">x</a>' });
        await site.api('POST', '/approvals', { body: { action: 'audit.setRetention', params: { days: 400 }, reason: 'See <i>policy 4</i><iframe src="//evil.example"></iframe>' } });
        const report = await site.api('GET', '/report', { as: AUDITOR });
        assert.equal(report.status, 200); assert.match(report.headers.get('content-type'), /text\/html/);
        const policy = report.headers.get('content-security-policy');
        const nonce = /script-src 'self' 'nonce-([A-Za-z0-9+/=]+)'/.exec(policy)[1];
        assert.match(policy, /object-src 'none'/); assert.match(policy, /frame-ancestors 'none'/); assert.ok(!policy.includes('unsafe-inline'));
        const scripts = report.text.match(/<script\b[^>]*>/g); const styles = report.text.match(/<style\b[^>]*>/g);
        assert.deepEqual(scripts, [`<script nonce="${nonce}">`]); assert.deepEqual(styles, [`<style nonce="${nonce}">`]);
        assert.ok(report.text.includes('Stolen phone') && report.text.includes('<b>Finance</b> team') && report.text.includes('See <i>policy 4</i>'));
        for (const bad of ['<img', 'onerror', 'alert(2)', 'javascript:', '<iframe', 'evil.example']) assert.ok(!report.text.includes(bad), bad);
        const next = await site.api('GET', '/report', { as: AUDITOR });
        assert.notEqual(/'nonce-([^']+)'/.exec(next.headers.get('content-security-policy'))[1], nonce, 'a new nonce every time');
        assert.equal((await site.api('GET', '/report', { as: USER })).status, 403);
    } finally { await site.close(); }
});

test('governance.routes.consent saying no takes effect at once, is remembered for anything that contacts people, and can be given again', async () => {
    const site = await mounted({});
    try {
        await site.store.set('customer_profile_2', { email: USER.email, name: 'Pat', consents: { marketing: true, analytics: true } });
        assert.deepEqual((await site.api('GET', '/privacy/consents', { as: USER })).json, { purposes: ['marketing', 'analytics', 'testimonials', 'third-party-sharing'], consents: [] });
        assert.equal((await site.api('PUT', '/privacy/consents/marketing', { as: USER, body: { granted: true } })).json.status, 'granted');
        assert.equal(await site.area.suppressed(USER.email, 'marketing'), false);
        assert.equal((await site.api('PUT', '/privacy/consents/spam', { as: USER, body: { granted: false } })).status, 400);
        assert.equal((await site.api('PUT', '/privacy/consents/marketing', { as: USER, body: {} })).status, 400);
        const no = await site.api('PUT', '/privacy/consents/marketing', { as: USER, body: { granted: false } });
        assert.equal(no.status, 200, no.text); assert.equal(no.json.status, 'withdrawn'); assert.deepEqual(no.json.effect, [{ purpose: 'marketing', ok: true, recordsUpdated: 1 }]);
        assert.equal(await site.area.suppressed(USER.email.toUpperCase(), 'marketing'), true);
        assert.equal(await site.area.suppressed(USER.email, 'analytics'), false);
        assert.deepEqual((await site.store.get('customer_profile_2')).consents, { marketing: false, analytics: true }, 'the flag on the person\'s own record is switched off');
        assert.equal((await site.api('GET', '/privacy/consents', { as: USER })).json.consents.find((c) => c.purpose === 'marketing').status, 'withdrawn');
        assert.equal((await site.api('GET', '/privacy/consents', { as: OTHER })).json.consents.length, 0, 'each person sees only their own');
        const request = (await site.api('GET', `/privacy/requests/${no.json.requestId}`, { as: USER })).json.request;
        assert.equal(request.type, 'consent_withdrawal'); assert.equal(request.status, 'completed');
        const forAdmin = await site.api('GET', '/privacy/suppressions'); const forAuditor = await site.api('GET', '/privacy/suppressions', { as: AUDITOR });
        assert.equal(forAdmin.json.suppressions[0].email, USER.email); assert.ok(!forAuditor.text.includes(USER.email));
        assert.equal((await site.api('GET', '/privacy/suppressions', { as: USER })).status, 403);
        await site.api('PUT', '/privacy/consents/marketing', { as: USER, body: { granted: false } });
        assert.equal((await site.api('GET', '/privacy/suppressions')).json.suppressions.length, 1, 'saying no twice is still one entry');
        await site.api('PUT', '/privacy/consents/marketing', { as: USER, body: { granted: true } });
        assert.equal(await site.area.suppressed(USER.email, 'marketing'), false);
        assert.ok((await site.api('GET', '/audit?type=privacy.consent.*')).json.entries.length >= 3);
    } finally { await site.close(); }
});

test('governance.routes.residency data leaves the home region only under an approved transfer; subprocessors, processing and impact assessments are kept', async () => {
    const site = await mounted({ env: { DATA_REGION: 'au', DATA_ALLOWED_REGIONS: 'nz' } });
    try {
        const summary = (await site.api('GET', '/residency', { as: AUDITOR })).json;
        assert.equal(summary.homeRegion, 'au'); assert.deepEqual(summary.allowedRegions, ['au', 'nz']);
        assert.equal((await site.api('PUT', '/residency/records/nz/crm-export-1', { body: { rows: 3 } })).status, 200);
        const refused = await site.api('PUT', '/residency/records/us/crm-export-1', { body: { rows: 3 } });
        assert.equal(refused.status, 403); assert.match(refused.json.error, /residency policy refuses/);
        assert.equal((await site.api('PUT', '/residency/records/mars/x', { body: {} })).status, 403);
        assert.equal((await site.api('POST', '/residency/transfers', { body: { dataset: 'crm-export', to: 'us', mechanism: 'handshake' } })).status, 400);
        const t = (await site.api('POST', '/residency/transfers', { body: { dataset: 'crm-export', to: 'us', mechanism: 'scc', recipient: 'Mail provider', purpose: 'Sending account mail', approvedBy: 'me' } })).json.transfer;
        assert.equal(t.status, 'pending', 'a transfer cannot arrive already approved'); assert.equal(t.from, 'au');
        assert.equal((await site.api('PUT', '/residency/records/us/crm-export-1', { body: { rows: 3 } })).status, 403, 'pending is not approved');
        assert.equal((await site.api('POST', `/residency/transfers/${t.id}/approve`)).status, 403, 'the recorder cannot approve');
        assert.equal((await site.api('POST', `/residency/transfers/${t.id}/approve`, { as: ADMIN2 })).json.transfer.status, 'approved');
        assert.equal((await site.api('PUT', '/residency/records/us/crm-export-1', { body: { rows: 3 } })).json.record.region, 'us');
        const moves = (await site.api('GET', '/residency/transfers', { as: AUDITOR })).json;
        assert.equal(moves.movements.length, 1); assert.equal(moves.movements[0].transferId, t.id); assert.equal(moves.movements[0].mechanism, 'scc');
        assert.deepEqual((await site.api('GET', '/residency')).json.recordsByRegion, { nz: 1, us: 1 });
        await site.api('POST', `/residency/transfers/${t.id}/revoke`, { body: { reason: 'contract ended' } });
        assert.equal((await site.api('PUT', '/residency/records/us/crm-export-2', { body: { rows: 1 } })).status, 403);
        assert.ok((await site.api('GET', '/audit?type=residency.*')).json.entries.some((e) => e.type === 'residency.write.refused'));

        assert.equal((await site.api('POST', '/subprocessors', { body: { name: 'Mail provider', service: 'Outgoing mail' } })).status, 400);
        const sp = (await site.api('POST', '/subprocessors', { body: { name: 'Mail provider', service: 'Outgoing mail', location: 'us', status: 'active' } })).json.subprocessor;
        let reg = (await site.api('GET', '/subprocessors', { as: AUDITOR })).json;
        assert.deepEqual(reg.withoutAgreement.map((s) => s.id), [sp.id]); assert.deepEqual(reg.dueForReview.map((s) => s.id), [sp.id]);
        assert.equal((await site.api('PUT', `/subprocessors/${sp.id}`, { body: { dpaSigned: true } })).status, 400, 'a signed agreement needs its date');
        await site.api('PUT', `/subprocessors/${sp.id}`, { body: { dpaSigned: true, dpaDate: '2026-11-01' } });
        await site.api('POST', `/subprocessors/${sp.id}/review`, { body: { notes: 'Agreement on file' } });
        reg = (await site.api('GET', '/subprocessors')).json;
        assert.deepEqual([reg.withoutAgreement.length, reg.dueForReview.length], [0, 0]);

        const activity = (await site.api('POST', '/privacy/processing', { body: { name: 'Site inspections', purpose: 'Installing solar', lawfulBasis: 'contract', categories: ['contact', 'location'], retention: '7 years', region: 'au' } })).json.activity;
        assert.deepEqual((await site.api('GET', '/privacy/processing', { as: AUDITOR })).json.needImpactAssessment.map((a) => [a.id, a.reasons]), [[activity.id, ['sensitive categories']]]);
        const pia = (await site.api('POST', '/privacy/impact-assessments', { body: { name: 'Site inspections', activityId: activity.id, risks: [{ description: 'Home address exposed', likelihood: 3, impact: 4 }] } })).json.assessment;
        assert.equal(pia.assessment.inherentRating, 'high'); assert.equal(pia.assessment.unmitigated, 1);
        assert.equal((await site.api('POST', `/privacy/impact-assessments/${pia.id}/approve`, { as: ADMIN2 })).status, 409, 'not in review yet');
        await site.api('POST', `/privacy/impact-assessments/${pia.id}/submit`);
        assert.equal((await site.api('POST', `/privacy/impact-assessments/${pia.id}/approve`)).status, 403, 'the author cannot approve');
        assert.match((await site.api('POST', `/privacy/impact-assessments/${pia.id}/approve`, { as: ADMIN2 })).json.error, /no mitigation/);
        await site.api('PUT', `/privacy/impact-assessments/${pia.id}`, { body: { risks: [{ description: 'Home address exposed', likelihood: 3, impact: 4, mitigation: 'Addresses masked for installers until the visit day', residualLikelihood: 1, residualImpact: 4 }] } });
        await site.api('POST', `/privacy/impact-assessments/${pia.id}/submit`);
        const ok = await site.api('POST', `/privacy/impact-assessments/${pia.id}/approve`, { as: ADMIN2 });
        assert.equal(ok.json.assessment.status, 'approved'); assert.equal(ok.json.assessment.residualRating, 'low');
        assert.equal((await site.api('PUT', `/privacy/impact-assessments/${pia.id}`, { body: { name: 'changed' } })).status, 409);
    } finally { await site.close(); }
});

test('governance.routes.supplyChain advisories are matched to this build, the licence policy is enforced, and a signed release is verified file by file', async () => {
    const rootDir = tempDir('governance-release-');
    fs.mkdirSync(path.join(rootDir, 'src'));
    fs.writeFileSync(path.join(rootDir, 'server.js'), 'console.log("server");\n'); fs.writeFileSync(path.join(rootDir, 'src', 'a.js'), 'module.exports = 1;\n');
    fs.writeFileSync(path.join(rootDir, 'package.json'), JSON.stringify({ name: 'demo-app', version: '3.2.1' }));
    fs.writeFileSync(path.join(rootDir, 'package-lock.json'), JSON.stringify({ name: 'demo-app', version: '3.2.1', lockfileVersion: 3, packages: { '': { name: 'demo-app', version: '3.2.1' }, 'node_modules/left-pad': { version: '1.3.0', license: 'WTFPL' }, 'node_modules/tiny': { version: '2.0.0', license: 'MIT' } } }));
    const env = {};
    const site = await mounted({ env, options: { rootDir } });
    try {
        assert.equal((await site.api('POST', '/advisories', { body: { advisoryId: 'GHSA-x', package: 'left-pad', severity: 'huge', affectedRange: '<1.3.1' } })).status, 400);
        const a = (await site.api('POST', '/advisories', { body: { advisoryId: 'GHSA-aaaa-bbbb', package: 'left-pad', affectedRange: '<1.3.1', severity: 'high', summary: 'Padding overflow', url: 'javascript:alert(1)' } })).json.advisory;
        assert.equal(a.url, null); assert.ok(Date.parse(a.dueAt) > Date.now());
        await site.api('POST', '/advisories', { body: { advisoryId: 'GHSA-cccc-dddd', package: 'tiny', affectedRange: '<1.0.0', severity: 'low' } });
        const view = (await site.api('GET', '/advisories', { as: AUDITOR })).json;
        assert.deepEqual(view.affectingThisBuild.map((h) => [h.package, h.version, h.advisoryId]), [['left-pad', '1.3.0', 'GHSA-aaaa-bbbb']], 'only the version actually installed is flagged');
        assert.equal((await site.api('POST', `/advisories/${a.id}/triage`, { body: { status: 'accepted' } })).status, 400, 'accepting a risk needs a reason');
        assert.equal((await site.api('POST', `/advisories/${a.id}/triage`, { body: { status: 'fixed', fixedVersion: '1.3.1' } })).json.advisory.status, 'fixed');

        assert.equal((await site.api('GET', '/sbom', { as: AUDITOR })).json.licences.violations.length, 1, 'the default policy does not allow WTFPL');
        assert.equal((await site.api('PUT', '/sbom/licence-policy', { body: { allow: [] } })).status, 400);
        await site.api('PUT', '/sbom/licence-policy', { body: { allow: ['MIT', 'WTFPL'], deny: ['GPL-*'] } });
        assert.equal((await site.api('GET', '/sbom')).json.licences.ok, true);
        await site.api('PUT', '/sbom/licence-policy', { body: { allow: ['MIT'], deny: ['WTFPL'] } });
        const licences = (await site.api('GET', '/sbom')).json.licences;
        assert.deepEqual(licences.violations.map((v) => [v.name, v.reason]), [['left-pad', 'denied']]);

        assert.equal((await site.api('GET', '/release', { as: AUDITOR })).json.signed, false);
        const key = release.generateSigningKey(); const other = release.generateSigningKey();
        const signed = release.signRelease({ rootDir, privateKeyPem: key.privateKey, builderId: 'ci-runner-7', commit: 'abc123' });
        assert.equal(signed.version, '3.2.1');
        const unkeyed = (await site.api('GET', '/release')).json;
        assert.equal(unkeyed.ok, false); assert.equal(unkeyed.checks[0].check, 'trusted key');
        env.RELEASE_PUBLIC_KEY = key.publicKey.replace(/\n/g, '\\n');
        const good = (await site.api('GET', '/release', { as: AUDITOR })).json;
        assert.equal(good.ok, true, JSON.stringify(good.checks)); assert.equal(good.version, '3.2.1'); assert.equal(good.builtBy, 'ci-runner-7'); assert.deepEqual(good.builtFrom, ['git+commit:abc123']);
        env.RELEASE_BUILDER_ID = 'someone-else';
        assert.equal((await site.api('GET', '/release')).json.checks.find((c) => c.check === 'provenance').ok, false, 'built by an unexpected builder');
        env.RELEASE_BUILDER_ID = 'ci-runner-7';
        fs.writeFileSync(path.join(rootDir, 'src', 'a.js'), 'module.exports = 2; // changed after signing\n');
        fs.writeFileSync(path.join(rootDir, 'src', 'backdoor.js'), 'x');
        const changed = (await site.api('GET', '/release')).json;
        assert.equal(changed.ok, false); assert.deepEqual(changed.changed, ['src/a.js']); assert.deepEqual(changed.added, ['src/backdoor.js']);
        fs.writeFileSync(path.join(rootDir, 'src', 'a.js'), 'module.exports = 1;\n'); fs.unlinkSync(path.join(rootDir, 'src', 'backdoor.js'));
        assert.equal((await site.api('GET', '/release')).json.ok, true);
        const manifest = path.join(rootDir, 'release', 'manifest.json');
        fs.writeFileSync(manifest, fs.readFileSync(manifest, 'utf8').replace('3.2.1', '9.9.9'));
        assert.equal((await site.api('GET', '/release')).json.checks.find((c) => c.check === 'signature').ok, false, 'an edited manifest no longer matches its signature');
        release.signRelease({ rootDir, privateKeyPem: other.privateKey });
        assert.equal((await site.api('GET', '/release')).json.checks.find((c) => c.check === 'signature').ok, false, 'signed with a key we do not trust');
        // The command-line tool never writes a private key into the repository.
        const inside = path.join(__dirname, '..', 'release-test-key.pem');
        assert.throws(() => execFileSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'release-sign.mjs'), 'keygen', '--out', inside], { stdio: 'pipe' }), /inside the repository/);
        assert.equal(fs.existsSync(inside), false);
    } finally { await site.close(); }
});

test('governance.routes.accessCertification a named reviewer keeps or revokes each access, revocations are applied, and the result is sealed', async () => {
    const removed = [];
    const accounts = { orgs: { members: (orgId) => (orgId === 'org-1' ? [{ userId: 'u-ann', role: 'owner' }, { userId: 'u-bob', role: 'installer' }, { userId: ADMIN2.email, role: 'admin' }] : []), removeMember: async (orgId, userId) => { removed.push([orgId, userId]); } } };
    const site = await mounted({ options: { accounts } });
    try {
        assert.equal((await site.api('POST', '/access-certifications', { body: { name: 'Q4 review', reviewer: ADMIN2.email } })).status, 400);
        assert.equal((await site.api('POST', '/access-certifications', { as: AUDITOR, body: { name: 'x', reviewer: 'x', orgId: 'org-1' } })).status, 403);
        const c = (await site.api('POST', '/access-certifications', { body: { name: 'Q4 review', reviewer: ADMIN2.email, orgId: 'org-1' } })).json.campaign;
        assert.deepEqual(c.entries.map((e) => [e.userId, e.resource, e.access, e.decision]), [['u-ann', 'org:org-1', 'owner', 'pending'], ['u-bob', 'org:org-1', 'installer', 'pending'], [ADMIN2.email, 'org:org-1', 'admin', 'pending']]);
        const decide = (entry, decision, as = ADMIN2) => site.api('POST', `/access-certifications/${c.id}/entries/${entry.id}/decide`, { as, body: { decision, note: 'checked with their manager' } });
        assert.equal((await decide(c.entries[0], 'keep', ADMIN)).status, 403, 'only the named reviewer decides');
        assert.equal((await decide(c.entries[0], 'maybe')).status, 400);
        assert.equal((await decide(c.entries[2], 'keep')).status, 403, 'nobody certifies their own access');
        assert.equal((await decide(c.entries[0], 'keep')).status, 200);
        assert.equal((await site.api('POST', `/access-certifications/${c.id}/complete`, { as: ADMIN2 })).status, 409, 'two entries are still open');
        await decide(c.entries[1], 'revoke');
        // The reviewer's own entry stays open: somebody else has to certify it, in a campaign of their own.
        const campaign = (await site.store.get('governance_access_certifications'))[0];
        assert.equal(campaign.entries.filter((e) => e.decision === 'pending').length, 1);
        assert.equal((await site.api('GET', `/access-certifications/${c.id}/evidence`, { as: AUDITOR })).status, 409, 'no evidence before completion');
        assert.equal((await site.api('GET', `/access-certifications/${c.id}`, { as: USER })).status, 403);
        const listed = (await site.api('GET', '/access-certifications', { as: AUDITOR })).json.campaigns[0];
        assert.deepEqual([listed.entries, listed.pending, listed.status], [3, 1, 'open']);

        const two = (await site.api('POST', '/access-certifications', { body: { name: 'Contractors', reviewer: ADMIN2.email, entries: [{ userId: 'u-cat', resource: 'org:org-1', access: 'contractor' }, { userId: 'u-dan', resource: 'vpn', access: 'user' }, { userId: 'u-eve', resource: 'org:org-1', access: 'installer' }] } })).json.campaign;
        for (const [i, d] of ['revoke', 'revoke', 'keep'].entries()) assert.equal((await site.api('POST', `/access-certifications/${two.id}/entries/${two.entries[i].id}/decide`, { as: ADMIN2, body: { decision: d } })).status, 200);
        assert.equal((await site.api('POST', `/access-certifications/${two.id}/complete`)).status, 403);
        const done = (await site.api('POST', `/access-certifications/${two.id}/complete`, { as: ADMIN2 })).json.campaign;
        assert.equal(done.status, 'completed'); assert.deepEqual(removed, [['org-1', 'u-cat']], 'the membership was really removed');
        const evidence = (await site.api('GET', `/access-certifications/${two.id}/evidence`, { as: AUDITOR })).json.evidence;
        assert.equal(evidence.intact, true); assert.deepEqual([evidence.kept, evidence.revoked], [1, 2]); assert.match(evidence.hash, /^[0-9a-f]{64}$/);
        assert.deepEqual(evidence.revocations.map((r) => r.result), ['membership removed', 'recorded only: remove this access in the system that grants it']);
        assert.equal((await site.api('POST', `/access-certifications/${two.id}/entries/${two.entries[2].id}/decide`, { as: ADMIN2, body: { decision: 'revoke' } })).status, 409, 'a sealed campaign cannot be changed');
        const all = await site.store.get('governance_access_certifications'); all.find((x) => x.id === two.id).evidence.kept = 3; await site.store.set('governance_access_certifications', all);
        const fresh2 = await mounted({ dir: site.dir, options: { accounts } });
        try { assert.equal((await fresh2.api('GET', `/access-certifications/${two.id}/evidence`)).json.evidence.intact, false, 'an edit to sealed evidence shows'); } finally { await fresh2.close(); }
    } finally { await site.close(); }
});

test('governance.routes.tenancy each organisation reaches only its own records and the isolation check finds a misplaced one', async () => {
    const site = await mounted({});
    try {
        const a = person('user', 21, { orgId: 'org-a' }); const a2 = person('auditor', 22, { orgId: 'org-a' }); const b = person('user', 31, { orgId: 'org-b' });
        assert.equal((await site.api('PUT', '/tenant/records/checklist', { as: USER, body: { steps: 3 } })).status, 400, 'no organisation selected');
        const saved = await site.api('PUT', '/tenant/records/checklist', { as: a, body: { steps: 3, tenantId: 'org-b' } });
        assert.equal(saved.status, 200, saved.text); assert.equal(saved.json.record.tenantId, 'org-a', 'the stamp is the session\'s organisation, whatever the body says');
        assert.equal((await site.api('GET', '/tenant/records/checklist', { as: a })).json.record.steps, 3);
        assert.equal((await site.api('GET', '/tenant/records/checklist', { as: b })).status, 404);
        assert.deepEqual((await site.api('GET', '/tenant/records', { as: b })).json, { organisation: 'org-b', records: [] });
        assert.equal((await site.api('GET', '/tenant/records/checklist', { as: b, headers: { 'x-tenant-id': 'org-a' } })).status, 404, 'a header does not move a member into another organisation');
        assert.equal((await site.api('GET', '/tenant/records/checklist', { as: a2 })).status, 200);
        const readOnly = await site.api('PUT', '/tenant/records/checklist', { as: a2, body: { steps: 9 } });
        assert.equal(readOnly.status, 403); assert.equal(readOnly.json.rule, 'tenant-record-read-only-roles');
        assert.equal((await site.api('DELETE', '/tenant/records/checklist', { as: a2 })).status, 403);
        assert.equal((await site.api('GET', '/tenant/records/checklist', { headers: { 'x-tenant-id': 'org-a' } })).status, 200, 'an administrator names the organisation');
        assert.equal((await site.api('PUT', '/tenant/records/big', { as: a, body: { blob: 'x'.repeat(20000) } })).status, 413);
        assert.equal((await site.api('PUT', '/tenant/records/..%2Fescape', { as: a, body: { x: 1 } })).status, 400);
        await site.api('PUT', '/tenant/records/notes', { as: b, body: { text: 'ours' } });
        const clean = (await site.api('GET', '/tenancy/verify', { as: AUDITOR })).json;
        assert.equal(clean.ok, true); assert.equal(clean.scanned, 2); assert.deepEqual(clean.tenants.map((t) => t.tenantId).sort(), ['org-a', 'org-b']);
        // A record that ended up in the wrong organisation's space (a bug, a bad import) is found and never served.
        await site.store.set('tenant__org-a__imported', { tenantId: 'org-b', text: 'belongs to b' });
        const dirty = (await site.api('GET', '/tenancy/verify', { as: AUDITOR })).json;
        assert.equal(dirty.ok, false); assert.deepEqual(dirty.leaks, [{ key: 'tenant__org-a__imported', namespace: 'org-a', stamped: 'org-b' }]);
        assert.equal((await site.api('GET', '/tenant/records/imported', { as: a })).status, 403);
        assert.equal((await site.api('DELETE', '/tenant/records/checklist', { as: a })).status, 200);
        assert.equal((await site.api('GET', '/tenant/records/checklist', { as: a })).status, 404);
    } finally { await site.close(); }
});

test('governance.routes.server in the running server a password re-check from the accounts area unlocks sensitive governance actions', async () => {
    const { server, baseUrl } = await startServer();
    try {
        const call = async (method, url, { bearer, body, headers = {} } = {}) => { const res = await fetch(baseUrl + url, { method, headers: { ...(bearer ? { authorization: `Bearer ${bearer}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined }); return { status: res.status, json: await res.json().catch(() => null), headers: res.headers }; };
        const email = `lead-${crypto.randomBytes(4).toString('hex')}@example.test`; const password = 'a long enough pass phrase';
        const registered = await call('POST', '/api/v1/accounts/register', { body: { email, password } });
        assert.equal(registered.status, 201);
        assert.equal((await call('POST', `/api/v1/accounts/admin/users/${registered.json.user.id}/role`, { bearer: token(ADMIN), body: { role: 'admin' } })).status, 200);
        const login = await call('POST', '/api/v1/accounts/login', { body: { email, password } });
        assert.equal(login.status, 200); const bearer = login.json.token;
        assert.equal((await call('POST', '/api/v1/governance/audit/retention/apply', { bearer })).json.error, 'step_up_required');
        assert.equal((await call('POST', '/api/v1/accounts/reauth', { bearer, body: { password: 'not it' } })).status, 401);
        const proof = await call('POST', '/api/v1/accounts/reauth', { bearer, body: { password } });
        assert.equal(proof.status, 200); assert.equal(proof.json.expiresInSeconds, 300);
        const applied = await call('POST', '/api/v1/governance/audit/retention/apply', { bearer, headers: { 'x-reauth-token': proof.json.reauthToken } });
        assert.equal(applied.status, 200); assert.equal(applied.json.retention.removed, 0);
        assert.equal((await call('GET', '/api/v1/governance/audit/retention', { bearer })).json.automatic, true, 'retention runs daily by itself in the real server');
        assert.equal((await call('GET', '/api/v1/governance/keys', { bearer })).status, 200);
        const report = await fetch(`${baseUrl}/api/v1/governance/report`, { headers: { authorization: `Bearer ${bearer}` } });
        assert.match(report.headers.get('content-security-policy'), /script-src 'self' 'nonce-/, 'the report\'s own policy replaces the site-wide one');
    } finally { await server.stop(); }
});
