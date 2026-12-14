/**
 * Accessibility (programme items 773–800): glove mode, sunlight theme, high
 * contrast, text scale and reduced motion are policy hooks (core/policies.js
 * sets the body classes; the CSS block at the end of realm.css does the rest).
 * This module adds the behaviour: a keyboard-navigation audit and roving
 * tabindex, input-modality tracking for visible focus, skip links, accessible
 * modal dialogs (focus trap, aria-modal, Escape, focus restore), screen-reader
 * form errors, table and chart descriptions, non-colour status glyphs, a
 * reflow check, keyboard move/resize for windows (drag alternative),
 * accessible file upload, captions and transcripts (WebVTT), plain-language
 * error explanations, form draft preservation, accessible recovery copy, and
 * accessibility feedback filed into the feedback register.
 * Lead: call `installA11y(ctx)` once after mountShell (app.js).
 */
import { h, badge } from './ui.js';
import { SOUNDS } from './audio.js';
import { direction, applyDirection, locale } from './i18n.js';

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]):not([type=hidden]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"]), [contenteditable=true]';
const INTERACTIVE = 'a, button, input, select, textarea, [role=button], [role=link], [role=tab], [role=menuitem], [role=option], [onclick], .hot-slot, .micro-btn, .register-row, .programme-row, .alert-row';
export function focusables(root) { return [...root.querySelectorAll(FOCUSABLE)].filter((el) => !el.closest('[hidden], .hidden, [aria-hidden=true]')); }
/** Accessible name as assistive technology would compute it (simplified: aria-label, aria-labelledby, label[for], alt, title, text). */
export function accessibleName(el) {
    if (!el) return '';
    const aria = el.getAttribute && el.getAttribute('aria-label'); if (aria) return aria.trim();
    const by = el.getAttribute && el.getAttribute('aria-labelledby'); if (by) { const doc = el.ownerDocument; const txt = by.split(/\s+/).map((id) => (doc.getElementById(id) || {}).textContent || '').join(' ').trim(); if (txt) return txt; }
    if (el.id && el.ownerDocument) { const lab = el.ownerDocument.querySelector(`label[for="${el.id}"]`); if (lab && lab.textContent.trim()) return lab.textContent.trim(); }
    const wrap = el.closest && el.closest('label'); if (wrap) { const t = [...wrap.childNodes].filter((n) => n !== el).map((n) => n.textContent).join(' ').trim(); if (t) return t; }
    if (el.getAttribute && el.getAttribute('alt')) return el.getAttribute('alt').trim();
    if (el.getAttribute && el.getAttribute('title')) return el.getAttribute('title').trim();
    if (el.tagName === 'INPUT' && el.placeholder) return el.placeholder.trim();
    return (el.textContent || '').replace(/\s+/g, ' ').trim();
}

/* ---------- keyboard navigation audit and roving tabindex (776) ---------- */
export function auditKeyboard(root) {
    const issues = [];
    for (const el of root.querySelectorAll(INTERACTIVE)) {
        if (el.closest('[hidden], .hidden, [aria-hidden=true]')) continue;
        const native = /^(A|BUTTON|INPUT|SELECT|TEXTAREA)$/.test(el.tagName); const ti = el.getAttribute('tabindex');
        if (!native && (ti === null || Number(ti) < 0) && !el.closest('[role=listbox], [role=menu], [role=tablist], .roving')) issues.push({ el, type: 'not-focusable', detail: `${el.tagName.toLowerCase()}.${[...el.classList].join('.')} is clickable but not reachable by keyboard` });
        if (el.tagName === 'A' && !el.getAttribute('href') && ti === null) issues.push({ el, type: 'link-no-href', detail: 'link without href is not focusable' });
        if (!accessibleName(el) && !/^(INPUT)$/.test(el.tagName)) issues.push({ el, type: 'no-name', detail: `${el.tagName.toLowerCase()} has no accessible name` });
    }
    return { issues, ok: issues.length === 0, checked: root.querySelectorAll(INTERACTIVE).length };
}
/** Roving tabindex: one tab stop per group, arrows move within it (toolbars, hotbars, tab strips, card grids). */
export function rovingTabindex(container, { selector = 'button, [role=tab], [role=option], a[href]', orientation = 'both', wrap = true } = {}) {
    const items = () => [...container.querySelectorAll(selector)].filter((el) => !el.disabled && !el.closest('.hidden'));
    const set = (active) => { for (const el of items()) el.tabIndex = el === active ? 0 : -1; };
    const list = items(); if (!list.length) return { dispose() {}, focus() {} }; set(list.find((el) => el.tabIndex === 0) || list[0]); container.classList.add('roving');
    const onKey = (e) => { const keys = orientation === 'vertical' ? ['ArrowDown', 'ArrowUp'] : orientation === 'horizontal' ? ['ArrowRight', 'ArrowLeft'] : ['ArrowRight', 'ArrowLeft', 'ArrowDown', 'ArrowUp']; if (!keys.includes(e.key) && e.key !== 'Home' && e.key !== 'End') return; const l = items(); let i = l.indexOf(e.target); if (i < 0) return; if (e.key === 'Home') i = 0; else if (e.key === 'End') i = l.length - 1; else { const fwd = e.key === 'ArrowRight' || e.key === 'ArrowDown'; i += fwd ? 1 : -1; if (wrap) i = (i + l.length) % l.length; else i = Math.max(0, Math.min(l.length - 1, i)); } set(l[i]); l[i].focus(); e.preventDefault(); e.stopPropagation(); };
    container.addEventListener('keydown', onKey);
    return { dispose() { container.removeEventListener('keydown', onKey); container.classList.remove('roving'); }, focus() { const l = items(); const a = l.find((el) => el.tabIndex === 0) || l[0]; if (a) a.focus(); }, items };
}

/* ---------- visible focus: input modality (777) ---------- */
/** Adds body.kb-nav while the keyboard is driving (Tab/arrows), removes it on pointer use – the CSS shows strong focus rings only then. */
export function trackInputModality(doc = document) {
    const body = doc.body; const onKey = (e) => { if (['Tab', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Enter', ' ', 'Escape'].includes(e.key)) body.classList.add('kb-nav'); }; const onPointer = () => body.classList.remove('kb-nav');
    doc.addEventListener('keydown', onKey, true); doc.addEventListener('pointerdown', onPointer, true);
    return { dispose() { doc.removeEventListener('keydown', onKey, true); doc.removeEventListener('pointerdown', onPointer, true); }, get keyboard() { return body.classList.contains('kb-nav'); } };
}

/* ---------- skip links (778) ---------- */
export const SKIP_TARGETS = [{ id: 'realm-desktop', label: 'Skip to the workspace' }, { id: 'realm-bottom', label: 'Skip to the hotbar' }, { id: 'realm-dock', label: 'Skip to the crew console' }];
export function installSkipLinks(doc = document, targets = SKIP_TARGETS) {
    const existing = doc.querySelector('.skip-links'); if (existing) existing.remove();
    const nav = h('nav', { class: 'skip-links', 'aria-label': 'Skip links' }, targets.filter((t) => doc.getElementById(t.id)).map((t) => h('a', { class: 'skip-link', href: `#${t.id}`, onclick: (e) => { e.preventDefault(); const el = doc.getElementById(t.id); if (!el) return; if (!el.hasAttribute('tabindex')) el.setAttribute('tabindex', '-1'); el.focus(); el.scrollIntoView && el.scrollIntoView({ block: 'start' }); } }, t.label)));
    doc.body.prepend(nav); return nav;
}

/* ---------- accessible modal dialogs (779) ---------- */
let dialogSeq = 0;
/** A focus trap on any container: Tab cycles inside, Escape calls onEscape, focus is restored on release. */
export function trapFocus(container, { onEscape = null, initial = null, restoreTo = null, doc = container.ownerDocument || document } = {}) {
    const previous = restoreTo || doc.activeElement; const first = initial || focusables(container)[0] || container; if (!container.hasAttribute('tabindex') && first === container) container.tabIndex = -1; first.focus();
    const onKey = (e) => { if (e.key === 'Escape') { if (onEscape) { e.preventDefault(); e.stopPropagation(); onEscape(); } return; } if (e.key !== 'Tab') return; const f = focusables(container); if (!f.length) { e.preventDefault(); return; } const i = f.indexOf(doc.activeElement); if (e.shiftKey && (i <= 0)) { e.preventDefault(); f[f.length - 1].focus(); } else if (!e.shiftKey && i === f.length - 1) { e.preventDefault(); f[0].focus(); } };
    const onFocusIn = (e) => { if (!container.contains(e.target)) { const f = focusables(container); (f[0] || container).focus(); } };
    container.addEventListener('keydown', onKey); doc.addEventListener('focusin', onFocusIn);
    return { release() { container.removeEventListener('keydown', onKey); doc.removeEventListener('focusin', onFocusIn); if (previous && previous.focus && doc.contains(previous)) previous.focus(); } };
}
/** Retrofit an existing dialog box (ui.dialog renders `.dialog`): role, aria-modal, labelled title, trap and Escape. */
export function enhanceDialog(box, { onClose = null, restoreTo = null } = {}) {
    const dlg = box.classList.contains('dialog') ? box : box.querySelector('.dialog'); if (!dlg || dlg.dataset.a11y) return null; dlg.dataset.a11y = '1';
    const title = dlg.querySelector('.dialog-title'); const id = `dlg-title-${++dialogSeq}`; if (title) { title.id = title.id || id; dlg.setAttribute('aria-labelledby', title.id); }
    dlg.setAttribute('role', 'dialog'); dlg.setAttribute('aria-modal', 'true');
    const others = [...(dlg.ownerDocument.body.children)].filter((el) => !el.contains(dlg) && !el.hasAttribute('aria-hidden')); for (const el of others) el.setAttribute('aria-hidden', 'true');
    let released = false; let trap = null;
    const release = () => { if (released) return; released = true; trap.release(); for (const el of others) el.removeAttribute('aria-hidden'); };
    trap = trapFocus(dlg, { restoreTo, onEscape: () => { const cancel = [...dlg.querySelectorAll('.dialog-buttons button')].find((b) => /cancel|close|skip|no\b/i.test(b.textContent)) || dlg.querySelector('.dialog-buttons button'); if (onClose) onClose(); else if (cancel) cancel.click(); if (!dlg.isConnected) release(); } });
    const mo = new MutationObserver(() => { if (!dlg.isConnected) { release(); mo.disconnect(); } }); mo.observe(dlg.ownerDocument.body, { childList: true, subtree: true });
    return { release, trap };
}
/** Watch the dialog layer so every ui.dialog() becomes an accessible modal. */
export function watchDialogs(doc = document) {
    const host = doc.getElementById('realm-dialogs') || (() => { const el = doc.createElement('div'); el.id = 'realm-dialogs'; el.className = 'realm-dialogs'; doc.body.append(el); return el; })();
    // ui.dialog() focuses its first control before the observer runs, so remember the last focus outside the dialog layer to restore it.
    let lastOutside = doc.activeElement; const onFocus = (e) => { if (!host.contains(e.target)) lastOutside = e.target; }; doc.addEventListener('focusin', onFocus, true);
    for (const box of host.querySelectorAll('.dialog-backdrop')) enhanceDialog(box, { restoreTo: lastOutside });
    const mo = new MutationObserver((muts) => { for (const m of muts) for (const n of m.addedNodes) if (n.nodeType === 1 && (n.classList.contains('dialog-backdrop') || n.querySelector('.dialog'))) enhanceDialog(n, { restoreTo: lastOutside }); });
    mo.observe(host, { childList: true });
    return { dispose: () => { mo.disconnect(); doc.removeEventListener('focusin', onFocus, true); }, host };
}

/* ---------- screen-reader form errors (780) ---------- */
/** errors: { fieldKey: message }; labels: { fieldKey: label }. Pure summary text for a live region. */
export function describeErrors(errors, labels = {}) { const keys = Object.keys(errors || {}); if (!keys.length) return ''; return `${keys.length} problem${keys.length === 1 ? '' : 's'} with the form: ${keys.map((k) => `${labels[k] || k.replace(/_/g, ' ')} – ${errors[k]}`).join('; ')}.`; }
/** Mark fields invalid with described error text and announce the summary; `fields` maps key → input element. */
export function announceErrors(formEl, errors, { fields = {}, labels = {} } = {}) {
    let live = formEl.querySelector('.form-errors'); if (!live) { live = h('div', { class: 'form-errors', role: 'alert', 'aria-live': 'assertive', tabindex: '-1' }); formEl.prepend(live); }
    for (const el of formEl.querySelectorAll('[aria-invalid=true]')) { el.removeAttribute('aria-invalid'); const d = el.getAttribute('aria-describedby'); if (d) { const err = formEl.querySelector(`#${d}`); if (err && err.classList.contains('field-error')) err.remove(); el.removeAttribute('aria-describedby'); } }
    let n = 0;
    for (const [key, msg] of Object.entries(errors || {})) { const input = fields[key] || formEl.querySelector(`[name="${key}"]`); if (!input) continue; const id = `err-${key}-${++dialogSeq}`; input.setAttribute('aria-invalid', 'true'); input.setAttribute('aria-describedby', id); input.insertAdjacentElement('afterend', h('span', { id, class: 'field-error' }, msg)); n++; }
    live.textContent = describeErrors(errors, labels); if (n) live.focus();
    return { announced: live.textContent, marked: n };
}

/* ---------- accessible tables and chart descriptions (781, 782) ---------- */
export function tableSummary(columns, rows, { title = 'Table' } = {}) { return `${title}: ${rows.length} row${rows.length === 1 ? '' : 's'}, ${columns.length} column${columns.length === 1 ? '' : 's'} (${columns.join(', ')}).`; }
export function enhanceTable(table, { caption = null, columns = null } = {}) {
    const apply = () => {
        const ths = [...table.querySelectorAll('thead th')]; for (const th of ths) if (!th.getAttribute('scope')) th.setAttribute('scope', 'col'); for (const tr of table.querySelectorAll('tbody tr')) { const td = tr.querySelector('td'); if (td && !td.getAttribute('scope')) td.setAttribute('role', 'rowheader'); } const cols = columns || ths.map((t) => t.textContent.replace(/[▲▼]/g, '').trim()); const rows = table.querySelectorAll('tbody tr').length; if (!table.querySelector('caption')) table.prepend(h('caption', { class: 'sr-only' }, caption || tableSummary(cols, Array(rows))));
        for (const th of table.querySelectorAll('th.sortable')) { th.tabIndex = 0; th.setAttribute('role', 'columnheader'); th.setAttribute('aria-sort', th.querySelector('.sort-ind') ? (/▲/.test(th.textContent) ? 'ascending' : 'descending') : 'none'); if (!th.dataset.kb) { th.dataset.kb = '1'; th.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); th.click(); } }); } }
        return { columns: cols, rows };
    };
    const r = apply(); // dataTable re-renders head and body on sort/page, so re-apply whenever the children change
    if (!table.dataset.a11yWatch && typeof MutationObserver !== 'undefined') { table.dataset.a11yWatch = '1'; const mo = new MutationObserver(() => { if (!table.isConnected) { mo.disconnect(); return; } mo.disconnect(); apply(); mo.observe(table, { childList: true }); }); mo.observe(table, { childList: true }); }
    return r;
}
/** A plain-language description of a numeric series for a chart's aria-label / long description. */
export function describeSeries(values, { label = 'Series', unit = '', decimals = 0 } = {}) {
    const v = values.map(Number).filter(Number.isFinite); if (!v.length) return `${label}: no data.`; const f = (x) => `${x.toFixed(decimals)}${unit ? ` ${unit}` : ''}`;
    const max = Math.max(...v); const min = Math.min(...v); const iMax = v.indexOf(max) + 1; const iMin = v.indexOf(min) + 1; const first = v[0]; const last = v[v.length - 1]; const trend = v.length < 2 ? 'single value' : last > first * 1.05 ? 'rises' : last < first * 0.95 ? 'falls' : 'stays level'; const avg = v.reduce((a, b) => a + b, 0) / v.length;
    return `${label}: ${v.length} points, ${trend} from ${f(first)} to ${f(last)}; highest ${f(max)} at point ${iMax}, lowest ${f(min)} at point ${iMin}, average ${f(avg)}.`;
}
export function describeChart(el, text, { title = null } = {}) { el.setAttribute('role', 'img'); el.setAttribute('aria-label', title ? `${title}. ${text}` : text); let desc = el.nextElementSibling; if (!desc || !desc.classList.contains('chart-desc')) { desc = h('p', { class: 'chart-desc sr-only' }); el.insertAdjacentElement('afterend', desc); } desc.textContent = text; return desc; }

