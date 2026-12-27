/**
 * Offline and the installable app (programme items 751–770): service-worker
 * registration and install prompt, online/offline tracking, an IndexedDB-backed
 * write queue with pending indicators and retry controls, version stamps with
 * record-level conflict detection, a field-level merge preview and resolution
 * model, offline permission expiry, AES-GCM encrypted offline data under a
 * device key with lost-device revocation, selective downloads against the
 * storage estimate, low-bandwidth and metered modes, compressed photo uploads
 * and a background upload queue. Everything that is not a browser API runs in
 * Node (the self-tests use `globalThis.crypto`); the browser pieces take their
 * `navigator` / `window` so they can be faked.
 * Lead: call `createOffline(ctx)` once after the context exists (app.js); it
 * registers `./sw.js`, injects the manifest link and exposes `ctx.offline`.
 */
import { h } from './ui.js';

/* ---------- small helpers ---------- */
const B64 = { enc: (bytes) => { let s = ''; for (const b of bytes) s += String.fromCharCode(b); return typeof btoa === 'function' ? btoa(s) : Buffer.from(s, 'binary').toString('base64'); }, dec: (text) => { const s = typeof atob === 'function' ? atob(text) : Buffer.from(text, 'base64').toString('binary'); const out = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i); return out; } };
const stableJson = (v) => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((kk) => [kk, x[kk]])) : x));
/** FNV-1a over the canonical JSON of a value (the version-stamp content hash). */
export function hashOf(value) { let x = 2166136261; for (const c of stableJson(value ?? null)) { x ^= c.charCodeAt(0); x = Math.imul(x, 16777619) >>> 0; } return x.toString(16).padStart(8, '0'); }
const META = new Set(['_v', '_at', '_by', '_hash', '_deleted']);
const userFields = (o) => Object.keys(o || {}).filter((k) => !META.has(k));
const bare = (o) => Object.fromEntries(Object.entries(o || {}).filter(([k]) => !META.has(k)));

/* ---------- storage adapters ---------- */
/** In-memory adapter (tests, private windows). */
export function memoryQueueStorage() { const m = new Map(); return { async load() { return [...m.values()]; }, async save(items) { m.clear(); for (const it of items) m.set(it.id, it); return true; }, async getKey(k) { return m.get(`__k:${k}`) ?? null; }, async setKey(k, v) { if (v === null) m.delete(`__k:${k}`); else m.set(`__k:${k}`, v); return true; } }; }
/** IndexedDB adapter (browser). One object store for queue items, one for keys/blobs. */
export function indexedDbQueueStorage(dbName = 'solarflow-realm-offline', indexedDBLike = typeof indexedDB !== 'undefined' ? indexedDB : null) {
    const open = () => new Promise((resolve) => { if (!indexedDBLike) return resolve(null); try { const req = indexedDBLike.open(dbName, 1); req.onupgradeneeded = () => { req.result.createObjectStore('queue', { keyPath: 'id' }); req.result.createObjectStore('kv'); }; req.onsuccess = () => resolve(req.result); req.onerror = () => resolve(null); } catch { resolve(null); } });
    const tx = (store, mode, fn) => open().then((db) => (db ? new Promise((resolve) => { const t = db.transaction(store, mode); const r = fn(t.objectStore(store)); t.oncomplete = () => resolve(r && 'result' in r ? r.result : true); t.onerror = () => resolve(null); }) : null));
    return { async load() { return (await tx('queue', 'readonly', (s) => s.getAll())) || []; }, async save(items) { await tx('queue', 'readwrite', (s) => { s.clear(); for (const it of items) s.put(it); }); return true; }, async getKey(k) { return (await tx('kv', 'readonly', (s) => s.get(k))) ?? null; }, async setKey(k, v) { await tx('kv', 'readwrite', (s) => (v === null ? s.delete(k) : s.put(v, k))); return true; } };
}

/* ---------- version stamps and conflicts (761) ---------- */
/** Stamp a record: bump its version, remember who/when and hash the user fields. */
export function stamp(record, { by = 'you', now = Date.now() } = {}) { const data = bare(record); return { ...data, _v: (Number(record && record._v) || 0) + 1, _at: now, _by: by, _hash: hashOf(data) }; }
/** Compare the version a write was based on with what the server holds now. */
export function detectConflict(local, remote, { baseVersion = null } = {}) {
    const base = baseVersion ?? (local && local._v ? local._v - 1 : 0);
    if (!remote) return { conflict: false, kind: 'new', base };
    if (remote._deleted) return { conflict: true, kind: 'deleted', base };
    if ((remote._v || 0) <= base) return { conflict: false, kind: 'fast-forward', base };
    const changed = fieldsChanged(local, remote);
    return { conflict: changed.length > 0 || remote._hash !== (local && local._hash), kind: changed.length ? 'both-changed' : 'remote-newer', base, remoteVersion: remote._v, fields: changed };
}
function fieldsChanged(a, b) { const keys = new Set([...userFields(a), ...userFields(b)]); return [...keys].filter((k) => stableJson(a?.[k]) !== stableJson(b?.[k])).sort(); }

