/**
 * OCR and extraction layer (programme items 313–323).
 *
 * Engines (tried in order, first capable wins):
 *   tesseract  – when the `tesseract` CLI is on PATH: images and (via the
 *                embedded JPEG pages) scanned PDFs, with word confidences
 *                from its TSV output and language selection (-l).
 *   pdftext    – pure JS: text-based PDFs through pdf.js (positioned text).
 *   plaintext  – text/csv/json files as-is.
 * Handwriting is a declared engine interface (HandwritingEngine) with no
 * built-in model: `recognise()` reports the limit instead of guessing.
 * On top of the raw text: table extraction from column alignment, diagram
 * regions from image XObject boxes, page rotation detection/correction,
 * confidence scoring, the low-confidence review queue, manual corrections
 * with an audit history, and keyword-based classification suggestions.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { PdfDocument, linesFromItems, serialiseDict, patchDictText } = require('./pdf');
const { findOnPath } = require('./scanner');

const LANGUAGES = { en: 'eng', es: 'spa', de: 'deu', fr: 'fra', zh: 'chi_sim', it: 'ita', pt: 'por', vi: 'vie', ar: 'ara', ja: 'jpn', ko: 'kor' };

/** The handwriting engine contract: `recognise(buffer, { language }) → { text, confidence, words }`. */
class HandwritingEngine {
    constructor({ name = 'none', recognise } = {}) { this.name = name; this.impl = recognise || null; }
    get available() { return Boolean(this.impl); }
    static get LIMIT() { return 'Handwriting recognition needs a trained model (for example a hosted ICR service or a local ONNX model) that is not bundled with SolarFlow; register one with HandwritingEngine({ recognise }) to enable it. Printed text still goes through tesseract/pdftext.'; }
    async recognise(buffer, options = {}) {
        if (!this.impl) return { engine: 'handwriting', status: 'unavailable', text: '', confidence: 0, limit: HandwritingEngine.LIMIT };
        const out = await this.impl(buffer, options);
        return { engine: `handwriting:${this.name}`, status: 'ok', text: out.text || '', confidence: out.confidence ?? 0.5, words: out.words || [] };
    }
}

function run(binary, args, input, timeoutMs = 60000) {
    return new Promise((resolve) => {
        const child = spawn(binary, args); let out = ''; let err = '';
        const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
        child.stdout.on('data', (d) => { out += d; }); child.stderr.on('data', (d) => { err += d; });
        child.on('error', (e) => { clearTimeout(timer); resolve({ code: -1, out, err: e.message }); });
        child.on('close', (code) => { clearTimeout(timer); resolve({ code, out, err }); });
        if (input) child.stdin.end(input); else child.stdin.end();
    });
}

/** Tesseract TSV → text, mean confidence, words with boxes. */
function parseTsv(tsv) {
    const words = []; const lines = new Map();
    for (const row of tsv.split('\n').slice(1)) {
        const c = row.split('\t'); if (c.length < 12 || c[0] !== '5' || !c[11].trim()) continue;
        const w = { text: c[11], conf: Number(c[10]) / 100, x: Number(c[6]), y: Number(c[7]), w: Number(c[8]), h: Number(c[9]), block: c[2], par: c[3], line: c[4] };
        words.push(w); const key = `${w.block}.${w.par}.${w.line}`; if (!lines.has(key)) lines.set(key, []); lines.get(key).push(w);
    }
    const text = [...lines.values()].map((ws) => ws.map((w) => w.text).join(' ')).join('\n');
    const conf = words.length ? words.reduce((s, w) => s + w.conf, 0) / words.length : 0;
    return { text, confidence: Math.round(conf * 1000) / 1000, words };
}

