'use strict';

const { tempDir } = require('./helpers');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const http = require('http');
const jwt = require('jsonwebtoken');

const SecurityService = require('../src/security/SecurityService');
const StateStore = require('../src/data/StateStore');
const config = require('../src/config');
const logger = require('../src/logger');
const { mount } = require('../src/platform/routes');
const { encrypt, decrypt } = require('../src/platform/integrations');

let server; let base; let handle; let store;
const calls = []; let xeroDown = false;
/** Mocked connector HTTP layer: a fake Xero identity + accounting API. */
async function fakeHttp(url, { method = 'GET', headers = {}, body = null } = {}) {
    calls.push({ url, method, headers, body });
    const json = (status, obj) => ({ status, headers: {}, text: JSON.stringify(obj), json: obj });
    if (url === 'https://identity.xero.com/connect/token') return headers.authorization === `Basic ${Buffer.from('cid:csecret').toString('base64')}` ? json(200, { access_token: 'xero-at', expires_in: 1800 }) : json(401, { error: 'invalid_client' });
    if (xeroDown) throw new Error('ECONNRESET');
    if (url.startsWith('https://api.xero.com/api.xro/2.0/Organisation')) return json(200, { Organisations: [{ OrganisationID: 'org-1', Name: 'Example Solar Pty Ltd', BaseCurrency: 'AUD' }] });
    if (url.startsWith('https://api.xero.com/api.xro/2.0/Invoices') && method === 'GET') return json(200, { Invoices: [{ InvoiceID: 'inv-1', InvoiceNumber: 'INV-0001', Contact: { Name: 'Smith' }, Status: 'AUTHORISED', Total: 9900, AmountDue: 9900, DateString: '2026-10-01T00:00:00' }] });
    return json(404, { Message: 'not found' });
}
const adminJwt = () => jwt.sign({ userId: 1, email: 'admin@example.test', role: 'admin' }, config.auth.jwtSecret, { issuer: config.auth.jwtIssuer, expiresIn: '1h' });
const managerJwt = () => jwt.sign({ userId: 3, email: 'ops@example.test', role: 'manager' }, config.auth.jwtSecret, { issuer: config.auth.jwtIssuer, expiresIn: '1h' });
const api = async (path, { method = 'GET', token = adminJwt(), body, headers = {} } = {}) => {
    const h = { authorization: `Bearer ${token}`, ...headers }; if (body !== undefined) h['content-type'] = 'application/json';
    const res = await fetch(`${base}/api/v1${path}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text(); let json = null; try { json = text ? JSON.parse(text) : null; } catch { json = null; }
    return { status: res.status, headers: res.headers, json };
};

before(async () => {
    const app = express();
    store = new StateStore(tempDir('platform-int-')); await store.init();
    handle = mount(app, { security: new SecurityService(), store, config, logger }, { startWorkers: false, connectorHttp: fakeHttp });
    await handle.ready;
    server = http.createServer(app); await new Promise((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { await handle.stop(); server.close(); });

test('integrations.catalogue: eleven connectors expose their kind, credential fields and capabilities', async () => {
    const res = await api('/integrations/connectors');
    assert.equal(res.status, 200); assert.equal(res.json.length, 11);
    assert.deepEqual(res.json.map((c) => c.kind).sort(), ['accounting', 'crm', 'distributor', 'documents', 'esign', 'gis', 'jobs', 'manufacturer', 'retailer', 'support', 'weather']);
    const xero = res.json.find((c) => c.id === 'xero'); assert.ok(xero.credentials.find((f) => f.key === 'clientSecret').secret); assert.ok(xero.capabilities.some((c) => c.id === 'invoices:read'));
});

test('integrations.permissions: the permission preview lists reads, writes, data categories and the platform scopes an install would get', async () => {
    const all = await api('/integrations/connectors/xero/permissions');
    assert.deepEqual(all.json.requires, ['clientId', 'clientSecret']); assert.ok(all.json.writes.includes('invoices:write')); assert.ok(all.json.dataCategories.includes('invoices'));
    assert.ok(all.json.platformScopesIssued.includes('projects:write'));
    const readOnly = await api('/integrations/connectors/xero/permissions?capabilities=organisation:read,invoices:read');
    assert.deepEqual(readOnly.json.writes, []); assert.deepEqual(readOnly.json.platformScopesIssued, ['integrations:read', 'projects:read', 'webhooks:read']);
    assert.equal((await api('/integrations/connectors/xero/permissions?capabilities=mind:read')).status, 422);
    assert.equal((await api('/integrations/connectors/nope/permissions')).status, 404);
});

let install;
test('integrations.install: requests wait for approval, credentials are encrypted at rest, approval issues a scoped token', async () => {
    const missing = await api('/integrations/installs', { method: 'POST', token: managerJwt(), body: { connector: 'xero', credentials: { clientId: 'cid' } } });
    assert.equal(missing.status, 422);
    const req = await api('/integrations/installs', { method: 'POST', token: managerJwt(), body: { connector: 'xero', name: 'Xero (Example Solar)', credentials: { clientId: 'cid', clientSecret: 'csecret', tenantId: 't1' }, capabilities: ['organisation:read', 'invoices:read'] } });
    assert.equal(req.status, 201); install = req.json; assert.equal(install.status, 'pending_approval'); assert.equal(install.hasCredentials, true); assert.equal(install.credentials, undefined);
    const raw = handle.services.store.get('installs', install.id); assert.ok(!raw.credentials.includes('csecret')); assert.deepEqual(decrypt(raw.credentials, require('crypto').createHash('sha256').update(config.auth.jwtSecret).digest()).clientSecret, 'csecret');
    assert.throws(() => decrypt(encrypt({ a: 1 }, Buffer.alloc(32, 1)), Buffer.alloc(32, 2)));
    await handle.services.store.save(); const persisted = await store.get('platform'); assert.ok(persisted.installs.length === 1 && !JSON.stringify(persisted).includes('csecret'));
    assert.equal((await api(`/integrations/installs/${install.id}/approve`, { method: 'POST', token: managerJwt() })).status, 403);
    assert.equal((await api(`/integrations/installs/${install.id}/call`, { method: 'POST', body: { method: 'listInvoices' } })).status, 409, 'not installed yet');
    const approved = await api(`/integrations/installs/${install.id}/approve`, { method: 'POST' });
    assert.equal(approved.status, 200); assert.equal(approved.json.status, 'installed'); assert.match(approved.json.token, /^sf_live_tok_/); assert.equal(approved.json.approvedBy, 'user_1');
    install.token = approved.json.token; install.tokenId = approved.json.tokenId;
    const tok = (await api('/integrations/tokens')).json.find((t) => t.id === install.tokenId); assert.equal(tok.installId, install.id); assert.deepEqual(tok.scopes, ['integrations:read', 'projects:read', 'webhooks:read']);
    assert.equal((await api(`/integrations/installs/${install.id}/approve`, { method: 'POST' })).status, 409);
    const rejected = await api('/integrations/installs', { method: 'POST', body: { connector: 'openmeteo', credentials: {} } });
    const rej = await api(`/integrations/installs/${rejected.json.id}/reject`, { method: 'POST', body: { reason: 'not needed' } }); assert.equal(rej.json.status, 'rejected'); assert.equal(rej.json.hasCredentials, false);
});

test('integrations.test: the connection test calls the real connector code against the (mocked) API and records the result', async () => {
    calls.length = 0;
    const res = await api(`/integrations/installs/${install.id}/test`, { method: 'POST' });
    assert.equal(res.status, 200); assert.equal(res.json.ok, true); assert.equal(res.json.detail.organisation.name, 'Example Solar Pty Ltd'); assert.ok(res.json.checkedAt && res.json.latencyMs >= 0);
    assert.equal(calls[0].url, 'https://identity.xero.com/connect/token'); assert.equal(calls[1].headers['xero-tenant-id'], 't1');
    assert.equal((await api(`/integrations/installs/${install.id}`)).json.lastTest.ok, true);
    const invoices = await api(`/integrations/installs/${install.id}/call`, { method: 'POST', body: { method: 'listInvoices', args: { status: 'AUTHORISED' } } });
    assert.equal(invoices.json.result[0].number, 'INV-0001'); assert.equal(invoices.json.result[0].date, '2026-10-01');
    assert.equal((await api(`/integrations/installs/${install.id}/call`, { method: 'POST', body: { method: 'configure' } })).status, 404);
});

test('integrations.health: checks stamp lastCheckAt, count consecutive failures (degraded → failing) and emit integration.health events', async () => {
    const sub = await api('/webhooks/subscriptions', { method: 'POST', body: { url: 'http://127.0.0.1:9/never', events: ['integration.health'] } });
    const ok = await api(`/integrations/installs/${install.id}/health/check`, { method: 'POST' });
    assert.equal(ok.json.status, 'healthy'); assert.ok(ok.json.lastCheckAt); assert.equal(ok.json.consecutiveFailures, 0); assert.equal(ok.json.history.length, 1);
    xeroDown = true;
    const d1 = await api(`/integrations/installs/${install.id}/health/check`, { method: 'POST' }); assert.equal(d1.json.status, 'degraded'); assert.equal(d1.json.consecutiveFailures, 1); assert.equal(d1.json.lastReason, 'request_failed');
    await api(`/integrations/installs/${install.id}/health/check`, { method: 'POST' });
    const f = await api(`/integrations/installs/${install.id}/health/check`, { method: 'POST' }); assert.equal(f.json.status, 'failing'); assert.equal(f.json.consecutiveFailures, 3); assert.equal(f.json.lastHealthyAt, ok.json.lastCheckAt);
    const events = handle.services.store.find('events', (e) => e.type === 'integration.health').map((e) => e.data.status);
    assert.deepEqual(events, ['healthy', 'degraded', 'failing']);
    assert.ok(handle.services.store.find('deliveries', (d) => d.subscriptionId === sub.json.id).length >= 3);
    xeroDown = false;
    const back = await api(`/integrations/installs/${install.id}/health/check`, { method: 'POST' }); assert.equal(back.json.status, 'healthy'); assert.equal(back.json.history.length, 5);
    const all = await handle.services.integrations.checkAll(); assert.equal(all.length, 1); assert.equal(all[0].health.status, 'healthy');
    assert.equal((await api(`/integrations/installs/${install.id}/health`)).json.consecutiveFailures, 0);
    await api(`/webhooks/subscriptions/${sub.json.id}`, { method: 'DELETE' });
});

test('integrations.disconnect: cleanup revokes the install token, deactivates its subscriptions and wipes credentials', async () => {
    const sub = await api('/webhooks/subscriptions', { method: 'POST', token: install.token, body: { url: 'http://127.0.0.1:9/x', events: ['project.created'] } });
    assert.equal(sub.status, 403, 'install token is read-only');
    handle.services.webhooks.createSubscription({ url: 'http://127.0.0.1:9/x', events: ['project.created'], installId: install.id, namespace: 'live' });
    assert.equal((await api('/me', { token: install.token })).status, 200);
    const gone = await api(`/integrations/installs/${install.id}`, { method: 'DELETE' });
    assert.equal(gone.status, 200); assert.equal(gone.json.status, 'disconnected'); assert.equal(gone.json.hasCredentials, false);
    assert.deepEqual(gone.json.cleanup.tokensRevoked, [install.tokenId]); assert.equal(gone.json.cleanup.subscriptionsDeactivated.length, 1); assert.equal(gone.json.cleanup.credentialsWiped, true);
    const me = await api('/me', { token: install.token }); assert.equal(me.status, 401); assert.equal(me.json.error.code, 'token_revoked');
    assert.equal(handle.services.webhooks.listSubscriptions({ installId: install.id })[0].active, false);
    assert.equal((await api(`/integrations/installs/${install.id}/test`, { method: 'POST' })).status, 409);
    assert.equal((await api(`/integrations/installs/${install.id}`, { method: 'DELETE' })).status, 409);
    await handle.services.store.save(); const persisted = await store.get('platform'); assert.equal(persisted.installs.find((i) => i.id === install.id).credentials, null);
});
