/**
 * Pure-Node PDF reader/rewriter – no dependencies.
 *
 * Reads: objects (including /ObjStm object streams), filters (FlateDecode
 * with PNG predictors, ASCIIHex, ASCII85), the page tree with inherited
 * attributes, content streams (positioned text from Tj/TJ/'/" with Tm/Td/
 * cm tracking and ToUnicode CMaps), image XObject placements, /Rotate.
 * Writes: `rebuild()` emits a fresh classic PDF (xref table) from the
 * parsed objects with any replacements/additions, which is how rotation
 * fixes, redactions, watermarks and accessibility remediation are applied.
 */
'use strict';

const zlib = require('zlib');

const latin1 = (buf) => buf.toString('latin1');
const isWs = (c) => c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09 || c === 0x0c || c === 0x00;
const isDelim = (c) => '()<>[]{}/%'.includes(String.fromCharCode(c));

// ------------------------------------------------------------------ lexer / object parser

/** Parses one PDF object value from `s` at `pos`. Returns { value, pos }. Names → { name }, refs → { ref, gen }. */
function parseValue(s, pos) {
    pos = skipWs(s, pos);
    if (pos >= s.length) return { value: undefined, pos };
    const c = s[pos];
    if (c === '/') { let e = pos + 1; while (e < s.length && !isWs(s.charCodeAt(e)) && !isDelim(s.charCodeAt(e))) e++; return { value: { name: decodeName(s.slice(pos + 1, e)) }, pos: e }; }
    if (c === '(') return parseLiteralString(s, pos);
    if (c === '<' && s[pos + 1] === '<') {
        const dict = {}; pos += 2;
        for (;;) {
            pos = skipWs(s, pos);
            if (s.startsWith('>>', pos)) return { value: dict, pos: pos + 2 };
            if (pos >= s.length) return { value: dict, pos };
            if (s[pos] !== '/') { pos++; continue; }
            const key = parseValue(s, pos); const val = parseValue(s, key.pos);
            dict[key.value.name] = val.value; pos = val.pos;
        }
    }
    if (c === '<') { const e = s.indexOf('>', pos); const hex = s.slice(pos + 1, e < 0 ? s.length : e).replace(/[^0-9a-fA-F]/g, ''); return { value: { string: Buffer.from(hex.length % 2 ? hex + '0' : hex, 'hex'), hex: true }, pos: e < 0 ? s.length : e + 1 }; }
    if (c === '[') {
        const arr = []; pos++;
        for (;;) { pos = skipWs(s, pos); if (s[pos] === ']') return { value: arr, pos: pos + 1 }; if (pos >= s.length) return { value: arr, pos }; const v = parseValue(s, pos); if (v.pos === pos) pos++; else { arr.push(v.value); pos = v.pos; } }
    }
    if (c === ']' || c === '>' || c === ')' || c === '}' || c === '{') return { value: undefined, pos: pos + 1 };
    // number, ref, or keyword
    let e = pos; while (e < s.length && !isWs(s.charCodeAt(e)) && !isDelim(s.charCodeAt(e))) e++;
    const tok = s.slice(pos, e);
    if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(tok)) {
        const m = /^\s+(\d+)\s+R(?![^\s\]>/)])/.exec(s.slice(e, e + 32));
        if (m && /^\d+$/.test(tok)) return { value: { ref: Number(tok), gen: Number(m[1]) }, pos: e + m[0].length };
        return { value: Number(tok), pos: e };
    }
    if (tok === 'true') return { value: true, pos: e }; if (tok === 'false') return { value: false, pos: e }; if (tok === 'null') return { value: null, pos: e };
    return { value: { op: tok }, pos: e || pos + 1 };
}
function skipWs(s, pos) { for (;;) { while (pos < s.length && isWs(s.charCodeAt(pos))) pos++; if (s[pos] === '%') { while (pos < s.length && s[pos] !== '\n' && s[pos] !== '\r') pos++; continue; } return pos; } }
function decodeName(n) { return n.replace(/#([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16))); }
function parseLiteralString(s, pos) {
    let depth = 0; const out = []; let i = pos;
    for (; i < s.length; i++) {
        const ch = s[i];
        if (ch === '\\') {
            const n = s[++i];
            if (n === 'n') out.push(10); else if (n === 'r') out.push(13); else if (n === 't') out.push(9); else if (n === 'b') out.push(8); else if (n === 'f') out.push(12);
            else if (n >= '0' && n <= '7') { let oct = n; while (oct.length < 3 && s[i + 1] >= '0' && s[i + 1] <= '7') oct += s[++i]; out.push(parseInt(oct, 8) & 0xff); }
            else if (n === '\r') { if (s[i + 1] === '\n') i++; } else if (n === '\n') { /* line continuation */ } else out.push(n.charCodeAt(0));
            continue;
        }
        if (ch === '(') { if (depth++ > 0) out.push(40); continue; }
        if (ch === ')') { if (--depth === 0) { i++; break; } out.push(41); continue; }
        out.push(ch.charCodeAt(0) & 0xff);
    }
    return { value: { string: Buffer.from(out) }, pos: i };
}

// ------------------------------------------------------------------ filters

function pngPredictor(data, colors, bpc, columns) {
    const bpp = Math.max(1, Math.ceil(colors * bpc / 8)); const rowLen = Math.ceil(colors * bpc * columns / 8);
    const rows = Math.floor(data.length / (rowLen + 1)); const out = Buffer.alloc(rows * rowLen); let prev = Buffer.alloc(rowLen);
    for (let r = 0; r < rows; r++) {
        const ft = data[r * (rowLen + 1)]; const row = Buffer.from(data.subarray(r * (rowLen + 1) + 1, (r + 1) * (rowLen + 1)));
        for (let i = 0; i < rowLen; i++) {
            const a = i >= bpp ? row[i - bpp] : 0; const b = prev[i]; const c = i >= bpp ? prev[i - bpp] : 0;
            if (ft === 1) row[i] = (row[i] + a) & 0xff; else if (ft === 2) row[i] = (row[i] + b) & 0xff; else if (ft === 3) row[i] = (row[i] + ((a + b) >> 1)) & 0xff;
            else if (ft === 4) { const p = a + b - c; const pa = Math.abs(p - a); const pb = Math.abs(p - b); const pc = Math.abs(p - c); row[i] = (row[i] + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 0xff; }
        }
        row.copy(out, r * rowLen); prev = row;
    }
    return out;
}
function ascii85(s) {
    const out = []; let tuple = []; const str = s.replace(/^<~/, '').replace(/~>[\s\S]*$/, '').replace(/\s/g, '');
    for (const ch of str) {
        if (ch === 'z') { out.push(0, 0, 0, 0); continue; }
        tuple.push(ch.charCodeAt(0) - 33);
        if (tuple.length === 5) { let v = 0; for (const t of tuple) v = v * 85 + t; out.push((v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255); tuple = []; }
    }
    if (tuple.length) { const n = tuple.length; while (tuple.length < 5) tuple.push(84); let v = 0; for (const t of tuple) v = v * 85 + t; const b = [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255]; out.push(...b.slice(0, n - 1)); }
    return Buffer.from(out);
}
function inflate(buf) { try { return zlib.inflateSync(buf); } catch { try { return zlib.inflateSync(buf, { finishFlush: zlib.constants.Z_SYNC_FLUSH }); } catch { try { return zlib.inflateRawSync(buf.subarray(2)); } catch { return null; } } } }

function decodeStream(dict, raw, resolve) {
    let filters = resolve(dict.Filter); filters = filters === undefined || filters === null ? [] : [].concat(filters);
    let parms = resolve(dict.DecodeParms); parms = parms === undefined || parms === null ? [] : [].concat(parms);
    let data = raw;
    for (let i = 0; i < filters.length; i++) {
        const f = filters[i] && filters[i].name; const p = resolve(parms[i]) || {};
        if (f === 'FlateDecode' || f === 'Fl') { const d = inflate(data); if (!d) return { data: raw, decoded: false, filter: f }; data = d; }
        else if (f === 'ASCIIHexDecode' || f === 'AHx') data = Buffer.from(latin1(data).replace(/>[\s\S]*$/, '').replace(/[^0-9a-fA-F]/g, ''), 'hex');
        else if (f === 'ASCII85Decode' || f === 'A85') data = ascii85(latin1(data));
        else return { data, decoded: false, filter: f }; // DCT, CCITT, JBIG2, LZW … left as-is (image data)
        const pred = resolve(p.Predictor); if (pred >= 10) data = pngPredictor(data, resolve(p.Colors) || 1, resolve(p.BitsPerComponent) || 8, resolve(p.Columns) || 1);
    }
    return { data, decoded: true };
}

// ------------------------------------------------------------------ document

class PdfDocument {
    constructor(buffer) {
        this.buffer = buffer; this.text = latin1(buffer); this.objects = new Map(); this.trailer = {}; this.encrypted = false;
        this.scanObjects(); this.expandObjectStreams(); this.findTrailer();
    }

    static isPdf(buffer) { return buffer && buffer.length > 5 && latin1(buffer.subarray(0, 1024)).includes('%PDF-'); }

    scanObjects() {
        const re = /(\d+)\s+(\d+)\s+obj\b/g; let m;
        while ((m = re.exec(this.text))) {
            const num = Number(m[1]); const start = m.index + m[0].length;
            const { value: dict, pos } = parseValue(this.text, start);
            let stream = null; let end = this.text.indexOf('endobj', pos);
            const sm = /^\s*stream\r?\n/.exec(this.text.slice(pos, pos + 20));
            if (sm && dict && typeof dict === 'object') {
                const dataStart = pos + sm[0].length; let len = typeof dict.Length === 'number' ? dict.Length : null;
                if (len !== null && dict.Length && dict.Length.ref !== undefined) len = null;
                let dataEnd = len !== null && this.text.startsWith('endstream', skipWs(this.text, dataStart + len)) ? dataStart + len : -1;
                if (dataEnd < 0) { dataEnd = this.text.indexOf('endstream', dataStart); if (dataEnd < 0) dataEnd = this.text.length; while (dataEnd > dataStart && (this.text[dataEnd - 1] === '\n' || this.text[dataEnd - 1] === '\r')) dataEnd--; }
                stream = this.buffer.subarray(dataStart, dataEnd); end = this.text.indexOf('endobj', dataEnd);
            }
            if (end < 0) end = this.text.length;
            // Later definitions (incremental updates) win.
            this.objects.set(num, { num, gen: Number(m[2]), dict, stream, raw: this.buffer.subarray(start, end), offset: m.index });
            re.lastIndex = Math.max(re.lastIndex, end);
        }
    }

    expandObjectStreams() {
        for (const obj of [...this.objects.values()]) {
            if (!obj.dict || !obj.dict.Type || obj.dict.Type.name !== 'ObjStm' || !obj.stream) continue;
            const { data, decoded } = decodeStream(obj.dict, obj.stream, (v) => this.resolve(v)); if (!decoded) continue;
            const s = latin1(data); const n = this.resolve(obj.dict.N) || 0; const first = this.resolve(obj.dict.First) || 0;
            const header = s.slice(0, first).trim().split(/\s+/).map(Number);
            for (let i = 0; i < n; i++) {
                const num = header[2 * i]; const off = header[2 * i + 1]; if (!Number.isFinite(num)) continue;
                const nextOff = i + 1 < n ? header[2 * i + 3] : s.length - first;
                const body = s.slice(first + off, first + nextOff);
                if (this.objects.has(num) && !this.objects.get(num).fromStream) continue; // a direct definition wins
                this.objects.set(num, { num, gen: 0, dict: parseValue(body, 0).value, stream: null, raw: Buffer.from(body, 'latin1'), fromStream: obj.num });
            }
            obj.container = true;
        }
    }

    findTrailer() {
        const re = /trailer\s*<</g; let m; let last = null;
        while ((m = re.exec(this.text))) last = m.index + 7;
        if (last !== null) this.trailer = parseValue(this.text, last).value || {};
        if (!this.trailer.Root) for (const o of this.objects.values()) if (o.dict && o.dict.Type && o.dict.Type.name === 'XRef' && o.dict.Root) { this.trailer = { ...o.dict }; break; }
        if (!this.trailer.Root) for (const o of this.objects.values()) if (o.dict && o.dict.Type && o.dict.Type.name === 'Catalog') { this.trailer.Root = { ref: o.num, gen: 0 }; break; }
        if (this.trailer.Encrypt) this.encrypted = true;
    }

    resolve(v, depth = 0) { if (v && typeof v === 'object' && v.ref !== undefined && depth < 32) { const o = this.objects.get(v.ref); return o ? this.resolve(o.dict, depth + 1) : null; } return v; }
    object(ref) { return ref && ref.ref !== undefined ? this.objects.get(ref.ref) : null; }
    get catalog() { return this.resolve(this.trailer.Root) || {}; }
    get info() { return this.resolve(this.trailer.Info) || {}; }
    streamData(objOrRef) { const o = objOrRef && objOrRef.ref !== undefined ? this.object(objOrRef) : objOrRef; if (!o || !o.stream) return null; return decodeStream(o.dict, o.stream, (v) => this.resolve(v)).data; }

    /** Pages in order with inherited Resources/MediaBox/Rotate. */
    get pages() {
        if (this._pages) return this._pages;
        const out = []; const seen = new Set();
        const walk = (ref, inherited) => {
            const key = ref && ref.ref; if (key !== undefined && seen.has(key)) return; if (key !== undefined) seen.add(key);
            const node = this.resolve(ref); if (!node || typeof node !== 'object') return;
            const attrs = { Resources: node.Resources || inherited.Resources, MediaBox: node.MediaBox || inherited.MediaBox, Rotate: node.Rotate !== undefined ? node.Rotate : inherited.Rotate };
            if (node.Type && node.Type.name === 'Pages' || (node.Kids && !node.Contents)) { for (const kid of this.resolve(node.Kids) || []) walk(kid, attrs); }
            else if (!node.Type || node.Type.name === 'Page') out.push({ ref, num: ref && ref.ref, dict: node, ...attrs });
        };
        walk(this.catalog.Pages, {});
        if (!out.length) for (const o of this.objects.values()) if (o.dict && o.dict.Type && o.dict.Type.name === 'Page') out.push({ ref: { ref: o.num, gen: 0 }, num: o.num, dict: o.dict, Resources: o.dict.Resources, MediaBox: o.dict.MediaBox, Rotate: o.dict.Rotate });
        this._pages = out.map((p, i) => { const mb = (this.resolve(p.MediaBox) || [0, 0, 612, 792]).map((v) => this.resolve(v)); return { ...p, index: i, number: i + 1, width: Math.abs(mb[2] - mb[0]), height: Math.abs(mb[3] - mb[1]), rotate: ((this.resolve(p.Rotate) || 0) % 360 + 360) % 360 }; });
        return this._pages;
    }

    pageContent(page) {
        const contents = this.resolve(page.dict.Contents); if (!contents) return Buffer.alloc(0);
        const parts = (Array.isArray(contents) ? contents : [page.dict.Contents]).map((c) => this.streamData(c && c.ref !== undefined ? c : page.dict.Contents) || Buffer.alloc(0));
        return Buffer.concat(parts.flatMap((p) => [p, Buffer.from('\n')]));
    }

    /** ToUnicode CMap for a font → Map(code → string) and the code byte length. */
    fontMap(fontDict) {
        const font = this.resolve(fontDict); if (!font) return { map: null, bytes: 1 };
        const bytes = font.Subtype && font.Subtype.name === 'Type0' ? 2 : 1;
        const data = font.ToUnicode ? this.streamData(font.ToUnicode) : null; if (!data) return { map: null, bytes };
        const map = new Map(); const s = latin1(data);
        for (const m of s.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) for (const pair of m[1].matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g)) map.set(parseInt(pair[1], 16), hexToStr(pair[2]));
        for (const m of s.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
            for (const r of m[1].matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*(<([0-9a-fA-F]+)>|\[([^\]]*)\])/g)) {
                const lo = parseInt(r[1], 16); const hi = parseInt(r[2], 16);
                if (r[4] !== undefined) { const base = parseInt(r[4], 16); const width = r[4].length; for (let c = lo; c <= hi && c - lo < 65536; c++) map.set(c, hexToStr((base + c - lo).toString(16).padStart(width, '0'))); }
                else { const items = [...r[5].matchAll(/<([0-9a-fA-F]+)>/g)].map((x) => hexToStr(x[1])); items.forEach((str, i) => map.set(lo + i, str)); }
            }
        }
        const codespace = /begincodespacerange\s*<([0-9a-fA-F]+)>/.exec(s);
        return { map, bytes: codespace ? codespace[1].length / 2 : bytes };
    }

    /** Positioned text items and image placements for a page. */
    extractPage(page) {
        const content = latin1(this.pageContent(page)); const resources = this.resolve(page.Resources) || {}; const fonts = this.resolve(resources.Font) || {}; const xobjects = this.resolve(resources.XObject) || {};
        const items = []; const images = []; const fontCache = new Map();
        let ctm = [1, 0, 0, 1, 0, 0]; const stack = []; let tm = null; let tlm = null; let font = { map: null, bytes: 1 }; let size = 0; let leading = 0; let operands = []; let pos = 0; let fontName = null;
        const mul = (a, b) => [a[0] * b[0] + a[1] * b[2], a[0] * b[1] + a[1] * b[3], a[2] * b[0] + a[3] * b[2], a[2] * b[1] + a[3] * b[3], a[4] * b[0] + a[5] * b[2] + b[4], a[4] * b[1] + a[5] * b[3] + b[5]];
        let opStart = 0; let opEnd = 0; let tjIndex = -1;
        const show = (buf) => {
            if (!tm) return; const m = mul(tm, ctm); const text = decodeText(buf, font);
            if (!text.trim() && !text.length) return;
            const scale = Math.hypot(m[0], m[1]) || 1; const rotated = Math.abs(m[0]) < 1e-6 && Math.abs(m[1]) > 1e-6;
            items.push({ text, x: round(m[4]), y: round(m[5]), size: round(size * scale), rotated, font: fontName, width: round(text.length * size * scale * 0.5), span: [opStart, opEnd], tj: tjIndex });
            tm = [tm[0], tm[1], tm[2], tm[3], tm[4] + text.length * size * 0.5 * tm[0], tm[5] + text.length * size * 0.5 * tm[1]];
        };
        while (pos < content.length) {
            pos = skipWs(content, pos); if (pos >= content.length) break;
            if (!operands.length) opStart = pos;
            const { value, pos: next } = parseValue(content, pos); if (next === pos) { pos++; continue; } pos = next;
            if (!value || typeof value !== 'object' || value.op === undefined) { operands.push(value); continue; }
            const op = value.op; const n = operands.map((o) => (typeof o === 'number' ? o : 0)); opEnd = pos; tjIndex = -1;
            switch (op) {
                case 'q': stack.push(ctm); break; case 'Q': ctm = stack.pop() || ctm; break;
                case 'cm': ctm = mul(n.slice(0, 6), ctm); break;
                case 'BT': tm = [1, 0, 0, 1, 0, 0]; tlm = tm; break; case 'ET': tm = null; break;
                case 'Tf': { const nm = operands[0] && operands[0].name; fontName = nm; size = n[1]; if (!fontCache.has(nm)) fontCache.set(nm, this.fontMap(fonts[nm])); font = fontCache.get(nm); break; }
                case 'TL': leading = n[0]; break;
                case 'Td': tlm = mul([1, 0, 0, 1, n[0], n[1]], tlm || [1, 0, 0, 1, 0, 0]); tm = tlm; break;
                case 'TD': leading = -n[1]; tlm = mul([1, 0, 0, 1, n[0], n[1]], tlm || [1, 0, 0, 1, 0, 0]); tm = tlm; break;
                case 'Tm': tlm = n.slice(0, 6); tm = tlm; break;
                case 'T*': tlm = mul([1, 0, 0, 1, 0, -leading], tlm || [1, 0, 0, 1, 0, 0]); tm = tlm; break;
                case 'Tj': if (operands[0] && operands[0].string) show(operands[0].string); break;
                case '\'': tlm = mul([1, 0, 0, 1, 0, -leading], tlm || [1, 0, 0, 1, 0, 0]); tm = tlm; if (operands[0] && operands[0].string) show(operands[0].string); break;
                case '"': tlm = mul([1, 0, 0, 1, 0, -leading], tlm || [1, 0, 0, 1, 0, 0]); tm = tlm; if (operands[2] && operands[2].string) show(operands[2].string); break;
                case 'TJ': for (const [idx, el] of (operands[0] || []).entries()) { tjIndex = idx; if (el && el.string) show(el.string); else if (typeof el === 'number' && tm && el < -200) { tm = [tm[0], tm[1], tm[2], tm[3], tm[4] - el / 1000 * size * tm[0], tm[5]]; items.push({ text: ' ', x: round(tm[4]), y: round(tm[5]), size: round(size), spacer: true }); } } break;
                case 'Do': { const nm = operands[0] && operands[0].name; const xo = this.object(xobjects[nm]); const d = xo && xo.dict;
                    if (d && d.Subtype && d.Subtype.name === 'Image') images.push({ name: nm, objectNumber: xo.num, x: round(Math.min(ctm[4], ctm[4] + ctm[0] + ctm[2])), y: round(Math.min(ctm[5], ctm[5] + ctm[1] + ctm[3])), w: round(Math.abs(ctm[0]) + Math.abs(ctm[2])), h: round(Math.abs(ctm[1]) + Math.abs(ctm[3])), pixelWidth: this.resolve(d.Width), pixelHeight: this.resolve(d.Height), filter: d.Filter && (d.Filter.name || (d.Filter[0] && d.Filter[0].name)) || null, alt: d.Alt ? latin1(d.Alt.string) : null });
                    break; }
                case 'BI': { const e = content.indexOf('EI', pos); pos = e < 0 ? content.length : e + 2; break; }
                default: break;
            }
            operands = [];
        }
        return { items, images, content };
    }

    /** Full extraction: every page with items, images, line-joined text and rotation. */
    extract() {
        return this.pages.map((page) => {
            const { items, images } = this.extractPage(page);
            const lines = linesFromItems(items);
            const rotatedShare = items.length ? items.filter((i) => i.rotated).length / items.length : 0;
            return { index: page.index, number: page.number, width: page.width, height: page.height, rotate: page.rotate, items, images, lines, text: lines.map((l) => l.text).join('\n'), textOrientation: rotatedShare > 0.5 ? 90 : 0 };
        });
    }

    /**
     * Writes a new PDF with `replace` (Map objnum → { dict: string | object-body string, stream?: Buffer }),
     * `add` ([{ dict, stream }] → returns allocated numbers) and `trailer` extras (e.g. { Info: '<<...>>' }).
     */
    rebuild({ replace = new Map(), add = [], catalogPatch = null, infoPatch = null } = {}) {
        const parts = [Buffer.from('%PDF-1.7\n%\xe2\xe3\xcf\xd3\n', 'latin1')]; let offset = parts[0].length; const offsets = new Map();
        let maxNum = Math.max(0, ...this.objects.keys()); const added = [];
        const bodies = new Map();
        for (const o of this.objects.values()) { if (o.container || (o.dict && o.dict.Type && o.dict.Type.name === 'XRef')) continue; bodies.set(o.num, o); }
        for (const [num, rep] of replace) bodies.set(num, { num, gen: 0, replacement: rep });
        for (const rep of add) { const num = ++maxNum; added.push(num); bodies.set(num, { num, gen: 0, replacement: rep }); }
        const rootRef = this.trailer.Root; const infoRef = this.trailer.Info;
        if (catalogPatch && rootRef) { const cat = bodies.get(rootRef.ref); const body = cat.replacement ? cat.replacement.dict : serialiseDict(this.catalog); bodies.set(rootRef.ref, { num: rootRef.ref, gen: 0, replacement: { dict: patchDictText(body, catalogPatch) } }); }
        let infoNum = infoRef && infoRef.ref;
        if (infoPatch) { const base = infoNum && bodies.get(infoNum) ? serialiseDict(this.info) : '<< >>'; const body = patchDictText(base, infoPatch); if (infoNum) bodies.set(infoNum, { num: infoNum, gen: 0, replacement: { dict: body } }); else { infoNum = ++maxNum; bodies.set(infoNum, { num: infoNum, gen: 0, replacement: { dict: body } }); } }
        const nums = [...bodies.keys()].sort((a, b) => a - b);
        for (const num of nums) {
            const o = bodies.get(num); let body;
            if (o.replacement) { const r = o.replacement; body = r.stream ? Buffer.concat([Buffer.from(`${patchDictText(r.dict, { Length: r.stream.length })}\nstream\n`, 'latin1'), r.stream, Buffer.from('\nendstream', 'latin1')]) : Buffer.from(r.dict, 'latin1'); }
            else body = Buffer.from(latin1(o.raw).replace(/\s+$/, ''), 'latin1');
            const chunk = Buffer.concat([Buffer.from(`${num} 0 obj\n`, 'latin1'), body, Buffer.from('\nendobj\n', 'latin1')]);
            offsets.set(num, offset); parts.push(chunk); offset += chunk.length;
        }
        const size = (nums.length ? nums[nums.length - 1] : 0) + 1; const xref = [`xref\n0 ${size}\n0000000000 65535 f \n`];
        for (let i = 1; i < size; i++) xref.push(offsets.has(i) ? `${String(offsets.get(i)).padStart(10, '0')} 00000 n \n` : '0000000000 65535 f \n');
        const trailer = `trailer\n<< /Size ${size} /Root ${rootRef ? rootRef.ref : 1} 0 R${infoNum ? ` /Info ${infoNum} 0 R` : ''} >>\nstartxref\n${offset}\n%%EOF\n`;
        parts.push(Buffer.from(xref.join('') + trailer, 'latin1'));
        return { buffer: Buffer.concat(parts), added };
    }
}

function hexToStr(hex) { let s = ''; for (let i = 0; i + 4 <= hex.length; i += 4) { const code = parseInt(hex.slice(i, i + 4), 16); s += String.fromCharCode(code); } if (hex.length === 2) s += String.fromCharCode(parseInt(hex, 16)); return s; }
function decodeText(buf, font) {
    if (font.map) { let s = ''; for (let i = 0; i < buf.length; i += font.bytes) { const code = font.bytes === 2 ? (buf[i] << 8) | (buf[i + 1] || 0) : buf[i]; s += font.map.has(code) ? font.map.get(code) : (font.bytes === 1 ? String.fromCharCode(code) : ''); } return s; }
    if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) return buf.subarray(2).swap16().toString('utf16le');
    return latin1(buf);
}
const round = (v) => Math.round(v * 100) / 100;

