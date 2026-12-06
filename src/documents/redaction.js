/**
 * Redaction, redaction verification and watermarking for PDFs
 * (programme items 328, 329, 330).
 *
 * Redaction really removes text: the page's content stream is rewritten
 * without the text-showing operators that fall inside a region or match a
 * term, then opaque boxes are drawn over the area. Because the file is
 * rebuilt from scratch the old content stream object is gone, not merely
 * covered. Verification re-parses the result and proves the terms and the
 * region text are absent (and flags images that overlap a region, which a
 * pure text redaction cannot clean).
 */
'use strict';

const zlib = require('zlib');
const { PdfDocument, serialiseDict, patchDictText, pdfString, latin1, linesFromItems, parseValue } = require('./pdf');

const num = (v) => String(Math.round(v * 100) / 100);
const inside = (it, r) => it.x + (it.width || 0) >= r.x && it.x <= r.x + r.w && it.y + (it.size || 0) >= r.y && it.y <= r.y + r.h;

/** Character ranges of `terms` inside a line, mapped back to the items that make up those characters. */
function itemsMatchingTerms(lines, terms) {
    const hits = new Set(); const lower = terms.map((t) => String(t).toLowerCase()).filter(Boolean);
    for (const line of lines) {
        // Rebuild the line text with per-item offsets using the same joining rule as linesFromItems.
        let text = ''; const ranges = []; let cursor = null;
        for (const it of line.items) {
            if (cursor !== null && it.x - cursor > Math.max(1.5, it.size * 0.25) && !text.endsWith(' ') && !it.text.startsWith(' ')) text += ' ';
            ranges.push({ it, start: text.length, end: text.length + it.text.length }); text += it.text; cursor = it.x + (it.width || it.text.length * it.size * 0.5);
        }
        const hay = text.toLowerCase();
        for (const term of lower) { let idx = hay.indexOf(term); while (idx >= 0) { for (const r of ranges) if (r.end > idx && r.start < idx + term.length) hits.add(r.it); idx = hay.indexOf(term, idx + term.length); } }
        for (const r of ranges) if (lower.some((t) => r.it.text.toLowerCase().includes(t))) hits.add(r.it);
    }
    return hits;
}

/** Rewrites a page's content without the dropped items and with cover boxes. */
function rewriteContent(content, dropped, boxes) {
    const edits = new Map(); // span start → { end, replacement }
    for (const it of dropped) {
        const key = it.span[0];
        if (it.tj < 0) edits.set(key, { end: it.span[1], replacement: '' });
        else { const e = edits.get(key) || { end: it.span[1], replacement: null, tj: new Set() }; e.tj.add(it.tj); edits.set(key, e); }
    }
    let out = ''; let cursor = 0;
    for (const start of [...edits.keys()].sort((a, b) => a - b)) {
        const e = edits.get(start); out += content.slice(cursor, start);
        if (e.replacement === '') out += '';
        else { // TJ: blank the matched array elements, keep the rest
            const src = content.slice(start, e.end); const arr = parseValue(src, 0).value || [];
            const rebuilt = arr.map((el, i) => (el && el.string !== undefined ? (e.tj.has(i) ? '()' : `<${Buffer.from(el.string).toString('hex')}>`) : String(typeof el === 'number' ? el : 0)));
            out += `[${rebuilt.join(' ')}] TJ`;
        }
        cursor = e.end;
    }
    out += content.slice(cursor);
    const cover = boxes.map((b) => `q 0 g ${num(b.x)} ${num(b.y)} ${num(b.w)} ${num(b.h)} re f Q`).join('\n');
    return `${out}\n${cover}\n`;
}

/**
 * @param {Buffer} buffer PDF
 * @param {object} spec { regions: [{ page (1-based), x, y, w, h }], terms: ['John Smith'] }
 * @returns {{ buffer, redacted: [...], images: [...] }}
 */
function redactPdf(buffer, { regions = [], terms = [] } = {}) {
    const doc = new PdfDocument(buffer); if (doc.encrypted) throw Object.assign(new Error('encrypted PDF'), { status: 422 });
    const replace = new Map(); const add = []; const redacted = []; const imageWarnings = [];
    for (const page of doc.pages) {
        const { items, images, content } = doc.extractPage(page); const pageRegions = regions.filter((r) => Number(r.page) === page.number);
        const byTerm = itemsMatchingTerms(linesFromItems(items.filter((i) => !i.spacer)), terms);
        const dropped = new Set(); const boxes = pageRegions.map((r) => ({ x: r.x, y: r.y, w: r.w, h: r.h }));
        for (const it of items) { if (it.spacer) continue; if (pageRegions.some((r) => inside(it, r))) dropped.add(it); if (byTerm.has(it)) { dropped.add(it); boxes.push({ x: it.x - 1, y: it.y - it.size * 0.25, w: (it.width || it.text.length * it.size * 0.5) + 2, h: it.size * 1.25 }); } }
        for (const im of images) if (pageRegions.some((r) => inside({ x: im.x, y: im.y, width: im.w, size: im.h }, r))) imageWarnings.push({ page: page.number, image: im.name, note: 'image overlaps a redaction region; its pixels are covered by a box but not removed from the image data' });
        if (!dropped.size && !boxes.length) continue;
        const text = rewriteContent(content, [...dropped], boxes);
        const stream = zlib.deflateSync(Buffer.from(text, 'latin1'));
        add.push({ dict: '<< /Filter /FlateDecode >>', stream });
        const contentRef = `__NEW${add.length - 1}__`;
        replace.set(page.num, { dict: patchDictText(serialiseDict(page.dict), { Contents: contentRef }) });
        redacted.push({ page: page.number, items: [...dropped].map((it) => ({ text: it.text, x: it.x, y: it.y })), boxes: boxes.length });
    }
    // Resolve the placeholder content references to the numbers rebuild allocates.
    const first = Math.max(0, ...doc.objects.keys()) + 1;
    for (const rep of replace.values()) rep.dict = rep.dict.replace(/__NEW(\d+)__/g, (_, i) => `${first + Number(i)} 0 R`);
    const out = doc.rebuild({ replace, add });
    return { buffer: out.buffer, redacted, images: imageWarnings, dropped: redacted.reduce((s, r) => s + r.items.length, 0) };
}

