/**
 * Outbound webhooks (817–823): subscriptions, HMAC-SHA256 signatures with a
 * timestamp, exponential-backoff retry schedule, dead-letter queue, delivery
 * inspection, replay (per delivery and per event) and payload schema
 * versioning. Deliveries go out with Node's http/https clients.
 *
 * Signature header: `X-SolarFlow-Signature: t=<unix seconds>,v1=<hex hmac>`
 * where hmac = HMAC-SHA256(secret, `${t}.${rawBody}`). Receivers verify with
 * `verifySignature()` and reject timestamps outside their tolerance window.
 */
'use strict';

const crypto = require('crypto');
const http = require('http');
const https = require('https');
const { ApiError } = require('./errors');

const SCHEMA_VERSIONS = {
    '2024-01': { description: 'Original envelope: { id, event, createdAt, data }.', envelope: (ev, d) => ({ id: ev.id, event: ev.type, createdAt: ev.occurredAt, data: ev.data }) },
    '2025-06': { description: 'Current envelope: { id, type, occurredAt, apiVersion, schemaVersion, data, meta }. `event` renamed to `type`, `createdAt` to `occurredAt`; meta carries sandbox/attempt/subscription.', envelope: (ev, d, attempt) => ({ id: ev.id, type: ev.type, occurredAt: ev.occurredAt, apiVersion: 'v1', schemaVersion: '2025-06', data: ev.data, meta: { sandbox: Boolean(ev.sandbox), attempt, subscriptionId: d.subscriptionId, replayOf: d.replayOf || null } }) }
};
const LATEST_SCHEMA = '2025-06';

/** Event catalogue with the JSON schema of `data` per event and the versions in which the shape changed. */
const EVENTS = {
    'project.created': { description: 'A project (site/job) was created.', since: '2024-01', data: { type: 'object', required: ['id', 'name'], properties: { id: { type: 'string' }, name: { type: 'string' }, status: { type: 'string' }, createdAt: { type: 'string', format: 'date-time' } } } },
    'project.updated': { description: 'A project changed; `changes` lists the fields.', since: '2024-01', data: { type: 'object', required: ['id', 'changes'], properties: { id: { type: 'string' }, changes: { type: 'array', items: { type: 'string' } } } } },
    'project.deleted': { description: 'A project was deleted.', since: '2024-01', data: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } } },
    'operation.completed': { description: 'An asynchronous operation finished (succeeded, failed or cancelled).', since: '2025-06', data: { type: 'object', required: ['id', 'kind', 'status'], properties: { id: { type: 'string' }, kind: { type: 'string' }, status: { type: 'string', enum: ['succeeded', 'failed', 'cancelled'] } } } },
    'import.completed': { description: 'A CSV import was committed.', since: '2025-06', data: { type: 'object', required: ['id', 'rows'], properties: { id: { type: 'string' }, rows: { type: 'integer' }, errors: { type: 'integer' } } } },
    'integration.health': { description: 'A connector install changed health state.', since: '2025-06', data: { type: 'object', required: ['installId', 'status'], properties: { installId: { type: 'string' }, connector: { type: 'string' }, status: { type: 'string', enum: ['healthy', 'degraded', 'failing'] } } } },
    'telemetry.alert': { description: 'A telemetry rule fired for a device.', since: '2025-06', data: { type: 'object', required: ['device', 'rule'], properties: { device: { type: 'string' }, rule: { type: 'string' }, value: { type: 'number' } } } },
    'webhook.test': { description: 'Sent by POST /webhooks/subscriptions/:id/test.', since: '2024-01', data: { type: 'object', properties: { message: { type: 'string' } } } }
};

function sign(secret, timestamp, rawBody) { return crypto.createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex'); }

/** Receiver-side verification (818): constant-time compare and a timestamp tolerance (default 5 minutes). */
function verifySignature({ secret, header, rawBody, toleranceSeconds = 300, now = Date.now() }) {
    const parts = Object.fromEntries(String(header || '').split(',').map((p) => p.trim().split('=')).filter((p) => p.length === 2));
    const t = Number(parts.t); const given = parts.v1 || '';
    if (!Number.isFinite(t) || !given) return { ok: false, reason: 'malformed_header' };
    if (Math.abs(Math.floor(now / 1000) - t) > toleranceSeconds) return { ok: false, reason: 'timestamp_out_of_tolerance' };
    const expected = sign(secret, t, rawBody);
    if (given.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected))) return { ok: false, reason: 'signature_mismatch' };
    return { ok: true, timestamp: t };
}

