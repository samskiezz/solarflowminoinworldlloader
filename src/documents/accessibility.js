/**
 * PDF accessibility remediation (programme item 350).
 *
 * `report()` checks a PDF against the machine-checkable parts of PDF/UA and
 * WCAG 2.x for documents: document language, title shown in the window,
 * tagged structure (MarkInfo + StructTreeRoot), text layer on every page
 * (no image-only scans), alternative text on figures, fonts that map to
 * Unicode, logical tab order, bookmarks for long documents.
 * `remediate()` fixes what can be fixed mechanically (language, title,
 * display-title preference, tab order, alt text supplied by the caller)
 * and reports what still needs a person (tagging, OCR, missing alt text).
 */
'use strict';

const { PdfDocument, serialiseDict, patchDictText, pdfString, latin1 } = require('./pdf');

const STANDARD_FONTS = ['Helvetica', 'Times', 'Courier', 'Symbol', 'ZapfDingbats', 'Arial'];

function str(v) { return v && v.string ? (v.string[0] === 0xfe && v.string[1] === 0xff ? Buffer.from(v.string.subarray(2)).swap16().toString('utf16le') : latin1(Buffer.from(v.string))) : null; }

function report(buffer) {
    const doc = new PdfDocument(buffer); const checks = [];
    const add = (id, ok, detail, fixable, weight = 1) => checks.push({ id, ok: Boolean(ok), detail, fixable, weight });
    if (doc.encrypted) return { score: 0, checks: [{ id: 'encrypted', ok: false, detail: 'encrypted PDF cannot be inspected', fixable: false, weight: 1 }], manual: ['Remove the password before remediation'], pages: 0 };
    const catalog = doc.catalog; const info = doc.info; const pages = doc.pages; const extracted = doc.extract();
    const lang = str(catalog.Lang); add('language', lang, lang ? `document language ${lang}` : 'no /Lang on the catalog', true, 2);
    const title = str(info.Title); add('title', title, title ? `title "${title}"` : 'no /Title in the document info', true, 2);
    const vp = doc.resolve(catalog.ViewerPreferences) || {}; add('display-title', vp.DisplayDocTitle === true, vp.DisplayDocTitle === true ? 'window shows the title' : 'ViewerPreferences/DisplayDocTitle not set', true, 1);
    const marked = (doc.resolve(catalog.MarkInfo) || {}).Marked === true; const structRoot = doc.resolve(catalog.StructTreeRoot);
    add('tagged', marked && structRoot, marked && structRoot ? 'tagged PDF with a structure tree' : 'not tagged (no MarkInfo/StructTreeRoot): reading order and headings cannot be conveyed to assistive technology', false, 3);
    const imageOnly = extracted.filter((p) => !p.text.trim() && p.images.length); add('text-layer', imageOnly.length === 0, imageOnly.length ? `${imageOnly.length} page(s) are image-only scans without a text layer: ${imageOnly.map((p) => p.number).join(', ')}` : 'every page has a text layer', false, 3);
    const empty = extracted.filter((p) => !p.text.trim() && !p.images.length); if (empty.length) add('empty-pages', false, `${empty.length} blank page(s)`, false, 0.5);
    // Figures: alt text on the XObject or on a Figure structure element.
    const figures = []; for (const o of doc.objects.values()) if (o.dict && o.dict.Type && o.dict.Type.name === 'StructElem' && o.dict.S && o.dict.S.name === 'Figure') figures.push({ elem: o.num, alt: str(o.dict.Alt) });
    const images = extracted.flatMap((p) => p.images.map((im) => ({ page: p.number, ...im })));
    const figuresWithAlt = structRoot ? figures.filter((f) => f.alt).length : 0;
    const missingAlt = images.filter((im) => !im.alt).slice(figuresWithAlt); add('alt-text', images.length === 0 || missingAlt.length === 0, images.length ? `${images.length - missingAlt.length}/${images.length} images have alternative text` : 'no images', true, 2);
    // Fonts: ToUnicode or a standard font/encoding so text can be extracted and read aloud.
    const fonts = []; for (const o of doc.objects.values()) if (o.dict && o.dict.Type && o.dict.Type.name === 'Font' && o.dict.Subtype && o.dict.Subtype.name !== 'CIDFontType0' && o.dict.Subtype.name !== 'CIDFontType2') fonts.push(o.dict);
    const badFonts = fonts.filter((f) => !f.ToUnicode && !(f.BaseFont && STANDARD_FONTS.some((s) => String(f.BaseFont.name || '').includes(s))) && !(f.Encoding && f.Encoding.name));
    add('font-unicode', badFonts.length === 0, badFonts.length ? `${badFonts.length} font(s) lack ToUnicode maps: ${badFonts.map((f) => f.BaseFont && f.BaseFont.name).join(', ')}` : `${fonts.length} font(s) map to Unicode`, false, 1);
    const noTabs = pages.filter((p) => !p.dict.Tabs || p.dict.Tabs.name !== 'S'); add('tab-order', noTabs.length === 0, noTabs.length ? `${noTabs.length} page(s) without /Tabs /S (structure tab order)` : 'tab order follows structure', true, 1);
    add('bookmarks', pages.length < 10 || catalog.Outlines, pages.length < 10 ? 'short document; bookmarks optional' : catalog.Outlines ? 'has bookmarks' : `${pages.length} pages without bookmarks`, false, 1);
    const headings = [...doc.objects.values()].some((o) => o.dict && o.dict.S && /^H[1-6]?$/.test(o.dict.S.name || '')); if (structRoot) add('headings', headings, headings ? 'heading structure present' : 'tagged but no heading elements', false, 1);
    const total = checks.reduce((s, c) => s + c.weight, 0); const got = checks.filter((c) => c.ok).reduce((s, c) => s + c.weight, 0);
    const manual = checks.filter((c) => !c.ok && !c.fixable).map((c) => c.detail);
    return { score: Math.round(got / total * 100), checks, manual, fixable: checks.filter((c) => !c.ok && c.fixable).map((c) => c.id), pages: pages.length, images: images.length, language: lang, title };
}

