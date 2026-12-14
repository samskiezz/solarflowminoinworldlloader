/**
 * Field capture (programme items 771, 772): camera document scanning and
 * barcode reading, and voice-to-text field notes.
 * - Camera: `getUserMedia` for the rear camera; frames go to `BarcodeDetector`
 *   when the browser has one (that is where QR codes are read – the pure-JS
 *   fallback below reads 1D codes only, and says so), otherwise to the
 *   scanline decoders here.
 * - Pure-JS decoders: Code 128 (sets A/B/C, shifts, checksum) and EAN-13
 *   (parity-encoded first digit, checksum) from a luminance scanline, with
 *   matching encoders so the self-tests round-trip through a rendered raster.
 * - Documents: four-point perspective crop (homography + inverse warp) and a
 *   flat-bed look (local contrast normalisation) for serial plates and forms.
 * - Voice notes: `SpeechRecognition` where available, a text fallback always.
 * Everything that is not a camera or microphone runs in Node.
 */
import { h } from './ui.js';

/* ---------- Code 128 ---------- */
export const CODE128 = ['212222', '222122', '222221', '121223', '121322', '131222', '122213', '122312', '132212', '221213', '221312', '231212', '112232', '122132', '122231', '113222', '123122', '123221', '223211', '221132', '221231', '213212', '223112', '312131', '311222', '321122', '321221', '312212', '322112', '322211', '212123', '212321', '232121', '111323', '131123', '131321', '112313', '132113', '132311', '211313', '231113', '231311', '112133', '112331', '132131', '113123', '113321', '133121', '313121', '211331', '231131', '213113', '213311', '213131', '311123', '311321', '331121', '312113', '312311', '332111', '314111', '221411', '431111', '111224', '111422', '121124', '121421', '141122', '141221', '112214', '112412', '122114', '122411', '142112', '142211', '241211', '221114', '413111', '241112', '134111', '111242', '121142', '121241', '114212', '124112', '124211', '411212', '421112', '421211', '212141', '214121', '412121', '111143', '111341', '131141', '114113', '114311', '411113', '411311', '113141', '114131', '311141', '411131', '211412', '211214', '211232'];
export const CODE128_STOP = '2331112';
const C128 = { START_A: 103, START_B: 104, START_C: 105, CODE_A: 101, CODE_B: 100, CODE_C: 99, SHIFT: 98, FNC1: 102 };
const widthsOf = (s) => s.split('').map(Number);

