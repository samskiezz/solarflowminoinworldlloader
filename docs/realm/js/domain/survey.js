/**
 * Site survey and roof geometry: the guided survey schema with completeness
 * validation, geotagged photo records, roof polygons from measured edges,
 * pitch and azimuth, material/condition classification, structural load,
 * setbacks and exclusions, point-cloud plane fitting, satellite tiles,
 * revision diffs and approvals, assumptions, site constraint classification,
 * clearance checks, material takeoffs, alternatives and traceability.
 *
 * Every function is pure and runs in Node. Geometry is in metres on a local
 * plan (x east, y north) unless a function says otherwise.
 */
import { num, round, arrayLayout, orientationFactor } from './pv.js';

const DEG = Math.PI / 180;

/* ---------- 101 / 149: guided survey schema and completeness ---------- */
export const SURVEY_SECTIONS = [
    { id: 'site', title: 'Site and access', fields: [
        { key: 'address', label: 'Site address', type: 'text', required: true },
        { key: 'storeys', label: 'Storeys', type: 'number', required: true, min: 1, max: 6 },
        { key: 'accessNotes', label: 'Access notes', type: 'textarea' },
        { key: 'nmi', label: 'NMI (11 characters)', type: 'text', pattern: /^[A-Z0-9]{10,11}$/i }
    ] },
    { id: 'roof', title: 'Roof', fields: [
        { key: 'roofType', label: 'Roof material', type: 'select', required: true, options: ['tile', 'tin', 'kliplok', 'slate', 'membrane', 'other'] },
        { key: 'planes', label: 'Roof planes', type: 'list', required: true, min: 1 },
        { key: 'roofCondition', label: 'Roof condition', type: 'select', required: true, options: ['good', 'fair', 'poor'] },
        { key: 'asbestos', label: 'Asbestos suspected', type: 'bool', required: true }
    ] },
    { id: 'electrical', title: 'Electrical', fields: [
        { key: 'phases', label: 'Supply phases', type: 'select', required: true, options: ['1', '2', '3'] },
        { key: 'mainSwitchA', label: 'Main switch rating (A)', type: 'number', required: true, min: 20, max: 1000 },
        { key: 'switchboardLocation', label: 'Switchboard location', type: 'text', required: true },
        { key: 'spareWays', label: 'Spare switchboard ways', type: 'number', required: true, min: 0 },
        { key: 'menLinkOk', label: 'MEN link and main earth verified', type: 'bool', required: true }
    ] },
    { id: 'shading', title: 'Shading', fields: [
        { key: 'obstacles', label: 'Shading obstacles', type: 'list' },
        { key: 'horizonImported', label: 'Horizon profile imported', type: 'bool' }
    ] },
    { id: 'battery', title: 'Battery location', fields: [
        { key: 'batteryLocation', label: 'Candidate location', type: 'text', requiredIf: (s) => Boolean(s.batteryWanted) },
        { key: 'batteryWanted', label: 'Battery in scope', type: 'bool' }
    ] },
    { id: 'evidence', title: 'Evidence', fields: [
        { key: 'photos', label: 'Photographs', type: 'list', required: true, min: 4 },
        { key: 'customerSigned', label: 'Customer acknowledged the survey', type: 'bool', required: true }
    ] }
];

export function emptySurvey() {
    const s = {};
    for (const sec of SURVEY_SECTIONS) for (const f of sec.fields) s[f.key] = f.type === 'list' ? [] : f.type === 'bool' ? null : '';
    return s;
}

/** Completeness: required fields present and valid; returns a percentage, the missing fields and the errors. */
export function validateSurvey(survey = {}) {
    const missing = []; const errors = []; let required = 0; let satisfied = 0;
    for (const sec of SURVEY_SECTIONS) {
        for (const f of sec.fields) {
            const v = survey[f.key];
            const isRequired = f.required || (f.requiredIf ? f.requiredIf(survey) : false);
            const present = f.type === 'list' ? Array.isArray(v) && v.length >= (f.min || 1) : f.type === 'bool' ? typeof v === 'boolean' : v !== undefined && v !== null && String(v) !== '';
            if (isRequired) { required++; if (present) satisfied++; else missing.push({ section: sec.id, key: f.key, label: f.label }); }
            if (!present) continue;
            if (f.type === 'number') { const n = num(v); if (!Number.isFinite(n)) errors.push({ key: f.key, error: 'not a number' }); else if ((f.min !== undefined && n < f.min) || (f.max !== undefined && n > f.max)) errors.push({ key: f.key, error: `outside ${f.min ?? '-∞'}–${f.max ?? '∞'}` }); }
            if (f.type === 'select' && f.options && !f.options.includes(String(v))) errors.push({ key: f.key, error: `one of ${f.options.join(', ')}` });
            if (f.pattern && !f.pattern.test(String(v))) errors.push({ key: f.key, error: 'format' });
        }
    }
    const pct = required ? Math.round((satisfied / required) * 100) : 100;
    return { ok: missing.length === 0 && errors.length === 0, completenessPct: pct, missing, errors, readyForDesign: pct === 100 && errors.length === 0 };
}

/* ---------- 102: geotagged photographs ---------- */
export const PHOTO_SOURCES = ['phone', 'drone', 'satellite', 'lidar'];
export function photoRecord({ file, lat, lng, takenAt, source = 'phone', headingDeg = null, tags = [], caption = '' } = {}) {
    const errors = [];
    if (!file) errors.push('file required');
    const la = num(lat); const lo = num(lng);
    if (!Number.isFinite(la) || la < -90 || la > 90) errors.push('latitude out of range');
    if (!Number.isFinite(lo) || lo < -180 || lo > 180) errors.push('longitude out of range');
    if (!PHOTO_SOURCES.includes(source)) errors.push(`source must be one of ${PHOTO_SOURCES.join(', ')}`);
    const t = takenAt ? Date.parse(takenAt) : NaN;
    if (takenAt && !Number.isFinite(t)) errors.push('takenAt is not a date');
    if (errors.length) return { ok: false, errors };
    return { ok: true, photo: { file, lat: round(la, 6), lng: round(lo, 6), takenAt: takenAt ? new Date(t).toISOString() : null, source, headingDeg: headingDeg === null ? null : ((num(headingDeg) % 360) + 360) % 360, tags: [...tags], caption } };
}
/** Great-circle distance in metres. */
export function haversineM(a, b) {
    const R = 6371000; const dLat = (num(b.lat) - num(a.lat)) * DEG; const dLng = (num(b.lng) - num(a.lng)) * DEG;
    const s = Math.sin(dLat / 2) ** 2 + Math.cos(num(a.lat) * DEG) * Math.cos(num(b.lat) * DEG) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(s));
}
/** Photos within `radiusM` of a point, nearest first; photos far from the site are flagged as mis-tagged. */
export function photosNear(photos, point, radiusM = 100) {
    return photos.map((p) => ({ ...p, distanceM: round(haversineM(p, point), 1) })).filter((p) => p.distanceM <= radiusM).sort((a, b) => a.distanceM - b.distanceM);
}
export function photoCoverage(photos, requiredTags = ['roof', 'switchboard', 'meter', 'battery_location']) {
    const have = new Set(photos.flatMap((p) => p.tags || []));
    const missing = requiredTags.filter((t) => !have.has(t));
    return { missing, complete: missing.length === 0, count: photos.length };
}

