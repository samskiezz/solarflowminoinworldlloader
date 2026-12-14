/**
 * File-based migration runner for PostgreSQL (items 905, 906, 907).
 *
 * Migrations live in src/reliability/migrations as NNNN_name.up.sql and
 * NNNN_name.down.sql pairs. The runner:
 *   905 plans (lists pending/applied migrations with checksums) and runs in
 *       dry-run mode without any database (returns the SQL it would execute);
 *   906 rolls back the last N applied migrations with their .down.sql files;
 *   907 takes an execution lock first: a PostgreSQL advisory lock when a
 *       query function is available, a lock file in dataDir otherwise.
 * Checksum drift (an applied migration whose file changed) is reported and,
 * unless `allowDrift`, blocks further runs.
 *
 * `query(sql, params)` is injected: any pg Pool/Client-compatible function
 * works, and tests use an in-memory fake. The runner only issues statements
 * from the small set below, so a fake can match on them.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const LOCK_KEY = 7340991; // fixed advisory lock id for migrations
const DEFAULT_DIR = path.join(__dirname, 'migrations');
const TABLE = 'schema_migrations';

const SQL = {
    ensureTable: `CREATE TABLE IF NOT EXISTS ${TABLE} (id TEXT PRIMARY KEY, name TEXT NOT NULL, checksum TEXT NOT NULL, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`,
    listApplied: `SELECT id, name, checksum, applied_at FROM ${TABLE} ORDER BY id`,
    insert: `INSERT INTO ${TABLE} (id, name, checksum) VALUES ($1, $2, $3)`,
    remove: `DELETE FROM ${TABLE} WHERE id = $1`,
    lock: 'SELECT pg_try_advisory_lock($1) AS locked',
    unlock: 'SELECT pg_advisory_unlock($1) AS unlocked'
};

function checksum(text) {
    return crypto.createHash('sha256').update(text.replace(/\r\n/g, '\n')).digest('hex');
}

/** Reads the migration directory into ordered {id, name, up, down, checksum} records. */
function loadMigrations(dir = DEFAULT_DIR) {
    if (!fs.existsSync(dir)) return [];
    const byId = new Map();
    for (const file of fs.readdirSync(dir).sort()) {
        const match = /^(\d{4,})_([A-Za-z0-9_-]+)\.(up|down)\.sql$/.exec(file);
        if (!match) continue;
        const [, id, name, direction] = match;
        const key = `${id}_${name}`;
        const record = byId.get(key) || { id, name, key, up: null, down: null, upFile: null, downFile: null };
        const text = fs.readFileSync(path.join(dir, file), 'utf8');
        record[direction] = text;
        record[`${direction}File`] = file;
        byId.set(key, record);
    }
    const list = [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
    const seen = new Set();
    for (const m of list) {
        if (seen.has(m.id)) throw new Error(`Duplicate migration id ${m.id}`);
        seen.add(m.id);
        if (!m.up) throw new Error(`Migration ${m.key} has no .up.sql file`);
        m.checksum = checksum(m.up);
        m.reversible = Boolean(m.down);
    }
    return list;
}

/** Splits an SQL file into statements (semicolons outside quotes/dollar-quotes/comments). */
function splitStatements(sql) {
    const out = [];
    let buf = '';
    let i = 0;
    let quote = null; // "'", '"' or a $tag$
    while (i < sql.length) {
        const ch = sql[i];
        const two = sql.slice(i, i + 2);
        if (!quote && two === '--') { const end = sql.indexOf('\n', i); i = end === -1 ? sql.length : end + 1; buf += '\n'; continue; }
        if (!quote && two === '/*') { const end = sql.indexOf('*/', i + 2); i = end === -1 ? sql.length : end + 2; continue; }
        if (!quote && ch === '$') {
            const m = /^\$[A-Za-z_]*\$/.exec(sql.slice(i));
            if (m) { quote = m[0]; buf += m[0]; i += m[0].length; continue; }
        }
        if (quote && quote.startsWith('$') && sql.startsWith(quote, i)) { buf += quote; i += quote.length; quote = null; continue; }
        if (!quote && (ch === '\'' || ch === '"')) quote = ch;
        else if (quote === ch) quote = null;
        if (!quote && ch === ';') { if (buf.trim()) out.push(buf.trim()); buf = ''; i += 1; continue; }
        buf += ch;
        i += 1;
    }
    if (buf.trim()) out.push(buf.trim());
    return out;
}

// ------------------------------------------------------------------ locks

/** Lock file fallback: exclusive create; stale when the recorded pid is dead or the file is old. */
function acquireFileLock(file, { staleMs = 10 * 60 * 1000, now = Date.now } = {}) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const payload = JSON.stringify({ pid: process.pid, at: now() });
    try {
        fs.writeFileSync(file, payload, { flag: 'wx' });
        return { acquired: true, release: () => { try { fs.unlinkSync(file); } catch (error) { /* already gone */ } } };
    } catch (error) {
        if (error.code !== 'EEXIST') throw error;
    }
    let holder = null;
    try { holder = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (error) { holder = null; }
    let stale = !holder || now() - holder.at > staleMs;
    if (!stale && holder.pid && holder.pid !== process.pid) {
        try { process.kill(holder.pid, 0); } catch (error) { stale = error.code === 'ESRCH'; }
    }
    if (stale) { try { fs.unlinkSync(file); } catch (error) { /* raced */ } return acquireFileLock(file, { staleMs, now }); }
    return { acquired: false, holder, release: () => {} };
}

async function acquireLock({ query, lockFile, now }) {
    if (query) {
        const result = await query(SQL.lock, [LOCK_KEY]);
        const locked = Boolean(result && result.rows && result.rows[0] && result.rows[0].locked);
        return { acquired: locked, kind: 'advisory', release: async () => { if (locked) await query(SQL.unlock, [LOCK_KEY]); } };
    }
    const lock = acquireFileLock(lockFile, { now });
    return { ...lock, kind: 'file' };
}

// ----------------------------------------------------------------- runner

/**
 * createMigrator({ dir, query, lockFile, now, allowDrift })
 * - without `query`: plan()/up()/down() run as dry-runs against an empty
 *   applied set (or the `applied` you pass) and return SQL instead of running.
 */
function createMigrator({ dir = DEFAULT_DIR, query = null, lockFile = null, now = Date.now, allowDrift = false, logger = null } = {}) {
    const lockPath = lockFile || path.join(dir, '..', '..', '..', 'data', 'migrations.lock');

    async function applied() {
        if (!query) return [];
        await query(SQL.ensureTable, []);
        const result = await query(SQL.listApplied, []);
        return (result && result.rows) || [];
    }

    function diff(files, appliedRows) {
        const appliedById = new Map(appliedRows.map((r) => [String(r.id), r]));
        const pending = files.filter((m) => !appliedById.has(m.id));
        const done = files.filter((m) => appliedById.has(m.id));
        const drift = done.filter((m) => appliedById.get(m.id).checksum !== m.checksum)
            .map((m) => ({ id: m.id, name: m.name, appliedChecksum: appliedById.get(m.id).checksum, fileChecksum: m.checksum }));
        const fileIds = new Set(files.map((m) => m.id));
        const missingFiles = appliedRows.filter((r) => !fileIds.has(String(r.id))).map((r) => ({ id: String(r.id), name: r.name }));
        return { pending, done, drift, missingFiles };
    }

    /** 905: the plan. Works with or without a database. */
    async function plan({ applied: appliedRows } = {}) {
        const files = loadMigrations(dir);
        const rows = appliedRows || await applied();
        const d = diff(files, rows);
        return {
            mode: query ? 'database' : 'dry-run',
            total: files.length,
            applied: d.done.map((m) => ({ id: m.id, name: m.name, checksum: m.checksum, reversible: m.reversible })),
            pending: d.pending.map((m) => ({ id: m.id, name: m.name, checksum: m.checksum, reversible: m.reversible, statements: splitStatements(m.up).length })),
            drift: d.drift,
            missingFiles: d.missingFiles,
            ok: d.drift.length === 0 && d.missingFiles.length === 0
        };
    }

    async function withLock(fn) {
        const lock = await acquireLock({ query, lockFile: lockPath, now });
        if (!lock.acquired) {
            const error = new Error(`Migration lock is held (${lock.kind}${lock.holder ? ` by pid ${lock.holder.pid}` : ''}); another migration run is in progress`);
            error.code = 'MIGRATION_LOCKED';
            throw error;
        }
        try { return await fn(lock); } finally { await lock.release(); }
    }

    async function execute(sqlText) {
        const statements = splitStatements(sqlText);
        for (const statement of statements) await query(statement, []);
        return statements.length;
    }

    /** Applies pending migrations (all, or up to `to`). dryRun or no query: returns the SQL only. */
    async function up({ to = null, dryRun = !query, applied: appliedRows } = {}) {
        const files = loadMigrations(dir);
        const d = diff(files, appliedRows || await applied());
        if (d.drift.length && !allowDrift) { const e = new Error(`Checksum drift in applied migrations: ${d.drift.map((x) => x.id).join(', ')}`); e.code = 'MIGRATION_DRIFT'; e.drift = d.drift; throw e; }
        const batch = d.pending.filter((m) => !to || m.id <= String(to));
        const steps = batch.map((m) => ({ id: m.id, name: m.name, checksum: m.checksum, statements: splitStatements(m.up) }));
        if (dryRun || !query) return { dryRun: true, applied: [], planned: steps, lock: 'not taken (dry run)' };
        return withLock(async (lock) => {
            const done = [];
            for (const step of steps) {
                await query('BEGIN', []);
                try {
                    await execute(files.find((m) => m.id === step.id).up);
                    await query(SQL.insert, [step.id, step.name, step.checksum]);
                    await query('COMMIT', []);
                } catch (error) {
                    await query('ROLLBACK', []).catch(() => {});
                    error.message = `Migration ${step.id}_${step.name} failed: ${error.message}`;
                    error.applied = done;
                    throw error;
                }
                done.push({ id: step.id, name: step.name });
                if (logger) logger.info('migration applied', { id: step.id, name: step.name });
            }
            return { dryRun: false, applied: done, planned: steps, lock: lock.kind };
        });
    }

    /** 906: rolls back the last `steps` applied migrations using their .down.sql. */
    async function down({ steps = 1, dryRun = !query, applied: appliedRows } = {}) {
        const files = loadMigrations(dir);
        const rows = appliedRows || await applied();
        const d = diff(files, rows);
        const targets = d.done.slice().reverse().slice(0, steps);
        const irreversible = targets.filter((m) => !m.down);
        if (irreversible.length) { const e = new Error(`No down migration for ${irreversible.map((m) => m.key).join(', ')}`); e.code = 'MIGRATION_IRREVERSIBLE'; throw e; }
        const planned = targets.map((m) => ({ id: m.id, name: m.name, statements: splitStatements(m.down) }));
        if (dryRun || !query) return { dryRun: true, rolledBack: [], planned, lock: 'not taken (dry run)' };
        return withLock(async (lock) => {
            const done = [];
            for (const m of targets) {
                await query('BEGIN', []);
                try {
                    await execute(m.down);
                    await query(SQL.remove, [m.id]);
                    await query('COMMIT', []);
                } catch (error) {
                    await query('ROLLBACK', []).catch(() => {});
                    error.message = `Rollback of ${m.key} failed: ${error.message}`;
                    throw error;
                }
                done.push({ id: m.id, name: m.name });
                if (logger) logger.info('migration rolled back', { id: m.id, name: m.name });
            }
            return { dryRun: false, rolledBack: done, planned, lock: lock.kind };
        });
    }

    /** Lock status without running anything (907 visibility). */
    async function lockStatus() {
        if (query) return { kind: 'advisory', key: LOCK_KEY };
        if (!fs.existsSync(lockPath)) return { kind: 'file', file: lockPath, held: false };
        let holder = null;
        try { holder = JSON.parse(fs.readFileSync(lockPath, 'utf8')); } catch (error) { holder = null; }
        return { kind: 'file', file: lockPath, held: true, holder };
    }

    return { plan, up, down, lockStatus, loadMigrations: () => loadMigrations(dir), lockPath, SQL };
}

module.exports = { createMigrator, loadMigrations, splitStatements, checksum, acquireFileLock, SQL, LOCK_KEY, TABLE, DEFAULT_DIR };