/** Encode text as Code 128 (set C for runs of 4+ digits, set B otherwise) → module widths (bar, space, bar, …). */
export function encodeCode128(text) {
    const s = String(text); if (!s.length) throw new Error('empty'); if ([...s].some((c) => c.charCodeAt(0) > 126)) throw new Error('Code 128 B/C covers ASCII 32–126 here');
    const vals = []; let i = 0; let set = null;
    const digitsAhead = (k) => { let n = 0; while (k + n < s.length && /\d/.test(s[k + n])) n++; return n; };
    while (i < s.length) {
        const d = digitsAhead(i);
        if (d >= 4 || (set === 'C' && d >= 2)) { if (set !== 'C') { vals.push(set === null ? C128.START_C : C128.CODE_C); set = 'C'; } vals.push(Number(s.slice(i, i + 2))); i += 2; continue; }
        if (set !== 'B') { vals.push(set === null ? C128.START_B : C128.CODE_B); set = 'B'; }
        const code = s.charCodeAt(i); if (code < 32) vals.push(C128.SHIFT, code + 64); else vals.push(code - 32); i++;
    }
    const check = vals.slice(1).reduce((sum, v, k) => sum + v * (k + 1), vals[0]) % 103;
    return { values: vals, check, widths: [...vals, check].flatMap((v) => widthsOf(CODE128[v])).concat(widthsOf(CODE128_STOP)) };
}
function matchPattern(ws, table) { const key = ws.join(''); const exact = table.indexOf(key); if (exact >= 0) return { value: exact, error: 0 }; let best = -1; let bestErr = Infinity; table.forEach((p, idx) => { let e = 0; for (let k = 0; k < p.length; k++) e += Math.abs(Number(p[k]) - (ws[k] || 0)); if (e < bestErr) { bestErr = e; best = idx; } }); return { value: best, error: bestErr }; }
function normaliseRuns(runs, modules) { const total = runs.reduce((a, b) => a + b, 0); const m = total / modules; return runs.map((r) => Math.min(4, Math.max(1, Math.round(r / m)))); }
/** Decode Code 128 from run lengths (bar first). Returns { text, values, raw } or null. */
export function decodeCode128(runs) {
    if (runs.length < 6 + 7) return null;
    const first = matchPattern(normaliseRuns(runs.slice(0, 6), 11), CODE128); if (first.error > 1 || first.value < C128.START_A) return null;
    const values = [first.value]; let i = 6;
    while (i + 6 <= runs.length) { if (runs.length - i >= 7) { const stop = normaliseRuns(runs.slice(i, i + 7), 13).join(''); if (stop === CODE128_STOP) break; } const m = matchPattern(normaliseRuns(runs.slice(i, i + 6), 11), CODE128); if (m.error > 2) return null; values.push(m.value); i += 6; }
    if (values.length < 3) return null;
    const check = values[values.length - 1]; const body = values.slice(0, -1); const expect = body.slice(1).reduce((sum, v, k) => sum + v * (k + 1), body[0]) % 103; if (check !== expect) return null;
    let set = { 103: 'A', 104: 'B', 105: 'C' }[body[0]]; let shift = null; let text = '';
    for (const v of body.slice(1)) {
        const cur = shift || set; shift = null;
        if (v === C128.CODE_A || v === C128.CODE_B || v === C128.CODE_C) { set = { 101: 'A', 100: 'B', 99: 'C' }[v]; continue; }
        if (v === C128.SHIFT) { shift = set === 'A' ? 'B' : 'A'; continue; } if (v === C128.FNC1 || v > 101) continue;
        if (cur === 'C') text += String(v).padStart(2, '0'); else if (cur === 'B') text += String.fromCharCode(v + 32); else text += String.fromCharCode(v < 64 ? v + 32 : v - 64);
    }
    return { symbology: 'code_128', text, values: body, check };
}

/* ---------- EAN-13 ---------- */
const EAN_L = ['3211', '2221', '2122', '1411', '1132', '1231', '1114', '1312', '1213', '3112']; const EAN_G = ['1123', '1222', '2212', '1141', '2311', '1321', '4111', '2131', '3121', '2113'];
const EAN_PARITY = ['LLLLLL', 'LLGLGG', 'LLGGLG', 'LLGGGL', 'LGLLGG', 'LGGLLG', 'LGGGLL', 'LGLGLG', 'LGLGGL', 'LGGLGL'];
export function ean13Check(d12) { const ds = String(d12).split('').map(Number); const sum = ds.reduce((s, d, i) => s + d * (i % 2 ? 3 : 1), 0); return (10 - (sum % 10)) % 10; }
/** Encode 12 or 13 digits as EAN-13 module widths (starts with a bar). */
export function encodeEan13(digits) {
    let ds = String(digits).replace(/\D/g, ''); if (ds.length === 12) ds += ean13Check(ds); if (ds.length !== 13 || ean13Check(ds.slice(0, 12)) !== Number(ds[12])) throw new Error('EAN-13 needs 12 digits (+ valid check digit)');
    const parity = EAN_PARITY[Number(ds[0])]; const w = [1, 1, 1];
    for (let i = 0; i < 6; i++) w.push(...widthsOf((parity[i] === 'L' ? EAN_L : EAN_G)[Number(ds[i + 1])]));
    w.push(1, 1, 1, 1, 1); for (let i = 7; i < 13; i++) w.push(...widthsOf(EAN_L[Number(ds[i])])); w.push(1, 1, 1);
    return { digits: ds, widths: w };
}
export function decodeEan13(runs) {
    if (runs.length < 59) return null;
    const guard = normaliseRuns(runs.slice(0, 3), 3); if (guard.join('') !== '111') return null;
    let i = 3; const left = []; let parity = '';
    for (let k = 0; k < 6; k++) { const ws = normaliseRuns(runs.slice(i, i + 4), 7); const l = matchPattern(ws, EAN_L); const g = matchPattern(ws, EAN_G); if (Math.min(l.error, g.error) > 1) return null; if (l.error <= g.error) { left.push(l.value); parity += 'L'; } else { left.push(g.value); parity += 'G'; } i += 4; }
    if (normaliseRuns(runs.slice(i, i + 5), 5).join('') !== '11111') return null; i += 5;
    const right = []; for (let k = 0; k < 6; k++) { const m = matchPattern(normaliseRuns(runs.slice(i, i + 4), 7), EAN_L); if (m.error > 1) return null; right.push(m.value); i += 4; }
    if (normaliseRuns(runs.slice(i, i + 3), 3).join('') !== '111') return null;
    const first = EAN_PARITY.indexOf(parity); if (first < 0) return null;
    const digits = `${first}${left.join('')}${right.join('')}`; if (ean13Check(digits.slice(0, 12)) !== Number(digits[12])) return null;
    return { symbology: 'ean_13', text: digits, digits };
}