/* ---------- 103–105: roof geometry ---------- */
/** Shoelace area of a polygon [{x,y}] in m². */
export function polygonArea(points = []) {
    if (points.length < 3) return 0;
    let s = 0;
    for (let i = 0; i < points.length; i++) { const a = points[i]; const b = points[(i + 1) % points.length]; s += num(a.x) * num(b.y) - num(b.x) * num(a.y); }
    return round(Math.abs(s) / 2, 3);
}
/** Walk measured edges [{lengthM, bearingDeg}] (compass bearings, clockwise from north) into plan points. */
export function polygonFromEdges(edges = []) {
    const pts = [{ x: 0, y: 0 }];
    for (const e of edges) { const last = pts[pts.length - 1]; const b = num(e.bearingDeg) * DEG; pts.push({ x: round(last.x + num(e.lengthM) * Math.sin(b), 3), y: round(last.y + num(e.lengthM) * Math.cos(b), 3) }); }
    const first = pts[0]; const end = pts[pts.length - 1];
    const closureM = round(Math.hypot(end.x - first.x, end.y - first.y), 3);
    return { points: pts.slice(0, -1), closureErrorM: closureM, closed: closureM < 0.25 };
}
export function pitchFromRiseRun(riseM, runM) { return num(runM) > 0 ? round(Math.atan(num(riseM) / num(runM)) / DEG, 2) : 90; }
/** Pitch from a measured rafter (slope) length and its horizontal run. */
export function pitchFromSlopeRun(slopeM, runM) { return num(slopeM) > 0 && num(runM) <= num(slopeM) ? round(Math.acos(num(runM) / num(slopeM)) / DEG, 2) : null; }
/** Slope (true) area from plan area and pitch. */
export function slopeArea(planAreaM2, pitchDeg) { return round(num(planAreaM2) / Math.cos(num(pitchDeg, 0) * DEG), 2); }
/** Azimuth convention: 0 = north, 90 = east, 180 = south (matches pv.orientationFactor). Downslope bearing of the roof face. */
export function azimuthFromBearing(bearingDeg, { magneticDeclinationDeg = 0 } = {}) { return round((((num(bearingDeg) + num(magneticDeclinationDeg, 0)) % 360) + 360) % 360, 1); }
/** Azimuth of a roof face from its eave edge: the face slopes down perpendicular to the eave, on the `side` ('left'|'right') of travel. */
export function azimuthFromEave(p1, p2, side = 'right') {
    const bearing = Math.atan2(num(p2.x) - num(p1.x), num(p2.y) - num(p1.y)) / DEG;
    return round((((bearing + (side === 'right' ? 90 : -90)) % 360) + 360) % 360, 1);
}
/** A complete roof plane from field measurements. */
export function roofPlane({ name, edges = [], points = null, pitchDeg = null, riseM, runM, azimuthDeg = null, eaveBearingDeg = null, material = 'tile', condition = 'good' }) {
    const poly = points ? { points, closureErrorM: 0, closed: true } : polygonFromEdges(edges);
    const pitch = pitchDeg !== null ? num(pitchDeg) : pitchFromRiseRun(riseM, runM);
    const azimuth = azimuthDeg !== null ? azimuthFromBearing(azimuthDeg) : eaveBearingDeg !== null ? azimuthFromBearing(num(eaveBearingDeg) + 90) : 0;
    const plan = polygonArea(poly.points);
    return { name, points: poly.points, closed: poly.closed, closureErrorM: poly.closureErrorM, pitchDeg: round(pitch, 1), azimuthDeg: azimuth, planAreaM2: plan, slopeAreaM2: slopeArea(plan, pitch), material, condition, orientationFactor: orientationFactor(pitch, azimuth) };
}

/* ---------- 106 / 107: material and condition ---------- */
export const ROOF_MATERIALS = {
    tile: { label: 'Concrete / terracotta tile', mounting: 'tile hook + rail', penetration: 'none (hooks under tiles)', fragile: true, kgPerM2: 50, note: 'Replace cracked tiles; grind tiles for hook clearance' },
    tin: { label: 'Corrugated steel', mounting: 'L-foot through ridge of corrugation + rail', penetration: 'sealed screw into purlin/batten', fragile: false, kgPerM2: 6, note: 'Fix into structure, not sheet' },
    kliplok: { label: 'Kliplok / standing seam', mounting: 'seam clamp, no penetration', penetration: 'none', fragile: false, kgPerM2: 7, note: 'Clamp type must match profile' },
    slate: { label: 'Slate', mounting: 'slate hook', penetration: 'none', fragile: true, kgPerM2: 35, note: 'Specialist roofer; high breakage risk' },
    membrane: { label: 'Flat membrane', mounting: 'ballasted or tilt frame', penetration: 'none if ballasted', fragile: false, kgPerM2: 10, note: 'Check ballast against structural allowance' },
    asbestos: { label: 'Asbestos cement', mounting: 'not permitted', penetration: 'prohibited', fragile: true, kgPerM2: 15, note: 'Do not work on; roof replacement required before solar' },
    other: { label: 'Other', mounting: 'engineer to specify', penetration: 'unknown', fragile: false, kgPerM2: 10, note: '' }
};
/** Free-text material description → material class. */
export function classifyMaterial(text = '') {
    const t = String(text).toLowerCase();
    let id = 'other';
    if (/asbestos|super ?six|fibro/.test(t)) id = 'asbestos';
    else if (/kliplok|klip-lok|standing seam|trimdek|spandek/.test(t)) id = 'kliplok';
    else if (/colorbond|tin|corrugat|metal|zincalume|custom orb/.test(t)) id = 'tin';
    else if (/slate/.test(t)) id = 'slate';
    else if (/membrane|flat|concrete slab|bitumen|torch/.test(t)) id = 'membrane';
    else if (/tile|terracotta|concrete tile|cement tile/.test(t)) id = 'tile';
    return { id, ...ROOF_MATERIALS[id], installable: id !== 'asbestos' };
}
/** Condition assessment from observed defects. */
export function assessRoofCondition({ ageYears = 0, rustPct = 0, crackedTiles = 0, totalTiles = 0, sagging = false, leaks = false, mossPct = 0, loosePoints = 0, designLifeYears = 50 } = {}) {
    let score = 100; const actions = [];
    const crackPct = totalTiles > 0 ? (num(crackedTiles) / num(totalTiles)) * 100 : num(crackedTiles) > 0 ? 5 : 0;
    score -= Math.min(30, num(rustPct) * 1.5); if (num(rustPct) >= 10) actions.push('Treat or replace rusted sheets before installation');
    score -= Math.min(30, crackPct * 3); if (crackPct > 2) actions.push('Replace cracked tiles under the array');
    if (sagging) { score -= 35; actions.push('Structural inspection by an engineer before loading'); }
    if (leaks) { score -= 20; actions.push('Repair leaks; do not install over an active leak'); }
    score -= Math.min(10, num(mossPct) / 2);
    score -= Math.min(10, num(loosePoints) * 2); if (num(loosePoints)) actions.push('Re-fix loose sheets / tiles');
    const lifeUsed = num(designLifeYears) ? num(ageYears) / num(designLifeYears) : 0; if (lifeUsed > 0.8) { score -= 15; actions.push('Roof near end of life: recommend re-roofing before a 25-year array'); }
    score = Math.max(0, Math.round(score));
    const condition = score >= 75 ? 'good' : score >= 45 ? 'fair' : 'poor';
    return { score, condition, actions, installable: condition !== 'poor' || !sagging, remainingLifeYears: Math.max(0, round(num(designLifeYears) - num(ageYears), 0)) };
}

/* ---------- 108: structural load ---------- */
/** Added dead load of the array. Typical framed glass modules: 11–13 kg/m²; rail + fixings: 2–4 kg/m². Typical residential allowance 15–20 kg/m² (0.15–0.2 kPa) without an engineer. */
export function structuralLoadCheck({ panelKg, panelAreaM2, rackingKgPerM2 = 3, allowanceKgPerM2 = 20, pitchDeg = 0, ballastKgPerM2 = 0, snowKpa = 0, windUpliftKpa = 0 } = {}) {
    const panelKgPerM2 = num(panelAreaM2) > 0 ? num(panelKg) / num(panelAreaM2) : 0;
    const totalKgPerM2 = panelKgPerM2 + num(rackingKgPerM2, 0) + num(ballastKgPerM2, 0);
    const deadKpa = (totalKgPerM2 * 9.81) / 1000;
    const totalKpa = deadKpa + num(snowKpa, 0);
    const allowanceKpa = (num(allowanceKgPerM2) * 9.81) / 1000;
    const margin = allowanceKpa - totalKpa;
    const findings = [];
    if (margin < 0) findings.push(`Added load ${round(totalKpa, 3)} kPa exceeds the ${round(allowanceKpa, 3)} kPa allowance – engineer's certification required`);
    if (num(windUpliftKpa) > 0 && num(windUpliftKpa) > deadKpa * 1.5 && num(ballastKgPerM2) > 0) findings.push('Ballast insufficient against wind uplift – mechanical fixing or more ballast');
    if (num(pitchDeg) > 60) findings.push('Pitch over 60°: fixings carry the full module weight in shear');
    return { panelKgPerM2: round(panelKgPerM2, 2), totalKgPerM2: round(totalKgPerM2, 2), deadLoadKpa: round(deadKpa, 3), totalLoadKpa: round(totalKpa, 3), allowanceKpa: round(allowanceKpa, 3), marginKpa: round(margin, 3), ok: margin >= 0, engineerRequired: margin < 0 || num(ballastKgPerM2) > 0, findings, reference: 'AS/NZS 1170.1 (permanent actions) / AS/NZS 1170.2 (wind); installer guideline ≤ 20 kg/m² without certification' };
}