/** Retry schedule: base * 2^(attempt-1) capped, so attempts land at base, 2b, 4b, 8b, … (819). */
function retrySchedule({ retries, baseDelayMs, maxDelayMs }) { return Array.from({ length: retries }, (_, i) => Math.min(maxDelayMs, baseDelayMs * 2 ** i)); }

/** Node http(s) POST returning { status, headers, body } (body truncated to 4 KiB for inspection). */
function postJson(url, { headers, body, timeoutMs }) {
    return new Promise((resolve, reject) => {
        let target; try { target = new URL(url); } catch { return reject(new Error('invalid_url')); }
        const mod = target.protocol === 'https:' ? https : http;
        const req = mod.request(target, { method: 'POST', headers: { ...headers, 'content-length': Buffer.byteLength(body) } }, (res) => {
            const chunks = []; let size = 0;
            res.on('data', (c) => { if (size < 4096) { chunks.push(c); size += c.length; } });
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8').slice(0, 4096) }));
        });
        req.setTimeout(timeoutMs, () => req.destroy(new Error('timeout')));
        req.on('error', reject);
        req.end(body);
    });
}

class WebhookService {
    constructor(store, { now = () => Date.now(), logger = null, post = postJson, baseDelayMs = 1000, maxDelayMs = 3600000, timeoutMs = 10000, retries = null, allowPrivate = true } = {}) {
        Object.assign(this, { store, now, logger, post, baseDelayMs, maxDelayMs, timeoutMs, retriesOverride: retries, allowPrivate });
        this.timer = null; this.inFlight = new Set();
    }

    retries() { return this.retriesOverride ?? this.store.setting('api.webhookRetries', 5); }

    publicSubscription(s) { const { secret, ...rest } = s; return { ...rest, secretHint: secret ? `${secret.slice(0, 6)}…` : null }; }

    validateUrl(url) {
        let u; try { u = new URL(String(url)); } catch { throw ApiError.validation({ url: 'A valid http(s) URL is required' }); }
        if (!['http:', 'https:'].includes(u.protocol)) throw ApiError.validation({ url: 'Only http and https URLs are accepted' });
        if (!this.allowPrivate && /^(localhost|127\.|10\.|192\.168\.|169\.254\.|\[::1\])/.test(u.hostname)) throw ApiError.validation({ url: 'Private network URLs are not accepted' });
        return u.toString();
    }

    createSubscription({ url, events, schemaVersion = LATEST_SCHEMA, description = '', secret = null, principal = null, namespace = 'live', installId = null }) {
        const list = Array.isArray(events) ? [...new Set(events)] : [];
        if (!list.length) throw ApiError.validation({ events: 'At least one event is required', known: Object.keys(EVENTS) });
        const unknown = list.filter((e) => e !== '*' && !EVENTS[e]);
        if (unknown.length) throw ApiError.validation({ events: `Unknown events: ${unknown.join(', ')}`, known: Object.keys(EVENTS) });
        if (!SCHEMA_VERSIONS[schemaVersion]) throw ApiError.validation({ schemaVersion: `Unknown schema version; known: ${Object.keys(SCHEMA_VERSIONS).join(', ')}` });
        const row = this.store.insert('subscriptions', { id: `whs_${crypto.randomBytes(6).toString('hex')}`, url: this.validateUrl(url), events: list, schemaVersion, description: String(description).slice(0, 300), secret: secret || `whsec_${crypto.randomBytes(24).toString('hex')}`, active: true, principal, namespace, installId, createdAt: new Date(this.now()).toISOString(), updatedAt: new Date(this.now()).toISOString(), stats: { delivered: 0, failed: 0, dead: 0, lastDeliveryAt: null, lastStatus: null } });
        return { ...this.publicSubscription(row), secret: row.secret }; // the secret is returned once, on creation
    }