/* ---------- field-level merge previews and resolution (762, 763) ---------- */
/** Three-way field diff: status is same | local | remote | conflict, with every value shown so a person can pick. */
export function fieldDiff(base, local, remote) {
    const keys = [...new Set([...userFields(base), ...userFields(local), ...userFields(remote)])].sort();
    return keys.map((field) => { const b = base?.[field]; const l = local?.[field]; const r = remote?.[field]; const lc = stableJson(l) !== stableJson(b); const rc = stableJson(r) !== stableJson(b); let status = 'same'; if (lc && rc) status = stableJson(l) === stableJson(r) ? 'same' : 'conflict'; else if (lc) status = 'local'; else if (rc) status = 'remote'; return { field, base: b, local: l, remote: r, status }; });
}
/** The preview: auto-merged value (non-conflicting fields taken from whichever side changed them) plus the fields a person must decide. */
export function mergePreview(base, local, remote) {
    const fields = fieldDiff(base, local, remote); const merged = {}; const conflicts = [];
    for (const f of fields) { if (f.status === 'conflict') { conflicts.push(f.field); merged[f.field] = f.local; } else if (f.status === 'local') merged[f.field] = f.local; else if (f.status === 'remote') merged[f.field] = f.remote; else merged[f.field] = f.local !== undefined ? f.local : f.remote; }
    return { fields, merged, conflicts, auto: conflicts.length === 0, needsUser: conflicts.length > 0, summary: `${fields.filter((f) => f.status !== 'same').length} changed, ${conflicts.length} in conflict` };
}
/** Apply a person's choices to a preview: choices[field] is 'local' | 'remote' | { value }. Unchosen conflicts keep the local value. */
export function resolveMerge(preview, choices = {}) {
    const out = { ...preview.merged }; const decided = [];
    for (const field of preview.conflicts) { const c = choices[field]; const f = preview.fields.find((x) => x.field === field); if (c === 'remote') out[field] = f.remote; else if (c && typeof c === 'object' && 'value' in c) out[field] = c.value; else out[field] = f.local; decided.push(field); }
    return { record: out, decided, remaining: preview.conflicts.filter((f) => !(f in choices)) };
}

/* ---------- the write queue (752–755, 759, 760, 770) ---------- */
export const QUEUE_KINDS = ['record', 'checklist', 'annotation', 'photo', 'note'];
/** Queued writes made offline. Each item carries the base version it was made against so the sync can detect conflicts. */
export class WriteQueue {
    constructor({ storage = memoryQueueStorage(), now = () => Date.now(), retryS = 60, maxAttempts = 8, backoff = (n) => Math.min(3600, retryS * 2 ** (n - 1)) } = {}) { this.storage = storage; this.now = now; this.retryS = retryS; this.maxAttempts = maxAttempts; this.backoff = backoff; this.items = []; this.listeners = new Set(); this.syncing = false; this.lastSyncAt = null; this.ready = false; }
    async init() { this.items = (await this.storage.load()) || []; this.ready = true; this.emit(); return this.items.length; }
    on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
    emit() { const s = this.status(); for (const fn of this.listeners) { try { fn(s); } catch { /* listeners never break the queue */ } } }
    async persist() { await this.storage.save(this.items); this.emit(); }
    enqueue({ kind = 'record', target, payload, baseVersion = 0, meta = {} }) {
        if (!QUEUE_KINDS.includes(kind)) throw new Error(`unknown queue kind ${kind}`);
        const id = `q-${this.now().toString(36)}-${Math.floor(Math.random() * 1e6).toString(36)}`;
        const item = { id, kind, target, payload, baseVersion, meta, state: 'pending', attempts: 0, createdAt: this.now(), nextAttemptAt: this.now(), error: null, remote: null };
        this.items.push(item); this.persist(); return item;
    }
    pending() { return this.items.filter((i) => i.state === 'pending' || i.state === 'failed'); }
    conflicts() { return this.items.filter((i) => i.state === 'conflict'); }
    get(id) { return this.items.find((i) => i.id === id) || null; }
    drop(id) { const n = this.items.length; this.items = this.items.filter((i) => i.id !== id); if (this.items.length !== n) this.persist(); return this.items.length !== n; }
    /** Retry controls (760): one item now, or everything that failed. */
    retryNow(id) { const it = this.get(id); if (!it || it.state === 'conflict') return false; it.state = 'pending'; it.nextAttemptAt = this.now(); this.persist(); return true; }
    retryAll() { let n = 0; for (const it of this.items) if (it.state === 'failed') { it.state = 'pending'; it.nextAttemptAt = this.now(); n++; } if (n) this.persist(); return n; }
    /** Send everything due. `sender(item)` resolves { status: 'ok', version } | { status: 'conflict', remote } | { status: 'error', error, retryable }. */
    async flush(sender, { online = true } = {}) {
        if (!online || this.syncing) return { sent: 0, failed: 0, conflicts: 0, skipped: this.pending().length };
        this.syncing = true; this.emit(); const r = { sent: 0, failed: 0, conflicts: 0, skipped: 0 };
        try {
            for (const it of [...this.items]) {
                if (it.state !== 'pending' || it.nextAttemptAt > this.now()) { if (it.state === 'pending') r.skipped++; continue; }
                it.attempts++;
                let res; try { res = await sender(it); } catch (error) { res = { status: 'error', error: error.message, retryable: true }; }
                if (res && res.status === 'ok') { this.items = this.items.filter((x) => x.id !== it.id); r.sent++; }
                else if (res && res.status === 'conflict') { it.state = 'conflict'; it.remote = res.remote || null; r.conflicts++; }
                else { it.error = (res && res.error) || 'send failed'; const dead = it.attempts >= this.maxAttempts || (res && res.retryable === false); it.state = dead ? 'failed' : 'pending'; it.nextAttemptAt = this.now() + this.backoff(it.attempts) * 1000; r.failed++; }
            }
            this.lastSyncAt = this.now();
        } finally { this.syncing = false; await this.persist(); }
        return r;
    }
    /** Conflict resolution (762): hand a resolved record back, it is re-queued against the remote version. */
    resolveConflict(id, record) { const it = this.get(id); if (!it || it.state !== 'conflict') return null; it.payload = record; it.baseVersion = (it.remote && it.remote._v) || it.baseVersion; it.remote = null; it.state = 'pending'; it.nextAttemptAt = this.now(); it.error = null; this.persist(); return it; }
    /** Pending indicator model (759). */
    status() { const pending = this.items.filter((i) => i.state === 'pending').length; const failed = this.items.filter((i) => i.state === 'failed').length; const conflicts = this.conflicts().length; const label = this.syncing ? 'Syncing…' : conflicts ? `${conflicts} conflict${conflicts === 1 ? '' : 's'} to resolve` : failed ? `${failed} failed – retry` : pending ? `${pending} change${pending === 1 ? '' : 's'} waiting to sync` : 'All changes synced'; return { pending, failed, conflicts, total: this.items.length, syncing: this.syncing, lastSyncAt: this.lastSyncAt, label, kind: conflicts ? 'bad' : failed ? 'warn' : pending ? 'accent' : 'ok' }; }
}
/** A live DOM indicator bound to a queue (aria-live so screen readers hear sync state). */
export function pendingIndicator(queue, { onRetry = null } = {}) {
    const el = h('span', { class: 'sync-indicator', role: 'status', 'aria-live': 'polite' });
    const render = (s) => { el.textContent = ''; el.className = `sync-indicator sync-${s.kind}`; el.append(h('span', { class: 'sync-dot', 'aria-hidden': 'true' }), ` ${s.label}`); if ((s.failed || s.conflicts) && onRetry) el.append(' ', h('button', { class: 'btn small', type: 'button', onclick: onRetry }, s.conflicts ? 'Resolve' : 'Retry')); el.dataset.pending = String(s.pending); };
    render(queue.status()); queue.on(render); return el;
}