/* ---------- non-colour status (783) ---------- */
export const STATUS_GLYPHS = { ok: { glyph: '✔', text: 'pass' }, pass: { glyph: '✔', text: 'pass' }, bad: { glyph: '✘', text: 'fail' }, fail: { glyph: '✘', text: 'fail' }, warn: { glyph: '⚠', text: 'warning' }, pending: { glyph: '…', text: 'pending' }, info: { glyph: 'ℹ', text: 'info' }, accent: { glyph: '●', text: 'active' }, neutral: { glyph: '○', text: '' }, gold: { glyph: '★', text: 'highlight' } };
export function statusGlyph(kind) { return STATUS_GLYPHS[kind] || STATUS_GLYPHS.neutral; }
/** A badge that never relies on colour alone: glyph + text, with the status spoken for screen readers. */
export function statusBadge(text, kind = 'neutral') { const g = statusGlyph(kind); const b = badge('', kind); b.classList.add('status-badge'); b.append(h('span', { class: 'status-glyph', 'aria-hidden': 'true' }, g.glyph), ' ', text, g.text ? h('span', { class: 'sr-only' }, ` (${g.text})`) : null); return b; }

/* ---------- reflow at 320 px (786) ---------- */
/** Elements that force horizontal scrolling at the current width (ignoring those that scroll themselves). */
export function reflowCheck(root, { width = null } = {}) {
    const limit = width || root.clientWidth; const overflowing = [];
    const walk = (el) => { const cs = el.ownerDocument.defaultView.getComputedStyle(el); const scrolls = /(auto|scroll)/.test(cs.overflowX); if (!scrolls && el.scrollWidth > el.clientWidth + 1 && el.clientWidth > 0) overflowing.push({ el, scrollWidth: el.scrollWidth, clientWidth: el.clientWidth }); if (!scrolls) for (const c of el.children) walk(c); };
    walk(root);
    return { ok: root.scrollWidth <= limit + 1 && overflowing.length === 0, width: limit, scrollWidth: root.scrollWidth, overflowing };
}
export function prefersReducedMotion(windowLike = typeof window !== 'undefined' ? window : null) { try { return Boolean(windowLike && windowLike.matchMedia && windowLike.matchMedia('(prefers-reduced-motion: reduce)').matches); } catch { return false; } }
/** Honour the OS preference (787): when the user asks the OS for less motion and the policy is still at its default, switch it on. */
export function syncReducedMotion(ctx, windowLike) { if (!ctx.policies || !prefersReducedMotion(windowLike) || !ctx.policies.isDefault('realm.reducedMotion')) return false; ctx.policies.set('realm.reducedMotion', true, { reason: 'prefers-reduced-motion' }); ctx.bus.emit('policies:changed', { id: 'realm.reducedMotion' }); return true; }

