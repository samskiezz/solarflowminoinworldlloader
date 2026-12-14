/**
 * Shading analysis: solar position (declination, equation of time, hour
 * angle, altitude and azimuth), horizon profile import (azimuth/elevation
 * CSV), obstacle shadow elevations, and a seasonal simulation that walks the
 * sun across every month to produce monthly and annual shading loss factors
 * that feed yield.annualYield({ shadingLossPct }).
 *
 * Conventions: latitude negative in the southern hemisphere, azimuth 0 = north
 * clockwise (the same as pv.orientationFactor), elevation in degrees above the
 * horizontal, hours in local solar time.
 */
import { num, round } from './pv.js';

const DEG = Math.PI / 180;
const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
export const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/* ---------- solar position ---------- */
export function dayOfYear(month, day = 15) { let n = 0; for (let m = 0; m < month - 1; m++) n += MONTH_DAYS[m]; return n + day; }
/** Solar declination (Cooper, degrees). */
export function declination(n) { return round(23.45 * Math.sin(DEG * (360 / 365) * (284 + num(n))), 3); }
/** Equation of time in minutes (Spencer). */
export function equationOfTime(n) {
    const b = (2 * Math.PI * (num(n) - 1)) / 365;
    return round(229.18 * (0.000075 + 0.001868 * Math.cos(b) - 0.032077 * Math.sin(b) - 0.014615 * Math.cos(2 * b) - 0.04089 * Math.sin(2 * b)), 2);
}
/** Local clock time → solar time (hours) for a longitude and its standard meridian (AEST = 150°E). */
export function solarTime(clockHours, n, longitudeDeg, standardMeridianDeg = 150) {
    return round(num(clockHours) + (4 * (num(longitudeDeg) - num(standardMeridianDeg)) + equationOfTime(n)) / 60, 3);
}
export function hourAngle(solarHours) { return 15 * (num(solarHours) - 12); }
/** Altitude and azimuth of the sun. */
export function solarPosition({ latitudeDeg, dayOfYear: n, solarHours }) {
    const lat = num(latitudeDeg) * DEG; const dec = declination(n) * DEG; const h = hourAngle(solarHours) * DEG;
    const sinAlt = Math.sin(lat) * Math.sin(dec) + Math.cos(lat) * Math.cos(dec) * Math.cos(h);
    const alt = Math.asin(Math.max(-1, Math.min(1, sinAlt)));
    const cosAz = (Math.sin(dec) * Math.cos(lat) - Math.cos(dec) * Math.sin(lat) * Math.cos(h)) / Math.max(1e-9, Math.cos(alt));
    let az = Math.acos(Math.max(-1, Math.min(1, cosAz))) / DEG;
    if (h > 0) az = 360 - az;
    return { altitudeDeg: round(alt / DEG, 2), azimuthDeg: round(az, 2), zenithDeg: round(90 - alt / DEG, 2) };
}
/** Sunrise/sunset solar hours and day length. */
export function dayLength(latitudeDeg, n) {
    const lat = num(latitudeDeg) * DEG; const dec = declination(n) * DEG;
    const x = -Math.tan(lat) * Math.tan(dec);
    if (x >= 1) return { sunrise: null, sunset: null, hours: 0 };
    if (x <= -1) return { sunrise: 0, sunset: 24, hours: 24 };
    const ws = Math.acos(x) / DEG;
    return { sunrise: round(12 - ws / 15, 2), sunset: round(12 + ws / 15, 2), hours: round((2 * ws) / 15, 2) };
}
/** Hourly sun path for a day (for charts): [{hour, altitudeDeg, azimuthDeg}] while the sun is up. */
export function sunPath(latitudeDeg, n, stepHours = 1) {
    const out = [];
    for (let t = 4; t <= 20; t += stepHours) { const p = solarPosition({ latitudeDeg, dayOfYear: n, solarHours: t }); if (p.altitudeDeg > 0) out.push({ hour: round(t, 2), ...p }); }
    return out;
}