/** Applies the mechanical fixes and returns before/after reports. `alt` maps image object numbers (or XObject names) to text. */
function remediate(buffer, { lang = 'en', title, alt = {} } = {}) {
    const before = report(buffer); const doc = new PdfDocument(buffer); const applied = [];
    const catalogPatch = {}; const infoPatch = {}; const replace = new Map();
    if (!before.language) { catalogPatch.Lang = pdfString(lang); applied.push(`set language ${lang}`); }
    if (!before.title && title) { infoPatch.Title = pdfString(title); applied.push(`set title "${title}"`); }
    const vp = doc.resolve(doc.catalog.ViewerPreferences) || {}; if (vp.DisplayDocTitle !== true) { catalogPatch.ViewerPreferences = serialiseDict({ ...vp, DisplayDocTitle: true }); applied.push('display document title'); }
    for (const page of doc.pages) if (!page.dict.Tabs || page.dict.Tabs.name !== 'S') replace.set(page.num, { dict: patchDictText(serialiseDict(page.dict), { Tabs: '/S' }) });
    if (replace.size) applied.push(`tab order on ${replace.size} page(s)`);
    for (const page of doc.pages) {
        const { images } = doc.extractPage(page);
        for (const im of images) { const text = alt[im.objectNumber] || alt[im.name]; if (!text || im.alt) continue; const obj = doc.objects.get(im.objectNumber); replace.set(im.objectNumber, { dict: patchDictText(serialiseDict(obj.dict), { Alt: pdfString(text) }), stream: obj.stream }); applied.push(`alt text on ${im.name} (page ${page.number})`); }
    }
    const out = doc.rebuild({ replace, catalogPatch: Object.keys(catalogPatch).length ? catalogPatch : null, infoPatch: Object.keys(infoPatch).length ? infoPatch : null });
    const after = report(out.buffer);
    return { buffer: out.buffer, before: { score: before.score, failing: before.checks.filter((c) => !c.ok).map((c) => c.id) }, after: { score: after.score, failing: after.checks.filter((c) => !c.ok).map((c) => c.id) }, applied, remaining: after.manual, report: after };
}

module.exports = { report, remediate };
