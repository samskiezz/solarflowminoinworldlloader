'use strict';

const { tempDir } = require('./helpers');
const { test } = require('node:test');
const assert = require('node:assert/strict');

const dbHealth = require('../src/reliability/dbHealth');
const integrity = require('../src/reliability/integrity');
const { createJobQueue } = require('../src/reliability/jobQueue');
const StateStore = require('../src/data/StateStore');

// ------------------------------------------------------------- 908 / 909 / 910

test('reliability.db.health: SELECT 1 round-trip reports latency, version and clock skew; failures and timeouts are classified', async () => {
    const disabled = await dbHealth.checkDatabase({});
    assert.equal(disabled.status, 'disabled');
    const fixedNow = () => 1_700_000_000_000;
    const ok = await dbHealth.checkDatabase({ now: fixedNow, query: async (sql) => { assert.match(sql, /SELECT 1/); return { rows: [{ ok: 1, server_time: new Date(fixedNow() + 250), version: 'PostgreSQL 16.1 on x86_64-pc-linux-gnu' }] }; } });
    assert.equal(ok.status, 'ok');
    assert.equal(ok.serverVersion, 'PostgreSQL 16.1');
    assert.equal(ok.clockSkewMs, 250);
    assert.ok(ok.latencyMs >= 0);
    const down = await dbHealth.checkDatabase({ query: async () => { const e = new Error('connection refused'); e.code = 'ECONNREFUSED'; throw e; } });
    assert.equal(down.status, 'down');
    assert.equal(down.code, 'ECONNREFUSED');
    const slow = await dbHealth.checkDatabase({ timeoutMs: 20, query: () => new Promise((resolve) => setTimeout(resolve, 200).unref()) });
    assert.equal(slow.status, 'down');
    assert.match(slow.error, /timed out after 20ms/);
});

test('reliability.db.poolSaturation: utilisation levels, waiting requests and alerts on level change only', () => {
    const pool = { options: { max: 10 }, totalCount: 2, idleCount: 2, waitingCount: 0 };
    assert.equal(dbHealth.poolSaturation(null).level, 'disabled');
    assert.equal(dbHealth.poolSaturation(pool).level, 'ok');
    pool.totalCount = 9; pool.idleCount = 1; // 8 active of 10
    const warn = dbHealth.poolSaturation(pool);
    assert.equal(warn.level, 'warn');
    assert.equal(warn.utilisation, 0.8);
    assert.match(warn.alert, /80%/);
    pool.totalCount = 10; pool.idleCount = 0; pool.waitingCount = 3;
    const critical = dbHealth.poolSaturation(pool);
    assert.equal(critical.level, 'critical');
    assert.match(critical.alert, /exhausted: 3 request\(s\) waiting, 10\/10/);

    let t = 0;
    const alerts = [];
    const monitor = dbHealth.createPoolMonitor({ pool, now: () => (t += 1000), onAlert: (e) => alerts.push(e) });
    monitor.sample(); // critical
    monitor.sample(); // still critical: no new alert
    pool.waitingCount = 0; pool.idleCount = 9;
    monitor.sample(); // back to ok
    assert.deepEqual(alerts.map((a) => `${a.from}->${a.to}`), ['ok->critical', 'critical->ok']);
    const summary = monitor.summary();
    assert.equal(summary.peakWaiting, 3);
    assert.equal(summary.peakUtilisation, 1);
    assert.equal(summary.level, 'ok');
    monitor.start().stop();
});

