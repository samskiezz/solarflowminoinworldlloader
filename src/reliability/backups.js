/**
 * Backups (items 930–934) with no dependencies beyond Node built-ins.
 *
 * 930 createBackupScheduler(): runs a backup every N hours (policy
 *     reliability.backupEveryHours, default 24) with a synchronous tick().
 * 931 Archives are AES-256-GCM encrypted (random 12-byte IV, 16-byte auth
 *     tag); verifyBackup() proves the key decrypts and the tag authenticates.
 * 932 A manifest records sha256 of the encrypted archive and of every file;
 *     verifyBackup() re-hashes the archive and every restored file.
 * 933 restoreDrill() restores into a temp dir and compares against the
 *     manifest and (optionally) the live data directory.
 * 934 Point in time: full + incremental chain. selectChain(manifests, at)
 *     picks the chain to replay for a target time; restoreChain() replays it.
 *
 * Archive layout: ustar tar (writeTar/readTar below) -> gzip -> AES-256-GCM.
 * File format: "SFBK1" magic | 12-byte IV | 16-byte tag | ciphertext.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const zlib = require('zlib');
const crypto = require('crypto');

const MAGIC = Buffer.from('SFBK1');
const BLOCK = 512;

// ------------------------------------------------------------------ tar

function octal(value, length) {
    return `${value.toString(8).padStart(length - 1, '0')}\0`;
}

/** ustar name/prefix split; null when the path needs a GNU @LongLink entry. */
function splitName(name) {
    if (Buffer.byteLength(name) <= 100) return { name, prefix: '' };
    const idx = name.lastIndexOf('/', 155);
    if (idx > 0 && Buffer.byteLength(name.slice(idx + 1)) <= 100 && Buffer.byteLength(name.slice(0, idx)) <= 155) return { name: name.slice(idx + 1), prefix: name.slice(0, idx) };
    return null;
}

const LONGLINK = '././@LongLink';

function header(entry) {
    const buf = Buffer.alloc(BLOCK, 0);
    const split = entry.type === 'longlink' ? { name: LONGLINK, prefix: '' } : (splitName(entry.name) || { name: entry.name.slice(0, 100), prefix: '' });
    const { name, prefix } = split;
    buf.write(name, 0, 100);
    buf.write(octal(entry.mode || 0o644, 8), 100);
    buf.write(octal(0, 8), 108);
    buf.write(octal(0, 8), 116);
    buf.write(octal(entry.size, 12), 124);
    buf.write(octal(Math.floor((entry.mtime || 0) / 1000), 12), 136);
    buf.write('        ', 148); // checksum placeholder
    buf.write(entry.type === 'dir' ? '5' : entry.type === 'longlink' ? 'L' : '0', 156);
    buf.write('ustar\0', 257);
    buf.write('00', 263);
    buf.write(prefix, 345, 155);
    let sum = 0;
    for (const b of buf) sum += b;
    buf.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
    return buf;
}

function pushEntry(parts, entry, data) {
    parts.push(header({ ...entry, size: data.length }), data);
    const pad = (BLOCK - (data.length % BLOCK)) % BLOCK;
    if (pad) parts.push(Buffer.alloc(pad, 0));
}

/** entries: [{ name, data: Buffer, mode?, mtime? }] -> tar Buffer (ustar, GNU @LongLink for paths over the ustar limits). */
function writeTar(entries) {
    const parts = [];
    for (const e of entries) {
        if (/^\.\.?(\/|$)|^\/|\0/.test(e.name)) throw new Error(`refusing unsafe archive path: ${e.name}`);
        if (!splitName(e.name)) pushEntry(parts, { name: e.name, type: 'longlink', mtime: e.mtime }, Buffer.from(`${e.name}\0`));
        const data = e.type === 'dir' ? Buffer.alloc(0) : Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data || '');
        pushEntry(parts, e, data);
    }
    parts.push(Buffer.alloc(BLOCK * 2, 0));
    return Buffer.concat(parts);
}