/* ---------- 109 / 112: setbacks and exclusion zones ---------- */
export const DEFAULT_SETBACKS_M = { ridge: 0.2, eave: 0.2, edge: 0.2, hip: 0.2, valley: 0.3 }; // clearance for wind loading and access; walkway requirements vary by jurisdiction
/** Usable rectangle after setbacks on a plane modelled as width × depth (eave along width). */
export function applySetbacks({ widthM, depthM }, setbacks = {}) {
    const s = { ...DEFAULT_SETBACKS_M, ...setbacks };
    const w = Math.max(0, num(widthM) - 2 * num(s.edge, 0)); const d = Math.max(0, num(depthM) - num(s.ridge, 0) - num(s.eave, 0));
    return { x: num(s.edge, 0), y: num(s.eave, 0), widthM: round(w, 3), depthM: round(d, 3), areaM2: round(w * d, 2), setbacks: s };
}
const overlaps = (a, b) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
/**
 * Module grid on the usable rectangle minus exclusion zones [{x,y,widthM,depthM,reason}] (plane coordinates, origin at the eave-left corner).
 * Returns placed modules and the ones removed by exclusions.
 */
export function layoutWithExclusions({ widthM, depthM, setbacks = {}, exclusions = [], moduleWidthM = 1.134, moduleLengthM = 1.722, gapM = 0.02, portrait = true }) {
    const usable = applySetbacks({ widthM, depthM }, setbacks);
    const mw = (portrait ? moduleWidthM : moduleLengthM) + gapM; const ml = (portrait ? moduleLengthM : moduleWidthM) + gapM;
    const cols = Math.floor((usable.widthM + gapM) / mw); const rows = Math.floor((usable.depthM + gapM) / ml);
    const zones = exclusions.map((z) => ({ x: num(z.x, 0), y: num(z.y, 0), w: num(z.widthM, 0), h: num(z.depthM, 0), reason: z.reason || 'exclusion' }));
    const placed = []; const removed = [];
    for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
        const m = { x: round(usable.x + c * mw, 3), y: round(usable.y + r * ml, 3), w: mw - gapM, h: ml - gapM, row: r, col: c };
        const hit = zones.find((z) => overlaps(m, z));
        if (hit) removed.push({ ...m, reason: hit.reason }); else placed.push(m);
    }
    const exclusionArea = round(zones.reduce((s, z) => s + z.w * z.h, 0), 2);
    return { usable, grid: { rows, cols }, modules: placed, removed, count: placed.length, exclusionAreaM2: exclusionArea, usableAreaM2: round(Math.max(0, usable.areaM2 - exclusionArea), 2) };
}

/* ---------- 117 / 118: drone and LiDAR point clouds ---------- */
/** Parse "x,y,z" (or "x y z") lines, skipping headers and comments. */
export function parsePointCloud(text = '') {
    const points = []; let skipped = 0;
    for (const line of String(text).split(/\r?\n/)) {
        const t = line.trim(); if (!t || t.startsWith('#')) continue;
        const parts = t.split(/[,\s;]+/).map(Number);
        if (parts.length >= 3 && parts.slice(0, 3).every(Number.isFinite)) points.push({ x: parts[0], y: parts[1], z: parts[2] }); else skipped++;
    }
    return { points, skipped };
}
/** Least-squares plane z = ax + by + c; pitch from the gradient, azimuth = downslope direction (0 = north, x east, y north). */
export function fitPlane(points = []) {
    const n = points.length; if (n < 3) return { ok: false, error: 'need at least 3 points' };
    let sx = 0, sy = 0, sz = 0, sxx = 0, sxy = 0, syy = 0, sxz = 0, syz = 0;
    for (const p of points) { sx += p.x; sy += p.y; sz += p.z; sxx += p.x * p.x; sxy += p.x * p.y; syy += p.y * p.y; sxz += p.x * p.z; syz += p.y * p.z; }
    // normal equations for [a b c]
    const A = [[sxx, sxy, sx], [sxy, syy, sy], [sx, sy, n]]; const B = [sxz, syz, sz];
    const sol = solve3(A, B); if (!sol) return { ok: false, error: 'degenerate point set (collinear)' };
    const [a, b, c] = sol;
    const pitch = Math.atan(Math.hypot(a, b)) / DEG;
    const az = (((Math.atan2(-a, -b) / DEG) % 360) + 360) % 360; // downslope = -gradient
    const rms = Math.sqrt(points.reduce((s, p) => s + (p.z - (a * p.x + b * p.y + c)) ** 2, 0) / n);
    const xs = points.map((p) => p.x); const ys = points.map((p) => p.y);
    return { ok: true, a: round(a, 5), b: round(b, 5), c: round(c, 4), pitchDeg: round(pitch, 2), azimuthDeg: round(pitch < 0.5 ? 0 : az, 1), rmsM: round(rms, 4), points: n, planAreaM2: round((Math.max(...xs) - Math.min(...xs)) * (Math.max(...ys) - Math.min(...ys)), 2), quality: rms < 0.05 ? 'good' : rms < 0.15 ? 'fair' : 'poor' };
}
function solve3(A, B) {
    const m = A.map((r, i) => [...r, B[i]]);
    for (let i = 0; i < 3; i++) {
        let p = i; for (let r = i + 1; r < 3; r++) if (Math.abs(m[r][i]) > Math.abs(m[p][i])) p = r;
        [m[i], m[p]] = [m[p], m[i]]; if (Math.abs(m[i][i]) < 1e-12) return null;
        for (let r = 0; r < 3; r++) if (r !== i) { const f = m[r][i] / m[i][i]; for (let k = i; k < 4; k++) m[r][k] -= f * m[i][k]; }
    }
    return m.map((r, i) => r[3] / r[i]);
}
/** Split a cloud into planes by RANSAC-lite: fit, keep inliers, repeat on the rest. */
export function segmentPlanes(points, { toleranceM = 0.08, minPoints = 6, maxPlanes = 6 } = {}) {
    let rest = [...points]; const planes = []; let seed = 12345;
    const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    while (rest.length >= minPoints && planes.length < maxPlanes) {
        let best = null;
        for (let t = 0; t < 24; t++) {
            const idx = new Set(); while (idx.size < 3) idx.add(Math.floor(rnd() * rest.length));
            const f = fitPlane([...idx].map((i) => rest[i])); if (!f.ok) continue;
            const inl = rest.filter((p) => Math.abs(p.z - (f.a * p.x + f.b * p.y + f.c)) <= toleranceM);
            if (!best || inl.length > best.inliers.length) best = { inliers: inl };
        }
        if (!best || best.inliers.length < minPoints) break;
        const fit = fitPlane(best.inliers); planes.push({ ...fit, name: `Plane ${planes.length + 1}` });
        const ids = new Set(best.inliers); rest = rest.filter((p) => !ids.has(p));
    }
    return { planes, unassigned: rest.length };
}

