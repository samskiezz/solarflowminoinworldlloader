/**
 * Data integrity (items 911–914): consistency checks, referential integrity
 * monitoring, duplicate detection and a repair review queue.
 *
 * Two layers: pure functions over row arrays (orphansInRows, duplicatesInRows,
 * evaluateRule) and SQL wrappers that build the equivalent statements for an
 * injected `query(sql, params)`. Identifiers are validated before they reach
 * SQL; values travel as parameters.
 */
'use strict';

const crypto = require('crypto');

const IDENT = /^[a-z_][a-z0-9_]*$/i;

function ident(name) {
    if (!IDENT.test(String(name))) throw new Error(`Invalid SQL identifier: ${String(name).slice(0, 40)}`);
    return `"${name}"`;
}

// ------------------------------------------------- 911 consistency checks

/**
 * Default checks for the server's own schema (DatabaseService.initializeTables).
 * Each returns the offending row count; 0 means consistent.
 */
const DEFAULT_CHECKS = [
    { id: 'users.email_present', table: 'users', description: 'every user has a non-empty email', sql: "SELECT COUNT(*) AS n FROM users WHERE email IS NULL OR btrim(email) = ''", severity: 'high' },
    { id: 'users.email_lowercase', table: 'users', description: 'emails are stored lower-case (the login path lower-cases input)', sql: 'SELECT COUNT(*) AS n FROM users WHERE email <> lower(email)', severity: 'medium' },
    { id: 'users.role_known', table: 'users', description: 'roles are one of user/auditor/admin', sql: "SELECT COUNT(*) AS n FROM users WHERE role NOT IN ('user', 'auditor', 'admin')", severity: 'high' },
    { id: 'system_data.key_present', table: 'system_data', description: 'every state row has a key', sql: "SELECT COUNT(*) AS n FROM system_data WHERE key IS NULL OR key = ''", severity: 'high' },
    { id: 'system_data.updated_after_created', table: 'system_data', description: 'updated_at is never before created_at', sql: 'SELECT COUNT(*) AS n FROM system_data WHERE updated_at < created_at', severity: 'low' },
    { id: 'audit_log.action_present', table: 'audit_log', description: 'audit entries name an action', sql: "SELECT COUNT(*) AS n FROM audit_log WHERE action IS NULL OR action = ''", severity: 'medium' },
    { id: 'cer_products.model_present', table: 'cer_products', description: 'CER products have manufacturer and model', sql: "SELECT COUNT(*) AS n FROM cer_products WHERE manufacturer IS NULL OR model IS NULL OR manufacturer = '' OR model = ''", severity: 'medium' },
    { id: 'standards_compliance.status_known', table: 'standards_compliance', description: 'compliance status is compliant/non_compliant/partial/unknown', sql: "SELECT COUNT(*) AS n FROM standards_compliance WHERE status NOT IN ('compliant', 'non_compliant', 'partial', 'unknown', 'pass', 'fail')", severity: 'medium' }
];

/** Runs each check's count query; a missing table is reported as 'skipped', not as a failure. */
async function runConsistencyChecks({ query, checks = DEFAULT_CHECKS, now = Date.now } = {}) {
    const results = [];
    for (const check of checks) {
        const started = process.hrtime.bigint();
        try {
            const res = await query(check.sql, []);
            const n = Number(res && res.rows && res.rows[0] ? res.rows[0].n : 0);
            results.push({ id: check.id, table: check.table, description: check.description, severity: check.severity, violations: n, status: n === 0 ? 'ok' : 'violated', ms: Number(process.hrtime.bigint() - started) / 1e6 });
        } catch (error) {
            const missing = error.code === '42P01' || /does not exist/i.test(error.message);
            results.push({ id: check.id, table: check.table, description: check.description, severity: check.severity, violations: null, status: missing ? 'skipped' : 'error', error: error.message });
        }
    }
    const violated = results.filter((r) => r.status === 'violated');
    const errors = results.filter((r) => r.status === 'error');
    return { ok: violated.length === 0 && errors.length === 0, checkedAt: new Date(now()).toISOString(), total: results.length, violated: violated.length, errors: errors.length, skipped: results.filter((r) => r.status === 'skipped').length, results };
}

/** Pure rule evaluation over rows: a rule is a predicate that must hold for every row. */
function evaluateRule(rows, predicate) {
    const failing = [];
    rows.forEach((row, index) => { if (!predicate(row)) failing.push({ index, row }); });
    return { ok: failing.length === 0, violations: failing.length, failing };
}

// ------------------------------------------- 912 referential integrity

/** Relations in the server's own schema. */
const DEFAULT_RELATIONS = [
    { child: 'system_data', childKey: 'user_id', parent: 'users', parentKey: 'id' },
    { child: 'audit_log', childKey: 'user_id', parent: 'users', parentKey: 'id' },
    { child: 'standards_compliance', childKey: 'product_id', parent: 'cer_products', parentKey: 'id' }
];

