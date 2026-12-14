/**
 * Electrical design beyond the string/cable calculators in pv.js and ac.js:
 * MPPT allocation, cable route planning, conduit fill, earthing layout,
 * a single-line diagram (SVG string), switchboard capacity and the existing
 * circuit inventory. Pure functions; figures from standards carry references.
 */
import { num, round, correctVoc, correctVmp, cellTemperature, dcVoltageDrop } from './pv.js';
import { voltageRise, deratedRating, inverterCurrent } from './ac.js';

/* ---------- 124: MPPT allocation ---------- */
/**
 * Assign strings to MPPT inputs. Strings sharing an MPPT should share orientation (mismatch costs yield); each MPPT
 * has a current and string-count limit and a voltage window.
 * @param {object[]} strings [{ id, modules, azimuthDeg, tiltDeg, moduleWatts }]
 * @param {object[]} mppts   [{ id, maxInputCurrent, maxStrings, mpptMin, mpptMax, maxDcVoltage }]
 * @param {object} module    { voc, vmp, isc, tempCoeffVoc, tempCoeffPmax }
 */
export function allocateMppts({ strings = [], mppts = [], module = {}, site = { tMin: -5, tAmbientMax: 42 }, orientationToleranceDeg = 15 }) {
    const vocCold = correctVoc(module.voc, module.tempCoeffVoc, num(site.tMin, -5));
    const vmpHot = correctVmp(module.vmp, module.tempCoeffPmax ?? module.tempCoeffVmp, cellTemperature(num(site.tAmbientMax, 42)));
    const isc = num(module.isc, 0);
    const sameOrientation = (a, b) => { let d = Math.abs(num(a.azimuthDeg, 0) - num(b.azimuthDeg, 0)); if (d > 180) d = 360 - d; return d <= orientationToleranceDeg && Math.abs(num(a.tiltDeg, 0) - num(b.tiltDeg, 0)) <= orientationToleranceDeg; };
    const slots = mppts.map((m) => ({ ...m, strings: [], currentA: 0 }));
    const unassigned = []; const warnings = [];
    const sorted = [...strings].sort((a, b) => num(b.modules) - num(a.modules));
    for (const s of sorted) {
        const need = 1.25 * isc; // AS/NZS 5033 string current basis
        const vmax = num(s.modules) * vocCold; const vmin = num(s.modules) * vmpHot;
        const fits = (m) => m.strings.length < num(m.maxStrings, 2) && m.currentA + need <= num(m.maxInputCurrent, Infinity) && vmax <= num(m.maxDcVoltage, Infinity) && (!m.mpptMax || vmin <= num(m.mpptMax)) && (!m.mpptMin || vmin >= num(m.mpptMin));
        const same = slots.find((m) => fits(m) && m.strings.length && m.strings.every((x) => sameOrientation(x, s)));
        const empty = slots.find((m) => fits(m) && !m.strings.length);
        const any = slots.find(fits);
        const target = same || empty || any;
        if (!target) { unassigned.push({ ...s, reason: vmax > Math.min(...slots.map((m) => num(m.maxDcVoltage, Infinity))) ? 'exceeds maximum d.c. voltage' : 'no MPPT with spare current / string capacity' }); continue; }
        if (target === any && target !== same && target !== empty) warnings.push(`String ${s.id} shares MPPT ${target.id} with a different orientation – expect mismatch loss`);
        target.strings.push(s); target.currentA = round(target.currentA + need, 2);
    }
    const plan = slots.map((m) => { const watts = m.strings.reduce((w, s) => w + num(s.modules) * num(s.moduleWatts, module.watts || 0), 0); return { id: m.id, strings: m.strings.map((s) => s.id), stringCount: m.strings.length, currentA: m.currentA, maxInputCurrent: m.maxInputCurrent, kwDc: round(watts / 1000, 2), voltageColdV: m.strings.length ? round(Math.max(...m.strings.map((s) => num(s.modules) * vocCold)), 1) : 0, voltageHotV: m.strings.length ? round(Math.min(...m.strings.map((s) => num(s.modules) * vmpHot)), 1) : 0, mixedOrientation: m.strings.length > 1 && !m.strings.every((s) => sameOrientation(s, m.strings[0])) }; });
    const used = plan.filter((p) => p.stringCount); const kws = used.map((p) => p.kwDc);
    if (kws.length > 1 && Math.max(...kws) > 0 && (Math.max(...kws) - Math.min(...kws)) / Math.max(...kws) > 0.5) warnings.push('MPPT power is unbalanced by more than 50 % – check the inverter per-MPPT limit');
    return { plan, unassigned, warnings, ok: unassigned.length === 0, vocColdV: round(vocCold, 2), vmpHotV: round(vmpHot, 2), reference: 'AS/NZS 5033:2021 Cl 4.2 (voltage), inverter datasheet MPPT limits' };
}

