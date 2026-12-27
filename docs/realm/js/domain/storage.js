/**
 * Battery storage beyond battery.js (location, sizing, STCs): chemistry
 * comparison, cycle-life and calendar+cycle degradation, warranty modelling,
 * ventilation and enclosure selection, fire barrier/signage/shutdown
 * planning, black-start and islanding review, compatibility rules, health
 * trends (SoH, imbalance, temperature), recall matching, replacement and
 * recycling, reserve configuration, storm charging and expansion scenarios.
 */
import { num, round } from './pv.js';
import { BARRIER_EXTENT, CLEARANCE_MM } from './battery.js';
import { selfConsumption } from './yield.js';

/* ---------- 152: chemistry comparison ---------- */
export const CHEMISTRIES = {
    LFP: { label: 'Lithium iron phosphate', whPerKg: 150, cycles80: 6000, calendarYears: 15, roundTripPct: 95, thermalRunawayC: 270, costPerKwh: 650, safety: 5, lowTempChargeC: 0, cycleExponent: 1.1 },
    NMC: { label: 'Lithium nickel manganese cobalt', whPerKg: 220, cycles80: 3500, calendarYears: 12, roundTripPct: 94, thermalRunawayC: 210, costPerKwh: 700, safety: 3, lowTempChargeC: 0, cycleExponent: 1.3 },
    NCA: { label: 'Lithium nickel cobalt aluminium', whPerKg: 250, cycles80: 3000, calendarYears: 12, roundTripPct: 94, thermalRunawayC: 150, costPerKwh: 720, safety: 2, lowTempChargeC: 0, cycleExponent: 1.3 },
    LTO: { label: 'Lithium titanate', whPerKg: 80, cycles80: 20000, calendarYears: 20, roundTripPct: 96, thermalRunawayC: 300, costPerKwh: 1400, safety: 5, lowTempChargeC: -30, cycleExponent: 1.0 },
    AGM: { label: 'Lead-acid (AGM)', whPerKg: 40, cycles80: 600, calendarYears: 7, roundTripPct: 85, thermalRunawayC: null, costPerKwh: 300, safety: 4, lowTempChargeC: -20, cycleExponent: 1.5 },
    VRFB: { label: 'Vanadium redox flow', whPerKg: 25, cycles80: 15000, calendarYears: 20, roundTripPct: 75, thermalRunawayC: null, costPerKwh: 900, safety: 5, lowTempChargeC: 5, cycleExponent: 1.0 },
    NaIon: { label: 'Sodium-ion', whPerKg: 140, cycles80: 4000, calendarYears: 12, roundTripPct: 92, thermalRunawayC: 250, costPerKwh: 550, safety: 4, lowTempChargeC: -20, cycleExponent: 1.2 }
};
export function compareChemistries(ids = Object.keys(CHEMISTRIES), weights = { cost: 0.3, cycles: 0.25, safety: 0.25, efficiency: 0.1, density: 0.1 }) {
    const rows = ids.filter((id) => CHEMISTRIES[id]).map((id) => ({ id, ...CHEMISTRIES[id] }));
    const max = (k) => Math.max(...rows.map((r) => r[k])); const min = (k) => Math.min(...rows.map((r) => r[k]));
    for (const r of rows) r.score = round(100 * ((min('costPerKwh') / r.costPerKwh) * weights.cost + Math.min(1, r.cycles80 / 6000) * weights.cycles + (r.safety / 5) * weights.safety + (r.roundTripPct / 100) * weights.efficiency + (r.whPerKg / max('whPerKg')) * weights.density), 1);
    const ranked = [...rows].sort((a, b) => b.score - a.score);
    return { ranked, best: ranked[0] ? ranked[0].id : null };
}

/* ---------- 153 / 154: cycle life and degradation ---------- */
/** Cycles to 80 % SoH at a depth of discharge (Wöhler-style curve from the chemistry's 80 % DoD rating) with a temperature penalty above 25 °C. */
export function cycleLife({ chemistry = 'LFP', dodPct = 80, avgTempC = 25, cyclesPerDay = 1 }) {
    const c = CHEMISTRIES[chemistry] || CHEMISTRIES.LFP;
    const dod = Math.max(5, Math.min(100, num(dodPct, 80)));
    const tempFactor = Math.pow(0.5, Math.max(0, num(avgTempC, 25) - 25) / 10); // halves every 10 °C above 25 (Arrhenius rule of thumb)
    const cycles = Math.round(c.cycles80 * Math.pow(80 / dod, c.cycleExponent) * tempFactor);
    const years = num(cyclesPerDay) > 0 ? cycles / (num(cyclesPerDay) * 365) : Infinity;
    return { chemistry, cycles, dodPct: dod, tempFactor: round(tempFactor, 3), yearsAtCycling: Number.isFinite(years) ? round(years, 1) : null, limitedBy: years > c.calendarYears ? 'calendar' : 'cycling', calendarYears: c.calendarYears };
}
/** Yearly state of health combining calendar fade (√t, Arrhenius) and cycle fade (linear in equivalent full cycles). */
export function degradationForecast({ chemistry = 'LFP', usableKwh = 13, cyclesPerDay = 1, dodPct = 80, avgTempC = 25, years = 15, endOfLifeSohPct = 70 }) {
    const c = CHEMISTRIES[chemistry] || CHEMISTRIES.LFP;
    const life = cycleLife({ chemistry, dodPct, avgTempC, cyclesPerDay });
    const calendarFadeAt10y = 0.05 * Math.pow(2, Math.max(0, num(avgTempC, 25) - 25) / 10); // 5 % calendar loss at 10 years at 25 °C, doubling per 10 °C
    const perCycleFade = 0.15 / life.cycles; // 15 % cycle loss over the rated cycle count (the rated figure to 80 % SoH includes calendar ageing during the test)
    const rows = []; let eol = null;
    for (let y = 0; y <= years; y++) {
        const cal = calendarFadeAt10y * Math.sqrt(y / 10);
        const cyc = perCycleFade * num(cyclesPerDay) * 365 * y * (num(dodPct, 80) / 80);
        const soh = Math.max(0, 1 - cal - cyc);
        rows.push({ year: y, sohPct: round(soh * 100, 1), usableKwh: round(num(usableKwh) * soh, 2), calendarLossPct: round(cal * 100, 1), cycleLossPct: round(cyc * 100, 1) });
        if (eol === null && soh * 100 < endOfLifeSohPct) eol = y;
    }
    return { chemistry, rows, endOfLifeYear: eol, sohAt10: rows[Math.min(10, years)].sohPct, lifetimeThroughputKwh: round(num(usableKwh) * num(cyclesPerDay) * 365 * (eol ?? years) * (num(dodPct) / 100), 0), calendarYears: c.calendarYears };
}

