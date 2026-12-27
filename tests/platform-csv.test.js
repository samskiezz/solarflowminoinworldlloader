'use strict';

const { tempDir } = require('./helpers');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const http = require('http');
const jwt = require('jsonwebtoken');

const SecurityService = require('../src/security/SecurityService');
const StateStore = require('../src/data/StateStore');
const config = require('../src/config');
const logger = require('../src/logger');
const { mount } = require('../src/platform/routes');
const csv = require('../src/platform/csv');

let server; let base; let handle;
const adminJwt = () => jwt.sign({ userId: 1, email: 'admin@example.test', role: 'admin' }, config.auth.jwtSecret, { issuer: config.auth.jwtIssuer, expiresIn: '1h' });
const api = async (path, { method = 'GET', body, headers = {}, raw = false } = {}) => {
    const h = { authorization: `Bearer ${adminJwt()}`, ...headers }; if (body !== undefined) h['content-type'] = 'application/json';
    const res = await fetch(`${base}/api/v1${path}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text(); let json = null; if (!raw) { try { json = text ? JSON.parse(text) : null; } catch { json = null; } }
    return { status: res.status, headers: res.headers, json, text };
};

before(async () => {
    const app = express(); const store = new StateStore(tempDir('platform-csv-')); await store.init();
    handle = mount(app, { security: new SecurityService(), store, config, logger }, { startWorkers: false }); await handle.ready;
    server = http.createServer(app); await new Promise((r) => server.listen(0, '127.0.0.1', r)); base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { await handle.stop(); server.close(); });

test('csv.parse: the pure-Node parser handles quotes, doubled quotes, embedded newlines, CRLF, BOM, blank lines and round-trips through toCsv', () => {
    const text = '﻿name,address,note\r\n"Smith, Jo","4 Test St\nSydney","She said ""hi"""\r\n\r\nLee,"",plain\n';
    const rows = csv.parseCsv(text);
    assert.deepEqual(rows, [['name', 'address', 'note'], ['Smith, Jo', '4 Test St\nSydney', 'She said "hi"'], ['Lee', '', 'plain']]);
    const { headers, records } = csv.parseRecords(text);
    assert.deepEqual(headers, ['name', 'address', 'note']); assert.equal(records[0]._row, 2); assert.equal(records[1].name, 'Lee');
    assert.deepEqual(csv.parseRecords('a,a,b\n1,2,3').headers, ['a', 'a_2', 'b']);
    assert.equal(csv.sniffDelimiter('a;b;c\n1;2;3'), ';'); assert.equal(csv.sniffDelimiter('a\tb\n1\t2'), '\t'); assert.equal(csv.sniffDelimiter('x'), ',');
    assert.deepEqual(csv.parseCsv('a;b\n"1;2";3', { delimiter: ';' }), [['a', 'b'], ['1;2', '3']]);
    const out = csv.toCsv([{ name: 'Smith, Jo', note: 'said "hi"\nbye' }], ['name', 'note']);
    assert.equal(out, 'name,note\r\n"Smith, Jo","said ""hi""\nbye"\r\n');
    assert.deepEqual(csv.parseCsv(out)[1], ['Smith, Jo', 'said "hi"\nbye']);
    assert.equal(csv.parseCsv('a,b\n' + 'x,y\n'.repeat(10), { maxRows: 3 }).length, 3);
});

test('csv.mapping: header names are matched to schema fields with transforms; preview validates every row and tallies field errors', () => {
    const headers = ['Customer Name', 'Email Address', 'System Size', 'Install Date', 'Pcode', 'Comments'];
    const s = csv.suggestMapping(headers, 'projects');
    assert.deepEqual(s.mapping.map((m) => [m.source, m.target, m.transform]), [['Customer Name', 'name', 'trim'], ['Email Address', 'customerEmail', 'trim'], ['Pcode', 'postcode', 'trim'], ['System Size', 'systemKw', 'number'], ['Install Date', 'installDate', 'dateAu']]);
    assert.deepEqual(s.unmapped, ['Comments']);
    const records = csv.parseRecords('Customer Name,Email Address,System Size,Install Date,Pcode\nJo Smith,jo@example.com,"6.6 kW",12/03/2026,2000\n,bad-email,lots,2026-13-45,20\nLee,lee@example.com,9.9,2026-04-01,3000').records;
    const p = csv.preview(records, { schema: 'projects', mapping: [...s.mapping, { target: 'status', constant: 'quoted' }] });
    assert.deepEqual(p.summary, { total: 3, valid: 2, invalid: 1, fieldErrors: { name: 1, customerEmail: 1, systemKw: 1, installDate: 1, postcode: 1 } });
    assert.deepEqual(p.rows[0].data, { name: 'Jo Smith', status: 'quoted', customerEmail: 'jo@example.com', postcode: '2000', systemKw: 6.6, installDate: '2026-03-12' });
    assert.deepEqual(p.rows[1].errors.map((e) => e.code), ['required', 'invalid_email', 'pattern', 'not_a_number', 'invalid_date']);
    assert.equal(p.rows[1].row, 3);
    assert.throws(() => csv.preview(records, { schema: 'nope', mapping: s.mapping }), (e) => e.status === 422);
    assert.throws(() => csv.preview(records, { schema: 'projects', mapping: [{ source: 'x', target: 'colour' }] }), (e) => e.status === 422);
    assert.throws(() => csv.preview(records, { schema: 'projects', mapping: [{ source: 'x', target: 'name', transform: 'explode' }] }), (e) => e.status === 422);
    assert.equal(csv.TRANSFORMS.kwFromW('6600 W'), '6.6'); assert.equal(csv.TRANSFORMS.postcode('800'), '0800'); assert.equal(csv.TRANSFORMS.dateAu('1/2/24'), '2024-02-01');
    assert.equal(csv.validateValue('systemKw', csv.SCHEMAS.projects.fields.systemKw, '5000').error, 'above_max');
    assert.equal(csv.validateValue('status', csv.SCHEMAS.projects.fields.status, 'Quoted').value, 'quoted');
});

let importId;
test('csv.import: the API previews an import, queues invalid rows for correction, refuses to commit until they are fixed or skipped, then commits', async () => {
    const text = 'Customer Name,Email,kW,Install Date,Postcode\nJo Smith,jo@example.com,6.6,12/03/2026,2000\nNo Email,,9.9,01/04/2026,3000\nBad Size,x@example.com,big,02/04/2026,3000\nLee,lee@example.com,13.2,03/04/2026,2010\n';
    const suggest = await api('/imports/suggest-mapping', { method: 'POST', body: { csv: text, schema: 'projects' } });
    assert.equal(suggest.json.mapping.length, 5);
    const created = await api('/imports', { method: 'POST', body: { csv: text, schema: 'projects', name: 'CRM export' } });
    assert.equal(created.status, 201); importId = created.json.id;
    assert.equal(created.json.status, 'previewed'); assert.deepEqual(created.json.summary, { total: 4, valid: 3, invalid: 1, fieldErrors: { systemKw: 1 } });
    assert.equal(created.json.sampleRows.length, 4); assert.equal(created.json.rows, undefined);
    const full = await api(`/imports/${importId}?rows=true`); assert.equal(full.json.rows.length, 4); assert.equal(full.json.rows[0].source['Customer Name'], 'Jo Smith');
    const queue = await api(`/imports/${importId}/queue`); assert.equal(queue.json.count, 1); assert.equal(queue.json.pending[0].row, 4); assert.equal(queue.json.pending[0].errors[0].code, 'not_a_number');
    const refused = await api(`/imports/${importId}/commit`, { method: 'POST', body: {} }); assert.equal(refused.status, 409); assert.deepEqual(refused.json.error.details.invalidRows, [4]);
    const stillBad = await api(`/imports/${importId}/rows/4`, { method: 'POST', body: { values: { systemKw: '-3' } } }); assert.equal(stillBad.json.ok, false); assert.equal(stillBad.json.errors[0].code, 'below_min');
    const fixed = await api(`/imports/${importId}/rows/4`, { method: 'POST', body: { values: { systemKw: '8.8' } } }); assert.equal(fixed.json.ok, true); assert.equal(fixed.json.data.systemKw, 8.8); assert.equal(fixed.json.summary.invalid, 0);
    const skipped = await api(`/imports/${importId}/rows/3`, { method: 'POST', body: { skip: true } }); assert.equal(skipped.json.skipped, true); assert.equal(skipped.json.summary.skipped, 1);
    assert.equal((await api(`/imports/${importId}/queue`)).json.count, 1, 'skipped rows stay visible as not-ok');
    assert.equal((await api(`/imports/${importId}/rows/99`, { method: 'POST', body: {} })).status, 404);
    const committed = await api(`/imports/${importId}/commit`, { method: 'POST', body: {} });
    assert.equal(committed.status, 200); assert.equal(committed.json.committed, 3); assert.equal(committed.json.createdIds.length, 3);
    const projects = await api('/projects'); assert.equal(projects.json.total, 3); assert.ok(projects.json.data.every((p) => p.importId === importId && p.status === 'lead'));
    assert.equal(projects.json.data.find((p) => p.name === 'Bad Size').systemKw, 8.8);
    assert.equal((await api(`/imports/${importId}/commit`, { method: 'POST', body: {} })).status, 409);
    assert.equal((await api(`/imports/${importId}/rows/4`, { method: 'POST', body: { values: {} } })).status, 409);
    assert.equal((await api('/imports')).json.length, 1);
    assert.ok(handle.services.store.find('events', (e) => e.type === 'import.completed').length === 1);
    const partial = await api('/imports', { method: 'POST', body: { csv: 'name,email\nA,a@example.com\n,b@example.com', schema: 'contacts' } });
    const part = await api(`/imports/${partial.json.id}/commit`, { method: 'POST', body: { allowPartial: true } }); assert.equal(part.json.committed, 1, JSON.stringify(partial.json) + JSON.stringify(part.json)); assert.equal(part.json.skippedInvalid, 1);
    assert.equal((await api('/imports', { method: 'POST', body: { csv: '', schema: 'projects' } })).status, 422);
});

test('csv.export: schema selection and field subsets produce CSV or JSON downloads', async () => {
    const all = await api('/exports/projects', { raw: true });
    assert.equal(all.status, 200); assert.match(all.headers.get('content-type'), /^text\/csv/); assert.equal(all.headers.get('x-export-count'), '3'); assert.match(all.headers.get('content-disposition'), /projects\.csv/);
    assert.equal(all.text.split('\r\n')[0], Object.keys(csv.SCHEMAS.projects.fields).join(','));
    const subset = await api('/exports/projects?fields=name,systemKw&format=csv', { raw: true });
    const lines = subset.text.trim().split('\r\n'); assert.equal(lines[0], 'name,systemKw'); assert.equal(lines.length, 4); assert.ok(lines.includes('Lee,13.2'));
    const json = await api('/exports/projects?fields=name,postcode&format=json'); assert.deepEqual(json.json.fields, ['name', 'postcode']); assert.equal(json.json.rows.length, 3); assert.equal(json.json.rows[0].systemKw, undefined);
    const contacts = await api('/exports/contacts?format=json'); assert.equal(contacts.json.rows.length, 1); assert.equal(contacts.json.rows[0].email, 'a@example.com');
    assert.equal((await api('/exports/projects?fields=name,colour')).status, 422);
    assert.equal((await api('/exports/nothing')).status, 404);
    const schemas = await api('/imports/schemas'); assert.ok(schemas.json.schemas.projects.fields.status.values.includes('installed')); assert.ok(schemas.json.transforms.includes('dateAu'));
    const direct = csv.exportRecords([{ a: 1, b: 'x' }, { a: 2 }]); assert.equal(direct.body, 'a,b\r\n1,x\r\n2,\r\n');
});