/* ---------- offline permission expiry (764) ---------- */
export function grantOffline({ user = 'you', days = 7, now = Date.now(), scope = 'projects' } = {}) { return { user, scope, grantedAt: now, expiresAt: now + days * 86400000 }; }
export function offlinePermission(grant, now = Date.now()) { if (!grant) return { valid: false, expired: false, daysLeft: 0, reason: 'no offline permission granted' }; const left = grant.expiresAt - now; return { valid: left > 0, expired: left <= 0, daysLeft: Math.max(0, Math.ceil(left / 86400000)), reason: left > 0 ? `offline access expires in ${Math.ceil(left / 86400000)} day(s)` : 'offline permission expired – reconnect to renew' }; }

/* ---------- encrypted offline data and revocation (765, 766) ---------- */
const subtle = (c) => (c && c.subtle) || null;
/** Load or create the device key (AES-GCM 256). The raw key lives only in this device's storage adapter. */
export async function deviceKey(storage, cryptoLike = globalThis.crypto) {
    const s = subtle(cryptoLike); if (!s) throw new Error('WebCrypto unavailable');
    const raw = await storage.getKey('device-key');
    if (raw) return s.importKey('raw', B64.dec(raw), { name: 'AES-GCM' }, true, ['encrypt', 'decrypt']);
    const key = await s.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
    await storage.setKey('device-key', B64.enc(new Uint8Array(await s.exportKey('raw', key)))); await storage.setKey('device-id', `dev-${hashOf(cryptoLike.getRandomValues(new Uint8Array(8)).join(','))}`);
    return key;
}
export async function encryptJson(key, value, cryptoLike = globalThis.crypto) { const iv = cryptoLike.getRandomValues(new Uint8Array(12)); const data = new TextEncoder().encode(JSON.stringify(value)); const ct = await subtle(cryptoLike).encrypt({ name: 'AES-GCM', iv }, key, data); return { alg: 'AES-GCM', iv: B64.enc(iv), data: B64.enc(new Uint8Array(ct)) }; }
export async function decryptJson(key, blob, cryptoLike = globalThis.crypto) { const pt = await subtle(cryptoLike).decrypt({ name: 'AES-GCM', iv: B64.dec(blob.iv) }, key, B64.dec(blob.data)); return JSON.parse(new TextDecoder().decode(pt)); }
/** The vault: named encrypted records on the device; a server revocation message wipes key and data. */
export class OfflineVault {
    constructor({ storage = memoryQueueStorage(), cryptoLike = globalThis.crypto, enabled = true } = {}) { this.storage = storage; this.crypto = cryptoLike; this.enabled = enabled; this.key = null; this.revoked = null; this.names = new Set(); }
    async open() { if (this.revoked) throw new Error('device revoked'); if (!this.enabled) return null; if (!this.key) this.key = await deviceKey(this.storage, this.crypto); this.deviceId = await this.storage.getKey('device-id'); const idx = await this.storage.getKey('vault-index'); this.names = new Set(idx ? JSON.parse(idx) : []); return this.key; }
    async put(name, value) { if (this.revoked) throw new Error('device revoked – offline data wiped'); if (!this.enabled) return this.storage.setKey(`plain:${name}`, JSON.stringify(value)); await this.open(); await this.storage.setKey(`vault:${name}`, JSON.stringify(await encryptJson(this.key, value, this.crypto))); this.names.add(name); await this.storage.setKey('vault-index', JSON.stringify([...this.names])); return true; }
    async get(name) { if (this.revoked) return null; if (!this.enabled) { const p = await this.storage.getKey(`plain:${name}`); return p ? JSON.parse(p) : null; } await this.open(); const raw = await this.storage.getKey(`vault:${name}`); if (!raw) return null; try { return await decryptJson(this.key, JSON.parse(raw), this.crypto); } catch { return null; } }
    /** Lost-device revocation: wipe every record and the key; remember why so the UI can explain. */
    async revoke(reason = 'revoked by administrator') { await this.open().catch(() => null); for (const n of this.names) await this.storage.setKey(`vault:${n}`, null); await this.storage.setKey('vault-index', null); await this.storage.setKey('device-key', null); this.key = null; this.names.clear(); this.revoked = { at: Date.now(), reason }; return this.revoked; }
    /** Honour a server message: { type: 'device:revoke', deviceId: '*' | id, reason }. Returns true when it applied to this device. */
    async handleMessage(msg) { if (!msg || msg.type !== 'device:revoke') return false; const id = this.deviceId || (await this.storage.getKey('device-id')); if (msg.deviceId !== '*' && msg.deviceId !== id) return false; await this.revoke(msg.reason || 'lost device'); return true; }
    status() { return { enabled: this.enabled, records: this.names.size, revoked: this.revoked, deviceId: this.deviceId || null }; }
}