/* ---------- 155: warranty modelling ---------- */
export function warrantyModel({ years = 10, cycles = 6000, throughputKwh = null, endOfWarrantySohPct = 70, usableKwh = 13, cyclesPerDay = 1, dodPct = 80, chemistry = 'LFP', avgTempC = 25, installDate = '2026-01-01' }) {
    const dailyKwh = num(usableKwh) * num(cyclesPerDay) * (num(dodPct) / 100);
    const yearsByCycles = num(cyclesPerDay) > 0 ? num(cycles) / (num(cyclesPerDay) * 365) : Infinity;
    const yearsByThroughput = throughputKwh ? num(throughputKwh) / (dailyKwh * 365) : Infinity;
    const binding = Math.min(num(years), yearsByCycles, yearsByThroughput);
    const by = binding === num(years) ? 'time' : binding === yearsByCycles ? 'cycles' : 'throughput';
    const forecast = degradationForecast({ chemistry, usableKwh, cyclesPerDay, dodPct, avgTempC, years: Math.ceil(num(years)) });
    const sohAtEnd = forecast.rows[Math.min(forecast.rows.length - 1, Math.round(num(years)))].sohPct;
    const d = new Date(installDate); d.setFullYear(d.getFullYear() + Math.floor(binding)); d.setDate(d.getDate() + Math.round((binding % 1) * 365));
    return { bindingLimit: by, effectiveYears: round(binding, 1), expiresOn: d.toISOString().slice(0, 10), yearsByCycles: Number.isFinite(yearsByCycles) ? round(yearsByCycles, 1) : null, yearsByThroughput: Number.isFinite(yearsByThroughput) ? round(yearsByThroughput, 1) : null, forecastSohAtWarrantyEndPct: sohAtEnd, meetsWarranty: sohAtEnd >= num(endOfWarrantySohPct), claimRisk: sohAtEnd < endOfWarrantySohPct ? 'likely' : sohAtEnd < endOfWarrantySohPct + 5 ? 'possible' : 'unlikely', dailyThroughputKwh: round(dailyKwh, 2) };
}

/* ---------- 158 / 159: ventilation and enclosure ---------- */
/** Ventilation: vented lead-acid needs hydrogen dilution (IEC 62485-2: Q = 0.05 · n · Igas · Crt ×10⁻³ m³/h); lithium follows the manufacturer's thermal requirement. */
export function ventilationRequirement({ chemistry = 'LFP', cells = 0, capacityAh = 0, gasCurrentMaPerAh = 1, roomVolumeM3 = 20, manufacturerAirflowM3h = null, enclosed = false, maxOperatingC = 45, ambientC = 35 } = {}) {
    if (chemistry === 'AGM' || chemistry === 'lead_acid' || chemistry === 'flooded') {
        const igas = chemistry === 'flooded' ? 5 : num(gasCurrentMaPerAh, 1); // mA/Ah: flooded 5, VRLA/AGM 1
        const q = 0.05 * num(cells) * igas * num(capacityAh) * 1e-3; // m³/h
        const openingCm2 = round(28 * q, 0);
        return { chemistry, airflowM3h: round(q, 3), naturalVentOpeningCm2: openingCm2, airChangesPerHour: round(q / Math.max(1, num(roomVolumeM3)), 3), forcedVentilation: q > 0.05 * num(roomVolumeM3), reference: 'IEC 62485-2 / AS/NZS 5139 Cl 5 (vented lead-acid: hydrogen dilution)' };
    }
    const airflow = manufacturerAirflowM3h !== null ? num(manufacturerAirflowM3h) : enclosed ? 30 : 0;
    const thermalMargin = num(maxOperatingC) - num(ambientC);
    return { chemistry, airflowM3h: airflow, forcedVentilation: enclosed && thermalMargin < 10, thermalMarginC: thermalMargin, findings: thermalMargin < 5 ? ['Ambient within 5 °C of the maximum operating temperature – derating or forced cooling'] : [], reference: 'AS/NZS 5139:2019 Cl 4.5 (ventilation per manufacturer for lithium); product IEC 62619' };
}
export function selectEnclosure({ location = 'garage', bal = 'BAL-LOW', corrosionCategory = 'C2', impactRisk = false, floodRisk = false, directSun = false } = {}) {
    const outdoor = ['external_wall', 'outdoor', 'carport', 'under_eave'].includes(location);
    let ip = outdoor ? 'IP55' : 'IP21'; if (location === 'carport' || floodRisk) ip = 'IP65';
    const material = /C5/.test(corrosionCategory) ? '316 stainless or marine-grade powder-coated aluminium' : /C4/.test(corrosionCategory) ? 'powder-coated aluminium, 316 fixings' : 'powder-coated steel or aluminium';
    const fire = /BAL-(29|40|FZ)/.test(bal) ? 'Non-combustible enclosure with ember seals (AS 3959)' : /BAL-(12\.5|19)/.test(bal) ? 'Ember guards on vents' : 'Standard';
    const extras = []; if (impactRisk) extras.push('Bollard or impact barrier (AS/NZS 5139 Cl 4.2.4: vehicle impact)'); if (directSun) extras.push('Shade shroud – avoid direct sun on the battery face'); if (floodRisk) extras.push('Mount above flood level; sealed cable entries from below');
    return { enclosureRequired: outdoor || impactRisk, ipRating: ip, material, fireRequirement: fire, extras, reference: 'AS/NZS 5139:2019 Section 4 (location, enclosure), AS 60529 (IP)' };
}

