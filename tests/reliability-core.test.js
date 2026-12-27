'use strict';

const { tempDir } = require('./helpers');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const toolchain = require('../src/reliability/toolchain');
const schema = require('../src/reliability/configSchema');
const migrations = require('../src/reliability/migrations');
const config = require('../src/config');

const ROOT = path.join(__dirname, '..');

// ------------------------------------------------------------ 901 / 902

test('reliability.toolchain.semver: range matcher covers caret, tilde, comparators and wildcards', () => {
    const { satisfies } = toolchain;
    assert.equal(satisfies('4.21.2', '^4.18.2'), true);
    assert.equal(satisfies('5.0.0', '^4.18.2'), false);
    assert.equal(satisfies('0.2.5', '^0.2.1'), true);
    assert.equal(satisfies('0.3.0', '^0.2.1'), false);
    assert.equal(satisfies('1.2.9', '~1.2.3'), true);
    assert.equal(satisfies('1.3.0', '~1.2.3'), false);
    assert.equal(satisfies('22.11.0', '>=18.0.0'), true);
    assert.equal(satisfies('16.20.0', '>=18.0.0'), false);
    assert.equal(satisfies('18.0.0', '>=18 <19'), true);
    assert.equal(satisfies('19.0.0', '>=18 <19'), false);
    assert.equal(satisfies('2.1.0', '1.x || 2.x'), true);
    assert.equal(satisfies('3.0.0', '*'), true);
    assert.equal(satisfies('1.0.0-beta.1', '>=1.0.0'), false);
    assert.throws(() => satisfies('1.0.0', 'banana'), /Unsupported version range/);
});

test('reliability.toolchain.lock: the repository lock is audited entry by entry (missing hashes are named, declared ranges and installs agree)', () => {
    const report = toolchain.verifyLockIntegrity({ rootDir: ROOT });
    assert.equal(report.lockfileVersion >= 2, true);
    assert.ok(report.packages > 50);
    // Independent count of entries without an integrity hash: the audit must find exactly those.
    const lock = JSON.parse(fs.readFileSync(path.join(ROOT, 'package-lock.json'), 'utf8'));
    const unhashed = Object.entries(lock.packages).filter(([k, v]) => k && !v.link && !v.integrity).length;
    assert.equal(report.missingIntegrity.length, unhashed);
    assert.equal(report.unresolved.length, Object.entries(lock.packages).filter(([k, v]) => k && !v.link && !v.resolved).length);
    assert.deepEqual(report.rangeMismatch, []);
    assert.deepEqual(report.installedMismatch, []);
    assert.deepEqual(report.notInstalled, []);
    assert.equal(report.ok, unhashed === 0 && report.unresolved.length === 0);
    assert.equal(toolchain.checkToolchain({ rootDir: ROOT }).ok, report.ok);
});

test('reliability.toolchain.lockFailures: a lock with a missing hash, a stale range and a mismatched install is reported by name', () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'x', version: '1.0.0', dependencies: { left: '^2.0.0', gone: '^1.0.0', inst: '1.0.0' }, engines: { node: '>=18' } }));
    fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify({
        name: 'x', version: '1.0.0', lockfileVersion: 3, packages: {
            '': { name: 'x', version: '1.0.0' },
            'node_modules/left': { version: '1.5.0', resolved: 'https://registry/left-1.5.0.tgz' },
            'node_modules/inst': { version: '1.0.0', resolved: 'https://registry/inst-1.0.0.tgz', integrity: 'sha512-' + 'A'.repeat(86) + '==' }
        }
    }));
    fs.mkdirSync(path.join(dir, 'node_modules', 'inst'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'node_modules', 'inst', 'package.json'), JSON.stringify({ name: 'inst', version: '1.0.1' }));
    const report = toolchain.verifyLockIntegrity({ rootDir: dir });
    assert.equal(report.ok, false);
    assert.deepEqual(report.missingIntegrity, ['left@1.5.0']);
    assert.equal(report.rangeMismatch.find((r) => r.name === 'left').reason, 'locked version outside declared range');
    assert.equal(report.rangeMismatch.find((r) => r.name === 'gone').reason, 'not in lock');
    assert.deepEqual(report.installedMismatch, [{ name: 'inst', locked: '1.0.0', installed: '1.0.1' }]);
    assert.deepEqual(report.notInstalled, ['left']);
    const bare = tempDir();
    fs.writeFileSync(path.join(bare, 'package.json'), '{"name":"y","version":"0.0.1"}');
    assert.match(toolchain.verifyLockIntegrity({ rootDir: bare }).problems[0], /package-lock.json is missing/);
});