function readTar(buffer) {
    const entries = [];
    let offset = 0;
    let pendingLongName = null;
    while (offset + BLOCK <= buffer.length) {
        const h = buffer.subarray(offset, offset + BLOCK);
        if (h.every((b) => b === 0)) break;
        const str = (start, len) => h.toString('utf8', start, start + len).replace(/\0.*$/s, '');
        const stored = parseInt(str(148, 8).trim(), 8);
        let sum = 0;
        for (let i = 0; i < BLOCK; i += 1) sum += i >= 148 && i < 156 ? 32 : h[i];
        if (sum !== stored) throw new Error(`tar header checksum mismatch at offset ${offset}`);
        const size = parseInt(str(124, 12).trim(), 8) || 0;
        const prefix = str(345, 155);
        const typeFlag = str(156, 1);
        const data = buffer.subarray(offset + BLOCK, offset + BLOCK + size);
        offset += BLOCK + Math.ceil(size / BLOCK) * BLOCK;
        if (typeFlag === 'L') { pendingLongName = data.toString('utf8').replace(/\0+$/, ''); continue; }
        const name = pendingLongName || (prefix ? `${prefix}/${str(0, 100)}` : str(0, 100));
        pendingLongName = null;
        const type = typeFlag === '5' ? 'dir' : 'file';
        entries.push({ name, type, mode: parseInt(str(100, 8).trim(), 8), mtime: (parseInt(str(136, 12).trim(), 8) || 0) * 1000, size, data: Buffer.from(data) });
    }
    return entries;
}

// ------------------------------------------------------------ helpers

function sha256(buffer) { return crypto.createHash('sha256').update(buffer).digest('hex'); }

function normaliseKey(key) {
    if (Buffer.isBuffer(key) && key.length === 32) return key;
    if (typeof key === 'string' && /^[0-9a-f]{64}$/i.test(key)) return Buffer.from(key, 'hex');
    if (typeof key === 'string' && key.length >= 16) return crypto.scryptSync(key, 'solarflow-backup', 32);
    throw new Error('backup key must be 32 bytes (64 hex chars) or a passphrase of at least 16 characters');
}

function encrypt(plain, key) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const body = Buffer.concat([cipher.update(plain), cipher.final()]);
    return Buffer.concat([MAGIC, iv, cipher.getAuthTag(), body]);
}

function decrypt(blob, key) {
    if (!blob.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error('not a SolarFlow backup archive (bad magic)');
    const iv = blob.subarray(5, 17);
    const tag = blob.subarray(17, 33);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    try { return Buffer.concat([decipher.update(blob.subarray(33)), decipher.final()]); } catch (error) { throw new Error('backup decryption failed: wrong key or corrupted archive (authentication tag mismatch)'); }
}

/** Relative file list under dir with size, mtime and sha256. */
function walkFiles(dir, { exclude = [] } = {}) {
    const files = [];
    const walk = (d) => {
        for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
            const abs = path.join(d, e.name);
            const rel = path.relative(dir, abs).split(path.sep).join('/');
            if (exclude.some((x) => rel === x || rel.startsWith(`${x}/`))) continue;
            if (e.isDirectory()) walk(abs);
            else if (e.isFile()) { const data = fs.readFileSync(abs); const st = fs.statSync(abs); files.push({ path: rel, size: data.length, mtime: Math.floor(st.mtimeMs), sha256: sha256(data), data }); }
        }
    };
    if (fs.existsSync(dir)) walk(dir);
    return files;
}

// ---------------------------------------------------- 930–932 create

/**
 * createBackup({ dataDir, outDir, key, label, incremental, previous, now })
 * `previous` is the manifest of the backup this one builds on (incremental).
 */