/* ---------- keyboard move/resize for windows (788) ---------- */
export const WINDOW_KEYS = { move: 'Alt+Arrow', resize: 'Alt+Shift+Arrow', step: 24 };
export function keyboardWindowControls(ctx, { doc = document, step = WINDOW_KEYS.step } = {}) {
    const wm = ctx.wm; if (!wm) return { dispose() {} };
    const onKey = (e) => { if (!e.altKey || !/^Arrow(Up|Down|Left|Right)$/.test(e.key)) return; const winEl = e.target.closest ? e.target.closest('.win') : null; const win = winEl ? wm.windows.get(winEl.dataset.win) : wm.topWindow(); if (!win) return; const dx = e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0; const dy = e.key === 'ArrowUp' ? -step : e.key === 'ArrowDown' ? step : 0; if (e.shiftKey) wm.resize(win.id, win.rect.w + dx, win.rect.h + dy); else wm.move(win.id, win.rect.x + dx, win.rect.y + dy); e.preventDefault(); e.stopPropagation(); win.el.setAttribute('aria-description', `${e.shiftKey ? 'Resized' : 'Moved'} to ${Math.round(win.rect.x)}, ${Math.round(win.rect.y)}, ${Math.round(win.rect.w)} by ${Math.round(win.rect.h)}`); };
    doc.addEventListener('keydown', onKey, true);
    const describe = () => { for (const win of wm.windows.values()) if (!win.el.dataset.kbHint) { win.el.dataset.kbHint = '1'; win.el.tabIndex = -1; const t = win.el.querySelector('.win-title'); if (t) t.setAttribute('title', `Drag, or Alt+Arrows to move and Alt+Shift+Arrows to resize`); } };
    describe(); const off = ctx.bus.on('wm:open', describe);
    return { dispose() { doc.removeEventListener('keydown', onKey, true); off(); } };
}

