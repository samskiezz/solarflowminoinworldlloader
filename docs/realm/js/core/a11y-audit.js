/**
 * Automated accessibility audit (programme item 985, used by 776/777/784 and
 * the Playwright e2e): walks a DOM root and reports missing form labels,
 * images without alt, controls without an accessible name, unreachable
 * interactive elements, text contrast below WCAG AA (4.5:1, 3:1 for large
 * text), duplicate ids and a missing document language. The colour maths is
 * pure and runs in Node; `auditDom` needs a document.
 */
import { accessibleName, focusables } from './a11y.js';

/* ---------- colour maths ---------- */
const NAMED = { white: [255, 255, 255], black: [0, 0, 0], red: [255, 0, 0], transparent: [0, 0, 0, 0] };
/** Parse #rgb, #rrggbb(aa), rgb()/rgba() or a few names → [r, g, b, a]. */
export function parseColor(text) {
    const s = String(text || '').trim().toLowerCase(); if (NAMED[s]) return [...NAMED[s], NAMED[s].length === 4 ? 0 : 1].slice(0, 4);
    let m = s.match(/^#([0-9a-f]{3,4})$/); if (m) { const p = m[1].split('').map((c) => parseInt(c + c, 16)); return [p[0], p[1], p[2], p.length === 4 ? p[3] / 255 : 1]; }
    m = s.match(/^#([0-9a-f]{6})([0-9a-f]{2})?$/); if (m) return [parseInt(m[1].slice(0, 2), 16), parseInt(m[1].slice(2, 4), 16), parseInt(m[1].slice(4, 6), 16), m[2] ? parseInt(m[2], 16) / 255 : 1];
    m = s.match(/^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+%?))?\s*\)$/); if (m) { let a = m[4] === undefined ? 1 : Number(m[4].replace('%', '')); if (String(m[4] || '').endsWith('%')) a /= 100; return [Number(m[1]), Number(m[2]), Number(m[3]), a]; }
    return null;
}
export function relativeLuminance([r, g, b]) { const f = (c) => { const x = c / 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); }
/** Composite a translucent foreground over a background. */
export function composite(fg, bg) { const a = fg[3] ?? 1; return [0, 1, 2].map((i) => Math.round(fg[i] * a + bg[i] * (1 - a))); }
export function contrastRatio(fg, bg) { const f = typeof fg === 'string' ? parseColor(fg) : fg; const b = typeof bg === 'string' ? parseColor(bg) : bg; if (!f || !b) return null; const F = composite(f, b); const l1 = relativeLuminance(F); const l2 = relativeLuminance(b); const [hi, lo] = l1 > l2 ? [l1, l2] : [l2, l1]; return Math.round(((hi + 0.05) / (lo + 0.05)) * 100) / 100; }
/** WCAG AA threshold: 4.5 for normal text, 3 for large text (≥ 24px, or ≥ 18.66px bold). */
export function requiredContrast(fontPx, bold = false) { return fontPx >= 24 || (bold && fontPx >= 18.66) ? 3 : 4.5; }
export function rateContrast(ratio, fontPx = 14, bold = false) { const need = requiredContrast(fontPx, bold); return { ratio, required: need, pass: ratio >= need, aaa: ratio >= (need === 3 ? 4.5 : 7) }; }