    updateSubscription(id, patch) {
        const s = this.store.get('subscriptions', id); if (!s) throw ApiError.notFound('Subscription');
        const next = {};
        if (patch.url !== undefined) next.url = this.validateUrl(patch.url);
        if (patch.events !== undefined) { const unknown = patch.events.filter((e) => e !== '*' && !EVENTS[e]); if (!patch.events.length || unknown.length) throw ApiError.validation({ events: unknown.length ? `Unknown events: ${unknown.join(', ')}` : 'At least one event is required' }); next.events = [...new Set(patch.events)]; }
        if (patch.schemaVersion !== undefined) { if (!SCHEMA_VERSIONS[patch.schemaVersion]) throw ApiError.validation({ schemaVersion: 'Unknown schema version' }); next.schemaVersion = patch.schemaVersion; }
        if (patch.active !== undefined) next.active = Boolean(patch.active);
        if (patch.description !== undefined) next.description = String(patch.description).slice(0, 300);
        if (patch.rotateSecret) next.secret = `whsec_${crypto.randomBytes(24).toString('hex')}`;
        next.updatedAt = new Date(this.now()).toISOString();
        this.store.update('subscriptions', id, next);
        return patch.rotateSecret ? { ...this.publicSubscription(s), secret: s.secret } : this.publicSubscription(s);
    }

    listSubscriptions({ namespace = null, installId = null } = {}) { return this.store.col('subscriptions').filter((s) => (!namespace || s.namespace === namespace) && (!installId || s.installId === installId)).map((s) => this.publicSubscription(s)); }
    getSubscription(id) { const s = this.store.get('subscriptions', id); if (!s) throw ApiError.notFound('Subscription'); return this.publicSubscription(s); }
    deleteSubscription(id) { if (!this.store.remove('subscriptions', id)) throw ApiError.notFound('Subscription'); for (const d of this.store.find('deliveries', (x) => x.subscriptionId === id && x.status === 'pending')) this.store.update('deliveries', d.id, { status: 'cancelled' }); return true; }

    /** Record an event and fan it out to the matching active subscriptions in the same namespace. */
    emit(type, data, { namespace = 'live', sandbox = namespace === 'sandbox' } = {}) {
        if (!EVENTS[type]) throw new Error(`Unknown webhook event ${type}`);
        const event = this.store.insert('events', { id: `evt_${crypto.randomBytes(8).toString('hex')}`, type, data, namespace, sandbox, occurredAt: new Date(this.now()).toISOString() });
        const subs = this.store.find('subscriptions', (s) => s.active && s.namespace === namespace && (s.events.includes('*') || s.events.includes(type)));
        const deliveries = subs.map((s) => this.enqueue(event, s));
        this.trim();
        this.kick();
        return { event, deliveries };
    }

    /** Send a `webhook.test` event to one subscription only. */
    testSubscription(id, message = 'Test delivery from SolarFlow') {
        const sub = this.store.get('subscriptions', id); if (!sub) throw ApiError.notFound('Subscription');
        const event = this.store.insert('events', { id: `evt_${crypto.randomBytes(8).toString('hex')}`, type: 'webhook.test', data: { message }, namespace: sub.namespace, sandbox: sub.namespace === 'sandbox', occurredAt: new Date(this.now()).toISOString() });
        const d = this.enqueue(event, sub); this.kick(); return { event, delivery: d };
    }

    /** Keep the event and delivery logs bounded (oldest first). */
    trim({ events = 5000, deliveries = 10000 } = {}) {
        const ev = this.store.col('events'); if (ev.length > events) ev.splice(0, ev.length - events);
        const dl = this.store.col('deliveries'); if (dl.length > deliveries) { const keep = dl.filter((d) => d.status === 'pending'); const rest = dl.filter((d) => d.status !== 'pending').slice(-(deliveries - keep.length)); dl.splice(0, dl.length, ...keep, ...rest); }
    }

    enqueue(event, sub, { replayOf = null, delayMs = 0 } = {}) {
        const d = this.store.insert('deliveries', { id: `whd_${crypto.randomBytes(8).toString('hex')}`, subscriptionId: sub.id, eventId: event.id, eventType: event.type, schemaVersion: sub.schemaVersion, url: sub.url, status: 'pending', attempts: [], attemptCount: 0, maxAttempts: 1 + this.retries(), nextAttemptAt: new Date(this.now() + delayMs).toISOString(), createdAt: new Date(this.now()).toISOString(), deliveredAt: null, replayOf, request: null });
        return d;
    }