/* ---------- selective downloads and storage usage (757, 758) ---------- */
/** Choose what to take offline within the policy's limit: selected first, then by priority, never past the budget. */
export function planDownloads(items, { limitMb = 500, usedMb = 0, selected = [] } = {}) {
    const sel = new Set(selected); const order = [...items].sort((a, b) => Number(sel.has(b.id)) - Number(sel.has(a.id)) || (a.priority ?? 2) - (b.priority ?? 2) || (a.sizeMb || 0) - (b.sizeMb || 0));
    const chosen = []; const skipped = []; let total = usedMb;
    for (const it of order) { const size = it.sizeMb || 0; if (total + size <= limitMb) { chosen.push(it); total += size; } else skipped.push({ ...it, reason: `over the ${limitMb} MB offline limit` }); }
    return { chosen, skipped, totalMb: Math.round(total * 10) / 10, limitMb, overBudget: skipped.length > 0, pct: Math.min(100, Math.round((total / limitMb) * 100)) };
}
export async function storageUsage(navigatorLike = typeof navigator !== 'undefined' ? navigator : null, limitMb = 500) {
    let usage = 0; let quota = 0;
    if (navigatorLike && navigatorLike.storage && navigatorLike.storage.estimate) { try { const e = await navigatorLike.storage.estimate(); usage = e.usage || 0; quota = e.quota || 0; } catch { /* unsupported */ } }
    const usedMb = Math.round((usage / 1048576) * 10) / 10; const quotaMb = Math.round(quota / 1048576);
    return { usedMb, quotaMb, limitMb, pctOfLimit: Math.min(100, Math.round((usedMb / limitMb) * 100)), pctOfQuota: quotaMb ? Math.round((usedMb / quotaMb) * 100) : 0, warning: usedMb > limitMb * 0.9 ? 'offline storage is nearly full' : null, supported: Boolean(quota) };
}

/* ---------- low-bandwidth and metered modes (767, 769) ---------- */
export function bandwidthMode({ policyLow = false, connection = null, userMetered = null } = {}) {
    const c = connection || {}; const saveData = Boolean(c.saveData); const slow = /^(slow-2g|2g)$/.test(String(c.effectiveType || '')); const metered = userMetered !== null ? Boolean(userMetered) : Boolean(c.metered || saveData);
    const low = policyLow || saveData || slow || metered; const reason = policyLow ? 'policy' : saveData ? 'browser data saver' : slow ? `slow connection (${c.effectiveType})` : metered ? 'metered connection' : 'normal';
    return { low, metered, reason, photoQuality: low ? 0.5 : null, maxPhotoEdge: low ? 1280 : 2048, prefetchModels: !low, pollIntervalS: low ? 300 : 60, deferUploads: metered, animations: !low };
}

/* ---------- compressed photos (754, 768) ---------- */
export function photoTarget({ quality = 0.7, low = false, maxEdge = 2048 } = {}) { const q = Math.min(1, Math.max(0.3, low ? Math.min(quality, 0.5) : quality)); return { quality: q, maxEdge: low ? Math.min(maxEdge, 1280) : maxEdge, mime: 'image/jpeg' }; }
/** Rough JPEG size estimate (bytes) used for quotas before a photo is encoded. */
export function estimatePhotoBytes(width, height, quality = 0.7) { return Math.round(width * height * (0.08 + quality * 0.42)); }
export function fitDimensions(width, height, maxEdge) { const s = Math.min(1, maxEdge / Math.max(width, height)); return { width: Math.max(1, Math.round(width * s)), height: Math.max(1, Math.round(height * s)), scale: s }; }
/** Browser: draw an image/canvas/bitmap to a canvas at the target size and encode it. Returns { blob, width, height, bytes }. */
export async function compressPhoto(source, target = photoTarget(), { createCanvas = (w, hh) => Object.assign(document.createElement('canvas'), { width: w, height: hh }) } = {}) {
    const sw = source.naturalWidth || source.videoWidth || source.width; const sh = source.naturalHeight || source.videoHeight || source.height;
    const d = fitDimensions(sw, sh, target.maxEdge); const c = createCanvas(d.width, d.height); c.getContext('2d').drawImage(source, 0, 0, d.width, d.height);
    const blob = await new Promise((resolve) => c.toBlob(resolve, target.mime, target.quality));
    return { blob, width: d.width, height: d.height, bytes: blob ? blob.size : 0, quality: target.quality };
}

/* ---------- background upload queue (770) ---------- */
export class UploadQueue {
    constructor({ now = () => Date.now(), maxAttempts = 5, backoffS = 30 } = {}) { this.now = now; this.maxAttempts = maxAttempts; this.backoffS = backoffS; this.items = []; this.listeners = new Set(); }
    on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
    emit() { for (const fn of this.listeners) fn(this.status()); }
    enqueue({ name, blob = null, size = blob ? blob.size : 0, meta = {}, jobId = null }) { const it = { id: `u-${this.now().toString(36)}-${this.items.length}`, name, blob, size, meta, jobId, state: 'queued', attempts: 0, progress: 0, nextAt: this.now(), error: null }; this.items.push(it); this.emit(); return it; }
    /** Run uploads with `uploader(item, onProgress)` resolving { ok, url } – deferred on metered links, limited concurrency, exponential retry. */
    async process(uploader, { concurrency = 2, online = true, deferred = false } = {}) {
        if (!online || deferred) return { uploaded: 0, deferred: this.items.filter((i) => i.state === 'queued').length };
        const due = this.items.filter((i) => i.state === 'queued' && i.nextAt <= this.now()); let uploaded = 0;
        for (let i = 0; i < due.length; i += concurrency) {
            await Promise.all(due.slice(i, i + concurrency).map(async (it) => { it.state = 'uploading'; it.attempts++; this.emit(); try { const r = await uploader(it, (p) => { it.progress = p; this.emit(); }); if (r && r.ok) { it.state = 'done'; it.progress = 1; it.url = r.url || null; uploaded++; } else throw new Error((r && r.error) || 'upload rejected'); } catch (error) { it.error = error.message; it.state = it.attempts >= this.maxAttempts ? 'failed' : 'queued'; it.nextAt = this.now() + this.backoffS * 2 ** (it.attempts - 1) * 1000; } this.emit(); }));
        }
        return { uploaded, deferred: 0 };
    }
    retry(id) { const it = this.items.find((x) => x.id === id); if (!it) return false; it.state = 'queued'; it.nextAt = this.now(); it.error = null; this.emit(); return true; }
    status() { const by = (s) => this.items.filter((i) => i.state === s).length; const bytes = this.items.filter((i) => i.state !== 'done').reduce((n, i) => n + (i.size || 0), 0); return { queued: by('queued'), uploading: by('uploading'), done: by('done'), failed: by('failed'), pendingBytes: bytes, label: by('uploading') ? 'Uploading…' : by('queued') ? `${by('queued')} upload${by('queued') === 1 ? '' : 's'} waiting (${(bytes / 1048576).toFixed(1)} MB)` : by('failed') ? `${by('failed')} upload${by('failed') === 1 ? '' : 's'} failed` : 'Uploads complete' }; }
    /** Ask the service worker for a background sync so uploads resume when the page is gone (no-op without support). */
    async registerBackgroundSync(registration, tag = 'realm-uploads') { if (!registration || !registration.sync || !registration.sync.register) return false; try { await registration.sync.register(tag); return true; } catch { return false; } }
}