/* ---------- 160 / 161 / 162: fire barrier, signage, shutdown ---------- */
export function fireBarrierPlan({ wallCombustible = true, adjoinsHabitableRoom = true, batteryWidthMm = 700, batteryHeightMm = 1100, mountHeightMm = 300, nearbyExitMm = 1000 } = {}) {
    const required = wallCombustible && adjoinsHabitableRoom;
    const width = num(batteryWidthMm) + 2 * BARRIER_EXTENT.sideMm; const height = num(batteryHeightMm) + BARRIER_EXTENT.aboveMm + num(mountHeightMm);
    const findings = [];
    if (num(nearbyExitMm) < CLEARANCE_MM) findings.push(`Exit within ${nearbyExitMm} mm – relocate (≥ ${CLEARANCE_MM} mm from exits, windows and vents)`);
    return { required, barrier: required ? { widthMm: width, heightMm: height, areaM2: round((width * height) / 1e6, 2), extent: `${BARRIER_EXTENT.sideMm} mm each side, ${BARRIER_EXTENT.aboveMm} mm above, down to the floor`, material: 'Non-combustible sheet (e.g. fibre-cement) fixed to the wall behind and around the battery' } : null, findings, reference: 'AS/NZS 5139:2019 Cl 4.3.4 (non-combustible barrier on combustible walls adjoining habitable rooms)' };
}
export function signagePlan({ hasPv = true, hasBattery = true, backupCircuits = false, batteryLocation = 'garage', inverterLocation = 'garage', multipleInverters = false } = {}) {
    const signs = [];
    if (hasPv) signs.push({ text: 'SOLAR – PV ARRAY d.c. isolator', at: 'PV array d.c. isolator (if fitted)', reference: 'AS/NZS 5033:2021 Cl 5.5' }, { text: 'WARNING: DUAL SUPPLY – ISOLATE BOTH SOLAR AND NORMAL SUPPLIES BEFORE WORKING ON THIS SWITCHBOARD', at: 'Main switchboard', reference: 'AS/NZS 4777.1:2024 Cl 5.3' }, { text: 'INVERTER SUPPLY MAIN SWITCH', at: 'Switchboard inverter breaker', reference: 'AS/NZS 4777.1:2024 Cl 5.3' }, { text: 'Shutdown procedure (inverter + array)', at: inverterLocation, reference: 'AS/NZS 4777.1:2024 Cl 5.3' });
    if (hasBattery) signs.push({ text: 'WARNING – ENERGY STORAGE SYSTEM: battery hazard, ' + (/LFP|Li/i.test('lithium') ? 'lithium – do not use water on battery fire' : ''), at: batteryLocation, reference: 'AS/NZS 5139:2019 Cl 7' }, { text: 'BATTERY SYSTEM ISOLATOR', at: 'Battery d.c. isolator', reference: 'AS/NZS 5139:2019 Cl 7.4' }, { text: 'Emergency shutdown procedure and emergency contact', at: 'Switchboard and battery', reference: 'AS/NZS 5139:2019 Cl 7.3' }, { text: 'Fire indicator panel / SES notice: energy storage system on premises', at: 'Main switchboard / meter box', reference: 'AS/NZS 5139:2019 Cl 7.2' });
    if (backupCircuits) signs.push({ text: 'BACKUP SUPPLY – this circuit may remain live when the mains supply is off', at: 'Backup sub-board and each backed-up GPO', reference: 'AS/NZS 4777.1:2024 Cl 5.3.5' });
    if (multipleInverters) signs.push({ text: 'MULTIPLE INVERTERS – see schedule', at: 'Main switchboard', reference: 'AS/NZS 4777.1:2024 Cl 3.4' });
    return { signs, count: signs.length };
}
/** Ordered shutdown steps for the installed devices, plus the label text that goes next to the inverter. */
export function shutdownProcedure({ devices = [] } = {}) {
    const order = { ac_isolator: 1, inverter_main_switch: 2, dc_isolator: 3, battery_isolator: 4, backup_changeover: 0, ev_charger: 0 };
    const steps = devices.map((d) => ({ ...d, order: order[d.kind] ?? 9 })).sort((a, b) => a.order - b.order).map((d, i) => ({ step: i + 1, action: { backup_changeover: 'Switch the backup changeover to GRID', ev_charger: 'Stop EV charging and open the charger breaker', ac_isolator: 'Turn OFF the a.c. isolator', inverter_main_switch: 'Turn OFF the inverter supply main switch at the switchboard', dc_isolator: 'Turn OFF the PV array d.c. isolator', battery_isolator: 'Turn OFF the battery system isolator' }[d.kind] || `Isolate ${d.id}`, device: d.id, location: d.location }));
    const text = ['SHUTDOWN PROCEDURE', ...steps.map((s) => `${s.step}. ${s.action} (${s.location || s.device})`), 'To restart, reverse the order. Wait 5 minutes before touching d.c. terminals – capacitors may retain charge.'].join('\n');
    return { steps, labelText: text, reference: 'AS/NZS 4777.1:2024 Cl 5.3 / AS/NZS 5139:2019 Cl 7.3' };
}

/* ---------- 166 / 167: black start and islanding ---------- */
export function blackStartReview({ inverter = {}, battery = {}, pvKwDc = 0, criticalLoadsKw = 1 } = {}) {
    const findings = []; let capable = true;
    if (!inverter.blackStart) { capable = false; findings.push('Inverter cannot black-start (needs a grid-forming backup mode)'); }
    if (num(battery.socPct, 100) < num(battery.minSocForBlackStartPct, 10)) { capable = false; findings.push(`Battery SoC ${battery.socPct} % below the black-start minimum ${battery.minSocForBlackStartPct ?? 10} %`); }
    if (num(inverter.backupKw, 0) < num(criticalLoadsKw)) findings.push(`Backup output ${inverter.backupKw ?? 0} kW below critical loads ${criticalLoadsKw} kW – shed loads or add capacity`);
    if (num(pvKwDc) > 0 && !inverter.pvChargesInIsland) findings.push('PV cannot recharge the battery while islanded – runtime limited to the stored energy');
    if (num(battery.usableKwh, 0) === 0) { capable = false; findings.push('No usable storage'); }
    return { capable, findings, runtimeHours: num(criticalLoadsKw) > 0 ? round((num(battery.usableKwh, 0) * (num(battery.socPct, 100) / 100)) / num(criticalLoadsKw), 1) : null };
}
export function islandingReview({ inverterStandard = 'AS/NZS 4777.2:2020', antiIslanding = 'active', backupMode = 'switched', transferTimeMs = 20, neutralEarthBondInIsland = false, earthingSwitch = false, gridFormingCertified = false, backupCircuitsOnRcd = true } = {}) {
    const findings = [];
    if (!/4777\.2:2020/.test(inverterStandard)) findings.push('Inverter not listed to AS/NZS 4777.2:2020 – not acceptable for new connections');
    if (antiIslanding !== 'active') findings.push('Active anti-islanding (frequency shift / impedance) required – passive alone is not compliant');
    if (backupMode === 'seamless' && num(transferTimeMs) > 20) findings.push('"Seamless" backup claimed but transfer time exceeds 20 ms (one cycle)');
    if (!neutralEarthBondInIsland && !earthingSwitch) findings.push('No neutral–earth bond when islanded: RCDs on backup circuits will not operate – fit an earthing switch / bonding contactor (AS/NZS 4777.1:2024 Cl 3.4.6)');
    if (!backupCircuitsOnRcd) findings.push('Backup circuits must retain RCD protection in island mode');
    if (backupMode !== 'none' && !gridFormingCertified) findings.push('Backup mode relies on uncertified grid-forming behaviour – confirm the listing includes stand-alone mode');
    return { compliant: findings.length === 0, findings, reference: 'AS/NZS 4777.1:2024 Cl 3.4 (multiple mode inverters, backup), AS/NZS 4777.2:2020 Cl 4.3 (anti-islanding)' };
}