/* ---------- 116: satellite tiles ---------- */
export function tileForLatLng(lat, lng, zoom = 19) {
    const z = Math.round(num(zoom)); const n = 2 ** z; const la = num(lat) * DEG;
    const x = Math.floor(((num(lng) + 180) / 360) * n); const y = Math.floor(((1 - Math.log(Math.tan(la) + 1 / Math.cos(la)) / Math.PI) / 2) * n);
    return { x, y, z, metresPerPixel: round((156543.03 * Math.cos(la)) / n, 4) };
}
/** Build a tile URL from a template with {z} {x} {y} ({s} subdomain, {key}). Default template is the generic XYZ scheme; providers are configured by the user. */
export function satelliteTileUrl({ lat, lng, zoom = 19, template = 'https://tiles.example.org/{z}/{x}/{y}.png', subdomains = ['a', 'b', 'c'], key = '' }) {
    const t = tileForLatLng(lat, lng, zoom);
    const url = template.replace('{z}', t.z).replace('{x}', t.x).replace('{y}', t.y).replace('{s}', subdomains[(t.x + t.y) % subdomains.length]).replace('{key}', key);
    return { ...t, url, overlayScale: `1 px ≈ ${t.metresPerPixel} m` };
}

/* ---------- 119: multiple planes ---------- */
export function summarisePlanes(planes = [], { moduleWatts = 440 } = {}) {
    const rows = planes.map((p) => { const layout = arrayLayout({ roofWidthM: p.widthM, roofDepthM: p.depthM }); const f = orientationFactor(p.pitchDeg ?? p.pitch_deg, p.azimuthDeg ?? p.azimuth_deg) * (1 - num(p.shadingPct, 0) / 100); return { name: p.name, modules: layout.modules, kw: round((layout.modules * moduleWatts) / 1000, 2), factor: round(f, 3), weightedKw: round((layout.modules * moduleWatts * f) / 1000, 2) }; });
    const ranked = [...rows].sort((a, b) => b.factor - a.factor);
    return { planes: rows, totalModules: rows.reduce((s, r) => s + r.modules, 0), totalKw: round(rows.reduce((s, r) => s + r.kw, 0), 2), best: ranked[0] || null, blendedFactor: rows.length ? round(rows.reduce((s, r) => s + r.weightedKw, 0) / Math.max(0.001, rows.reduce((s, r) => s + r.kw, 0)), 3) : 0 };
}

/* ---------- 136 / 137: revisions and approvals ---------- */
export function diffRevisions(a = {}, b = {}, prefix = '') {
    const out = []; const keys = new Set([...Object.keys(a || {}), ...Object.keys(b || {})]);
    for (const k of keys) {
        if (/^(updatedAt|revisions|approvals)$/.test(k)) continue;
        const va = a ? a[k] : undefined; const vb = b ? b[k] : undefined; const path = prefix ? `${prefix}.${k}` : k;
        if (va && vb && typeof va === 'object' && typeof vb === 'object' && !Array.isArray(va) && !Array.isArray(vb)) out.push(...diffRevisions(va, vb, path));
        else if (JSON.stringify(va) !== JSON.stringify(vb)) out.push({ path, from: va, to: vb, kind: va === undefined ? 'added' : vb === undefined ? 'removed' : 'changed' });
    }
    return out;
}
export function summariseDiff(changes) { const by = { added: 0, removed: 0, changed: 0 }; for (const c of changes) by[c.kind]++; return { ...by, total: changes.length, text: changes.map((c) => `${c.path}: ${JSON.stringify(c.from)} → ${JSON.stringify(c.to)}`).join('\n') }; }
/** Stable content hash (FNV-1a 32-bit over canonical JSON) so an approval can be tied to exactly what was approved. */
export function contentHash(value) {
    const canon = (v) => v && typeof v === 'object' && !Array.isArray(v) ? Object.keys(v).sort().reduce((o, k) => { if (k !== 'updatedAt') o[k] = canon(v[k]); return o; }, {}) : Array.isArray(v) ? v.map(canon) : v;
    const s = JSON.stringify(canon(value)); let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
    return h.toString(16).padStart(8, '0');
}
export function approvalRecord({ design, revision, approver, role = 'designer', at = new Date().toISOString(), signature = '' }) {
    if (!approver) return { ok: false, error: 'approver required' };
    if (!signature || String(signature).trim().length < 2) return { ok: false, error: 'typed signature required' };
    return { ok: true, approval: { revision, approver, role, at, signature: String(signature).trim(), hash: contentHash(design) } };
}
export function verifyApproval(approval, design) { const h = contentHash(design); return { valid: approval && approval.hash === h, expected: approval ? approval.hash : null, actual: h }; }

/* ---------- 138: assumptions ---------- */
export const DEFAULT_ASSUMPTIONS = [
    { key: 'tMin', label: 'Site minimum temperature', value: -5, unit: '°C', source: 'BoM record low for the region' },
    { key: 'tAmbientMax', label: 'Site maximum ambient temperature', value: 42, unit: '°C', source: 'BoM' },
    { key: 'soilingLossPct', label: 'Soiling loss', value: 2, unit: '%', source: 'CEC design guideline' },
    { key: 'degradationPct', label: 'Module degradation', value: 0.5, unit: '%/yr', source: 'Manufacturer warranty curve' },
    { key: 'tariffEscalationPct', label: 'Tariff escalation', value: 3, unit: '%/yr', source: 'AER retail price history' }
];
export function assumption({ key, label, value, unit = '', source = '', confidence = 'assumed', verifiedBy = null }) { return { key, label: label || key, value, unit, source, confidence, verifiedBy, verified: confidence === 'measured' || Boolean(verifiedBy) }; }
export function assumptionsReport(list = DEFAULT_ASSUMPTIONS.map(assumption)) {
    const unverified = list.filter((a) => !a.verified);
    return { total: list.length, unverified: unverified.map((a) => a.key), disclosure: list.map((a) => `${a.label}: ${a.value}${a.unit ? ' ' + a.unit : ''} (${a.confidence}${a.source ? ', ' + a.source : ''})`).join('\n') };
}