/* ---------- 127: cable route planning ---------- */
export const ROUTE_METHODS = {
    roof_rail: { label: 'Clipped under modules / in rail', ambientC: 60, grouping: 1, protection: 'UV-rated PV cable, mechanical protection where exposed', conduit: false },
    roof_conduit: { label: 'Conduit on roof (HD, UV-stabilised)', ambientC: 60, grouping: 1, protection: 'HD conduit, saddles ≤ 1 m, expansion joints', conduit: true },
    ceiling: { label: 'Ceiling space', ambientC: 50, grouping: 2, protection: 'HD conduit or metal; labelled "SOLAR" every 2 m; AS/NZS 5033 restricts d.c. in ceilings to conduit', conduit: true },
    wall_external: { label: 'External wall', ambientC: 40, grouping: 1, protection: 'Conduit, UV-stabilised', conduit: true },
    wall_internal: { label: 'Internal wall cavity', ambientC: 35, grouping: 1, protection: 'Conduit; no joints concealed', conduit: true },
    underground: { label: 'Underground', ambientC: 25, grouping: 1, protection: 'HD conduit at ≥ 500 mm cover with marker tape (AS/NZS 3000 Cl 3.11)', conduit: true }
};
/** Evaluate a candidate route (sequence of segments) for a circuit. */
export function evaluateRoute({ segments = [], circuit = { kind: 'dc', currentA: 13, voltageV: 400, cableMm2: 6, phases: 1 } }) {
    const out = []; let lengthM = 0; let dropPct = 0; let penetrations = 0; let worstRating = Infinity;
    for (const seg of segments) {
        const method = ROUTE_METHODS[seg.method] || ROUTE_METHODS.roof_conduit;
        const len = num(seg.lengthM, 0); lengthM += len; penetrations += num(seg.penetrations, 0);
        let pct;
        if (circuit.kind === 'dc') pct = dcVoltageDrop({ currentA: circuit.currentA, lengthM: len, cableMm2: circuit.cableMm2, voltageV: circuit.voltageV }).dropPct;
        else { const r = voltageRise({ currentA: circuit.currentA, lengthM: len, cableMm2: circuit.cableMm2, phases: circuit.phases || 1 }); pct = r.pct || 0; worstRating = Math.min(worstRating, deratedRating(circuit.cableMm2, { ambientC: method.ambientC, grouping: method.grouping }) ?? Infinity); }
        dropPct += pct;
        out.push({ ...seg, label: method.label, dropPct: round(pct, 3), protection: method.protection, conduit: method.conduit });
    }
    const limit = circuit.kind === 'dc' ? 3 : 2;
    return { segments: out, lengthM: round(lengthM, 1), dropPct: round(dropPct, 3), limitPct: limit, withinLimit: dropPct <= limit, penetrations, ratingOk: circuit.kind === 'dc' ? true : worstRating >= num(circuit.currentA), conduitMetres: round(out.filter((s) => s.conduit).reduce((s, x) => s + num(x.lengthM, 0), 0), 1) };
}
/** Pick the best of several candidate routes: within limit first, then fewest penetrations, then shortest. */
export function planCableRoute({ candidates = [], circuit }) {
    const scored = candidates.map((c) => ({ name: c.name, ...evaluateRoute({ segments: c.segments, circuit }) }));
    const ranked = [...scored].sort((a, b) => (b.withinLimit && b.ratingOk) - (a.withinLimit && a.ratingOk) || a.penetrations - b.penetrations || a.lengthM - b.lengthM);
    return { routes: ranked, chosen: ranked[0] || null, allFail: ranked.length > 0 && !ranked.some((r) => r.withinLimit && r.ratingOk) };
}