/** Confidence heuristic for text we did not OCR ourselves: share of plausible tokens. */
function textConfidence(text) {
    const tokens = String(text).split(/\s+/).filter(Boolean); if (!tokens.length) return 0;
    const good = tokens.filter((t) => /^[A-Za-z][A-Za-z'\u2019-]*[.,;:!?)]*$/.test(t) || /^[($]?[\d.,%:/-]+[)]?$/.test(t) || /^[A-Z0-9-]{2,}$/.test(t)).length;
    const garbage = tokens.filter((t) => /[^\x20-\x7e\u00a0-\uffff]/.test(t) || /(.)\1{4,}/.test(t)).length;
    return Math.round(Math.max(0, Math.min(1, good / tokens.length - garbage / tokens.length)) * 1000) / 1000;
}

class OcrService {
    constructor({ tesseractPath, handwriting, language = 'en', lowConfidence = 0.8 } = {}) {
        this.tesseractPath = tesseractPath === undefined ? findOnPath('tesseract') : tesseractPath;
        this.handwriting = handwriting instanceof HandwritingEngine ? handwriting : new HandwritingEngine(handwriting || {});
        this.language = language; this.lowConfidence = lowConfidence;
        this.installed = undefined;
    }

    /**
     * The language data tesseract actually has on this machine (`tesseract --list-langs`), asked once.
     * Null when there is no tesseract or its answer cannot be read, in which case nothing is assumed.
     */
    async installedLanguages() {
        if (this.installed !== undefined) return this.installed;
        this.installed = null;
        if (this.tesseractPath) {
            const r = await run(this.tesseractPath, ['--list-langs'], undefined, 15000);
            const lines = `${r.out}\n${r.err}`.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
            const head = lines.findIndex((l) => /^List of available languages/i.test(l));
            if (r.code === 0 && head >= 0) this.installed = lines.slice(head + 1).filter((l) => /^[A-Za-z_]+$/.test(l));
        }
        return this.installed;
    }

    /** resolveLanguage, then checked against what is installed: asking for a language whose data is missing falls back to English and says so (318). */
    async languageFor(code) {
        const lang = this.resolveLanguage(code);
        const have = await this.installedLanguages();
        if (have && !have.includes(lang.tesseract)) {
            if (!have.includes('eng')) return { ...lang, supported: false, note: `no language data for ${lang.code} (${lang.tesseract}) is installed for tesseract on this server` };
            if (lang.tesseract !== 'eng') return { code: 'en', tesseract: 'eng', supported: false, note: `language data for ${lang.code} (${lang.tesseract}) is not installed on this server; used en` };
        }
        return lang;
    }

    get engines() { return [...(this.tesseractPath ? ['tesseract'] : []), 'pdftext', 'plaintext', this.handwriting.available ? `handwriting:${this.handwriting.name}` : 'handwriting:unavailable']; }

    /** Resolves a policy language code to a tesseract traineddata name; unknown codes fall back to the default with a note (318). */
    resolveLanguage(code) {
        const key = String(code || this.language || 'en').toLowerCase().split(/[-_]/)[0];
        if (LANGUAGES[key]) return { code: key, tesseract: LANGUAGES[key], supported: true };
        if (/^[a-z]{3}$/.test(key) && Object.values(LANGUAGES).includes(key)) return { code: Object.keys(LANGUAGES).find((k) => LANGUAGES[k] === key), tesseract: key, supported: true };
        return { code: 'en', tesseract: 'eng', supported: false, note: `language ${code} is not available; used en` };
    }

    async tesseract(imageBuffer, lang) {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-')); const file = path.join(dir, 'page');
        try {
            fs.writeFileSync(file, imageBuffer);
            const r = await run(this.tesseractPath, [file, 'stdout', '-l', lang, '--psm', '3', 'tsv']);
            if (r.code !== 0) return { error: r.err.trim().split('\n').pop() || `tesseract exit ${r.code}` };
            return parseTsv(r.out);
        } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    }

    /** Main entry: returns a page-structured extraction with engine, language and confidence. */
    async extract(buffer, { mime = 'application/octet-stream', language, handwriting = false } = {}) {
        const lang = await this.languageFor(language); const at = new Date().toISOString();
        const base = { at, language: lang.code, languageNote: lang.note || null, engine: null, pages: [], confidence: 0, text: '', tables: [], regions: [], rotation: [] };
        if (handwriting) { const h = await this.handwriting.recognise(buffer, { language: lang.code }); return { ...base, engine: h.engine, status: h.status, limit: h.limit || null, text: h.text, confidence: h.confidence, pages: h.text ? [{ number: 1, text: h.text, confidence: h.confidence }] : [] }; }
        if (/^text\/|json$/.test(mime)) { const text = buffer.toString('utf8'); return { ...base, engine: 'plaintext', status: 'ok', text, confidence: 1, pages: [{ number: 1, text, confidence: 1, lines: text.split(/\r?\n/) }], tables: tablesFromText(text).map((t) => ({ page: 1, ...t })) }; }
        if (PdfDocument.isPdf(buffer)) return this.extractPdf(buffer, lang, base);
        if (/^image\//.test(mime)) {
            if (!this.tesseractPath) return { ...base, engine: null, status: 'unavailable', limit: 'image OCR needs the tesseract CLI on PATH', confidence: 0 };
            const r = await this.tesseract(buffer, lang.tesseract); if (r.error) return { ...base, engine: 'tesseract', status: 'error', error: r.error };
            return { ...base, engine: 'tesseract', status: 'ok', text: r.text, confidence: r.confidence, pages: [{ number: 1, text: r.text, confidence: r.confidence, words: r.words }], tables: tablesFromText(r.text).map((t) => ({ page: 1, ...t })) };
        }
        return { ...base, status: 'unsupported', limit: `no extractor for ${mime}` };
    }

    async extractPdf(buffer, lang, base) {
        const doc = new PdfDocument(buffer);
        if (doc.encrypted) return { ...base, engine: 'pdftext', status: 'encrypted', limit: 'encrypted PDFs are not decrypted; remove the password first' };
        const pages = []; let engine = 'pdftext';
        for (const page of doc.extract()) {
            let text = page.text; let confidence = textConfidence(text); let words = null; let usedEngine = 'pdftext';
            // A page with no text layer but a full-page image is a scan: OCR the image when tesseract is present.
            const scanImage = !text.trim() && page.images.find((im) => im.filter === 'DCTDecode' && im.w * im.h > page.width * page.height * 0.5);
            if (scanImage && this.tesseractPath) {
                const jpeg = doc.objects.get(scanImage.objectNumber).stream; const r = await this.tesseract(jpeg, lang.tesseract);
                if (!r.error) { text = r.text; confidence = r.confidence; words = r.words; usedEngine = engine = 'tesseract'; }
                // A scan that could not be read is said to be so; it is not passed off as an empty page.
                else usedEngine = `none (scanned page; tesseract failed: ${String(r.error).slice(0, 160)})`;
            } else if (scanImage) usedEngine = 'none (scanned page; tesseract not installed)';
            const tables = page.items.length ? tablesFromItems(page.items) : tablesFromText(text);
            pages.push({ number: page.number, width: page.width, height: page.height, rotate: page.rotate, text, confidence, words, engine: usedEngine, lines: page.lines.map((l) => ({ y: l.y, x: l.x, text: l.text })), tables, regions: diagramRegions(page), rotation: detectRotation(page) });
        }
        const text = pages.map((p) => p.text).join('\n\f\n'); const confidence = pages.length ? Math.round(pages.reduce((s, p) => s + p.confidence, 0) / pages.length * 1000) / 1000 : 0;
        return { ...base, engine, status: pages.some((p) => p.text.trim()) ? 'ok' : 'no-text', text, confidence, pages, tables: pages.flatMap((p) => p.tables.map((t) => ({ page: p.number, ...t }))), regions: pages.flatMap((p) => p.regions.map((r) => ({ page: p.number, ...r }))), rotation: pages.map((p) => ({ page: p.number, ...p.rotation })) };
    }

    needsReview(extraction) { return (extraction.confidence || 0) < this.lowConfidence; }
}

// ------------------------------------------------------------------ tables (315)

/** Tables from positioned items: rows = baselines, columns = clusters of x positions shared by ≥2 rows. */
function tablesFromItems(items, { minRows = 2, minCols = 2, xTolerance = 6 } = {}) {
    const lines = linesFromItems(items.filter((i) => !i.spacer)); const tables = []; let current = [];
    const flush = () => { if (current.length >= minRows) tables.push(buildTable(current)); current = []; };
    for (const line of lines) {
        const cells = cellsFromLine(line); if (cells.length >= minCols) current.push({ y: line.y, cells }); else flush();
    }
    flush();
    return tables;
    function buildTable(rows) {
        const xs = []; for (const r of rows) for (const c of r.cells) { const col = xs.find((x) => Math.abs(x.x - c.x) <= xTolerance); if (col) { col.x = (col.x * col.n + c.x) / (col.n + 1); col.n++; } else xs.push({ x: c.x, n: 1 }); }
        const columns = xs.filter((x) => x.n >= 2).sort((a, b) => a.x - b.x);
        const grid = rows.map((r) => { const out = new Array(columns.length).fill(''); for (const c of r.cells) { let best = -1; let dist = Infinity; columns.forEach((col, i) => { const d = Math.abs(col.x - c.x); if (d < dist) { dist = d; best = i; } }); if (best >= 0 && dist <= xTolerance * 3) out[best] = out[best] ? `${out[best]} ${c.text}` : c.text; } return out; });
        return { rows: grid.length, columns: columns.length, columnX: columns.map((c) => Math.round(c.x)), header: grid[0], body: grid.slice(1), y: [rows[0].y, rows[rows.length - 1].y] };
    }
}
function cellsFromLine(line) {
    const cells = []; let cursor = null;
    for (const it of line.items) {
        if (cursor && it.x - cursor.end <= Math.max(2, it.size * 0.6)) { cursor.text += (it.text.startsWith(' ') ? '' : ' ') + it.text; cursor.end = it.x + (it.width || 0); }
        else { cursor = { x: it.x, text: it.text, end: it.x + (it.width || 0) }; cells.push(cursor); }
    }
    return cells.map((c) => ({ x: c.x, text: c.text.replace(/\s+/g, ' ').trim() })).filter((c) => c.text);
}
/** Tables from plain text (OCR output): runs of ≥2 lines split by 2+ spaces or tabs into the same column count. */
function tablesFromText(text, { minRows = 2 } = {}) {
    const tables = []; let current = [];
    const flush = () => { if (current.length >= minRows) tables.push({ rows: current.length, columns: current[0].length, header: current[0], body: current.slice(1) }); current = []; };
    for (const line of String(text).split(/\r?\n/)) {
        const cells = line.trim().split(/\t|\s{2,}|\s\|\s/).map((c) => c.trim()).filter(Boolean);
        if (cells.length >= 2 && (!current.length || cells.length === current[0].length)) current.push(cells); else { flush(); if (cells.length >= 2) current.push(cells); }
    }
    flush();
    return tables;
}

// ------------------------------------------------------------------ diagrams (316) and rotation (317)

/** Image XObject boxes classified by size and the amount of text inside them. */
function diagramRegions(page) {
    return page.images.map((im) => {
        const inside = page.items.filter((it) => it.x >= im.x && it.x <= im.x + im.w && it.y >= im.y && it.y <= im.y + im.h).length;
        const area = page.width * page.height ? (im.w * im.h) / (page.width * page.height) : 0;
        const kind = area > 0.6 && !inside ? 'scan' : inside > 5 ? 'labelled-diagram' : area < 0.02 ? 'logo-or-icon' : 'diagram';
        return { name: im.name, box: [im.x, im.y, im.w, im.h], areaShare: Math.round(area * 1000) / 1000, textItemsInside: inside, kind, pixelWidth: im.pixelWidth, pixelHeight: im.pixelHeight, alt: im.alt, objectNumber: im.objectNumber };
    });
}
/** /Rotate plus the text-matrix heuristic: text drawn sideways means the page needs a further correction. */
function detectRotation(page) {
    const rotated = page.items.filter((i) => i.rotated && !i.spacer).length; const total = page.items.filter((i) => !i.spacer).length;
    const detected = total && rotated / total > 0.5 ? 90 : 0;
    const landscapeScan = !total && page.images.some((im) => im.pixelWidth > im.pixelHeight * 1.2) && page.height > page.width;
    const suggested = ((page.rotate + detected + (landscapeScan ? 90 : 0)) % 360 + 360) % 360;
    return { rotate: page.rotate, detectedTextRotation: detected, landscapeScan, suggestedRotate: suggested, needsCorrection: detected !== 0 || landscapeScan || page.rotate % 360 !== 0, method: total ? 'text-matrix' : 'image-aspect' };
}
/** Rewrites /Rotate on the given pages (index → degrees) and returns the new PDF. */
function setPageRotation(buffer, rotations) {
    const doc = new PdfDocument(buffer); const replace = new Map();
    for (const [index, degrees] of Object.entries(rotations)) { const page = doc.pages[Number(index)]; if (!page) continue; replace.set(page.num, { dict: patchDictText(serialiseDict(page.dict), { Rotate: ((Number(degrees) % 360) + 360) % 360 }) }); }
    return doc.rebuild({ replace }).buffer;
}

// ------------------------------------------------------------------ classification (323)

const DEFAULT_CATEGORIES = [
    { id: 'invoice', keywords: ['invoice', 'tax invoice', 'abn', 'amount due', 'total', 'gst', 'payment terms'] },
    { id: 'quote', keywords: ['quote', 'quotation', 'proposal', 'valid until', 'estimate'] },
    { id: 'electrical-certificate', keywords: ['certificate of compliance', 'electrical work', 'ccew', 'coes', 'licensed electrician', 'as/nzs 3000', 'certificate of electrical safety'] },
    { id: 'stc-assignment', keywords: ['stc', 'small-scale technology certificate', 'assignment form', 'clean energy regulator', 'cer'] },
    { id: 'datasheet', keywords: ['datasheet', 'specifications', 'nominal power', 'voc', 'isc', 'efficiency', 'dimensions', 'operating temperature'] },
    { id: 'warranty', keywords: ['warranty', 'warranted', 'defects', 'claim', 'years from the date'] },
    { id: 'grid-connection', keywords: ['connection agreement', 'dnsp', 'export limit', 'network', 'nmi', 'grid connection', 'ausgrid', 'endeavour', 'essential energy', 'energex', 'sa power'] },
    { id: 'design', keywords: ['string', 'array', 'layout', 'single line diagram', 'tilt', 'azimuth', 'panels', 'kw system'] },
    { id: 'site-photo', keywords: ['img_', 'dsc', 'photo', 'jpeg', 'exif'] },
    { id: 'commissioning', keywords: ['commissioning', 'insulation resistance', 'polarity', 'open circuit voltage', 'short circuit current', 'test results', 'as/nzs 5033'] },
    { id: 'contract', keywords: ['agreement', 'terms and conditions', 'party', 'signed', 'hereby', 'contract'] },
    { id: 'meter-data', keywords: ['nem12', 'interval', 'kwh', 'nmi', 'meter'] }
];
function classify(text, { filename = '', categories = [] } = {}) {
    const hay = `${filename} ${text}`.toLowerCase(); const cats = [...DEFAULT_CATEGORIES, ...categories.map((c) => ({ id: c.id || c.name, keywords: (c.keywords || []).map((k) => String(k).toLowerCase()) }))];
    const scored = cats.map((c) => { const hits = c.keywords.filter((k) => hay.includes(k)); return { category: c.id, score: Math.round(Math.min(1, hits.length / Math.max(3, Math.min(c.keywords.length, 5))) * 100) / 100, matched: hits }; }).filter((s) => s.score > 0).sort((a, b) => b.score - a.score || b.matched.length - a.matched.length);
    return { suggestions: scored.slice(0, 5), best: scored[0] || null };
}

// ------------------------------------------------------------------ review queue and corrections (319–322)

/** Manages per-document extraction results, the review queue and the correction audit, persisted in the DocumentStore index. */
class ExtractionRegistry {
    constructor(store, ocr) { this.store = store; this.ocr = ocr; }
    get corrections() { return this.store.collection('extraction_corrections'); }

    async record(docId, extraction, fields = {}) {
        const threshold = Number(this.store.policies.lowConfidence ?? 0.8);
        const doc = this.store.get(docId);
        doc.extraction = { engine: extraction.engine, status: extraction.status, language: extraction.language, languageNote: extraction.languageNote || null, confidence: extraction.confidence, at: extraction.at, pages: extraction.pages.length, textLength: extraction.text.length, tables: extraction.tables.length, regions: extraction.regions ? extraction.regions.length : 0, limit: extraction.limit || null, text: extraction.text.slice(0, 200000), fields: { ...fields }, needsReview: extraction.confidence < threshold, reviewed: false, threshold };
        this.store.audit({ action: 'extract', docId, engine: extraction.engine, confidence: extraction.confidence, needsReview: doc.extraction.needsReview });
        await this.store.save();
        return doc.extraction;
    }

    reviewQueue() {
        const threshold = Number(this.store.policies.lowConfidence ?? 0.8);
        return this.store.list().filter((d) => d.extraction && !d.extraction.reviewed && d.extraction.confidence < threshold)
            .map((d) => ({ id: d.id, name: d.name, confidence: d.extraction.confidence, engine: d.extraction.engine, at: d.extraction.at, display: confidenceDisplay(d.extraction.confidence, threshold) })).sort((a, b) => a.confidence - b.confidence);
    }

    async correct(docId, { field, corrected, by = 'reviewer', note = '' }) {
        const doc = this.store.get(docId); if (!doc.extraction) throw Object.assign(new Error('document has no extraction to correct'), { status: 409 });
        if (!field) throw Object.assign(new Error('field is required'), { status: 400 });
        const previous = field === 'text' ? doc.extraction.text : doc.extraction.fields[field];
        const entry = { id: `cor_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, docId, field, extracted: previous === undefined ? null : previous, corrected, by, note, at: this.store.now().toISOString(), confidenceBefore: doc.extraction.confidence };
        if (field === 'text') doc.extraction.text = corrected; else doc.extraction.fields[field] = corrected;
        this.corrections.push(entry); this.store.audit({ action: 'extraction.correct', docId, by, field, note });
        await this.store.save();
        return entry;
    }

    async markReviewed(docId, by = 'reviewer', accepted = true) { const doc = this.store.get(docId); if (!doc.extraction) throw Object.assign(new Error('no extraction'), { status: 409 }); doc.extraction.reviewed = true; doc.extraction.reviewedBy = by; doc.extraction.reviewedAt = this.store.now().toISOString(); doc.extraction.accepted = accepted; this.store.audit({ action: 'extraction.review', docId, by, accepted }); await this.store.save(); return doc.extraction; }
    history(docId) { return this.corrections.filter((c) => c.docId === docId); }
}
function confidenceDisplay(confidence, threshold = 0.8) {
    const pct = Math.round((confidence || 0) * 100);
    return { percent: pct, label: confidence >= 0.95 ? 'high' : confidence >= threshold ? 'ok' : confidence >= threshold * 0.6 ? 'low' : 'very low', colour: confidence >= threshold ? 'green' : confidence >= threshold * 0.6 ? 'amber' : 'red', belowThreshold: confidence < threshold };
}

module.exports = { OcrService, HandwritingEngine, ExtractionRegistry, LANGUAGES, DEFAULT_CATEGORIES, classify, tablesFromItems, tablesFromText, diagramRegions, detectRotation, setPageRotation, textConfidence, confidenceDisplay, parseTsv };