/* ---------- 115: horizon profile import ---------- */
/** Parse "azimuth,elevation" CSV (header optional; also accepts tab/semicolon/space and 0..360 or -180..180 azimuths). */
export function parseHorizonCsv(text = '') {
    const rows = []; const errors = [];
    String(text).split(/\r?\n/).forEach((line, i) => {
        const t = line.trim(); if (!t || t.startsWith('#')) return;
        const parts = t.split(/[,;\t ]+/); const az = Number(parts[0]); const el = Number(parts[1]);
        if (!Number.isFinite(az) || !Number.isFinite(el)) { if (i > 0 || /\d/.test(t)) errors.push(`line ${i + 1}: ${t}`); return; }
        if (el < 0 || el > 90) { errors.push(`line ${i + 1}: elevation ${el} outside 0–90`); return; }
        rows.push({ azimuthDeg: ((az % 360) + 360) % 360, elevationDeg: el });
    });
    rows.sort((a, b) => a.azimuthDeg - b.azimuthDeg);
    const dedup = rows.filter((r, i) => i === 0 || r.azimuthDeg !== rows[i - 1].azimuthDeg);
    return { profile: dedup, errors: errors.filter((e) => !/^line 1:/.test(e) || rows.length === 0), points: dedup.length, ok: dedup.length >= 4 };
}
/** Interpolated horizon elevation at an azimuth (wraps around 360). */
export function horizonElevationAt(profile = [], azimuthDeg) {
    if (!profile.length) return 0;
    const az = ((num(azimuthDeg) % 360) + 360) % 360;
    let hi = profile.findIndex((p) => p.azimuthDeg >= az);
    if (hi === -1) hi = 0;
    const lo = hi === 0 ? profile.length - 1 : hi - 1;
    const a = profile[lo]; const b = profile[hi];
    if (a === b) return a.elevationDeg;
    const span = ((b.azimuthDeg - a.azimuthDeg) % 360 + 360) % 360 || 360;
    const w = ((az - a.azimuthDeg) % 360 + 360) % 360 / span;
    return round(a.elevationDeg + (b.elevationDeg - a.elevationDeg) * w, 2);
}
/** Horizon as a flat-sky (0°) profile at 10° steps – the default when nothing is imported. */
export function flatHorizon() { return Array.from({ length: 36 }, (_, i) => ({ azimuthDeg: i * 10, elevationDeg: 0 })); }

/* ---------- 113: obstacles ---------- */
/** Obstacle shadow: elevation of the obstacle top as seen from the array, over the azimuths it spans. */
export function obstacleElevation(ob, azimuthDeg) {
    const az = ((num(azimuthDeg) % 360) + 360) % 360; const b = ((num(ob.bearingDeg ?? ob.bearing_deg) % 360) + 360) % 360;
    const width = num(ob.widthDeg, ob.widthM && ob.distanceM ? (2 * Math.atan(num(ob.widthM) / 2 / num(ob.distanceM))) / DEG : 20);
    let d = Math.abs(az - b); if (d > 180) d = 360 - d;
    if (d > width / 2) return 0;
    const h = num(ob.heightM ?? ob.height_m) - num(ob.arrayHeightM, 0); const dist = num(ob.distanceM ?? ob.distance_m);
    return h > 0 && dist > 0 ? round(Math.atan(h / dist) / DEG, 2) : 0;
}
/** Combined obstruction elevation (horizon + obstacles) at an azimuth. */
export function obstructionAt({ horizon = [], obstacles = [] }, azimuthDeg) {
    return Math.max(horizonElevationAt(horizon, azimuthDeg), ...obstacles.map((o) => obstacleElevation(o, azimuthDeg)), 0);
}
/** Convert shading_obstacles register rows into obstacle objects. */
export function obstaclesFromRegister(rows = [], arrayHeightM = 0) { return rows.map((r) => ({ name: r.object, heightM: num(r.height_m, 0), distanceM: num(r.distance_m, 1), bearingDeg: num(r.bearing_deg, 0), widthDeg: num(r.width_deg, 20), arrayHeightM })); }