test('reliability.toolchain.runtime: engines and .nvmrc are checked and the pin files can be written', () => {
    const live = toolchain.checkRuntimeVersions({ rootDir: ROOT, npmVersion: '10.9.0' });
    assert.equal(live.ok, true, JSON.stringify(live));
    assert.equal(live.engines.node, '>=18.0.0');
    const old = toolchain.checkRuntimeVersions({ rootDir: ROOT, nodeVersion: 'v16.20.0', npmVersion: '8.0.0' });
    assert.equal(old.ok, false);
    assert.match(old.failures[0], /Node 16.20.0 does not satisfy engines.node/);
    assert.match(old.failures[1], /npm 8.0.0 does not satisfy engines.npm/);

    const dir = tempDir();
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'x', version: '1.0.0', engines: { node: '>=20' } }));
    const before = toolchain.checkRuntimeVersions({ rootDir: dir, nodeVersion: 'v22.1.0' });
    assert.ok(before.warnings.some((w) => /\.nvmrc is missing/.test(w)));
    assert.ok(before.warnings.some((w) => /save-exact/.test(w)));
    const written = toolchain.ensureToolchainFiles({ rootDir: dir, nodeMajor: 22 });
    assert.deepEqual(written.written, ['.nvmrc', '.npmrc']);
    assert.equal(written.nvmrc, '22');
    assert.match(written.npmrc, /^save-exact=true$/m);
    const after = toolchain.checkRuntimeVersions({ rootDir: dir, nodeVersion: 'v22.1.0' });
    assert.deepEqual(after.warnings, []);
    const drift = toolchain.checkRuntimeVersions({ rootDir: dir, nodeVersion: 'v20.1.0' });
    assert.match(drift.warnings[0], /\.nvmrc pins Node 22 but Node 20.1.0 is running/);
    assert.deepEqual(toolchain.ensureToolchainFiles({ rootDir: dir }).written, []); // never overwrites
});

// ------------------------------------------------------------ 903 / 904

test('reliability.config.schemaCoversEveryKey: every leaf of src/config.js is described and the live config validates', () => {
    const report = schema.validateConfig(config, { env: {} });
    assert.deepEqual(report.unknownKeys, []);
    assert.deepEqual(report.errors, []);
    assert.equal(report.ok, true);
    const leaves = schema.leafKeys(config);
    for (const key of Object.keys(schema.SCHEMA)) assert.ok(leaves.includes(key), `schema key ${key} is not produced by config.js`);
    assert.equal(report.checked, leaves.length);
});

