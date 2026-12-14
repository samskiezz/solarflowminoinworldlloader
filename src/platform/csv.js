/**
 * CSV import/export (845–848): a pure-Node RFC 4180 parser (quoted fields,
 * embedded newlines, doubled quotes), field mapping with transforms, a
 * validation preview, an error-correction queue for rejected rows and
 * export with a selectable schema.
 */
'use strict';

const crypto = require('crypto');
const { ApiError } = require('./errors');

// ------------------------------------------------------------------ parsing

/** Parse CSV text into rows of strings. Handles \r\n, quoted fields with newlines and "" escapes. */
function parseCsv(text, { delimiter = ',', maxRows = 100000 } = {}) {
    const rows = []; let row = []; let field = ''; let quoted = false; let i = 0;
    const src = String(text || '').replace(/^\uFEFF/, '');
    while (i < src.length) {
        const ch = src[i];
        if (quoted) {
            if (ch === '"') { if (src[i + 1] === '"') { field += '"'; i += 2; continue; } quoted = false; i++; continue; }
            field += ch; i++; continue;
        }
        if (ch === '"' && field === '') { quoted = true; i++; continue; }
        if (ch === delimiter) { row.push(field); field = ''; i++; continue; }
        if (ch === '\r') { i++; continue; }
        if (ch === '\n') { row.push(field); rows.push(row); row = []; field = ''; i++; if (rows.length >= maxRows) break; continue; }
        field += ch; i++;
    }
    if (field !== '' || row.length) { row.push(field); rows.push(row); }
    return rows.filter((r) => !(r.length === 1 && r[0] === ''));
}

/** Parse with a header row: `{ headers, records: [{...}], rowCount }`. Duplicate headers get a numeric suffix. */
function parseRecords(text, opts = {}) {
    const rows = parseCsv(text, opts);
    if (!rows.length) return { headers: [], records: [] };
    const seen = {}; const headers = rows[0].map((h) => { const base = h.trim() || 'column'; seen[base] = (seen[base] || 0) + 1; return seen[base] > 1 ? `${base}_${seen[base]}` : base; });
    const records = rows.slice(1).map((r, index) => { const o = { _row: index + 2 }; headers.forEach((h, j) => { o[h] = r[j] === undefined ? '' : r[j]; }); return o; });
    return { headers, records };
}

/** Detect the delimiter from the header line. */
function sniffDelimiter(text) { const line = String(text || '').split(/\r?\n/)[0] || ''; const counts = [',', ';', '\t', '|'].map((d) => [d, (line.match(new RegExp(`\\${d}`, 'g')) || []).length]); return counts.sort((a, b) => b[1] - a[1])[0][1] ? counts.sort((a, b) => b[1] - a[1])[0][0] : ','; }

const escapeCell = (v) => { const s = v == null ? '' : String(v); return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
function toCsv(records, columns = null) { const cols = columns || [...new Set(records.flatMap((r) => Object.keys(r)))]; return [cols.map(escapeCell).join(','), ...records.map((r) => cols.map((c) => escapeCell(r[c])).join(','))].join('\r\n') + '\r\n'; }

// ------------------------------------------------------------------ schemas

/** Target schemas: what an import maps onto / an export selects from. */
const SCHEMAS = {
    projects: { label: 'Projects', fields: { id: { type: 'string', description: 'Platform id' }, name: { type: 'string', required: true }, status: { type: 'enum', values: ['lead', 'quoted', 'approved', 'installed', 'commissioned', 'cancelled'], default: 'lead' }, customerEmail: { type: 'email' }, address: { type: 'string' }, postcode: { type: 'string', pattern: /^\d{4}$/ }, systemKw: { type: 'number', min: 0, max: 1000 }, batteryKwh: { type: 'number', min: 0, max: 10000 }, installDate: { type: 'date' }, createdAt: { type: 'string' } } },
    contacts: { label: 'Contacts', fields: { name: { type: 'string', required: true }, email: { type: 'email', required: true }, phone: { type: 'string' }, source: { type: 'string' } } },
    telemetry: { label: 'Telemetry readings', fields: { device: { type: 'string', required: true }, at: { type: 'date', required: true }, powerW: { type: 'number' }, energyWh: { type: 'number', min: 0 }, voltage: { type: 'number', min: 0, max: 1000 } } }
};

const TRANSFORMS = {
    trim: (v) => String(v).trim(), upper: (v) => String(v).toUpperCase(), lower: (v) => String(v).toLowerCase(),
    // Strip units/thousands separators ("6.6 kW", "1,200") but leave non-numeric text alone so validation reports it.
    number: (v) => { const s = String(v).replace(/[^0-9.eE-]/g, ''); return /\d/.test(s) ? s : String(v).trim(); }, kwFromW: (v) => String(Number(String(v).replace(/[^0-9.-]/g, '')) / 1000),
    dateAu: (v) => { const m = String(v).trim().match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})$/); return m ? `${m[3].length === 2 ? `20${m[3]}` : m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}` : String(v); },
    postcode: (v) => String(v).replace(/\D/g, '').padStart(4, '0').slice(-4)
};