/* ---------- 168–171: compatibility rules ---------- */
export function transferSwitchCompatibility({ switchType = 'automatic', ratedA = 63, phases = 1, inverterBackupKw = 5, loadKw = 3, breakBeforeMake = true, transferTimeMs = 50, inverterPhases = 1 } = {}) {
    const findings = [];
    const backupA = (num(inverterBackupKw) * 1000) / (phases === 3 ? 400 * Math.sqrt(3) : 230);
    if (num(ratedA) < backupA) findings.push(`Transfer switch ${ratedA} A below inverter backup current ${round(backupA, 1)} A`);
    if (num(loadKw) > num(inverterBackupKw)) findings.push('Backed-up load exceeds the inverter backup rating');
    if (!breakBeforeMake) findings.push('Must be break-before-make (no paralleling of grid and island supplies)');
    if (num(inverterPhases) !== num(phases)) findings.push('Transfer switch pole count must match the inverter backup phases');
    if (switchType === 'automatic' && num(transferTimeMs) > 10000) findings.push('Automatic transfer slower than 10 s – loads will drop');
    return { compatible: findings.length === 0, findings, backupCurrentA: round(backupA, 1) };
}
export function hybridInverterCompatibility({ inverter = {}, battery = {} } = {}) {
    const findings = [];
    const v = num(battery.nominalV, 51.2);
    if (v < num(inverter.batteryVoltageMin, 40) || v > num(inverter.batteryVoltageMax, 60)) findings.push(`Battery ${v} V outside the inverter battery window ${inverter.batteryVoltageMin}–${inverter.batteryVoltageMax} V`);
    if (inverter.protocol && battery.protocol && inverter.protocol !== battery.protocol) findings.push(`BMS protocol mismatch: inverter ${inverter.protocol}, battery ${battery.protocol}`);
    if (Array.isArray(inverter.approvedBatteries) && inverter.approvedBatteries.length && !inverter.approvedBatteries.some((m) => String(battery.model || '').toLowerCase().includes(String(m).toLowerCase()))) findings.push(`${battery.model} is not on the inverter's approved battery list`);
    if (num(battery.maxChargeA, Infinity) < num(inverter.maxChargeA, 0) * 0.5) findings.push('Battery charge current far below the inverter capability – charge rate limited by the BMS');
    if (num(inverter.batteryKwhMax, Infinity) < num(battery.kwh, 0)) findings.push('Battery capacity exceeds the inverter maximum supported storage');
    return { compatible: findings.length === 0, findings };
}
export function parallelBatteryCompatibility({ units = [], maxParallel = 4, maxAgeSpreadMonths = 12 } = {}) {
    const findings = [];
    if (units.length > num(maxParallel)) findings.push(`${units.length} units exceed the maximum of ${maxParallel} in parallel`);
    const models = new Set(units.map((u) => u.model)); if (models.size > 1) findings.push('Mixed models in parallel are not supported');
    const caps = new Set(units.map((u) => num(u.capacityKwh))); if (caps.size > 1) findings.push('Mixed capacities will share current unevenly');
    const ages = units.map((u) => num(u.ageMonths, 0)); if (ages.length && Math.max(...ages) - Math.min(...ages) > num(maxAgeSpreadMonths)) findings.push(`Age spread exceeds ${maxAgeSpreadMonths} months – old and new cells cycle unevenly`);
    const fws = new Set(units.map((u) => u.firmware)); if (fws.size > 1) findings.push('Firmware differs between units – update all to the same version');
    return { compatible: findings.length === 0, findings, units: units.length, totalKwh: round(units.reduce((s, u) => s + num(u.capacityKwh, 0), 0), 1) };
}
/** Compare dotted versions: -1, 0, 1. */
export function compareVersions(a, b) { const pa = String(a).split('.').map((x) => parseInt(x, 10) || 0); const pb = String(b).split('.').map((x) => parseInt(x, 10) || 0); for (let i = 0; i < Math.max(pa.length, pb.length); i++) { const d = (pa[i] || 0) - (pb[i] || 0); if (d) return d < 0 ? -1 : 1; } return 0; }
export function firmwareCompatibility({ inverterFw, batteryFw, matrix = [] }) {
    const row = matrix.find((m) => compareVersions(inverterFw, m.inverterMin) >= 0 && (!m.inverterMax || compareVersions(inverterFw, m.inverterMax) <= 0) && compareVersions(batteryFw, m.batteryMin) >= 0 && (!m.batteryMax || compareVersions(batteryFw, m.batteryMax) <= 0));
    const latest = matrix.reduce((best, m) => (!best || compareVersions(m.inverterMin, best.inverterMin) > 0 ? m : best), null);
    return { compatible: Boolean(row), matched: row || null, upgradeTo: row ? null : latest ? { inverter: latest.inverterMin, battery: latest.batteryMin } : null };
}

