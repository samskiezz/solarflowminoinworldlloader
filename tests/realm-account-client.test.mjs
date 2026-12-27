// The realm's account client (docs/realm/js/core/account.js) against the real server, so the Account window is
// checked against the API it will actually meet and not only its stand-in.
/* global fetch */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createAccount, safePhoto } from '../docs/realm/js/core/account.js';

const require = createRequire(import.meta.url);
const { startServer } = require('./helpers');
const jwt = require('jsonwebtoken');
const config = require('../src/config');

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const memStore = () => { const data = { ui: {} }; return { state: data, get: (p, f) => p.split('.').reduce((o, k) => (o == null ? undefined : o[k]), data) ?? f, set: (p, v) => { const ks = p.split('.'); let o = data; for (const k of ks.slice(0, -1)) { o[k] = o[k] || {}; o = o[k]; } o[ks.at(-1)] = v; } }; };
const memSession = () => { const m = new Map(); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) }; };

test('realm.account the Account window\'s client registers, signs in, edits the profile and reads sessions and history on the real server', async () => {
    const { server, baseUrl } = await startServer();
    try {
        const store = memStore(); const account = createAccount({ store, session: memSession(), base: () => `${baseUrl}/` });
        const status = await account.status();
        assert.equal(status.ok, true); assert.equal(typeof status.mailConfigured, 'boolean');
        const email = `realm-${Date.now().toString(36)}@example.test`; const password = 'a long enough pass phrase';
        await assert.rejects(account.register({ email, password: 'short' }), (e) => e.status === 400 && e.message.length > 5);
        const user = await account.register({ email, password, name: 'Realm Tester' });
        assert.equal(user.email, email); assert.equal(user.name, 'Realm Tester'); assert.equal(user.profile.photo, null);
        assert.ok(account.signedIn()); assert.ok(!JSON.stringify(store.state).includes('eyJ'), 'no token in the realm save');

        const me = await account.me();
        assert.equal(me.user.id, user.id); assert.equal(typeof me.user.mfa.totp, 'boolean'); assert.ok(Array.isArray(me.organisations));
        const withZone = await account.updateProfile({ name: 'Realm T.', timezone: 'Australia/Perth' });
        assert.equal(withZone.name, 'Realm T.'); assert.equal(withZone.profile.timezone, 'Australia/Perth');
        await assert.rejects(account.updateProfile({ timezone: 'Mars/Olympus' }), (e) => e.status === 400 && /time zone/i.test(e.message));
        const withPhoto = await account.setPhoto(PNG);
        assert.equal(safePhoto(withPhoto.profile.photo), PNG); assert.equal(withPhoto.profile.photo.type, 'image/png');
        assert.equal((await account.setPhoto(null)).profile.photo, null);

        await account.signOut(); assert.equal(account.signedIn(), false);
        await assert.rejects(account.signIn({ email, password: 'not the password' }), (e) => e.status === 401);
        const back = await account.signIn({ email, password });
        assert.equal(back.user.email, email); assert.ok(Array.isArray(back.flags));
        const second = createAccount({ store: memStore(), session: memSession(), base: () => baseUrl });
        await second.signIn({ email, password });
        const list = await account.sessions();
        assert.equal(list.sessions.length, 2); assert.equal(list.sessions.filter((s) => s.current).length, 1);
        for (const field of ['id', 'device', 'createdAt', 'lastSeenAt']) assert.ok(field in list.sessions[0], field);
        await account.revokeSession(list.sessions.find((s) => !s.current).id);
        await assert.rejects(second.me(), (e) => e.status === 401); assert.equal(second.signedIn(), false, 'the revoked device forgets its token');
        const history = await account.loginHistory();
        assert.ok(history.dashboard.successes >= 3); assert.ok(history.dashboard.failures >= 1); assert.equal(typeof history.dashboard.byDay, 'object');
        assert.ok(history.history.some((e) => e.success === false)); assert.ok('device' in history.history[0] && 'at' in history.history[0]);

        // An ordinary account is refused the administrator views, and stays signed in.
        await assert.rejects(account.securityEvents(), (e) => e.status === 403); await assert.rejects(account.objectives(), (e) => e.status === 403);
        assert.ok(account.signedIn());
        await assert.rejects(account.confirmPassword('wrong'), (e) => e.status === 401); assert.ok(account.signedIn(), 'a wrong re-check is not a lost session');

        // Promoted to administrator: the same client reads both dashboards in the shapes the window draws.
        const adminToken = jwt.sign({ userId: 1, email: 'root@example.test', role: 'admin' }, config.auth.jwtSecret, { issuer: config.auth.jwtIssuer, expiresIn: '5m' });
        const promoted = await fetch(`${baseUrl}/api/v1/accounts/admin/users/${user.id}/role`, { method: 'POST', headers: { authorization: `Bearer ${adminToken}`, 'content-type': 'application/json' }, body: JSON.stringify({ role: 'admin' }) });
        assert.equal(promoted.status, 200);
        await account.signOut(); await account.signIn({ email, password });
        const sec = await account.securityEvents(24);
        for (const field of ['total', 'failedLogins', 'bySeverity', 'byOutcome', 'topActors', 'suspiciousIps', 'critical', 'timeline', 'chain', 'forwarding', 'retentionDays', 'windowHours']) assert.ok(field in sec, field);
        assert.equal(sec.chain.ok, true);
        const slo = await account.objectives();
        assert.ok(slo.objectives.length >= 1); for (const field of ['met', 'atRisk', 'breached', 'noData']) assert.ok(field in slo.summary, field);
        for (const field of ['description', 'target', 'sliPct', 'total', 'errorBudget', 'status']) assert.ok(field in slo.objectives[0], field);
        const proof = await account.confirmPassword(password);
        assert.ok(proof.until > Date.now()); assert.ok(account.hasProof());
        const applied = await account.call('POST', '/audit/retention/apply', { area: 'governance', withProof: true });
        assert.equal(applied.retention.removed, 0, 'the proof unlocks a sensitive governance action');
    } finally { await server.stop(); }
});

test('realm.served the server\'s own content policy lets the realm it serves run: WebAssembly decoders and embedded textures, but not eval', async () => {
    const { server, baseUrl } = await startServer();
    try {
        const res = await fetch(`${baseUrl}/realm/index.html`);
        assert.equal(res.status, 200);
        const policy = Object.fromEntries(res.headers.get('content-security-policy').split(';').map((d) => { const [name, ...values] = d.trim().split(/\s+/); return [name, values]; }));
        assert.ok(policy['script-src'].includes("'wasm-unsafe-eval'"), 'the 3D model decoders are WebAssembly');
        assert.ok(!policy['script-src'].includes("'unsafe-eval'"), 'eval stays off');
        assert.ok(policy['connect-src'].includes('blob:') && policy['connect-src'].includes("'self'"), 'the models\' embedded textures are read as blobs');
        assert.ok(policy['img-src'].includes('blob:') && policy['worker-src'].includes('blob:'));
        assert.deepEqual(policy['object-src'], ["'none'"]); assert.deepEqual(policy['frame-ancestors'], ["'none'"]);
        const list = await (await fetch(`${baseUrl}/api/v1/accounts/sessions`)).json().catch(() => null);
        assert.ok(list && list.error, 'the sessions list needs a sign-in');
    } finally { await server.stop(); }
});