/* ---------- 139–145: site constraints ---------- */
/** AS/NZS 1170.2 wind region (simplified by state and distance to the cyclonic coast). */
export function windRegion({ state = 'NSW', distanceToCoastKm = 50, latitudeDeg = -33, terrain = 'suburban', cyclonic = null } = {}) {
    const lat = Math.abs(num(latitudeDeg, -33)); let region = 'A';
    const cyclonicCoast = cyclonic ?? (lat < 27 && num(distanceToCoastKm) <= 50 && ['QLD', 'NT', 'WA'].includes(state));
    if (cyclonicCoast) region = lat < 20 && num(distanceToCoastKm) <= 50 ? 'C' : 'C';
    if (cyclonicCoast && state === 'WA' && lat < 25 && num(distanceToCoastKm) <= 50) region = 'D';
    if (!cyclonicCoast && num(distanceToCoastKm) <= 100 && (lat < 30 || ['WA', 'SA'].includes(state)) && !['VIC', 'TAS', 'ACT'].includes(state)) region = 'B';
    if (['VIC', 'TAS', 'ACT'].includes(state)) region = 'A';
    const tc = { open: 2, suburban: 3, city: 4, coastalOpen: 2 }[terrain] || 3;
    const vr = { A: 45, B: 57, C: 66, D: 80 }[region]; // regional wind speed (m/s, 500-yr importance level 2) indicative
    return { region, terrainCategory: tc, regionalWindSpeedMs: vr, cyclonic: region === 'C' || region === 'D', rackingNote: region >= 'C' ? 'Cyclonic-rated racking and increased fixings; engineer certification' : 'Standard racking certification to AS/NZS 1170.2 for the region', reference: 'AS/NZS 1170.2:2021 Fig 3.1 (wind regions) – confirm on the map' };
}
/** AS 4312 atmospheric corrosivity category from distance to salt water and industrial exposure. */
export function corrosionCategory({ distanceToSurfCoastM = 50000, distanceToCalmCoastM = 50000, industrial = false, sheltered = false } = {}) {
    let cat = 'C2';
    const surf = num(distanceToSurfCoastM); const calm = num(distanceToCalmCoastM);
    if (surf <= 100 || calm <= 50) cat = 'C5'; else if (surf <= 1000 || calm <= 200) cat = 'C4'; else if (surf <= 10000 || calm <= 1000) cat = 'C3';
    if (industrial && cat < 'C4') cat = 'C4';
    if (sheltered && cat === 'C2') cat = 'C1';
    const spec = { C1: 'standard aluminium/zinc', C2: 'standard aluminium/zinc', C3: 'anodised aluminium, 316 fasteners', C4: 'marine-grade anodising, 316 stainless, isolate dissimilar metals', C5: 'marine-grade only; 316 stainless, no bare galvanised steel, rinse program' }[cat];
    return { category: cat, fastenerSpec: spec, reference: 'AS 4312:2019 atmospheric corrosivity zones' };
}
/** Simplified AS 3959 bushfire attack level from vegetation class, distance and slope (FDI 100 method, indicative). */
export function bushfireAttackLevel({ vegetation = 'none', distanceM = 100, slope = 'flat', fdi = 100 } = {}) {
    // [upper distance limit (m), level] – the first row whose limit exceeds the (slope-adjusted) distance applies; beyond the last row is BAL-LOW
    const table = { forest: [[16, 'BAL-FZ'], [24, 'BAL-40'], [34, 'BAL-29'], [48, 'BAL-19'], [100, 'BAL-12.5']], woodland: [[11, 'BAL-FZ'], [16, 'BAL-40'], [25, 'BAL-29'], [35, 'BAL-19'], [100, 'BAL-12.5']], scrub: [[9, 'BAL-FZ'], [13, 'BAL-40'], [20, 'BAL-29'], [29, 'BAL-19'], [100, 'BAL-12.5']], grassland: [[6, 'BAL-FZ'], [8, 'BAL-40'], [13, 'BAL-29'], [19, 'BAL-19'], [50, 'BAL-12.5']], none: [] };
    const rows = table[vegetation] || [];
    const slopeFactor = { flat: 1, upslope: 1, downslope5: 1.15, downslope10: 1.3, downslope15: 1.5, downslope20: 1.7 }[slope] || 1;
    const d = num(distanceM) / slopeFactor;
    const LEVELS = ['BAL-LOW', 'BAL-12.5', 'BAL-19', 'BAL-29', 'BAL-40', 'BAL-FZ'];
    let bal = 'BAL-LOW';
    for (const [limit, level] of rows) if (d < limit) { bal = level; break; }
    if (num(fdi) < 50 && bal !== 'BAL-LOW') bal = LEVELS[LEVELS.indexOf(bal) - 1];
    const level = LEVELS.indexOf(bal);
    return { bal, level, requirements: level === 0 ? [] : level <= 2 ? ['Ember guards on cable entries', 'Non-combustible cable glands'] : level <= 4 ? ['Ember guards', 'Metal conduit on the roof', 'Battery in non-combustible enclosure', 'Consider BAL-rated inverter location'] : ['Flame-zone construction; solar may require a bushfire consultant and certified assembly'], reference: 'AS 3959:2018 Table 2.4.2 (FDI 100, simplified)' };
}
export function floodExposure({ zone = 'none', floorLevelM = 0, floodLevelM = null, freeboardM = 0.5 } = {}) {
    const flood = floodLevelM === null ? null : num(floodLevelM);
    const minEquipmentM = flood === null ? null : round(flood + num(freeboardM), 2);
    const atRisk = zone !== 'none' && (flood === null || num(floorLevelM) < flood + num(freeboardM));
    return { zone, atRisk, minEquipmentHeightM: minEquipmentM, aboveFloorMm: minEquipmentM === null ? null : Math.max(0, Math.round((minEquipmentM - num(floorLevelM)) * 1000)), actions: atRisk ? ['Mount inverter and battery above the flood level plus freeboard', 'Seal conduit entries below the flood level', 'Prefer elevated wall or upper-level plant location'] : [], reference: 'Council flood planning level (FPL) + freeboard; AS/NZS 5139 location rules still apply' };
}
export function heritageConstraint({ listed = false, overlay = false, conservationArea = false, visibleFromStreet = true } = {}) {
    const permitRequired = listed || overlay || (conservationArea && visibleFromStreet);
    return { permitRequired, level: listed ? 'listed item' : overlay ? 'heritage overlay' : conservationArea ? 'conservation area' : 'none', designGuidance: permitRequired ? ['Array on rear or non-street-facing planes', 'All-black modules flush to the roof', 'No penetrations through heritage fabric', 'Submit a heritage impact statement with the DA'] : [], reference: 'State heritage act / local environmental plan – exempt development usually excludes heritage-listed items' };
}
export function siteAccess({ roofHeightM = 3.5, drivewayWidthM = 3, parkingAvailable = true, gateWidthM = 1.2, liveAnimals = false, scaffoldRequired = null } = {}) {
    const issues = []; let craneOrHoist = false;
    if (num(roofHeightM) > 6) { craneOrHoist = true; issues.push('Roof over 6 m: panel hoist or crane'); }
    if (num(drivewayWidthM) < 2.5) issues.push('Driveway too narrow for the ute/trailer – street parking plan');
    if (!parkingAvailable) issues.push('No on-site parking – permit or offsite staging');
    if (num(gateWidthM) < 1.0) issues.push('Gate narrower than a module – carry over or remove gate');
    if (liveAnimals) issues.push('Animals on site – customer to secure');
    const scaffold = scaffoldRequired ?? num(roofHeightM) > 4.5;
    if (scaffold) issues.push('Scaffold or edge protection required');
    return { issues, craneOrHoist, scaffold, extraCrewHours: round((craneOrHoist ? 4 : 0) + (scaffold ? 3 : 0) + (issues.length > 2 ? 2 : 0), 1) };
}
/** WHS fall-protection controls (hierarchy): roof height, pitch and edge protection. */
export function fallProtection({ roofHeightM = 3.5, pitchDeg = 22, edgeProtection = false, anchorPointsInstalled = false, fragileRoof = false } = {}) {
    const controls = []; const h = num(roofHeightM); const p = num(pitchDeg);
    const highRisk = h >= 2;
    if (!highRisk) return { required: false, riskClass: 'low', controls: ['Work at height under 2 m: ladder and good practice'], reference: 'WHS Regulations Part 4.4 (falls)' };
    if (p > 35) controls.push('Steep roof (>35°): roof ladder/platforms and harness with rated anchor');
    if (!edgeProtection) controls.push('Guardrail / edge protection along the working edge (preferred collective control)');
    if (!anchorPointsInstalled) controls.push('Install temporary roof anchors (rated 15 kN) before accessing the roof');
    if (fragileRoof) controls.push('Fragile roof: crawl boards / mesh under every work area');
    controls.push('Rescue plan and second person on site at all times');
    return { required: true, riskClass: h >= 6 || p > 35 ? 'high' : 'medium', controls, swmsRequired: true, reference: 'WHS Regulations Part 4.4 (falls ≥ 2 m); SWMS required for high-risk construction work' };
}
/** Store a classified constraint in the site_constraints register shape. */
export function constraintRow(kind, result) { return { kind, value: result.region || result.category || result.bal || result.zone || result.level || (result.required ? result.riskClass : 'n/a'), note: (result.rackingNote || result.fastenerSpec || (result.requirements || result.actions || result.designGuidance || result.controls || result.issues || []).join('; ') || '').slice(0, 300) }; }

/* ---------- 146: clearance geometry ---------- */
/** Items [{id, x, y, w, h, clearanceMm, kind}] in mm on a wall elevation; checks pairwise clearances and the wall bounds. */
export function clearanceCheck(items = [], bounds = null) {
    const violations = [];
    for (let i = 0; i < items.length; i++) for (let j = i + 1; j < items.length; j++) {
        const a = items[i]; const b = items[j]; const need = Math.max(num(a.clearanceMm, 0), num(b.clearanceMm, 0));
        const gapX = Math.max(a.x - (b.x + b.w), b.x - (a.x + a.w)); const gapY = Math.max(a.y - (b.y + b.h), b.y - (a.y + a.h));
        const gap = gapX > 0 && gapY > 0 ? Math.hypot(gapX, gapY) : Math.max(gapX, gapY);
        if (gap < 0) violations.push({ a: a.id, b: b.id, gapMm: Math.round(gap), neededMm: need, kind: 'overlap' });
        else if (gap < need) violations.push({ a: a.id, b: b.id, gapMm: Math.round(gap), neededMm: need, kind: 'clearance' });
    }
    if (bounds) for (const it of items) { if (it.x < 0 || it.y < 0 || it.x + it.w > bounds.w || it.y + it.h > bounds.h) violations.push({ a: it.id, b: 'wall', gapMm: 0, neededMm: 0, kind: 'outside' }); }
    return { ok: violations.length === 0, violations };
}
export function clearanceSvg(items = [], bounds = { w: 4000, h: 2400 }, scale = 0.1) {
    const r = clearanceCheck(items, bounds); const bad = new Set(r.violations.flatMap((v) => [v.a, v.b]));
    const rects = items.map((it) => `<rect x="${it.x * scale}" y="${(bounds.h - it.y - it.h) * scale}" width="${it.w * scale}" height="${it.h * scale}" fill="${bad.has(it.id) ? '#c0392b' : '#2e86de'}" fill-opacity="0.5" stroke="#222"/><text x="${(it.x + 20) * scale}" y="${(bounds.h - it.y - it.h + 150) * scale}" font-size="10">${it.id}</text>`).join('');
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${bounds.w * scale} ${bounds.h * scale}"><rect width="${bounds.w * scale}" height="${bounds.h * scale}" fill="#f4f1ea" stroke="#999"/>${rects}</svg>`;
}