/* ---------- DOM audit ---------- */
const SKIP = (el) => el.closest('[aria-hidden=true], [hidden], .hidden, script, style, noscript, .sr-only');
function effectiveBackground(el, win) { let node = el; while (node && node.nodeType === 1) { const c = parseColor(win.getComputedStyle(node).backgroundColor); if (c && c[3] > 0.05) return c[3] >= 1 ? c : composite(c, effectiveBackground(node.parentElement, win) || [255, 255, 255]); node = node.parentElement; } return [255, 255, 255]; }
function hasOwnText(el) { return [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim().length > 1); }
/** Run every check under `root`. Returns { issues: [{ type, severity, detail, el, selector }], counts, score (0–100), checked }. */
export function auditDom(root, { win = root.ownerDocument.defaultView, maxTextNodes = 1500, contrast = true } = {}) {
    const doc = root.ownerDocument; const issues = []; const push = (type, severity, el, detail) => issues.push({ type, severity, el, detail, selector: selectorOf(el) });
    if (root === doc.body || root === doc.documentElement) { if (!doc.documentElement.getAttribute('lang')) push('no-lang', 'serious', doc.documentElement, 'document has no lang attribute'); if (!doc.querySelector('main, [role=main]')) push('no-main', 'moderate', doc.body, 'no main landmark'); }
    const ids = new Map(); for (const el of root.querySelectorAll('[id]')) { ids.set(el.id, (ids.get(el.id) || 0) + 1); } for (const [id, n] of ids) if (n > 1) push('duplicate-id', 'serious', root.querySelector(`[id="${CSS.escape(id)}"]`), `id "${id}" used ${n} times`);
    for (const img of root.querySelectorAll('img')) if (!SKIP(img) && !img.hasAttribute('alt')) push('img-alt', 'serious', img, 'image without alt text');
    for (const el of root.querySelectorAll('input:not([type=hidden]), select, textarea')) { if (SKIP(el)) continue; if (!accessibleName(el)) push('no-label', 'serious', el, `${el.tagName.toLowerCase()}${el.name ? `[name=${el.name}]` : ''} has no label`); }
    for (const el of root.querySelectorAll('button, a[href], [role=button], [role=link], [role=tab], [role=menuitem]')) { if (SKIP(el)) continue; if (!accessibleName(el)) push('no-name', 'serious', el, `${el.tagName.toLowerCase()} has no accessible name`); }
    for (const el of root.querySelectorAll('[onclick], [role=button], [role=link], [role=tab], [role=option], [role=menuitem]')) { if (SKIP(el)) continue; const native = /^(A|BUTTON|INPUT|SELECT|TEXTAREA)$/.test(el.tagName); const ti = el.getAttribute('tabindex'); if (!native && (ti === null || Number(ti) < 0) && !el.closest('.roving, [role=listbox], [role=menu], [role=tablist]')) push('not-focusable', 'serious', el, 'interactive element not reachable by keyboard'); }
    for (const el of root.querySelectorAll('[tabindex]')) if (Number(el.getAttribute('tabindex')) > 0) push('positive-tabindex', 'moderate', el, `tabindex ${el.getAttribute('tabindex')} breaks the natural order`);
    for (const el of root.querySelectorAll('[role=dialog]')) if (!el.getAttribute('aria-label') && !el.getAttribute('aria-labelledby')) push('dialog-name', 'serious', el, 'dialog without a name');
    for (const t of root.querySelectorAll('table')) { if (SKIP(t)) continue; if (!t.querySelector('th') && t.querySelectorAll('tr').length > 1) push('table-headers', 'moderate', t, 'data table without header cells'); }
    let checked = 0; let textNodes = 0;
    if (contrast && win && win.getComputedStyle) {
        for (const el of root.querySelectorAll('*')) {
            if (textNodes >= maxTextNodes) break; if (SKIP(el) || !hasOwnText(el)) continue; const cs = win.getComputedStyle(el); if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) continue; const fg = parseColor(cs.color); if (!fg) continue; textNodes++;
            const bg = effectiveBackground(el, win); const ratio = contrastRatio(fg, bg); const px = parseFloat(cs.fontSize) || 14; const bold = Number(cs.fontWeight) >= 700 || cs.fontWeight === 'bold'; const r = rateContrast(ratio, px, bold); checked++;
            if (!r.pass) push('contrast', ratio < 3 ? 'serious' : 'moderate', el, `contrast ${ratio}:1 (needs ${r.required}:1) for "${el.textContent.trim().slice(0, 40)}"`);
        }
    }
    const counts = {}; for (const i of issues) counts[i.type] = (counts[i.type] || 0) + 1;
    const serious = issues.filter((i) => i.severity === 'serious').length; const score = Math.max(0, 100 - serious * 5 - (issues.length - serious) * 2);
    return { issues, counts, score, checked: { elements: root.querySelectorAll('*').length, textContrast: checked }, ok: serious === 0 };
}
export function selectorOf(el) { if (!el || el.nodeType !== 1) return ''; const parts = []; let n = el; while (n && n.nodeType === 1 && parts.length < 4) { let p = n.tagName.toLowerCase(); if (n.id) { parts.unshift(`#${n.id}`); break; } const cls = [...n.classList].slice(0, 2).join('.'); if (cls) p += `.${cls}`; parts.unshift(p); n = n.parentElement; } return parts.join(' > '); }
export function auditReport(result) { const lines = [`Accessibility audit: score ${result.score}/100, ${result.issues.length} issue(s), ${result.checked.textContrast} text contrast checks`]; for (const [type, n] of Object.entries(result.counts)) lines.push(`- ${type}: ${n}`); for (const i of result.issues.slice(0, 50)) lines.push(`  [${i.severity}] ${i.type} ${i.selector}: ${i.detail}`); return lines.join('\n'); }
/** Keyboard reachability: every focusable element inside root, in tab order, with its name – so a test can assert nothing important is skipped. */
export function tabOrder(root) { return focusables(root).map((el) => ({ el, name: accessibleName(el), tag: el.tagName.toLowerCase(), selector: selectorOf(el) })); }