/* ---------- 114: seasonal shading ---------- */
/** Beam irradiance proxy on a tilted plane (clear sky, Kasten air mass attenuation); 0 when the sun is behind the plane. */
export function beamOnPlane({ altitudeDeg, azimuthDeg }, { tiltDeg = 20, arrayAzimuthDeg = 0 } = {}) {
    if (altitudeDeg <= 0) return 0;
    const alt = altitudeDeg * DEG; const tilt = num(tiltDeg) * DEG; const dAz = (azimuthDeg - num(arrayAzimuthDeg)) * DEG;
    const cosInc = Math.sin(alt) * Math.cos(tilt) + Math.cos(alt) * Math.sin(tilt) * Math.cos(dAz);
    const airMass = 1 / Math.max(0.05, Math.sin(alt) + 0.50572 * Math.pow(altitudeDeg + 6.07995, -1.6364));
    const dni = 1353 * Math.pow(0.7, Math.pow(airMass, 0.678));
    return Math.max(0, dni * cosInc);
}
/**
 * Monthly shading loss factors. Walks the 15th of each month at `stepHours` resolution, weights every step by the
 * beam irradiance on the array plane, and counts a step as shaded when the sun is below the horizon profile or an
 * obstacle. Only the beam component (≈ `beamFraction` of plane irradiance) is lost; diffuse is reduced by the sky
 * view factor of the obstruction.
 */
export function seasonalShading({ latitudeDeg, tiltDeg = 20, arrayAzimuthDeg = 0, horizon = [], obstacles = [], stepHours = 0.25, beamFraction = 0.75 }) {
    const months = [];
    const skyBlock = skyViewLoss({ horizon, obstacles });
    for (let m = 1; m <= 12; m++) {
        const n = dayOfYear(m); let total = 0; let shaded = 0; let shadedHours = 0;
        for (let t = 4; t <= 20; t += stepHours) {
            const pos = solarPosition({ latitudeDeg, dayOfYear: n, solarHours: t });
            if (pos.altitudeDeg <= 0) continue;
            const w = beamOnPlane(pos, { tiltDeg, arrayAzimuthDeg }) * stepHours; total += w;
            if (pos.altitudeDeg < obstructionAt({ horizon, obstacles }, pos.azimuthDeg)) { shaded += w; shadedHours += stepHours; }
        }
        const beamLoss = total > 0 ? shaded / total : 0;
        const loss = beamFraction * beamLoss + (1 - beamFraction) * skyBlock;
        months.push({ month: m, label: MONTHS[m - 1], beamLossPct: round(beamLoss * 100, 1), lossPct: round(loss * 100, 1), factor: round(1 - loss, 3), shadedHours: round(shadedHours, 2), sunHours: dayLength(latitudeDeg, n).hours });
    }
    // annual loss weighted by the plane's monthly beam totals (summer months carry more energy)
    const weights = months.map((mo) => { let s = 0; for (let t = 4; t <= 20; t += 0.5) s += beamOnPlane(solarPosition({ latitudeDeg, dayOfYear: dayOfYear(mo.month), solarHours: t }), { tiltDeg, arrayAzimuthDeg }); return s * MONTH_DAYS[mo.month - 1]; });
    const wSum = weights.reduce((a, b) => a + b, 0);
    const annualLoss = wSum > 0 ? months.reduce((s, mo, i) => s + (mo.lossPct / 100) * weights[i], 0) / wSum : 0;
    const worst = [...months].sort((a, b) => b.lossPct - a.lossPct)[0];
    return { months, annualLossPct: round(annualLoss * 100, 1), shadingLossPct: round(annualLoss * 100, 1), worstMonth: worst.label, skyViewLossPct: round(skyBlock * 100, 1), severity: annualLoss < 0.03 ? 'negligible' : annualLoss < 0.1 ? 'minor' : annualLoss < 0.25 ? 'significant' : 'severe' };
}
/** Fraction of the sky dome (weighted toward the zenith) hidden by horizon + obstacles; approximates the diffuse loss. */
export function skyViewLoss({ horizon = [], obstacles = [] }) {
    let blocked = 0; let total = 0;
    for (let az = 0; az < 360; az += 5) { const e = obstructionAt({ horizon, obstacles }, az) * DEG; blocked += 1 - Math.cos(e); total += 1; }
    return round(blocked / total, 4);
}
/** Minimum row spacing so a module row does not shade the next at the design hour (9:00 / 15:00 solar, winter solstice). */
export function rowSpacing({ latitudeDeg, moduleLengthM = 1.722, tiltDeg = 20, designHour = 9 }) {
    const n = dayOfYear(num(latitudeDeg) < 0 ? 6 : 12, 21);
    const pos = solarPosition({ latitudeDeg, dayOfYear: n, solarHours: designHour });
    const h = num(moduleLengthM) * Math.sin(num(tiltDeg) * DEG);
    const shadow = pos.altitudeDeg > 0 ? h / Math.tan(pos.altitudeDeg * DEG) * Math.abs(Math.cos((pos.azimuthDeg - (num(latitudeDeg) < 0 ? 0 : 180)) * DEG)) : Infinity;
    const pitch = num(moduleLengthM) * Math.cos(num(tiltDeg) * DEG) + shadow;
    return { rowHeightM: round(h, 3), shadowLengthM: Number.isFinite(shadow) ? round(shadow, 3) : null, minPitchM: Number.isFinite(pitch) ? round(pitch, 3) : null, sunAltitudeDeg: pos.altitudeDeg, groundCoverRatio: Number.isFinite(pitch) ? round(num(moduleLengthM) / pitch, 3) : null };
}
/** SVG of the horizon/obstacle skyline with the sun paths of the solstices and equinox. */
export function skylineSvg({ latitudeDeg, horizon = [], obstacles = [] }, { width = 720, height = 220 } = {}) {
    const x = (az) => (az / 360) * width; const y = (el) => height - (el / 90) * height;
    const sky = []; for (let az = 0; az <= 360; az += 5) sky.push(`${x(az).toFixed(1)},${y(obstructionAt({ horizon, obstacles }, az)).toFixed(1)}`);
    const path = (n, colour) => { const pts = sunPath(latitudeDeg, n, 0.25).map((p) => `${x(p.azimuthDeg).toFixed(1)},${y(p.altitudeDeg).toFixed(1)}`); return `<polyline points="${pts.join(' ')}" fill="none" stroke="${colour}" stroke-width="1.5"/>`; };
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" class="skyline"><rect width="${width}" height="${height}" fill="#dfeeff"/><polygon points="0,${height} ${sky.join(' ')} ${width},${height}" fill="#5a6b5d"/>${path(dayOfYear(12, 21), '#e67e22')}${path(dayOfYear(3, 21), '#f1c40f')}${path(dayOfYear(6, 21), '#3498db')}${[0, 90, 180, 270].map((a) => `<text x="${x(a) + 2}" y="12" font-size="10">${['N', 'E', 'S', 'W'][a / 90]}</text>`).join('')}</svg>`;
}