/* ---------- raster ↔ scanline ---------- */
/** Render module widths to a grayscale raster { width, height, data(Uint8ClampedArray RGBA) } with quiet zones. */
export function renderBarcode(widths, { moduleWidth = 3, height = 40, quiet = 10, noise = 0, random = Math.random } = {}) {
    const modules = widths.reduce((a, b) => a + b, 0) + quiet * 2; const width = Math.round(modules * moduleWidth); const data = new Uint8ClampedArray(width * height * 4).fill(255);
    let x = quiet * moduleWidth; let bar = true;
    for (const w of widths) { if (bar) for (let px = Math.round(x); px < Math.round(x + w * moduleWidth); px++) for (let y = 0; y < height; y++) { const o = (y * width + px) * 4; data[o] = data[o + 1] = data[o + 2] = 0; } x += w * moduleWidth; bar = !bar; }
    if (noise) for (let k = 0; k < data.length; k += 4) { const n = (random() - 0.5) * 2 * noise; data[k] = Math.max(0, Math.min(255, data[k] + n)); data[k + 1] = data[k]; data[k + 2] = data[k]; }
    return { width, height, data };
}
export function luminanceRow(image, y) { const out = new Float32Array(image.width); const row = Math.max(0, Math.min(image.height - 1, Math.round(y))); for (let x = 0; x < image.width; x++) { const o = (row * image.width + x) * 4; out[x] = 0.299 * image.data[o] + 0.587 * image.data[o + 1] + 0.114 * image.data[o + 2]; } return out; }
/** Binarise with the midpoint of the row's range and collapse to run lengths; the leading quiet zone is dropped so runs start with a bar. */
export function runsOf(lum) { let min = Infinity; let max = -Infinity; for (const v of lum) { if (v < min) min = v; if (v > max) max = v; } if (max - min < 40) return []; const thr = (min + max) / 2; const runs = []; let cur = null; let len = 0; for (const v of lum) { const bar = v < thr; if (cur === null) { cur = bar; len = 1; } else if (bar === cur) len++; else { runs.push({ bar: cur, len }); cur = bar; len = 1; } } runs.push({ bar: cur, len }); while (runs.length && !runs[0].bar) runs.shift(); if (runs.length && !runs[runs.length - 1].bar) runs.pop(); return runs.map((r) => r.len); }
/** Try both decoders on one run-length array, in both directions. */
export function decodeRuns(runs) { for (const r of [runs, [...runs].reverse()]) { const c = decodeCode128(r); if (c) return c; const e = decodeEan13(r); if (e) return e; } return null; }
/** Scan several rows of an image (ImageData-like). Returns the first decode with the row it came from, or null. */
export function scanImage(image, { rows = 7 } = {}) { for (let k = 0; k < rows; k++) { const y = Math.round(((k + 0.5) / rows) * image.height); const r = decodeRuns(runsOf(luminanceRow(image, y))); if (r) return { ...r, row: y }; } return null; }

