'use strict';

const { tempDir } = require('./helpers');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { execFileSync } = require('child_process');

const backups = require('../src/reliability/backups');
const runbooks = require('../src/reliability/runbooks');
const StateStore = require('../src/data/StateStore');

const KEY = 'a'.repeat(64);

function seedDataDir() {
    const dir = tempDir('solarflow-data-');
    fs.mkdirSync(path.join(dir, 'state', 'deep', 'er'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'state', 'frontend-state.json'), JSON.stringify({ jobs: [1, 2, 3] }));
    fs.writeFileSync(path.join(dir, 'state', 'deep', 'er', `${'n'.repeat(120)}.json`), 'long name');
    fs.writeFileSync(path.join(dir, 'users.json'), 'x'.repeat(5000));
    fs.mkdirSync(path.join(dir, 'backups'));
    fs.writeFileSync(path.join(dir, 'backups', 'old.bin'), 'excluded');
    return dir;
}

// ---------------------------------------------------------------- tar

test('reliability.backups.tar: the pure-JS ustar writer round-trips and is readable by GNU tar', () => {
    const entries = [{ name: 'a.txt', data: Buffer.from('hello'), mtime: 1_700_000_000_000 }, { name: 'dir/b.bin', data: Buffer.alloc(1000, 7) }, { name: `deep/${'x'.repeat(120)}/c.txt`, data: Buffer.from('long') }, { name: `${'z'.repeat(300)}.json`, data: Buffer.from('gnu long name') }];
    const tar = backups.writeTar(entries);
    assert.equal(tar.length % 512, 0);
    const back = backups.readTar(tar);
    assert.deepEqual(back.map((e) => [e.name, e.size]), [['a.txt', 5], ['dir/b.bin', 1000], [`deep/${'x'.repeat(120)}/c.txt`, 4], [`${'z'.repeat(300)}.json`, 13]]);
    assert.equal(back[1].data.equals(entries[1].data), true);
    assert.equal(back[0].mtime, 1_700_000_000_000);
    const corrupted = Buffer.from(tar); corrupted[10] ^= 0xff;
    assert.throws(() => backups.readTar(corrupted), /checksum mismatch/);
    assert.throws(() => backups.writeTar([{ name: '../escape', data: 'x' }]), /unsafe archive path/);
    assert.throws(() => backups.writeTar([{ name: '/abs', data: 'x' }]), /unsafe archive path/);
    let gnu = null;
    try { const file = path.join(tempDir(), 'x.tar'); fs.writeFileSync(file, tar); gnu = execFileSync('tar', ['-tf', file], { encoding: 'utf8' }).trim().split('\n'); } catch (error) { gnu = null; }
    if (gnu) assert.deepEqual(gnu, entries.map((e) => e.name));
});

// ------------------------------------------------------ 931 / 932 / 930

test('reliability.backups.createVerify: encrypted tar.gz with a sha256 manifest; wrong keys, tampering and stale manifests are caught', () => {
    const dataDir = seedDataDir();
    const outDir = path.join(dataDir, 'backups');
    const manifest = backups.createBackup({ dataDir, outDir, key: KEY, label: 'test' });
    assert.equal(manifest.type, 'full');
    assert.equal(manifest.encrypted, true);
    assert.equal(manifest.cipher, 'aes-256-gcm');
    assert.deepEqual(manifest.files.map((f) => f.path), [`state/deep/er/${'n'.repeat(120)}.json`, 'state/frontend-state.json', 'users.json'], 'backups/ is excluded');
    assert.equal(manifest.totalBytes, 5000 + 9 + JSON.stringify({ jobs: [1, 2, 3] }).length);
    const blob = fs.readFileSync(path.join(outDir, manifest.archive));
    assert.equal(blob.subarray(0, 5).toString(), 'SFBK1');
    assert.ok(!blob.includes('frontend-state'), 'file names are not visible in the encrypted archive');
    assert.ok(blob.length < 5000, 'compressed before encryption');

    const good = backups.verifyBackup({ outDir, manifest, key: KEY });
    assert.equal(good.ok, true, JSON.stringify(good.problems));
    assert.equal(good.encryption, 'ok');
    assert.equal(good.filesChecked, 3);
    assert.equal(good.keyFingerprintMatches, true);
    const wrongKey = backups.verifyBackup({ outDir, manifest, key: 'b'.repeat(64) });
    assert.equal(wrongKey.ok, false);
    assert.equal(wrongKey.encryption, 'failed');
    assert.match(wrongKey.problems[0], /authentication tag mismatch/);
    assert.equal(wrongKey.keyFingerprintMatches, false);
    const tampered = Buffer.from(blob); tampered[tampered.length - 1] ^= 1;
    fs.writeFileSync(path.join(outDir, manifest.archive), tampered);
    const bad = backups.verifyBackup({ outDir, manifest, key: KEY });
    assert.equal(bad.ok, false);
    assert.ok(bad.problems.some((p) => /archive sha256 .* differs/.test(p)));
    assert.ok(bad.problems.some((p) => /authentication tag mismatch/.test(p)), 'GCM rejects the flipped bit');
    fs.writeFileSync(path.join(outDir, manifest.archive), blob);
    const stale = { ...manifest, files: manifest.files.map((f, i) => (i === 0 ? { ...f, sha256: '0'.repeat(64) } : f)) };
    assert.match(backups.verifyBackup({ outDir, manifest: stale, key: KEY }).problems[0], /sha256 mismatch/);
    assert.equal(backups.verifyBackup({ outDir, manifest: { ...manifest, archive: 'nope.enc' }, key: KEY }).problems[0], 'archive nope.enc is missing');
    assert.throws(() => backups.normaliseKey('short'), /backup key must be/);
    assert.equal(backups.normaliseKey('a passphrase that is long enough').length, 32);
    assert.throws(() => backups.decrypt(Buffer.from('not a backup at all, really'), Buffer.alloc(32)), /bad magic/);
    // The decrypted payload really is gzip of a tar.
    const tar = zlib.gunzipSync(backups.decrypt(blob, Buffer.from(KEY, 'hex')));
    assert.equal(backups.readTar(tar).length, 3);
});