test('reliability.db.retry: serialization failures and deadlocks retry with backoff, other errors do not', async () => {
    const delays = [];
    const sleep = async (ms) => { delays.push(ms); };
    let calls = 0;
    const value = await dbHealth.withRetry(async () => { calls += 1; if (calls < 3) { const e = new Error('could not serialize access due to concurrent update'); e.code = '40001'; throw e; } return 'committed'; }, { sleep, random: () => 1, baseDelayMs: 10 });
    assert.equal(value, 'committed');
    assert.equal(calls, 3);
    assert.deepEqual(delays, [10, 20]);
    calls = 0;
    await assert.rejects(() => dbHealth.withRetry(async () => { calls += 1; const e = new Error('deadlock detected'); e.code = '40P01'; throw e; }, { sleep, retries: 2, random: () => 0.5 }), (e) => e.code === '40P01' && e.retries === 2);
    assert.equal(calls, 3);
    calls = 0;
    await assert.rejects(() => dbHealth.withRetry(async () => { calls += 1; const e = new Error('unique violation'); e.code = '23505'; throw e; }, { sleep }), /unique violation/);
    assert.equal(calls, 1, 'non-retryable errors are thrown immediately');

    // Serializable transaction helper: BEGIN/ROLLBACK/BEGIN/COMMIT and the client is always released.
    const log = [];
    let releases = 0;
    let attempt = 0;
    const getClient = async () => ({ query: async (sql) => { log.push(sql); }, release: () => { releases += 1; } });
    const result = await dbHealth.serializableTransaction(getClient, async (client) => {
        attempt += 1;
        await client.query('UPDATE t SET n = n + 1');
        if (attempt === 1) { const e = new Error('could not serialize access'); e.code = '40001'; throw e; }
        return 'ok';
    }, { sleep, random: () => 0 });
    assert.equal(result, 'ok');
    assert.equal(releases, 2);
    assert.deepEqual(log, ['BEGIN ISOLATION LEVEL SERIALIZABLE', 'UPDATE t SET n = n + 1', 'ROLLBACK', 'BEGIN ISOLATION LEVEL SERIALIZABLE', 'UPDATE t SET n = n + 1', 'COMMIT']);
});

// ------------------------------------------------------- 911 / 912 / 913 / 914

/** Tiny fake that answers the generated SQL from canned tables. */
function fakeIntegrityDb(tables) {
    return async (sql) => {
        const checkMatch = /FROM (\w+) WHERE/.exec(sql);
        const orphanMatch = /FROM "(\w+)" c LEFT JOIN "(\w+)" p ON p\."(\w+)" = c\."(\w+)"/.exec(sql);
        const dupMatch = /FROM "(\w+)" GROUP BY/.exec(sql);
        if (orphanMatch) {
            const [, child, parent, parentKey, childKey] = orphanMatch;
            if (!tables[child] || !tables[parent]) { const e = new Error(`relation "${child}" does not exist`); e.code = '42P01'; throw e; }
            return { rows: [{ n: integrity.orphansInRows(tables[child], tables[parent], childKey, parentKey).length }] };
        }
        if (dupMatch) {
            const table = dupMatch[1];
            const cols = [...sql.matchAll(/AS "k_(\w+)"/g)].map((m) => m[1]);
            const found = integrity.duplicatesInRows(tables[table] || [], cols);
            return { rows: found.duplicates.map((d) => ({ ...Object.fromEntries(cols.map((c, i) => [`k_${c}`, d.key[i]])), n: d.count })) };
        }
        if (checkMatch) {
            const table = checkMatch[1];
            if (!tables[table]) { const e = new Error(`relation "${table}" does not exist`); e.code = '42P01'; throw e; }
            if (/email <> lower\(email\)/.test(sql)) return { rows: [{ n: tables[table].filter((r) => r.email !== String(r.email).toLowerCase()).length }] };
            if (/role NOT IN/.test(sql)) return { rows: [{ n: tables[table].filter((r) => !['user', 'auditor', 'admin'].includes(r.role)).length }] };
            if (/email IS NULL/.test(sql)) return { rows: [{ n: tables[table].filter((r) => !r.email).length }] };
            return { rows: [{ n: 0 }] };
        }
        throw new Error(`unexpected sql: ${sql}`);
    };
}