/* ---------- 173 / 174 / 175: health ---------- */
/** Linear SoH trend from battery_health rows; projects the date SoH reaches a threshold. */
export function sohTrend(readings = [], { thresholdPct = 70 } = {}) {
    const pts = readings.filter((r) => Number.isFinite(num(r.soh_pct ?? r.sohPct)) && Date.parse(r.on || r.date)).map((r) => ({ t: Date.parse(r.on || r.date) / 31557600000, soh: num(r.soh_pct ?? r.sohPct) })).sort((a, b) => a.t - b.t);
    if (pts.length < 2) return { ok: false, points: pts.length, error: 'need at least two readings' };
    const n = pts.length; const mx = pts.reduce((s, p) => s + p.t, 0) / n; const my = pts.reduce((s, p) => s + p.soh, 0) / n;
    const slope = pts.reduce((s, p) => s + (p.t - mx) * (p.soh - my), 0) / Math.max(1e-9, pts.reduce((s, p) => s + (p.t - mx) ** 2, 0));
    const intercept = my - slope * mx;
    const yearsTo = slope < 0 ? (thresholdPct - intercept) / slope : null;
    const anomalies = pts.filter((p, i) => i > 0 && p.soh - pts[i - 1].soh < -3).length;
    return { ok: true, points: n, slopePctPerYear: round(slope, 2), latestSohPct: pts[n - 1].soh, reachesThresholdOn: yearsTo ? new Date(yearsTo * 31557600000).toISOString().slice(0, 10) : null, suddenDrops: anomalies, status: slope < -4 ? 'degrading fast' : slope < -2 ? 'normal' : 'healthy' };
}
export function imbalanceDetection({ cellVoltagesMv = [], imbalanceMv = null, warnMv = 50, faultMv = 100 } = {}) {
    const spread = imbalanceMv !== null ? num(imbalanceMv) : cellVoltagesMv.length ? Math.max(...cellVoltagesMv) - Math.min(...cellVoltagesMv) : 0;
    const level = spread >= faultMv ? 'fault' : spread >= warnMv ? 'warning' : 'ok';
    const weak = cellVoltagesMv.length ? cellVoltagesMv.reduce((idx, v, i, arr) => (v < arr[idx] ? i : idx), 0) : null;
    return { spreadMv: round(spread, 0), level, weakestCell: level === 'ok' ? null : weak, action: level === 'fault' ? 'Stop cycling; manufacturer balancing service / module replacement' : level === 'warning' ? 'Run a full balancing charge (hold at 100 % for 4–6 h) and re-check' : null };
}
export function temperatureAlerts(readings = [], { chemistry = 'LFP', derateC = 45, alarmC = 55 } = {}) {
    const c = CHEMISTRIES[chemistry] || CHEMISTRIES.LFP; const alerts = [];
    for (const r of readings) { const t = num(r.temp_c ?? r.tempC); if (!Number.isFinite(t)) continue; if (t >= alarmC) alerts.push({ on: r.on, tempC: t, level: 'alarm', message: `Cell temperature ${t} °C ≥ ${alarmC} °C – BMS should disconnect` }); else if (t >= derateC) alerts.push({ on: r.on, tempC: t, level: 'derate', message: `High temperature ${t} °C – charge/discharge derated, check ventilation` }); else if (t < c.lowTempChargeC) alerts.push({ on: r.on, tempC: t, level: 'cold', message: `${t} °C below ${c.lowTempChargeC} °C – charging blocked (lithium plating risk)` }); }
    return { alerts, worst: alerts.find((a) => a.level === 'alarm') ? 'alarm' : alerts.find((a) => a.level === 'derate') ? 'derate' : alerts.length ? 'cold' : 'ok' };
}

/* ---------- 176: recall matching ---------- */
function serialInRange(serial, from, to) { const s = String(serial).toUpperCase(); const a = String(from).toUpperCase(); const b = String(to).toUpperCase(); if (/^\d+$/.test(s) && /^\d+$/.test(a) && /^\d+$/.test(b)) return Number(s) >= Number(a) && Number(s) <= Number(b); return s >= a && s <= b; }
export function matchRecalls(unit = {}, recalls = []) {
    const matches = recalls.filter((r) => {
        if (r.make && String(r.make).toLowerCase() !== String(unit.make || '').toLowerCase()) return false;
        if (r.modelPattern && !new RegExp(r.modelPattern, 'i').test(String(unit.model || ''))) return false;
        if (r.serialRanges && r.serialRanges.length && !r.serialRanges.some(([from, to]) => serialInRange(unit.serial || '', from, to))) return false;
        if (r.manufacturedFrom && unit.manufactured && unit.manufactured < r.manufacturedFrom) return false;
        if (r.manufacturedTo && unit.manufactured && unit.manufactured > r.manufacturedTo) return false;
        return true;
    });
    return { affected: matches.length > 0, matches, action: matches.length ? (matches.some((m) => m.severity === 'stop_use') ? 'Isolate the battery and contact the supplier – stop-use recall' : 'Arrange the remedial action with the supplier') : null };
}

/* ---------- 177 / 178: replacement and recycling ---------- */
export function replacementPlan({ installDate = '2026-01-01', sohReadings = [], warrantyYears = 10, endSohPct = 70, usableKwh = 13, costPerKwh = 850, chemistry = 'LFP', cyclesPerDay = 1, priceDeclinePctPerYear = 5 } = {}) {
    const trend = sohTrend(sohReadings, { thresholdPct: endSohPct });
    const forecast = degradationForecast({ chemistry, usableKwh, cyclesPerDay, endOfLifeSohPct: endSohPct, years: 20 });
    const install = new Date(installDate);
    const forecastDate = forecast.endOfLifeYear !== null ? new Date(install.getFullYear() + forecast.endOfLifeYear, install.getMonth(), install.getDate()).toISOString().slice(0, 10) : null;
    const date = trend.ok && trend.reachesThresholdOn ? trend.reachesThresholdOn : forecastDate;
    const yearsAway = date ? Math.max(0, (Date.parse(date) - Date.parse(installDate)) / 31557600000) : null;
    const price = num(usableKwh) * num(costPerKwh) * Math.pow(1 - num(priceDeclinePctPerYear) / 100, yearsAway ?? 10);
    const warrantyEnd = new Date(install.getFullYear() + num(warrantyYears), install.getMonth(), install.getDate()).toISOString().slice(0, 10);
    return { replaceBy: date, basis: trend.ok && trend.reachesThresholdOn ? 'measured SoH trend' : 'degradation forecast', underWarranty: date ? date <= warrantyEnd : false, warrantyEnd, budgetAud: round(price, 0), sinkingFundPerYear: yearsAway ? round(price / Math.max(1, yearsAway), 0) : null, recyclingRequired: true };
}
export function recyclingRecord({ unit, serial, facility, on, certificate, massKg = null, chemistry = 'LFP' } = {}) {
    const errors = [];
    if (!unit) errors.push('unit required'); if (!serial) errors.push('serial required'); if (!facility) errors.push('licensed recycler / collection point required');
    if (!on || !Number.isFinite(Date.parse(on))) errors.push('date required'); if (!certificate) errors.push('certificate of recycling / transfer required');
    return { ok: errors.length === 0, errors, record: errors.length ? null : { unit, serial, facility, on, certificate, massKg, chemistry, stewardship: chemistry === 'AGM' ? 'Lead-acid: licensed recycler (Hazardous waste)' : 'Lithium: B-cycle / manufacturer take-back; transported as UN3480 dangerous goods' } };
}

