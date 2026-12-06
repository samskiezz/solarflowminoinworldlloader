/**
 * A minimal PDF writer (no dependencies, browser and Node): pages of
 * Helvetica text, lines and filled rectangles, a correct cross-reference
 * table, Latin-1 text with escaping, and a report helper that paginates
 * headings, paragraphs and tables. Enough for a real downloadable report.
 */
export const PAGE = { a4: [595.28, 841.89], letter: [612, 792] };

function latin1(text) { return String(text ?? '').replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/–|—/g, '-').replace(/≤/g, '<=').replace(/≥/g, '>=').replace(/Ω/g, 'Ohm').replace(/²/g, '2').replace(/[^\x20-\x7e\xa0-\xff]/g, '?'); }
function esc(text) { return latin1(text).replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)'); }
const num = (n) => (Math.round(n * 100) / 100).toString();
/** Approximate Helvetica width of a string at a size (average glyph 0.5 em; narrow and wide glyphs adjusted). */
export function textWidth(text, size = 10) { let w = 0; for (const c of latin1(text)) w += /[ijlft.,:;'|!I]/.test(c) ? 0.28 : /[mwMW@]/.test(c) ? 0.83 : /[A-Z]/.test(c) ? 0.68 : 0.52; return w * size; }

export class PdfDocument {
    constructor({ title = 'Report', author = 'SolarFlow Realm', size = 'a4', margin = 48, creationDate = new Date(0) } = {}) { this.title = title; this.author = author; [this.width, this.height] = PAGE[size] || PAGE.a4; this.margin = margin; this.pages = []; this.creationDate = creationDate; this.addPage(); }
    addPage() { this.page = { ops: [] }; this.pages.push(this.page); this.y = this.height - this.margin; return this; }
    /** Text at (x, y) in points from the bottom-left corner. */
    text(x, y, str, { size = 10, bold = false, colour = [0, 0, 0] } = {}) { this.page.ops.push(`BT /${bold ? 'F2' : 'F1'} ${num(size)} Tf ${num(colour[0])} ${num(colour[1])} ${num(colour[2])} rg ${num(x)} ${num(y)} Td (${esc(str)}) Tj ET`); return this; }
    line(x1, y1, x2, y2, { width = 0.5, colour = [0.6, 0.6, 0.6] } = {}) { this.page.ops.push(`${num(width)} w ${num(colour[0])} ${num(colour[1])} ${num(colour[2])} RG ${num(x1)} ${num(y1)} m ${num(x2)} ${num(y2)} l S`); return this; }
    rect(x, y, w, h, { fill = [0.93, 0.93, 0.93] } = {}) { this.page.ops.push(`${num(fill[0])} ${num(fill[1])} ${num(fill[2])} rg ${num(x)} ${num(y)} ${num(w)} ${num(h)} re f`); return this; }
    /* ---- flowing layout helpers (top-down cursor) ---- */
    ensure(height) { if (this.y - height < this.margin) this.addPage(); return this; }
    heading(str, size = 16) { this.ensure(size * 2); this.y -= size * 1.4; this.text(this.margin, this.y, str, { size, bold: true }); this.y -= size * 0.6; return this; }
    paragraph(str, { size = 10, lineHeight = 1.4 } = {}) { const maxW = this.width - this.margin * 2; const words = latin1(str).split(/\s+/); let line = ''; const lines = []; for (const w of words) { const test = line ? `${line} ${w}` : w; if (textWidth(test, size) > maxW && line) { lines.push(line); line = w; } else line = test; } if (line) lines.push(line); for (const l of lines) { this.ensure(size * lineHeight); this.y -= size * lineHeight; this.text(this.margin, this.y, l, { size }); } this.y -= size * 0.5; return this; }
    /** A table with a shaded header row; columns share the width in proportion to `widths` (or evenly). Long cells are truncated with an ellipsis. */
    table(columns, rows, { size = 9, widths = null } = {}) {
        const total = this.width - this.margin * 2; const ws = widths || columns.map(() => 1); const sum = ws.reduce((a, b) => a + b, 0); const colW = ws.map((w) => (w / sum) * total); const rowH = size * 1.8;
        const drawRow = (cells, header) => { this.ensure(rowH * 2); this.y -= rowH; if (header) this.rect(this.margin, this.y - size * 0.5, total, rowH); let x = this.margin + 3; cells.forEach((c, i) => { let s = latin1(c); while (s.length > 1 && textWidth(s, size) > colW[i] - 6) s = `${s.slice(0, -2)}…`.replace('…', '.'); this.text(x, this.y, s, { size, bold: header }); x += colW[i]; }); this.line(this.margin, this.y - size * 0.5, this.margin + total, this.y - size * 0.5); };
        drawRow(columns, true); for (const r of rows) drawRow(r.map((v) => (v === null || v === undefined ? '' : String(v))), false); this.y -= size; return this;
    }
    /** Serialise to a byte string (one char per byte) – wrap in a Blob or Buffer.from(str, 'latin1'). */
    build() {
        const objects = []; const add = (body) => { objects.push(body); return objects.length; };
        const fontN = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>'); const boldN = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');
        const pagesN = objects.length + 1 + this.pages.length * 2; const pageIds = [];
        for (const p of this.pages) { const stream = p.ops.join('\n'); const contentN = add(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`); const pageN = add(`<< /Type /Page /Parent ${pagesN} 0 R /MediaBox [0 0 ${num(this.width)} ${num(this.height)}] /Resources << /Font << /F1 ${fontN} 0 R /F2 ${boldN} 0 R >> >> /Contents ${contentN} 0 R >>`); pageIds.push(pageN); }
        add(`<< /Type /Pages /Kids [${pageIds.map((n) => `${n} 0 R`).join(' ')}] /Count ${pageIds.length} >>`);
        const catalogN = add(`<< /Type /Catalog /Pages ${pagesN} 0 R >>`);
        const d = this.creationDate; const infoN = add(`<< /Title (${esc(this.title)}) /Author (${esc(this.author)}) /Producer (SolarFlow Realm pdf.js) /CreationDate (D:${d.toISOString().replace(/[-:T]/g, '').slice(0, 14)}Z) >>`);
        let out = '%PDF-1.4\n%\xe2\xe3\xcf\xd3\n'; const offsets = [];
        objects.forEach((body, i) => { offsets.push(out.length); out += `${i + 1} 0 obj\n${body}\nendobj\n`; });
        const xref = out.length;
        out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
        out += `trailer\n<< /Size ${objects.length + 1} /Root ${catalogN} 0 R /Info ${infoN} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
        return out;
    }
    toBytes() { const s = this.build(); const b = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i) & 0xff; return b; }
}

/** Build a report PDF from { title, subtitle, sections: [{ heading, paragraphs: [], table: { columns, rows } }] }. */
export function reportPdf(spec, opts = {}) {
    const doc = new PdfDocument({ title: spec.title, ...opts });
    doc.heading(spec.title, 18); if (spec.subtitle) doc.paragraph(spec.subtitle, { size: 10 });
    for (const s of spec.sections || []) { if (s.heading) doc.heading(s.heading, 13); for (const p of s.paragraphs || []) doc.paragraph(p); if (s.table && s.table.columns) doc.table(s.table.columns, s.table.rows || [], { widths: s.table.widths || null }); }
    return doc;
}

/** Parse a built PDF's xref table and check that every offset points at its object – the self-test for structural validity. */
export function verifyPdf(str) {
    if (!str.startsWith('%PDF-1.4')) return { ok: false, reason: 'missing header' };
    const sx = str.lastIndexOf('startxref'); const xrefAt = Number(str.slice(sx + 9).trim().split(/\s/)[0]);
    if (str.slice(xrefAt, xrefAt + 4) !== 'xref') return { ok: false, reason: 'startxref does not point at xref' };
    const lines = str.slice(xrefAt).split('\n'); const count = Number(lines[1].split(' ')[1]); let bad = 0;
    for (let i = 1; i < count; i++) { const off = Number(lines[2 + i].slice(0, 10)); if (!str.slice(off).startsWith(`${i} 0 obj`)) bad++; }
    const pages = (str.match(/\/Type \/Page\b/g) || []).length;
    return { ok: bad === 0 && pages > 0, objects: count - 1, badOffsets: bad, pages };
}

export const FEATURES = [
    { id: 'core.pdf.structure', title: 'The PDF writer emits a valid 1.4 file: header, objects, pages, fonts, correct xref offsets and trailer', test: () => { const d = new PdfDocument({ title: 'Test (1)' }); d.text(50, 700, 'Hello (world) \\ 600 mm ≤ 1 MΩ', { size: 12 }); d.line(50, 690, 300, 690); d.rect(50, 600, 100, 20); d.addPage(); d.text(50, 700, 'Page two'); const s = d.build(); const v = verifyPdf(s); return v.ok && v.pages === 2 && v.objects === 9 && /\\\(world\\\)/.test(s) && /Title \(Test \\\(1\\\)\)/.test(s) && /1 MOhm/.test(s) && d.toBytes().length === s.length && /%%EOF\n$/.test(s); } },
    { id: 'core.pdf.report', title: 'Report helper paginates headings, wrapped paragraphs and tables across pages', test: () => { const rows = Array.from({ length: 80 }, (_, i) => [`JOB-${i}`, 'Customer with a rather long name that will be truncated', i * 1.5, i % 2 ? 'install' : 'design']); const d = reportPdf({ title: 'Project funnel', subtitle: 'Generated for the test', sections: [{ heading: 'Summary', paragraphs: ['A '.repeat(300)] }, { heading: 'Rows', table: { columns: ['Job', 'Customer', 'kW', 'Stage'], rows, widths: [1, 3, 1, 1] } }] }); const s = d.build(); const v = verifyPdf(s); return v.ok && v.pages >= 3 && d.pages.every((p) => p.ops.length > 0) && textWidth('iii', 10) < textWidth('WWW', 10); } }
];