/* ---------- 131: conduit fill ---------- */
/** Internal diameters (mm) of heavy-duty PVC conduit, nominal sizes. */
export const CONDUIT_ID_MM = { 20: 16.9, 25: 21.1, 32: 27.4, 40: 35.3, 50: 45.0, 63: 57.0, 80: 72.0, 100: 92.0 };
/** Overall diameters (mm) of common cables. */
export const CABLE_OD_MM = { 'pv4': 5.9, 'pv6': 6.9, 'pv10': 8.4, 'tps2.5': 9.0, 'tps4': 10.4, 'tps6': 11.6, 'tps10': 14.0, 'tps16': 16.5, 'earth6': 5.5, 'earth10': 6.5, 'cat6': 6.2, 'rs485': 5.0 };
/** Space factor by cable count (as commonly applied; AS/NZS 3000 Appendix C tabulates maxima for standard cables – verify against the table for a certified design). */
export function fillFactor(cableCount) { return cableCount === 1 ? 0.53 : cableCount === 2 ? 0.31 : 0.40; }
export function conduitFill({ cables = [], conduitMm = 25 }) {
    const id = CONDUIT_ID_MM[num(conduitMm)]; if (!id) return { error: `Unknown conduit size ${conduitMm}` };
    const list = cables.map((c) => ({ ...c, odMm: num(c.odMm, CABLE_OD_MM[c.type] || 0), count: Math.max(1, Math.round(num(c.count, 1))) }));
    const count = list.reduce((s, c) => s + c.count, 0);
    const cableArea = list.reduce((s, c) => s + c.count * Math.PI * (c.odMm / 2) ** 2, 0);
    const conduitArea = Math.PI * (id / 2) ** 2;
    const fill = cableArea / conduitArea; const factor = fillFactor(count);
    return { conduitMm: num(conduitMm), internalDiameterMm: id, cables: count, cableAreaMm2: round(cableArea, 1), conduitAreaMm2: round(conduitArea, 1), fillPct: round(fill * 100, 1), maxFillPct: round(factor * 100, 0), ok: fill <= factor, reference: 'AS/NZS 3000:2018 Cl 3.10.3.7 / Appendix C (conduit capacity); 53/31/40 % space factors' };
}
export function selectConduit(cables = []) {
    for (const size of Object.keys(CONDUIT_ID_MM).map(Number)) { const r = conduitFill({ cables, conduitMm: size }); if (r.ok) return r; }
    return { error: 'No standard conduit size fits; split the run' };
}