function orphanSql({ child, childKey, parent, parentKey }) {
    return `SELECT COUNT(*) AS n FROM ${ident(child)} c LEFT JOIN ${ident(parent)} p ON p.${ident(parentKey)} = c.${ident(childKey)} WHERE c.${ident(childKey)} IS NOT NULL AND p.${ident(parentKey)} IS NULL`;
}

/** Orphan detection in memory (used by tests and by file-backed stores). */
function orphansInRows(childRows, parentRows, childKey, parentKey = 'id') {
    const parents = new Set(parentRows.map((p) => String(p[parentKey])));
    return childRows.filter((c) => c[childKey] !== null && c[childKey] !== undefined && !parents.has(String(c[childKey])));
}

/** Counts orphaned rows per relation; keeps a history so growth over time is visible. */
function createIntegrityMonitor({ query, relations = DEFAULT_RELATIONS, history = 50, now = Date.now } = {}) {
    const runs = [];
    async function run() {
        const results = [];
        for (const rel of relations) {
            const label = `${rel.child}.${rel.childKey} -> ${rel.parent}.${rel.parentKey}`;
            try {
                const res = await query(orphanSql(rel), []);
                const n = Number(res && res.rows && res.rows[0] ? res.rows[0].n : 0);
                results.push({ relation: label, ...rel, orphans: n, status: n === 0 ? 'ok' : 'orphans' });
            } catch (error) {
                const missing = error.code === '42P01' || /does not exist/i.test(error.message);
                results.push({ relation: label, ...rel, orphans: null, status: missing ? 'skipped' : 'error', error: error.message });
            }
        }
        const previous = runs.at(-1);
        const report = { at: now(), ok: results.every((r) => r.status !== 'orphans' && r.status !== 'error'), totalOrphans: results.reduce((s, r) => s + (r.orphans || 0), 0), results };
        report.trend = previous ? report.totalOrphans - previous.totalOrphans : 0;
        runs.push(report);
        if (runs.length > history) runs.shift();
        return report;
    }
    return { run, history: () => runs.slice(), relations, orphanSql };
}

// --------------------------------------------- 913 duplicate detection

const NORMALISERS = { lower: (v) => String(v).toLowerCase(), trim: (v) => String(v).trim(), digits: (v) => String(v).replace(/\D+/g, ''), alnum: (v) => String(v).toLowerCase().replace(/[^a-z0-9]+/g, '') };

function normaliseValue(value, normalise) {
    if (value === null || value === undefined) return null;
    return normalise.reduce((v, n) => NORMALISERS[n](v), value);
}

/** Groups rows whose normalised key columns coincide; returns only groups of 2+. */
function duplicatesInRows(rows, columns, { normalise = ['lower', 'trim'] } = {}) {
    const groups = new Map();
    for (const row of rows) {
        const parts = columns.map((c) => normaliseValue(row[c], normalise));
        if (parts.some((p) => p === null || p === '')) continue;
        const key = parts.join('\u0000');
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(row);
    }
    const duplicates = [...groups.entries()].filter(([, g]) => g.length > 1).map(([key, g]) => ({ key: key.split('\u0000'), count: g.length, rows: g }));
    return { columns, groups: duplicates.length, extraRows: duplicates.reduce((s, d) => s + d.count - 1, 0), duplicates };
}

function duplicateSql(table, columns, normalise) {
    const expr = (c) => normalise.reduce((e, n) => n === 'lower' ? `lower(${e})` : n === 'trim' ? `btrim(${e})` : n === 'digits' ? `regexp_replace(${e}, '\\D', '', 'g')` : `regexp_replace(lower(${e}), '[^a-z0-9]', '', 'g')`, `${ident(c)}::text`);
    const keys = columns.map((c) => `${expr(c)} AS ${ident(`k_${c}`)}`).join(', ');
    const groupBy = columns.map((c) => expr(c)).join(', ');
    return `SELECT ${keys}, COUNT(*) AS n FROM ${ident(table)} GROUP BY ${groupBy} HAVING COUNT(*) > 1 ORDER BY n DESC LIMIT 500`;
}

/** SQL duplicate detection; the fake in tests only needs to answer the generated statement. */
async function detectDuplicates({ query, table, columns, normalise = ['lower', 'trim'] }) {
    const sql = duplicateSql(table, columns, normalise);
    const res = await query(sql, []);
    const rows = (res && res.rows) || [];
    return { table, columns, sql, groups: rows.length, extraRows: rows.reduce((s, r) => s + Number(r.n) - 1, 0), duplicates: rows.map((r) => ({ key: columns.map((c) => r[`k_${c}`]), count: Number(r.n) })) };
}

// ------------------------------------------------- 914 repair review queue

/**
 * Findings wait here for a human decision. Transitions:
 *   pending -> approved -> applied
 *   pending -> rejected
 * Persisted through a StateStore-like object (get/set) when given.
 */