test('reliability.integrity.consistency: named checks run against the schema, violations and missing tables are distinguished', async () => {
    const query = fakeIntegrityDb({ users: [{ id: 1, email: 'A@x.com', role: 'admin' }, { id: 2, email: '', role: 'guest' }], system_data: [], audit_log: [] });
    const report = await integrity.runConsistencyChecks({ query });
    assert.equal(report.ok, false);
    const byId = Object.fromEntries(report.results.map((r) => [r.id, r]));
    assert.equal(byId['users.email_present'].violations, 1);
    assert.equal(byId['users.email_lowercase'].violations, 1);
    assert.equal(byId['users.role_known'].violations, 1);
    assert.equal(byId['users.role_known'].severity, 'high');
    assert.equal(byId['cer_products.model_present'].status, 'skipped');
    assert.equal(report.violated, 3);
    assert.equal(report.skipped, 2);
    const rule = integrity.evaluateRule([{ kw: 5 }, { kw: -1 }], (r) => r.kw >= 0);
    assert.equal(rule.violations, 1);
    assert.throws(() => integrity.ident('users; drop'), /Invalid SQL identifier/);
});

test('reliability.integrity.referential: orphaned foreign keys are counted per relation with a trend over runs', async () => {
    const tables = { users: [{ id: 1 }, { id: 2 }], system_data: [{ id: 10, user_id: 1 }, { id: 11, user_id: 99 }, { id: 12, user_id: null }], audit_log: [{ id: 1, user_id: 2 }] };
    const monitor = integrity.createIntegrityMonitor({ query: fakeIntegrityDb(tables), now: () => 1 });
    const first = await monitor.run();
    assert.equal(first.ok, false);
    assert.equal(first.totalOrphans, 1);
    const sd = first.results.find((r) => r.child === 'system_data');
    assert.equal(sd.orphans, 1, 'null foreign keys are not orphans');
    assert.equal(first.results.find((r) => r.child === 'standards_compliance').status, 'skipped');
    tables.system_data.push({ id: 13, user_id: 42 });
    const second = await monitor.run();
    assert.equal(second.trend, 1);
    assert.equal(monitor.history().length, 2);
    assert.match(integrity.orphanSql(integrity.DEFAULT_RELATIONS[0]), /LEFT JOIN "users" p ON p\."id" = c\."user_id"/);
});

test('reliability.integrity.duplicates: normalised duplicate groups in memory and through generated SQL', async () => {
    const rows = [{ id: 1, email: 'Ops@Example.com ' }, { id: 2, email: 'ops@example.com' }, { id: 3, email: 'other@example.com' }, { id: 4, email: null }];
    const found = integrity.duplicatesInRows(rows, ['email']);
    assert.equal(found.groups, 1);
    assert.equal(found.extraRows, 1);
    assert.deepEqual(found.duplicates[0].rows.map((r) => r.id), [1, 2]);
    const phones = integrity.duplicatesInRows([{ p: '+61 400 000 000' }, { p: '0400000000' }, { p: '61400000000' }], ['p'], { normalise: ['digits'] });
    assert.equal(phones.duplicates[0].count, 2);
    const sql = integrity.duplicateSql('cer_products', ['manufacturer', 'model'], ['lower', 'trim']);
    assert.match(sql, /GROUP BY btrim\(lower\("manufacturer"::text\)\), btrim\(lower\("model"::text\)\) HAVING COUNT\(\*\) > 1/);
    const viaSql = await integrity.detectDuplicates({ query: fakeIntegrityDb({ cer_products: [{ manufacturer: 'Fronius', model: 'Primo 5' }, { manufacturer: 'FRONIUS ', model: 'primo 5' }, { manufacturer: 'SMA', model: 'SB' }] }), table: 'cer_products', columns: ['manufacturer', 'model'] });
    assert.equal(viaSql.groups, 1);
    assert.deepEqual(viaSql.duplicates[0], { key: ['fronius', 'primo 5'], count: 2 });
});