test('reliability.config.failsClearly: each bad value is reported with its key and environment variable', () => {
    const broken = JSON.parse(JSON.stringify(config));
    broken.port = 70000;
    broken.logLevel = 'loud';
    broken.auth.jwtSecret = 'short';
    broken.auth.jwtExpiresIn = 'soon';
    broken.database.enabled = true;
    broken.database.url = '';
    broken.cors.origins = ['not a url'];
    broken.bodyLimit = 'huge';
    broken.extraKey = 1;
    const report = schema.validateConfig(broken, { env: { PORT: 'abc', TRUST_PROXY: 'maybe' } });
    assert.equal(report.ok, false);
    const messages = report.errors.map((e) => e.message);
    assert.ok(messages.some((m) => /^port \(PORT\): must be <= 65535, got 70000/.test(m)));
    assert.ok(messages.some((m) => /^port \(PORT\): environment value "abc" is not an integer/.test(m)));
    assert.ok(messages.some((m) => /^trustProxy \(TRUST_PROXY\): environment value "maybe" is not a boolean/.test(m)));
    assert.ok(messages.some((m) => /^logLevel \(LOG_LEVEL\): must be one of/.test(m)));
    assert.ok(messages.some((m) => m === 'auth.jwtSecret (JWT_SECRET): must be at least 32 characters'), 'secret failure must not echo the value');
    assert.ok(messages.some((m) => /^auth.jwtExpiresIn \(JWT_EXPIRES_IN\): must be a duration/.test(m)));
    assert.ok(messages.some((m) => /^database.url \(DATABASE_URL\): required because DATABASE_ENABLED is on/.test(m)));
    assert.ok(messages.some((m) => /cors.origins.*"not a url" is not origins/.test(m)));
    assert.ok(messages.some((m) => /^bodyLimit \(BODY_LIMIT\): must be a size such as 1mb/.test(m)));
    assert.ok(!messages.join('\n').includes('short'), 'secret values never appear in messages');
    assert.deepEqual(report.unknownKeys, ['extraKey']);
    assert.throws(() => schema.assertValidConfig(broken, { env: {} }), /Configuration invalid \(\d+ problems\):\n {2}- port/);
    const prod = JSON.parse(JSON.stringify(config));
    prod.isProduction = true; prod.database.sslInsecure = true; prod.state.allowAnonymousWrites = true;
    const warn = schema.validateConfig(prod, { env: {} });
    assert.ok(warn.warnings.some((w) => /DATABASE_SSL_INSECURE/.test(w)));
    assert.ok(warn.warnings.some((w) => /ALLOW_ANONYMOUS_STATE_WRITES/.test(w)));
    assert.ok(warn.warnings.some((w) => /CORS_ORIGIN allows localhost/.test(w)));
});

test('reliability.secrets.readiness: missing secrets are listed by name only, required ones depend on what is enabled', () => {
    const base = schema.secretReadiness(config, { env: {} });
    assert.equal(base.ready, true);
    assert.ok(base.present.includes('JWT_SECRET'));
    assert.ok(base.optionalMissing.includes('SERVICEM8_API_KEY'));
    assert.ok(base.optionalMissing.includes('BACKUP_ENCRYPTION_KEY'));
    const text = JSON.stringify(base);
    assert.ok(!text.includes(config.auth.jwtSecret), 'secret values never leave the readiness report');

    const partial = JSON.parse(JSON.stringify(config));
    partial.auth.jwtSecret = '';
    partial.business.servicem8.email = 'ops@example.com';
    partial.business.xero.clientId = 'client';
    partial.business.bank.feedUrl = 'https://bank.example/feed';
    partial.business.meta.pageIds = ['1'];
    partial.isProduction = true;
    const report = schema.secretReadiness(partial, { env: {} });
    assert.equal(report.ready, false);
    assert.deepEqual(report.missing.map((m) => m.name).sort(), ['BACKUP_ENCRYPTION_KEY', 'BANK_FEED_TOKEN', 'JWT_SECRET', 'META_ACCESS_TOKEN', 'SERVICEM8_API_KEY', 'SERVICEM8_PASSWORD', 'XERO_CLIENT_SECRET']);
    assert.equal(report.missing.find((m) => m.name === 'SERVICEM8_API_KEY').purpose, 'ServiceM8 sync');
    const withKey = schema.secretReadiness(partial, { env: { BACKUP_ENCRYPTION_KEY: 'x'.repeat(64) } });
    assert.ok(withKey.present.includes('BACKUP_ENCRYPTION_KEY'));
    assert.equal(schema.isSecretKey('auth.jwtSecret'), true);
    assert.equal(schema.isSecretKey('port'), false);
    assert.equal(schema.defaults().port.default, 3000);
});

// ------------------------------------------------------ 905 / 906 / 907