/* ---------- 147: material takeoff ---------- */
export function materialTakeoff({ modules, rows, columns, portrait = true, moduleWidthM = 1.134, moduleLengthM = 1.722, roofType = 'tile', inverters = 1, batteries = 0, dcRunM = 20, acRunM = 15, railLengthM = 4.2, phases = 1 } = {}) {
    const mods = num(modules, num(rows, 0) * num(columns, 0)); const r = num(rows, 1); const c = num(columns, Math.ceil(mods / Math.max(1, r)));
    const rowWidth = c * (portrait ? moduleWidthM : moduleLengthM);
    const railsPerRow = 2; const railMetres = r * railsPerRow * (rowWidth + 0.2);
    const rails = Math.ceil(railMetres / railLengthM);
    const feetSpacing = roofType === 'tile' ? 0.8 : 1.2;
    const feet = r * railsPerRow * (Math.ceil(rowWidth / feetSpacing) + 1);
    const items = [
        { item: 'PV modules', quantity: mods, unit: 'ea' },
        { item: 'Rail', quantity: rails, unit: `${railLengthM} m lengths`, note: `${round(railMetres, 1)} m total` },
        { item: 'Rail splices', quantity: Math.max(0, rails - r * railsPerRow), unit: 'ea' },
        { item: roofType === 'tile' ? 'Tile hooks' : roofType === 'kliplok' ? 'Seam clamps' : 'L-feet + roof screws', quantity: feet, unit: 'ea' },
        { item: 'Mid clamps', quantity: r * Math.max(0, c - 1) * 2, unit: 'ea' },
        { item: 'End clamps', quantity: r * 4, unit: 'ea' },
        { item: 'Earth lugs / clips', quantity: Math.ceil(mods / 4) + r * 2, unit: 'ea' },
        { item: 'PV DC cable 6 mm²', quantity: Math.ceil(dcRunM * 2 + mods * 1.2), unit: 'm' },
        { item: 'MC4 connector pairs', quantity: 2 * Math.max(1, r), unit: 'pairs' },
        { item: 'Rooftop DC isolator (if required by inverter standard)', quantity: 0, unit: 'ea', note: 'Not required under AS/NZS 5033:2021 when the inverter provides isolation' },
        { item: 'DC isolator at inverter', quantity: num(inverters), unit: 'ea' },
        { item: 'AC isolator', quantity: num(inverters), unit: 'ea' },
        { item: `AC cable ${phases === 3 ? '5-core' : '3-core'} (sized per design)`, quantity: Math.ceil(acRunM * 1.1), unit: 'm' },
        { item: 'Conduit 25 mm HD + fittings', quantity: Math.ceil(dcRunM * 1.1), unit: 'm' },
        { item: 'Label kit (AS/NZS 5033 / 4777 / 5139)', quantity: 1 + (batteries ? 1 : 0), unit: 'kit' },
        { item: 'Inverter MCB', quantity: num(inverters), unit: 'ea' }
    ];
    if (batteries) items.push({ item: 'Battery mounting bracket', quantity: num(batteries), unit: 'ea' }, { item: 'Battery DC isolator / fuse', quantity: num(batteries), unit: 'ea' }, { item: 'Non-combustible barrier board (if required)', quantity: num(batteries), unit: 'sheet' });
    return { items: items.filter((i) => i.quantity > 0 || i.note), summary: { modules: mods, rails, feet } };
}

/* ---------- 148: alternatives comparison ---------- */
export function compareAlternatives(alts = [], { weights = { cost: 0.3, yield: 0.3, payback: 0.3, fit: 0.1 } } = {}) {
    if (!alts.length) return { ranked: [], best: null };
    const rows = alts.map((a) => { const kw = num(a.kw, 0); const cost = num(a.cost, 0); const kwh = num(a.annualKwh, 0); const savings = num(a.annualSavings, 0); return { ...a, costPerW: kw ? round(cost / (kw * 1000), 2) : null, costPerKwhYr: kwh ? round(cost / kwh, 2) : null, simplePaybackYears: savings > 0 ? round(cost / savings, 1) : null }; });
    const best = (k, dir) => { const vals = rows.map((r) => r[k]).filter((v) => v !== null && Number.isFinite(v)); return vals.length ? (dir === 'min' ? Math.min(...vals) : Math.max(...vals)) : null; };
    const minCost = best('cost', 'min'); const maxKwh = best('annualKwh', 'max'); const minPay = best('simplePaybackYears', 'min');
    for (const r of rows) {
        const sCost = minCost && r.cost ? minCost / r.cost : 0; const sYield = maxKwh ? num(r.annualKwh, 0) / maxKwh : 0; const sPay = minPay && r.simplePaybackYears ? minPay / r.simplePaybackYears : 0; const sFit = num(r.fitScore, 1);
        r.score = round((sCost * weights.cost + sYield * weights.yield + sPay * weights.payback + sFit * weights.fit) * 100, 1);
    }
    const ranked = [...rows].sort((a, b) => b.score - a.score);
    return { ranked, best: ranked[0], table: ranked.map((r) => ({ name: r.name, kw: r.kw, cost: r.cost, annualKwh: r.annualKwh, payback: r.simplePaybackYears, score: r.score })) };
}

/* ---------- 150: survey-to-design traceability ---------- */
export const TRACE_LINKS = [
    { design: 'tiltDeg', survey: 'planes', how: 'pitch of the selected roof plane' },
    { design: 'azimuthDeg', survey: 'planes', how: 'azimuth of the selected roof plane' },
    { design: 'shadingLossPct', survey: 'obstacles', how: 'seasonal shading analysis of surveyed obstacles' },
    { design: 'phases', survey: 'phases', how: 'supply phases recorded at the switchboard' },
    { design: 'mainSwitchA', survey: 'mainSwitchA', how: 'main switch rating photographed' },
    { design: 'roofType', survey: 'roofType', how: 'roof material classification' },
    { design: 'batteryLocation', survey: 'batteryLocation', how: 'candidate battery location assessed' },
    { design: 'moduleCount', survey: 'planes', how: 'layout on the usable area after setbacks and exclusions' }
];
export function traceability(survey = {}, design = {}) {
    const rows = TRACE_LINKS.map((l) => { const sv = survey[l.survey]; const dv = design[l.design]; const hasSurvey = Array.isArray(sv) ? sv.length > 0 : sv !== undefined && sv !== null && sv !== ''; const hasDesign = dv !== undefined && dv !== null && dv !== ''; return { ...l, surveyValue: Array.isArray(sv) ? `${sv.length} items` : sv ?? null, designValue: dv ?? null, status: hasDesign && hasSurvey ? 'traced' : hasDesign ? 'untraced' : 'open' }; });
    const untraced = rows.filter((r) => r.status === 'untraced');
    return { rows, traced: rows.filter((r) => r.status === 'traced').length, untraced: untraced.map((r) => r.design), coveragePct: Math.round((rows.filter((r) => r.status !== 'untraced').length / rows.length) * 100) };
}

