/**
 * Minimal PDF writer (programme items 347, 350): pages of positioned text
 * (visible, or invisible render mode 3 laid over a scanned image so the
 * page becomes searchable), optional JPEG page images (DCTDecode), a
 * base-14 Helvetica font, document language/title, and a tagged structure
 * tree (Document → P / Figure with /Alt) so the output passes the
 * accessibility checks in accessibility.js.
 */
'use strict';

const zlib = require('zlib');
const { pdfString } = require('./pdf');

const esc = pdfString;

/**
 * @param {object} spec
 * @param {Array} spec.pages  [{ width, height, image?: { jpeg: Buffer, width, height, alt }, lines: [{ x, y, size, text }], invisibleText?: bool }]
 * @param {string} [spec.title] [spec.lang='en'] [spec.author] [spec.subject]
 * @param {boolean} [spec.tagged=true]  emit MarkInfo + StructTreeRoot
 * @param {boolean} [spec.compress=true]
 */
function buildPdf({ pages, title = '', lang = 'en', author = '', subject = '', tagged = true, compress = true, producer = 'SolarFlow pdfWriter' }) {
    const objects = []; // index + 1 = object number
    const alloc = (body) => { objects.push(body); return objects.length; };
    const reserve = () => { objects.push(null); return objects.length; };
    const set = (num, body) => { objects[num - 1] = body; };
    const stream = (dict, data) => {
        const payload = compress ? zlib.deflateSync(data) : data;
        return Buffer.concat([Buffer.from(`<< ${dict} /Length ${payload.length}${compress ? ' /Filter /FlateDecode' : ''} >>\nstream\n`, 'latin1'), payload, Buffer.from('\nendstream', 'latin1')]);
    };
    const catalogNum = reserve(); const pagesNum = reserve();
    const fontNum = alloc('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
    const pageNums = []; const structKids = []; const parentTreeNums = []; let mcidCounter = 0;
    pages.forEach((page, pageIndex) => {
        const pageNum = reserve(); pageNums.push(pageNum);
        const width = page.width || 595.28; const height = page.height || 841.89;
        const ops = []; const marked = []; let mcid = 0;
        const xobjects = [];
        if (page.image && page.image.jpeg) {
            const imgNum = alloc(Buffer.concat([Buffer.from(`<< /Type /XObject /Subtype /Image /Width ${page.image.width} /Height ${page.image.height} /ColorSpace /${page.image.gray ? 'DeviceGray' : 'DeviceRGB'} /BitsPerComponent 8 /Filter /DCTDecode /Length ${page.image.jpeg.length}${page.image.alt ? ` /Alt ${esc(page.image.alt)}` : ''} >>\nstream\n`, 'latin1'), page.image.jpeg, Buffer.from('\nendstream', 'latin1')]));
            xobjects.push(`/Im0 ${imgNum} 0 R`);
            const w = page.image.w || width; const h = page.image.h || height; const x = page.image.x || 0; const y = page.image.y || 0;
            ops.push(`/Figure << /MCID ${mcid} >> BDC q ${w} 0 0 ${h} ${x} ${y} cm /Im0 Do Q EMC`);
            marked.push({ type: 'Figure', mcid: mcid++, alt: page.image.alt || '' });
        }
        const mode = page.invisibleText ? 3 : 0;
        for (const line of page.lines || []) {
            if (!line.text) continue;
            ops.push(`/P << /MCID ${mcid} >> BDC BT /F1 ${line.size || 11} Tf ${mode} Tr ${num(line.x)} ${num(line.y)} Td ${esc(line.text)} Tj ET EMC`);
            marked.push({ type: 'P', mcid: mcid++, text: line.text });
        }
        const contentNum = alloc(stream('', Buffer.from(ops.join('\n') + '\n', 'latin1')));
        // Structure elements for this page.
        const elemNums = marked.map((m) => reserve());
        const parentTreeNum = alloc(`[${elemNums.map((n) => `${n} 0 R`).join(' ')}]`); parentTreeNums.push(parentTreeNum);
        marked.forEach((m, i) => { set(elemNums[i], `<< /Type /StructElem /S /${m.type} /P ${0} 0 R /Pg ${pageNum} 0 R /K ${m.mcid}${m.type === 'Figure' ? ` /Alt ${esc(m.alt || 'Figure')}` : ''} >>`); structKids.push(elemNums[i]); });
        set(pageNum, `<< /Type /Page /Parent ${pagesNum} 0 R /MediaBox [0 0 ${num(width)} ${num(height)}] ${page.rotate ? `/Rotate ${page.rotate} ` : ''}/Resources << /Font << /F1 ${fontNum} 0 R >>${xobjects.length ? ` /XObject << ${xobjects.join(' ')} >>` : ''} /ProcSet [/PDF /Text /ImageC] >> /Contents ${contentNum} 0 R /StructParents ${pageIndex} /Tabs /S >>`);
        mcidCounter += mcid;
    });
    set(pagesNum, `<< /Type /Pages /Kids [${pageNums.map((n) => `${n} 0 R`).join(' ')}] /Count ${pageNums.length} >>`);
    let structRootNum = null;
    if (tagged) {
        const docElemNum = reserve(); structRootNum = reserve();
        const parentTreeNum = alloc(`<< /Nums [${parentTreeNums.map((n, i) => `${i} ${n} 0 R`).join(' ')}] >>`);
        // Fix the /P of every element now the document element number is known.
        for (const k of structKids) set(k, String(objects[k - 1]).replace('/P 0 0 R', `/P ${docElemNum} 0 R`));
        set(docElemNum, `<< /Type /StructElem /S /Document /P ${structRootNum} 0 R /K [${structKids.map((n) => `${n} 0 R`).join(' ')}] >>`);
        set(structRootNum, `<< /Type /StructTreeRoot /K [${docElemNum} 0 R] /ParentTree ${parentTreeNum} 0 R /ParentTreeNextKey ${pages.length} >>`);
    }
    const infoNum = alloc(`<< /Producer ${esc(producer)} ${title ? `/Title ${esc(title)} ` : ''}${author ? `/Author ${esc(author)} ` : ''}${subject ? `/Subject ${esc(subject)} ` : ''}/CreationDate (D:${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)}Z) >>`);
    set(catalogNum, `<< /Type /Catalog /Pages ${pagesNum} 0 R /Lang ${esc(lang)}${tagged ? ` /MarkInfo << /Marked true >> /StructTreeRoot ${structRootNum} 0 R` : ''} /ViewerPreferences << /DisplayDocTitle true >> >>`);

    const parts = [Buffer.from('%PDF-1.7\n%\xe2\xe3\xcf\xd3\n', 'latin1')]; let offset = parts[0].length; const offsets = [];
    objects.forEach((body, i) => {
        const chunk = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`, 'latin1'), Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'latin1'), Buffer.from('\nendobj\n', 'latin1')]);
        offsets.push(offset); parts.push(chunk); offset += chunk.length;
    });
    const xref = [`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`, ...offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`)].join('');
    parts.push(Buffer.from(`${xref}trailer\n<< /Size ${objects.length + 1} /Root ${catalogNum} 0 R /Info ${infoNum} 0 R >>\nstartxref\n${offset}\n%%EOF\n`, 'latin1'));
    return Buffer.concat(parts);
}
const num = (v) => String(Math.round((Number(v) || 0) * 100) / 100);

/** Lays paragraphs of text out on A4 pages (simple word wrap) – a quick way to make a text PDF. */
function textPdf(text, { title, lang, fontSize = 11, margin = 56, width = 595.28, height = 841.89, tagged = true, rotate = 0 } = {}) {
    const maxChars = Math.floor((width - 2 * margin) / (fontSize * 0.5)); const lines = [];
    for (const para of String(text).split(/\r?\n/)) {
        let line = '';
        for (const word of para.split(/\s+/)) { if ((line + ' ' + word).trim().length > maxChars && line) { lines.push(line); line = word; } else line = (line + ' ' + word).trim(); }
        lines.push(line);
    }
    const perPage = Math.floor((height - 2 * margin) / (fontSize * 1.4)); const pages = [];
    for (let i = 0; i < lines.length; i += perPage) pages.push({ width, height, rotate, lines: lines.slice(i, i + perPage).map((t, j) => ({ x: margin, y: height - margin - j * fontSize * 1.4, size: fontSize, text: t })) });
    if (!pages.length) pages.push({ width, height, lines: [] });
    return buildPdf({ pages, title, lang, tagged });
}

module.exports = { buildPdf, textPdf };