/* ---------- 132: earthing layout ---------- */
export const EARTH_MIN_MM2 = { arrayFrame: 6, inverterPe: 2.5, batteryEnclosure: 6, spd: 6 }; // AS/NZS 5033:2021 Cl 4.4.x (array frame earthing ≥ 6 mm² Cu when run separately); AS/NZS 3000 Table 5.1 for PE
/** Bonding points and conductor sizes for an array with `rows` rows of modules on `railsPerRow` rails. */
export function earthingLayout({ rows = 1, modulesPerRow = 1, railsPerRow = 2, inverters = 1, batteries = 0, spd = true, metalRoof = false, mainEarthMm2 = 6, acCableMm2 = 6 } = {}) {
    const bonds = [];
    for (let r = 0; r < num(rows); r++) {
        bonds.push({ id: `row${r + 1}-rail-jumper`, from: `Row ${r + 1} rail A`, to: `Row ${r + 1} rail B`, mm2: EARTH_MIN_MM2.arrayFrame, how: 'bonding jumper or rail splice with earth clip' });
        bonds.push({ id: `row${r + 1}-earth`, from: `Row ${r + 1} rails`, to: 'Array earth conductor', mm2: EARTH_MIN_MM2.arrayFrame, how: `earth lug on rail; modules bonded to rail by ${modulesPerRow} earthing clips / WEEB washers` });
        if (r > 0) bonds.push({ id: `row${r}-row${r + 1}`, from: `Row ${r} rails`, to: `Row ${r + 1} rails`, mm2: EARTH_MIN_MM2.arrayFrame, how: 'continuous conductor between rows' });
    }
    bonds.push({ id: 'array-to-meb', from: 'Array earth conductor', to: 'Main earthing bar (switchboard)', mm2: Math.max(EARTH_MIN_MM2.arrayFrame, num(mainEarthMm2)), how: 'green/yellow Cu run with the d.c. cables; no joints in the roof space' });
    for (let i = 0; i < num(inverters); i++) bonds.push({ id: `inverter${i + 1}-pe`, from: `Inverter ${i + 1} PE terminal`, to: 'Main earthing bar', mm2: Math.max(EARTH_MIN_MM2.inverterPe, Math.min(num(acCableMm2), 16)), how: 'PE in the a.c. supply cable (AS/NZS 3000 Table 5.1)' });
    for (let b = 0; b < num(batteries); b++) bonds.push({ id: `battery${b + 1}-enclosure`, from: `Battery ${b + 1} enclosure`, to: 'Main earthing bar', mm2: EARTH_MIN_MM2.batteryEnclosure, how: 'per manufacturer; AS/NZS 5139 Cl 6' });
    if (spd) bonds.push({ id: 'spd-earth', from: 'd.c. SPD', to: 'Main earthing bar', mm2: EARTH_MIN_MM2.spd, how: 'short as possible, ≤ 0.5 m' });
    if (metalRoof) bonds.push({ id: 'roof-sheet', from: 'Metal roof sheet', to: 'Array earth conductor', mm2: EARTH_MIN_MM2.arrayFrame, how: 'bond where rails are isolated from the sheet by brackets (optional, check DNSP/engineer)' });
    const lugs = num(rows) * num(railsPerRow); const clips = num(rows) * Math.max(0, num(modulesPerRow) - 1) + num(rows);
    return { bonds, bom: { earthLugs: lugs + num(inverters) + num(batteries) + (spd ? 1 : 0), earthClips: clips, conductorMetres: round(num(rows) * num(modulesPerRow) * 1.2 + 10, 0) }, testPoints: ['Each rail end to main earth bar (continuity)', 'Module frame to rail', 'Inverter PE to main earth bar', 'Battery enclosure to main earth bar'], reference: 'AS/NZS 5033:2021 Cl 4.4 (array earthing); AS/NZS 3000:2018 Section 5' };
}
/** Commissioning earth-continuity check. */
export function earthContinuityCheck(measurements = [], limitOhms = 0.5) {
    const rows = measurements.map((m) => ({ point: m.point, ohms: num(m.ohms), ok: num(m.ohms) <= limitOhms }));
    return { rows, pass: rows.length > 0 && rows.every((r) => r.ok), limitOhms, reference: 'AS/NZS 3000:2018 Cl 8.3.5 earth continuity (installer practice ≤ 0.5 Ω)' };
}

/* ---------- 133 / 134: switchboard capacity and existing circuits ---------- */
export function circuitInventory(rows = []) {
    const byPhase = { L1: { count: 0, breakerA: 0 }, L2: { count: 0, breakerA: 0 }, L3: { count: 0, breakerA: 0 }, '3-phase': { count: 0, breakerA: 0 } };
    const names = new Map(); const issues = [];
    for (const r of rows) {
        const p = byPhase[r.phase] || byPhase.L1; p.count++; p.breakerA += num(r.breaker_a ?? r.breakerA, 0);
        const key = String(r.circuit || '').trim().toLowerCase(); if (key) { if (names.has(key)) issues.push(`Duplicate circuit label "${r.circuit}"`); names.set(key, r); }
        if (r.rcd === false && /power|gpo|socket|light/i.test(String(r.load || r.circuit))) issues.push(`Circuit "${r.circuit}" has no RCD protection (AS/NZS 3000 Cl 2.6.3)`);
    }
    const waysUsed = rows.reduce((s, r) => s + (r.phase === '3-phase' ? 3 : 1), 0);
    return { circuits: rows.length, waysUsed, byPhase, issues, solarCircuitPresent: rows.some((r) => /solar|inverter|pv/i.test(String(r.circuit || r.load))) };
}
/**
 * Switchboard capacity for adding an inverter (and optionally a battery / EV charger).
 * Inverter current does not add to maximum demand but must fit within the main switch and busbar rating when
 * generating with loads (AS/NZS 3000 Cl 2.5 / AS/NZS 4777.1 switchboard requirements).
 */