function createRepairQueue({ store = null, key = 'reliability-repair-queue', now = Date.now, maxItems = 1000 } = {}) {
    let items = [];
    let loaded = !store;

    async function load() {
        if (loaded) return;
        const saved = await store.get(key);
        items = Array.isArray(saved) ? saved : [];
        loaded = true;
    }
    async function persist() { if (store) await store.set(key, items); }

    function find(id) {
        const item = items.find((i) => i.id === id);
        if (!item) { const e = new Error(`repair item ${id} not found`); e.status = 404; throw e; }
        return item;
    }

    return {
        async enqueue({ checkId, table = null, description, rows = [], proposedFix = null, severity = 'medium', source = 'check' }) {
            await load();
            if (!checkId || !description) throw new Error('checkId and description are required');
            const fingerprint = crypto.createHash('sha1').update(JSON.stringify([checkId, table, rows])).digest('hex').slice(0, 16);
            const existing = items.find((i) => i.fingerprint === fingerprint && i.status === 'pending');
            if (existing) { existing.seen += 1; existing.lastSeenAt = now(); await persist(); return existing; }
            const item = { id: crypto.randomUUID(), fingerprint, checkId, table, description, rows: rows.slice(0, 200), rowCount: rows.length, proposedFix, severity, source, status: 'pending', seen: 1, createdAt: now(), lastSeenAt: now(), reviewer: null, reviewNote: null, reviewedAt: null, appliedAt: null, result: null };
            items.unshift(item);
            if (items.length > maxItems) items = items.slice(0, maxItems);
            await persist();
            return item;
        },
        async list({ status = null, limit = 100 } = {}) {
            await load();
            return items.filter((i) => !status || i.status === status).slice(0, limit);
        },
        async get(id) { await load(); return find(id); },
        async review(id, { decision, reviewer, note = '' }) {
            await load();
            const item = find(id);
            if (item.status !== 'pending') { const e = new Error(`repair item is already ${item.status}`); e.status = 409; throw e; }
            if (!['approve', 'reject'].includes(decision)) { const e = new Error('decision must be approve or reject'); e.status = 400; throw e; }
            if (!reviewer) { const e = new Error('reviewer is required'); e.status = 400; throw e; }
            item.status = decision === 'approve' ? 'approved' : 'rejected';
            item.reviewer = reviewer; item.reviewNote = note; item.reviewedAt = now();
            await persist();
            return item;
        },
        /** Applies an approved fix through `executor(item)`; the outcome is recorded either way. */
        async apply(id, executor) {
            await load();
            const item = find(id);
            if (item.status !== 'approved') { const e = new Error(`only approved items can be applied (item is ${item.status})`); e.status = 409; throw e; }
            try {
                item.result = await executor(item);
                item.status = 'applied';
                item.appliedAt = now();
            } catch (error) {
                item.result = { error: error.message };
                item.status = 'approved'; // stays applicable after a failed attempt
                await persist();
                throw error;
            }
            await persist();
            return item;
        },
        async stats() {
            await load();
            const by = {};
            for (const i of items) by[i.status] = (by[i.status] || 0) + 1;
            return { total: items.length, pending: by.pending || 0, approved: by.approved || 0, rejected: by.rejected || 0, applied: by.applied || 0 };
        },
        /** Feeds consistency/integrity/duplicate reports into the queue. */
        async ingest({ consistency = null, integrity = null, duplicates = [] } = {}) {
            const added = [];
            if (consistency) for (const r of consistency.results.filter((x) => x.status === 'violated')) added.push(await this.enqueue({ checkId: r.id, table: r.table, description: `${r.description}: ${r.violations} violating row(s)`, severity: r.severity, rows: [{ violations: r.violations }], source: 'consistency' }));
            if (integrity) for (const r of integrity.results.filter((x) => x.status === 'orphans')) added.push(await this.enqueue({ checkId: `orphans.${r.child}.${r.childKey}`, table: r.child, description: `${r.orphans} row(s) in ${r.child} reference a missing ${r.parent}`, severity: 'high', rows: [{ orphans: r.orphans }], proposedFix: `DELETE orphaned ${r.child} rows or restore the ${r.parent} rows`, source: 'integrity' }));
            for (const d of duplicates) for (const g of d.duplicates) added.push(await this.enqueue({ checkId: `duplicates.${d.table}.${d.columns.join('+')}`, table: d.table, description: `${g.count} ${d.table} rows share ${d.columns.join('+')} = ${g.key.join(' / ')}`, severity: 'medium', rows: [{ key: g.key, count: g.count }], proposedFix: 'merge the duplicate rows and keep the oldest id', source: 'duplicates' }));
            return added;
        }
    };
}

module.exports = { DEFAULT_CHECKS, DEFAULT_RELATIONS, runConsistencyChecks, evaluateRule, orphanSql, orphansInRows, createIntegrityMonitor, duplicatesInRows, duplicateSql, detectDuplicates, createRepairQueue, ident };