/** Groups positioned items into lines (same baseline ±tolerance), left to right. */
function linesFromItems(items, tolerance = 2.5) {
    const real = items.filter((i) => !i.spacer || true).slice().sort((a, b) => b.y - a.y || a.x - b.x); const lines = [];
    for (const it of real) {
        const line = lines.find((l) => Math.abs(l.y - it.y) <= Math.max(tolerance, it.size * 0.4));
        if (line) line.items.push(it); else lines.push({ y: it.y, items: [it] });
    }
    for (const l of lines) {
        l.items.sort((a, b) => a.x - b.x); let text = ''; let cursor = null;
        for (const it of l.items) { if (cursor !== null && it.x - cursor > Math.max(1.5, it.size * 0.25) && !text.endsWith(' ') && !it.text.startsWith(' ')) text += ' '; text += it.text; cursor = it.x + (it.width || it.text.length * it.size * 0.5); }
        l.text = text.replace(/\s+/g, ' ').trim(); l.x = l.items[0].x;
    }
    return lines.filter((l) => l.text.length).sort((a, b) => b.y - a.y);
}

/** Minimal serialisation of a parsed dict back to PDF syntax. */
function serialiseValue(v) {
    if (v === null) return 'null'; if (typeof v === 'number') return String(Math.round(v * 1000) / 1000); if (typeof v === 'boolean') return String(v);
    if (Array.isArray(v)) return `[${v.map(serialiseValue).join(' ')}]`;
    if (v && v.ref !== undefined) return `${v.ref} ${v.gen || 0} R`; if (v && v.name !== undefined) return `/${v.name.replace(/[^!-~]|[#/()<>[\]{}%]/g, (c) => `#${c.charCodeAt(0).toString(16).padStart(2, '0')}`)}`;
    if (v && v.string !== undefined) return `<${Buffer.from(v.string).toString('hex')}>`;
    if (v && typeof v === 'object') return serialiseDict(v);
    return 'null';
}
function serialiseDict(d) { return `<< ${Object.entries(d || {}).map(([k, v]) => `/${k} ${serialiseValue(v)}`).join(' ')} >>`; }
/** Sets/overrides keys in a dict's textual form; values are raw PDF syntax strings or JS values. */
function patchDictText(text, patch) {
    const { value: dict } = parseValue(String(text), 0); const d = dict && typeof dict === 'object' && !Array.isArray(dict) ? dict : {};
    for (const [k, v] of Object.entries(patch)) d[k] = typeof v === 'string' ? { raw: v } : v;
    return `<< ${Object.entries(d).map(([k, v]) => `/${k} ${v && v.raw !== undefined ? v.raw : serialiseValue(v)}`).join(' ')} >>`;
}
const pdfString = (s) => `(${String(s).replace(/[\\()]/g, (c) => `\\${c}`).replace(/[^\x20-\x7e]/g, (c) => c.charCodeAt(0) < 256 ? `\\${c.charCodeAt(0).toString(8).padStart(3, '0')}` : '?')})`;

module.exports = { PdfDocument, parseValue, decodeStream, linesFromItems, serialiseDict, serialiseValue, patchDictText, pdfString, latin1 };
