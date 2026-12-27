'use strict';

// Documents area: share links and receipts, annotations, clause links, citations, signatures, e-signature requests,
// photo metadata preservation, tamper indicators, capture timestamps, custody chains and translation review.
const { tempDir } = require('./helpers');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const http = require('http');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const config = require('../src/config');
const { textPdf } = require('../src/documents/pdfWriter');
const { PdfDocument } = require('../src/documents/pdf');
const { generateKeyPair, signBuffer, verifyBuffer } = require('../src/documents/signatures');
const { parseExif, tamperIndicators, makeTestJpeg } = require('../src/documents/evidence');
const { translationChecks } = require('../src/documents/workflow');

let server; let base; let area;
const token = (role = 'user', email) => jwt.sign({ userId: 2, email: email || `${role}@example.test`, role }, config.auth.jwtSecret, { issuer: config.auth.jwtIssuer, expiresIn: '1h' });
const api = async (method, url, { body, role = 'user', email, noAuth = false, headers = {} } = {}) => {
    const res = await fetch(base + url, { method, headers: { ...(noAuth ? {} : { authorization: `Bearer ${token(role, email)}` }), ...(body ? { 'content-type': 'application/json' } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
    const buf = Buffer.from(await res.arrayBuffer()); let json = null; try { json = JSON.parse(buf.toString('utf8')); } catch { /* binary */ }
    return { status: res.status, json, buffer: buf, headers: res.headers };
};
const upload = async (filename, data, contentType = 'text/plain', extra = {}) => { const r = await api('POST', '/api/v1/documents/upload/json', { body: { files: [{ filename, contentType, base64: data.toString('base64') }], allowDuplicate: true, ...extra } }); assert.equal(r.status, 201, JSON.stringify(r.json)); return r.json.results[0].document.id; };

before(async () => {
    const app = express();
    area = require('../src/documents/routes').mount(app, { security: new (require('../src/security/SecurityService'))(), config: { ...config, dataDir: tempDir('documents-ev-') }, logger: require('../src/logger'), clamscanPath: null, tesseractPath: null, documentPolicies: { watermark: false } });
    await area.ready;
    server = http.createServer(app); await new Promise((r) => server.listen(0, '127.0.0.1', r)); base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { await area.stop(); server.close(); });

test('documents.share.expiring', async () => {
    const id = await upload('share.txt', Buffer.from('shared content'));
    const link = await api('POST', `/api/v1/documents/${id}/share`, { body: { expiresInDays: 3 } }); assert.equal(link.status, 201); assert.ok(link.json.token); assert.equal(link.json.passwordProtected, false);
    assert.ok(new Date(link.json.expiresAt) - Date.now() > 2.9 * 86400000);
    const view = await api('GET', `/api/v1/documents/share/${link.json.token}`, { noAuth: true }); assert.equal(view.status, 200); assert.equal(view.json.document.id, id);
    const dl = await api('GET', `/api/v1/documents/share/${link.json.token}?download=1`, { noAuth: true }); assert.equal(dl.buffer.toString(), 'shared content');
    assert.equal((await api('GET', '/api/v1/documents/share/nope', { noAuth: true })).status, 404);
    assert.equal((await api('POST', `/api/v1/documents/${id}/share`, { body: { expiresInDays: 900 } })).status, 400);
    // Expiry is enforced against the store clock.
    const l = area.store.collection('share_links').find((x) => x.id === link.json.id); l.expiresAt = new Date(Date.now() - 1000).toISOString();
    const expired = await api('GET', `/api/v1/documents/share/${link.json.token}`, { noAuth: true }); assert.equal(expired.status, 410); assert.match(expired.json.error, /expired/);
    const listed = await api('GET', `/api/v1/documents/${id}/share`); assert.equal(listed.json.links[0].expired, true); assert.equal(listed.json.links[0].token, undefined);
    const fresh = await api('POST', `/api/v1/documents/${id}/share`, { body: { maxAccesses: 1 } }); await api('GET', `/api/v1/documents/share/${fresh.json.token}`, { noAuth: true });
    assert.equal((await api('GET', `/api/v1/documents/share/${fresh.json.token}`, { noAuth: true })).status, 410);
    const revoked = await api('POST', `/api/v1/documents/${id}/share`); await api('DELETE', `/api/v1/documents/share/${revoked.json.id}`);
    assert.equal((await api('GET', `/api/v1/documents/share/${revoked.json.token}`, { noAuth: true })).status, 410);
});

test('documents.share.password', async () => {
    const id = await upload('pw.txt', Buffer.from('password protected'));
    const link = await api('POST', `/api/v1/documents/${id}/share`, { body: { password: 'hunter2' } }); assert.equal(link.json.passwordProtected, true);
    assert.equal(area.store.collection('share_links').find((x) => x.id === link.json.id).passwordHash.includes('hunter2'), false);
    const nopw = await api('GET', `/api/v1/documents/share/${link.json.token}`, { noAuth: true }); assert.equal(nopw.status, 401);
    const wrong = await api('GET', `/api/v1/documents/share/${link.json.token}?password=wrong`, { noAuth: true }); assert.equal(wrong.status, 403);
    const right = await api('GET', `/api/v1/documents/share/${link.json.token}?download=1`, { noAuth: true, headers: { 'x-share-password': 'hunter2' } }); assert.equal(right.buffer.toString(), 'password protected');
});

test('documents.share.downloadRestricted', async () => {
    const pdf = textPdf('View only document'); const id = await upload('viewonly.pdf', pdf, 'application/pdf');
    const link = await api('POST', `/api/v1/documents/${id}/share`, { body: { allowDownload: false } });
    const view = await api('GET', `/api/v1/documents/share/${link.json.token}`, { noAuth: true }); assert.equal(view.status, 200); assert.equal(view.json.allowDownload, false);
    const dl = await api('GET', `/api/v1/documents/share/${link.json.token}?download=1`, { noAuth: true }); assert.equal(dl.status, 403); assert.match(dl.json.error, /not allowed/);
    const wm = await api('POST', `/api/v1/documents/${id}/share`, { body: { watermark: true } }); const got = await api('GET', `/api/v1/documents/share/${wm.json.token}?download=1`, { noAuth: true });
    assert.match(new PdfDocument(got.buffer).extract()[0].text, /Shared with/);
});

test('documents.share.receipts', async () => {
    const id = await upload('receipts.txt', Buffer.from('receipts'));
    const link = await api('POST', `/api/v1/documents/${id}/share`, { body: { password: 'pw' } });
    await api('GET', `/api/v1/documents/share/${link.json.token}`, { noAuth: true, headers: { 'user-agent': 'TestBrowser/1' } });
    await api('GET', `/api/v1/documents/share/${link.json.token}?password=bad`, { noAuth: true });
    await api('GET', `/api/v1/documents/share/${link.json.token}?password=pw&download=1`, { noAuth: true, headers: { 'user-agent': 'TestBrowser/1' } });
    const r = await api('GET', `/api/v1/documents/${id}/receipts`); const outcomes = r.json.receipts.map((x) => [x.action, x.outcome]);
    assert.deepEqual(outcomes, [['view', 'password-required'], ['view', 'wrong-password'], ['download', 'ok']]);
    assert.equal(r.json.receipts[2].userAgent, 'TestBrowser/1'); assert.equal(r.json.receipts[2].sha256, area.store.get(id).sha256); assert.ok(r.json.receipts[2].ip);
    assert.equal((await api('GET', `/api/v1/documents/${id}/share`)).json.links[0].accesses, 1);
});

test('documents.annotations.pageLevel', async () => {
    const id = await upload('ann.pdf', textPdf('Page content'), 'application/pdf'); await api('POST', `/api/v1/documents/${id}/extract`);
    const a = await api('POST', `/api/v1/documents/${id}/annotations`, { body: { page: 1, x: 10, y: 20, w: 100, h: 30, note: 'DC isolator label visible', clause: '4.3.2', standard: 'AS/NZS 5033' } });
    assert.equal(a.status, 201); assert.deepEqual(a.json.box, [10, 20, 100, 30]); assert.equal(a.json.by, 'user@example.test');
    assert.equal((await api('POST', `/api/v1/documents/${id}/annotations`, { body: { page: 7, note: 'x' } })).status, 400);
    await api('POST', `/api/v1/documents/${id}/annotations`, { body: { page: 1, note: 'second', kind: 'defect' } });
    const list = await api('GET', `/api/v1/documents/${id}/annotations?page=1`); assert.equal(list.json.annotations.length, 2); assert.equal(list.json.annotations[1].kind, 'defect');
});

test('documents.clauses.crossLinks', async () => {
    const a = await upload('cert-a.txt', Buffer.from('cert a')); const b = await upload('cert-b.txt', Buffer.from('cert b'));
    await api('POST', `/api/v1/documents/${a}/annotations`, { body: { page: 1, clause: '2.3.7', standard: 'AS/NZS 3000', note: 'earthing' } });
    await api('POST', `/api/v1/documents/${b}/annotations`, { body: { page: 1, clause: '2.3.7', standard: 'AS/NZS 3000', note: 'earthing bar' } });
    await api('POST', `/api/v1/documents/${b}/annotations`, { body: { page: 1, clause: '5.4', standard: 'AS/NZS 4777.1' } });
    const idx = await api('GET', '/api/v1/documents/clauses'); const earth = idx.json.clauses.find((c) => c.clause === '2.3.7'); assert.deepEqual(earth.documents.sort(), [a, b].sort());
    const links = await api('GET', '/api/v1/documents/clauses/2.3.7?standard=AS%2FNZS%203000'); assert.equal(links.json.links.length, 2); assert.equal(links.json.links[0].document.name, 'cert-a.txt');
    assert.equal((await api('GET', '/api/v1/documents/clauses/5.4')).json.links.length, 1);
});

test('documents.citations.links', async () => {
    const id = await upload('cite.pdf', textPdf('The inverter shall be installed in accordance with AS/NZS 4777.1.\nExport limit 5 kW.'), 'application/pdf'); await api('POST', `/api/v1/documents/${id}/extract`);
    const good = await api('POST', `/api/v1/documents/${id}/citations`, { body: { page: 1, quote: 'Export limit 5 kW', clause: '3.1', standard: 'AS/NZS 4777.1' } });
    assert.equal(good.status, 201); assert.equal(good.json.verified, true); assert.match(good.json.link, new RegExp(`/api/v1/documents/${id}/pages/1`));
    const bad = await api('POST', `/api/v1/documents/${id}/citations`, { body: { page: 1, quote: 'Export limit 10 kW' } }); assert.equal(bad.json.verified, false);
    await api('POST', `/api/v1/documents/${id}/versions`, { body: { base64: textPdf('Export limit now 7 kW.').toString('base64') } }); await api('POST', `/api/v1/documents/${id}/extract`);
    const re = await api('GET', `/api/v1/documents/${id}/citations?recheck=1`); assert.equal(re.json.citations[0].verified, false); assert.equal(re.json.citations[0].staleVersion, true);
});

test('documents.signatures.verify', async () => {
    const data = Buffer.from('signed design v1'); const id = await upload('signed.txt', data);
    const kp = generateKeyPair(); const sig = signBuffer(data, kp.privateKey); assert.equal(verifyBuffer(data, sig, kp.publicKey), true); assert.equal(verifyBuffer(Buffer.from('x'), sig, kp.publicKey), false);
    const attached = await api('POST', `/api/v1/documents/${id}/signatures`, { body: { signer: 'Manufacturer QA', publicKey: kp.publicKey, signature: sig } }); assert.equal(attached.status, 201); assert.equal(attached.json.validAtAttach, true);
    const v = await api('GET', `/api/v1/documents/${id}/signatures/verify`); assert.equal(v.json.allValid, true); assert.equal(v.json.signatures[0].signer, 'Manufacturer QA');
    const other = generateKeyPair(); const forged = await api('POST', `/api/v1/documents/${id}/signatures`, { body: { signer: 'Impostor', publicKey: other.publicKey, signature: sig } }); assert.equal(forged.json.validAtAttach, false);
    const server2 = await api('POST', `/api/v1/documents/${id}/signatures`, { body: { signer: 'SolarFlow', privateKey: other.privateKey, publicKey: other.publicKey } }); assert.equal(server2.json.validAtAttach, true);
    await api('POST', `/api/v1/documents/${id}/versions`, { body: { base64: Buffer.from('signed design v2').toString('base64') } });
    const after = await api('GET', `/api/v1/documents/${id}/signatures/verify`); assert.equal(after.json.allValid, false); assert.match(after.json.signatures[0].reason, /signed version 1/);
    assert.equal(area.store.index.serverKeys.signing.privateKey.includes('PRIVATE'), true); assert.ok((await api('GET', '/api/v1/documents/signing-key')).json.publicKey.includes('PUBLIC KEY'));
});

test('documents.esign.requests', async () => {
    const id = await upload('contract.pdf', textPdf('Installation agreement'), 'application/pdf');
    const req = await api('POST', `/api/v1/documents/${id}/sign-requests`, { body: { signers: [{ name: 'Customer', email: 'c@example.test', order: 1 }, { name: 'Installer', order: 2 }], message: 'Please sign' } });
    assert.equal(req.status, 201); assert.equal(req.json.status, 'sent'); const [cust, inst] = req.json.signers; assert.ok(cust.token);
    const listed = await api('GET', `/api/v1/documents/${id}/sign-requests`); assert.equal(listed.json.requests[0].signers[0].token, undefined);
    const view = await api('GET', `/api/v1/documents/sign/${cust.token}`, { noAuth: true }); assert.equal(view.json.signers[0].status, 'viewed');
    const early = await api('POST', `/api/v1/documents/sign/${inst.token}`, { noAuth: true, body: { name: 'Installer' } }); assert.equal(early.status, 409); assert.match(early.json.error, /waiting for Customer/);
    assert.equal((await api('POST', `/api/v1/documents/sign/${cust.token}`, { noAuth: true, body: { consent: false } })).status, 400);
    const signed = await api('POST', `/api/v1/documents/sign/${cust.token}`, { noAuth: true, body: { name: 'C. Ustomer', consent: true } }); assert.equal(signed.json.status, 'partial'); assert.equal(signed.json.signers[0].signedName, 'C. Ustomer');
    assert.equal((await api('POST', `/api/v1/documents/sign/${cust.token}`, { noAuth: true, body: {} })).status, 409);
    const declineReq = await api('POST', `/api/v1/documents/${id}/sign-requests`, { body: { signers: [{ name: 'Nobody' }] } });
    const declined = await api('POST', `/api/v1/documents/sign/${declineReq.json.signers[0].token}/decline`, { noAuth: true, body: { reason: 'wrong price' } }); assert.equal(declined.json.status, 'declined');
    assert.equal((await api('GET', `/api/v1/documents/sign/${declineReq.json.signers[0].token}`, { noAuth: true })).status, 410);
});

test('documents.esign.tracking', async () => {
    const id = await upload('track.pdf', textPdf('Track me'), 'application/pdf');
    const req = await api('POST', `/api/v1/documents/${id}/sign-requests`, { body: { signers: [{ name: 'A' }, { name: 'B' }, { name: 'C' }] } });
    let t = await api('GET', `/api/v1/documents/sign-requests/${req.json.id}/tracking`); assert.equal(t.json.percent, 0); assert.equal(t.json.outstanding.length, 3); assert.equal(t.json.overdue, false);
    await api('POST', `/api/v1/documents/sign/${req.json.signers[1].token}`, { noAuth: true, body: {} });
    t = await api('GET', `/api/v1/documents/sign-requests/${req.json.id}/tracking`); assert.equal(t.json.signed, 1); assert.equal(t.json.percent, 33); assert.deepEqual(t.json.outstanding.map((s) => s.name), ['A', 'C']); assert.equal(t.json.status, 'partial');
    await api('POST', `/api/v1/documents/sign/${req.json.signers[0].token}`, { noAuth: true, body: {} }); await api('POST', `/api/v1/documents/sign/${req.json.signers[2].token}`, { noAuth: true, body: {} });
    t = await api('GET', `/api/v1/documents/sign-requests/${req.json.id}/tracking`); assert.equal(t.json.status, 'completed'); assert.equal(t.json.percent, 100); assert.ok(t.json.completedAt);
    const v = await api('GET', `/api/v1/documents/sign-requests/${req.json.id}/verify`); assert.equal(v.json.valid, true); assert.equal(v.json.signers.length, 3); assert.ok(v.json.signers.every((s) => s.attestationValid && s.hashMatches));
    await api('POST', `/api/v1/documents/${id}/versions`, { body: { base64: textPdf('Changed after signing').toString('base64') } });
    const after = await api('GET', `/api/v1/documents/sign-requests/${req.json.id}/verify`); assert.equal(after.json.valid, false); assert.equal(after.json.documentUnchanged, false);
    const stale = await api('POST', `/api/v1/documents/${id}/sign-requests`, { body: { signers: [{ name: 'Z' }] } }); area.store.get(id).sha256 = 'tampered';
    assert.equal((await api('POST', `/api/v1/documents/sign/${stale.json.signers[0].token}`, { noAuth: true, body: {} })).status, 409);
});

test('documents.evidence.exif', async () => {
    const jpeg = makeTestJpeg({ make: 'Apple', model: 'iPhone 15', gps: { lat: -33.8136, lon: 151.1034 }, dateTimeOriginal: '2026:11:02 10:15:30' });
    const exif = parseExif(jpeg); assert.equal(exif.present, true); assert.equal(exif.tags.Model, 'iPhone 15'); assert.ok(Math.abs(exif.gps.lat + 33.8136) < 0.001); assert.ok(Math.abs(exif.gps.lon - 151.1034) < 0.001); assert.equal(exif.captured, '2026-11-02T10:15:30');
    assert.equal(parseExif(Buffer.from('not a jpeg')), null); assert.equal(parseExif(Buffer.from([0xff, 0xd8, 0xff, 0xd9])).present, false);
    const id = await upload('site.jpg', jpeg, 'image/jpeg'); const reg = await api('POST', `/api/v1/documents/${id}/evidence`, { body: { device: 'tech-phone-3' } });
    assert.equal(reg.status, 201); assert.equal(reg.json.evidence.exif.tags.Make, 'Apple'); assert.equal(reg.json.evidence.exif.gps.lat.toFixed(3), '-33.814');
    const stored = (await api('GET', `/api/v1/documents/${id}/content`)).buffer; assert.ok(stored.equals(jpeg)); // byte-for-byte, nothing re-encoded
    const meta = await api('GET', `/api/v1/documents/${id}/evidence/metadata`); assert.equal(meta.json.preserved, true); assert.equal(meta.json.tags.Model, 'iPhone 15');
    assert.equal((await api('GET', `/api/v1/documents/${id}/evidence`)).json.evidence.timestamps.capturedSource, 'exif');
});

test('documents.evidence.tamper', async () => {
    const clean = makeTestJpeg({}); assert.equal(tamperIndicators(clean, parseExif(clean), {}).verdict, 'clean');
    const edited = makeTestJpeg({ software: 'Adobe Photoshop 25.0', dateTime: '2026:11:05 09:00:00', dateTimeOriginal: '2026:11:02 10:15:30' }); const t = tamperIndicators(edited, parseExif(edited), { uploadedAt: '2026-11-06T00:00:00Z' });
    assert.deepEqual(t.indicators.map((i) => i.id), ['editing-software', 'modified-after-capture']); assert.equal(t.verdict, 'suspicious');
    const stripped = Buffer.from([0xff, 0xd8, 0xff, 0xd9]); assert.deepEqual(tamperIndicators(stripped, parseExif(stripped), {}).indicators.map((i) => i.id), ['no-exif']);
    const resized = makeTestJpeg({ width: 4000, height: 3000 }); resized.writeUInt16BE(1000, resized.indexOf(Buffer.from([0xff, 0xc0])) + 7); // SOF width no longer matches EXIF
    assert.ok(tamperIndicators(resized, parseExif(resized), {}).indicators.some((i) => i.id === 'dimension-mismatch'));
    const id = await upload('edited.jpg', edited, 'image/jpeg'); const reg = await api('POST', `/api/v1/documents/${id}/evidence`, { body: { declaredCapturedAt: '2026-11-02T11:30:00' } });
    assert.equal(reg.json.evidence.tamper.verdict, 'suspicious'); assert.ok(reg.json.evidence.tamper.indicators.some((i) => i.id === 'declared-time-mismatch'));
    assert.equal((await api('GET', '/api/v1/documents')).json.documents.find((d) => d.id === id).evidence.tamper, 'suspicious');
});

test('documents.evidence.timestamps', async () => {
    const jpeg = makeTestJpeg({ dateTimeOriginal: '2026:11:02 10:15:30' }); const id = await upload('ts.jpg', jpeg, 'image/jpeg');
    const reg = await api('POST', `/api/v1/documents/${id}/evidence`, { body: { declaredCapturedAt: '2026-11-02T10:20:00' } }); const ts = reg.json.evidence.timestamps;
    assert.equal(ts.captured, '2026-11-02T10:15:30'); assert.equal(ts.capturedSource, 'exif'); assert.equal(ts.consistent, true); assert.ok(ts.uploaded && ts.registered);
    const noExif = await upload('noexif.jpg', Buffer.from([0xff, 0xd8, 0xff, 0xd9]), 'image/jpeg'); const r2 = await api('POST', `/api/v1/documents/${noExif}/evidence`, { body: { declaredCapturedAt: '2026-11-03T08:00:00' } });
    assert.equal(r2.json.evidence.timestamps.captured, '2026-11-03T08:00:00'); assert.equal(r2.json.evidence.timestamps.capturedSource, 'declared');
    const custody = (await api('GET', `/api/v1/documents/${id}/evidence`)).json.custody; assert.deepEqual(custody.map((c) => c.action), ['captured', 'uploaded', 'registered']); assert.equal(custody[0].at, '2026-11-02T10:15:30');
});

test('documents.evidence.custody', async () => {
    const id = await upload('chain.jpg', makeTestJpeg({}), 'image/jpeg'); await api('POST', `/api/v1/documents/${id}/evidence`);
    const e = await api('POST', `/api/v1/documents/${id}/custody`, { body: { action: 'transferred', by: 'auditor@example.test', note: 'handed to compliance review', location: 'HQ' } }); assert.equal(e.status, 201); assert.equal(e.json.seq, 4); assert.ok(e.json.prevHash);
    let v = await api('GET', `/api/v1/documents/${id}/custody/verify`); assert.equal(v.json.intact, true); assert.equal(v.json.entries, 4);
    const chain = area.store.collection('custody').filter((c) => c.docId === id); chain[1].note = 'edited after the fact';
    v = await api('GET', `/api/v1/documents/${id}/custody/verify`); assert.equal(v.json.intact, false); assert.ok(v.json.problems.some((p) => p.code === 'entry-hash' && p.seq === 2));
    chain[1].note = ''; chain[2].prevHash = 'broken'; chain[2].hash = crypto.createHash('sha256').update(JSON.stringify({ ...chain[2], hash: undefined })).digest('hex');
    v = await api('GET', `/api/v1/documents/${id}/custody/verify`); assert.ok(v.json.problems.some((p) => p.code === 'broken-link'));
    const other = await upload('chain2.jpg', makeTestJpeg({ model: 'Y' }), 'image/jpeg'); await api('POST', `/api/v1/documents/${other}/evidence`);
    await api('POST', `/api/v1/documents/${other}/versions`, { body: { base64: makeTestJpeg({ model: 'Z' }).toString('base64') } });
    const changed = await api('GET', `/api/v1/documents/${other}/custody/verify`); assert.ok(changed.json.problems.some((p) => p.code === 'bytes-changed'));
});

test('documents.translation.review', async () => {
    const checks = translationChecks('Total 9,900 AUD\nDue in 30 days\nWarranty 10 years\nInstallation at 4 Test Street Ryde', 'Total 9,900 AUD\nInstallation at 4 Test Street Ryde'); assert.deepEqual(checks.issues.map((i) => i.code), ['segment-count', 'numbers-missing', 'untranslated-segments']); assert.match(checks.issues[1].detail, /10/);
    assert.deepEqual(translationChecks('Hello world', 'Hola mundo').issues, []);
    const id = await upload('src.pdf', textPdf('Total 9,900 AUD\nDue in 30 days\nWarranty 10 years'), 'application/pdf'); await api('POST', `/api/v1/documents/${id}/extract`);
    const t = await api('POST', `/api/v1/documents/${id}/translations`, { body: { language: 'es', text: 'Total 9,900 AUD\nVence en 30 días\nGarantía 1 años', engine: 'machine' } });
    assert.equal(t.status, 201); assert.equal(t.json.status, 'needs-review'); assert.ok(t.json.checks.issues.some((i) => i.code === 'numbers-missing'));
    const rev = await api('POST', `/api/v1/documents/translations/${t.json.id}/review`, { body: { approved: true, notes: 'fixed warranty', corrections: [{ from: '1 años', to: '10 años' }] } });
    assert.equal(rev.json.status, 'approved'); assert.match(rev.json.text, /10 años/); assert.equal(rev.json.review.reviewer, 'user@example.test'); assert.equal(rev.json.review.corrections, 1);
    assert.equal((await api('GET', `/api/v1/documents/${id}/translations`)).json.translations.length, 1);
    assert.equal((await api('POST', `/api/v1/documents/translations/nope/review`, { body: { approved: true } })).status, 404);
});