/* ---------- four-point perspective crop ---------- */
function solve(A, b) { const n = b.length; const M = A.map((row, i) => [...row, b[i]]); for (let c = 0; c < n; c++) { let p = c; for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r; [M[c], M[p]] = [M[p], M[c]]; if (Math.abs(M[c][c]) < 1e-12) throw new Error('degenerate quad'); for (let r = 0; r < n; r++) { if (r === c) continue; const f = M[r][c] / M[c][c]; for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k]; } } return M.map((row, i) => row[n] / row[i]); }
/** Homography mapping four source points to four destination points (3×3, h33 = 1). */
export function homography(src, dst) { const A = []; const b = []; for (let i = 0; i < 4; i++) { const { x, y } = src[i]; const { x: u, y: v } = dst[i]; A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]); b.push(u); A.push([0, 0, 0, x, y, 1, -v * x, -v * y]); b.push(v); } const hh = solve(A, b); return [hh[0], hh[1], hh[2], hh[3], hh[4], hh[5], hh[6], hh[7], 1]; }
export function applyHomography(H, p) { const w = H[6] * p.x + H[7] * p.y + H[8]; return { x: (H[0] * p.x + H[1] * p.y + H[2]) / w, y: (H[3] * p.x + H[4] * p.y + H[5]) / w }; }
/** Order corners top-left, top-right, bottom-right, bottom-left. */
export function orderCorners(pts) { const c = pts.reduce((a, p) => ({ x: a.x + p.x / 4, y: a.y + p.y / 4 }), { x: 0, y: 0 }); const ang = (p) => Math.atan2(p.y - c.y, p.x - c.x); const sorted = [...pts].sort((a, b) => ang(a) - ang(b)); const tl = sorted.reduce((best, p) => (p.x + p.y < best.x + best.y ? p : best), sorted[0]); const i = sorted.indexOf(tl); return [0, 1, 2, 3].map((k) => sorted[(i + k) % 4]); }
/** Output size for a quad: the longer of each opposite side pair. */
export function quadSize(q) { const d = (a, b) => Math.hypot(a.x - b.x, a.y - b.y); return { width: Math.max(1, Math.round(Math.max(d(q[0], q[1]), d(q[3], q[2])))), height: Math.max(1, Math.round(Math.max(d(q[0], q[3]), d(q[1], q[2])))) }; }
/** Warp the region inside `quad` (any corner order) of an ImageData-like image to an upright rectangle (bilinear sampling). */
export function perspectiveCrop(image, quad, size = null) {
    const q = orderCorners(quad); const { width, height } = size || quadSize(q);
    const H = homography([{ x: 0, y: 0 }, { x: width, y: 0 }, { x: width, y: height }, { x: 0, y: height }], q);
    const out = new Uint8ClampedArray(width * height * 4); const sample = (x, y, ch) => { const xi = Math.max(0, Math.min(image.width - 1, x)); const yi = Math.max(0, Math.min(image.height - 1, y)); return image.data[(yi * image.width + xi) * 4 + ch]; };
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) { const s = applyHomography(H, { x: x + 0.5, y: y + 0.5 }); const x0 = Math.floor(s.x); const y0 = Math.floor(s.y); const fx = s.x - x0; const fy = s.y - y0; const o = (y * width + x) * 4; for (let ch = 0; ch < 3; ch++) out[o + ch] = Math.round((sample(x0, y0, ch) * (1 - fx) + sample(x0 + 1, y0, ch) * fx) * (1 - fy) + (sample(x0, y0 + 1, ch) * (1 - fx) + sample(x0 + 1, y0 + 1, ch) * fx) * fy); out[o + 3] = 255; }
    return { width, height, data: out, quad: q };
}
/** Flat-bed look for documents: grayscale, then local contrast normalisation (block mean) – legible serial plates under uneven light. */
export function enhanceDocument(image, { block = 32, strength = 1.4 } = {}) {
    const { width, height } = image; const gray = new Float32Array(width * height); for (let i = 0; i < width * height; i++) gray[i] = 0.299 * image.data[i * 4] + 0.587 * image.data[i * 4 + 1] + 0.114 * image.data[i * 4 + 2];
    const out = new Uint8ClampedArray(width * height * 4);
    for (let by = 0; by < height; by += block) for (let bx = 0; bx < width; bx += block) { let sum = 0; let n = 0; for (let y = by; y < Math.min(height, by + block); y++) for (let x = bx; x < Math.min(width, bx + block); x++) { sum += gray[y * width + x]; n++; } const mean = sum / n; for (let y = by; y < Math.min(height, by + block); y++) for (let x = bx; x < Math.min(width, bx + block); x++) { const v = Math.max(0, Math.min(255, 128 + (gray[y * width + x] - mean) * strength + (mean - 128) * 0.5)); const o = (y * width + x) * 4; out[o] = out[o + 1] = out[o + 2] = v; out[o + 3] = 255; } }
    return { width, height, data: out };
}