/** In-memory stand-in for a pg query function: tracks schema_migrations and records executed SQL. */
function fakeDatabase({ lockHeld = false } = {}) {
    const state = { applied: [], executed: [], locks: 0 };
    const query = async (sql, params = []) => {
        state.executed.push(sql);
        if (sql.startsWith('CREATE TABLE IF NOT EXISTS schema_migrations')) return { rows: [] };
        if (sql.startsWith('SELECT id, name, checksum, applied_at FROM schema_migrations')) return { rows: state.applied.map((r) => ({ ...r })) };
        if (sql.startsWith('INSERT INTO schema_migrations')) { state.applied.push({ id: params[0], name: params[1], checksum: params[2], applied_at: new Date() }); return { rowCount: 1 }; }
        if (sql.startsWith('DELETE FROM schema_migrations')) { state.applied = state.applied.filter((r) => r.id !== params[0]); return { rowCount: 1 }; }
        if (sql.startsWith('SELECT pg_try_advisory_lock')) { if (lockHeld) return { rows: [{ locked: false }] }; state.locks += 1; return { rows: [{ locked: true }] }; }
        if (sql.startsWith('SELECT pg_advisory_unlock')) { state.locks -= 1; return { rows: [{ unlocked: true }] }; }
        if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(sql)) return { rows: [] };
        if (/FAIL_ME/.test(sql)) throw new Error('syntax error near FAIL_ME');
        return { rows: [], rowCount: 0 };
    };
    return { query, state };
}

test('reliability.migrations.plan: the shipped migrations load in pairs and plan in dry-run mode without a database', async () => {
    const files = migrations.loadMigrations();
    assert.ok(files.length >= 3);
    for (const m of files) { assert.match(m.id, /^\d{4}$/); assert.equal(m.reversible, true); assert.equal(m.checksum.length, 64); }
    const migrator = migrations.createMigrator({ lockFile: path.join(tempDir(), 'm.lock') });
    const plan = await migrator.plan();
    assert.equal(plan.mode, 'dry-run');
    assert.equal(plan.pending.length, files.length);
    assert.equal(plan.pending[0].name, 'reliability_jobs');
    assert.ok(plan.pending[0].statements >= 3);
    const up = await migrator.up();
    assert.equal(up.dryRun, true);
    assert.ok(up.planned[0].statements[0].startsWith('CREATE TABLE IF NOT EXISTS reliability_jobs'));
    const partial = await migrator.plan({ applied: [{ id: '0001', name: 'reliability_jobs', checksum: files[0].checksum }] });
    assert.equal(partial.applied.length, 1);
    assert.equal(partial.pending.length, files.length - 1);
    assert.deepEqual(partial.drift, []);
    const down = await migrator.down({ steps: 1, applied: [{ id: '0001', name: 'reliability_jobs', checksum: files[0].checksum }] });
    assert.equal(down.dryRun, true);
    assert.match(down.planned[0].statements.at(-1), /DROP TABLE IF EXISTS reliability_jobs/);
    assert.deepEqual(migrations.splitStatements("SELECT 'a;b'; -- c;\nINSERT INTO t VALUES ($$x;y$$); /* z; */ SELECT 1"), ["SELECT 'a;b'", 'INSERT INTO t VALUES ($$x;y$$)', 'SELECT 1']);
});