function createBackup({ dataDir, outDir, key, label = 'scheduled', incremental = false, previous = null, now = Date.now, exclude = ['backups', 'migrations.lock'] }) {
    const k = normaliseKey(key);
    fs.mkdirSync(outDir, { recursive: true });
    const started = now();
    const all = walkFiles(dataDir, { exclude });
    // Compare with the previous backup's full expected state, not just its delta.
    const prevIndex = new Map(previous ? (previous.state || previous.files || []).map((f) => [f.path, f]) : []);
    const type = incremental && previous ? 'incremental' : 'full';
    const included = type === 'full' ? all : all.filter((f) => !prevIndex.has(f.path) || prevIndex.get(f.path).sha256 !== f.sha256);
    const deleted = type === 'full' ? [] : [...prevIndex.keys()].filter((p) => !all.some((f) => f.path === p));
    const id = `${new Date(started).toISOString().replace(/[:.]/g, '-')}-${type}-${crypto.randomBytes(3).toString('hex')}`;
    const tar = writeTar(included.map((f) => ({ name: f.path, data: f.data, mtime: f.mtime })));
    const archive = encrypt(zlib.gzipSync(tar, { level: 6 }), k);
    const archiveName = `${id}.tar.gz.enc`;
    fs.writeFileSync(path.join(outDir, archiveName), archive);
    const manifest = {
        id, type, label, createdAt: new Date(started).toISOString(), dataDir: path.resolve(dataDir), archive: archiveName, archiveBytes: archive.length, archiveSha256: sha256(archive),
        cipher: 'aes-256-gcm', compression: 'gzip', encrypted: true, keyFingerprint: sha256(k).slice(0, 12),
        baseId: type === 'incremental' ? previous.id : null, sequence: previous ? (previous.sequence || 0) + 1 : 0,
        files: included.map(({ path: p, size, mtime, sha256: h }) => ({ path: p, size, mtime, sha256: h })), deleted,
        /** Complete expected state after applying this backup on top of its chain. */
        state: all.map(({ path: p, size, sha256: h }) => ({ path: p, size, sha256: h })),
        totalFiles: all.length, totalBytes: all.reduce((s, f) => s + f.size, 0), durationMs: now() - started
    };
    fs.writeFileSync(path.join(outDir, `${id}.manifest.json`), JSON.stringify(manifest, null, 2));
    return manifest;
}

/** 931 + 932: authenticates and decrypts the archive, re-hashes it and every file against the manifest. */
function verifyBackup({ outDir, manifest, key }) {
    const k = normaliseKey(key);
    const problems = [];
    const archivePath = path.join(outDir, manifest.archive);
    if (!fs.existsSync(archivePath)) return { ok: false, problems: [`archive ${manifest.archive} is missing`], encryption: 'unverified', integrity: 'unverified' };
    const blob = fs.readFileSync(archivePath);
    const archiveHash = sha256(blob);
    if (archiveHash !== manifest.archiveSha256) problems.push(`archive sha256 ${archiveHash.slice(0, 12)} differs from manifest ${String(manifest.archiveSha256).slice(0, 12)}`);
    let entries = [];
    let encryption = 'ok';
    try { entries = readTar(zlib.gunzipSync(decrypt(blob, k))); } catch (error) { encryption = 'failed'; problems.push(error.message); }
    if (encryption === 'ok') {
        const byName = new Map(entries.map((e) => [e.name, e]));
        for (const f of manifest.files) {
            const e = byName.get(f.path);
            if (!e) { problems.push(`${f.path} missing from archive`); continue; }
            const h = sha256(e.data);
            if (h !== f.sha256) problems.push(`${f.path} sha256 mismatch`);
            if (e.size !== f.size) problems.push(`${f.path} size ${e.size} != ${f.size}`);
        }
        for (const e of entries) if (!manifest.files.some((f) => f.path === e.name)) problems.push(`${e.name} in archive but not in manifest`);
    }
    return { ok: problems.length === 0, id: manifest.id, encryption, integrity: problems.length ? 'failed' : 'ok', filesChecked: manifest.files.length, archiveBytes: blob.length, keyFingerprintMatches: manifest.keyFingerprint === sha256(k).slice(0, 12), problems };
}

// ------------------------------------------------------ 933 / 934 restore