export const FEATURES = [
    { id: 'shading.declination', title: 'Solar declination through the year', test: () => Math.abs(declination(dayOfYear(6, 21)) - 23.45) < 0.1 && Math.abs(declination(dayOfYear(12, 21)) + 23.45) < 0.1 && Math.abs(declination(dayOfYear(3, 21))) < 1 },
    { id: 'shading.equationOfTime', title: 'Equation of time and solar time correction', test: () => Math.abs(equationOfTime(dayOfYear(11, 3)) - 16.4) < 1 && Math.abs(equationOfTime(dayOfYear(2, 11)) + 14.2) < 1 && Math.abs(solarTime(12, dayOfYear(6, 15), 151.2) - 12.05) < 0.1 },
    { id: 'shading.solarPosition', title: 'Sun altitude/azimuth for Sydney at solar noon and mid-afternoon', test: () => { const noon = solarPosition({ latitudeDeg: -33.87, dayOfYear: dayOfYear(12, 21), solarHours: 12 }); const pm = solarPosition({ latitudeDeg: -33.87, dayOfYear: dayOfYear(6, 21), solarHours: 15 }); return Math.abs(noon.altitudeDeg - 79.6) < 0.5 && noon.azimuthDeg === 0 && pm.altitudeDeg > 10 && pm.altitudeDeg < 25 && pm.azimuthDeg > 300 && pm.azimuthDeg < 330; } },
    { id: 'shading.dayLength', title: 'Day length at the solstices (southern hemisphere)', test: () => { const s = dayLength(-33.87, dayOfYear(12, 21)); const w = dayLength(-33.87, dayOfYear(6, 21)); return s.hours > 14 && s.hours < 14.6 && w.hours > 9.6 && w.hours < 10.1 && dayLength(-80, dayOfYear(6, 21)).hours === 0; } },
    { id: 'shading.sunPath', title: 'Hourly sun path only while the sun is up', test: () => { const p = sunPath(-33.87, dayOfYear(6, 21)); return p.length >= 9 && p.length <= 11 && p.every((x) => x.altitudeDeg > 0); } },
    { id: 'shading.horizon.parse', title: 'Horizon CSV import (header, mixed separators, wrap, validation)', test: () => { const r = parseHorizonCsv('azimuth,elevation\n0,5\n90;12\n180\t3\n270 8\n-45,6\nfoo,bar\n45,95'); return r.ok && r.points === 5 && r.profile[0].azimuthDeg === 0 && r.profile.find((p) => p.azimuthDeg === 315).elevationDeg === 6 && r.errors.length === 2; } },
    { id: 'shading.horizon.interpolate', title: 'Horizon elevation interpolates around the circle', test: () => { const h = parseHorizonCsv('0,10\n90,20\n180,0\n270,0').profile; return horizonElevationAt(h, 45) === 15 && horizonElevationAt(h, 315) === 5 && horizonElevationAt(h, 90) === 20 && horizonElevationAt([], 10) === 0; } },
    { id: 'shading.obstacle', title: 'Obstacle shadow elevation over its angular width', test: () => obstacleElevation({ heightM: 10, distanceM: 10, bearingDeg: 0, widthDeg: 40 }, 15) === 45 && obstacleElevation({ heightM: 10, distanceM: 10, bearingDeg: 0, widthDeg: 40 }, 25) === 0 && obstacleElevation({ heightM: 6, distanceM: 10, bearingDeg: 350, widthM: 8, arrayHeightM: 3 }, 355) > 16 },
    { id: 'shading.register', title: 'Register rows become obstacles', test: () => { const o = obstaclesFromRegister([{ object: 'Gum tree', height_m: 12, distance_m: 15, bearing_deg: 20 }], 3); return o.length === 1 && o[0].heightM === 12 && obstructionAt({ obstacles: o }, 20) > 30; } },
    { id: 'shading.beamOnPlane', title: 'Beam irradiance proxy favours a north-facing plane in the south', test: () => { const sun = { altitudeDeg: 45, azimuthDeg: 0 }; return beamOnPlane(sun, { tiltDeg: 30, arrayAzimuthDeg: 0 }) > beamOnPlane(sun, { tiltDeg: 30, arrayAzimuthDeg: 180 }) && beamOnPlane({ altitudeDeg: -5, azimuthDeg: 0 }) === 0 && beamOnPlane(sun, { tiltDeg: 0 }) > 600; } },
    { id: 'shading.seasonal.none', title: 'Flat horizon and no obstacles → negligible loss', test: () => { const r = seasonalShading({ latitudeDeg: -33.87, horizon: flatHorizon() }); return r.annualLossPct === 0 && r.severity === 'negligible' && r.months.length === 12 && r.months.every((m) => m.factor === 1); } },
    { id: 'shading.seasonal.winterTree', title: 'A northern tree shades more in winter than summer', test: () => { const r = seasonalShading({ latitudeDeg: -33.87, obstacles: [{ heightM: 12, distanceM: 12, bearingDeg: 0, widthDeg: 60 }] }); const jun = r.months[5]; const dec = r.months[11]; return jun.lossPct > dec.lossPct && jun.lossPct > 20 && r.annualLossPct > 5 && r.annualLossPct < 60 && r.worstMonth === 'Jun' && r.severity !== 'negligible'; } },
    { id: 'shading.seasonal.eastHill', title: 'An eastern ridge removes mornings and the sky-view loss is counted', test: () => { const horizon = parseHorizonCsv('0,0\n60,30\n90,35\n120,30\n180,0\n270,0').profile; const r = seasonalShading({ latitudeDeg: -33.87, horizon }); return r.annualLossPct > 3 && r.skyViewLossPct > 0 && r.months.every((m) => m.shadedHours > 0); } },
    { id: 'shading.rowSpacing', title: 'Row spacing for tilt frames at the winter design hour', test: () => { const r = rowSpacing({ latitudeDeg: -33.87, tiltDeg: 20 }); return r.minPitchM > 2.5 && r.minPitchM < 4 && r.groundCoverRatio < 0.7 && r.sunAltitudeDeg > 15; } },
    { id: 'shading.skylineSvg', title: 'Skyline SVG with three sun paths', test: () => { const s = skylineSvg({ latitudeDeg: -33.87, obstacles: [{ heightM: 5, distanceM: 10, bearingDeg: 90 }] }); return s.startsWith('<svg') && (s.match(/<polyline/g) || []).length === 3 && /<polygon/.test(s); } }
];