/** Suggest a mapping from source headers to a schema's fields by normalised name similarity. */
function suggestMapping(headers, schemaName) {
    const schema = SCHEMAS[schemaName]; if (!schema) throw ApiError.validation({ schema: `Unknown schema; known: ${Object.keys(SCHEMAS).join(', ')}` });
    const norm = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, '');
    const aliases = { customerEmail: ['email', 'customeremail', 'emailaddress'], systemKw: ['systemkw', 'kw', 'systemsize', 'pvkw', 'size'], batteryKwh: ['batterykwh', 'battery', 'storage'], installDate: ['installdate', 'installed', 'date'], postcode: ['postcode', 'zip', 'pcode'], address: ['address', 'siteaddress', 'street'], name: ['name', 'project', 'customer', 'customername', 'fullname'], phone: ['phone', 'mobile', 'tel'], powerW: ['power', 'powerw', 'w'], energyWh: ['energy', 'energywh', 'wh'], device: ['device', 'serial', 'deviceid'], at: ['at', 'time', 'timestamp', 'datetime'] };
    const mapping = []; const used = new Set();
    for (const [field, def] of Object.entries(schema.fields)) {
        const candidates = [norm(field), ...(aliases[field] || [])];
        const header = headers.find((h) => !used.has(h) && candidates.includes(norm(h)));
        if (header) { used.add(header); mapping.push({ source: header, target: field, transform: def.type === 'date' ? 'dateAu' : def.type === 'number' ? 'number' : 'trim' }); }
    }
    return { schema: schemaName, mapping, unmapped: headers.filter((h) => !used.has(h)) };
}

function validateValue(field, def, raw) {
    const v = raw == null ? '' : String(raw).trim();
    if (v === '') { if (def.required) return { error: 'required', message: `${field} is required` }; return { value: def.default !== undefined ? def.default : null }; }
    switch (def.type) {
        case 'number': { const n = Number(v); if (!Number.isFinite(n)) return { error: 'not_a_number', message: `${field} must be a number (got "${v}")` }; if (def.min != null && n < def.min) return { error: 'below_min', message: `${field} must be at least ${def.min}` }; if (def.max != null && n > def.max) return { error: 'above_max', message: `${field} must be at most ${def.max}` }; return { value: n }; }
        case 'email': return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) ? { value: v.toLowerCase() } : { error: 'invalid_email', message: `${field} must be an email address (got "${v}")` };
        case 'date': { const m = v.match(/^(\d{4})-(\d{2})-(\d{2})(T.*)?$/); const d = m && new Date(v); return m && d && !Number.isNaN(d.getTime()) ? { value: v } : { error: 'invalid_date', message: `${field} must be an ISO date (YYYY-MM-DD), got "${v}"` }; }
        case 'enum': return def.values.includes(v) ? { value: v } : (def.values.includes(v.toLowerCase()) ? { value: v.toLowerCase() } : { error: 'invalid_enum', message: `${field} must be one of ${def.values.join(', ')} (got "${v}")` });
        default: if (def.pattern && !def.pattern.test(v)) return { error: 'pattern', message: `${field} has an invalid format (got "${v}")` }; return { value: v };
    }
}

