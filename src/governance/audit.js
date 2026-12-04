/**
 * Security events and the tamper-evident audit log (857–860).
 *
 * Every entry carries the SHA-256 of its canonical JSON plus the previous
 * entry's hash, so editing, deleting or reordering a stored entry breaks
 * the chain and `verify()` says exactly where. Retention prunes old
 * entries but keeps an *anchor* (seq + hash of the last pruned entry) so
 * the surviving chain still verifies back to a known root. External
 * forwarding ships entries in HTTP batches to a configured URL (security
 * `auditForwardUrl`) with an at-least-once cursor.
 */
'use strict';

const crypto = require('crypto');
const http = require('http');
const https = require('https');

const SEVERITIES = ['info', 'low', 'medium', 'high', 'critical'];

/** Deterministic JSON: object keys sorted recursively, arrays kept in order. */
function canonical(value) {
    if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
    if (value && typeof value === 'object') {
        return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
    }
    return JSON.stringify(value === undefined ? null : value);
}

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

function entryHash(entry) {
    const { hash, ...rest } = entry; // eslint-disable-line no-unused-vars
    return sha256(canonical(rest));
}

/** Minimal JSON POST with a timeout; resolves { status, body }. */
function postJson(url, body, options = {}) {
    return new Promise((resolve, reject) => {
        const target = new URL(url);
        const lib = target.protocol === 'https:' ? https : http;
        const payload = Buffer.from(JSON.stringify(body));
        const req = lib.request(target, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Content-Length': payload.length, ...(options.headers || {}) },
            timeout: options.timeoutMs || 5000
        }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
        });
        req.on('timeout', () => req.destroy(new Error('forward timeout')));
        req.on('error', reject);
        req.end(payload);
    });
}

class AuditLog {
    /**
     * @param {object} options
     * @param {object} [options.store]            StateStore-like persistence
     * @param {string} [options.key]
     * @param {number} [options.retentionDays]    security.auditRetentionDays
     * @param {string} [options.forwardUrl]       security.auditForwardUrl
     * @param {number} [options.forwardBatchSize]
     * @param {number} [options.forwardIntervalMs]
     * @param {object} [options.logger]
     */
    constructor(options = {}) {
        this.store = options.store || null;
        this.key = options.key || 'governance_audit';
        this.retentionDays = Number(options.retentionDays || 365);
        this.forwardUrl = options.forwardUrl || null;
        this.forwardBatchSize = Number(options.forwardBatchSize || 50);
        this.forwardIntervalMs = Number(options.forwardIntervalMs || 30000);
        this.forwardHeaders = options.forwardHeaders || {};
        this.logger = options.logger || null;
        this.post = options.post || postJson;
        this.state = { anchor: null, entries: [], forwardCursor: 0, forwardFailures: 0, lastForwardAt: null };
        this.loaded = !this.store;
        this.timer = null;
    }

    async load() {
        if (this.loaded) return this.state;
        const saved = await this.store.get(this.key);
        if (saved && Array.isArray(saved.entries)) this.state = { forwardCursor: 0, forwardFailures: 0, lastForwardAt: null, ...saved };
        this.loaded = true;
        return this.state;
    }

    async save() { if (this.store) await this.store.set(this.key, this.state); }

    get entries() { return this.state.entries; }

    lastHash() {
        const last = this.state.entries[this.state.entries.length - 1];
        return last ? last.hash : (this.state.anchor ? this.state.anchor.hash : 'genesis');
    }

    nextSeq() {
        const last = this.state.entries[this.state.entries.length - 1];
        return last ? last.seq + 1 : (this.state.anchor ? this.state.anchor.seq + 1 : 1);
    }

    /** Appends a security event. Returns the stored entry (with seq and hash). */
    async append(event) {
        await this.load();
        if (!event || !event.type) throw new Error('Audit event needs a type');
        const entry = {
            seq: this.nextSeq(),
            at: event.at || new Date().toISOString(),
            type: String(event.type),
            severity: SEVERITIES.includes(event.severity) ? event.severity : 'info',
            outcome: event.outcome || 'success',
            actor: event.actor || 'system',
            tenantId: event.tenantId || null,
            target: event.target || null,
            ip: event.ip || null,
            details: event.details || {},
            prevHash: this.lastHash()
        };
        entry.hash = entryHash(entry);
        this.state.entries.push(entry);
        await this.save();
        return entry;
    }

    /** Walks the chain; reports the first broken link, if any. */
    async verify() {
        await this.load();
        let prev = this.state.anchor ? this.state.anchor.hash : 'genesis';
        let expectedSeq = this.state.anchor ? this.state.anchor.seq + 1 : 1;
        for (const entry of this.state.entries) {
            if (entry.seq !== expectedSeq) return { ok: false, entries: this.state.entries.length, brokenAt: entry.seq, reason: 'sequence gap' };
            if (entry.prevHash !== prev) return { ok: false, entries: this.state.entries.length, brokenAt: entry.seq, reason: 'previous hash mismatch' };
            if (entryHash(entry) !== entry.hash) return { ok: false, entries: this.state.entries.length, brokenAt: entry.seq, reason: 'entry hash mismatch' };
            prev = entry.hash;
            expectedSeq += 1;
        }
        return { ok: true, entries: this.state.entries.length, head: prev, anchor: this.state.anchor };
    }

    async list(filter = {}) {
        await this.load();
        const since = filter.since ? Date.parse(filter.since) : null;
        let out = this.state.entries.filter((e) =>
            (!filter.type || e.type === filter.type || (filter.type.endsWith('*') && e.type.startsWith(filter.type.slice(0, -1)))) &&
            (!filter.severity || e.severity === filter.severity) &&
            (!filter.actor || e.actor === filter.actor) &&
            (!filter.tenantId || e.tenantId === filter.tenantId) &&
            (!since || Date.parse(e.at) >= since));
        if (filter.limit) out = out.slice(-Number(filter.limit));
        return out;
    }