test('reliability.integrity.repairQueue: findings are deduplicated, reviewed, applied only when approved, and persisted', async () => {
    const store = new StateStore(tempDir());
    await store.init();
    let t = 0;
    const queue = integrity.createRepairQueue({ store, now: () => (t += 1) });
    const item = await queue.enqueue({ checkId: 'users.email_lowercase', table: 'users', description: '1 mixed-case email', rows: [{ id: 1 }], proposedFix: 'UPDATE users SET email = lower(email)' });
    const again = await queue.enqueue({ checkId: 'users.email_lowercase', table: 'users', description: '1 mixed-case email', rows: [{ id: 1 }] });
    assert.equal(again.id, item.id, 'same finding is folded into the pending item');
    assert.equal(again.seen, 2);
    await assert.rejects(() => queue.apply(item.id, async () => 'x'), /only approved items/);
    await assert.rejects(() => queue.review(item.id, { decision: 'maybe', reviewer: 'ops' }), /approve or reject/);
    await queue.review(item.id, { decision: 'approve', reviewer: 'ops', note: 'safe' });
    await assert.rejects(() => queue.review(item.id, { decision: 'reject', reviewer: 'ops' }), /already approved/);
    await assert.rejects(() => queue.apply(item.id, async () => { throw new Error('db down'); }), /db down/);
    assert.equal((await queue.get(item.id)).status, 'approved', 'a failed apply leaves the item applicable');
    const applied = await queue.apply(item.id, async (i) => ({ sql: i.proposedFix, rowCount: 1 }));
    assert.equal(applied.status, 'applied');
    assert.equal(applied.result.rowCount, 1);

    // Ingest from the three report types, persisted across instances.
    const consistency = await integrity.runConsistencyChecks({ query: fakeIntegrityDb({ users: [{ id: 1, email: '', role: 'user' }] }) });
    const monitor = integrity.createIntegrityMonitor({ query: fakeIntegrityDb({ users: [], system_data: [{ id: 1, user_id: 5 }] }) });
    const added = await queue.ingest({ consistency, integrity: await monitor.run(), duplicates: [{ table: 'users', columns: ['email'], duplicates: [{ key: ['a@b'], count: 2 }] }] });
    assert.equal(added.length, 3);
    assert.deepEqual(added.map((a) => a.source), ['consistency', 'integrity', 'duplicates']);
    const reloaded = integrity.createRepairQueue({ store });
    const stats = await reloaded.stats();
    assert.deepEqual(stats, { total: 4, pending: 3, approved: 0, rejected: 0, applied: 1 });
    assert.equal((await reloaded.list({ status: 'pending' })).length, 3);
});

// ------------------------------------------------------- 915 / 916 / 917

test('reliability.jobs.persistence: jobs survive a restart and run through registered handlers on tick', async () => {
    const dir = tempDir();
    const store = new StateStore(dir); await store.init();
    let t = 1_000_000;
    const now = () => t;
    const q1 = createJobQueue({ store, now });
    await q1.enqueue('email', { to: 'a@x' });
    await q1.enqueue('email', { to: 'b@x' }, { runAt: t + 5000 });
    const dup = await q1.enqueue('email', { to: 'a@x' }, { dedupeKey: 'a' });
    await q1.enqueue('email', { to: 'a@x' }, { dedupeKey: 'a' });
    assert.equal((await q1.stats()).pending, 3);
    assert.equal((await q1.stats()).due, 2);

    // "Restart": a fresh queue reads the same store.
    const sent = [];
    const q2 = createJobQueue({ store, now }).register('email', async (payload) => { sent.push(payload.to); return { sent: true }; });
    const first = await q2.tick();
    assert.deepEqual(first.ran.map((r) => r.status), ['done', 'done']);
    assert.deepEqual(sent, ['a@x', 'a@x']);
    assert.equal((await q2.get(dup.id)).result.sent, true);
    t += 5000;
    await q2.tick();
    assert.deepEqual(sent, ['a@x', 'a@x', 'b@x']);
    const stats = await q2.stats();
    assert.equal(stats.done, 3);
    assert.equal(stats.pending, 0);
    assert.ok(JSON.parse(require('fs').readFileSync(require('path').join(dir, 'reliability-jobs.json'), 'utf8')).length === 3, 'persisted to disk');
});

