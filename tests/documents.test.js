'use strict';

// Documents area: uploads, integrity, scanning, encryption, duplicates, retention, holds, versions, locks, approvals, supersession, bulk edits.
const { tempDir } = require('./helpers');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const http = require('http');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const jwt = require('jsonwebtoken');
const config = require('../src/config');
const { MultipartParser, parseMultipart } = require('../src/documents/multipart');
const { EICAR } = require('../src/documents/scanner');
const { DocumentCipher } = require('../src/documents/crypto');
const { textPdf } = require('../src/documents/pdfWriter');

let server; let base; let area; let dataDir;
const token = (role = 'user', email = `${role}@example.test`) => jwt.sign({ userId: role === 'admin' ? 1 : 2, email, role }, config.auth.jwtSecret, { issuer: config.auth.jwtIssuer, expiresIn: '1h' });
const auth = (role, email) => ({ authorization: `Bearer ${token(role, email)}` });
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const api = async (method, url, { body, headers = {}, role = 'user', email, raw } = {}) => {
    const res = await fetch(base + url, { method, headers: { ...auth(role, email), ...(body && !raw ? { 'content-type': 'application/json' } : {}), ...headers }, body: raw || (body ? JSON.stringify(body) : undefined) });
    const text = await res.text(); let json = null; try { json = JSON.parse(text); } catch { /* binary */ }
    return { status: res.status, json, text, headers: res.headers, buffer: Buffer.from(text, 'latin1') };
};
function multipart(files, fields = {}) {
    const boundary = `----sfb${crypto.randomBytes(6).toString('hex')}`; const parts = [];
    for (const [k, v] of Object.entries(fields)) parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
    for (const f of files) parts.push(Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${f.field || 'file'}"; filename="${f.filename}"\r\nContent-Type: ${f.contentType || 'application/octet-stream'}\r\n\r\n`), f.data, Buffer.from('\r\n')]));
    parts.push(Buffer.from(`--${boundary}--\r\n`));
    return { body: Buffer.concat(parts), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}
const upload = (files, fields, extra = {}) => { const m = multipart(files, fields); return api('POST', '/api/v1/documents/upload', { raw: m.body, headers: m.headers, ...extra }); };

before(async () => {
    dataDir = tempDir('documents-');
    const app = express();
    area = require('../src/documents/routes').mount(app, { security: new (require('../src/security/SecurityService'))(), config: { ...config, dataDir }, logger: require('../src/logger'), documentPolicies: { retentionYears: 7, allowedTypes: 'pdf,jpg,jpeg,png,txt,csv,json' }, clamscanPath: null, tesseractPath: null });
    await area.ready;
    server = http.createServer(app); await new Promise((r) => server.listen(0, '127.0.0.1', r)); base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { await area.stop(); server.close(); });

test('documents.multipart.streaming', async () => {
    // Parts split across arbitrary chunk boundaries must still be reassembled exactly.
    const payload = crypto.randomBytes(5000); const m = multipart([{ filename: 'a.bin', data: payload }, { filename: 'b.txt', data: Buffer.from('hello'), contentType: 'text/plain' }], { jobId: 'J1', note: 'x' });
    for (const chunk of [1, 7, 64, 1000, 100000]) {
        const parser = new MultipartParser({ boundary: /boundary=(.+)$/.exec(m.headers['content-type'])[1] }); const parts = [];
        parser.on('part', (p) => { const bufs = []; p.stream.on('data', (d) => bufs.push(d)); p.stream.on('end', () => parts.push({ name: p.name, filename: p.filename, data: Buffer.concat(bufs) })); });
        for (let i = 0; i < m.body.length; i += chunk) parser.write(m.body.subarray(i, i + chunk));
        await new Promise((r, j) => { parser.on('finish', r); parser.on('error', j); parser.end(); });
        assert.equal(parts.length, 4); assert.equal(parts[0].data.toString(), 'J1'); assert.ok(parts[2].data.equals(payload), `chunk ${chunk}`); assert.equal(parts[3].data.toString(), 'hello');
    }
    const req = require('stream').Readable.from([m.body]); req.headers = { 'content-type': m.headers['content-type'] };
    const parsed = await parseMultipart(req); assert.equal(parsed.files[0].sha256, sha(payload)); assert.equal(parsed.fields.jobId, 'J1');
    const small = require('stream').Readable.from([m.body]); small.headers = req.headers;
    await assert.rejects(parseMultipart(small, { maxFileBytes: 100 }), (e) => e.status === 413);
});

test('documents.upload.batch', async () => {
    const pdf = textPdf('Batch one'); const r = await upload([{ filename: 'one.pdf', data: pdf, contentType: 'application/pdf' }, { filename: 'two.txt', data: Buffer.from('two'), contentType: 'text/plain' }, { filename: 'bad.exe', data: Buffer.from('MZ') }], { jobId: 'JOB-1', category: 'invoice' });
    assert.equal(r.status, 201); assert.equal(r.json.stored, 2); assert.equal(r.json.failed, 1);
    assert.equal(r.json.results[2].status, 415); assert.equal(r.json.results[0].document.jobId, 'JOB-1'); assert.equal(r.json.results[0].document.sha256, sha(pdf));
    const j = await api('POST', '/api/v1/documents/upload/json', { body: { files: [{ filename: 'three.txt', base64: Buffer.from('three').toString('base64'), contentType: 'text/plain' }], jobId: 'JOB-1' } });
    assert.equal(j.status, 201); assert.equal(j.json.stored, 1);
    const list = await api('GET', '/api/v1/documents?jobId=JOB-1'); assert.equal(list.json.documents.length, 3);
    assert.equal((await api('GET', '/api/v1/documents', { headers: { authorization: 'Bearer nope' } })).status, 401);
});

test('documents.upload.integrity', async () => {
    const data = Buffer.from('integrity check body'); const good = await upload([{ filename: 'ok.txt', data, contentType: 'text/plain' }], { sha256: sha(data) });
    assert.equal(good.json.stored, 1);
    const bad = await upload([{ filename: 'tampered.txt', data: Buffer.from('tampered body'), contentType: 'text/plain' }], { sha256: 'deadbeef' });
    assert.equal(bad.status, 422); assert.equal(bad.json.results[0].status, 422); assert.equal(bad.json.results[0].expected, 'deadbeef'); assert.equal(bad.json.results[0].actual, sha(Buffer.from('tampered body')));
    const perFile = await upload([{ filename: 'p1.txt', data: Buffer.from('p1'), contentType: 'text/plain' }, { filename: 'p2.txt', data: Buffer.from('p2'), contentType: 'text/plain' }], { 'sha256:p1.txt': sha(Buffer.from('p1')), 'sha256:p2.txt': 'wrong' });
    assert.equal(perFile.json.stored, 1); assert.equal(perFile.json.results[1].status, 422);
    const policy = await api('PUT', '/api/v1/documents/policies', { role: 'admin', body: { maxUploadMb: 0.001 } }); assert.equal(policy.json.policies.maxUploadMb, 0.001);
    try {
        const big = await upload([{ filename: 'big.txt', data: Buffer.alloc(5000, 65), contentType: 'text/plain' }]); assert.equal(big.status, 413); assert.match(big.json.error, /exceeds/);
        const bigJson = await api('POST', '/api/v1/documents/upload/json', { body: { files: [{ filename: 'big.txt', base64: Buffer.alloc(5000, 65).toString('base64') }] } }); assert.equal(bigJson.json.results[0].status, 413);
    } finally { await api('PUT', '/api/v1/documents/policies', { role: 'admin', body: { maxUploadMb: 50 } }); }
});

test('documents.upload.resumable', async () => {
    const data = crypto.randomBytes(2500); const start = await api('POST', '/api/v1/documents/uploads', { body: { filename: 'chunked.pdf', size: data.length, sha256: sha(data), chunkSize: 1000, jobId: 'JOB-2' } });
    assert.equal(start.status, 201); const id = start.json.id; assert.equal(start.json.totalChunks, 3);
    const put = (n) => api('PUT', `/api/v1/documents/uploads/${id}/chunks/${n}`, { raw: data.subarray(n * 1000, (n + 1) * 1000), headers: { 'content-type': 'application/octet-stream' } });
    await put(0); await put(2);
    const status = await api('GET', `/api/v1/documents/uploads/${id}`); assert.deepEqual(status.json.missing, [1]); assert.equal(status.json.complete, false);
    const early = await api('POST', `/api/v1/documents/uploads/${id}/complete`); assert.equal(early.status, 409); assert.deepEqual(early.json.missing, [1]);
    const wrongSize = await api('PUT', `/api/v1/documents/uploads/${id}/chunks/1`, { raw: Buffer.alloc(10), headers: { 'content-type': 'application/octet-stream' } }); assert.equal(wrongSize.status, 400);
    await put(1); await put(1); // re-sending a chunk is idempotent
    const done = await api('POST', `/api/v1/documents/uploads/${id}/complete`); assert.equal(done.status, 201); assert.equal(done.json.document.sha256, sha(data)); assert.equal(done.json.document.size, 2500);
    assert.equal(fs.existsSync(path.join(dataDir, 'documents', 'chunks', id)), false);
});

test('documents.scan.malware', async () => {
    const eicar = await upload([{ filename: 'eicar.txt', data: Buffer.from(EICAR), contentType: 'text/plain' }]);
    assert.equal(eicar.status, 422); assert.match(eicar.json.results[0].error, /EICAR/);
    const launch = await upload([{ filename: 'launch.pdf', data: Buffer.from('%PDF-1.4\n1 0 obj << /Type /Action /S /Launch /F (cmd.exe) >> endobj'), contentType: 'application/pdf' }]);
    assert.match(launch.json.results[0].error, /launch/i);
    const clean = await upload([{ filename: 'clean.txt', data: Buffer.from('clean'), contentType: 'text/plain' }]);
    assert.equal(clean.json.results[0].document.scan.status, 'unscanned'); assert.equal(clean.json.results[0].document.status, 'quarantined');
    const w = await api('GET', `/api/v1/documents/${clean.json.results[0].document.id}/warnings`); assert.ok(w.json.warnings.some((x) => x.code === 'unscanned'));
    const engines = await api('GET', '/api/v1/documents/policies'); assert.deepEqual(engines.json.scanEngines, ['signature']);
    // A clamscan on PATH is used when present: emulate one with a script that reports FOUND.
    const fake = path.join(tempDir('clam-'), 'clamscan'); fs.writeFileSync(fake, '#!/bin/sh\necho "$3: Fake.Threat FOUND"\nexit 1\n', { mode: 0o755 });
    const { MalwareScanner } = require('../src/documents/scanner'); const scanner = new MalwareScanner({ clamscanPath: fake });
    const verdict = await scanner.scan(Buffer.from('anything'), 'text/plain'); assert.equal(verdict.engine, 'clamscan'); assert.equal(verdict.status, 'infected'); assert.deepEqual(verdict.threats, ['Fake.Threat']);
    fs.writeFileSync(fake, '#!/bin/sh\nexit 0\n'); assert.equal((await scanner.scan(Buffer.from('x'), 'text/plain')).status, 'clean');
    assert.equal((await new MalwareScanner({ enabled: false, clamscanPath: null }).scan(Buffer.from(EICAR))).status, 'skipped');
});

test('documents.storage.encrypted', async () => {
    const secret = Buffer.from('this is the plaintext that must never be on disk in clear'); const r = await upload([{ filename: 'secret.txt', data: secret, contentType: 'text/plain' }]);
    const id = r.json.results[0].document.id; const stored = area.store.readStoredBytes(id);
    assert.equal(stored.includes('plaintext'), false); assert.equal(stored.length, secret.length + 12 + 16);
    const back = await api('GET', `/api/v1/documents/${id}/content`); assert.equal(back.text, secret.toString()); assert.equal(back.headers.get('x-sha256'), sha(secret));
    const key = area.store.get(id).blob.key; assert.equal(key.algo, 'aes-256-gcm'); assert.equal(key.kekId, area.store.cipher.kekId);
    const other = new DocumentCipher({ masterKey: crypto.randomBytes(32) }); assert.throws(() => other.decrypt(stored, key, `${id}:1`), /different master key/);
    const rewrapped = area.store.cipher.rewrap(key, other); assert.equal(other.decrypt(stored, rewrapped, `${id}:1`).toString(), secret.toString());
    assert.equal(fs.statSync(path.join(dataDir, 'documents', 'master.key')).mode & 0o777, 0o600);
});

test('documents.duplicates.hash', async () => {
    const data = Buffer.from('duplicate me'); const first = await upload([{ filename: 'dup.txt', data, contentType: 'text/plain' }]); const id = first.json.results[0].document.id;
    const again = await upload([{ filename: 'renamed.txt', data, contentType: 'text/plain' }]); assert.equal(again.json.duplicates, 1); assert.equal(again.json.results[0].duplicateOf, id); assert.equal(again.json.stored, 0);
    const forced = await upload([{ filename: 'dup.txt', data, contentType: 'text/plain' }], { allowDuplicate: 'true' }); assert.equal(forced.json.stored, 1);
    const similar = await upload([{ filename: 'dup.txt', data: Buffer.from('duplicate mf'), contentType: 'text/plain' }]); assert.ok(similar.json.results[0].document.possibleDuplicates.includes(id));
    const q = await api('GET', `/api/v1/documents/duplicates?sha256=${sha(data)}`); assert.equal(q.json.exact.length, 2);
});

test('documents.retention.policy', async () => {
    const r = await upload([{ filename: 'retain.txt', data: Buffer.from('retain'), contentType: 'text/plain' }]); const doc = r.json.results[0].document; const id = doc.id;
    assert.equal(new Date(doc.retention.retainUntil).getFullYear(), new Date(doc.createdAt).getFullYear() + 7);
    const blocked = await api('DELETE', `/api/v1/documents/${id}`); assert.equal(blocked.status, 423); assert.match(blocked.json.error, /retention period/);
    assert.equal((await api('POST', `/api/v1/documents/${id}/retention`, { body: { years: 1 } })).status, 403);
    const short = await api('POST', `/api/v1/documents/${id}/retention`, { role: 'admin', body: { retainUntil: '2020-01-01' } }); assert.equal(short.status, 200);
    const sweep = await api('GET', '/api/v1/documents/retention/sweep', { role: 'admin' }); assert.ok(sweep.json.disposable.some((d) => d.id === id));
    const gone = await api('DELETE', `/api/v1/documents/${id}`); assert.equal(gone.status, 200); assert.equal(gone.json.document.status, 'disposed');
    assert.equal((await api('GET', `/api/v1/documents/${id}`)).status, 404);
    assert.equal(fs.existsSync(path.join(dataDir, 'documents', 'blobs', `${id}-1.bin`)), false);
    const exp = await upload([{ filename: 'expiring.txt', data: Buffer.from('expiring cert'), contentType: 'text/plain' }]); await api('POST', '/api/v1/documents/bulk', { body: { ids: [exp.json.results[0].document.id], patch: { expires: new Date(Date.now() + 5 * 86400000).toISOString() } } });
    const reminders = await api('GET', '/api/v1/documents/expiring?days=30'); assert.ok(reminders.json.expiring.some((e) => e.id === exp.json.results[0].document.id && e.daysLeft <= 5));
});

test('documents.retention.legalHold', async () => {
    const r = await upload([{ filename: 'held.txt', data: Buffer.from('held'), contentType: 'text/plain' }]); const id = r.json.results[0].document.id;
    await api('POST', `/api/v1/documents/${id}/retention`, { role: 'admin', body: { retainUntil: '2020-01-01' } });
    const hold = await api('POST', `/api/v1/documents/${id}/hold`, { role: 'admin', body: { reason: 'Dispute 44', matter: 'M-44' } }); assert.equal(hold.json.legalHold.active, true);
    const blocked = await api('DELETE', `/api/v1/documents/${id}?force=1`, { role: 'admin' }); assert.equal(blocked.status, 423); assert.match(blocked.json.error, /legal hold/);
    assert.equal((await api('POST', `/api/v1/documents/${id}/retention`, { role: 'admin', body: { years: 1 } })).status, 423);
    assert.equal((await api('POST', `/api/v1/documents/${id}/versions`, { body: { base64: Buffer.from('new').toString('base64') } })).status, 423);
    await api('POST', `/api/v1/documents/${id}/hold`, { role: 'admin', body: { active: false } });
    assert.equal((await api('DELETE', `/api/v1/documents/${id}`)).status, 200);
    const audit = await api('GET', `/api/v1/documents/${id}/audit`); assert.deepEqual(audit.json.audit.map((a) => a.action).filter((a) => a.startsWith('hold')), ['hold.apply', 'hold.release']);
});

test('documents.versions.history', async () => {
    const r = await upload([{ filename: 'v.txt', data: Buffer.from('version one'), contentType: 'text/plain' }]); const id = r.json.results[0].document.id;
    const same = await api('POST', `/api/v1/documents/${id}/versions`, { body: { base64: Buffer.from('version one').toString('base64') } }); assert.equal(same.status, 409);
    const v2 = await api('POST', `/api/v1/documents/${id}/versions`, { body: { base64: Buffer.from('version two').toString('base64'), note: 'fixed total' } }); assert.equal(v2.json.document.version, 2);
    const m = multipart([{ filename: 'v.txt', data: Buffer.from('version three'), contentType: 'text/plain' }], { note: 'third' }); const v3 = await api('POST', `/api/v1/documents/${id}/versions`, { raw: m.body, headers: m.headers }); assert.equal(v3.json.document.version, 3);
    const doc = await api('GET', `/api/v1/documents/${id}`); assert.deepEqual(doc.json.document.versions.map((v) => v.note), ['initial upload', 'fixed total', 'third']);
    assert.equal((await api('GET', `/api/v1/documents/${id}/content?version=1`)).text, 'version one'); assert.equal((await api('GET', `/api/v1/documents/${id}/content`)).text, 'version three');
});

test('documents.versions.checkout', async () => {
    const r = await upload([{ filename: 'lock.txt', data: Buffer.from('lock me'), contentType: 'text/plain' }]); const id = r.json.results[0].document.id;
    const co = await api('POST', `/api/v1/documents/${id}/checkout`, { email: 'alice@example.test', body: { hours: 2 } }); assert.equal(co.json.lock.by, 'alice@example.test');
    const other = await api('POST', `/api/v1/documents/${id}/checkout`, { email: 'bob@example.test' }); assert.equal(other.status, 409);
    const edit = await api('POST', `/api/v1/documents/${id}/versions`, { email: 'bob@example.test', body: { base64: Buffer.from('bob edit').toString('base64') } }); assert.equal(edit.status, 423); assert.equal(edit.json.lock.by, 'alice@example.test');
    const bulk = await api('POST', '/api/v1/documents/bulk', { email: 'bob@example.test', body: { ids: [id], patch: { category: 'x' } } }); assert.equal(bulk.json.skipped, 1);
    assert.equal((await api('POST', `/api/v1/documents/${id}/checkin`, { email: 'bob@example.test', body: {} })).status, 403);
    const alice = await api('POST', `/api/v1/documents/${id}/versions`, { email: 'alice@example.test', body: { base64: Buffer.from('alice edit').toString('base64') } }); assert.equal(alice.status, 201); assert.equal(alice.json.document.lock, null);
    await api('POST', `/api/v1/documents/${id}/checkout`, { email: 'alice@example.test' });
    assert.equal((await api('POST', `/api/v1/documents/${id}/checkin`, { role: 'admin', body: { force: true } })).status, 200);
    assert.equal((await api('GET', `/api/v1/documents/${id}`)).json.document.lock, null);
});

test('documents.approvals.workflow', async () => {
    const r = await upload([{ filename: 'approve.txt', data: Buffer.from('approve me'), contentType: 'text/plain' }]); const id = r.json.results[0].document.id;
    const req = await api('POST', `/api/v1/documents/${id}/approvals`, { body: { approvers: ['eng@example.test', 'qa@example.test'] } }); assert.equal(req.status, 201); const aid = req.json.id;
    assert.equal((await api('POST', `/api/v1/documents/${id}/approvals/${aid}/decide`, { body: { approver: 'stranger', decision: 'approved' } })).status, 403);
    const one = await api('POST', `/api/v1/documents/${id}/approvals/${aid}/decide`, { body: { approver: 'eng@example.test', decision: 'approved' } }); assert.equal(one.json.status, 'pending');
    const two = await api('POST', `/api/v1/documents/${id}/approvals/${aid}/decide`, { body: { approver: 'qa@example.test', decision: 'approved', note: 'ok' } }); assert.equal(two.json.status, 'approved');
    const rej = await api('POST', `/api/v1/documents/${id}/approvals`, { body: { approvers: ['eng@example.test'] } });
    await api('POST', `/api/v1/documents/${id}/versions`, { body: { base64: Buffer.from('changed after request').toString('base64') } });
    const stale = await api('POST', `/api/v1/documents/${id}/approvals/${rej.json.id}/decide`, { body: { approver: 'eng@example.test', decision: 'approved' } }); assert.equal(stale.status, 409);
    const r3 = await api('POST', `/api/v1/documents/${id}/approvals`, { body: { approvers: ['eng@example.test'] } });
    const rejected = await api('POST', `/api/v1/documents/${id}/approvals/${r3.json.id}/decide`, { body: { approver: 'eng@example.test', decision: 'rejected', note: 'wrong figures' } }); assert.equal(rejected.json.status, 'rejected');
    assert.ok((await api('GET', `/api/v1/documents/${id}/warnings`)).json.warnings.some((w) => w.code === 'rejected'));
});

test('documents.versions.supersession', async () => {
    const a = await upload([{ filename: 'design-v1.txt', data: Buffer.from('design 1'), contentType: 'text/plain' }]); const b = await upload([{ filename: 'design-v2.txt', data: Buffer.from('design 2'), contentType: 'text/plain' }]);
    const oldId = a.json.results[0].document.id; const newId = b.json.results[0].document.id;
    assert.equal((await api('POST', `/api/v1/documents/${oldId}/supersede`, { body: { newId: oldId } })).status, 400);
    const s = await api('POST', `/api/v1/documents/${oldId}/supersede`, { body: { newId, reason: 'panel count changed' } }); assert.equal(s.json.document.supersededBy.id, newId);
    const w = await api('GET', `/api/v1/documents/${oldId}/warnings`); assert.equal(w.json.warnings[0].code, 'superseded'); assert.match(w.json.warnings[0].message, /design-v2/);
    const dl = await api('GET', `/api/v1/documents/${oldId}/content`); assert.ok(dl.headers.get('x-document-warnings').split(',').includes('superseded'));
    assert.equal((await api('GET', `/api/v1/documents/${oldId}/content`)).text, 'design 1');
});

test('documents.metadata.bulk', async () => {
    const ids = []; for (const n of [1, 2, 3]) ids.push((await upload([{ filename: `bulk${n}.txt`, data: Buffer.from(`bulk ${n}`), contentType: 'text/plain' }])).json.results[0].document.id);
    const dry = await api('POST', '/api/v1/documents/bulk', { body: { ids: [...ids, 'doc_missing'], patch: { category: 'site-photo', tags: ['roof', 'roof', 'north'], meta: { site: 'Ryde' } }, dryRun: true } });
    assert.equal(dry.json.dryRun, true); assert.equal(dry.json.updated, 3); assert.equal(dry.json.skipped, 1); assert.equal((await api('GET', `/api/v1/documents/${ids[0]}`)).json.document.category, null);
    const real = await api('POST', '/api/v1/documents/bulk', { body: { ids, patch: { category: 'site-photo', tags: ['roof', 'roof', 'north'], meta: { site: 'Ryde' } } } }); assert.equal(real.json.updated, 3);
    const d = (await api('GET', `/api/v1/documents/${ids[1]}`)).json.document; assert.equal(d.category, 'site-photo'); assert.deepEqual(d.tags, ['roof', 'north']); assert.equal(d.meta.site, 'Ryde');
    assert.equal((await api('POST', '/api/v1/documents/bulk', { body: { ids, patch: { sha256: 'x' } } })).status, 400);
    const audit = await api('GET', `/api/v1/documents/${ids[1]}/audit`); assert.ok(audit.json.audit.some((a) => a.action === 'bulk.update' && a.before.category === null));
});

test('documents.store.persistence', async () => {
    const { DocumentStore } = require('../src/documents/DocumentStore'); const dir = path.join(dataDir, 'documents');
    const again = await new DocumentStore({ dir, scanner: { enabled: true, scan: async () => ({ status: 'clean', engine: 'test', threats: [] }) } }).init();
    assert.equal(again.list().length, area.store.list().length); assert.equal(again.cipher.kekId, area.store.cipher.kekId);
    const doc = again.list()[0]; assert.ok((await again.readBlob(doc.id)).length > 0);
});
