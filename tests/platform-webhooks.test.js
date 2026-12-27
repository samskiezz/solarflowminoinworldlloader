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
const { verifySignature, retrySchedule, sign } = require('../src/platform/webhooks');

let server; let base; let handle; let receiver; let receiverUrl; let token;
const received = []; let receiverMode = 'ok';
const adminJwt = () => jwt.sign({ userId: 1, email: 'admin@example.test', role: 'admin' }, config.auth.jwtSecret, { issuer: config.auth.jwtIssuer, expiresIn: '1h' });
const api = async (path, { method = 'GET', body, headers = {} } = {}) => {
    const h = { authorization: `Bearer ${token}`, ...headers }; if (body !== undefined) h['content-type'] = 'application/json';
    const res = await fetch(`${base}/api/v1${path}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text(); let json = null; try { json = text ? JSON.parse(text) : null; } catch { json = null; }
    return { status: res.status, headers: res.headers, json };
};
const waitFor = async (fn, ms = 4000) => { const until = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > until) throw new Error('timeout waiting'); await new Promise((r) => setTimeout(r, 10)); } };

before(async () => {
    const app = express();
    const store = new StateStore(tempDir('platform-wh-')); await store.init();
    handle = mount(app, { security: new SecurityService(), store, config, logger }, { startWorkers: false, webhookBaseDelayMs: 20, webhookMaxDelayMs: 100, webhookTimeoutMs: 500 });
    await handle.ready;
    handle.services.webhooks.start(15);
    server = http.createServer(app); await new Promise((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${server.address().port}`;
    // The subscriber: records every request (raw body + headers) and answers per `receiverMode`.
    receiver = http.createServer((req, res) => { const chunks = []; req.on('data', (c) => chunks.push(c)); req.on('end', () => { const raw = Buffer.concat(chunks).toString('utf8'); received.push({ path: req.url, headers: req.headers, raw, body: JSON.parse(raw) }); if (receiverMode === 'fail') { res.statusCode = 500; return res.end('boom'); } if (receiverMode === 'hang') return setTimeout(() => { try { res.end(); } catch { /* closed */ } }, 1500); res.statusCode = 200; res.end('{"ok":true}'); }); });
    await new Promise((r) => receiver.listen(0, '127.0.0.1', r)); receiverUrl = `http://127.0.0.1:${receiver.address().port}/hooks`;
    token = adminJwt();
});
after(async () => { await handle.stop(); server.close(); receiver.closeAllConnections(); receiver.close(); });

let sub; let secret;
test('webhooks.subscribe: subscriptions validate events/URLs/schema versions and return the signing secret once', async () => {
    const bad = await api('/webhooks/subscriptions', { method: 'POST', body: { url: 'ftp://x', events: ['nope'] } });
    assert.equal(bad.status, 422); assert.ok(bad.json.error.details.events);
    const created = await api('/webhooks/subscriptions', { method: 'POST', body: { url: receiverUrl, events: ['project.created', 'project.updated', 'webhook.test'], description: 'CRM sync' } });
    assert.equal(created.status, 201); sub = created.json; secret = sub.secret;
    assert.match(secret, /^whsec_/); assert.equal(sub.schemaVersion, '2025-06'); assert.equal(sub.active, true);
    const list = await api('/webhooks/subscriptions'); assert.equal(list.json.length, 1); assert.equal(list.json[0].secret, undefined); assert.match(list.json[0].secretHint, /^whsec_…$/);
    const schemas = await fetch(`${base}/api/v1/webhooks/schemas`).then((r) => r.json());
    assert.ok(schemas.events['project.created'].data.required.includes('id')); assert.deepEqual(schemas.retry, [20, 40, 80, 100, 100]); assert.equal(schemas.latest, '2025-06');
});