/* ---------- camera scanning (browser) ---------- */
export const BARCODE_FORMATS = ['qr_code', 'code_128', 'ean_13', 'ean_8', 'code_39', 'data_matrix'];
export async function openCamera(navigatorLike = typeof navigator !== 'undefined' ? navigator : null, { facingMode = 'environment' } = {}) {
    if (!navigatorLike || !navigatorLike.mediaDevices || !navigatorLike.mediaDevices.getUserMedia) return { ok: false, reason: 'camera unsupported (needs getUserMedia over https)' };
    try { const stream = await navigatorLike.mediaDevices.getUserMedia({ video: { facingMode, width: { ideal: 1920 }, height: { ideal: 1080 } }, audio: false }); return { ok: true, stream, stop: () => stream.getTracks().forEach((t) => t.stop()) }; } catch (error) { return { ok: false, reason: error.name === 'NotAllowedError' ? 'camera permission denied' : error.message }; }
}
/** A scanner over a video element: BarcodeDetector first (QR included), else the scanline decoders (1D only). */
export function createScanner({ video, canvas = null, BarcodeDetectorClass = typeof BarcodeDetector !== 'undefined' ? BarcodeDetector : null, onResult = null, intervalMs = 250, setIntervalFn = (fn, ms) => globalThis.setInterval(fn, ms) } = {}) {
    const detector = BarcodeDetectorClass ? (() => { try { return new BarcodeDetectorClass({ formats: BARCODE_FORMATS }); } catch { return null; } })() : null;
    const state = { engine: detector ? 'BarcodeDetector' : 'scanline (Code 128 and EAN-13; QR needs BarcodeDetector)', scans: 0, last: null, timer: null };
    const cv = canvas || (typeof document !== 'undefined' ? document.createElement('canvas') : null);
    async function scanOnce(source = video) {
        state.scans++;
        if (detector) { try { const codes = await detector.detect(source); if (codes.length) { state.last = { symbology: codes[0].format, text: codes[0].rawValue }; } } catch { /* frame not ready */ } }
        else if (cv && source && (source.videoWidth || source.width)) { const w = source.videoWidth || source.width; const hh = source.videoHeight || source.height; cv.width = w; cv.height = hh; const g = cv.getContext('2d'); g.drawImage(source, 0, 0, w, hh); const r = scanImage(g.getImageData(0, 0, w, hh)); if (r) state.last = r; }
        if (state.last && onResult) onResult(state.last);
        return state.last;
    }
    return { state, scanOnce, start() { if (!state.timer) state.timer = setIntervalFn(() => scanOnce(), intervalMs); return state.engine; }, stop() { if (state.timer) clearInterval(state.timer); state.timer = null; } };
}