/* ---------- offline search index (756) ---------- */
const tokens = (s) => String(s || '').toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length > 1);
export function buildSearchIndex(docs) { const index = new Map(); for (const d of docs) for (const t of new Set(tokens(`${d.title} ${d.text}`))) { if (!index.has(t)) index.set(t, new Set()); index.get(t).add(d.id); } return { index, docs: new Map(docs.map((d) => [d.id, d])), size: docs.length }; }
export function searchIndex(idx, query, limit = 10) { const qs = tokens(query); if (!qs.length) return []; const score = new Map(); for (const q of qs) for (const [t, ids] of idx.index) if (t === q || t.startsWith(q)) for (const id of ids) score.set(id, (score.get(id) || 0) + (t === q ? 2 : 1)); return [...score.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit).map(([id, s]) => ({ ...idx.docs.get(id), score: s })); }

/* ---------- browser wiring: service worker, install prompt, connectivity (751) ---------- */
export function connectivity({ windowLike = typeof window !== 'undefined' ? window : null, navigatorLike = typeof navigator !== 'undefined' ? navigator : null } = {}) {
    const listeners = new Set(); let online = navigatorLike ? navigatorLike.onLine !== false : true; let since = Date.now();
    const set = (v) => { if (v === online) return; online = v; since = Date.now(); for (const fn of listeners) fn(online); };
    const onOn = () => set(true); const onOff = () => set(false);
    if (windowLike && windowLike.addEventListener) { windowLike.addEventListener('online', onOn); windowLike.addEventListener('offline', onOff); }
    return { get online() { return online; }, get since() { return since; }, set, on(fn) { listeners.add(fn); return () => listeners.delete(fn); }, dispose() { if (windowLike && windowLike.removeEventListener) { windowLike.removeEventListener('online', onOn); windowLike.removeEventListener('offline', onOff); } } };
}
export async function registerServiceWorker(url = './sw.js', navigatorLike = typeof navigator !== 'undefined' ? navigator : null) {
    if (!navigatorLike || !navigatorLike.serviceWorker) return { ok: false, reason: 'service workers unsupported' };
    try { const reg = await navigatorLike.serviceWorker.register(url, { scope: './' }); return { ok: true, registration: reg, scope: reg.scope }; } catch (error) { return { ok: false, reason: error.message }; }
}
export function installManifestLink(doc = typeof document !== 'undefined' ? document : null, href = 'manifest.webmanifest') { if (!doc) return null; let link = doc.querySelector('link[rel=manifest]'); if (!link) { link = doc.createElement('link'); link.rel = 'manifest'; link.href = href; doc.head.append(link); } return link; }
export function installPrompt(windowLike = typeof window !== 'undefined' ? window : null) {
    let deferred = null; const listeners = new Set();
    if (windowLike && windowLike.addEventListener) windowLike.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); deferred = e; for (const fn of listeners) fn(true); });
    return { get available() { return Boolean(deferred); }, onAvailable(fn) { listeners.add(fn); return () => listeners.delete(fn); }, async prompt() { if (!deferred) return { outcome: 'unavailable' }; deferred.prompt(); const r = await deferred.userChoice; deferred = null; return r; } };
}