/** Proves a redaction: terms absent from every page's text and raw content, nothing drawn inside the regions. */
function verifyRedaction(buffer, { regions = [], terms = [] } = {}) {
    const doc = new PdfDocument(buffer); const issues = [];
    const lower = terms.map((t) => String(t).toLowerCase()).filter(Boolean);
    for (const page of doc.pages) {
        const { items, images, content } = doc.extractPage(page); const text = linesFromItems(items).map((l) => l.text).join('\n').toLowerCase();
        for (const t of lower) { if (text.includes(t)) issues.push({ page: page.number, code: 'term-visible', term: t }); if (latin1(Buffer.from(content, 'latin1')).toLowerCase().includes(t)) issues.push({ page: page.number, code: 'term-in-content-stream', term: t }); }
        for (const r of regions.filter((x) => Number(x.page) === page.number)) {
            const left = items.filter((it) => !it.spacer && inside(it, r)); if (left.length) issues.push({ page: page.number, code: 'text-in-region', region: r, text: left.map((i) => i.text) });
            if (images.some((im) => inside({ x: im.x, y: im.y, width: im.w, size: im.h }, r))) issues.push({ page: page.number, code: 'image-in-region', region: r, severity: 'warning' });
        }
    }
    const whole = latin1(buffer).toLowerCase(); for (const t of lower) if (whole.includes(t)) issues.push({ code: 'term-in-raw-bytes', term: t });
    const blocking = issues.filter((i) => i.severity !== 'warning');
    return { verified: blocking.length === 0, issues, pages: doc.pages.length, preview: doc.pages.map((p) => ({ page: p.number, boxes: regions.filter((r) => Number(r.page) === p.number).length })) };
}

/** Draws a diagonal translucent text watermark on every page (330). */
function watermarkPdf(buffer, { text = 'CONFIDENTIAL', opacity = 0.25, size = 48, angle = 45 } = {}) {
    const doc = new PdfDocument(buffer); if (doc.encrypted) throw Object.assign(new Error('encrypted PDF'), { status: 422 });
    const first = Math.max(0, ...doc.objects.keys()) + 1; const add = []; const replace = new Map();
    const fontNum = first; add.push({ dict: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>' });
    const gsNum = first + 1; add.push({ dict: `<< /Type /ExtGState /ca ${opacity} /CA ${opacity} >>` });
    const rad = angle * Math.PI / 180; const cos = Math.cos(rad); const sin = Math.sin(rad);
    for (const page of doc.pages) {
        const w = page.width; const h = page.height; const tw = String(text).length * size * 0.6;
        const x = w / 2 - (tw / 2) * cos; const y = h / 2 - (tw / 2) * sin;
        const ops = `q /GSwm gs 0.5 g BT /Fwm ${size} Tf ${num(cos)} ${num(sin)} ${num(-sin)} ${num(cos)} ${num(x)} ${num(y)} Tm ${pdfString(text)} Tj ET Q\n`;
        const streamNum = first + add.length; add.push({ dict: '<< >>', stream: Buffer.from(ops, 'latin1') });
        const contents = page.dict.Contents; const list = Array.isArray(contents) ? contents : contents ? [contents] : [];
        const contentsText = `[${list.map((c) => `${c.ref} 0 R`).join(' ')} ${streamNum} 0 R]`;
        const resources = doc.resolve(page.Resources) || {}; const fonts = { ...(doc.resolve(resources.Font) || {}) }; const gs = { ...(doc.resolve(resources.ExtGState) || {}) };
        fonts.Fwm = { ref: fontNum, gen: 0 }; gs.GSwm = { ref: gsNum, gen: 0 };
        const rest = { ...resources }; delete rest.Font; delete rest.ExtGState;
        const resText = patchDictText(serialiseDict(rest), { Font: serialiseDict(fonts), ExtGState: serialiseDict(gs) });
        replace.set(page.num, { dict: patchDictText(serialiseDict(page.dict), { Contents: contentsText, Resources: resText }) });
    }
    return { buffer: doc.rebuild({ replace, add }).buffer, pages: doc.pages.length, text };
}

module.exports = { redactPdf, verifyRedaction, watermarkPdf, itemsMatchingTerms };