/* ---------- 197 / 198 / 199: reserve, storm charging, expansion ---------- */
export function reserveConfig({ usableKwh = 13, backupReservePct = 20, vppReservePct = 0, minSocPct = 5, maxSocPct = 100 } = {}) {
    const floor = Math.max(num(minSocPct), num(backupReservePct), num(vppReservePct));
    const cycling = Math.max(0, num(maxSocPct) - floor);
    return { reserveSocPct: floor, reserveKwh: round((num(usableKwh) * floor) / 100, 2), cyclingKwh: round((num(usableKwh) * cycling) / 100, 2), cyclingWindowPct: cycling, note: floor >= 50 ? 'More than half the battery is held in reserve – self-consumption savings will be small' : null };
}
export function stormPrep({ forecast = { severity: 'severe', startsAt: null }, battery = { socPct: 40, usableKwh: 13, maxChargeKw: 5 }, now = Date.now(), gridChargeAllowed = true, pvForecastKwh = 0 } = {}) {
    const need = num(battery.usableKwh) * (1 - num(battery.socPct) / 100);
    const fromPv = Math.min(need, num(pvForecastKwh, 0));
    const fromGrid = gridChargeAllowed ? need - fromPv : 0;
    const hours = num(battery.maxChargeKw) > 0 ? need / num(battery.maxChargeKw) : Infinity;
    const start = forecast.startsAt ? Date.parse(forecast.startsAt) - hours * 3600000 - 3600000 : now;
    const feasible = !forecast.startsAt || start >= now;
    return { triggered: ['severe', 'extreme'].includes(forecast.severity), chargeKwh: round(need, 2), fromPvKwh: round(fromPv, 2), fromGridKwh: round(fromGrid, 2), hoursToFull: Number.isFinite(hours) ? round(hours, 1) : null, startChargingAt: new Date(Math.max(now, start)).toISOString(), feasibleBeforeStorm: feasible, holdReservePct: 100, actions: ['Set reserve to 100 % until the warning lapses', 'Disable export-priority / VPP dispatch', 'Charge from the grid if the PV forecast is short', 'Notify the customer which circuits are backed up'] };
}
export function expansionScenarios({ current = { usableKwh: 13, inverterKw: 5 }, options = [], dailyGenKwh = 25, dailyLoadKwh = 20, daytimeLoadSharePct = 35, tariffC = 33, fitC = 5 } = {}) {
    const base = selfConsumption({ dailyGenKwh, dailyLoadKwh, daytimeLoadSharePct, batteryUsableKwh: current.usableKwh });
    const baseValue = ((base.directKwh + base.storedKwh) * tariffC + base.exportedKwh * fitC) / 100;
    const rows = options.map((o) => { const kwh = num(current.usableKwh) + num(o.addKwh); const sc = selfConsumption({ dailyGenKwh, dailyLoadKwh, daytimeLoadSharePct, batteryUsableKwh: kwh }); const value = ((sc.directKwh + sc.storedKwh) * tariffC + sc.exportedKwh * fitC) / 100; const extra = (value - baseValue) * 365; return { name: o.name || `+${o.addKwh} kWh`, totalKwh: kwh, extraStoredKwhPerDay: round(sc.storedKwh - base.storedKwh, 2), extraSavingsPerYear: round(extra, 0), cost: num(o.cost, 0), simplePaybackYears: extra > 0 ? round(num(o.cost, 0) / extra, 1) : null, selfConsumptionPct: sc.selfConsumptionPct, inverterLimited: num(o.addKwh) + num(current.usableKwh) > num(current.inverterKw) * 4 }; });
    const worthwhile = rows.filter((r) => r.simplePaybackYears !== null && r.simplePaybackYears <= 10).sort((a, b) => a.simplePaybackYears - b.simplePaybackYears);
    return { base: { ...base, valuePerDay: round(baseValue, 2) }, scenarios: rows, recommended: worthwhile[0] || null };
}