test('reliability.backups.scheduler: backups run on the policy interval, alternate full/incremental, and prune beyond retention', async () => {
    const dataDir = seedDataDir();
    const outDir = path.join(dataDir, 'backups');
    let t = Date.parse('2026-03-01T00:00:00Z');
    const runs = [];
    const scheduler = backups.createBackupScheduler({ everyHours: 24, fullEvery: 3, retention: 4, outDir, now: () => t, run: ({ incremental, previous }) => { runs.push(incremental ? 'inc' : 'full'); return backups.createBackup({ dataDir, outDir, key: KEY, incremental, previous, now: () => t }); } });
    assert.equal((await scheduler.tick()).ran, true);
    assert.equal((await scheduler.tick(t + 3600 * 1000)).reason, 'not due');
    assert.equal(scheduler.state().nextRunAt, new Date(t + 24 * 3600 * 1000).toISOString());
    for (let i = 1; i <= 6; i += 1) { t += 24 * 3600 * 1000; fs.writeFileSync(path.join(dataDir, `day${i}.json`), `day ${i}`); assert.equal((await scheduler.tick()).ran, true); }
    assert.deepEqual(runs, ['full', 'inc', 'inc', 'full', 'inc', 'inc', 'full']);
    const kept = backups.listManifests(outDir);
    assert.equal(kept.length, 4, 'retention keeps the last 4 (the full they depend on is already inside)');
    assert.equal(kept[0].type, 'full');
    assert.ok(scheduler.state().history.at(-1).pruned.length >= 1);
    assert.equal((await scheduler.tick(t, { force: true })).ran, true);
    scheduler.start(10).stop();
    const failing = backups.createBackupScheduler({ run: () => { throw new Error('disk full'); }, now: () => t });
    const r = await failing.tick();
    assert.equal(r.ok, false);
    assert.equal(r.error, 'disk full');
});

// ------------------------------------------------------------ 933 / 934