test('webhooks.deliver: a project.created event is delivered with timestamped HMAC-SHA256 headers that verify', async () => {
    const created = await api('/projects', { method: 'POST', body: { name: 'Hooked' } });
    const msg = await waitFor(() => received.find((r) => r.headers['x-solarflow-event'] === 'project.created'));
    assert.equal(msg.body.type, 'project.created'); assert.equal(msg.body.data.id, created.json.id); assert.equal(msg.body.schemaVersion, '2025-06'); assert.equal(msg.body.meta.attempt, 1);
    assert.match(msg.headers['x-solarflow-signature'], /^t=\d+,v1=[0-9a-f]{64}$/);
    assert.equal(msg.headers['x-solarflow-timestamp'], msg.headers['x-solarflow-signature'].match(/t=(\d+)/)[1]);
    const ok = verifySignature({ secret, header: msg.headers['x-solarflow-signature'], rawBody: msg.raw }); assert.equal(ok.ok, true);
    assert.equal(verifySignature({ secret: 'whsec_wrong', header: msg.headers['x-solarflow-signature'], rawBody: msg.raw }).reason, 'signature_mismatch');
    assert.equal(verifySignature({ secret, header: msg.headers['x-solarflow-signature'], rawBody: msg.raw + ' ' }).reason, 'signature_mismatch');
    assert.equal(verifySignature({ secret, header: msg.headers['x-solarflow-signature'], rawBody: msg.raw, now: Date.now() + 3600 * 1000 }).reason, 'timestamp_out_of_tolerance');
    assert.equal(verifySignature({ secret, header: 'garbage', rawBody: msg.raw }).reason, 'malformed_header');
    const t = 1700000000; assert.equal(sign('s', t, '{}'), require('crypto').createHmac('sha256', 's').update(`${t}.{}`).digest('hex'));
    const viaApi = await api('/webhooks/verify', { method: 'POST', body: { subscriptionId: sub.id, signature: msg.headers['x-solarflow-signature'], body: msg.raw } }); assert.equal(viaApi.json.ok, true);
    const d = await waitFor(async () => (await api(`/webhooks/deliveries?subscriptionId=${sub.id}&status=delivered`)).json.data[0]);
    assert.equal(d.eventType, 'project.created'); assert.equal(d.attempts[0].status, 200); assert.equal(d.attempts[0].responseBody, '{"ok":true}');
});

let deadDelivery;
test('webhooks.retry: failures follow the exponential schedule, then land in the dead-letter queue with the full attempt log', async () => {
    receiverMode = 'fail'; received.length = 0;
    await api('/webhooks/subscriptions', { method: 'PATCH', body: {} }); // no-op shape check below
    const test1 = await api(`/webhooks/subscriptions/${sub.id}/test`, { method: 'POST' });
    assert.equal(test1.status, 202); assert.equal(test1.json.maxAttempts, 6);
    const dead = await waitFor(async () => { const r = await api(`/webhooks/deliveries/${test1.json.id}`); return r.json.status === 'dead' ? r.json : null; }, 6000);
    assert.equal(dead.attemptCount, 6); assert.ok(dead.attempts.every((a) => a.status === 500 && a.responseBody === 'boom'));
    const gaps = dead.attempts.slice(1).map((a, i) => Date.parse(a.at) - Date.parse(dead.attempts[i].at));
    assert.ok(gaps[0] >= 15 && gaps[1] >= gaps[0] - 10 && gaps[2] >= gaps[1] - 10, `backoff gaps ${gaps.join(',')}`);
    assert.deepEqual(retrySchedule({ retries: 5, baseDelayMs: 20, maxDelayMs: 100 }), [20, 40, 80, 100, 100]);
    assert.ok(dead.request.headers['x-solarflow-signature'].endsWith('v1=<hmac>'), 'inspection redacts the hmac');
    assert.equal(JSON.parse(dead.request.body).type, 'webhook.test');
    const dlq = await api('/webhooks/dead-letters'); assert.equal(dlq.json.length, 1); assert.equal(dlq.json[0].deliveryId, test1.json.id); assert.equal(dlq.json[0].reason, 'HTTP 500');
    const subStats = (await api(`/webhooks/subscriptions/${sub.id}`)).json.stats; assert.equal(subStats.dead, 1); assert.equal(subStats.delivered, 1);
    deadDelivery = { delivery: dead, deadLetter: dlq.json[0] };
});