export const FEATURES = [
    { id: 'storage.chemistry.compare', title: 'Chemistry comparison ranks on cost, cycles, safety, efficiency and density', test: () => { const r = compareChemistries(); return r.ranked.length === 7 && r.best === 'LFP' && r.ranked.at(-1).id !== 'LFP' && compareChemistries(['NMC', 'AGM'], { cost: 1, cycles: 0, safety: 0, efficiency: 0, density: 0 }).best === 'AGM'; } },
    { id: 'storage.cycleLife', title: 'Cycle life grows at shallower depth of discharge and shrinks with heat', test: () => { const a = cycleLife({ chemistry: 'LFP', dodPct: 80 }); const b = cycleLife({ chemistry: 'LFP', dodPct: 50 }); const hot = cycleLife({ chemistry: 'LFP', dodPct: 80, avgTempC: 35 }); return a.cycles === 6000 && b.cycles > 9000 && hot.cycles === 3000 && a.limitedBy === 'calendar' && cycleLife({ chemistry: 'NMC', dodPct: 100, cyclesPerDay: 2 }).limitedBy === 'cycling'; } },
    { id: 'storage.degradation', title: 'Degradation forecast combines calendar and cycle fade and finds end of life', test: () => { const r = degradationForecast({ chemistry: 'LFP', usableKwh: 13, cyclesPerDay: 1, years: 15 }); const hard = degradationForecast({ chemistry: 'NMC', usableKwh: 13, cyclesPerDay: 2, avgTempC: 35, years: 15 }); return r.rows.length === 16 && r.rows[0].sohPct === 100 && r.sohAt10 > 85 && r.sohAt10 < 95 && r.endOfLifeYear === null && hard.endOfLifeYear !== null && hard.endOfLifeYear < 10; } },
    { id: 'storage.warranty', title: 'Warranty model finds the binding limit (time, cycles or throughput) and claim risk', test: () => { const w = warrantyModel({ years: 10, cycles: 6000, throughputKwh: 30000, usableKwh: 13, cyclesPerDay: 1, dodPct: 90 }); const t = warrantyModel({ years: 10, cycles: 2000, usableKwh: 13, cyclesPerDay: 1 }); return w.bindingLimit === 'throughput' && w.effectiveYears < 8 && w.expiresOn > '2033' && w.meetsWarranty && t.bindingLimit === 'cycles' && t.effectiveYears === 5.5; } },
    { id: 'storage.ventilation', title: 'Ventilation: hydrogen airflow for lead-acid, thermal margin for lithium', test: () => { const la = ventilationRequirement({ chemistry: 'flooded', cells: 24, capacityAh: 200 }); const li = ventilationRequirement({ chemistry: 'LFP', enclosed: true, maxOperatingC: 45, ambientC: 42 }); return la.airflowM3h === 1.2 && la.naturalVentOpeningCm2 === 34 && li.forcedVentilation && li.findings.length === 1; } },
    { id: 'storage.enclosure', title: 'Enclosure selection by location, corrosion, bushfire, impact and flood', test: () => { const e = selectEnclosure({ location: 'carport', corrosionCategory: 'C5', bal: 'BAL-29', impactRisk: true }); const g = selectEnclosure({ location: 'garage' }); return e.ipRating === 'IP65' && /316/.test(e.material) && /Non-combustible/.test(e.fireRequirement) && e.extras.length === 1 && !g.enclosureRequired && g.ipRating === 'IP21'; } },
    { id: 'storage.fireBarrier', title: 'Fire barrier sizing: 600 mm each side and 900 mm above', test: () => { const f = fireBarrierPlan({ batteryWidthMm: 700, batteryHeightMm: 1100, mountHeightMm: 300, nearbyExitMm: 400 }); return f.required && f.barrier.widthMm === 1900 && f.barrier.heightMm === 2300 && f.findings.length === 1 && !fireBarrierPlan({ wallCombustible: false }).required; } },
    { id: 'storage.signage', title: 'Signage plan lists the PV, battery and backup signs with clauses', test: () => { const s = signagePlan({ backupCircuits: true, multipleInverters: true }); return s.count === 10 && s.signs.every((x) => x.reference) && signagePlan({ hasBattery: false }).count === 4; } },
    { id: 'storage.shutdown', title: 'Shutdown procedure orders a.c. → inverter main switch → d.c. → battery and renders the label', test: () => { const r = shutdownProcedure({ devices: [{ id: 'B1', kind: 'battery_isolator', location: 'garage' }, { id: 'DC1', kind: 'dc_isolator', location: 'inverter' }, { id: 'MS', kind: 'inverter_main_switch', location: 'MSB' }, { id: 'AC1', kind: 'ac_isolator', location: 'inverter' }] }); return r.steps.map((s) => s.device).join() === 'AC1,MS,DC1,B1' && /SHUTDOWN PROCEDURE/.test(r.labelText) && /4\. Turn OFF the battery/.test(r.labelText); } },
    { id: 'storage.blackStart', title: 'Black-start review: inverter capability, SoC floor, load and PV recharge', test: () => { const ok = blackStartReview({ inverter: { blackStart: true, backupKw: 5, pvChargesInIsland: true }, battery: { usableKwh: 13, socPct: 50, minSocForBlackStartPct: 10 }, pvKwDc: 6.6, criticalLoadsKw: 2 }); const bad = blackStartReview({ inverter: { blackStart: false, backupKw: 3 }, battery: { usableKwh: 10, socPct: 5 }, pvKwDc: 6.6, criticalLoadsKw: 4 }); return ok.capable && ok.runtimeHours === 3.3 && !bad.capable && bad.findings.length === 4; } },
    { id: 'storage.islanding', title: 'Islanding review flags missing neutral bond, passive anti-islanding and old listings', test: () => { const good = islandingReview({ neutralEarthBondInIsland: true, gridFormingCertified: true }); const bad = islandingReview({ inverterStandard: 'AS 4777.2:2015', antiIslanding: 'passive', backupMode: 'seamless', transferTimeMs: 40 }); return good.compliant && !bad.compliant && bad.findings.length === 5; } },
    { id: 'storage.transferSwitch', title: 'Transfer switch compatibility', test: () => transferSwitchCompatibility({ ratedA: 63, inverterBackupKw: 5, loadKw: 3 }).compatible && transferSwitchCompatibility({ ratedA: 16, inverterBackupKw: 5, loadKw: 6, breakBeforeMake: false, phases: 1, inverterPhases: 3 }).findings.length === 4 },
    { id: 'storage.hybridCompat', title: 'Hybrid inverter ↔ battery compatibility (voltage window, protocol, approved list)', test: () => { const inv = { batteryVoltageMin: 40, batteryVoltageMax: 60, protocol: 'CAN', approvedBatteries: ['D13', 'D26'], maxChargeA: 100, batteryKwhMax: 40 }; return hybridInverterCompatibility({ inverter: inv, battery: { nominalV: 51.2, protocol: 'CAN', model: 'Delta D13', maxChargeA: 100, kwh: 13 } }).compatible && hybridInverterCompatibility({ inverter: inv, battery: { nominalV: 400, protocol: 'RS485', model: 'HV-9', maxChargeA: 20, kwh: 50 } }).findings.length === 5; } },
    { id: 'storage.parallelCompat', title: 'Parallel battery compatibility (model, capacity, age, firmware, count)', test: () => parallelBatteryCompatibility({ units: [{ model: 'D13', capacityKwh: 13, ageMonths: 0, firmware: '2.1' }, { model: 'D13', capacityKwh: 13, ageMonths: 6, firmware: '2.1' }] }).compatible && parallelBatteryCompatibility({ units: [{ model: 'D13', capacityKwh: 13, ageMonths: 0, firmware: '2.1' }, { model: 'D10', capacityKwh: 10, ageMonths: 30, firmware: '1.9' }], maxParallel: 1 }).findings.length === 5 },
    { id: 'storage.firmwareCompat', title: 'Firmware matrix matching with version comparison and upgrade target', test: () => { const matrix = [{ inverterMin: '1.4.0', batteryMin: '2.0', batteryMax: '2.9' }, { inverterMin: '2.0.0', batteryMin: '3.0' }]; return compareVersions('1.10', '1.9') === 1 && firmwareCompatibility({ inverterFw: '1.5.2', batteryFw: '2.3', matrix }).compatible && !firmwareCompatibility({ inverterFw: '1.5.2', batteryFw: '3.1', matrix }).compatible && firmwareCompatibility({ inverterFw: '1.0', batteryFw: '1.0', matrix }).upgradeTo.inverter === '2.0.0'; } },
    { id: 'storage.sohTrend', title: 'SoH trend regression projects the 70 % date and counts sudden drops', test: () => { const t = sohTrend([{ on: '2026-01-01', soh_pct: 100 }, { on: '2027-01-01', soh_pct: 97 }, { on: '2028-01-01', soh_pct: 94 }, { on: '2029-01-01', soh_pct: 90 }]); return t.ok && t.slopePctPerYear < -3 && t.slopePctPerYear > -3.5 && t.reachesThresholdOn > '2034' && t.reachesThresholdOn < '2037' && t.suddenDrops === 1 && !sohTrend([{ on: '2026-01-01', soh_pct: 100 }]).ok; } },
    { id: 'storage.imbalance', title: 'Cell imbalance detection with warning and fault thresholds', test: () => imbalanceDetection({ cellVoltagesMv: [3300, 3310, 3295, 3305] }).level === 'ok' && imbalanceDetection({ cellVoltagesMv: [3300, 3240, 3305, 3310] }).level === 'warning' && imbalanceDetection({ imbalanceMv: 120 }).level === 'fault' && imbalanceDetection({ cellVoltagesMv: [3300, 3240, 3305, 3310] }).weakestCell === 1 },
    { id: 'storage.temperature', title: 'Temperature alerts: cold-charge block, derate and alarm', test: () => { const r = temperatureAlerts([{ on: 'a', temp_c: 25 }, { on: 'b', temp_c: -3 }, { on: 'c', temp_c: 48 }, { on: 'd', temp_c: 60 }]); return r.alerts.length === 3 && r.worst === 'alarm' && r.alerts[0].level === 'cold'; } },
    { id: 'storage.recall', title: 'Recall matching by make, model pattern, serial range and manufacture date', test: () => { const recalls = [{ id: 'R1', make: 'Delta', modelPattern: '^D13', serialRanges: [['100000', '199999']], severity: 'stop_use' }, { id: 'R2', make: 'Delta', modelPattern: 'D26', manufacturedFrom: '2024-01-01', manufacturedTo: '2024-06-30' }]; return matchRecalls({ make: 'delta', model: 'D13-5', serial: '150000' }, recalls).affected && /stop-use/.test(matchRecalls({ make: 'delta', model: 'D13-5', serial: '150000' }, recalls).action) && !matchRecalls({ make: 'Delta', model: 'D13', serial: '250000' }, recalls).affected && matchRecalls({ make: 'Delta', model: 'D26', manufactured: '2024-03-01' }, recalls).matches[0].id === 'R2'; } },
    { id: 'storage.replacement', title: 'Replacement planning from the SoH trend or the forecast with a sinking fund', test: () => { const r = replacementPlan({ installDate: '2026-01-01', sohReadings: [{ on: '2026-01-01', soh_pct: 100 }, { on: '2028-01-01', soh_pct: 92 }], usableKwh: 13 }); const f = replacementPlan({ installDate: '2026-01-01', usableKwh: 13, chemistry: 'NMC', cyclesPerDay: 2 }); return r.basis === 'measured SoH trend' && r.replaceBy > '2032' && r.replaceBy < '2034' && r.budgetAud > 5000 && r.sinkingFundPerYear > 0 && f.basis === 'degradation forecast' && f.replaceBy !== null; } },
    { id: 'storage.recycling', title: 'Recycling record validation and stewardship note', test: () => { const ok = recyclingRecord({ unit: 'D13', serial: 'S1', facility: 'B-cycle drop-off', on: '2036-01-01', certificate: 'C-1' }); return ok.ok && /UN3480/.test(ok.record.stewardship) && recyclingRecord({ unit: 'D13' }).errors.length === 4; } },
    { id: 'storage.reserve', title: 'Reserve configuration splits backup/VPP reserve from the cycling window', test: () => { const r = reserveConfig({ usableKwh: 13, backupReservePct: 20, vppReservePct: 30 }); return r.reserveSocPct === 30 && r.reserveKwh === 3.9 && r.cyclingKwh === 9.1 && reserveConfig({ backupReservePct: 60 }).note !== null; } },
    { id: 'storage.stormPrep', title: 'Storm preparation charging plan: energy needed, grid vs PV, start time', test: () => { const now = Date.parse('2026-02-01T00:00:00Z'); const r = stormPrep({ forecast: { severity: 'severe', startsAt: '2026-02-01T10:00:00Z' }, battery: { socPct: 40, usableKwh: 13, maxChargeKw: 5 }, now, pvForecastKwh: 3 }); return r.triggered && r.chargeKwh === 7.8 && r.fromPvKwh === 3 && r.fromGridKwh === 4.8 && r.hoursToFull === 1.6 && r.feasibleBeforeStorm && r.startChargingAt > '2026-02-01T07:00' && r.startChargingAt < '2026-02-01T07:30'; } },
    { id: 'storage.expansion', title: 'Storage expansion scenarios rank by payback on extra stored energy', test: () => { const r = expansionScenarios({ current: { usableKwh: 5, inverterKw: 5 }, options: [{ name: '+5', addKwh: 5, cost: 4500 }, { name: '+20', addKwh: 20, cost: 16000 }], dailyGenKwh: 30, dailyLoadKwh: 25 }); return r.scenarios.length === 2 && r.scenarios[0].extraStoredKwhPerDay > 0 && r.recommended && r.recommended.name === '+5' && r.scenarios[1].inverterLimited; } }
];