    // ---------------------------------------------------------------- retention

    /** Prunes entries older than the retention window; keeps a chain anchor. */
    async applyRetention(now = Date.now(), options = {}) {
        await this.load();
        const days = Number(options.retentionDays || this.retentionDays);
        const cutoff = now - days * 86400000;
        // Only a contiguous prefix may go, so the surviving chain stays linked
        // to the anchor; entries not yet forwarded are never pruned.
        let pruneCount = 0;
        let lastPruned = null;
        for (const entry of this.state.entries) {
            const forwarded = !this.forwardUrl || entry.seq <= this.state.forwardCursor;
            if (!(Date.parse(entry.at) < cutoff && forwarded)) break;
            lastPruned = entry;
            pruneCount += 1;
        }
        const keep = this.state.entries.slice(pruneCount);
        const anchor = lastPruned ? { seq: lastPruned.seq, hash: lastPruned.hash, prunedAt: new Date(now).toISOString() } : this.state.anchor;
        if (!options.dryRun) {
            this.state.anchor = anchor;
            this.state.entries = keep;
            await this.save();
        }
        return { removed: pruneCount, kept: keep.length, cutoff: new Date(cutoff).toISOString(), retentionDays: days, anchor, dryRun: Boolean(options.dryRun) };
    }

    // --------------------------------------------------------------- forwarding

    pendingForward() {
        return this.state.entries.filter((e) => e.seq > this.state.forwardCursor);
    }

    /** Ships one batch; returns what happened so callers (and tests) can see it. */
    async flush() {
        await this.load();
        if (!this.forwardUrl) return { forwarded: 0, skipped: 'no forward url' };
        const batch = this.pendingForward().slice(0, this.forwardBatchSize);
        if (!batch.length) return { forwarded: 0 };
        const body = { source: 'solarflow', sentAt: new Date().toISOString(), head: batch[batch.length - 1].hash, entries: batch };
        try {
            const res = await this.post(this.forwardUrl, body, { headers: this.forwardHeaders });
            if (res.status < 200 || res.status >= 300) throw new Error(`forward receiver answered ${res.status}`);
            this.state.forwardCursor = batch[batch.length - 1].seq;
            this.state.forwardFailures = 0;
            this.state.lastForwardAt = new Date().toISOString();
            await this.save();
            return { forwarded: batch.length, cursor: this.state.forwardCursor, remaining: this.pendingForward().length };
        } catch (error) {
            this.state.forwardFailures += 1;
            if (this.logger) this.logger.warn('audit forward failed', { message: error.message, failures: this.state.forwardFailures });
            return { forwarded: 0, error: error.message, failures: this.state.forwardFailures };
        }
    }

    start() {
        if (this.timer || !this.forwardUrl) return this;
        this.timer = setInterval(() => { this.flush().catch(() => {}); }, this.forwardIntervalMs);
        if (this.timer.unref) this.timer.unref();
        return this;
    }

    stop() { if (this.timer) clearInterval(this.timer); this.timer = null; }

    // ---------------------------------------------------------------- dashboard

    /** Aggregates the window into the numbers a security dashboard shows. */
    async dashboard(options = {}) {
        await this.load();
        const hours = Number(options.windowHours || 24);
        const now = options.now ? Date.parse(options.now) : Date.now();
        const since = now - hours * 3600000;
        const inWindow = this.state.entries.filter((e) => Date.parse(e.at) >= since && Date.parse(e.at) <= now);
        const count = (list, pick) => {
            const map = {};
            for (const e of list) { const k = pick(e); map[k] = (map[k] || 0) + 1; }
            return map;
        };
        const buckets = Array.from({ length: Math.min(hours, 168) }, (_, i) => ({ hour: new Date(since + i * 3600000).toISOString().slice(0, 13), events: 0, failures: 0 }));
        for (const e of inWindow) {
            const idx = Math.min(buckets.length - 1, Math.floor((Date.parse(e.at) - since) / 3600000));
            if (idx >= 0) { buckets[idx].events += 1; if (e.outcome !== 'success') buckets[idx].failures += 1; }
        }
        const actors = Object.entries(count(inWindow, (e) => e.actor)).sort((a, b) => b[1] - a[1]).slice(0, 10).map(([actor, events]) => ({ actor, events }));
        const failedLogins = inWindow.filter((e) => /login/i.test(e.type) && e.outcome !== 'success');
        const chain = await this.verify();
        return {
            generatedAt: new Date(now).toISOString(), windowHours: hours, total: inWindow.length,
            bySeverity: count(inWindow, (e) => e.severity), byType: count(inWindow, (e) => e.type), byOutcome: count(inWindow, (e) => e.outcome),
            topActors: actors, failedLogins: failedLogins.length,
            suspiciousIps: Object.entries(count(failedLogins.filter((e) => e.ip), (e) => e.ip)).filter(([, n]) => n >= 3).map(([ip, attempts]) => ({ ip, attempts })),
            critical: inWindow.filter((e) => e.severity === 'critical' || e.severity === 'high').slice(-20),
            timeline: buckets, chain: { ok: chain.ok, entries: chain.entries },
            forwarding: { url: this.forwardUrl ? new URL(this.forwardUrl).host : null, pending: this.pendingForward().length, failures: this.state.forwardFailures, lastForwardAt: this.state.lastForwardAt },
            retentionDays: this.retentionDays
        };
    }
}

module.exports = { AuditLog, canonical, entryHash, postJson, sha256, SEVERITIES };