/** Apply a mapping to parsed records and validate each against the schema: `{ rows: [{ row, ok, data, errors }], summary }`. */
function preview(records, { schema: schemaName, mapping }) {
    const schema = SCHEMAS[schemaName]; if (!schema) throw ApiError.validation({ schema: `Unknown schema; known: ${Object.keys(SCHEMAS).join(', ')}` });
    if (!Array.isArray(mapping) || !mapping.length) throw ApiError.validation({ mapping: 'A non-empty mapping is required' });
    const badTargets = mapping.filter((m) => !schema.fields[m.target]).map((m) => m.target); if (badTargets.length) throw ApiError.validation({ mapping: `Unknown target fields: ${badTargets.join(', ')}` });
    const badTransforms = mapping.filter((m) => m.transform && !TRANSFORMS[m.transform]).map((m) => m.transform); if (badTransforms.length) throw ApiError.validation({ mapping: `Unknown transforms: ${badTransforms.join(', ')}` });
    const rows = records.map((rec, i) => {
        const data = {}; const errors = [];
        const mapped = {}; for (const m of mapping) { let v = m.constant !== undefined ? m.constant : rec[m.source]; if (m.transform && v != null && v !== '') v = TRANSFORMS[m.transform](v); mapped[m.target] = v; }
        for (const [field, def] of Object.entries(schema.fields)) { const r = validateValue(field, def, mapped[field]); if (r.error) errors.push({ field, code: r.error, message: r.message, value: mapped[field] ?? null }); else if (r.value !== null || def.required) data[field] = r.value; }
        return { row: rec._row || i + 2, ok: !errors.length, data, errors };
    });
    const fieldErrors = {}; for (const r of rows) for (const e of r.errors) fieldErrors[e.field] = (fieldErrors[e.field] || 0) + 1;
    return { schema: schemaName, rows, summary: { total: rows.length, valid: rows.filter((r) => r.ok).length, invalid: rows.filter((r) => !r.ok).length, fieldErrors } };
}

// ----------------------------------------------------------- import service

class ImportService {
    constructor(store, { now = () => Date.now() } = {}) { this.store = store; this.now = now; }

    /** Parse + preview and store the import so the invalid rows can be corrected before committing. */
    createImport({ csv, schema, mapping = null, name = '', namespace = 'live', principal = null }) {
        if (typeof csv !== 'string' || !csv.trim()) throw ApiError.validation({ csv: 'CSV text is required' });
        const delimiter = sniffDelimiter(csv);
        const { headers, records } = parseRecords(csv, { delimiter });
        if (!headers.length) throw ApiError.validation({ csv: 'No header row found' });
        const map = mapping || suggestMapping(headers, schema).mapping;
        const result = preview(records, { schema, mapping: map });
        const row = this.store.insert('imports', { id: `imp_${crypto.randomBytes(6).toString('hex')}`, name: name || `${schema} import`, schema, mapping: map, headers, delimiter, namespace, principal, status: 'previewed', createdAt: new Date(this.now()).toISOString(), summary: result.summary, rows: result.rows.map((r) => ({ ...r, source: Object.fromEntries(headers.map((h) => [h, records[r.row - 2] ? records[r.row - 2][h] : ''])), corrected: false })), committedAt: null, committed: 0 });
        return this.publicImport(row);
    }

    publicImport(imp, { rows = false } = {}) { const { rows: r, ...rest } = imp; return rows ? { ...rest, rows: r } : { ...rest, sampleRows: r.slice(0, 5) }; }
    get(id, opts) { const imp = this.store.get('imports', id); if (!imp) throw ApiError.notFound('Import'); return this.publicImport(imp, opts); }
    list({ namespace = null } = {}) { return this.store.col('imports').filter((i) => !namespace || i.namespace === namespace).map((i) => this.publicImport(i)); }

    /** Error-correction queue: the invalid rows with their errors, oldest first. */
    queue(id) { const imp = this.store.get('imports', id); if (!imp) throw ApiError.notFound('Import'); return { importId: id, pending: imp.rows.filter((r) => !r.ok).map(({ row, errors, source, data }) => ({ row, errors, source, data })), count: imp.rows.filter((r) => !r.ok).length }; }