/** Wire everything to a context. Lead: `ctx.offline = createOffline(ctx)` in app.js after createContext. */
export function createOffline(ctx, { navigatorLike = typeof navigator !== 'undefined' ? navigator : null, windowLike = typeof window !== 'undefined' ? window : null, storage = null } = {}) {
    const p = ctx.policies; const get = (id, d) => (p ? p.get(id) : d);
    const store = storage || (typeof indexedDB !== 'undefined' ? indexedDbQueueStorage() : memoryQueueStorage());
    const queue = new WriteQueue({ storage: store, now: ctx.now, retryS: get('offline.syncRetryS', 60) });
    const uploads = new UploadQueue({ now: ctx.now });
    const vault = new OfflineVault({ storage: store, enabled: get('offline.encrypt', true) });
    const net = connectivity({ windowLike, navigatorLike });
    const prompt = installPrompt(windowLike);
    let registration = null;
    const api = {
        queue, uploads, vault, net, prompt, get enabled() { return get('offline.enabled', true); }, registration: () => registration,
        mode() { return bandwidthMode({ policyLow: get('offline.lowBandwidth', false), connection: navigatorLike && navigatorLike.connection, userMetered: ctx.store.get('ui.metered', null) }); },
        permission() { return offlinePermission(ctx.store.get('offline.grant'), ctx.now()); },
        grant() { const g = grantOffline({ user: ctx.profile().name, days: get('offline.permissionDays', 7), now: ctx.now() }); ctx.store.set('offline.grant', g); return g; },
        async usage() { return storageUsage(navigatorLike, get('offline.storageLimitMb', 500)); },
        plan(items, selected) { return planDownloads(items, { limitMb: get('offline.storageLimitMb', 500), selected }); },
        photoTarget() { return photoTarget({ quality: get('offline.photoQuality', 0.7), low: api.mode().low }); },
        /** Queue a write made offline (or while the server is unreachable); online writes go straight through the sender when one is set. */
        write(kind, target, payload, baseVersion = 0) { if (!api.permission().valid && !net.online) return { ok: false, reason: api.permission().reason }; const it = queue.enqueue({ kind, target, payload: stamp(payload, { by: ctx.profile().name, now: ctx.now() }), baseVersion }); ctx.bus.emit('offline:queued', { id: it.id, kind, target }); return { ok: true, item: it }; },
        async sync(sender = api.sender) { if (!sender) return { sent: 0, failed: 0, conflicts: 0, skipped: queue.pending().length, reason: 'no sender configured' }; const r = await queue.flush(sender, { online: net.online }); ctx.bus.emit('offline:synced', r); return r; },
        sender: null,
        async start() { if (!api.enabled) return { ok: false, reason: 'offline.enabled is off' }; installManifestLink(); await queue.init(); const r = await registerServiceWorker('./sw.js', navigatorLike); registration = r.registration || null; if (navigatorLike && navigatorLike.serviceWorker && navigatorLike.serviceWorker.addEventListener) navigatorLike.serviceWorker.addEventListener('message', (e) => { if (e.data && e.data.type === 'device:revoke') vault.handleMessage(e.data).then((hit) => { if (hit) { ctx.bus.emit('offline:revoked', vault.revoked); if (registration && registration.active) registration.active.postMessage({ type: 'revoke' }); } }); }); net.on((online) => { ctx.bus.emit(online ? 'offline:online' : 'offline:offline', { since: net.since }); if (online) api.sync().catch(() => null); }); return r; }
    };
    return api;
}