/* ---------- accessible file upload (789) ---------- */
export function fileUploadControl({ accept = '.pdf,.jpg,.jpeg,.png', multiple = true, label = 'Upload documents', onFiles = null, maxMb = 50 } = {}) {
    const id = `file-${++dialogSeq}`; const hint = h('span', { id: `${id}-hint`, class: 'field-hint' }, `Accepted: ${accept.split(',').map((s) => s.trim().replace(/^\./, '').toUpperCase()).join(', ')} · up to ${maxMb} MB each`);
    const status = h('span', { class: 'upload-status', role: 'status', 'aria-live': 'polite' }, 'No files chosen');
    const input = h('input', { type: 'file', id, accept, multiple: multiple ? '' : null, 'aria-describedby': `${id}-hint`, class: 'file-input' });
    const describe = (files) => { const list = [...files]; const tooBig = list.filter((f) => f.size > maxMb * 1048576); status.textContent = !list.length ? 'No files chosen' : `${list.length} file${list.length === 1 ? '' : 's'} chosen: ${list.map((f) => f.name).join(', ')}${tooBig.length ? `. ${tooBig.length} too large and skipped` : ''}`; const ok = list.filter((f) => !tooBig.includes(f)); if (onFiles && ok.length) onFiles(ok); return ok; };
    input.addEventListener('change', () => describe(input.files || []));
    const button = h('button', { type: 'button', class: 'btn small', onclick: () => input.click() }, 'Choose files');
    const zone = h('div', { class: 'upload-zone', role: 'group', 'aria-label': label }, h('label', { for: id, class: 'field-label' }, label), input, button, hint, status);
    zone.addEventListener('dragover', (e) => { e.preventDefault(); zone.classList.add('drag'); }); zone.addEventListener('dragleave', () => zone.classList.remove('drag')); zone.addEventListener('drop', (e) => { e.preventDefault(); zone.classList.remove('drag'); if (e.dataTransfer && e.dataTransfer.files) describe(e.dataTransfer.files); });
    return Object.assign(zone, { describe, input, status });
}