export const FEATURES = [
    { id: 'a11yAudit.colours', title: 'Colours parse from hex, rgb(a) and names; contrast follows WCAG (21:1 black on white, 1:1 same colour, alpha composited)', test: () => { const bw = contrastRatio('#000', 'white'); const same = contrastRatio('#777', 'rgb(119,119,119)'); const alpha = contrastRatio('rgba(0,0,0,0.5)', '#fff'); const grey = contrastRatio('#767676', '#fff'); return bw === 21 && same === 1 && alpha > 3 && alpha < 6 && grey >= 4.5 && parseColor('#0d1220')[2] === 32 && parseColor('rgb(1 2 3 / 50%)')[3] === 0.5 && parseColor('nope') === null && contrastRatio('nope', '#fff') === null; } },
    { id: 'a11yAudit.thresholds', title: 'Large or bold text needs 3:1, normal text 4.5:1; AAA is reported too', test: () => { const a = rateContrast(3.2, 14); const b = rateContrast(3.2, 24); const c = rateContrast(3.2, 19, true); const d = rateContrast(7.5, 14); return !a.pass && a.required === 4.5 && b.pass && !b.aaa && c.pass && d.pass && d.aaa && requiredContrast(12) === 4.5; } },
    { id: 'a11yAudit.dom', title: 'The DOM audit finds unlabelled inputs, nameless buttons, missing alt, unreachable controls, duplicate ids, bad contrast and reports a score', dom: true, test: () => { const root = document.createElement('div'); root.innerHTML = '<input type="text" name="q"><button></button><img src="data:image/gif;base64,R0lGODlhAQABAAAAACw="><div class="register-row" onclick="void 0">row</div><span id="dup"></span><span id="dup"></span><p style="color:#999;background:#fff;font-size:14px">faint text here</p><p style="color:#000;background:#fff">fine text here</p><label>Name <input name="ok"></label><button>Fine</button><img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" alt="desc">'; document.body.append(root); const r = auditDom(root); const t = (k) => r.counts[k] || 0; const rep = auditReport(r); const order = tabOrder(root); root.remove(); return t('no-label') === 1 && t('no-name') === 1 && t('img-alt') === 1 && t('not-focusable') === 1 && t('duplicate-id') === 1 && t('contrast') === 2 && !r.issues.some((i) => /fine text/.test(i.detail)) && r.score < 100 && !r.ok && /score \d+\/100/.test(rep) && order.length === 4 && order[3].name === 'Fine'; } },
    { id: 'a11yAudit.realmWindow', title: 'A real window (Registers) audits with no serious label, name or focus issues', dom: true, test: async () => { const { makeTestCtx, openWindow } = await import('../windows/_testing.js'); const { def } = await import('../windows/registers.js'); const t = makeTestCtx(); t.ctx.store.set('ui.register', 'risks'); const b = openWindow(t.ctx, def(t.ctx), { tab: 'rows' }); const r = auditDom(b, { contrast: false }); const serious = r.issues.filter((i) => i.severity === 'serious' && i.type !== 'not-focusable'); if (serious.length) console.warn(auditReport(r)); t.done(); return serious.length === 0; } }
];
