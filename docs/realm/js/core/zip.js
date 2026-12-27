/**
 * A minimal ZIP writer and reader (stored entries, CRC-32, central
 * directory) plus a spreadsheet builder that writes a real .xlsx (Office
 * Open XML: content types, relationships, workbook, inline-string sheets).
 * No dependencies; works in the browser and in Node.
 */
const CRC_TABLE = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
export function crc32(bytes) { let c = 0xffffffff; for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
const enc = new TextEncoder(); const dec = new TextDecoder();
export function toBytes(data) { return data instanceof Uint8Array ? data : enc.encode(String(data)); }
function dosTime(d) { return { time: ((d.getUTCHours() << 11) | (d.getUTCMinutes() << 5) | (d.getUTCSeconds() >> 1)) & 0xffff, date: (((d.getUTCFullYear() - 1980) << 9) | ((d.getUTCMonth() + 1) << 5) | d.getUTCDate()) & 0xffff }; }
function concat(parts) { const n = parts.reduce((a, p) => a + p.length, 0); const out = new Uint8Array(n); let o = 0; for (const p of parts) { out.set(p, o); o += p.length; } return out; }
function u16(v) { return new Uint8Array([v & 0xff, (v >>> 8) & 0xff]); }
function u32(v) { return new Uint8Array([v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff]); }

/** entries = [{ name, data: string | Uint8Array }] → Uint8Array of a stored (uncompressed) zip. */
export function createZip(entries, { date = new Date(Date.UTC(2026, 0, 1)) } = {}) {
    const { time, date: dd } = dosTime(date); const locals = []; const centrals = []; let offset = 0;
    for (const e of entries) {
        const name = enc.encode(e.name); const data = toBytes(e.data); const crc = crc32(data);
        const local = concat([u32(0x04034b50), u16(20), u16(0x0800), u16(0), u16(time), u16(dd), u32(crc), u32(data.length), u32(data.length), u16(name.length), u16(0), name, data]);
        centrals.push(concat([u32(0x02014b50), u16(20), u16(20), u16(0x0800), u16(0), u16(time), u16(dd), u32(crc), u32(data.length), u32(data.length), u16(name.length), u16(0), u16(0), u16(0), u16(0), u32(0), u32(offset), name]));
        locals.push(local); offset += local.length;
    }
    const cd = concat(centrals);
    const end = concat([u32(0x06054b50), u16(0), u16(0), u16(entries.length), u16(entries.length), u32(cd.length), u32(offset), u16(0)]);
    return concat([...locals, cd, end]);
}
/** Read a stored zip back: [{ name, data, crcOk }]. Deflated entries are reported with data = null. */
export function readZip(bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength); let eocd = -1;
    for (let i = bytes.length - 22; i >= 0; i--) if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    if (eocd < 0) throw new Error('not a zip: no end-of-central-directory');
    const count = view.getUint16(eocd + 10, true); let p = view.getUint32(eocd + 16, true); const out = [];
    for (let i = 0; i < count; i++) {
        if (view.getUint32(p, true) !== 0x02014b50) throw new Error('bad central directory');
        const method = view.getUint16(p + 10, true); const crc = view.getUint32(p + 16, true); const size = view.getUint32(p + 20, true); const nameLen = view.getUint16(p + 28, true); const extraLen = view.getUint16(p + 30, true); const commentLen = view.getUint16(p + 32, true); const local = view.getUint32(p + 42, true);
        const name = dec.decode(bytes.subarray(p + 46, p + 46 + nameLen));
        const lNameLen = view.getUint16(local + 26, true); const lExtraLen = view.getUint16(local + 28, true); const start = local + 30 + lNameLen + lExtraLen;
        const data = method === 0 ? bytes.subarray(start, start + size) : null;
        out.push({ name, size, method, data, crcOk: data ? crc32(data) === crc : null });
        p += 46 + nameLen + extraLen + commentLen;
    }
    return out;
}