/* ---------- captions and transcripts (790, 791, and realm audio captions 493) ---------- */
export const CUE_CAPTIONS = { click: '[click]', open: '[window opens]', close: '[window closes]', reward: '[reward chime]', levelup: '[level-up fanfare]', achievement: '[achievement fanfare]', step: '[footsteps]', error: '[error buzz]', greet: '[greeting chime]', rain: '[rain]', fire: '[campfire crackling]', day: '[daytime birdsong]', night: '[night crickets]' };
export function captionFor(cue) { return CUE_CAPTIONS[cue] || `[${cue}]`; }
const vttTime = (s) => { const ms = Math.round(s * 1000); const hh = Math.floor(ms / 3600000); const mm = Math.floor((ms % 3600000) / 60000); const ss = Math.floor((ms % 60000) / 1000); return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}.${String(ms % 1000).padStart(3, '0')}`; };
/** cues: [{ start, end, text, speaker? }] → WebVTT text. */
export function toVtt(cues) { return `WEBVTT\n\n${cues.map((c, i) => `${i + 1}\n${vttTime(c.start)} --> ${vttTime(c.end)}\n${c.speaker ? `<v ${c.speaker}>` : ''}${c.text}`).join('\n\n')}\n`; }
export function parseVtt(text) { const blocks = String(text).replace(/\r/g, '').split(/\n\n+/).slice(1); const cues = []; for (const b of blocks) { const lines = b.split('\n').filter(Boolean); const ti = lines.findIndex((l) => l.includes('-->')); if (ti < 0) continue; const [a, bb] = lines[ti].split('-->').map((s) => s.trim()); const toS = (t) => { const p = t.split(':').map(Number); return p.length === 3 ? p[0] * 3600 + p[1] * 60 + p[2] : p[0] * 60 + p[1]; }; const body = lines.slice(ti + 1).join('\n'); const m = body.match(/^<v ([^>]+)>(.*)$/s); cues.push({ start: toS(a), end: toS(bb), speaker: m ? m[1] : null, text: m ? m[2] : body }); } return cues; }
export function transcriptList(cues) { return h('ol', { class: 'transcript', 'aria-label': 'Transcript' }, cues.map((c) => h('li', {}, h('time', { datetime: `PT${Math.round(c.start)}S` }, vttTime(c.start).slice(3, 8)), ' ', c.speaker ? h('b', {}, `${c.speaker}: `) : null, c.text))); }
/** A live caption strip for the synthesised audio cues (policy realm.audioCaptions). */
export function captionStrip({ host = document.body, timeoutMs = 1800 } = {}) { const el = h('div', { class: 'caption-strip', role: 'status', 'aria-live': 'polite' }); host.append(el); let timer = null; return { el, show(cue) { el.textContent = captionFor(cue); el.classList.add('on'); if (timer) clearTimeout(timer); timer = setTimeout(() => el.classList.remove('on'), timeoutMs); return el.textContent; }, dispose() { if (timer) clearTimeout(timer); el.remove(); } }; }
/** Wrap an audio API so every cue also shows a caption when the policy is on. */
export function captionedAudio(audio, { enabled = () => true, strip }) { return new Proxy(audio, { get(target, prop) { if (prop === 'play') return (name) => { const r = target.play(name); if (enabled()) strip.show(name); return r; }; if (prop === 'loop') return (name, on = true) => { const r = target.loop(name, on); if (on && enabled()) strip.show(name); return r; }; return target[prop]; } }); }

/* ---------- plain-language error explanations (792) ---------- */
export const PLAIN_ERRORS = [
    { match: /network|fetch|Failed to fetch|ECONN|offline|HTTP 5\d\d/i, title: 'The connection failed', explain: 'The app could not reach the server. Your work is kept on this device.', fix: 'Check your connection and try again; queued changes sync automatically.' },
    { match: /HTTP 40[13]|forbidden|unauthori[sz]ed|permission/i, title: 'You are not allowed to do that', explain: 'Your account does not have permission for this action.', fix: 'Ask an administrator for access, or sign in with a different account.' },
    { match: /HTTP 404|not found/i, title: 'That item is missing', explain: 'The thing you asked for does not exist or was deleted.', fix: 'Go back and choose it again from the list.' },
    { match: /quota|storage|QuotaExceeded/i, title: 'Storage is full', explain: 'This device has no room for more offline data.', fix: 'Remove downloaded projects you no longer need in Settings › Offline.' },
    { match: /conflict/i, title: 'Someone else changed this too', explain: 'Your change and another person\'s change touch the same record.', fix: 'Open the conflict and choose which values to keep, field by field.' },
    { match: /required|must be|invalid|one of/i, title: 'Something in the form needs attention', explain: 'A field is empty or has a value that does not fit.', fix: 'Fix the highlighted fields and try again.' },
    { match: /timeout|timed out/i, title: 'It took too long', explain: 'The server did not answer in time.', fix: 'Try again in a moment.' },
    { match: /webgl|context lost|graphics/i, title: 'The 3D world stopped drawing', explain: 'The graphics driver reset or the device ran out of graphics memory.', fix: 'The world restarts itself; if it keeps happening, choose a lower graphics preset.' },
    { match: /camera|getUserMedia|NotAllowed/i, title: 'The camera is not available', explain: 'The browser did not grant camera access.', fix: 'Allow the camera in the browser\'s site settings, or type the number instead.' },
    { match: /backup|Not a SolarFlow/i, title: 'That file is not a backup', explain: 'The file you chose is not a SolarFlow Realm backup.', fix: 'Choose a file exported from Settings › Export backup.' }
];
export function explainError(error) { const msg = String(error && error.message ? error.message : error || ''); const hit = PLAIN_ERRORS.find((p) => p.match.test(msg)); return { title: hit ? hit.title : 'Something went wrong', explain: hit ? hit.explain : 'The app hit a problem it did not expect.', fix: hit ? hit.fix : 'Try again; if it keeps happening, send a support ticket with the diagnostic bundle.', technical: msg, known: Boolean(hit) }; }
export function errorPanel(error) { const e = explainError(error); return h('div', { class: 'plain-error', role: 'alert' }, h('b', {}, e.title), h('p', {}, e.explain), h('p', {}, h('b', {}, 'What to do: '), e.fix), h('details', {}, h('summary', {}, 'Technical details'), h('code', { class: 'mono' }, e.technical))); }

/* ---------- form draft preservation (793) ---------- */
export function formDrafts(store, { now = () => Date.now(), maxAgeMs = 7 * 86400000 } = {}) {
    const path = (id) => `drafts.${String(id).replace(/[.\s]/g, '_')}`; // ids with dots must not nest in the store
    return {
        save(id, values) { store.set(path(id), { values, at: now() }); return true; },
        load(id) { const d = store.get(path(id)); if (!d) return null; if (now() - d.at > maxAgeMs) { store.set(path(id), undefined); return null; } return d.values; },
        clear(id) { store.set(path(id), undefined); },
        list() { return Object.entries(store.get('drafts') || {}).filter(([, d]) => d && d.values).map(([id, d]) => ({ id, at: d.at, fields: Object.keys(d.values).length })); },
        /** Bind a form: restore the saved draft, save on input (debounced), clear on submit. */
        bind(formEl, id, { debounceMs = 300, setTimeoutFn = (fn, ms) => globalThis.setTimeout(fn, ms) } = {}) {
            const controls = () => [...formEl.querySelectorAll('input[name], select[name], textarea[name]')];
            const read = () => Object.fromEntries(controls().map((c) => [c.name, c.type === 'checkbox' ? c.checked : c.value]));
            const saved = this.load(id); let restored = 0; if (saved) for (const c of controls()) if (c.name in saved) { if (c.type === 'checkbox') c.checked = Boolean(saved[c.name]); else c.value = saved[c.name]; restored++; }
            let timer = null; const onInput = () => { if (timer) clearTimeout(timer); timer = setTimeoutFn(() => { timer = null; this.save(id, read()); }, debounceMs); };
            formEl.addEventListener('input', onInput); formEl.addEventListener('change', onInput); formEl.addEventListener('submit', () => this.clear(id));
            return { restored, flush: () => { if (timer) clearTimeout(timer); this.save(id, read()); }, dispose: () => { formEl.removeEventListener('input', onInput); formEl.removeEventListener('change', onInput); } };
        }
    };
}

/* ---------- accessible authentication recovery (795) ---------- */
export const RECOVERY_COPY = { intro: 'Choose one way to get back in. Each step is explained in plain words, works with a keyboard and a screen reader, and never relies on reading an image.', email: 'We email you a one-time link. Open it on this device within 15 minutes.', sms: 'We text a six-digit code to the phone ending in the digits shown. Enter it below; you can ask for a new one.', codes: 'Use one of the recovery codes you saved when you set up your account. Each code works once.', admin: 'Ask an administrator in your organisation to reset your access; they will confirm who you are first.' };
export function recoveryPlan({ hasEmail = true, hasPhone = false, hasCodes = false, hasAdmin = true } = {}) { const opts = []; if (hasEmail) opts.push({ id: 'email', label: 'Email me a sign-in link', text: RECOVERY_COPY.email }); if (hasPhone) opts.push({ id: 'sms', label: 'Text me a code', text: RECOVERY_COPY.sms }); if (hasCodes) opts.push({ id: 'codes', label: 'Use a recovery code', text: RECOVERY_COPY.codes }); if (hasAdmin) opts.push({ id: 'admin', label: 'Ask an administrator', text: RECOVERY_COPY.admin }); return { intro: RECOVERY_COPY.intro, options: opts, recommended: opts[0] ? opts[0].id : null }; }
export function recoveryForm(plan, { onChoose = null } = {}) { const name = `recovery-${++dialogSeq}`; return h('form', { class: 'recovery-form', 'aria-labelledby': `${name}-title`, onsubmit: (e) => { e.preventDefault(); const picked = e.target.querySelector('input:checked'); if (picked && onChoose) onChoose(picked.value); } }, h('h3', { id: `${name}-title` }, 'Recover your access'), h('p', {}, plan.intro), h('fieldset', {}, h('legend', {}, 'How would you like to recover?'), plan.options.map((o, i) => h('label', { class: 'field inline recovery-option' }, h('input', { type: 'radio', name, value: o.id, checked: i === 0 ? '' : null, 'aria-describedby': `${name}-${o.id}` }), h('span', {}, h('b', {}, o.label), h('span', { id: `${name}-${o.id}`, class: 'field-hint' }, ` ${o.text}`))))), h('button', { type: 'submit', class: 'btn primary' }, 'Continue')); }

/* ---------- accessibility feedback into the registers (800) ---------- */
export const A11Y_ISSUE_KINDS = ['keyboard', 'screen reader', 'contrast', 'text size', 'motion', 'captions', 'touch target', 'other'];
export function fileA11yFeedback(registers, { page, issue, kind = 'other', assistiveTech = '', severity = 'medium', contact = '' }) { if (!issue || !issue.trim()) return { ok: false, errors: { issue: 'required' } }; const text = `[accessibility · ${kind} · ${severity}] ${page ? `${page}: ` : ''}${issue.trim()}${assistiveTech ? ` (using ${assistiveTech})` : ''}${contact ? ` – contact ${contact}` : ''}`; const r = registers.add('feedback', { kind: 'feedback', text, votes: 0, status: 'new' }); return r.ok ? { ok: true, row: r.row, text } : r; }
export function a11yFeedbackForm(registers, { page = '', onFiled = null } = {}) { const kind = h('select', { class: 'input', name: 'kind', 'aria-label': 'Kind of problem' }, A11Y_ISSUE_KINDS.map((k) => h('option', { value: k }, k))); const issue = h('textarea', { class: 'input', name: 'issue', rows: 3, required: '', 'aria-required': 'true' }); const at = h('input', { class: 'input', name: 'assistiveTech', type: 'text' }); const status = h('div', { class: 'form-errors', role: 'status', 'aria-live': 'polite' }); const form = h('form', { class: 'a11y-feedback', onsubmit: (e) => { e.preventDefault(); const r = fileA11yFeedback(registers, { page, issue: issue.value, kind: kind.value, assistiveTech: at.value }); if (!r.ok) { announceErrors(form, r.errors, { fields: { issue }, labels: { issue: 'What went wrong' } }); return; } status.textContent = 'Thank you – your accessibility report is filed in the feedback register.'; issue.value = ''; if (onFiled) onFiled(r); } }, status, h('label', { class: 'field' }, h('span', { class: 'field-label' }, 'Kind of problem'), kind), h('label', { class: 'field' }, h('span', { class: 'field-label' }, 'What went wrong *'), issue), h('label', { class: 'field' }, h('span', { class: 'field-label' }, 'Assistive technology (optional)'), at), h('button', { type: 'submit', class: 'btn primary small' }, 'Send accessibility feedback')); return form; }

/** Install everything on a running app. Lead: `installA11y(ctx)` after mountShell. */
export function installA11y(ctx, { doc = typeof document !== 'undefined' ? document : null, windowLike = typeof window !== 'undefined' ? window : null } = {}) {
    if (!doc) return null;
    const parts = { modality: trackInputModality(doc), skip: installSkipLinks(doc), dialogs: watchDialogs(doc), windows: keyboardWindowControls(ctx, { doc }), hotbar: null, captions: null };
    const hotbar = doc.querySelector('#realm-bottom .hotbar'); if (hotbar) parts.hotbar = rovingTabindex(hotbar, { selector: '.hot-slot', orientation: 'horizontal' });
    applyDirection(doc, locale()); syncReducedMotion(ctx, windowLike);
    if (ctx.audio && ctx.policies) { const strip = captionStrip({ host: doc.body }); parts.captions = strip; ctx.audio = captionedAudio(ctx.audio, { enabled: () => ctx.policies.get('realm.audioCaptions'), strip }); }
    ctx.bus.on('policies:changed', () => applyDirection(doc, locale()));
    return { ...parts, audit: () => auditKeyboard(doc.body), dispose() { parts.modality.dispose(); parts.dialogs.dispose(); parts.windows.dispose(); if (parts.hotbar) parts.hotbar.dispose(); if (parts.captions) parts.captions.dispose(); parts.skip.remove(); } };
}

/* ---------- self-tests ---------- */
const mem = () => { const data = {}; return { get(p, f) { const v = p.split('.').reduce((o, k) => (o && typeof o === 'object' ? o[k] : undefined), data); return v === undefined ? f : v; }, set(p, v) { const ks = p.split('.'); let o = data; for (const k of ks.slice(0, -1)) { if (!o[k] || typeof o[k] !== 'object') o[k] = {}; o = o[k]; } if (v === undefined) delete o[ks[ks.length - 1]]; else o[ks[ks.length - 1]] = v; return v; }, push(p, item, limit) { const l = [...(this.get(p) || []), item]; if (l.length > limit) l.splice(0, l.length - limit); return this.set(p, l); } }; };
const press = (el, key, extra = {}) => el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...extra }));
export const FEATURES = [
    { id: 'a11y.describeErrors', title: 'Form errors become one spoken summary naming each field and its problem', test: () => { const s = describeErrors({ title: 'required', due: 'must be a date' }, { title: 'Title' }); return s === '2 problems with the form: Title – required; due – must be a date.' && describeErrors({}) === ''; } },
    { id: 'a11y.describeSeries', title: 'Chart descriptions state trend, extremes and average in words', test: () => { const d = describeSeries([3, 5, 9, 4, 12, 11], { label: 'Yield', unit: 'kWh' }); return /Yield: 6 points, rises from 3 kWh to 11 kWh; highest 12 kWh at point 5, lowest 3 kWh at point 1, average 7 kWh/.test(d) && describeSeries([], { label: 'X' }) === 'X: no data.' && /falls/.test(describeSeries([10, 2])) && tableSummary(['a', 'b'], [1, 2, 3]) === 'Table: 3 rows, 2 columns (a, b).'; } },
    { id: 'a11y.statusGlyphs', title: 'Every status kind has a glyph and a word so colour is never the only signal', test: () => Object.values(STATUS_GLYPHS).every((g) => g.glyph) && statusGlyph('bad').glyph === '✘' && statusGlyph('ok').text === 'pass' && statusGlyph('nope').glyph === '○' },
    { id: 'a11y.captions', title: 'Audio cues map to captions, cues round-trip through WebVTT with speakers', test: () => { const cues = [{ start: 0, end: 1.5, text: 'Welcome to Solarhaven', speaker: 'Atlas' }, { start: 61.25, end: 63, text: 'Press E to talk' }]; const vtt = toVtt(cues); const back = parseVtt(vtt); return SOUNDS.every((s) => captionFor(s).startsWith('[')) && captionFor('rain') === '[rain]' && /00:01:01\.250 --> 00:01:03\.000/.test(vtt) && back.length === 2 && back[0].speaker === 'Atlas' && back[0].text === 'Welcome to Solarhaven' && back[1].start === 61.25 && back[1].speaker === null; } },
    { id: 'a11y.plainErrors', title: 'Errors get a plain-language title, explanation and next step; unknown ones still get guidance', test: () => { const n = explainError(new Error('Failed to fetch')); const p = explainError('HTTP 403'); const q = explainError({ message: 'QuotaExceededError' }); const u = explainError('wat'); return n.title === 'The connection failed' && /sync automatically/.test(n.fix) && /not allowed/.test(p.title) && /Storage is full/.test(q.title) && !u.known && /support ticket/.test(u.fix) && u.technical === 'wat'; } },
    { id: 'a11y.drafts', title: 'Form drafts save, restore, expire after a week and clear', test: () => { let now = 1000; const d = formDrafts(mem(), { now: () => now }); d.save('jobs.new', { customer: 'Ada', kw: 6.6 }); const back = d.load('jobs.new'); const listed = d.list(); now += 8 * 86400000; const gone = d.load('jobs.new'); d.save('x', { a: 1 }); d.clear('x'); return back.customer === 'Ada' && listed.length === 1 && listed[0].fields === 2 && gone === null && d.load('x') === null && d.list().length === 0; } },
    { id: 'a11y.recoveryPlan', title: 'Recovery offers only the methods the account has, in plain words, keyboard and screen-reader friendly', test: () => { const p = recoveryPlan({ hasEmail: true, hasPhone: true, hasCodes: false }); const q = recoveryPlan({ hasEmail: false, hasPhone: false, hasCodes: true, hasAdmin: false }); return p.options.map((o) => o.id).join() === 'email,sms,admin' && p.recommended === 'email' && /never relies on reading an image/.test(p.intro) && q.options.length === 1 && q.options[0].id === 'codes'; } },
    { id: 'a11y.feedbackRegister', title: 'Accessibility feedback is filed into the feedback register, tagged with kind and severity; empty reports are refused', test: async () => { const { Registers } = await import('./registers.js'); const r = new Registers({ store: mem(), now: () => 1 }); const ok = fileA11yFeedback(r, { page: 'Jobs', issue: 'Cannot reach the stage buttons with Tab', kind: 'keyboard', assistiveTech: 'NVDA' }); const bad = fileA11yFeedback(r, { page: 'Jobs', issue: '  ' }); return ok.ok && /\[accessibility · keyboard · medium\] Jobs: Cannot reach/.test(ok.text) && /NVDA/.test(ok.row.text) && r.count('feedback') === 1 && !bad.ok && bad.errors.issue === 'required'; } },
    { id: 'a11y.directionSync', title: 'Text direction follows the locale and the sync helper honours the OS reduced-motion preference once', test: async () => { const { createContext } = await import('./context.js'); const ctx = createContext(); const win = { matchMedia: () => ({ matches: true }) }; const a = syncReducedMotion(ctx, win); const b = syncReducedMotion(ctx, win); const no = syncReducedMotion(createContext(), { matchMedia: () => ({ matches: false }) }); return a && ctx.policies.get('realm.reducedMotion') === true && !b && !no && direction('ar') === 'rtl' && direction('en') === 'ltr' && !prefersReducedMotion(null); } },
    { id: 'a11y.keyboardAudit', title: 'The keyboard audit flags clickable elements that cannot be reached or have no name; roving tabindex makes one tab stop with arrow movement', dom: true, test: () => { const root = h('div', {}, h('div', { class: 'register-row', onclick: () => {} }, 'row'), h('button', {}, ''), h('button', {}, 'Fine'), h('a', { href: '#' }, 'Link')); document.body.append(root); const a = auditKeyboard(root); const bar = h('div', {}, h('button', {}, 'A'), h('button', {}, 'B'), h('button', {}, 'C')); document.body.append(bar); const r = rovingTabindex(bar, { orientation: 'horizontal' }); const [b1, b2, b3] = bar.querySelectorAll('button'); b1.focus(); press(b1, 'ArrowRight'); const second = document.activeElement === b2 && b2.tabIndex === 0 && b1.tabIndex === -1; press(b2, 'ArrowLeft'); press(b1, 'ArrowLeft'); const wrapped = document.activeElement === b3; press(b3, 'Home'); const home = document.activeElement === b1; r.dispose(); root.remove(); bar.remove(); return a.issues.some((i) => i.type === 'not-focusable') && a.issues.some((i) => i.type === 'no-name') && a.issues.length === 2 && second && wrapped && home; } },
    { id: 'a11y.modality', title: 'Keyboard use switches the body into visible-focus mode; pointer use switches it off', dom: true, test: () => { const m = trackInputModality(document); document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab' })); const kb = m.keyboard; document.dispatchEvent(new PointerEvent('pointerdown')); const ptr = !m.keyboard; m.dispose(); return kb && ptr; } },
    { id: 'a11y.skipLinks', title: 'Skip links are the first thing in the page and move focus to the workspace', dom: true, test: () => { const main = h('main', { id: 'skip-test-main' }, 'x'); document.body.append(main); const nav = installSkipLinks(document, [{ id: 'skip-test-main', label: 'Skip to the workspace' }, { id: 'skip-test-missing', label: 'nope' }]); const first = document.body.firstElementChild === nav && nav.querySelectorAll('a').length === 1; nav.querySelector('a').click(); const ok = first && document.activeElement === main && main.getAttribute('tabindex') === '-1'; nav.remove(); main.remove(); return ok; } },
    { id: 'a11y.modalDialog', title: 'Dialogs get role, aria-modal and a labelled title; Tab is trapped, Escape closes, focus returns', dom: true, test: async () => { const { dialog } = await import('./ui.js'); const outside = h('button', {}, 'outside'); document.body.append(outside); outside.focus(); const w = watchDialogs(document); const p = dialog({ title: 'Trap me', body: h('div', {}, h('input', { type: 'text' })), buttons: [{ id: 'cancel', label: 'Cancel' }, { id: 'ok', label: 'OK', primary: true }] }); await new Promise((r) => setTimeout(r, 0)); const dlg = document.querySelector('#realm-dialogs .dialog'); const attrs = dlg.getAttribute('aria-modal') === 'true' && dlg.getAttribute('role') === 'dialog' && document.getElementById(dlg.getAttribute('aria-labelledby')).textContent === 'Trap me'; const btns = dlg.querySelectorAll('button'); btns[1].focus(); press(btns[1], 'Tab'); const cycled = document.activeElement === dlg.querySelector('input'); press(dlg, 'Escape'); const choice = await p; await new Promise((r) => setTimeout(r, 0)); const restored = document.activeElement === outside && !outside.hasAttribute('aria-hidden'); w.dispose(); outside.remove(); return attrs && cycled && choice === 'cancel' && restored; } },
    { id: 'a11y.formErrors', title: 'Invalid fields get aria-invalid and a described error; the summary is announced in an alert region', dom: true, test: () => { const title = h('input', { name: 'title' }); const due = h('input', { name: 'due' }); const form = h('form', {}, title, due); document.body.append(form); const r = announceErrors(form, { title: 'required', due: 'must be a date' }, { labels: { title: 'Title' } }); const ok = r.marked === 2 && title.getAttribute('aria-invalid') === 'true' && document.getElementById(title.getAttribute('aria-describedby')).textContent === 'required' && /2 problems/.test(form.querySelector('[role=alert]').textContent); announceErrors(form, {}); const cleared = !title.hasAttribute('aria-invalid') && !form.querySelector('.field-error'); form.remove(); return ok && cleared; } },
    { id: 'a11y.tablesCharts', title: 'Tables get captions, column scopes and keyboard-sortable headers; charts get a role and a spoken description', dom: true, test: async () => { const { dataTable, sparkline } = await import('./ui.js'); const t = dataTable({ columns: [{ key: 'a', label: 'Alpha' }, { key: 'b', label: 'Beta' }], rows: [{ a: 2, b: 1 }, { a: 1, b: 2 }], searchable: false }); document.body.append(t.el); const table = t.el.querySelector('table'); const r = enhanceTable(table, { caption: 'Results' }); const th0 = table.querySelector('th.sortable'); const before = th0.getAttribute('scope') === 'col' && th0.tabIndex === 0 && th0.getAttribute('aria-sort') === 'none'; press(th0, 'Enter'); await new Promise((res) => setTimeout(res, 0)); const th = table.querySelector('th.sortable'); const sorted = table.querySelector('tbody td').textContent === '1' && th.getAttribute('aria-sort') === 'ascending' && th.tabIndex === 0; const sv = sparkline([1, 2, 3]); document.body.append(sv); const d = describeChart(sv, describeSeries([1, 2, 3], { label: 'Trend' }), { title: 'Yield' }); const ok = r.columns.join() === 'Alpha,Beta' && table.querySelector('caption').textContent === 'Results' && before && sorted && sv.getAttribute('role') === 'img' && /Yield\. Trend: 3 points/.test(sv.getAttribute('aria-label')) && d.classList.contains('sr-only'); t.el.remove(); sv.remove(); d.remove(); return ok; } },
    { id: 'a11y.statusBadge', title: 'Status badges carry a glyph and screen-reader text, not just a colour', dom: true, test: () => { const b = statusBadge('Checklist', 'bad'); return b.querySelector('.status-glyph').textContent === '✘' && /\(fail\)/.test(b.querySelector('.sr-only').textContent) && b.classList.contains('badge-bad'); } },
    { id: 'a11y.reflow320', title: 'At 320 px wide a window with a data table and form does not overflow horizontally', dom: true, test: async () => { const { makeTestCtx, openWindow } = await import('../windows/_testing.js'); const { dataTable } = await import('./ui.js'); const t = makeTestCtx(); t.root.style.width = '320px'; t.ctx.wm.viewportFn = () => ({ w: 320, h: 600 }); const body = openWindow(t.ctx, { id: 'reflow-test', title: 'Reflow', width: 900, height: 500, render: (b) => { b.append(h('div', { class: 'grid cols-3' }, h('label', { class: 'field' }, h('span', { class: 'field-label' }, 'A very long label for a field'), h('input', { class: 'input' })), h('label', { class: 'field' }, 'B', h('input', { class: 'input' })), h('label', { class: 'field' }, 'C', h('input', { class: 'input' }))), dataTable({ columns: ['one', 'two', 'three', 'four', 'five', 'six'].map((k) => ({ key: k, label: `Column ${k}` })), rows: [{ one: 'a long cell value here', two: 2, three: 3, four: 4, five: 5, six: 6 }], searchable: false }).el, h('div', { class: 'row' }, h('button', { class: 'btn' }, 'A button with a long label'), h('button', { class: 'btn' }, 'Another long button'), h('button', { class: 'btn' }, 'Third'))); } }); t.ctx.wm.move('reflow-test', 0, 0); t.ctx.wm.resize('reflow-test', 320, 500); await new Promise((r) => setTimeout(r, 0)); const win = t.ctx.wm.windows.get('reflow-test'); const r = reflowCheck(win.el, { width: 320 }); const fits = win.rect.w === 320 && win.el.getBoundingClientRect().right <= 321 && win.body.scrollWidth <= win.body.clientWidth + 1; const ok = r.ok && fits; if (!ok) console.warn('reflow', r.scrollWidth, win.rect, win.body.scrollWidth, r.overflowing.map((o) => `${o.el.className}:${o.scrollWidth}/${o.clientWidth}`)); t.done(); return ok; } },
    { id: 'a11y.keyboardWindows', title: 'Alt+Arrows move the focused window and Alt+Shift+Arrows resize it – the drag alternative', dom: true, test: async () => { const { makeTestCtx, openWindow } = await import('../windows/_testing.js'); const t = makeTestCtx(); openWindow(t.ctx, { id: 'kb-win', title: 'K', render: (b) => b.append(h('button', {}, 'x')) }); const k = keyboardWindowControls(t.ctx, { doc: document }); const win = t.ctx.wm.windows.get('kb-win'); const { x, y, w, h: hh } = win.rect; win.el.querySelector('button').focus(); press(win.el.querySelector('button'), 'ArrowRight', { altKey: true }); press(win.el.querySelector('button'), 'ArrowDown', { altKey: true, shiftKey: true }); const ok = win.rect.x === x + 24 && win.rect.y === y && win.rect.w === w && win.rect.h === hh + 24 && /Resized/.test(win.el.getAttribute('aria-description')); k.dispose(); t.done(); return ok; } },
    { id: 'a11y.fileUpload', title: 'The upload control is a labelled input with a keyboard button, accepted-type hint and spoken selection', dom: true, test: () => { const got = []; const c = fileUploadControl({ accept: '.pdf,.png', onFiles: (f) => got.push(...f), maxMb: 1 }); document.body.append(c); const files = [new File(['a'], 'site.pdf'), new File([new Uint8Array(2 * 1048576)], 'huge.png')]; const ok = c.describe(files); const label = document.querySelector(`label[for="${c.input.id}"]`); const r = label && /Accepted: PDF, PNG/.test(c.textContent) && /2 files chosen: site.pdf, huge.png. 1 too large/.test(c.status.textContent) && ok.length === 1 && got[0].name === 'site.pdf' && c.input.getAttribute('aria-describedby'); c.remove(); return Boolean(r); } },
    { id: 'a11y.transcriptCaptions', title: 'Transcripts render as a timed list and the caption strip shows cue captions when the policy is on', dom: true, test: () => { const list = transcriptList([{ start: 65, end: 66, text: 'Hello', speaker: 'Nova' }]); const strip = captionStrip({ host: document.body, timeoutMs: 5 }); let played = []; let on = true; const audio = captionedAudio({ play: (n) => { played.push(n); return true; }, loop: () => true, stopAll() {} }, { enabled: () => on, strip }); audio.play('reward'); const shown = strip.el.textContent === '[reward chime]' && strip.el.classList.contains('on'); on = false; audio.play('click'); const ok = list.querySelector('time').textContent === '01:05' && /Nova:/.test(list.textContent) && shown && strip.el.textContent === '[reward chime]' && played.join() === 'reward,click'; strip.dispose(); return ok; } },
    { id: 'a11y.recoveryForm', title: 'The recovery form is a labelled fieldset of radio options with descriptions and a submit', dom: true, test: () => { let chosen = null; const f = recoveryForm(recoveryPlan({ hasPhone: true }), { onChoose: (id) => { chosen = id; } }); document.body.append(f); f.querySelectorAll('input[type=radio]')[1].checked = true; f.dispatchEvent(new Event('submit', { cancelable: true })); const ok = f.querySelector('legend') && f.querySelectorAll('input[type=radio]').length === 3 && f.querySelector('input').getAttribute('aria-describedby') && chosen === 'sms'; f.remove(); return Boolean(ok); } },
    { id: 'a11y.feedbackForm', title: 'The accessibility feedback form files into the register and announces errors for an empty report', dom: true, test: async () => { const { makeTestCtx } = await import('../windows/_testing.js'); const t = makeTestCtx(); const f = a11yFeedbackForm(t.ctx.registers, { page: 'Crew' }); document.body.append(f); f.dispatchEvent(new Event('submit', { cancelable: true })); const refused = t.ctx.registers.count('feedback') === 0 && f.querySelector('textarea').getAttribute('aria-invalid') === 'true'; f.querySelector('textarea').value = 'Focus is lost after closing a window'; f.querySelector('select').value = 'screen reader'; f.dispatchEvent(new Event('submit', { cancelable: true })); const filed = t.ctx.registers.count('feedback') === 1 && /screen reader/.test(t.ctx.registers.list('feedback')[0].text) && /filed/.test(f.textContent); f.remove(); t.done(); return refused && filed; } },
    { id: 'a11y.policyStyles', title: 'Large targets, sunlight, high contrast, text scale and reduced motion change the rendered styles', dom: true, test: async () => { const { Policies } = await import('./policies.js'); const store = mem(); const p = new Policies({ store }); const probe = h('div', { style: { position: 'fixed', left: '-9999px' } }, h('button', { class: 'btn' }, 'Btn'), h('div', { class: 'toast' }, 'T')); document.body.append(probe); const cs = (el) => getComputedStyle(el); const h0 = cs(probe.querySelector('.btn')).minHeight; const fs0 = cs(document.body).fontSize; p.set('realm.largeTargets', true); p.set('realm.sunlightTheme', true); p.set('realm.textScale', 1.4); p.set('realm.reducedMotion', true); p.applyHooks(document.body); const big = parseFloat(cs(probe.querySelector('.btn')).minHeight) >= 44; const bg = cs(document.body).backgroundColor === 'rgb(255, 255, 255)'; const scaled = parseFloat(cs(document.body).fontSize) > parseFloat(fs0); const noAnim = parseFloat(cs(probe.querySelector('.toast')).transitionDuration) < 0.01; p.set('realm.largeTargets', false); p.set('realm.sunlightTheme', false); p.set('realm.textScale', 1); p.set('realm.reducedMotion', false); p.set('realm.highContrast', true); p.applyHooks(document.body); const hc = cs(document.body).getPropertyValue('--text').trim() === '#fff'; p.set('realm.highContrast', false); p.applyHooks(document.body); probe.remove(); return h0 !== undefined && big && bg && scaled && noAnim && hc; } }
];