    buildRequest(delivery, event, sub, attempt) {
        const payload = (SCHEMA_VERSIONS[delivery.schemaVersion] || SCHEMA_VERSIONS[LATEST_SCHEMA]).envelope(event, delivery, attempt);
        const rawBody = JSON.stringify(payload);
        const t = Math.floor(this.now() / 1000);
        const headers = { 'content-type': 'application/json', 'user-agent': 'SolarFlow-Webhooks/1.0', 'x-solarflow-event': event.type, 'x-solarflow-delivery': delivery.id, 'x-solarflow-timestamp': String(t), 'x-solarflow-schema-version': delivery.schemaVersion, 'x-solarflow-signature': `t=${t},v1=${sign(sub.secret, t, rawBody)}`, 'x-solarflow-attempt': String(attempt) };
        return { headers, rawBody };
    }

    /** Attempt one delivery now; schedules a retry or dead-letters it on failure. */
    async attempt(deliveryId) {
        const d = this.store.get('deliveries', deliveryId); if (!d || d.status !== 'pending') return d;
        const sub = this.store.get('subscriptions', d.subscriptionId); const event = this.store.get('events', d.eventId);
        if (!sub || !event) { this.store.update('deliveries', d.id, { status: 'cancelled' }); return d; }
        const attempt = d.attemptCount + 1;
        const { headers, rawBody } = this.buildRequest(d, event, sub, attempt);
        const started = this.now(); let outcome;
        try { const res = await this.post(sub.url, { headers, body: rawBody, timeoutMs: this.timeoutMs }); outcome = { status: res.status, body: res.body, ok: res.status >= 200 && res.status < 300 }; }
        catch (e) { outcome = { status: null, error: e.message, ok: false }; }
        const record = { n: attempt, at: new Date(started).toISOString(), durationMs: this.now() - started, status: outcome.status, ok: outcome.ok, error: outcome.error || null, responseBody: outcome.body || null };
        const attempts = [...d.attempts, record];
        const patch = { attempts, attemptCount: attempt, request: { url: sub.url, headers: { ...headers, 'x-solarflow-signature': headers['x-solarflow-signature'].replace(/v1=.*/, 'v1=<hmac>') }, body: rawBody } };
        if (outcome.ok) { Object.assign(patch, { status: 'delivered', deliveredAt: new Date(this.now()).toISOString(), nextAttemptAt: null }); sub.stats.delivered++; }
        else if (attempt >= d.maxAttempts) { Object.assign(patch, { status: 'dead', nextAttemptAt: null, deadAt: new Date(this.now()).toISOString() }); sub.stats.dead++; this.store.insert('deadLetters', { id: `dlq_${crypto.randomBytes(6).toString('hex')}`, deliveryId: d.id, subscriptionId: sub.id, eventId: event.id, eventType: event.type, reason: outcome.error || `HTTP ${outcome.status}`, attempts: attempt, deadAt: patch.deadAt, requeuedAt: null }); }
        else { const delay = retrySchedule({ retries: this.retries(), baseDelayMs: this.baseDelayMs, maxDelayMs: this.maxDelayMs })[attempt - 1]; patch.nextAttemptAt = new Date(this.now() + delay).toISOString(); sub.stats.failed++; }
        sub.stats.lastDeliveryAt = new Date(this.now()).toISOString(); sub.stats.lastStatus = outcome.status || outcome.error;
        this.store.update('subscriptions', sub.id, { stats: sub.stats });
        return this.store.update('deliveries', d.id, patch);
    }

    due() { const t = this.now(); return this.store.find('deliveries', (d) => d.status === 'pending' && new Date(d.nextAttemptAt).getTime() <= t && !this.inFlight.has(d.id)); }

    /** Process every due delivery once (concurrency 8). */
    async processDue() {
        const batch = this.due().slice(0, 64); let done = 0;
        for (let i = 0; i < batch.length; i += 8) await Promise.all(batch.slice(i, i + 8).map(async (d) => { this.inFlight.add(d.id); try { await this.attempt(d.id); done++; } finally { this.inFlight.delete(d.id); } }));
        return done;
    }