/* ---------- xlsx ---------- */
const xml = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
export function cellRef(col, row) { let s = ''; let c = col + 1; while (c > 0) { const m = (c - 1) % 26; s = String.fromCharCode(65 + m) + s; c = Math.floor((c - 1) / 26); } return `${s}${row + 1}`; }
function sheetXml(rows) {
    const body = rows.map((r, ri) => `<row r="${ri + 1}">${r.map((v, ci) => { if (v === null || v === undefined || v === '') return ''; const ref = cellRef(ci, ri); if (typeof v === 'number' && Number.isFinite(v)) return `<c r="${ref}"><v>${v}</v></c>`; if (typeof v === 'boolean') return `<c r="${ref}" t="b"><v>${v ? 1 : 0}</v></c>`; return `<c r="${ref}" t="inlineStr"><is><t>${xml(v)}</t></is></c>`; }).join('')}</row>`).join('');
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${body}</sheetData></worksheet>`;
}
/** sheets = [{ name, rows: [[cell, …], …] }] → Uint8Array of a workbook Excel and LibreOffice open. */
export function createXlsx(sheets) {
    const safe = (n, i) => String(n || `Sheet${i + 1}`).replace(/[\\/?*[\]:]/g, ' ').slice(0, 31);
    const entries = [
        { name: '[Content_Types].xml', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>${sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')}</Types>` },
        { name: '_rels/.rels', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>` },
        { name: 'xl/workbook.xml', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${sheets.map((s, i) => `<sheet name="${xml(safe(s.name, i))}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>` },
        { name: 'xl/_rels/workbook.xml.rels', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}</Relationships>` },
        ...sheets.map((s, i) => ({ name: `xl/worksheets/sheet${i + 1}.xml`, data: sheetXml(s.rows || []) }))
    ];
    return createZip(entries);
}

export const FEATURES = [
    { id: 'core.zip.crc', title: 'CRC-32 matches the reference values', test: () => crc32(enc.encode('123456789')) === 0xcbf43926 && crc32(new Uint8Array(0)) === 0 && crc32(enc.encode('The quick brown fox jumps over the lazy dog')) === 0x414fa339 },
    { id: 'core.zip.roundTrip', title: 'A stored zip round-trips through the reader with correct names, sizes and CRCs', test: () => { const z = createZip([{ name: 'a.txt', data: 'hello' }, { name: 'dir/b.bin', data: new Uint8Array([1, 2, 3, 250]) }]); const r = readZip(z); return z[0] === 0x50 && z[1] === 0x4b && r.length === 2 && r[0].name === 'a.txt' && dec.decode(r[0].data) === 'hello' && r[1].name === 'dir/b.bin' && r[1].size === 4 && r.every((e) => e.crcOk && e.method === 0); } },
    { id: 'core.zip.xlsx', title: 'The xlsx builder writes the OOXML parts with numbers, booleans and inline strings in the right cells', test: () => { const x = createXlsx([{ name: 'Funnel', rows: [['Stage', 'Jobs', 'Share'], ['lead', 3, 0.5], ['design & "quote"', 1, true]] }, { name: 'Second/Sheet', rows: [['x']] }]); const parts = readZip(x); const names = parts.map((p) => p.name); const sheet = dec.decode(parts.find((p) => p.name === 'xl/worksheets/sheet1.xml').data); const wb = dec.decode(parts.find((p) => p.name === 'xl/workbook.xml').data); return names.includes('[Content_Types].xml') && names.includes('_rels/.rels') && names.includes('xl/worksheets/sheet2.xml') && /<c r="B2"><v>3<\/v><\/c>/.test(sheet) && /<c r="A3" t="inlineStr"><is><t>design &amp; &quot;quote&quot;<\/t>/.test(sheet) && /<c r="C3" t="b"><v>1<\/v>/.test(sheet) && /name="Second Sheet"/.test(wb) && cellRef(26, 0) === 'AA1' && parts.every((p) => p.crcOk); } }
];
