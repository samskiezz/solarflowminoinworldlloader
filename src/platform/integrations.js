/**
 * Connector installs (825–829): permission previews, install approvals,
 * connection tests, health monitoring with last-check timestamps, and
 * disconnect cleanup (tokens + webhook subscriptions revoked, credentials
 * wiped). Credentials are encrypted at rest with AES-256-GCM under a key
 * derived from the JWT secret.
 */
'use strict';

const crypto = require('crypto');
const { ApiError } = require('./errors');
const connectors = require('./connectors');

function keyFrom(secret) { return crypto.createHash('sha256').update(String(secret)).digest(); }
function encrypt(obj, key) { const iv = crypto.randomBytes(12); const c = crypto.createCipheriv('aes-256-gcm', key, iv); const data = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]); return `${iv.toString('base64')}.${c.getAuthTag().toString('base64')}.${data.toString('base64')}`; }
function decrypt(text, key) { const [iv, tag, data] = String(text).split('.').map((p) => Buffer.from(p, 'base64')); const d = crypto.createDecipheriv('aes-256-gcm', key, iv); d.setAuthTag(tag); return JSON.parse(Buffer.concat([d.update(data), d.final()]).toString('utf8')); }

class IntegrationService {
    constructor(store, { secret, credentials, webhooks, http = undefined, now = () => Date.now(), logger = null } = {}) {
        this.store = store; this.key = keyFrom(secret); this.credentials = credentials; this.webhooks = webhooks; this.http = http; this.now = now; this.logger = logger;
        this.instances = new Map(); this.timer = null;
    }

    catalogue() { return connectors.catalogue(); }

    /** 827: what the install would be allowed to read/write, before anything is installed. */
    permissionPreview(connectorId, { capabilities = null } = {}) {
        const def = connectors.get(connectorId); if (!def) throw ApiError.notFound(`Connector ${connectorId}`);
        const all = def.capabilities();
        const wanted = capabilities && capabilities.length ? all.filter((c) => capabilities.includes(c.id)) : all;
        const unknown = (capabilities || []).filter((c) => !all.some((x) => x.id === c)); if (unknown.length) throw ApiError.validation({ capabilities: `Unknown capabilities for ${connectorId}: ${unknown.join(', ')}` });
        const dataCategories = [...new Set(wanted.flatMap((c) => c.data))];
        return { connector: { id: def.id, kind: def.kind, name: def.name, docs: def.docs }, requires: def.credentialFields.filter((c) => c.required !== false).map((c) => c.key), grants: wanted.map((c) => ({ capability: c.id, access: c.access, description: c.description, data: c.data })), reads: wanted.filter((c) => c.access === 'read').map((c) => c.id), writes: wanted.filter((c) => c.access === 'write').map((c) => c.id), dataCategories, sharesDataWith: def.name, platformScopesIssued: [`integrations:read`, ...(wanted.some((c) => c.access === 'write') ? ['projects:write', 'webhooks:write'] : ['projects:read', 'webhooks:read'])], approvalRequired: true };
    }

    publicInstall(i) { const { credentials, ...rest } = i; return { ...rest, hasCredentials: Boolean(credentials) }; }
    get(id) { const i = this.store.get('installs', id); if (!i) throw ApiError.notFound('Install'); return i; }
    list({ namespace = null } = {}) { return this.store.col('installs').filter((i) => !namespace || i.namespace === namespace).map((i) => this.publicInstall(i)); }

    /** 828: an install request waits for approval; credentials are stored encrypted straight away. */
    request({ connector, name = '', credentials, capabilities = null, requestedBy = null, namespace = 'live' }) {
        const preview = this.permissionPreview(connector, { capabilities });
        const def = connectors.get(connector);
        const missing = preview.requires.filter((k) => !(credentials && credentials[k]));
        if (missing.length) throw ApiError.validation({ credentials: `Missing credentials: ${missing.join(', ')}` });
        const row = this.store.insert('installs', { id: `ins_${crypto.randomBytes(6).toString('hex')}`, connector, kind: def.kind, name: name || def.name, namespace, status: 'pending_approval', capabilities: preview.grants.map((g) => g.capability), permissionPreview: preview, credentials: encrypt(credentials, this.key), requestedBy, requestedAt: new Date(this.now()).toISOString(), approvedBy: null, approvedAt: null, rejectedReason: null, lastTest: null, health: { status: 'unknown', lastCheckAt: null, consecutiveFailures: 0, history: [] }, tokenId: null, disconnectedAt: null });
        return this.publicInstall(row);
    }

    approve(id, { approvedBy }) {
        const i = this.get(id); if (i.status !== 'pending_approval') throw ApiError.conflict(`Install is ${i.status}, not pending approval`);
        const token = this.credentials.create({ name: `${i.name} (install ${i.id})`, scopes: i.permissionPreview.platformScopesIssued, sandbox: i.namespace === 'sandbox', installId: i.id, createdBy: approvedBy });
        this.store.update('installs', id, { status: 'installed', approvedBy, approvedAt: new Date(this.now()).toISOString(), tokenId: token.id });
        return { ...this.publicInstall(i), token: token.token };
    }