test('webhooks.replay: dead letters can be requeued, deliveries and whole events replayed, and timeouts are recorded', async () => {
    receiverMode = 'ok'; received.length = 0;
    const requeued = await api(`/webhooks/dead-letters/${deadDelivery.deadLetter.id}/retry`, { method: 'POST' });
    assert.equal(requeued.status, 202); assert.equal(requeued.json.status, 'pending');
    const done = await waitFor(async () => { const r = await api(`/webhooks/deliveries/${deadDelivery.delivery.id}`); return r.json.status === 'delivered' ? r.json : null; });
    assert.equal(done.attemptCount, 7); assert.equal((await api('/webhooks/dead-letters')).json.length, 0);
    assert.equal((await api(`/webhooks/dead-letters/${deadDelivery.deadLetter.id}/retry`, { method: 'POST' })).status, 409, 'already requeued');
    const replay = await api(`/webhooks/deliveries/${done.id}/replay`, { method: 'POST' });
    assert.equal(replay.status, 202); assert.equal(replay.json.replayOf, done.id);
    await waitFor(() => received.some((r) => r.headers['x-solarflow-delivery'] === replay.json.id && r.body.meta.replayOf === done.id));
    const events = await api('/webhooks/events?type=project.created'); assert.equal(events.json.data.length, 1);
    received.length = 0;
    const evReplay = await api(`/webhooks/events/${events.json.data[0].id}/replay`, { method: 'POST', body: {} });
    assert.equal(evReplay.status, 202); assert.equal(evReplay.json.length, 1);
    const msg = await waitFor(() => received.find((r) => r.headers['x-solarflow-event'] === 'project.created'));
    assert.equal(msg.body.meta.replayOf, `event:${events.json.data[0].id}`);
    assert.equal((await api(`/webhooks/events/${events.json.data[0].id}/replay`, { method: 'POST', body: { subscriptionId: 'whs_nope' } })).status, 404);
    receiverMode = 'hang';
    const t2 = await api(`/webhooks/subscriptions/${sub.id}/test`, { method: 'POST' });
    const timedOut = await waitFor(async () => { const r = await api(`/webhooks/deliveries/${t2.json.id}`); return r.json.attemptCount >= 1 ? r.json : null; }, 5000);
    assert.equal(timedOut.attempts[0].error, 'timeout'); assert.equal(timedOut.attempts[0].status, null);
    receiverMode = 'ok';
    await handle.services.webhooks.drain({ untilMs: 6000 });
});

test('webhooks.schema: subscriptions pick a payload schema version; the legacy envelope is still produced', async () => {
    const legacy = await api('/webhooks/subscriptions', { method: 'POST', body: { url: receiverUrl + '?v=legacy', events: ['*'], schemaVersion: '2024-01' } });
    assert.equal(legacy.status, 201);
    received.length = 0;
    await api('/projects', { method: 'POST', body: { name: 'Versioned' } });
    const msgs = await waitFor(() => { const m = received.filter((r) => r.body.type === 'project.created' || r.body.event === 'project.created'); return m.length === 2 ? m : null; });
    const old = msgs.find((m) => m.path.includes('v=legacy')); const current = msgs.find((m) => !m.path.includes('v=legacy'));
    assert.deepEqual(Object.keys(old.body).sort(), ['createdAt', 'data', 'event', 'id']); assert.equal(old.headers['x-solarflow-schema-version'], '2024-01');
    assert.deepEqual(Object.keys(current.body).sort(), ['apiVersion', 'data', 'id', 'meta', 'occurredAt', 'schemaVersion', 'type']);
    assert.equal(old.body.id, current.body.id, 'one event, two envelopes');
    const rotated = await api(`/webhooks/subscriptions/${legacy.json.id}`, { method: 'PATCH', body: { rotateSecret: true, schemaVersion: '2025-06', active: false } });
    assert.match(rotated.json.secret, /^whsec_/); assert.notEqual(rotated.json.secret, legacy.json.secret); assert.equal(rotated.json.active, false);
    assert.equal((await api(`/webhooks/subscriptions/${legacy.json.id}`, { method: 'PATCH', body: { schemaVersion: '1999' } })).status, 422);
    assert.equal((await api(`/webhooks/subscriptions/${legacy.json.id}`, { method: 'DELETE' })).status, 204);
    assert.equal((await api(`/webhooks/subscriptions/${legacy.json.id}`)).status, 404);
});