    /** Correct one row: patch mapped field values, re-validate, and (optionally) skip it. */
    correct(id, rowNumber, { values = {}, skip = false }) {
        const imp = this.store.get('imports', id); if (!imp) throw ApiError.notFound('Import');
        if (imp.status === 'committed') throw ApiError.conflict('Import already committed');
        const r = imp.rows.find((x) => x.row === Number(rowNumber)); if (!r) throw ApiError.notFound(`Row ${rowNumber}`);
        if (skip) { r.ok = false; r.skipped = true; r.errors = []; }
        else {
            const schema = SCHEMAS[imp.schema]; const merged = { ...r.data, ...values }; const errors = []; const data = {};
            for (const [field, def] of Object.entries(schema.fields)) { const v = validateValue(field, def, merged[field]); if (v.error) errors.push({ field, code: v.error, message: v.message, value: merged[field] ?? null }); else if (v.value !== null || def.required) data[field] = v.value; }
            Object.assign(r, { ok: !errors.length, data, errors, corrected: true, skipped: false });
        }
        imp.summary = { ...imp.summary, valid: imp.rows.filter((x) => x.ok).length, invalid: imp.rows.filter((x) => !x.ok && !x.skipped).length, skipped: imp.rows.filter((x) => x.skipped).length };
        this.store.save();
        return { row: r.row, ok: r.ok, errors: r.errors, data: r.data, skipped: Boolean(r.skipped), summary: imp.summary };
    }

    /** Commit valid rows through `sink(data)`; refuses while uncorrected errors remain unless `allowPartial`. */
    async commit(id, sink, { allowPartial = false } = {}) {
        const imp = this.store.get('imports', id); if (!imp) throw ApiError.notFound('Import');
        if (imp.status === 'committed') throw ApiError.conflict('Import already committed');
        const invalid = imp.rows.filter((r) => !r.ok && !r.skipped);
        if (invalid.length && !allowPartial) throw ApiError.conflict(`${invalid.length} rows still have errors; correct or skip them, or commit with allowPartial`, { invalidRows: invalid.map((r) => r.row) });
        let committed = 0; const ids = [];
        for (const r of imp.rows.filter((x) => x.ok)) { const out = await sink(r.data, r); if (out && out.id) ids.push(out.id); committed++; }
        this.store.update('imports', id, { status: 'committed', committedAt: new Date(this.now()).toISOString(), committed, createdIds: ids, summary: { ...imp.summary, skippedInvalid: allowPartial ? invalid.length : 0 } });
        return { id, committed, skippedInvalid: allowPartial ? invalid.length : 0, createdIds: ids };
    }
}

/** Export with schema selection: pick a schema (or explicit field list) and render CSV or JSON. */
function exportRecords(records, { schema = null, fields = null, format = 'csv' } = {}) {
    let columns;
    if (fields && fields.length) columns = fields;
    else if (schema) { if (!SCHEMAS[schema]) throw ApiError.validation({ schema: `Unknown schema; known: ${Object.keys(SCHEMAS).join(', ')}` }); columns = Object.keys(SCHEMAS[schema].fields); }
    else columns = [...new Set(records.flatMap((r) => Object.keys(r)))];
    const rows = records.map((r) => Object.fromEntries(columns.map((c) => [c, r[c] === undefined ? '' : r[c]])));
    if (format === 'json') return { contentType: 'application/json', body: JSON.stringify({ schema, fields: columns, rows }), columns, count: rows.length };
    return { contentType: 'text/csv; charset=utf-8', body: toCsv(rows, columns), columns, count: rows.length };
}

function schemaCatalogue() { return Object.fromEntries(Object.entries(SCHEMAS).map(([k, s]) => [k, { label: s.label, fields: Object.fromEntries(Object.entries(s.fields).map(([f, d]) => [f, { type: d.type, required: Boolean(d.required), values: d.values || undefined, min: d.min, max: d.max }])) }])); }

module.exports = { parseCsv, parseRecords, sniffDelimiter, toCsv, SCHEMAS, TRANSFORMS, suggestMapping, preview, validateValue, ImportService, exportRecords, schemaCatalogue };