test('reliability.jobs.leases: claims carry a lease, heartbeats extend it, completion needs the lease owner', async () => {
    let t = 0;
    const queue = createJobQueue({ now: () => t, leaseMs: 100 });
    const job = await queue.enqueue('work', {});
    const leased = await queue.claim('w1');
    assert.equal(leased.id, job.id);
    assert.deepEqual(leased.lease, { owner: 'w1', acquiredAt: 0, expiresAt: 100 });
    assert.equal(await queue.claim('w2'), null, 'a leased job cannot be claimed again');
    t = 60;
    assert.equal(await queue.heartbeat(job.id, 'w1'), true);
    assert.equal((await queue.get(job.id)).lease.expiresAt, 160);
    assert.equal(await queue.heartbeat(job.id, 'w2'), false, 'only the owner can heartbeat');
    await assert.rejects(() => queue.complete(job.id, 'w2'), (e) => e.code === 'LEASE_LOST');
    await queue.complete(job.id, 'w1', { n: 1 });
    assert.equal((await queue.get(job.id)).status, 'done');
    assert.equal((await queue.get(job.id)).lease, null);
});

test('reliability.jobs.stalledRecovery: expired leases return to pending, repeated stalls dead-letter, failures back off then die', async () => {
    let t = 0;
    const queue = createJobQueue({ now: () => t, leaseMs: 100, maxStalls: 2, retry: { maxAttempts: 3, backoffMs: 10, factor: 2 } });
    const stuck = await queue.enqueue('slow', {});
    await queue.claim('crashed-worker');
    t = 50;
    assert.deepEqual(await queue.recoverStalled(), []);
    t = 101;
    const recovered = await queue.recoverStalled();
    assert.deepEqual(recovered, [{ id: stuck.id, type: 'slow', owner: 'crashed-worker', stalls: 1, status: 'pending' }]);
    await queue.claim('crashed-again');
    t = 300;
    assert.equal((await queue.recoverStalled())[0].status, 'dead', 'second stall exceeds maxStalls');
    assert.match((await queue.get(stuck.id)).lastError, /stalled 2 times/);
    assert.ok((await queue.retryDead(stuck.id)));
    assert.equal((await queue.get(stuck.id)).status, 'pending');

    // Retry policy: attempt 1 fails -> runAt + 10, attempt 2 fails -> +20, attempt 3 fails -> dead.
    const flaky = await queue.enqueue('flaky', {});
    queue.register('flaky', async () => { throw new Error('boom'); });
    t = 1000;
    let r = await queue.tick({ workerId: 'w' });
    assert.equal(r.ran.find((x) => x.id === flaky.id).status, 'pending');
    assert.equal((await queue.get(flaky.id)).runAt, 1010);
    t = 1010; r = await queue.tick({ workerId: 'w' });
    assert.equal((await queue.get(flaky.id)).runAt, 1030);
    t = 1030; r = await queue.tick({ workerId: 'w' });
    assert.equal(r.ran.find((x) => x.id === flaky.id).status, 'dead');
    assert.equal((await queue.get(flaky.id)).lastError, 'boom');
    assert.equal((await queue.list({ status: 'dead' })).length, 1);
    assert.ok(queue.events().some((e) => e.type === 'recovered'));
    // A handler that loses its lease mid-run (lease expired and another worker took over) does not clobber the job.
    const long = await queue.enqueue('long', {});
    queue.register('long', async () => { t += 1000; await queue.recoverStalled(); await queue.claim('other', { types: ['long'] }); });
    const res = await queue.tick({ workerId: 'w' });
    assert.equal(res.ran.find((x) => x.id === long.id).status, 'lease-lost');
    assert.equal((await queue.get(long.id)).lease.owner, 'other');
    queue.start(10).stop();
});