/* ---------- self-tests ---------- */
export const FEATURES = [
    { id: 'survey.schema', title: 'Guided survey schema with six sections and typed fields', test: () => SURVEY_SECTIONS.length === 6 && Object.keys(emptySurvey()).length >= 18 },
    { id: 'survey.validate', title: 'Completeness validation reports missing required fields and errors', test: () => { const e = validateSurvey(emptySurvey()); const full = { ...emptySurvey(), address: '1 Sun St', storeys: 1, roofType: 'tile', planes: [{}], roofCondition: 'good', asbestos: false, phases: '1', mainSwitchA: 63, switchboardLocation: 'garage', spareWays: 2, menLinkOk: true, photos: [1, 2, 3, 4], customerSigned: true }; const f = validateSurvey(full); const bad = validateSurvey({ ...full, mainSwitchA: 5, roofType: 'straw' }); return !e.ok && e.completenessPct === 0 && e.missing.length === 13 && f.ok && f.readyForDesign && !bad.ok && bad.errors.length === 2; } },
    { id: 'survey.validate.conditional', title: 'Battery location becomes required when a battery is in scope', test: () => validateSurvey({ ...emptySurvey(), batteryWanted: true }).missing.some((m) => m.key === 'batteryLocation') && !validateSurvey(emptySurvey()).missing.some((m) => m.key === 'batteryLocation') },
    { id: 'survey.photo.record', title: 'Geotagged photo records validate coordinates, source and time', test: () => { const ok = photoRecord({ file: 'roof.jpg', lat: -33.86, lng: 151.2, takenAt: '2026-01-05T02:00:00Z', source: 'drone', headingDeg: 370, tags: ['roof'] }); const bad = photoRecord({ file: 'x', lat: 95, lng: 0, source: 'fax' }); return ok.ok && ok.photo.headingDeg === 10 && !bad.ok && bad.errors.length === 2; } },
    { id: 'survey.photo.near', title: 'Photos near the site by haversine distance and tag coverage', test: () => { const photos = [{ file: 'a', lat: -33.8600, lng: 151.2000, tags: ['roof'] }, { file: 'b', lat: -33.8700, lng: 151.2000, tags: ['meter'] }]; const near = photosNear(photos, { lat: -33.8601, lng: 151.2001 }, 100); const cov = photoCoverage(photos); return near.length === 1 && near[0].file === 'a' && near[0].distanceM > 10 && cov.missing.length === 2; } },
    { id: 'survey.polygon.area', title: 'Polygon area by the shoelace formula', test: () => polygonArea([{ x: 0, y: 0 }, { x: 8, y: 0 }, { x: 8, y: 5 }, { x: 0, y: 5 }]) === 40 },
    { id: 'survey.polygon.edges', title: 'Roof outline from measured edges with closure error', test: () => { const p = polygonFromEdges([{ lengthM: 8, bearingDeg: 90 }, { lengthM: 5, bearingDeg: 180 }, { lengthM: 8, bearingDeg: 270 }, { lengthM: 5, bearingDeg: 0 }]); const open = polygonFromEdges([{ lengthM: 8, bearingDeg: 90 }, { lengthM: 5, bearingDeg: 180 }]); return p.closed && p.closureErrorM < 0.01 && polygonArea(p.points) === 40 && !open.closed; } },
    { id: 'survey.pitch', title: 'Pitch from rise/run and slope/run; slope area', test: () => pitchFromRiseRun(1, 1) === 45 && Math.abs(pitchFromRiseRun(2, 5) - 21.8) < 0.1 && Math.abs(pitchFromSlopeRun(5, 4.33) - 30) < 0.2 && Math.abs(slopeArea(40, 22.5) - 43.3) < 0.1 },
    { id: 'survey.azimuth', title: 'Azimuth from bearing (with declination) and from the eave edge', test: () => azimuthFromBearing(350, { magneticDeclinationDeg: 12 }) === 2 && azimuthFromEave({ x: 0, y: 0 }, { x: 10, y: 0 }, 'left') === 0 && azimuthFromEave({ x: 0, y: 0 }, { x: 10, y: 0 }, 'right') === 180 },
    { id: 'survey.roofPlane', title: 'Roof plane assembled from field measurements', test: () => { const p = roofPlane({ name: 'N', edges: [{ lengthM: 10, bearingDeg: 90 }, { lengthM: 4, bearingDeg: 180 }, { lengthM: 10, bearingDeg: 270 }, { lengthM: 4, bearingDeg: 0 }], riseM: 1, runM: 2.5, eaveBearingDeg: 270 }); return p.closed && p.planAreaM2 === 40 && p.pitchDeg === 21.8 && p.azimuthDeg === 0 && p.slopeAreaM2 > 42 && p.orientationFactor > 0.98; } },
    { id: 'survey.material', title: 'Roof material classification from free text', test: () => classifyMaterial('Colorbond corrugated').id === 'tin' && classifyMaterial('Kliplok 700').id === 'kliplok' && !classifyMaterial('Super Six fibro').installable && classifyMaterial('terracotta tiles').fragile },
    { id: 'survey.condition', title: 'Roof condition score, actions and installability', test: () => { const good = assessRoofCondition({ ageYears: 5 }); const bad = assessRoofCondition({ ageYears: 45, rustPct: 30, sagging: true, leaks: true }); return good.condition === 'good' && good.actions.length === 0 && bad.condition === 'poor' && bad.actions.length >= 4 && !bad.installable; } },
    { id: 'survey.structuralLoad', title: 'Structural load check: panel mass per m² against the allowance', test: () => { const ok = structuralLoadCheck({ panelKg: 21.5, panelAreaM2: 1.95, rackingKgPerM2: 3 }); const heavy = structuralLoadCheck({ panelKg: 21.5, panelAreaM2: 1.95, ballastKgPerM2: 40, allowanceKgPerM2: 20 }); return ok.ok && ok.totalKgPerM2 > 13 && ok.totalKgPerM2 < 15 && !heavy.ok && heavy.engineerRequired && heavy.findings.length >= 1; } },
    { id: 'survey.setbacks', title: 'Setbacks reduce the usable rectangle', test: () => { const u = applySetbacks({ widthM: 8, depthM: 5 }, { edge: 0.3, ridge: 0.3, eave: 0.2 }); return u.widthM === 7.4 && u.depthM === 4.5 && u.areaM2 === 33.3; } },
    { id: 'survey.exclusions', title: 'Exclusion zones remove the modules they overlap', test: () => { const none = layoutWithExclusions({ widthM: 8, depthM: 6 }); const withZone = layoutWithExclusions({ widthM: 8, depthM: 6, exclusions: [{ x: 3, y: 2, widthM: 1, depthM: 1, reason: 'skylight' }] }); return none.count === 18 && withZone.count < 18 && withZone.removed.every((m) => m.reason === 'skylight') && withZone.usableAreaM2 < none.usableAreaM2; } },
    { id: 'survey.pointCloud.parse', title: 'Point cloud parser accepts CSV / XYZ and skips bad lines', test: () => { const r = parsePointCloud('# x y z\n0,0,5\n1 0 5.5\nbad line\n0;1;5'); return r.points.length === 3 && r.skipped === 1; } },
    { id: 'survey.pointCloud.fit', title: 'Least-squares plane fit recovers pitch and azimuth from drone/LiDAR points', test: () => { const pts = []; for (let x = 0; x <= 8; x += 2) for (let y = 0; y <= 6; y += 2) pts.push({ x, y, z: 5 - 0.4 * y }); const f = fitPlane(pts); return f.ok && Math.abs(f.pitchDeg - 21.8) < 0.1 && f.azimuthDeg === 0 && f.rmsM < 0.001 && f.quality === 'good' && !fitPlane([{ x: 0, y: 0, z: 0 }, { x: 1, y: 1, z: 1 }, { x: 2, y: 2, z: 2 }]).ok; } },
    { id: 'survey.pointCloud.segment', title: 'Two roof planes segmented from one cloud', test: () => { const pts = []; for (let x = 0; x <= 8; x += 1) for (let y = 0; y <= 4; y += 1) { pts.push({ x, y, z: 5 - 0.4 * y }); pts.push({ x, y: 5 + y, z: 3.4 + 0.4 * y }); } const s = segmentPlanes(pts); return s.planes.length === 2 && s.planes.every((p) => Math.abs(p.pitchDeg - 21.8) < 0.5) && new Set(s.planes.map((p) => p.azimuthDeg)).size === 2; } },
    { id: 'survey.satelliteTile', title: 'Satellite tile coordinates and URL template', test: () => { const t = satelliteTileUrl({ lat: -33.8688, lng: 151.2093, zoom: 19, template: 'https://t.example/{z}/{x}/{y}.png' }); return t.z === 19 && t.x === 482358 && t.y === 314621 && t.url === 'https://t.example/19/482358/314621.png' && t.metresPerPixel < 0.3; } },
    { id: 'survey.planes.summary', title: 'Multiple roof planes summarised and ranked', test: () => { const s = summarisePlanes([{ name: 'N', widthM: 8, depthM: 6, pitchDeg: 22, azimuthDeg: 0 }, { name: 'S', widthM: 8, depthM: 6, pitchDeg: 22, azimuthDeg: 180 }]); return s.totalModules === 36 && s.best.name === 'N' && s.blendedFactor < 0.95 && s.blendedFactor > 0.8; } },
    { id: 'survey.revision.diff', title: 'Revision diff lists added, removed and changed design fields', test: () => { const d = diffRevisions({ kw: 6.6, inverter: { id: 'A' }, note: 'x' }, { kw: 8.8, inverter: { id: 'B' }, batteryKwh: 13 }); const s = summariseDiff(d); return s.total === 4 && s.changed === 2 && s.added === 1 && s.removed === 1 && d.some((c) => c.path === 'inverter.id'); } },
    { id: 'survey.approval', title: 'Approval signature bound to a content hash; edits invalidate it', test: () => { const design = { kw: 6.6, moduleId: 'PV1' }; const a = approvalRecord({ design, revision: 'R2', approver: 'Nova', signature: 'N. Designer' }); const bad = approvalRecord({ design, revision: 'R2', approver: 'Nova' }); return a.ok && verifyApproval(a.approval, { moduleId: 'PV1', kw: 6.6, updatedAt: 'later' }).valid && !verifyApproval(a.approval, { ...design, kw: 8.8 }).valid && !bad.ok; } },
    { id: 'survey.assumptions', title: 'Assumption annotations with verification status and disclosure text', test: () => { const list = [assumption({ key: 'tMin', value: -2, unit: '°C', confidence: 'measured' }), assumption({ key: 'soiling', value: 2, unit: '%' })]; const r = assumptionsReport(list); return r.unverified.length === 1 && r.unverified[0] === 'soiling' && /tMin: -2 °C \(measured/.test(r.disclosure) && DEFAULT_ASSUMPTIONS.length >= 5; } },
    { id: 'survey.windRegion', title: 'Wind region classification', test: () => windRegion({ state: 'VIC' }).region === 'A' && windRegion({ state: 'QLD', latitudeDeg: -16.9, distanceToCoastKm: 5 }).region === 'C' && windRegion({ state: 'WA', latitudeDeg: -20.3, distanceToCoastKm: 2 }).region === 'D' && windRegion({ state: 'NSW', latitudeDeg: -28.5, distanceToCoastKm: 10 }).region === 'B' },
    { id: 'survey.corrosion', title: 'Corrosion category (AS 4312) drives fastener specification', test: () => corrosionCategory({ distanceToSurfCoastM: 50 }).category === 'C5' && corrosionCategory({ distanceToSurfCoastM: 5000 }).category === 'C3' && corrosionCategory({}).category === 'C2' && corrosionCategory({ industrial: true }).category === 'C4' },
    { id: 'survey.bushfire', title: 'Bushfire attack level from vegetation, distance and slope', test: () => bushfireAttackLevel({ vegetation: 'forest', distanceM: 10 }).bal === 'BAL-FZ' && bushfireAttackLevel({ vegetation: 'forest', distanceM: 40 }).bal === 'BAL-19' && bushfireAttackLevel({ vegetation: 'forest', distanceM: 60 }).bal === 'BAL-12.5' && bushfireAttackLevel({ vegetation: 'grassland', distanceM: 150 }).bal === 'BAL-LOW' && bushfireAttackLevel({ vegetation: 'forest', distanceM: 30, slope: 'downslope5' }).bal === 'BAL-29' && bushfireAttackLevel({ vegetation: 'forest', distanceM: 30, fdi: 40 }).bal === 'BAL-19' },
    { id: 'survey.flood', title: 'Flood exposure sets the minimum equipment height', test: () => { const f = floodExposure({ zone: 'medium', floorLevelM: 10.2, floodLevelM: 10.5 }); return f.atRisk && f.minEquipmentHeightM === 11 && f.aboveFloorMm === 800 && !floodExposure({}).atRisk; } },
    { id: 'survey.heritage', title: 'Heritage constraints require a permit and design guidance', test: () => heritageConstraint({ overlay: true }).permitRequired && heritageConstraint({ conservationArea: true, visibleFromStreet: false }).permitRequired === false && heritageConstraint({ listed: true }).designGuidance.length === 4 },
    { id: 'survey.access', title: 'Site access constraints: hoist, scaffold, parking', test: () => { const a = siteAccess({ roofHeightM: 7, drivewayWidthM: 2, parkingAvailable: false }); return a.craneOrHoist && a.scaffold && a.issues.length >= 4 && a.extraCrewHours >= 7 && siteAccess({}).issues.length === 0; } },
    { id: 'survey.fallProtection', title: 'Fall protection controls by height, pitch and edge protection', test: () => { const low = fallProtection({ roofHeightM: 1.5 }); const steep = fallProtection({ roofHeightM: 7, pitchDeg: 40 }); return !low.required && steep.required && steep.riskClass === 'high' && steep.swmsRequired && steep.controls.length >= 4; } },
    { id: 'survey.constraintRow', title: 'Classified constraints map onto the site_constraints register', test: () => { const r = constraintRow('corrosion', corrosionCategory({ distanceToSurfCoastM: 500 })); return r.kind === 'corrosion' && r.value === 'C4' && /316/.test(r.note); } },
    { id: 'survey.clearance', title: 'Equipment clearance check finds overlaps, short clearances and out-of-bounds items', test: () => { const r = clearanceCheck([{ id: 'inverter', x: 0, y: 1000, w: 500, h: 600, clearanceMm: 200 }, { id: 'battery', x: 600, y: 300, w: 700, h: 1100, clearanceMm: 600 }, { id: 'window', x: 1300, y: 1200, w: 900, h: 900, clearanceMm: 600 }], { w: 2000, h: 2400 }); return !r.ok && r.violations.some((v) => v.kind === 'clearance') && r.violations.some((v) => v.kind === 'outside') && /<svg/.test(clearanceSvg([{ id: 'b', x: 0, y: 0, w: 100, h: 100 }])); } },
    { id: 'survey.takeoff', title: 'Material takeoff from the array layout', test: () => { const t = materialTakeoff({ rows: 2, columns: 9, roofType: 'tile', batteries: 1 }); const rails = t.items.find((i) => i.item === 'Rail'); const clamps = t.items.find((i) => i.item === 'Mid clamps'); return t.summary.modules === 18 && rails.quantity >= 10 && clamps.quantity === 32 && t.items.some((i) => /Tile hooks/.test(i.item)) && t.items.some((i) => /Battery mounting/.test(i.item)); } },
    { id: 'survey.alternatives', title: 'Design alternatives ranked by cost, yield, payback and fit', test: () => { const r = compareAlternatives([{ name: 'A 6.6', kw: 6.6, cost: 7000, annualKwh: 9500, annualSavings: 1800 }, { name: 'B 10', kw: 10, cost: 11500, annualKwh: 14000, annualSavings: 2300 }, { name: 'C 13 + bat', kw: 13.2, cost: 22000, annualKwh: 18500, annualSavings: 3200 }]); return r.ranked.length === 3 && r.best.name === 'A 6.6' && r.table[2].name === 'C 13 + bat' && r.ranked[0].simplePaybackYears === 3.9; } },
    { id: 'survey.traceability', title: 'Survey-to-design traceability flags design values with no survey source', test: () => { const t = traceability({ planes: [{}], phases: '1', roofType: 'tile' }, { tiltDeg: 22, azimuthDeg: 0, phases: 1, mainSwitchA: 63 }); return t.traced === 3 && t.untraced.length === 1 && t.untraced[0] === 'mainSwitchA' && t.coveragePct === 88; } }
];
