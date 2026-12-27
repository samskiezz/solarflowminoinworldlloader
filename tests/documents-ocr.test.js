'use strict';

// Documents area: OCR engines, tables, diagram regions, rotation, language, confidence, review queue, corrections, classification,
// redaction and verification, watermarking, packages, searchable PDFs and accessibility remediation.
const { tempDir } = require('./helpers');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const jwt = require('jsonwebtoken');
const config = require('../src/config');
const { buildPdf, textPdf } = require('../src/documents/pdfWriter');
const { PdfDocument } = require('../src/documents/pdf');
const ocr = require('../src/documents/ocr');
const { redactPdf, verifyRedaction, watermarkPdf } = require('../src/documents/redaction');
const accessibility = require('../src/documents/accessibility');
const { buildZip, listZip } = require('../src/documents/zip');
const { makeTestJpeg } = require('../src/documents/evidence');

let server; let base; let area;
const token = (role = 'user') => jwt.sign({ userId: 2, email: `${role}@example.test`, role }, config.auth.jwtSecret, { issuer: config.auth.jwtIssuer, expiresIn: '1h' });
const api = async (method, url, { body, role = 'user' } = {}) => {
    const res = await fetch(base + url, { method, headers: { authorization: `Bearer ${token(role)}`, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const buf = Buffer.from(await res.arrayBuffer()); let json = null; try { json = JSON.parse(buf.toString('utf8')); } catch { /* binary */ }
    return { status: res.status, json, buffer: buf, headers: res.headers };
};
const uploadPdf = async (name, pdf, extra = {}) => { const r = await api('POST', '/api/v1/documents/upload/json', { body: { files: [{ filename: name, contentType: 'application/pdf', base64: pdf.toString('base64') }], allowDuplicate: true, ...extra } }); assert.equal(r.status, 201, JSON.stringify(r.json)); return r.json.results[0].document.id; };

before(async () => {
    const app = express();
    area = require('../src/documents/routes').mount(app, { security: new (require('../src/security/SecurityService'))(), config: { ...config, dataDir: tempDir('documents-ocr-') }, logger: require('../src/logger'), clamscanPath: null, tesseractPath: null });
    await area.ready;
    server = http.createServer(app); await new Promise((r) => server.listen(0, '127.0.0.1', r)); base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { await area.stop(); server.close(); });

test('documents.ocr.pdftext', async () => {
    const id = await uploadPdf('cert.pdf', textPdf('Certificate of Compliance\nElectrical work at 4 Test St Ryde\nLicensed electrician: 123456C\nInverter: Fronius Primo 5.0 kW', { title: 'CCEW' }));
    const r = await api('POST', `/api/v1/documents/${id}/extract`, { body: { fields: { licence: 'electrician:\\s*(\\w+)' } } });
    assert.equal(r.status, 200); assert.equal(r.json.extraction.engine, 'pdftext'); assert.equal(r.json.extraction.status, 'ok'); assert.match(r.json.text, /Licensed electrician: 123456C/);
    assert.equal(r.json.extraction.fields.licence, '123456C'); assert.equal(r.json.extraction.confidence, 1); assert.equal(r.json.display.label, 'high');
    assert.equal(r.json.classification.best.category, 'electrical-certificate');
    const g = await api('GET', `/api/v1/documents/${id}/extraction`); assert.equal(g.json.extraction.pages, 1); assert.equal(g.json.extraction.needsReview, false);
    const svc = new ocr.OcrService({ tesseractPath: null }); assert.deepEqual(svc.engines, ['pdftext', 'plaintext', 'handwriting:unavailable']);
    const plain = await svc.extract(Buffer.from('a\tb\n1\t2'), { mime: 'text/csv' }); assert.equal(plain.engine, 'plaintext'); assert.equal(plain.tables.length, 1);
    assert.equal((await svc.extract(Buffer.from('x'), { mime: 'application/zip' })).status, 'unsupported');
});

// The real program, where it is installed (the Docker image installs it): a scan with invented text is read, as an image and inside a PDF.
const realTesseract = (process.env.PATH || '').split(path.delimiter).map((d) => path.join(d, 'tesseract')).find((f) => { try { fs.accessSync(f, fs.constants.X_OK); return true; } catch { return false; } });
test('documents.ocr.realTesseract a scanned note is read by the installed tesseract, and a language without data falls back to English and says so', { skip: realTesseract ? false : 'tesseract is not installed on this machine' }, async () => {
    const jpeg = fs.readFileSync(path.join(__dirname, 'fixtures', 'scan-commissioning-note.jpg'));
    const svc = new ocr.OcrService();
    assert.ok(svc.engines.includes('tesseract')); assert.ok((await svc.installedLanguages()).includes('eng'));
    const img = await svc.extract(jpeg, { mime: 'image/jpeg', language: 'en' });
    assert.equal(img.status, 'ok'); assert.equal(img.engine, 'tesseract'); assert.equal(img.languageNote, null);
    for (const phrase of ['COMMISSIONING NOTE', 'SN-48213', '412 V', 'Earth continuity checked and passed']) assert.ok(img.text.includes(phrase), `${phrase} in: ${img.text}`);
    assert.ok(img.confidence > 0.8, `confidence ${img.confidence}`); assert.equal(svc.needsReview(img), false); assert.ok(img.pages[0].words.length >= 20);
    const scan = buildPdf({ pages: [{ width: 595, height: 842, image: { jpeg, width: 1240, height: 620, w: 595, h: 842 }, lines: [] }] });
    const pdf = await svc.extract(scan, { mime: 'application/pdf' });
    assert.equal(pdf.status, 'ok'); assert.equal(pdf.engine, 'tesseract'); assert.equal(pdf.pages[0].engine, 'tesseract'); assert.match(pdf.text, /Inverter serial SN-48213/);
    // A language the policy knows but this machine has no data for: read in English, with the reason given.
    const missing = ['vi', 'ko', 'ar', 'ja'].find((code) => !svc.installed.includes(svc.resolveLanguage(code).tesseract));
    if (missing) { const other = await svc.extract(jpeg, { mime: 'image/jpeg', language: missing }); assert.equal(other.status, 'ok'); assert.equal(other.language, 'en'); assert.match(other.languageNote, /not installed on this server; used en/); assert.match(other.text, /SN-48213/); }
    // Not an image at all: tesseract's own complaint is reported, and a broken scan inside a PDF is named as unread, not shown as an empty page.
    const broken = await svc.extract(Buffer.from('this is not a picture'), { mime: 'image/jpeg' });
    assert.equal(broken.status, 'error'); assert.ok(broken.error.length > 3);
    const badScan = buildPdf({ pages: [{ width: 595, height: 842, image: { jpeg: Buffer.from('not a jpeg, but long enough to be embedded as one'), width: 1240, height: 620, w: 595, h: 842 }, lines: [] }] });
    const unread = await svc.extract(badScan, { mime: 'application/pdf' });
    assert.equal(unread.status, 'no-text'); assert.match(unread.pages[0].engine, /tesseract failed/);
});

test('documents.ocr.scanned', async () => {
    // A scanned page is an image-only PDF: without tesseract the boundary is reported honestly, with a (fake) tesseract on PATH the TSV output is used.
    const jpeg = makeTestJpeg({ width: 1200, height: 800 });
    const scan = buildPdf({ pages: [{ width: 595, height: 842, image: { jpeg, width: 1200, height: 800, w: 595, h: 842 }, lines: [] }] });
    const none = await new ocr.OcrService({ tesseractPath: null }).extract(scan, { mime: 'application/pdf' });
    assert.equal(none.status, 'no-text'); assert.match(none.pages[0].engine, /tesseract not installed/); assert.equal(none.regions[0].kind, 'scan');
    const fake = path.join(tempDir('tess-'), 'tesseract');
    fs.writeFileSync(fake, '#!/bin/sh\nprintf "level\\tpage_num\\tblock_num\\tpar_num\\tline_num\\tword_num\\tleft\\ttop\\twidth\\theight\\tconf\\ttext\\n5\\t1\\t1\\t1\\t1\\t1\\t10\\t10\\t50\\t12\\t96.5\\tTAX\\n5\\t1\\t1\\t1\\t1\\t2\\t70\\t10\\t80\\t12\\t91\\tINVOICE\\n5\\t1\\t1\\t1\\t2\\t1\\t10\\t30\\t60\\t12\\t60\\tTotal\\n"\n', { mode: 0o755 });
    const svc = new ocr.OcrService({ tesseractPath: fake }); assert.ok(svc.engines.includes('tesseract'));
    const r = await svc.extract(scan, { mime: 'application/pdf', language: 'en' });
    assert.equal(r.engine, 'tesseract'); assert.equal(r.text, 'TAX INVOICE\nTotal'); assert.equal(r.confidence, 0.825); assert.equal(r.pages[0].words.length, 3);
    const img = await svc.extract(jpeg, { mime: 'image/jpeg' }); assert.equal(img.engine, 'tesseract'); assert.equal(img.pages[0].words[0].conf, 0.965);
    assert.equal((await new ocr.OcrService({ tesseractPath: null }).extract(jpeg, { mime: 'image/jpeg' })).status, 'unavailable');
});

test('documents.ocr.handwriting', async () => {
    const svc = new ocr.OcrService({ tesseractPath: null });
    const none = await svc.extract(Buffer.from('x'), { mime: 'image/jpeg', handwriting: true });
    assert.equal(none.status, 'unavailable'); assert.match(none.limit, /trained model/); assert.equal(none.engine, 'handwriting');
    const plugged = new ocr.OcrService({ tesseractPath: null, handwriting: { name: 'test-icr', recognise: async () => ({ text: 'Site: Ryde', confidence: 0.7 }) } });
    const r = await plugged.extract(Buffer.from('x'), { mime: 'image/jpeg', handwriting: true });
    assert.equal(r.engine, 'handwriting:test-icr'); assert.equal(r.text, 'Site: Ryde'); assert.equal(r.confidence, 0.7); assert.ok(plugged.engines.includes('handwriting:test-icr'));
});

test('documents.ocr.tables', async () => {
    const lines = []; const rows = [['Item', 'Qty', 'Unit', 'Total'], ['Panel 440W', '20', '180.00', '3600.00'], ['Inverter 5kW', '1', '2100.00', '2100.00'], ['Battery 10kWh', '1', '9000.00', '9000.00']];
    rows.forEach((r, i) => r.forEach((c, j) => lines.push({ x: [40, 220, 320, 440][j], y: 700 - i * 16, size: 10, text: c })));
    lines.push({ x: 40, y: 760, size: 14, text: 'Quote 2024-11' }); lines.push({ x: 40, y: 600, size: 10, text: 'Terms: 30 days' });
    const id = await uploadPdf('quote.pdf', buildPdf({ pages: [{ lines }] }));
    const r = await api('POST', `/api/v1/documents/${id}/extract`); assert.equal(r.json.tables.length, 1);
    const t = r.json.tables[0]; assert.equal(t.rows, 4); assert.equal(t.columns, 4); assert.deepEqual(t.header, ['Item', 'Qty', 'Unit', 'Total']); assert.deepEqual(t.body[2], ['Battery 10kWh', '1', '9000.00', '9000.00']); assert.deepEqual(t.columnX, [40, 220, 320, 440]);
    const text = ocr.tablesFromText('Metric      Value   Unit\nPower       4.2     kW\nEnergy      18.5    kWh\n\nnot a table');
    assert.equal(text.length, 1); assert.equal(text[0].rows, 3); assert.deepEqual(text[0].body[1], ['Energy', '18.5', 'kWh']);
});

test('documents.ocr.diagrams', async () => {
    const jpeg = makeTestJpeg({ width: 400, height: 300 });
    const pdf = buildPdf({ pages: [{ width: 595, height: 842, image: { jpeg, width: 400, height: 300, x: 100, y: 400, w: 400, h: 300, alt: 'Single line diagram' }, lines: [{ x: 120, y: 420, size: 9, text: 'MSB' }, { x: 200, y: 420, size: 9, text: 'Inverter' }, { x: 300, y: 420, size: 9, text: 'Meter' }, { x: 120, y: 600, size: 9, text: 'Array 1' }, { x: 220, y: 600, size: 9, text: 'Array 2' }, { x: 320, y: 600, size: 9, text: 'DC isolator' }, { x: 40, y: 800, size: 12, text: 'Design drawing' }] }] });
    const id = await uploadPdf('design.pdf', pdf); const r = await api('POST', `/api/v1/documents/${id}/extract`);
    assert.equal(r.json.regions.length, 1); const reg = r.json.regions[0];
    assert.deepEqual(reg.box, [100, 400, 400, 300]); assert.equal(reg.kind, 'labelled-diagram'); assert.equal(reg.textItemsInside, 6); assert.equal(reg.alt, 'Single line diagram'); assert.equal(reg.pixelWidth, 400);
    const logo = buildPdf({ pages: [{ width: 595, height: 842, image: { jpeg, width: 400, height: 300, x: 20, y: 800, w: 40, h: 30 }, lines: [] }] });
    assert.equal((await area.ocr.extract(logo, { mime: 'application/pdf' })).regions[0].kind, 'logo-or-icon');
});

test('documents.ocr.rotation', async () => {
    const id = await uploadPdf('sideways.pdf', textPdf('Rotated page content', { rotate: 90 }));
    const r = await api('POST', `/api/v1/documents/${id}/extract`); assert.equal(r.json.rotation[0].rotate, 90); assert.equal(r.json.rotation[0].needsCorrection, true);
    const fixed = await api('POST', `/api/v1/documents/${id}/rotate`, { body: { pages: { 0: 0 } } }); assert.equal(fixed.status, 201); assert.equal(fixed.json.document.version, 2);
    const again = await api('POST', `/api/v1/documents/${id}/extract`); assert.equal(again.json.rotation[0].rotate, 0); assert.equal(again.json.rotation[0].needsCorrection, false); assert.match(again.json.text, /Rotated page content/);
    // Text drawn with a 90° text matrix on an unrotated page is detected by the heuristic.
    const sideways = buildPdf({ pages: [{ lines: [] }] }); const doc = new PdfDocument(sideways); const page = doc.pages[0];
    const content = Buffer.from('BT /F1 12 Tf 0 1 -1 0 300 100 Tm (sideways text) Tj ET BT /F1 12 Tf 0 1 -1 0 320 100 Tm (more sideways) Tj ET');
    const contentNum = doc.resolve(page.dict.Contents) ? page.dict.Contents.ref : null;
    const rebuilt = doc.rebuild({ replace: new Map([[contentNum, { dict: '<< >>', stream: content }]]) }).buffer;
    const ex = new PdfDocument(rebuilt).extract()[0]; assert.equal(ex.textOrientation, 90); const det = ocr.detectRotation(ex); assert.equal(det.detectedTextRotation, 90); assert.equal(det.suggestedRotate, 90);
    const landscapeScan = buildPdf({ pages: [{ width: 595, height: 842, image: { jpeg: makeTestJpeg({ width: 1600, height: 900 }), width: 1600, height: 900 }, lines: [] }] });
    assert.equal(ocr.detectRotation(new PdfDocument(landscapeScan).extract()[0]).landscapeScan, true);
});

test('documents.ocr.language', async () => {
    const svc = new ocr.OcrService({ tesseractPath: null, language: 'en' });
    assert.deepEqual(svc.resolveLanguage('de'), { code: 'de', tesseract: 'deu', supported: true }); assert.equal(svc.resolveLanguage('zh-CN').tesseract, 'chi_sim'); assert.equal(svc.resolveLanguage('fra').code, 'fr');
    const unknown = svc.resolveLanguage('xx'); assert.equal(unknown.supported, false); assert.equal(unknown.tesseract, 'eng');
    const calls = []; const fake = path.join(tempDir('tess-'), 'tesseract'); fs.writeFileSync(fake, `#!/bin/sh\necho "$@" >> ${fake}.log\nprintf "level\\n5\\t1\\t1\\t1\\t1\\t1\\t0\\t0\\t1\\t1\\t80\\tHallo\\n"\n`, { mode: 0o755 });
    const r = await new ocr.OcrService({ tesseractPath: fake }).extract(makeTestJpeg(), { mime: 'image/jpeg', language: 'de' }); calls.push(fs.readFileSync(`${fake}.log`, 'utf8'));
    assert.equal(r.language, 'de'); assert.match(calls[0], /-l deu/); assert.equal(r.text, 'Hallo');
    await api('PUT', '/api/v1/documents/policies', { role: 'admin', body: { ocrLanguage: 'es' } }); assert.equal(area.ocr.language, 'es');
    const id = await uploadPdf('es.pdf', textPdf('Factura numero 12')); const ex = await api('POST', `/api/v1/documents/${id}/extract`); assert.equal(ex.json.extraction.language, 'es');
    const forced = await api('POST', `/api/v1/documents/${id}/extract`, { body: { language: 'xx' } }); assert.equal(forced.json.extraction.language, 'en'); assert.match(forced.json.extraction.languageNote || forced.json.extraction.limit || '', /not available|used en/);
    await api('PUT', '/api/v1/documents/policies', { role: 'admin', body: { ocrLanguage: 'en' } });
});

test('documents.ocr.confidence', async () => {
    assert.equal(ocr.textConfidence('Total amount due 1,200.00 for 20 panels'), 1); assert.ok(ocr.textConfidence('T0t@l am0unt ]]] ;;; ####') < 0.5); assert.equal(ocr.textConfidence(''), 0);
    assert.deepEqual(ocr.confidenceDisplay(0.97), { percent: 97, label: 'high', colour: 'green', belowThreshold: false });
    assert.equal(ocr.confidenceDisplay(0.5, 0.8).colour, 'amber'); assert.equal(ocr.confidenceDisplay(0.3, 0.8).label, 'very low'); assert.equal(ocr.confidenceDisplay(0.3, 0.8).colour, 'red');
    const garbage = await uploadPdf('garbage.pdf', textPdf('~~~ ### ]]] ;;;; @@@@ ~~~ ### ]]] ;;;; @@@@'));
    const r = await api('POST', `/api/v1/documents/${garbage}/extract`); assert.ok(r.json.extraction.confidence < 0.8); assert.equal(r.json.extraction.needsReview, true); assert.equal(r.json.display.belowThreshold, true);
});

test('documents.ocr.reviewQueue', async () => {
    const low = await uploadPdf('low.pdf', textPdf('%%% ^^^ &&& *** ((( ))) {{{ }}} ||| ~~~ %%% ^^^')); const high = await uploadPdf('high.pdf', textPdf('Clear invoice text with normal words and numbers 123'));
    await api('POST', `/api/v1/documents/${low}/extract`); await api('POST', `/api/v1/documents/${high}/extract`);
    const q = await api('GET', '/api/v1/documents/review-queue'); assert.ok(q.json.queue.some((x) => x.id === low)); assert.ok(!q.json.queue.some((x) => x.id === high)); assert.equal(q.json.threshold, 0.8);
    await api('PUT', '/api/v1/documents/policies', { role: 'admin', body: { lowConfidence: 0.1 } }); assert.ok(!(await api('GET', '/api/v1/documents/review-queue')).json.queue.some((x) => x.id === low));
    await api('PUT', '/api/v1/documents/policies', { role: 'admin', body: { lowConfidence: 0.8 } });
    const reviewed = await api('POST', `/api/v1/documents/${low}/review`, { body: { accepted: true } }); assert.equal(reviewed.json.extraction.reviewed, true);
    assert.ok(!(await api('GET', '/api/v1/documents/review-queue')).json.queue.some((x) => x.id === low));
});

test('documents.ocr.corrections', async () => {
    const id = await uploadPdf('fix.pdf', textPdf('Serial: ABC1Z3\nTotal: 9900'));
    await api('POST', `/api/v1/documents/${id}/extract`, { body: { fields: { serial: 'Serial:\\s*(\\S+)', total: 'Total:\\s*(\\d+)' } } });
    const c1 = await api('POST', `/api/v1/documents/${id}/corrections`, { body: { field: 'serial', corrected: 'ABC123', note: 'Z was a 2' } }); assert.equal(c1.status, 201); assert.equal(c1.json.extracted, 'ABC1Z3');
    const c2 = await api('POST', `/api/v1/documents/${id}/corrections`, { body: { field: 'text', corrected: 'Serial: ABC123\nTotal: 9900' } }); assert.match(c2.json.extracted, /ABC1Z3/);
    const ex = await api('GET', `/api/v1/documents/${id}/extraction`); assert.equal(ex.json.extraction.fields.serial, 'ABC123'); assert.equal(ex.json.corrections.length, 2);
    const h = await api('GET', `/api/v1/documents/${id}/corrections`); assert.deepEqual(h.json.corrections.map((c) => [c.field, c.by]), [['serial', 'user@example.test'], ['text', 'user@example.test']]); assert.ok(h.json.corrections[0].at);
    const audit = await api('GET', `/api/v1/documents/${id}/audit`); assert.equal(audit.json.audit.filter((a) => a.action === 'extraction.correct').length, 2);
    assert.equal((await api('POST', `/api/v1/documents/${id}/corrections`, { body: { corrected: 'x' } })).status, 400);
});

test('documents.classify.suggestions', async () => {
    assert.equal(ocr.classify('TAX INVOICE ABN 11 222 333 Amount due $9,900 GST included', { filename: 'inv-2001.pdf' }).best.category, 'invoice');
    assert.equal(ocr.classify('Datasheet: nominal power 440 W, Voc 41.2 V, Isc 13.5 A, efficiency 21%').best.category, 'datasheet');
    assert.equal(ocr.classify('nothing here').best, null);
    const cat = await api('POST', '/api/v1/documents/categories', { body: { name: 'dnsp-approval', keywords: ['connection offer', 'network approval', 'preapproval'] } }); assert.equal(cat.status, 201);
    const id = await uploadPdf('offer.pdf', textPdf('Network approval: connection offer accepted. Preapproval reference 77')); const r = await api('POST', `/api/v1/documents/${id}/extract`);
    assert.equal(r.json.classification.best.category, 'dnsp-approval'); assert.equal((await api('GET', `/api/v1/documents/${id}/classify`)).json.best.category, 'dnsp-approval');
});

test('documents.redaction.remove', async () => {
    const pdf = textPdf('Customer: Jane Citizen\nPhone: 0400 123 456\nAddress: 4 Test St Ryde\nTotal: $9,900.00');
    const r = redactPdf(pdf, { terms: ['Jane Citizen', '0400 123 456'] }); assert.equal(r.dropped, 2);
    const after = new PdfDocument(r.buffer).extract()[0].text; assert.doesNotMatch(after, /Jane|0400/); assert.match(after, /Address: 4 Test St Ryde/); assert.match(after, /Total/);
    assert.equal(r.buffer.toString('latin1').includes('Jane'), false);
    const region = redactPdf(pdf, { regions: [{ page: 1, x: 0, y: 740, w: 600, h: 60 }] }); assert.doesNotMatch(new PdfDocument(region.buffer).extract()[0].text, /Address|Total/);
    const id = await uploadPdf('pii.pdf', pdf); const copy = await api('POST', `/api/v1/documents/${id}/redact`, { body: { terms: ['Jane Citizen'] } });
    assert.equal(copy.status, 201); assert.equal(copy.json.redaction.verification.verified, true); assert.notEqual(copy.json.document.id, id); assert.match(copy.json.document.name, /redacted/);
    const text = await api('POST', `/api/v1/documents/${copy.json.document.id}/extract`); assert.doesNotMatch(text.json.text, /Jane/); assert.match(text.json.text, /Total/);
    assert.equal((await api('GET', `/api/v1/documents/${id}/redactions`)).json.redactions.length, 1);
});

test('documents.redaction.verify', async () => {
    const pdf = textPdf('Secret word: PINEAPPLE here'); const r = redactPdf(pdf, { terms: ['PINEAPPLE'] });
    const ok = verifyRedaction(r.buffer, { terms: ['PINEAPPLE'] }); assert.equal(ok.verified, true); assert.deepEqual(ok.issues, []);
    const bad = verifyRedaction(pdf, { terms: ['PINEAPPLE'], regions: [{ page: 1, x: 0, y: 700, w: 600, h: 100 }] });
    assert.equal(bad.verified, false); assert.ok(bad.issues.some((i) => i.code === 'term-visible')); assert.ok(bad.issues.some((i) => i.code === 'text-in-region'));
    const uncompressed = buildPdf({ pages: [{ lines: [{ x: 50, y: 700, size: 12, text: 'raw PINEAPPLE' }] }], compress: false }); assert.ok(verifyRedaction(uncompressed, { terms: ['PINEAPPLE'] }).issues.some((i) => i.code === 'term-in-raw-bytes'));
    const withImage = buildPdf({ pages: [{ width: 595, height: 842, image: { jpeg: makeTestJpeg(), width: 2, height: 2, x: 100, y: 100, w: 200, h: 200 }, lines: [{ x: 120, y: 150, size: 10, text: 'label' }] }] });
    const red = redactPdf(withImage, { regions: [{ page: 1, x: 90, y: 90, w: 220, h: 220 }] }); assert.equal(red.images.length, 1);
    const v = verifyRedaction(red.buffer, { regions: [{ page: 1, x: 90, y: 90, w: 220, h: 220 }] }); assert.equal(v.verified, true); assert.ok(v.issues.some((i) => i.code === 'image-in-region' && i.severity === 'warning'));
    const id = await uploadPdf('verify.pdf', pdf); const api1 = await api('POST', `/api/v1/documents/${id}/redact/verify`, { body: { terms: ['PINEAPPLE'] } }); assert.equal(api1.json.verified, false);
});

test('documents.watermark.overlay', async () => {
    const pdf = textPdf('Page one text'); const w = watermarkPdf(pdf, { text: 'DRAFT ONLY' });
    const ex = new PdfDocument(w.buffer).extract()[0]; assert.match(ex.text, /DRAFT ONLY/); assert.match(ex.text, /Page one text/); assert.ok(ex.items.find((i) => i.text === 'DRAFT ONLY').rotated === false);
    const id = await uploadPdf('wm.pdf', pdf); const r = await api('POST', `/api/v1/documents/${id}/watermark`, { body: { text: 'CONFIDENTIAL' } });
    assert.equal(r.status, 200); assert.equal(r.headers.get('content-type'), 'application/pdf'); assert.match(new PdfDocument(r.buffer).extract()[0].text, /CONFIDENTIAL/);
    assert.equal((await api('GET', `/api/v1/documents/${id}/content`)).buffer.toString('latin1').includes('CONFIDENTIAL'), false);
});

test('documents.package.zip', async () => {
    const z = buildZip([{ name: 'a.txt', data: 'alpha' }, { name: 'dir/b.bin', data: Buffer.alloc(3000, 1), compress: false }]); const entries = listZip(z);
    assert.deepEqual(entries.map((e) => [e.name, e.size, e.method, e.crcOk]), [['a.txt', 5, 8, true], ['dir/b.bin', 3000, 0, true]]); assert.equal(entries[0].data.toString(), 'alpha');
    assert.equal(z.readUInt32LE(0), 0x04034b50);
    const ids = [await uploadPdf('one.pdf', textPdf('Document one')), await uploadPdf('two.pdf', textPdf('Document two'))];
    const r = await api('POST', '/api/v1/documents/packages', { body: { ids, name: 'job-pack', watermark: 'COPY' } });
    assert.equal(r.status, 200); assert.equal(r.headers.get('content-type'), 'application/zip'); const list = listZip(r.buffer);
    assert.deepEqual(list.map((e) => e.name), ['manifest.json', 'documents/one.pdf', `audit/${ids[0]}.json`, 'documents/two.pdf', `audit/${ids[1]}.json`]);
    const manifest = JSON.parse(list[0].data.toString()); assert.equal(manifest.documents.length, 2); assert.equal(manifest.documents[0].watermarked, true); assert.equal(r.headers.get('x-package-sha256'), manifest.sha256);
    assert.match(new PdfDocument(list[1].data).extract()[0].text, /COPY/);
});

test('documents.export.searchablePdf', async () => {
    const jpeg = makeTestJpeg({ width: 1200, height: 800 }); const scan = buildPdf({ pages: [{ width: 595, height: 842, image: { jpeg, width: 1200, height: 800, w: 595, h: 842 }, lines: [] }] });
    const id = await uploadPdf('scan.pdf', scan); await api('POST', `/api/v1/documents/${id}/extract`);
    await api('POST', `/api/v1/documents/${id}/corrections`, { body: { field: 'text', corrected: 'Commissioning sheet\nVoc string 1: 410 V\nIsc string 1: 12.9 A' } });
    const r = await api('POST', `/api/v1/documents/${id}/searchable-pdf`, { body: { store: true } }); assert.equal(r.status, 201); assert.match(r.json.document.name, /searchable\.pdf$/);
    const data = (await api('GET', `/api/v1/documents/${r.json.document.id}/content`)).buffer; const doc = new PdfDocument(data); const page = doc.extract()[0];
    assert.match(page.text, /Voc string 1: 410 V/); assert.equal(page.images.length, 1); assert.equal(page.images[0].filter, 'DCTDecode');
    assert.match(doc.pageContent(doc.pages[0]).toString('latin1'), /3 Tr/); // invisible text layer over the image
    const rep = accessibility.report(data); assert.ok(rep.checks.find((c) => c.id === 'tagged').ok); assert.ok(rep.checks.find((c) => c.id === 'alt-text').ok);
});

test('documents.accessibility.remediate', async () => {
    const untagged = buildPdf({ pages: [{ lines: [{ x: 50, y: 700, size: 12, text: 'Plain text page' }], image: { jpeg: makeTestJpeg(), width: 2, height: 2, x: 10, y: 10, w: 50, h: 50 } }], tagged: false, lang: '' });
    const before = accessibility.report(untagged); assert.ok(before.score < 70); assert.deepEqual(before.fixable.sort(), ['alt-text', 'language', 'title']); assert.ok(before.manual.some((m) => /not tagged/.test(m)));
    const id = await uploadPdf('a11y.pdf', untagged); const rep = await api('GET', `/api/v1/documents/${id}/accessibility`); assert.equal(rep.json.score, before.score);
    const fix = await api('POST', `/api/v1/documents/${id}/accessibility/remediate`, { body: { lang: 'en', title: 'Handover pack', alt: { Im0: 'Company logo' } } });
    assert.equal(fix.status, 201); assert.ok(fix.json.after.score > fix.json.before.score); assert.ok(fix.json.applied.some((a) => /alt text/.test(a))); assert.deepEqual(fix.json.after.failing, ['tagged']); assert.equal(fix.json.remaining.length, 1);
    const data = (await api('GET', `/api/v1/documents/${id}/content`)).buffer; const doc = new PdfDocument(data); assert.equal(doc.catalog.Lang.string.toString(), 'en'); assert.equal(doc.info.Title.string.toString(), 'Handover pack'); assert.equal(doc.extract()[0].images[0].alt, 'Company logo');
    const scanned = buildPdf({ pages: [{ image: { jpeg: makeTestJpeg({ width: 1000, height: 1400 }), width: 1000, height: 1400 }, lines: [] }] });
    assert.ok(accessibility.report(scanned).manual.some((m) => /image-only/.test(m)));
});