    kick() { if (this.kicked) return; this.kicked = true; setImmediate(() => { this.kicked = false; this.processDue().catch((e) => this.logger && this.logger.warn('webhook batch failed', { message: e.message })); }); }
    start(intervalMs = 1000) { if (this.timer) return; this.timer = setInterval(() => this.processDue().catch(() => {}), intervalMs); this.timer.unref(); }
    stop() { if (this.timer) clearInterval(this.timer); this.timer = null; }

    /** Wait until nothing is pending (or every pending delivery waits on a retry further out than `untilMs`). */
    async drain({ untilMs = 5000, stepMs = 5 } = {}) {
        const deadline = Date.now() + untilMs;
        while (Date.now() < deadline) {
            await this.processDue();
            const pending = this.store.find('deliveries', (d) => d.status === 'pending');
            if (!pending.length && !this.inFlight.size) return true;
            await new Promise((r) => setTimeout(r, stepMs));
        }
        return false;
    }

    listDeliveries({ subscriptionId = null, status = null, eventId = null } = {}) { return this.store.find('deliveries', (d) => (!subscriptionId || d.subscriptionId === subscriptionId) && (!status || d.status === status) && (!eventId || d.eventId === eventId)); }
    getDelivery(id) { const d = this.store.get('deliveries', id); if (!d) throw ApiError.notFound('Delivery'); return d; }

    /** Replay one delivery: a fresh delivery of the same event to the same subscription. */
    replayDelivery(id) {
        const d = this.getDelivery(id); const sub = this.store.get('subscriptions', d.subscriptionId); const event = this.store.get('events', d.eventId);
        if (!sub || !event) throw ApiError.conflict('Subscription or event no longer exists');
        const copy = this.enqueue(event, sub, { replayOf: d.id }); this.kick(); return copy;
    }

    /** Replay a stored event to every matching subscription (or one given subscription). */
    replayEvent(eventId, { subscriptionId = null } = {}) {
        const event = this.store.get('events', eventId); if (!event) throw ApiError.notFound('Event');
        const subs = this.store.find('subscriptions', (s) => s.active && s.namespace === event.namespace && (!subscriptionId || s.id === subscriptionId) && (s.events.includes('*') || s.events.includes(event.type)));
        if (subscriptionId && !subs.length) throw ApiError.notFound('Subscription');
        const out = subs.map((s) => this.enqueue(event, s, { replayOf: `event:${event.id}` })); this.kick(); return out;
    }

    listDeadLetters({ subscriptionId = null } = {}) { return this.store.find('deadLetters', (x) => !x.requeuedAt && (!subscriptionId || x.subscriptionId === subscriptionId)); }

    /** Requeue a dead letter: the delivery gets a fresh attempt budget; the dead-letter row is marked requeued. */
    requeueDeadLetter(id) {
        const dl = this.store.get('deadLetters', id); if (!dl) throw ApiError.notFound('Dead letter');
        if (dl.requeuedAt) throw ApiError.conflict('Dead letter already requeued');
        const d = this.store.update('deliveries', dl.deliveryId, { status: 'pending', maxAttempts: dl.attempts + 1 + this.retries(), nextAttemptAt: new Date(this.now()).toISOString(), deadAt: null });
        this.store.update('deadLetters', id, { requeuedAt: new Date(this.now()).toISOString() }); this.kick();
        return d;
    }

    schemas() { return { latest: LATEST_SCHEMA, versions: Object.fromEntries(Object.entries(SCHEMA_VERSIONS).map(([v, s]) => [v, { description: s.description }])), events: Object.fromEntries(Object.entries(EVENTS).map(([k, e]) => [k, { description: e.description, since: e.since, data: e.data }])), signature: { header: 'X-SolarFlow-Signature', format: 't=<unix seconds>,v1=<hex HMAC-SHA256(secret, t + "." + body)>', toleranceSeconds: 300 }, retry: retrySchedule({ retries: this.retries(), baseDelayMs: this.baseDelayMs, maxDelayMs: this.maxDelayMs }) }; }
}

module.exports = { WebhookService, verifySignature, sign, retrySchedule, postJson, EVENTS, SCHEMA_VERSIONS, LATEST_SCHEMA };