    reject(id, { reason = '', by = null }) { const i = this.get(id); if (i.status !== 'pending_approval') throw ApiError.conflict(`Install is ${i.status}, not pending approval`); this.store.update('installs', id, { status: 'rejected', rejectedReason: reason, rejectedBy: by, rejectedAt: new Date(this.now()).toISOString(), credentials: null }); return this.publicInstall(i); }

    instance(i) {
        if (!i.credentials) throw ApiError.conflict('Install has no credentials (disconnected or rejected)');
        let inst = this.instances.get(i.id);
        if (!inst) { inst = connectors.get(i.connector).create({ http: this.http, now: this.now }); this.instances.set(i.id, inst); }
        inst.configure(decrypt(i.credentials, this.key));
        return inst;
    }

    /** 825: run the connector's connection test and record the result on the install. */
    async test(id) {
        const i = this.get(id);
        const result = await this.instance(i).test();
        this.store.update('installs', id, { lastTest: result });
        return result;
    }

    /** 826: a health probe with last-check timestamp, consecutive-failure count and a bounded history; emits a webhook on state change. */
    async check(id) {
        const i = this.get(id); if (i.status !== 'installed') return i.health;
        const probe = await this.instance(i).health();
        const prev = i.health || { status: 'unknown', consecutiveFailures: 0, history: [] };
        const failures = probe.status === 'failing' ? (prev.consecutiveFailures || 0) + 1 : 0;
        const status = probe.status === 'failing' ? (failures >= 3 ? 'failing' : 'degraded') : probe.status;
        const health = { status, lastCheckAt: probe.checkedAt, lastLatencyMs: probe.latencyMs, lastReason: probe.reason || null, lastMessage: probe.message || null, consecutiveFailures: failures, lastHealthyAt: status === 'healthy' ? probe.checkedAt : prev.lastHealthyAt || null, history: [...(prev.history || []), { at: probe.checkedAt, status, latencyMs: probe.latencyMs }].slice(-50) };
        this.store.update('installs', id, { health });
        if (prev.status !== status && this.webhooks) { try { this.webhooks.emit('integration.health', { installId: i.id, connector: i.connector, status }, { namespace: i.namespace }); } catch (e) { if (this.logger) this.logger.warn('health event failed', { message: e.message }); } }
        return health;
    }

    async checkAll() { const out = []; for (const i of this.store.find('installs', (x) => x.status === 'installed')) { try { out.push({ id: i.id, health: await this.check(i.id) }); } catch (e) { out.push({ id: i.id, error: e.message }); } } return out; }
    startMonitor(intervalMs = 5 * 60 * 1000) { if (this.timer) return; this.timer = setInterval(() => this.checkAll().catch(() => {}), intervalMs); this.timer.unref(); }
    stopMonitor() { if (this.timer) clearInterval(this.timer); this.timer = null; }

    /** 829: disconnect = revoke the install's tokens, deactivate its webhook subscriptions, wipe credentials. */
    disconnect(id, { by = null, reason = 'disconnected' } = {}) {
        const i = this.get(id); if (i.status === 'disconnected') throw ApiError.conflict('Install already disconnected');
        const tokens = this.credentials.list({ installId: id }).map((t) => { this.credentials.revoke(t.id, reason); return t.id; });
        const subscriptions = this.webhooks ? this.webhooks.listSubscriptions({ installId: id }).map((s) => { this.webhooks.updateSubscription(s.id, { active: false }); return s.id; }) : [];
        const pendingOps = this.store.find('operations', (o) => o.principal && tokens.includes(o.principal) && ['queued', 'running'].includes(o.status)).map((o) => { this.store.update('operations', o.id, { cancelRequested: true }); return o.id; });
        this.instances.delete(id);
        this.store.update('installs', id, { status: 'disconnected', credentials: null, disconnectedAt: new Date(this.now()).toISOString(), disconnectedBy: by, cleanup: { tokensRevoked: tokens, subscriptionsDeactivated: subscriptions, operationsCancelled: pendingOps, credentialsWiped: true } });
        return this.publicInstall(this.get(id));
    }

    /** Call a connector method on an installed integration (used by the API's proxy route). */
    async call(id, method, args) {
        const i = this.get(id); if (i.status !== 'installed') throw ApiError.conflict(`Install is ${i.status}`);
        const inst = this.instance(i); if (typeof inst[method] !== 'function' || ['configure', 'test', 'health', 'capabilities', 'missing', 'isConfigured', 'lastTest', 'lastHealth', 'credentialFields'].includes(method)) throw ApiError.notFound(`Method ${method}`);
        try { return await inst[method](args); } catch (e) { throw new ApiError(e.code === 'unauthorized' ? 502 : e.code === 'not_configured' ? 409 : 502, e.code || 'connector_error', e.message, e.details || null); }
    }
}

module.exports = { IntegrationService, encrypt, decrypt };