export function switchboardCapacity({ mainSwitchA = 63, busbarA = null, totalWays = 12, existingCircuits = [], maximumDemandA = 40, inverterKw = 5, phases = 1, newLoadsA = 0, batteryInverterKw = 0, exportLimitKw = null } = {}) {
    const inv = circuitInventory(existingCircuits);
    const invA = inverterCurrent({ kw: num(inverterKw) + num(batteryInverterKw, 0), phases });
    const demandA = num(maximumDemandA) + num(newLoadsA, 0);
    const waysNeeded = (phases === 3 ? 3 : 1) + (batteryInverterKw ? (phases === 3 ? 3 : 1) : 0) + (newLoadsA ? 1 : 0);
    const spareWays = num(totalWays) - inv.waysUsed;
    const findings = [];
    if (demandA > num(mainSwitchA)) findings.push(`Maximum demand ${round(demandA, 1)} A exceeds the ${mainSwitchA} A main switch – service upgrade`);
    const bus = num(busbarA, num(mainSwitchA));
    if (invA + demandA > bus) findings.push(`Busbar ${bus} A cannot carry demand ${round(demandA, 1)} A plus inverter ${invA} A at the same time – AS/NZS 3000 Cl 2.5: busbar rating must cover load plus generation`);
    if (spareWays < waysNeeded) findings.push(`${waysNeeded} spare way(s) needed, ${Math.max(0, spareWays)} available – sub-board or board upgrade`);
    if (num(inverterKw) > 5 && phases === 1 && (exportLimitKw === null || num(exportLimitKw) > 5)) findings.push('Single-phase inverter over 5 kW: DNSP approval / export limiting likely');
    const inverterBreakerA = [16, 20, 25, 32, 40, 50, 63].find((b) => b >= invA * 1.1) || 80;
    return { inverterCurrentA: invA, inverterBreakerA, maximumDemandA: round(demandA, 1), spareWays, waysNeeded, busbarA: bus, upgradeRequired: findings.some((f) => /upgrade/.test(f)), findings, inventory: inv, status: findings.length ? 'ATTENTION' : 'OK', reference: 'AS/NZS 3000:2018 Cl 2.5 (switchboards), AS/NZS 4777.1:2024 Cl 3.4 (inverter main switch, labelling)' };
}

