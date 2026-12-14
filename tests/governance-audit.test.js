'use strict';

require('./helpers');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { tempDir } = require('./helpers');
const StateStore = require('../src/data/StateStore');
const { AuditLog, canonical, entryHash } = require('../src/governance/audit');

/** A local receiver standing in for a SIEM: records batches, can fail on demand. */
async function receiver() {
    const batches = [];
    let failNext = 0;
    const server = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            if (failNext > 0) { failNext -= 1; res.writeHead(503); return res.end('busy'); }
            batches.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
            res.writeHead(202, { 'Content-Type': 'application/json' });
            res.end('{"accepted":true}');
        });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    return { url: `http://127.0.0.1:${server.address().port}/ingest`, batches, fail: (n) => { failNext = n; }, close: () => server.close() };
}

test('governance.audit.canonical hashing is key-order independent', () => {
    assert.equal(canonical({ b: 1, a: [1, { d: 2, c: 3 }] }), '{"a":[1,{"c":3,"d":2}],"b":1}');
    assert.equal(entryHash({ x: 1, y: 2, hash: 'ignored' }), entryHash({ y: 2, x: 1 }));
});

test('governance.audit.hashChain detects edits, deletions and reordering', async () => {
    const store = await new StateStore(tempDir()).init();
    const log = new AuditLog({ store });
    const first = await log.append({ type: 'auth.login', actor: 'u1', outcome: 'success' });
    await log.append({ type: 'auth.login', actor: 'u2', outcome: 'failure', ip: '10.0.0.9', severity: 'medium' });
    await log.append({ type: 'config.change', actor: 'admin', details: { key: 'cors' } });
    assert.equal(first.seq, 1);
    assert.equal(first.prevHash, 'genesis');
    assert.deepEqual((await log.verify()).ok, true);
    // Reload from disk and verify again (persistence keeps the chain).
    const again = new AuditLog({ store });
    assert.equal((await again.verify()).entries, 3);
    // Tamper: edit the middle entry on disk.
    const raw = await store.get('governance_audit');
    raw.entries[1].outcome = 'success';
    await store.set('governance_audit', raw);
    let v = await new AuditLog({ store }).verify();
    assert.equal(v.ok, false); assert.equal(v.brokenAt, 2); assert.equal(v.reason, 'entry hash mismatch');
    // Tamper: delete an entry.
    raw.entries[1].outcome = 'failure';
    raw.entries.splice(1, 1);
    await store.set('governance_audit', raw);
    v = await new AuditLog({ store }).verify();
    assert.equal(v.ok, false); assert.equal(v.brokenAt, 3); assert.equal(v.reason, 'sequence gap');
    // Tamper: reorder.
    const fresh = await new AuditLog({ store: await new StateStore(tempDir()).init() });
    for (let i = 0; i < 3; i++) await fresh.append({ type: 't', actor: String(i) });
    [fresh.state.entries[1], fresh.state.entries[2]] = [fresh.state.entries[2], fresh.state.entries[1]];
    v = await fresh.verify();
    assert.equal(v.ok, false); assert.equal(v.brokenAt, 3);
});

test('governance.audit.retention prunes old entries and keeps a verifiable anchor', async () => {
    const log = new AuditLog({ retentionDays: 30 });
    const day = 86400000;
    const now = Date.parse('2026-06-01T00:00:00Z');
    for (let i = 0; i < 5; i++) await log.append({ type: 'x', at: new Date(now - (60 - i * 10) * day).toISOString() });
    // Entries at -60,-50,-40 days are outside the 30-day window; -30 and -20 inside.
    const dry = await log.applyRetention(now, { dryRun: true });
    assert.equal(dry.removed, 3);
    assert.equal(dry.dryRun, true);
    const res = await log.applyRetention(now);
    assert.equal(res.removed, 3);
    assert.equal(res.kept, 2);
    assert.equal(res.anchor.seq, 3);
    const v = await log.verify();
    assert.equal(v.ok, true);
    assert.equal(v.anchor.seq, 3);
    assert.equal(log.entries[0].seq, 4);
    assert.equal(log.entries[0].prevHash, res.anchor.hash);
    // New appends continue the chain after the anchor.
    const next = await log.append({ type: 'y' });
    assert.equal(next.seq, 6);
    assert.equal((await log.verify()).ok, true);
    // Override from policy: a shorter window prunes more.
    assert.equal((await log.applyRetention(now, { retentionDays: 1, dryRun: true })).removed, 2);
});

test('governance.audit.forwarding ships batches to an HTTP receiver with retry', async () => {
    const rx = await receiver();
    const store = await new StateStore(tempDir()).init();
    const log = new AuditLog({ store, forwardUrl: rx.url, forwardBatchSize: 2, forwardHeaders: { 'X-Api-Key': 'k' } });
    try {
        for (let i = 0; i < 5; i++) await log.append({ type: 'evt', actor: `a${i}` });
        rx.fail(1);
        let r = await log.flush();
        assert.equal(r.forwarded, 0);
        assert.match(r.error, /503/);
        assert.equal(log.pendingForward().length, 5);
        r = await log.flush();
        assert.equal(r.forwarded, 2); assert.equal(r.remaining, 3);
        await log.flush(); await log.flush();
        assert.equal(log.pendingForward().length, 0);
        assert.equal(rx.batches.length, 3);
        assert.deepEqual(rx.batches.map((b) => b.entries.map((e) => e.seq)), [[1, 2], [3, 4], [5]]);
        assert.equal(rx.batches[0].head, rx.batches[0].entries[1].hash);
        assert.equal((await log.flush()).forwarded, 0);
        // Unforwarded entries are never pruned by retention.
        const unsent = new AuditLog({ forwardUrl: rx.url, retentionDays: 0 });
        await unsent.append({ type: 'old', at: '2000-01-01T00:00:00Z' });
        assert.equal((await unsent.applyRetention()).removed, 0);
        // The interval forwarder starts, is unref'd and stops.
        log.start();
        assert.ok(log.timer);
        log.stop();
        assert.equal(log.timer, null);
    } finally { rx.close(); }
});

test('governance.audit.dashboard summarises the window with failed logins and suspicious ips', async () => {
    const log = new AuditLog();
    const now = Date.parse('2026-06-01T12:00:00Z');
    const at = (h) => new Date(now - h * 3600000).toISOString();
    for (let i = 0; i < 4; i++) await log.append({ type: 'auth.login', outcome: 'failure', ip: '1.2.3.4', actor: 'bob', at: at(1), severity: 'medium' });
    await log.append({ type: 'auth.login', outcome: 'success', actor: 'bob', at: at(2) });
    await log.append({ type: 'config.change', actor: 'admin', at: at(3), severity: 'high' });
    await log.append({ type: 'ancient', actor: 'x', at: at(100) });
    const d = await log.dashboard({ windowHours: 24, now: new Date(now).toISOString() });
    assert.equal(d.total, 6);
    assert.equal(d.failedLogins, 4);
    assert.deepEqual(d.suspiciousIps, [{ ip: '1.2.3.4', attempts: 4 }]);
    assert.equal(d.bySeverity.medium, 4);
    assert.equal(d.byType['config.change'], 1);
    assert.equal(d.topActors[0].actor, 'bob');
    assert.equal(d.critical.length, 1);
    assert.equal(d.timeline.length, 24);
    assert.equal(d.timeline.reduce((n, b) => n + b.events, 0), 6);
    assert.equal(d.chain.ok, true);
});