function listManifests(outDir) {
    if (!fs.existsSync(outDir)) return [];
    return fs.readdirSync(outDir).filter((f) => f.endsWith('.manifest.json')).map((f) => { try { return JSON.parse(fs.readFileSync(path.join(outDir, f), 'utf8')); } catch (error) { return null; } }).filter(Boolean).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/**
 * 934: the chain (full + incrementals) to replay for the latest state at or
 * before `at`. Returns null when no full backup precedes the target.
 */
function selectChain(manifests, at = Date.now()) {
    const target = typeof at === 'number' ? at : Date.parse(at);
    const byId = new Map(manifests.map((m) => [m.id, m]));
    const candidates = manifests.filter((m) => Date.parse(m.createdAt) <= target).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    for (const tip of candidates) {
        const chain = [tip];
        let cur = tip;
        let broken = false;
        while (cur.type === 'incremental') { const base = byId.get(cur.baseId); if (!base) { broken = true; break; } chain.unshift(base); cur = base; }
        if (!broken) return { target: new Date(target).toISOString(), tip: tip.id, recoveryPoint: tip.createdAt, lagMs: target - Date.parse(tip.createdAt), chain: chain.map((m) => m.id), manifests: chain };
    }
    return null;
}

function extractInto(outDir, manifest, key, targetDir) {
    const k = normaliseKey(key);
    const entries = readTar(zlib.gunzipSync(decrypt(fs.readFileSync(path.join(outDir, manifest.archive)), k)));
    for (const e of entries) {
        const dest = path.join(targetDir, ...e.name.split('/'));
        if (!dest.startsWith(path.resolve(targetDir) + path.sep) && dest !== path.resolve(targetDir)) throw new Error(`archive entry escapes target: ${e.name}`);
        if (e.type === 'dir') { fs.mkdirSync(dest, { recursive: true }); continue; }
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, e.data);
        try { fs.utimesSync(dest, new Date(e.mtime), new Date(e.mtime)); } catch (error) { /* best effort */ }
    }
    for (const p of manifest.deleted || []) { const dest = path.join(targetDir, ...p.split('/')); if (fs.existsSync(dest)) fs.unlinkSync(dest); }
    return entries.length;
}

/** Replays a chain into targetDir; returns the restored file list and the mismatches against the tip's expected state. */
function restoreChain({ outDir, chain, key, targetDir }) {
    fs.mkdirSync(targetDir, { recursive: true });
    let restoredEntries = 0;
    for (const m of chain.manifests) restoredEntries += extractInto(outDir, m, key, targetDir);
    const tip = chain.manifests.at(-1);
    const restored = walkFiles(targetDir).map(({ path: p, size, sha256: h }) => ({ path: p, size, sha256: h }));
    const expected = new Map((tip.state || tip.files).map((f) => [f.path, f]));
    const mismatches = [];
    for (const f of restored) { const e = expected.get(f.path); if (!e) mismatches.push({ path: f.path, problem: 'unexpected file after restore' }); else if (e.sha256 !== f.sha256) mismatches.push({ path: f.path, problem: 'content differs from manifest' }); }
    for (const [p] of expected) if (!restored.some((f) => f.path === p)) mismatches.push({ path: p, problem: 'missing after restore' });
    return { targetDir, applied: chain.chain, restoredEntries, restoredFiles: restored.length, mismatches, ok: mismatches.length === 0 };
}

/**
 * 933: restore into a fresh temp dir, compare against the manifest state and
 * (when `compareWith` is given) the live directory, then clean up.
 */