test('reliability.backups.pointInTimeAndDrill: full+incremental chains restore the state at a chosen time and the drill compares with live data', () => {
    const dataDir = seedDataDir();
    const outDir = path.join(dataDir, 'backups');
    let t = Date.parse('2026-04-01T00:00:00Z');
    const now = () => t;
    const full = backups.createBackup({ dataDir, outDir, key: KEY, now });
    t += 3600 * 1000;
    fs.writeFileSync(path.join(dataDir, 'users.json'), 'changed at hour 1');
    fs.writeFileSync(path.join(dataDir, 'new.json'), 'created at hour 1');
    const inc1 = backups.createBackup({ dataDir, outDir, key: KEY, incremental: true, previous: full, now });
    assert.equal(inc1.type, 'incremental');
    assert.deepEqual(inc1.files.map((f) => f.path), ['new.json', 'users.json'], 'only changed and new files are stored');
    assert.equal(inc1.baseId, full.id);
    t += 3600 * 1000;
    fs.unlinkSync(path.join(dataDir, 'state', 'frontend-state.json'));
    const inc2 = backups.createBackup({ dataDir, outDir, key: KEY, incremental: true, previous: inc1, now });
    assert.deepEqual(inc2.deleted, ['state/frontend-state.json']);
    assert.equal(inc2.files.length, 0);
    assert.equal(inc2.sequence, 2);

    const manifests = backups.listManifests(outDir);
    assert.equal(manifests.length, 3);
    assert.equal(backups.selectChain(manifests, Date.parse('2026-03-31T00:00:00Z')), null, 'nothing before the first backup');
    const atHour1 = backups.selectChain(manifests, Date.parse('2026-04-01T01:30:00Z'));
    assert.deepEqual(atHour1.chain, [full.id, inc1.id]);
    assert.equal(atHour1.lagMs, 30 * 60 * 1000);
    const latest = backups.selectChain(manifests, t + 1);
    assert.deepEqual(latest.chain, [full.id, inc1.id, inc2.id]);
    const orphaned = backups.selectChain(manifests.filter((m) => m.id !== full.id), t + 1);
    assert.equal(orphaned, null, 'an incremental without its full is not restorable');

    const target1 = tempDir('restore-');
    const r1 = backups.restoreChain({ outDir, chain: atHour1, key: KEY, targetDir: target1 });
    assert.equal(r1.ok, true, JSON.stringify(r1.mismatches));
    assert.equal(fs.readFileSync(path.join(target1, 'users.json'), 'utf8'), 'changed at hour 1');
    assert.equal(fs.existsSync(path.join(target1, 'state', 'frontend-state.json')), true, 'deleted only at hour 2');
    const target2 = tempDir('restore-');
    const r2 = backups.restoreChain({ outDir, chain: latest, key: KEY, targetDir: target2 });
    assert.equal(r2.ok, true);
    assert.equal(fs.existsSync(path.join(target2, 'state', 'frontend-state.json')), false);
    assert.equal(r2.applied.length, 3);

    // Automated restore drill: temp dir, manifest comparison, live comparison, cleanup.
    fs.writeFileSync(path.join(dataDir, 'after-drill-point.json'), 'live only');
    const drill = backups.restoreDrill({ outDir, key: KEY, at: t + 1, compareWith: dataDir, now });
    assert.equal(drill.ok, true);
    assert.deepEqual(drill.chain, latest.chain);
    assert.equal(drill.verification.length, 3);
    assert.equal(drill.restore.mismatches.length, 0);
    assert.equal(drill.restore.targetDir, null, 'temp dir removed');
    assert.deepEqual(drill.live.differences, [{ path: 'after-drill-point.json', problem: 'only in live data (created after the recovery point)' }]);
    assert.equal(typeof drill.rtoSeconds, 'number');
    const keep = backups.restoreDrill({ outDir, key: KEY, at: t + 1, keep: true, now });
    assert.ok(fs.existsSync(keep.restore.targetDir));
    fs.rmSync(keep.restore.targetDir, { recursive: true, force: true });
    assert.equal(backups.restoreDrill({ outDir, key: KEY, at: 0 }).ok, false);
    const badKey = backups.restoreDrill({ outDir, key: 'c'.repeat(64), at: t + 1, now });
    assert.equal(badKey.ok, false);
    assert.equal(badKey.verification[0].encryption, 'failed');
});

// ------------------------------------------------------ 935 / 936 / 937

test('reliability.runbooks.store: default runbooks cover every service, are validated on upsert and record drills', async () => {
    const store = new StateStore(tempDir()); await store.init();
    const rb = runbooks.createRunbooks({ store, now: () => Date.parse('2026-05-01T00:00:00Z') });
    const list = await rb.list();
    assert.deepEqual(list.map((b) => b.id), ['postgres', 'api', 'state-store', 'static-site', 'websocket']);
    for (const b of list) { assert.ok(b.steps.length >= 2); assert.equal(typeof b.rtoHours, 'number'); assert.ok(b.region.primary); }
    await assert.rejects(() => rb.upsert({ id: 'Bad Id', service: 'x', steps: [], rtoHours: -1, region: {} }), /id must be lower-case.*at least one step.*rtoHours must be.*region.primary/);
    const custom = await rb.upsert({ id: 'cache', service: 'Edge cache', steps: ['flush'], rtoHours: 0.5, rpoHours: 0, region: { primary: 'ap-southeast-2', secondary: 'ap-southeast-4', replication: 'none' } });
    assert.equal(custom.owner, 'platform');
    await rb.upsert({ id: 'cache', rtoHours: 1 });
    assert.equal((await rb.get('cache')).rtoHours, 1);
    assert.equal((await rb.get('cache')).service, 'Edge cache', 'partial upsert keeps the rest');
    const tested = await rb.recordTest('postgres', { durationMinutes: 150, outcome: 'pass', notes: 'quarterly' });
    assert.equal(tested.lastTested, '2026-05-01T00:00:00.000Z');
    assert.equal(tested.tests.length, 1);
    await assert.rejects(() => rb.recordTest('nope', { durationMinutes: 1 }), /not found/);
    const reloaded = runbooks.createRunbooks({ store });
    assert.equal((await reloaded.list()).length, 6);
    assert.equal((await reloaded.get('postgres')).lastTestDurationMinutes, 150);
});