/* ---------- voice-to-text notes (772) ---------- */
export function createVoiceNotes({ SpeechRecognitionClass = typeof SpeechRecognition !== 'undefined' ? SpeechRecognition : (typeof webkitSpeechRecognition !== 'undefined' ? webkitSpeechRecognition : null), lang = 'en-AU' } = {}) {
    const supported = typeof SpeechRecognitionClass === 'function'; let rec = null; const state = { listening: false, interim: '', final: '', error: null };
    return {
        supported, state,
        start({ onText = null, onEnd = null } = {}) {
            if (!supported) return false;
            rec = new SpeechRecognitionClass(); rec.lang = lang; rec.continuous = true; rec.interimResults = true; state.listening = true; state.error = null;
            rec.onresult = (e) => { let interim = ''; for (let i = e.resultIndex ?? 0; i < e.results.length; i++) { const r = e.results[i]; const text = r[0].transcript; if (r.isFinal) state.final += (state.final ? ' ' : '') + text.trim(); else interim += text; } state.interim = interim; if (onText) onText({ final: state.final, interim }); };
            rec.onerror = (e) => { state.error = e.error || 'recognition error'; state.listening = false; if (onEnd) onEnd(state); };
            rec.onend = () => { state.listening = false; if (onEnd) onEnd(state); };
            rec.start(); return true;
        },
        stop() { if (rec) { try { rec.stop(); } catch { /* already stopped */ } } state.listening = false; return state.final; },
        reset() { state.final = ''; state.interim = ''; }
    };
}
/** A field-note control: dictate button when speech is supported, always a textarea; `onNote(text)` fires on save. */
export function voiceNoteField({ onNote = null, voice = createVoiceNotes(), placeholder = 'Field note – dictate or type' } = {}) {
    const ta = h('textarea', { class: 'input voice-note', rows: 3, placeholder, 'aria-label': 'Field note' });
    const status = h('span', { class: 'muted small voice-status', role: 'status', 'aria-live': 'polite' }, voice.supported ? 'Dictation available' : 'Dictation not supported here – type your note');
    const mic = h('button', { class: 'btn small', type: 'button', disabled: !voice.supported, 'aria-pressed': 'false' }, '🎤 Dictate');
    mic.addEventListener('click', () => { if (voice.state.listening) { ta.value = voice.stop(); mic.setAttribute('aria-pressed', 'false'); mic.textContent = '🎤 Dictate'; status.textContent = 'Stopped'; return; } voice.reset(); const ok = voice.start({ onText: ({ final, interim }) => { ta.value = `${final}${interim ? ` ${interim}` : ''}`; status.textContent = 'Listening…'; }, onEnd: (s) => { mic.setAttribute('aria-pressed', 'false'); mic.textContent = '🎤 Dictate'; status.textContent = s.error ? `Dictation stopped: ${s.error}` : 'Stopped'; } }); if (ok) { mic.setAttribute('aria-pressed', 'true'); mic.textContent = '⏹ Stop'; status.textContent = 'Listening…'; } });
    const save = h('button', { class: 'btn small primary', type: 'button', onclick: () => { const text = ta.value.trim(); if (!text) return; if (onNote) onNote(text); ta.value = ''; status.textContent = 'Note saved'; } }, 'Save note');
    return h('div', { class: 'voice-note-field' }, ta, h('div', { class: 'row' }, mic, save, status));
}