/* ---------- 135: single-line diagram ---------- */
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
/** Single-line diagram as an SVG string: strings → MPPTs → d.c. isolator → inverter → a.c. isolator → inverter main switch → switchboard → meter → grid, with an optional battery. */
export function singleLineDiagram({ strings = [], inverter = { label: 'Inverter', kw: 5, phases: 1 }, mppts = 2, battery = null, dcIsolator = true, acIsolator = true, switchboard = { label: 'Main switchboard', mainSwitchA: 63 }, meter = 'Bi-directional meter', exportLimitKw = null, title = 'Single-line diagram' } = {}) {
    const W = 920; const rowH = 46; const n = Math.max(1, strings.length); const H = Math.max(260, 90 + n * rowH + (battery ? 60 : 0));
    const box = (x, y, w, h, label, sub = '') => `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="4" fill="#fff" stroke="#222" stroke-width="1.2"/><text x="${x + w / 2}" y="${y + h / 2 - (sub ? 4 : -4)}" text-anchor="middle" font-size="11" font-family="sans-serif">${esc(label)}</text>${sub ? `<text x="${x + w / 2}" y="${y + h / 2 + 10}" text-anchor="middle" font-size="9" fill="#555" font-family="sans-serif">${esc(sub)}</text>` : ''}`;
    const line = (x1, y1, x2, y2, cls = 'dc') => `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${cls === 'dc' ? '#c0392b' : cls === 'bat' ? '#8e44ad' : '#1f3a93'}" stroke-width="1.6" ${cls === 'dc' ? 'stroke-dasharray="6 3"' : ''}/>`;
    const isolator = (x, y, label) => `<circle cx="${x}" cy="${y}" r="7" fill="#fff" stroke="#222"/><line x1="${x - 5}" y1="${y + 5}" x2="${x + 6}" y2="${y - 6}" stroke="#222" stroke-width="1.5"/><text x="${x}" y="${y + 20}" text-anchor="middle" font-size="8" font-family="sans-serif">${esc(label)}</text>`;
    let svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" class="sld" font-family="sans-serif"><rect width="${W}" height="${H}" fill="#fafafa"/><text x="12" y="18" font-size="13" font-weight="bold">${esc(title)}</text>`;
    const invY = 60 + ((n - 1) * rowH) / 2; const invX = 330;
    strings.forEach((s, i) => { const y = 60 + i * rowH; svg += box(20, y - 16, 150, 32, `String ${s.id ?? i + 1}: ${s.modules} × ${s.moduleWatts ?? ''} W`, `${s.vocColdV ? `${s.vocColdV} V oc` : ''} MPPT ${s.mppt ?? (i % mppts) + 1}`); svg += line(170, y, 240, y); if (dcIsolator) svg += isolator(255, y, 'd.c. isolator'); svg += line(270, y, invX, y) + line(invX, y, invX, invY); });
    svg += line(invX, invY, invX + 30, invY) + box(invX + 30, invY - 24, 130, 48, inverter.label || 'Inverter', `${inverter.kw} kW ${inverter.phases === 3 ? '3-ph' : '1-ph'} · ${mppts} MPPT`);
    let x = invX + 160; svg += line(x, invY, x + 30, invY, 'ac'); x += 30;
    if (acIsolator) { svg += isolator(x + 10, invY, 'a.c. isolator'); x += 30; }
    svg += line(x, invY, x + 30, invY, 'ac'); x += 30; svg += box(x, invY - 20, 110, 40, 'Inverter main switch', `${switchboard.inverterBreakerA || ''} A MCB`); x += 110;
    svg += line(x, invY, x + 30, invY, 'ac'); x += 30; svg += box(x, invY - 30, 120, 60, switchboard.label || 'Switchboard', `Main switch ${switchboard.mainSwitchA} A`); const sbX = x; x += 120;
    svg += line(x, invY, x + 30, invY, 'ac'); x += 30; svg += box(x, invY - 20, 90, 40, meter, exportLimitKw !== null ? `export ≤ ${exportLimitKw} kW` : 'net export'); x += 90;
    svg += line(x, invY, x + 25, invY, 'ac') + `<text x="${x + 28}" y="${invY + 4}" font-size="11">Grid</text>`;
    if (battery) { const by = invY + 70; svg += box(invX + 30, by, 130, 40, battery.label || 'Battery', `${battery.kwh} kWh ${battery.coupling || 'd.c.-coupled'}`) + line(invX + 95, invY + 24, invX + 95, by, 'bat'); if (battery.backup) svg += line(sbX + 60, invY + 30, sbX + 60, invY + 70, 'ac') + box(sbX, invY + 70, 120, 36, 'Backup circuits', 'via changeover'); }
    svg += `<text x="12" y="${H - 8}" font-size="9" fill="#555">Red dashed: d.c. (AS/NZS 5033) · Blue: a.c. (AS/NZS 4777.1 / 3000)${battery ? ' · Purple: battery (AS/NZS 5139)' : ''}</text></svg>`;
    return svg;
}