function restoreDrill({ outDir, key, at = Date.now(), compareWith = null, keep = false, now = Date.now }) {
    const started = now();
    const manifests = listManifests(outDir);
    const chain = selectChain(manifests, at);
    if (!chain) return { ok: false, reason: 'no restorable chain for the requested time', durationMs: now() - started };
    const targetDir = fs.mkdtempSync(path.join(os.tmpdir(), 'solarflow-restore-drill-'));
    try {
        const verify = chain.manifests.map((m) => verifyBackup({ outDir, manifest: m, key }));
        let restore;
        try { restore = restoreChain({ outDir, chain, key, targetDir }); } catch (error) { restore = { ok: false, error: error.message, applied: [], restoredFiles: 0, mismatches: [] }; }
        let live = null;
        if (compareWith && restore.ok) {
            const liveFiles = walkFiles(compareWith, { exclude: ['backups', 'migrations.lock'] });
            const restored = new Map(walkFiles(targetDir).map((f) => [f.path, f]));
            const differences = [];
            for (const f of liveFiles) { const r = restored.get(f.path); if (!r) differences.push({ path: f.path, problem: 'only in live data (created after the recovery point)' }); else if (r.sha256 !== f.sha256) differences.push({ path: f.path, problem: 'changed since the recovery point' }); }
            for (const [p] of restored) if (!liveFiles.some((f) => f.path === p)) differences.push({ path: p, problem: 'only in backup (deleted since the recovery point)' });
            live = { compared: liveFiles.length, differences };
        }
        const ok = verify.every((v) => v.ok) && restore.ok;
        return { ok, chain: chain.chain, recoveryPoint: chain.recoveryPoint, verification: verify, restore: { ...restore, targetDir: keep ? targetDir : null }, live, durationMs: now() - started, rtoSeconds: Math.round((now() - started) / 100) / 10 };
    } finally {
        if (!keep) fs.rmSync(targetDir, { recursive: true, force: true });
    }
}

// --------------------------------------------------------- 930 schedule

/** Keeps a backup every `everyHours`; a full every `fullEvery` runs, incrementals between. */
function createBackupScheduler({ everyHours = 24, fullEvery = 7, retention = 30, run, outDir, now = Date.now, logger = null } = {}) {
    const intervalMs = everyHours * 3600 * 1000;
    const history = [];
    let timer = null;
    let lastRunAt = null;
    let running = false;
    const state = () => ({ everyHours, fullEvery, retention, lastRunAt: lastRunAt ? new Date(lastRunAt).toISOString() : null, nextRunAt: new Date((lastRunAt || now()) + (lastRunAt ? intervalMs : 0)).toISOString(), running, history: history.slice(-20) });

    function prune() {
        if (!outDir) return [];
        const manifests = listManifests(outDir);
        const removed = [];
        const keep = new Set(manifests.slice(-retention).map((m) => m.id));
        // never drop a full that a kept incremental depends on
        for (const m of manifests) if (keep.has(m.id) && m.baseId) keep.add(m.baseId);
        for (const m of manifests) if (!keep.has(m.id)) { for (const f of [m.archive, `${m.id}.manifest.json`]) { try { fs.unlinkSync(path.join(outDir, f)); } catch (error) { /* gone */ } } removed.push(m.id); }
        return removed;
    }

    async function tick(at = now(), { force = false } = {}) {
        if (running) return { ran: false, reason: 'already running' };
        if (!force && lastRunAt && at - lastRunAt < intervalMs) return { ran: false, reason: 'not due', nextRunAt: new Date(lastRunAt + intervalMs).toISOString() };
        running = true;
        const manifests = outDir ? listManifests(outDir) : [];
        const previous = manifests.at(-1) || null;
        const sinceFull = previous ? manifests.slice().reverse().findIndex((m) => m.type === 'full') : -1;
        const incremental = Boolean(previous) && sinceFull >= 0 && sinceFull < fullEvery - 1;
        try {
            const result = await run({ incremental, previous, at });
            lastRunAt = at;
            const removed = prune();
            const entry = { at: new Date(at).toISOString(), ok: true, id: result && result.id, type: result && result.type, bytes: result && result.archiveBytes, pruned: removed };
            history.push(entry);
            if (logger) logger.info('backup complete', entry);
            return { ran: true, ...entry };
        } catch (error) {
            const entry = { at: new Date(at).toISOString(), ok: false, error: error.message };
            history.push(entry);
            if (logger) logger.error('backup failed', entry);
            return { ran: true, ...entry };
        } finally { running = false; }
    }

    return {
        tick, state, prune,
        start(checkEveryMs = 60 * 1000) { if (!timer) { timer = setInterval(() => { tick().catch(() => {}); }, checkEveryMs); if (timer.unref) timer.unref(); } return this; },
        stop() { clearInterval(timer); timer = null; }
    };
}

module.exports = { writeTar, readTar, encrypt, decrypt, normaliseKey, sha256, walkFiles, createBackup, verifyBackup, listManifests, selectChain, restoreChain, restoreDrill, createBackupScheduler, MAGIC };