/* ---------- self-tests ---------- */
const tick = { t: 1700000000000, now() { return tick.t; } };
export const FEATURES = [
    { id: 'offline.stampConflict', title: 'Version stamps hash user fields and detect fast-forward, remote-newer, both-changed and deleted conflicts', test: () => { const a = stamp({ title: 'Roof', qty: 2 }, { by: 'ava', now: 1 }); const same = detectConflict(a, null); const ff = detectConflict(a, { ...a, _v: 0 }); const b = stamp({ ...a, qty: 3 }, { by: 'ben', now: 2 }); const bc = detectConflict(stamp({ ...a, title: 'Roof B' }, { now: 3 }), b, { baseVersion: 1 }); const rn = detectConflict(a, stamp(a, { by: 'ben', now: 5 }), { baseVersion: 0 }); const del = detectConflict(a, { ...b, _deleted: true }); return a._v === 1 && a._hash === hashOf({ title: 'Roof', qty: 2 }) && !same.conflict && same.kind === 'new' && !ff.conflict && bc.conflict && bc.kind === 'both-changed' && bc.fields.join() === 'qty,title' && !rn.conflict && rn.kind === 'remote-newer' && rn.remoteVersion === 2 && del.conflict && del.kind === 'deleted'; } },
    { id: 'offline.mergePreview', title: 'Field-level merge preview auto-merges disjoint edits, lists conflicts with both values, and resolves by choice', test: () => { const base = { title: 'A', qty: 1, note: '' }; const local = { title: 'A', qty: 2, note: 'mine' }; const remote = { title: 'B', qty: 3, note: '' }; const p = mergePreview(base, local, remote); const r = resolveMerge(p, { qty: 'remote' }); const auto = mergePreview(base, { ...base, qty: 2 }, { ...base, title: 'B' }); return p.conflicts.join() === 'qty' && p.merged.title === 'B' && p.merged.note === 'mine' && p.needsUser && r.record.qty === 3 && r.record.title === 'B' && r.remaining.length === 0 && auto.auto && auto.merged.qty === 2 && auto.merged.title === 'B' && p.fields.find((f) => f.field === 'qty').status === 'conflict'; } },
    { id: 'offline.queue', title: 'The write queue persists, flushes due items, backs off failures with retry controls, isolates conflicts and re-queues resolutions', test: async () => { tick.t = 1700000000000; const st = memoryQueueStorage(); const q = new WriteQueue({ storage: st, now: tick.now, retryS: 10, maxAttempts: 2 }); await q.init(); const a = q.enqueue({ kind: 'checklist', target: 'job:J1', payload: { x: 1 }, baseVersion: 0 }); q.enqueue({ kind: 'record', target: 'risks:1', payload: { title: 'A' }, baseVersion: 1 }); q.enqueue({ kind: 'note', target: 'job:J1', payload: { t: 'n' } }); const s0 = q.status(); const sender = async (it) => (it.kind === 'checklist' ? { status: 'ok' } : it.kind === 'record' ? { status: 'conflict', remote: { title: 'B', _v: 2 } } : { status: 'error', error: 'boom', retryable: true }); const r1 = await q.flush(sender); const held = q.pending().length === 1 && q.get(q.pending()[0].id).nextAttemptAt > tick.t; const r2 = await q.flush(sender); tick.t += 11000; const r3 = await q.flush(sender); const failed = q.status().failed === 1; const retried = q.retryAll() === 1; const c = q.conflicts()[0]; const res = q.resolveConflict(c.id, { title: 'AB' }); const q2 = new WriteQueue({ storage: st, now: tick.now }); await q2.init(); return s0.pending === 3 && /3 changes/.test(s0.label) && r1.sent === 1 && r1.conflicts === 1 && r1.failed === 1 && !q.get(a.id) && held && r2.skipped === 1 && r3.failed === 1 && failed && retried && res.baseVersion === 2 && res.state === 'pending' && q2.items.length === 2 && q.status().kind === 'accent'; } },
    { id: 'offline.offlineBlocksFlush', title: 'Nothing is sent while offline; the indicator says what is waiting', test: async () => { const q = new WriteQueue({ now: tick.now }); await q.init(); q.enqueue({ kind: 'photo', target: 'job:J', payload: { f: 'a.jpg' } }); const r = await q.flush(async () => ({ status: 'ok' }), { online: false }); return r.sent === 0 && r.skipped === 1 && q.status().pending === 1 && q.status().label === '1 change waiting to sync'; } },
    { id: 'offline.permission', title: 'Offline permissions carry an expiry from policy and report days left or expired', test: () => { const g = grantOffline({ days: 7, now: 0 }); const ok = offlinePermission(g, 3 * 86400000); const gone = offlinePermission(g, 8 * 86400000); const none = offlinePermission(null); return ok.valid && ok.daysLeft === 4 && !gone.valid && gone.expired && /expired/.test(gone.reason) && !none.valid; } },
    { id: 'offline.encrypt', title: 'Offline data is AES-GCM encrypted under a device key, decrypts on the same device, and the wrong key fails closed', test: async () => { const c = globalThis.crypto; if (!c || !c.subtle) return 'WebCrypto unavailable'; const st = memoryQueueStorage(); const k1 = await deviceKey(st, c); const k1b = await deviceKey(st, c); const blob = await encryptJson(k1, { secret: 'job-7', n: 2 }, c); const back = await decryptJson(k1b, blob, c); const other = await deviceKey(memoryQueueStorage(), c); let failed = false; try { await decryptJson(other, blob, c); } catch { failed = true; } return blob.alg === 'AES-GCM' && blob.iv.length >= 16 && !blob.data.includes('job-7') && back.secret === 'job-7' && back.n === 2 && failed; } },
    { id: 'offline.vaultRevoke', title: 'The vault stores encrypted records, ignores revocations for other devices and wipes everything on its own', test: async () => { if (!globalThis.crypto || !globalThis.crypto.subtle) return 'WebCrypto unavailable'; const st = memoryQueueStorage(); const v = new OfflineVault({ storage: st }); await v.put('jobs', [{ id: 'J1' }]); const got = await v.get('jobs'); const raw = await st.getKey('vault:jobs'); const other = await v.handleMessage({ type: 'device:revoke', deviceId: 'dev-nope' }); const stillThere = (await v.get('jobs')) !== null; const mine = await v.handleMessage({ type: 'device:revoke', deviceId: v.deviceId, reason: 'lost phone' }); const wiped = (await st.getKey('vault:jobs')) === null && (await st.getKey('device-key')) === null; let blocked = false; try { await v.put('jobs', []); } catch { blocked = true; } const plain = new OfflineVault({ storage: memoryQueueStorage(), enabled: false }); await plain.put('x', { a: 1 }); return got[0].id === 'J1' && !raw.includes('"id"') && Object.keys(JSON.parse(raw)).join() === 'alg,iv,data' && !other && stillThere && mine && wiped && v.status().revoked.reason === 'lost phone' && blocked && (await plain.get('x')).a === 1; } },
    { id: 'offline.downloadsPlan', title: 'Selective downloads respect the storage limit, prefer selected items and explain what was skipped', test: () => { const items = [{ id: 'a', sizeMb: 200, priority: 2 }, { id: 'b', sizeMb: 250, priority: 1 }, { id: 'c', sizeMb: 100, priority: 3 }, { id: 'd', sizeMb: 300, priority: 0 }]; const p = planDownloads(items, { limitMb: 500, usedMb: 50, selected: ['c'] }); return p.chosen.map((x) => x.id).join() === 'c,d' && p.skipped.length === 2 && /over the 500 MB/.test(p.skipped[0].reason) && p.totalMb === 450 && p.overBudget && p.pct === 90; } },
    { id: 'offline.storageUsage', title: 'Storage usage reads navigator.storage.estimate and warns near the policy limit', test: async () => { const u = await storageUsage({ storage: { estimate: async () => ({ usage: 470 * 1048576, quota: 2000 * 1048576 }) } }, 500); const none = await storageUsage({}, 500); return u.usedMb === 470 && u.quotaMb === 2000 && u.pctOfLimit === 94 && u.warning !== null && u.supported && none.usedMb === 0 && !none.supported; } },
    { id: 'offline.bandwidth', title: 'Low-bandwidth mode follows policy, data saver, slow or metered links, and changes photo quality, prefetch and polling', test: () => { const n = bandwidthMode({}); const p = bandwidthMode({ policyLow: true }); const s = bandwidthMode({ connection: { effectiveType: '2g' } }); const m = bandwidthMode({ userMetered: true }); return !n.low && n.prefetchModels && n.pollIntervalS === 60 && p.low && p.reason === 'policy' && p.photoQuality === 0.5 && s.low && /slow/.test(s.reason) && m.low && m.metered && m.deferUploads && !m.prefetchModels && m.pollIntervalS === 300; } },
    { id: 'offline.photoTarget', title: 'Photo compression targets follow the quality policy and tighten in low-bandwidth mode; dimensions fit the edge and bytes are estimated', test: () => { const t = photoTarget({ quality: 0.7 }); const l = photoTarget({ quality: 0.9, low: true }); const d = fitDimensions(4000, 3000, 2048); return t.quality === 0.7 && t.maxEdge === 2048 && l.quality === 0.5 && l.maxEdge === 1280 && d.width === 2048 && d.height === 1536 && estimatePhotoBytes(d.width, d.height, 0.7) > 500000 && estimatePhotoBytes(100, 100, 0.3) < estimatePhotoBytes(100, 100, 0.9); } },
    { id: 'offline.compressPhoto', title: 'A photo is drawn to a canvas at the target size and encoded as JPEG at the policy quality', dom: true, test: async () => { const src = document.createElement('canvas'); src.width = 1600; src.height = 1200; const g = src.getContext('2d'); for (let i = 0; i < 40; i++) { g.fillStyle = `hsl(${i * 9} 70% 50%)`; g.fillRect(i * 40, 0, 40, 1200); } const big = await compressPhoto(src, photoTarget({ quality: 0.9 })); const small = await compressPhoto(src, photoTarget({ quality: 0.4, low: true })); return big.width === 1600 && small.width === 1280 && small.height === 960 && small.blob.type === 'image/jpeg' && small.bytes > 0 && small.bytes < big.bytes; } },
    { id: 'offline.uploadQueue', title: 'The upload queue defers on metered links, uploads with progress and limited concurrency, retries with back-off and reports bytes waiting', test: async () => { tick.t = 1700000000000; const u = new UploadQueue({ now: tick.now, maxAttempts: 2, backoffS: 5 }); u.enqueue({ name: 'a.jpg', size: 1048576 }); u.enqueue({ name: 'b.jpg', size: 2097152 }); u.enqueue({ name: 'c.jpg', size: 100 }); const s0 = u.status(); const d = await u.process(async () => ({ ok: true }), { deferred: true }); let peak = 0; let running = 0; const r = await u.process(async (it, onP) => { running++; peak = Math.max(peak, running); onP(0.5); await new Promise((res) => setTimeout(res, 2)); running--; return it.name === 'c.jpg' ? { ok: false, error: 'rejected' } : { ok: true, url: `/up/${it.name}` }; }, { concurrency: 2 }); const c = u.items[2]; tick.t += 6000; await u.process(async () => ({ ok: false }), { concurrency: 2 }); const s2 = u.status(); const bg = await u.registerBackgroundSync({ sync: { register: async () => true } }); const nobg = await u.registerBackgroundSync(null); return s0.queued === 3 && /3 uploads waiting \(3\.0 MB\)/.test(s0.label) && d.deferred === 3 && r.uploaded === 2 && peak === 2 && u.items[0].url === '/up/a.jpg' && c.state === 'failed' && c.attempts === 2 && s2.failed === 1 && s2.done === 2 && bg && !nobg; } },
    { id: 'offline.searchIndex', title: 'An offline inverted index answers prefix and exact queries by score', test: () => { const idx = buildSearchIndex([{ id: 1, title: 'Battery location', text: 'AS/NZS 5139 restricted locations' }, { id: 2, title: 'String sizing', text: 'cold Voc and the MPPT window' }, { id: 3, title: 'Batteries', text: 'storage' }]); const r = searchIndex(idx, 'batter'); const e = searchIndex(idx, 'voc'); return idx.size === 3 && r.length === 2 && r[0].id === 1 && e.length === 1 && e[0].id === 2 && searchIndex(idx, '').length === 0; } },
    { id: 'offline.connectivity', title: 'Connectivity tracks online/offline events from the window and notifies listeners once per change', test: () => { const handlers = {}; const win = { addEventListener: (t, f) => { handlers[t] = f; }, removeEventListener() {} }; const c = connectivity({ windowLike: win, navigatorLike: { onLine: true } }); let n = 0; c.on(() => n++); handlers.offline(); handlers.offline(); const off = !c.online; handlers.online(); c.dispose(); return off && c.online && n === 2; } },
    { id: 'offline.serviceWorker', title: 'Service-worker registration reports unsupported browsers and registration errors instead of throwing', test: async () => { const no = await registerServiceWorker('./sw.js', {}); const bad = await registerServiceWorker('./sw.js', { serviceWorker: { register: async () => { throw new Error('insecure origin'); } } }); const ok = await registerServiceWorker('./sw.js', { serviceWorker: { register: async (u, o) => ({ scope: o.scope, active: null }) } }); return !no.ok && /unsupported/.test(no.reason) && !bad.ok && /insecure/.test(bad.reason) && ok.ok && ok.scope === './'; } },
    { id: 'offline.installPrompt', title: 'The install prompt is captured from beforeinstallprompt and replayed on demand', test: async () => { const handlers = {}; const win = { addEventListener: (t, f) => { handlers[t] = f; } }; const p = installPrompt(win); const before = await p.prompt(); let prompted = false; handlers.beforeinstallprompt({ preventDefault() {}, prompt() { prompted = true; }, userChoice: Promise.resolve({ outcome: 'accepted' }) }); const avail = p.available; const r = await p.prompt(); return before.outcome === 'unavailable' && avail && prompted && r.outcome === 'accepted' && !p.available; } },
    { id: 'offline.createOffline', title: 'createOffline wires policies, queue, vault, bandwidth mode and permissions to a context; writes queue and sync emits bus events', test: async () => { const { createContext } = await import('./context.js'); const ctx = createContext({ now: tick.now }); const api = createOffline(ctx, { navigatorLike: { onLine: true, connection: { saveData: true } }, windowLike: null, storage: memoryQueueStorage() }); await api.queue.init(); const noPerm = api.permission(); api.grant(); const perm = api.permission(); const w = api.write('checklist', 'job:J1', { item: 'x', answer: 'pass' }); const events = []; ctx.bus.on('offline:synced', (e) => events.push(e)); api.sender = async () => ({ status: 'ok' }); const r = await api.sync(); const mode = api.mode(); const plan = api.plan([{ id: 'a', sizeMb: 600 }]); return !noPerm.valid && perm.valid && perm.daysLeft === 7 && w.ok && w.item.payload._v === 1 && w.item.payload._by === 'Installer' && r.sent === 1 && events.length === 1 && mode.low && mode.reason === 'browser data saver' && plan.skipped.length === 1 && api.photoTarget().quality === 0.5 && api.enabled; } },
    { id: 'offline.pendingIndicator', title: 'The pending indicator is a live region that follows the queue and offers retry', dom: true, test: async () => { const q = new WriteQueue({ now: tick.now, maxAttempts: 1 }); await q.init(); let retried = 0; const el = pendingIndicator(q, { onRetry: () => retried++ }); const a = el.getAttribute('aria-live') === 'polite' && /All changes synced/.test(el.textContent); q.enqueue({ kind: 'note', target: 't', payload: {} }); await new Promise((r) => setTimeout(r, 0)); const b = /1 change waiting/.test(el.textContent) && el.dataset.pending === '1'; await q.flush(async () => ({ status: 'error', error: 'x' })); const c = /failed/.test(el.textContent); el.querySelector('button').click(); return a && b && c && retried === 1; } }
];