export const FEATURES = [
    { id: 'electrical.mppt.allocate', title: 'MPPT allocation groups strings by orientation within current and voltage limits', test: () => { const r = allocateMppts({ strings: [{ id: 'N1', modules: 8, azimuthDeg: 0, tiltDeg: 22 }, { id: 'N2', modules: 8, azimuthDeg: 5, tiltDeg: 22 }, { id: 'W1', modules: 7, azimuthDeg: 90, tiltDeg: 22 }], mppts: [{ id: 'A', maxInputCurrent: 30, maxStrings: 2, mpptMin: 125, mpptMax: 550, maxDcVoltage: 600 }, { id: 'B', maxInputCurrent: 16, maxStrings: 1, mpptMin: 125, mpptMax: 550, maxDcVoltage: 600 }], module: { voc: 49.5, vmp: 41.2, isc: 11.3, tempCoeffVoc: -0.27, tempCoeffPmax: -0.34, watts: 440 } }); const a = r.plan.find((p) => p.id === 'A'); return r.ok && a.strings.join() === 'N1,N2' && !a.mixedOrientation && r.plan.find((p) => p.id === 'B').strings[0] === 'W1' && r.warnings.length === 1 && /unbalanced/.test(r.warnings[0]) && a.kwDc === 7.04; } },
    { id: 'electrical.mppt.limits', title: 'Strings that break the voltage or current limits are reported unassigned', test: () => { const r = allocateMppts({ strings: [{ id: 'S1', modules: 14 }, { id: 'S2', modules: 6 }, { id: 'S3', modules: 6 }], mppts: [{ id: 'A', maxInputCurrent: 16, maxStrings: 2, maxDcVoltage: 600 }], module: { voc: 49.5, vmp: 41.2, isc: 11.3, tempCoeffVoc: -0.27 } }); return !r.ok && r.unassigned.length === 2 && r.unassigned.find((u) => u.id === 'S1').reason.includes('voltage') && r.plan[0].stringCount === 1; } },
    { id: 'electrical.mppt.mixedWarning', title: 'Mixed-orientation sharing raises a warning', test: () => { const r = allocateMppts({ strings: [{ id: 'N', modules: 6, azimuthDeg: 0 }, { id: 'E', modules: 6, azimuthDeg: 90 }], mppts: [{ id: 'A', maxInputCurrent: 40, maxStrings: 2, maxDcVoltage: 1000 }], module: { voc: 49.5, vmp: 41.2, isc: 11.3, tempCoeffVoc: -0.27 } }); return r.ok && r.plan[0].mixedOrientation && r.warnings.length === 1; } },
    { id: 'electrical.route.evaluate', title: 'Cable route evaluation sums length, drop and penetrations per method', test: () => { const r = evaluateRoute({ segments: [{ method: 'roof_rail', lengthM: 8 }, { method: 'roof_conduit', lengthM: 6, penetrations: 1 }, { method: 'wall_external', lengthM: 10 }], circuit: { kind: 'dc', currentA: 13, voltageV: 350, cableMm2: 6 } }); return r.lengthM === 24 && r.penetrations === 1 && r.conduitMetres === 16 && r.withinLimit && r.segments[2].protection.includes('UV'); } },
    { id: 'electrical.route.plan', title: 'Route planner prefers a compliant route with fewer penetrations over a shorter failing one', test: () => { const circuit = { kind: 'ac', currentA: 21.74, cableMm2: 6, phases: 1 }; const r = planCableRoute({ candidates: [{ name: 'through ceiling', segments: [{ method: 'ceiling', lengthM: 40, penetrations: 2 }] }, { name: 'around the wall', segments: [{ method: 'wall_external', lengthM: 22, penetrations: 1 }] }], circuit }); return r.chosen.name === 'around the wall' && r.routes[1].withinLimit === false && !r.allFail; } },
    { id: 'electrical.conduitFill', title: 'Conduit fill against 53/31/40 % space factors', test: () => { const two = conduitFill({ cables: [{ type: 'pv6', count: 2 }], conduitMm: 25 }); const six = conduitFill({ cables: [{ type: 'pv6', count: 4 }, { type: 'earth6', count: 1 }, { type: 'rs485', count: 1 }], conduitMm: 20 }); return two.ok && two.maxFillPct === 31 && two.fillPct > 20 && !six.ok && six.fillPct > 40 && Boolean(conduitFill({ cables: [], conduitMm: 99 }).error); } },
    { id: 'electrical.selectConduit', title: 'Smallest conduit that fits the cable bundle', test: () => selectConduit([{ type: 'pv6', count: 4 }, { type: 'earth6', count: 1 }]).conduitMm === 32 && selectConduit([{ type: 'tps16', count: 2 }, { type: 'tps6', count: 4 }]).conduitMm === 63 && selectConduit([{ type: 'pv6', count: 2 }]).conduitMm === 25 },
    { id: 'electrical.earthing', title: 'Earthing layout lists bonds, sizes and a bill of lugs', test: () => { const e = earthingLayout({ rows: 2, modulesPerRow: 9, inverters: 1, batteries: 1, spd: true, metalRoof: true }); return e.bonds.length === 10 && e.bonds.every((b) => b.mm2 >= 2.5) && e.bonds.find((b) => b.id === 'array-to-meb').mm2 === 6 && e.bom.earthLugs === 7 && e.testPoints.length === 4; } },
    { id: 'electrical.earthContinuity', title: 'Earth continuity measurements against the limit', test: () => earthContinuityCheck([{ point: 'rail 1', ohms: 0.2 }, { point: 'inverter', ohms: 0.1 }]).pass && !earthContinuityCheck([{ point: 'rail 1', ohms: 0.9 }]).pass && !earthContinuityCheck([]).pass },
    { id: 'electrical.circuitInventory', title: 'Existing circuit inventory: ways, phase loading, duplicates and missing RCDs', test: () => { const inv = circuitInventory([{ circuit: 'Lights 1', breaker_a: 10, phase: 'L1', rcd: true }, { circuit: 'Power 1', breaker_a: 20, phase: 'L2', rcd: false, load: 'GPOs' }, { circuit: 'Stove', breaker_a: 32, phase: 'L3' }, { circuit: 'lights 1', breaker_a: 10, phase: 'L1' }, { circuit: 'Aircon', breaker_a: 20, phase: '3-phase' }]); return inv.waysUsed === 7 && inv.byPhase.L1.count === 2 && inv.issues.length === 2 && !inv.solarCircuitPresent; } },
    { id: 'electrical.switchboard.ok', title: 'Switchboard capacity passes with spare ways and busbar headroom', test: () => { const r = switchboardCapacity({ mainSwitchA: 80, busbarA: 100, totalWays: 18, existingCircuits: [{ circuit: 'A', breaker_a: 20, phase: 'L1' }, { circuit: 'B', breaker_a: 20, phase: 'L1' }], maximumDemandA: 45, inverterKw: 5 }); return r.status === 'OK' && r.inverterBreakerA === 25 && r.spareWays === 16 && !r.upgradeRequired; } },
    { id: 'electrical.switchboard.fail', title: 'Switchboard capacity flags busbar, main switch and spare-way shortfalls', test: () => { const r = switchboardCapacity({ mainSwitchA: 63, totalWays: 8, existingCircuits: Array.from({ length: 8 }, (_, i) => ({ circuit: `C${i}`, breaker_a: 16, phase: 'L1' })), maximumDemandA: 70, inverterKw: 8, batteryInverterKw: 5 }); return r.status === 'ATTENTION' && r.upgradeRequired && r.findings.length === 4 && r.waysNeeded === 2; } },
    { id: 'electrical.sld', title: 'Single-line diagram SVG shows strings, isolators, inverter, switchboard, meter and battery', test: () => { const s = singleLineDiagram({ strings: [{ id: 1, modules: 8, moduleWatts: 440, vocColdV: 420 }, { id: 2, modules: 7, moduleWatts: 440 }], inverter: { label: 'G5 Hybrid', kw: 5, phases: 1 }, battery: { kwh: 13, backup: true }, switchboard: { label: 'MSB', mainSwitchA: 63, inverterBreakerA: 25 }, exportLimitKw: 5 }); return s.startsWith('<svg') && (s.match(/d\.c\. isolator/g) || []).length === 2 && /G5 Hybrid/.test(s) && /13 kWh/.test(s) && /Backup circuits/.test(s) && /export ≤ 5 kW/.test(s) && !/<script/.test(s); } }
];