/* ---------- self-tests ---------- */
const seeded = (s) => () => { s = (s * 16807) % 2147483647; return s / 2147483647; };
class FakeRecognition { constructor() { FakeRecognition.last = this; } start() { this.started = true; } stop() { if (this.onend) this.onend(); } emit(text, isFinal) { this.onresult({ resultIndex: 0, results: [Object.assign([{ transcript: text }], { isFinal })] }); } }
export const FEATURES = [
    { id: 'capture.code128', title: 'Code 128 encodes with set B/C switching and a valid checksum, and decodes from run lengths', test: () => { const e = encodeCode128('SN-20261204-A7'); const d = decodeCode128(e.widths); const c = encodeCode128('123456'); const dc = decodeCode128(c.widths); const bad = decodeCode128([...e.widths.slice(0, 6), ...e.widths.slice(12)]); return e.values[0] === 104 && c.values[0] === 105 && c.values.length === 4 && d && d.text === 'SN-20261204-A7' && dc.text === '123456' && bad === null && CODE128.length === 106; } },
    { id: 'capture.ean13', title: 'EAN-13 encodes the parity-coded first digit and check digit and decodes back', test: () => { const e = encodeEan13('931234567890'); const d = decodeEan13(e.widths); const bad = (() => { try { encodeEan13('9312345678901'); return false; } catch { return true; } })(); const r = decodeEan13([...e.widths].reverse()); return e.digits.length === 13 && ean13Check('931234567890') === Number(e.digits[12]) && d && d.text === e.digits && e.widths.length === 59 && bad && (r === null || r.text !== e.digits); } },
    { id: 'capture.scanline', title: 'Rendered barcodes decode from an image scanline at several module widths, with noise, and upside down', test: () => { const text = 'JOB-7731'; const w = encodeCode128(text).widths; const sizes = [2, 3, 5]; const ok = sizes.every((mw) => scanImage(renderBarcode(w, { moduleWidth: mw }))?.text === text); const noisy = scanImage(renderBarcode(w, { moduleWidth: 4, noise: 60, random: seeded(7) })); const flipped = scanImage(renderBarcode([...w].reverse(), { moduleWidth: 3 })); const ean = scanImage(renderBarcode(encodeEan13('400638133393').widths, { moduleWidth: 3 })); const blank = scanImage({ width: 50, height: 10, data: new Uint8ClampedArray(50 * 10 * 4).fill(255) }); return ok && noisy && noisy.text === text && flipped && flipped.text === text && ean && ean.symbology === 'ean_13' && ean.text === '4006381333931' && blank === null; } },
    { id: 'capture.homography', title: 'A homography maps four points exactly and corners order top-left clockwise', test: () => { const src = [{ x: 10, y: 20 }, { x: 200, y: 30 }, { x: 190, y: 150 }, { x: 5, y: 140 }]; const dst = [{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 60 }, { x: 0, y: 60 }]; const H = homography(src, dst); const ok = src.every((p, i) => { const m = applyHomography(H, p); return Math.abs(m.x - dst[i].x) < 1e-6 && Math.abs(m.y - dst[i].y) < 1e-6; }); const o = orderCorners([{ x: 190, y: 150 }, { x: 10, y: 20 }, { x: 5, y: 140 }, { x: 200, y: 30 }]); return ok && o[0].x === 10 && o[1].x === 200 && o[2].y === 150 && o[3].x === 5 && quadSize(o).width === 190; } },
    { id: 'capture.perspectiveCrop', title: 'The four-point crop warps a skewed document to an upright rectangle and a barcode inside it still decodes', test: () => { const W = 260; const Hh = 160; const data = new Uint8ClampedArray(W * Hh * 4).fill(40); const img = { width: W, height: Hh, data }; const bar = renderBarcode(encodeCode128('PLATE-9').widths, { moduleWidth: 2, height: 30, quiet: 6 }); const src = [{ x: 20, y: 30 }, { x: 20 + bar.width, y: 20 }, { x: 24 + bar.width, y: 20 + bar.height + 10 }, { x: 24, y: 30 + bar.height + 10 }]; const Hinv = homography(src, [{ x: 0, y: 0 }, { x: bar.width, y: 0 }, { x: bar.width, y: bar.height }, { x: 0, y: bar.height }]); for (let y = 0; y < Hh; y++) for (let x = 0; x < W; x++) { const p = applyHomography(Hinv, { x: x + 0.5, y: y + 0.5 }); if (p.x < 0 || p.y < 0 || p.x >= bar.width || p.y >= bar.height) continue; const v = bar.data[(Math.floor(p.y) * bar.width + Math.floor(p.x)) * 4]; const o = (y * W + x) * 4; data[o] = data[o + 1] = data[o + 2] = v; data[o + 3] = 255; } const crop = perspectiveCrop(img, [src[2], src[0], src[3], src[1]], { width: bar.width, height: bar.height }); const r = scanImage(crop, { rows: 3 }); const enh = enhanceDocument(crop); return crop.width === bar.width && crop.quad[0].x === 20 && r && r.text === 'PLATE-9' && enh.data.length === crop.data.length && scanImage(enh, { rows: 3 })?.text === 'PLATE-9'; } },
    { id: 'capture.camera', title: 'Camera access reports unsupported browsers and denied permission; the scanner names its engine and falls back to the scanline decoders', test: async () => { const no = await openCamera({}); const denied = await openCamera({ mediaDevices: { getUserMedia: async () => { const e = new Error('x'); e.name = 'NotAllowedError'; throw e; } } }); let stopped = false; const ok = await openCamera({ mediaDevices: { getUserMedia: async () => ({ getTracks: () => [{ stop: () => { stopped = true; } }] }) } }); ok.stop(); const results = []; const detected = createScanner({ video: {}, BarcodeDetectorClass: class { constructor(o) { this.formats = o.formats; } async detect() { return [{ format: 'qr_code', rawValue: 'https://x' }]; } }, onResult: (r) => results.push(r), setIntervalFn: () => 1 }); await detected.scanOnce(); const bar = renderBarcode(encodeCode128('CAM-1').widths, { moduleWidth: 3 }); const fake = createScanner({ video: { width: bar.width, height: bar.height }, canvas: { getContext: () => ({ drawImage() {}, getImageData: () => bar }) }, BarcodeDetectorClass: null, setIntervalFn: () => 1 }); const r = await fake.scanOnce(); return !no.ok && /unsupported/.test(no.reason) && /denied/.test(denied.reason) && ok.ok && stopped && detected.state.engine === 'BarcodeDetector' && results[0].text === 'https://x' && /QR needs BarcodeDetector/.test(fake.state.engine) && r.text === 'CAM-1'; } },
    { id: 'capture.voiceNotes', title: 'Voice notes use SpeechRecognition when present (interim and final text), report unsupported otherwise', test: () => { const none = createVoiceNotes({ SpeechRecognitionClass: null }); const v = createVoiceNotes({ SpeechRecognitionClass: FakeRecognition }); const seen = []; v.start({ onText: (t) => seen.push(t) }); FakeRecognition.last.emit('replace the isolator', false); FakeRecognition.last.emit('replace the isolator ', true); FakeRecognition.last.emit('and relabel', true); const text = v.stop(); return !none.supported && none.start() === false && v.supported && FakeRecognition.last.lang === 'en-AU' && seen[0].interim === 'replace the isolator' && text === 'replace the isolator and relabel' && !v.state.listening; } },
    { id: 'capture.voiceField', title: 'The field-note control dictates into the textarea and saves typed or spoken notes', dom: true, test: () => { const notes = []; const v = createVoiceNotes({ SpeechRecognitionClass: FakeRecognition }); const el = voiceNoteField({ onNote: (t) => notes.push(t), voice: v }); document.body.append(el); const [mic, save] = el.querySelectorAll('button'); mic.click(); FakeRecognition.last.emit('string two voc 410', true); const live = el.querySelector('textarea').value; mic.click(); save.click(); el.querySelector('textarea').value = 'typed'; save.click(); const plain = voiceNoteField({ voice: createVoiceNotes({ SpeechRecognitionClass: null }) }); const disabled = plain.querySelector('button').disabled; el.remove(); return live === 'string two voc 410' && notes.join('|') === 'string two voc 410|typed' && disabled && /not supported/.test(plain.textContent); } }
];