test('reliability.runbooks.objectives: RPO comes from backup age, RTO from drills, with met/at-risk/breached per service', () => {
    const now = () => Date.parse('2026-05-10T12:00:00Z');
    const books = JSON.parse(JSON.stringify(runbooks.DEFAULT_RUNBOOKS));
    const none = runbooks.recoveryObjectiveReport({ runbooks: books, now });
    const pg = none.services.find((s) => s.id === 'postgres');
    assert.equal(pg.rpo.status, 'breached', 'no backups at all');
    assert.equal(pg.rto.status, 'untested');
    assert.equal(pg.test.status, 'never');
    assert.equal(none.services.find((s) => s.id === 'api').rpo.status, 'met', 'stateless services have RPO 0');
    assert.equal(none.summary.breached, 2);

    const fresh = { id: 'b1', createdAt: '2026-05-10T02:00:00Z', verified: true };
    books.find((b) => b.id === 'postgres').lastTested = '2026-04-20T00:00:00Z';
    books.find((b) => b.id === 'postgres').lastTestDurationMinutes = 180;
    const report = runbooks.recoveryObjectiveReport({ runbooks: books, backups: [fresh, { id: 'b0', createdAt: '2026-05-09T02:00:00Z', verified: false }], drills: [{ ok: true, at: now() - 1000, durationMs: 50 * 60 * 1000 }], now });
    const pg2 = report.services.find((s) => s.id === 'postgres');
    assert.equal(pg2.rpo.achievableHours, 10);
    assert.equal(pg2.rpo.status, 'met');
    assert.equal(pg2.rpo.newestBackup, 'b1', 'unverified backups do not count');
    assert.equal(pg2.rto.measuredHours, 3);
    assert.equal(pg2.rto.status, 'met');
    assert.equal(pg2.test.status, 'current');
    assert.equal(pg2.status, 'met');
    const ss = report.services.find((s) => s.id === 'state-store');
    assert.equal(ss.rto.measuredHours, 0.83, 'falls back to the last restore drill duration');
    assert.equal(ss.status, 'at-risk', 'never tested as a runbook');
    const old = runbooks.recoveryObjectiveReport({ runbooks: books, backups: [{ id: 'b2', createdAt: '2026-05-09T00:00:00Z' }], now });
    assert.equal(old.services.find((s) => s.id === 'postgres').rpo.status, 'at-risk', '36h against a 24h target');
    assert.equal(runbooks.recoveryObjectiveReport({ runbooks: books, backups: [{ id: 'b3', createdAt: '2026-05-01T00:00:00Z' }], now }).services[0].rpo.status, 'breached');
});

test('reliability.runbooks.crossRegion: failover order follows dependencies and gaps name missing secondaries, residency and untested plans', () => {
    const books = JSON.parse(JSON.stringify(runbooks.DEFAULT_RUNBOOKS));
    const plan = runbooks.crossRegionPlan({ runbooks: books, now: () => 0 });
    assert.deepEqual(plan.failoverOrder, ['postgres', 'state-store', 'api', 'static-site', 'websocket']);
    assert.equal(plan.ready, false);
    assert.deepEqual(plan.gaps.filter((g) => g.gap === 'no secondary region').map((g) => g.id), ['postgres', 'state-store']);
    assert.equal(plan.gaps.filter((g) => g.gap === 'failover never tested').length, 5);
    const api = plan.services.find((s) => s.id === 'api');
    assert.equal(api.secondary, 'ap-southeast-4');
    assert.equal(api.failoverSteps[0], 'Promote SolarFlow API (server.js) in ap-southeast-4');
    assert.equal(plan.services.find((s) => s.id === 'postgres').failoverSteps[0], 'No secondary: rebuild in a healthy region from backups');

    for (const b of books) { b.lastTested = '2026-01-01T00:00:00Z'; if (!b.region.secondary) b.region.secondary = 'us-east-1'; }
    const fixed = runbooks.crossRegionPlan({ runbooks: books, regionCountry: { 'ap-southeast-2': 'AU', 'ap-southeast-4': 'AU', 'github-pages': 'GLOBAL', 'us-east-1': 'US' } });
    assert.equal(fixed.ready, true);
    assert.deepEqual(fixed.gaps.map((g) => g.id), ['postgres', 'state-store']);
    assert.match(fixed.gaps[0].gap, /data residency: us-east-1 is in US, policy requires AU/);
    assert.equal(fixed.services.find((s) => s.id === 'postgres').replicationLagBudgetHours, 24);
    assert.throws(() => runbooks.failoverOrder([{ id: 'a', dependencies: ['b'] }, { id: 'b', dependencies: ['a'] }]), /dependency cycle/);
});