test('reliability.migrations.upDownChecksum: migrations apply in transactions, roll back, and checksum drift is detected', async () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, '0001_a.up.sql'), 'CREATE TABLE a (id INT);');
    fs.writeFileSync(path.join(dir, '0001_a.down.sql'), 'DROP TABLE a;');
    fs.writeFileSync(path.join(dir, '0002_b.up.sql'), 'CREATE TABLE b (id INT);\nCREATE INDEX b_idx ON b (id);');
    fs.writeFileSync(path.join(dir, '0002_b.down.sql'), 'DROP TABLE b;');
    const db = fakeDatabase();
    const migrator = migrations.createMigrator({ dir, query: db.query });
    const result = await migrator.up();
    assert.equal(result.dryRun, false);
    assert.equal(result.lock, 'advisory');
    assert.deepEqual(result.applied.map((m) => m.id), ['0001', '0002']);
    assert.equal(db.state.locks, 0, 'advisory lock released');
    const trace = db.state.executed.filter((s) => !/schema_migrations|advisory/.test(s));
    assert.deepEqual(trace, ['BEGIN', 'CREATE TABLE a (id INT)', 'COMMIT', 'BEGIN', 'CREATE TABLE b (id INT)', 'CREATE INDEX b_idx ON b (id)', 'COMMIT']);
    assert.equal((await migrator.plan()).pending.length, 0);

    // Rollback the latest migration (906).
    const down = await migrator.down({ steps: 1 });
    assert.deepEqual(down.rolledBack.map((m) => m.id), ['0002']);
    assert.ok(db.state.executed.includes('DROP TABLE b'));
    assert.equal((await migrator.plan()).pending[0].id, '0002');

    // Failure inside a migration rolls back and names the migration.
    fs.writeFileSync(path.join(dir, '0003_c.up.sql'), 'CREATE TABLE c (id INT);\nFAIL_ME;');
    fs.writeFileSync(path.join(dir, '0003_c.down.sql'), 'DROP TABLE c;');
    await assert.rejects(() => migrator.up(), (e) => /Migration 0003_c failed: syntax error/.test(e.message) && e.applied.length === 1 && e.applied[0].id === '0002');
    assert.equal(db.state.executed.at(-2), 'ROLLBACK'); // then the advisory lock is released
    assert.equal(db.state.applied.map((r) => r.id).includes('0003'), false);
    assert.equal(db.state.locks, 0);
    fs.unlinkSync(path.join(dir, '0003_c.up.sql')); fs.unlinkSync(path.join(dir, '0003_c.down.sql'));

    // Checksum drift: editing an applied migration is reported and blocks runs.
    fs.writeFileSync(path.join(dir, '0001_a.up.sql'), 'CREATE TABLE a (id INT, name TEXT);');
    const plan = await migrator.plan();
    assert.equal(plan.ok, false);
    assert.equal(plan.drift[0].id, '0001');
    assert.notEqual(plan.drift[0].appliedChecksum, plan.drift[0].fileChecksum);
    await assert.rejects(() => migrator.up(), (e) => e.code === 'MIGRATION_DRIFT');
    const tolerant = migrations.createMigrator({ dir, query: db.query, allowDrift: true });
    assert.deepEqual((await tolerant.up()).applied, [], '0002 was re-applied by the partial run before 0003 failed');
    assert.deepEqual(db.state.applied.map((r) => r.id), ['0001', '0002']);
    // An applied migration whose file vanished is reported too.
    fs.unlinkSync(path.join(dir, '0002_b.up.sql')); fs.unlinkSync(path.join(dir, '0002_b.down.sql'));
    assert.deepEqual((await tolerant.plan()).missingFiles, [{ id: '0002', name: 'b' }]);
});

test('reliability.migrations.locks: a held advisory lock refuses the run; the file lock is exclusive and clears stale holders', async () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, '0001_a.up.sql'), 'CREATE TABLE a (id INT);');
    const busy = fakeDatabase({ lockHeld: true });
    const migrator = migrations.createMigrator({ dir, query: busy.query });
    await assert.rejects(() => migrator.up(), (e) => e.code === 'MIGRATION_LOCKED' && /advisory/.test(e.message));
    await assert.rejects(() => migrator.down({ steps: 1, applied: [{ id: '0001', name: 'a', checksum: 'x' }] }), /No down migration for 0001_a/);

    const lockFile = path.join(tempDir(), 'migrations.lock');
    const first = migrations.acquireFileLock(lockFile);
    assert.equal(first.acquired, true);
    const second = migrations.acquireFileLock(lockFile);
    assert.equal(second.acquired, false);
    assert.equal(second.holder.pid, process.pid);
    first.release();
    assert.equal(fs.existsSync(lockFile), false);
    fs.writeFileSync(lockFile, JSON.stringify({ pid: 999999999, at: Date.now() - 1000 }));
    const reclaimed = migrations.acquireFileLock(lockFile);
    assert.equal(reclaimed.acquired, true, 'a lock held by a dead process is stale');
    reclaimed.release();
    fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, at: Date.now() - 60 * 60 * 1000 }));
    const old = migrations.acquireFileLock(lockFile, { staleMs: 1000 });
    assert.equal(old.acquired, true, 'a lock older than staleMs is stale');
    old.release();
    const fileMigrator = migrations.createMigrator({ dir, lockFile });
    assert.equal((await fileMigrator.lockStatus()).held, false);
});
