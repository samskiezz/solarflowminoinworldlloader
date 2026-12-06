/**
 * Electrification: EV charger sizing, charging schedules, solar-surplus
 * charging, dynamic load balancing, vehicle priorities, V2H/V2G eligibility,
 * installation checklists, heat-pump and hot-water models, household
 * electrification scenarios and upgrade roadmaps, AS/NZS 3000 Appendix C
 * maximum demand, phase balancing, flexible loads and shedding, demand
 * response, VPP comparison/constraints. Builds on loads.js and ac.js.
 */
import { num, round } from './pv.js';
import { hourlyProfile, dailyKwh, APPLIANCE_LIBRARY } from './loads.js';
import { checkPhaseBalance } from './ac.js';

/* ---------- 179: EV charger sizing ---------- */
export const CHARGER_OPTIONS = [
    { id: 'mode2_10a', label: 'Portable Mode 2 (10 A GPO)', kw: 2.3, phases: 1, currentA: 10 },
    { id: 'mode3_7kw', label: 'Wall box 7.4 kW single-phase', kw: 7.4, phases: 1, currentA: 32 },
    { id: 'mode3_11kw', label: 'Wall box 11 kW three-phase', kw: 11, phases: 3, currentA: 16 },
    { id: 'mode3_22kw', label: 'Wall box 22 kW three-phase', kw: 22, phases: 3, currentA: 32 }
];
export function sizeEvCharger({ dailyKm = 40, whPerKm = 180, chargingWindowHours = 8, supplyPhases = 1, mainSwitchA = 63, existingDemandA = 40, vehicleMaxAcKw = 11, vehicles = 1 } = {}) {
    const dailyKwh = (num(dailyKm) * num(whPerKm) * num(vehicles)) / 1000;
    const neededKw = dailyKwh / num(chargingWindowHours);
    const spareA = num(mainSwitchA) - num(existingDemandA);
    const options = CHARGER_OPTIONS.map((c) => { const fits = c.phases <= num(supplyPhases) && c.currentA <= spareA; const effKw = Math.min(c.kw, num(vehicleMaxAcKw)); return { ...c, effectiveKw: effKw, hoursToCoverDay: round(dailyKwh / effKw, 1), fitsSupply: fits, meetsWindow: effKw >= neededKw, needsLoadManagement: c.currentA > spareA && c.phases <= num(supplyPhases) }; });
    const recommended = options.find((o) => o.fitsSupply && o.meetsWindow) || options.filter((o) => o.phases <= num(supplyPhases)).sort((a, b) => b.effectiveKw - a.effectiveKw).find((o) => o.needsLoadManagement) || options[0];
    return { dailyKwh: round(dailyKwh, 2), requiredKw: round(neededKw, 2), spareCapacityA: spareA, options, recommended, circuit: { breakerA: recommended.currentA === 32 ? 40 : recommended.currentA === 16 ? 20 : 16, cableMm2: recommended.currentA >= 32 ? 6 : 2.5, rcd: 'Type B RCD or Type A + 6 mA d.c. detection (AS/NZS 3000 Cl 2.6.3.2.3)' }, reference: 'AS/NZS 3000:2018 Cl 7.9 (EV charging), AS/NZS 3008 cable sizing' };
}

/* ---------- 180 / 183: charging schedules and priorities ---------- */
/** Plan charging sessions for vehicles over a 24-hour window on a tariff with cheap hours; higher priority charges first when capacity is shared. */
export function chargingSchedule({ vehicles = [], chargerKw = 7.4, siteLimitKw = 7.4, cheapHours = [22, 23, 0, 1, 2, 3, 4, 5], solarHours = [10, 11, 12, 13, 14], preferSolar = true } = {}) {
    const order = [...vehicles].sort((a, b) => num(a.priority, 9) - num(b.priority, 9));
    const hourLoad = new Array(24).fill(0); const sessions = [];
    const hours = preferSolar ? [...solarHours, ...cheapHours] : [...cheapHours, ...solarHours];
    for (const v of order) {
        let need = num(v.needKwh, 0); const slots = [];
        for (const h of hours) { if (need <= 0) break; const free = Math.min(num(chargerKw), num(siteLimitKw) - hourLoad[h], num(v.maxKw, chargerKw)); if (free <= 0.1) continue; const kwh = Math.min(free, need); hourLoad[h] += kwh; need -= kwh; slots.push({ hour: h, kwh: round(kwh, 2), source: solarHours.includes(h) ? 'solar' : 'off-peak' }); }
        sessions.push({ vehicle: v.id, priority: num(v.priority, 9), requestedKwh: num(v.needKwh, 0), scheduledKwh: round(num(v.needKwh, 0) - need, 2), shortfallKwh: round(Math.max(0, need), 2), slots, readyBy: slots.length ? slots.map((s) => s.hour).sort((a, b) => a - b).at(-1) + 1 : null });
    }
    return { sessions, hourLoad: hourLoad.map((v) => round(v, 2)), peakKw: round(Math.max(...hourLoad), 2), allSatisfied: sessions.every((s) => s.shortfallKwh === 0) };
}

/* ---------- 181: solar surplus charging ---------- */
/** Surplus-only charging: charge at the excess of generation over house load, within the charger's minimum (6 A ≈ 1.4 kW single-phase) and maximum. */
export function surplusCharging({ generationKw = [], houseLoadKw = [], minKw = 1.4, maxKw = 7.4, batteryPriorityKw = 0, batteryNeedKwh = 0 } = {}) {
    let batteryLeft = num(batteryNeedKwh); const hours = [];
    for (let h = 0; h < 24; h++) {
        let surplus = Math.max(0, num(generationKw[h], 0) - num(houseLoadKw[h], 0));
        const toBattery = Math.min(surplus, num(batteryPriorityKw), batteryLeft); batteryLeft -= toBattery; surplus -= toBattery;
        const ev = surplus >= minKw ? Math.min(surplus, maxKw) : 0;
        hours.push({ hour: h, surplusKw: round(surplus + toBattery, 2), batteryKw: round(toBattery, 2), evKw: round(ev, 2), exportKw: round(surplus - ev, 2) });
    }
    const evKwh = hours.reduce((s, x) => s + x.evKw, 0);
    return { hours, evKwhPerDay: round(evKwh, 2), chargingHours: hours.filter((x) => x.evKw > 0).length, exportAvoidedKwh: round(evKwh, 2) };
}

/* ---------- 182: dynamic load balancing ---------- */
/** Allocate charger current under a site limit as household demand changes: EV current = limit − measured household current, clamped to the charger's range (6 A minimum, else pause). */
export function dynamicLoadBalance({ siteLimitA = 63, householdA = [], chargerMaxA = 32, minA = 6, chargers = 1 } = {}) {
    const steps = householdA.map((hh, i) => { const avail = Math.max(0, num(siteLimitA) - num(hh)); const perCharger = avail / Math.max(1, chargers); const setpoint = perCharger >= minA ? Math.min(chargerMaxA, Math.floor(perCharger)) : 0; return { step: i, householdA: num(hh), availableA: round(avail, 1), chargerSetpointA: setpoint, paused: setpoint === 0, totalA: round(num(hh) + setpoint * chargers, 1) }; });
    return { steps, neverExceedsLimit: steps.every((s) => s.totalA <= num(siteLimitA)), pausedSteps: steps.filter((s) => s.paused).length, averageSetpointA: round(steps.reduce((s, x) => s + x.chargerSetpointA, 0) / Math.max(1, steps.length), 1) };
}

/* ---------- 184 / 185: V2H and V2G ---------- */
export function v2hCompatibility({ vehicle = {}, charger = {}, inverter = {} } = {}) {
    const findings = [];
    if (!vehicle.bidirectional) findings.push('Vehicle does not support bidirectional (discharge) operation');
    if (vehicle.connector && charger.connector && vehicle.connector !== charger.connector) findings.push(`Connector mismatch: vehicle ${vehicle.connector}, charger ${charger.connector}`);
    if (vehicle.protocol && charger.protocol && vehicle.protocol !== charger.protocol) findings.push(`Discharge protocol mismatch (${vehicle.protocol} vs ${charger.protocol})`);
    if (!charger.bidirectional) findings.push('Charger is not a bidirectional (V2X) unit');
    if (charger.bidirectional && !charger.as4777Listed) findings.push('Bidirectional charger must be listed to AS/NZS 4777.2:2020 as an inverter');
    if (inverter.backupMode && !charger.islandCapable) findings.push('Home backup from the vehicle needs an island-capable charger or the hybrid inverter to manage it');
    return { compatible: findings.length === 0, findings, usableKwh: round(num(vehicle.batteryKwh, 0) * (num(vehicle.v2hDepthPct, 50) / 100), 1) };
}
export function v2gEligibility({ vehicle = {}, charger = {}, dnsp = {}, retailerOffersV2g = false } = {}) {
    const v2h = v2hCompatibility({ vehicle, charger });
    const findings = [...v2h.findings];
    if (!dnsp.allowsV2g) findings.push('DNSP connection agreement must allow export from the vehicle (treated as an inverter energy system)');
    if (dnsp.exportLimitKw !== undefined && num(charger.dischargeKw, 0) > num(dnsp.exportLimitKw)) findings.push(`Discharge ${charger.dischargeKw} kW exceeds the export limit ${dnsp.exportLimitKw} kW – dynamic export or limiting required`);
    if (!retailerOffersV2g) findings.push('No retailer / aggregator V2G product in the area – export has no revenue path');
    if (dnsp.csipAusRequired && !charger.csipAus) findings.push('CSIP-AUS (dynamic operating envelope) capability required by the DNSP');
    return { eligible: findings.length === 0, findings, exportableKwhPerDay: round(v2h.usableKwh, 1) };
}

/* ---------- 186: installation checklist ---------- */
export function chargerInstallChecklist({ chargerKw = 7.4, phases = 1, outdoor = true, bidirectional = false, loadManagement = false } = {}) {
    const items = [
        { id: 'dedicated_circuit', text: 'Dedicated final sub-circuit from the switchboard; no other loads', ref: 'AS/NZS 3000 Cl 7.9.3' },
        { id: 'rcd', text: 'Type B RCD, or Type A with 6 mA d.c. residual detection in the charger', ref: 'AS/NZS 3000 Cl 7.9.4' },
        { id: 'cable', text: `Cable sized for ${chargerKw} kW continuous (${phases === 3 ? '3-ph' : '1-ph'}) with ≤ 5 % drop`, ref: 'AS/NZS 3008.1.1' },
        { id: 'isolation', text: 'Means of isolation adjacent to the charger', ref: 'AS/NZS 3000 Cl 7.9.5' },
        { id: 'height', text: 'Charger and socket between 0.5 m and 1.5 m above ground', ref: 'AS/NZS 3000 Cl 7.9.6' },
        { id: 'label', text: 'Circuit labelled "EV CHARGER" at the switchboard', ref: 'AS/NZS 3000 Cl 2.10' },
        { id: 'max_demand', text: 'Maximum demand recalculated with the charger (Appendix C)', ref: 'AS/NZS 3000 Appendix C' },
        { id: 'dnsp', text: 'DNSP notified / approved where required for chargers over the connection threshold', ref: 'DNSP connection policy' }
    ];
    if (outdoor) items.push({ id: 'ip', text: 'Outdoor charger rated ≥ IP54 with mechanical protection from vehicles', ref: 'AS/NZS 3000 Cl 7.9.7' });
    if (loadManagement) items.push({ id: 'ct', text: 'Current transformer on the mains for dynamic load management commissioned and tested', ref: 'Charger manual' });
    if (bidirectional) items.push({ id: 'v2x', text: 'Bidirectional charger connected and labelled as an inverter energy system (AS/NZS 4777.1)', ref: 'AS/NZS 4777.1:2024' });
    items.push({ id: 'test', text: 'Commissioning: earth continuity, insulation, RCD trip time, charging session test', ref: 'AS/NZS 3000 Section 8' });
    return { items, count: items.length };
}

/* ---------- 187: heat pump load ---------- */
/** Space-heating heat pump: thermal demand from heating degree-hours and a COP that falls with ambient temperature. */
export function heatPumpLoad({ floorAreaM2 = 150, wattsPerM2 = 60, hoursPerDay = 6, ambientC = 8, setpointC = 21, ratedCop = 4, copPerDegreeBelow7 = 0.06 } = {}) {
    const thermalKw = (num(floorAreaM2) * num(wattsPerM2)) / 1000 * Math.max(0, (num(setpointC) - num(ambientC)) / 14);
    const cop = Math.max(1.5, num(ratedCop) - Math.max(0, 7 - num(ambientC)) * num(copPerDegreeBelow7));
    const electricKw = thermalKw / cop;
    const kwhPerDay = electricKw * num(hoursPerDay);
    return { thermalKw: round(thermalKw, 2), cop: round(cop, 2), electricKw: round(electricKw, 2), kwhPerDay: round(kwhPerDay, 2), equivalentGasMj: round(thermalKw * hoursPerDay * 3.6 / 0.8, 1), profile: hourlyProfile([{ watts: electricKw * 1000, hoursPerDay, hours: [6, 7, 8, 17, 18, 19, 20, 21].slice(0, Math.max(1, Math.round(hoursPerDay))) }]) };
}
/* ---------- 188: hot water scheduling ---------- */
export function hotWaterSchedule({ occupants = 3, litresPerPersonPerDay = 50, inletC = 15, tankC = 60, elementKw = 3.6, heatPump = false, cop = 3.5, tankLitres = 250, solarWindow = [10, 11, 12, 13, 14, 15], offPeak = [22, 23, 0, 1, 2, 3, 4, 5], mode = 'solar' } = {}) {
    const litres = num(occupants) * num(litresPerPersonPerDay);
    const thermalKwh = (litres * 4.186 * (num(tankC) - num(inletC))) / 3600;
    const electricKwh = heatPump ? thermalKwh / num(cop) : thermalKwh;
    const kw = heatPump ? num(elementKw) / num(cop) : num(elementKw);
    const hoursNeeded = electricKwh / kw;
    const window = mode === 'solar' ? solarWindow : offPeak;
    const hours = window.slice(0, Math.ceil(hoursNeeded));
    const fits = hoursNeeded <= window.length;
    const tankOk = litres <= num(tankLitres) * 1.2;
    return { litresPerDay: litres, thermalKwh: round(thermalKwh, 2), electricKwh: round(electricKwh, 2), runHours: round(hoursNeeded, 2), schedule: hours, fitsWindow: fits, tankAdequate: tankOk, profile: hourlyProfile([{ watts: kw * 1000, hoursPerDay: hoursNeeded, hours }]), note: mode === 'solar' ? 'Timer/relay or diverter runs the element in the solar window; keep a legionella boost to 60 °C weekly' : 'Controlled-load tariff overnight' };
}

/* ---------- 189 / 200: electrification scenarios and roadmap ---------- */
export const ELECTRIFICATION_MEASURES = [
    { id: 'hot_water', label: 'Gas → heat pump hot water', addKwhPerDay: 2.5, gasMjPerDay: 25, capex: 4200, rebate: 1000, lifeYears: 12 },
    { id: 'heating', label: 'Gas ducted → reverse-cycle heat pump', addKwhPerDay: 8, gasMjPerDay: 90, capex: 9000, rebate: 1500, lifeYears: 15 },
    { id: 'cooking', label: 'Gas → induction cooktop', addKwhPerDay: 1.2, gasMjPerDay: 8, capex: 2500, rebate: 0, lifeYears: 15 },
    { id: 'ev', label: 'Petrol → EV (40 km/day)', addKwhPerDay: 7.2, petrolLPerDay: 3.2, capex: 1800, rebate: 0, lifeYears: 10, note: 'charger install only' },
    { id: 'gas_disconnect', label: 'Gas disconnection (abolish supply charge)', addKwhPerDay: 0, gasMjPerDay: 0, capex: 300, rebate: 0, lifeYears: 30, savesGasSupply: true }
];
export function electrificationScenario({ measures = [], tariffC = 33, solarShareOfAddedPct = 40, fitC = 5, gasCPerMj = 4, gasSupplyPerYear = 330, petrolPerL = 2.0 } = {}) {
    const rows = measures.map((id) => ELECTRIFICATION_MEASURES.find((m) => m.id === id)).filter(Boolean);
    let addKwh = 0; let gasSaved = 0; let petrolSaved = 0; let capex = 0; let supplySaved = 0;
    for (const m of rows) { addKwh += m.addKwhPerDay; gasSaved += m.gasMjPerDay || 0; petrolSaved += m.petrolLPerDay || 0; capex += m.capex - m.rebate; if (m.savesGasSupply) supplySaved = gasSupplyPerYear; }
    const electricCost = addKwh * 365 * ((1 - solarShareOfAddedPct / 100) * tariffC + (solarShareOfAddedPct / 100) * fitC) / 100; // solar share costs the forgone feed-in
    const fuelSaved = (gasSaved * 365 * gasCPerMj) / 100 + petrolSaved * 365 * petrolPerL + supplySaved;
    const net = fuelSaved - electricCost;
    return { measures: rows.map((m) => m.id), addedKwhPerDay: round(addKwh, 2), addedKwhPerYear: round(addKwh * 365, 0), electricityCostPerYear: round(electricCost, 0), fuelSavedPerYear: round(fuelSaved, 0), netSavingsPerYear: round(net, 0), capexAfterRebates: capex, simplePaybackYears: net > 0 ? round(capex / net, 1) : null, co2SavedKgPerYear: round(gasSaved * 365 * 0.0515 + petrolSaved * 365 * 2.3 - addKwh * 365 * 0.68 * (1 - solarShareOfAddedPct / 100), 0) };
}
/** Order measures by payback within a yearly budget; returns year-by-year steps with cumulative kWh and supply upgrade flags. */
export function electrificationRoadmap({ measures = ELECTRIFICATION_MEASURES.map((m) => m.id), budgetPerYear = 6000, startYear = 2026, phases = 1, mainSwitchA = 63, baseDemandA = 35, tariffC = 33 } = {}) {
    const scored = measures.map((id) => ({ id, ...electrificationScenario({ measures: [id], tariffC }) })).filter((m) => m.id !== 'gas_disconnect').sort((a, b) => (a.simplePaybackYears ?? 99) - (b.simplePaybackYears ?? 99));
    const steps = []; let year = startYear; let spent = 0; let kwh = 0; let demandA = baseDemandA; const done = [];
    for (const m of scored) {
        if (spent + m.capexAfterRebates > budgetPerYear && spent > 0) { year++; spent = 0; }
        spent += m.capexAfterRebates; kwh += m.addedKwhPerDay; demandA += (m.id === 'ev' ? 32 : m.id === 'heating' ? 15 : m.id === 'hot_water' ? 4 : m.id === 'cooking' ? 10 : 0) * 0.7; done.push(m.id);
        steps.push({ year, measure: m.id, capex: m.capexAfterRebates, paybackYears: m.simplePaybackYears, cumulativeKwhPerDay: round(kwh, 1), estimatedDemandA: round(demandA, 0), supplyUpgradeFlag: demandA > num(mainSwitchA) * 0.9 });
    }
    if (measures.includes('gas_disconnect')) { const last = steps.at(-1); steps.push({ year: last ? last.year : year, measure: 'gas_disconnect', capex: 300, paybackYears: 0.9, cumulativeKwhPerDay: round(kwh, 1), estimatedDemandA: round(demandA, 0), supplyUpgradeFlag: false, note: 'after the last gas appliance is replaced' }); }
    const upgrade = steps.find((s) => s.supplyUpgradeFlag);
    return { steps, years: steps.length ? steps.at(-1).year - startYear + 1 : 0, supplyUpgradeNeededBy: upgrade ? upgrade.year : null, upgradeAdvice: upgrade ? (phases === 1 ? 'Plan a three-phase upgrade or load management before this step' : 'Review main switch / consumer mains rating before this step') : null };
}

/* ---------- 190: maximum demand (AS/NZS 3000 Appendix C, Table C1 domestic single-phase) ---------- */
/** Simplified Table C1 (single domestic installation): load groups with their demand rule. */
export function maximumDemandAppendixC({ lightingPoints = 20, powerPoints = 25, aircon = [], rangeKw = 0, hotWaterKw = 0, evChargerA = 0, poolPumpKw = 0, otherFixedKw = [], voltage = 230 } = {}) {
    const groups = [];
    groups.push({ group: 'A lighting', demandA: num(lightingPoints) > 0 ? 3 + Math.max(0, Math.ceil((num(lightingPoints) - 20) / 20)) * 2 : 0, rule: '3 A for the first 20 points + 2 A per additional 20' });
    groups.push({ group: 'B socket outlets', demandA: num(powerPoints) > 0 ? 10 + (num(powerPoints) > 20 ? 5 : 0) : 0, rule: '10 A for the first 20 outlets + 5 A for more' });
    const ac = aircon.map((kw) => num(kw)); groups.push({ group: 'C(i) ranges / fixed heating', demandA: round(((num(rangeKw) * 1000) / voltage) * 0.5, 1), rule: '50 % of connected load' });
    groups.push({ group: 'C(iii) air conditioning', demandA: round(ac.reduce((s, kw) => s + (kw * 1000) / voltage, 0) * 0.75, 1), rule: '75 % of connected load' });
    groups.push({ group: 'D water heating (controlled)', demandA: round(((num(hotWaterKw) * 1000) / voltage) * 1.0, 1), rule: 'full load (33 % if on a controlled-load circuit – not applied here)' });
    groups.push({ group: 'F EV charger', demandA: num(evChargerA), rule: 'full rated current unless load-managed' });
    groups.push({ group: 'other fixed', demandA: round((otherFixedKw.reduce((s, kw) => s + num(kw), 0) * 1000 + num(poolPumpKw) * 1000) / voltage * 0.75, 1), rule: '75 % of connected load' });
    const total = round(groups.reduce((s, g) => s + g.demandA, 0), 1);
    return { groups, totalA: total, mainSwitchRecommendedA: [40, 63, 80, 100, 125, 160, 200].find((a) => a >= total * 1.1) || 250, reference: 'AS/NZS 3000:2018 Appendix C Table C1 (single domestic, simplified)' };
}

/* ---------- 191: phase balancing ---------- */
/** Assign single-phase loads/inverters to phases to minimise imbalance (greedy, largest first), honouring fixed assignments. */
export function balancePhases({ items = [], existing = { A: 0, B: 0, C: 0 } } = {}) {
    const load = { A: num(existing.A, 0), B: num(existing.B, 0), C: num(existing.C, 0) };
    const assignments = [];
    const fixed = items.filter((i) => i.phase && load[i.phase] !== undefined); const free = items.filter((i) => !i.phase || load[i.phase] === undefined);
    for (const i of fixed) { load[i.phase] += num(i.kva, i.kw); assignments.push({ id: i.id, phase: i.phase, kva: num(i.kva, i.kw), fixed: true }); }
    for (const i of [...free].sort((a, b) => num(b.kva, b.kw) - num(a.kva, a.kw))) { const p = Object.keys(load).sort((x, y) => load[x] - load[y])[0]; load[p] += num(i.kva, i.kw); assignments.push({ id: i.id, phase: p, kva: num(i.kva, i.kw), fixed: false }); }
    const check = checkPhaseBalance(load);
    return { assignments, byPhase: { A: round(load.A, 2), B: round(load.B, 2), C: round(load.C, 2) }, ...check };
}

/* ---------- 192 / 193: flexible loads and shedding ---------- */
export const FLEXIBLE_LOAD_TYPES = { hot_water: { flexibleHours: 8, control: 'relay / diverter' }, pool_pump: { flexibleHours: 6, control: 'timer / smart plug' }, ev_charger: { flexibleHours: 10, control: 'OCPP / charger API' }, aircon: { flexibleHours: 2, control: 'DRED (AS/NZS 4755) / thermostat offset' }, dryer: { flexibleHours: 12, control: 'start delay' }, dishwasher: { flexibleHours: 12, control: 'start delay' }, battery: { flexibleHours: 24, control: 'inverter API' } };
export function flexibleLoadInventory(rows = []) {
    const loads = rows.map((r) => { const t = FLEXIBLE_LOAD_TYPES[r.type] || { flexibleHours: 0, control: 'none' }; return { load: r.load, type: r.type || 'other', kw: num(r.kw, 0), shedPriority: num(r.shed_priority ?? r.shedPriority, 9), window: r.window || '', flexibleHours: t.flexibleHours, control: t.control, flexibleKwhPerDay: round(num(r.kw, 0) * Math.min(t.flexibleHours, num(r.hoursPerDay, t.flexibleHours)), 2) }; });
    return { loads, totalFlexibleKw: round(loads.reduce((s, l) => s + l.kw, 0), 2), totalFlexibleKwhPerDay: round(loads.reduce((s, l) => s + l.flexibleKwhPerDay, 0), 2), controllable: loads.filter((l) => l.control !== 'none').length };
}
/** Shed loads in priority order (1 sheds first) until the target reduction is met. */
export function loadSheddingPlan({ loads = [], targetReductionKw = 3, reason = 'backup' } = {}) {
    const order = [...loads].sort((a, b) => num(a.shedPriority ?? a.shed_priority, 9) - num(b.shedPriority ?? b.shed_priority, 9));
    const shed = []; let total = 0;
    for (const l of order) { if (total >= targetReductionKw) break; shed.push({ load: l.load, kw: num(l.kw, 0), priority: num(l.shedPriority ?? l.shed_priority, 9) }); total += num(l.kw, 0); }
    return { shed, reductionKw: round(total, 2), met: total >= targetReductionKw, shortfallKw: round(Math.max(0, targetReductionKw - total), 2), kept: order.slice(shed.length).map((l) => l.load), reason };
}

/* ---------- 194: demand response ---------- */
export function demandResponseSettings({ loads = [], battery = null, optIn = true, maxEventsPerMonth = 10, maxEventHours = 2, overrideAllowed = true, dredModes = [] } = {}) {
    const inv = flexibleLoadInventory(loads);
    const curtailableKw = round(inv.totalFlexibleKw + (battery ? num(battery.dischargeKw, 0) : 0), 2);
    const kwhPerEvent = round(curtailableKw * maxEventHours, 2);
    return { optIn, curtailableKw, kwhPerEvent, monthlyCapKwh: round(kwhPerEvent * maxEventsPerMonth, 1), overrideAllowed, dredCapable: dredModes.length > 0, dredModes, estimatedIncentivePerYear: round(curtailableKw * 40, 0), reference: 'AS/NZS 4755 (demand response modes DRM1–DRM4 for air conditioners, pool pumps, water heaters)' };
}

/* ---------- 195 / 196: VPP comparison and constraints ---------- */
export function compareVpps({ offers = [], battery = { usableKwh: 13, dischargeKw: 5 }, arbitrageValuePerYear = 300 } = {}) {
    const rows = offers.map((o) => { const cycles = num(o.maxEventsPerYear, 50) * (num(o.maxKwhPerEvent, battery.usableKwh) / battery.usableKwh); const degradationCost = cycles * (num(battery.usableKwh) * 850 / 6000); const lostArbitrage = arbitrageValuePerYear * (num(o.reservePct, 20) / 100); const value = num(o.signOnBonus, 0) / Math.max(1, num(o.termYears, 1)) + num(o.annualPayment, 0) + num(o.perEventPayment, 0) * num(o.maxEventsPerYear, 50) + num(o.exportPremiumCPerKwh, 0) * cycles * battery.usableKwh / 100 - degradationCost - lostArbitrage; return { provider: o.provider, netValuePerYear: round(value, 0), extraCyclesPerYear: round(cycles, 0), degradationCostPerYear: round(degradationCost, 0), lostArbitragePerYear: round(lostArbitrage, 0), reservePct: num(o.reservePct, 20), termYears: num(o.termYears, 1), exitFee: num(o.exitFee, 0) }; });
    const ranked = [...rows].sort((a, b) => b.netValuePerYear - a.netValuePerYear);
    return { ranked, best: ranked[0] || null, worthJoining: ranked[0] ? ranked[0].netValuePerYear > 0 : false };
}
export function vppConstraintCheck({ contract = {}, usage = {} } = {}) {
    const findings = [];
    if (num(usage.eventsThisYear, 0) > num(contract.max_cycles ?? contract.maxEventsPerYear, Infinity)) findings.push('Event count exceeds the contract maximum');
    if (num(usage.minSocSeenPct, 100) < num(contract.reserve_pct ?? contract.reservePct, 0)) findings.push(`Battery dispatched below the ${contract.reserve_pct ?? contract.reservePct} % reserve`);
    if (contract.ends && usage.asOf && usage.asOf > contract.ends) findings.push('Contract has ended – dispatch should have stopped');
    if (num(usage.exportKwToday, 0) > num(contract.maxExportKw, Infinity)) findings.push('Export above the contracted limit');
    const daysLeft = contract.ends && usage.asOf ? Math.round((Date.parse(contract.ends) - Date.parse(usage.asOf)) / 86400000) : null;
    return { ok: findings.length === 0, findings, daysLeft, renewalDue: daysLeft !== null && daysLeft <= 60 };
}

export const FEATURES = [
    { id: 'electrification.evSizing', title: 'EV charger sizing from daily km, charging window and spare supply capacity', test: () => { const r = sizeEvCharger({ dailyKm: 60, chargingWindowHours: 4, supplyPhases: 1, mainSwitchA: 63, existingDemandA: 25 }); const tight = sizeEvCharger({ dailyKm: 60, chargingWindowHours: 4, supplyPhases: 1, mainSwitchA: 63, existingDemandA: 45 }); return r.dailyKwh === 10.8 && r.recommended.id === 'mode3_7kw' && r.circuit.breakerA === 40 && tight.recommended.needsLoadManagement && r.options.find((o) => o.id === 'mode3_22kw').fitsSupply === false; } },
    { id: 'electrification.schedule', title: 'Charging schedule honours priorities, solar hours and the site limit', test: () => { const r = chargingSchedule({ vehicles: [{ id: 'Van', needKwh: 30, priority: 1 }, { id: 'Car', needKwh: 70, priority: 2 }], chargerKw: 7.4, siteLimitKw: 7.4 }); return r.sessions[0].vehicle === 'Van' && r.sessions[0].shortfallKwh === 0 && r.peakKw <= 7.4 && r.sessions[0].slots[0].source === 'solar' && r.sessions[1].shortfallKwh > 0; } },
    { id: 'electrification.surplus', title: 'Solar-surplus charging only above the charger minimum, after battery priority', test: () => { const gen = new Array(24).fill(0).map((_, h) => (h >= 8 && h <= 16 ? 5 : 0)); const load = new Array(24).fill(1); const r = surplusCharging({ generationKw: gen, houseLoadKw: load, batteryPriorityKw: 2, batteryNeedKwh: 4 }); return r.hours[8].batteryKw === 2 && r.hours[8].evKw === 2 && r.hours[10].evKw === 4 && r.hours[20].evKw === 0 && r.evKwhPerDay === 32 && r.chargingHours === 9; } },
    { id: 'electrification.dynamicBalance', title: 'Dynamic load balancing never exceeds the site limit and pauses under 6 A', test: () => { const r = dynamicLoadBalance({ siteLimitA: 63, householdA: [20, 45, 60, 30], chargerMaxA: 32 }); return r.neverExceedsLimit && r.steps[0].chargerSetpointA === 32 && r.steps[1].chargerSetpointA === 18 && r.steps[2].paused && r.pausedSteps === 1; } },
    { id: 'electrification.v2h', title: 'V2H compatibility (bidirectional vehicle, charger listing, protocol)', test: () => v2hCompatibility({ vehicle: { bidirectional: true, connector: 'CCS2', protocol: 'ISO15118-20', batteryKwh: 60 }, charger: { bidirectional: true, connector: 'CCS2', protocol: 'ISO15118-20', as4777Listed: true } }).compatible && v2hCompatibility({ vehicle: { bidirectional: false, connector: 'CHAdeMO' }, charger: { bidirectional: true, connector: 'CCS2' } }).findings.length === 3 },
    { id: 'electrification.v2g', title: 'V2G eligibility adds DNSP, export limit, retailer and CSIP-AUS checks', test: () => { const good = v2gEligibility({ vehicle: { bidirectional: true, batteryKwh: 60 }, charger: { bidirectional: true, as4777Listed: true, dischargeKw: 5, csipAus: true }, dnsp: { allowsV2g: true, exportLimitKw: 5, csipAusRequired: true }, retailerOffersV2g: true }); const bad = v2gEligibility({ vehicle: { bidirectional: true }, charger: { bidirectional: true, as4777Listed: true, dischargeKw: 10 }, dnsp: { allowsV2g: false, exportLimitKw: 5, csipAusRequired: true } }); return good.eligible && good.exportableKwhPerDay === 30 && !bad.eligible && bad.findings.length === 4; } },
    { id: 'electrification.checklist', title: 'Charger installation checklist grows with outdoor, load management and V2X', test: () => chargerInstallChecklist({}).count === 10 && chargerInstallChecklist({ outdoor: false, loadManagement: true, bidirectional: true }).count === 11 && chargerInstallChecklist({}).items.every((i) => i.ref) },
    { id: 'electrification.heatPump', title: 'Heat pump load with COP falling in the cold', test: () => { const mild = heatPumpLoad({ ambientC: 12 }); const cold = heatPumpLoad({ ambientC: 0 }); return cold.cop < mild.cop && cold.kwhPerDay > mild.kwhPerDay && mild.profile.length === 24 && mild.cop === 4 && cold.electricKw > 2; } },
    { id: 'electrification.hotWater', title: 'Hot-water scheduling in the solar window with heat-pump option', test: () => { const r = hotWaterSchedule({ occupants: 4 }); const hp = hotWaterSchedule({ occupants: 4, heatPump: true }); const big = hotWaterSchedule({ occupants: 10, elementKw: 1.8 }); return r.litresPerDay === 200 && Math.abs(r.thermalKwh - 10.47) < 0.05 && r.runHours < 3 && r.schedule[0] === 10 && r.fitsWindow && hp.electricKwh < r.electricKwh / 3 && !big.fitsWindow && !big.tankAdequate; } },
    { id: 'electrification.scenario', title: 'Household electrification scenario: added kWh, fuel saved, net savings, payback, CO₂', test: () => { const r = electrificationScenario({ measures: ['hot_water', 'heating', 'cooking', 'gas_disconnect'] }); return r.addedKwhPerDay === 11.7 && r.fuelSavedPerYear > 2000 && r.netSavingsPerYear > 1000 && r.simplePaybackYears > 3 && r.simplePaybackYears < 12 && r.co2SavedKgPerYear > 0 && r.capexAfterRebates === 13500; } },
    { id: 'electrification.roadmap', title: 'Upgrade roadmap orders measures by payback within a budget and flags the supply upgrade', test: () => { const r = electrificationRoadmap({ budgetPerYear: 6000, startYear: 2026 }); return r.steps.length === 5 && r.steps[0].year === 2026 && r.years >= 2 && r.steps.at(-1).measure === 'gas_disconnect' && r.steps.every((s, i) => i === 0 || s.cumulativeKwhPerDay >= r.steps[i - 1].cumulativeKwhPerDay) && (r.supplyUpgradeNeededBy === null || Boolean(r.upgradeAdvice)); } },
    { id: 'electrification.maxDemand', title: 'AS/NZS 3000 Appendix C maximum demand by load group', test: () => { const r = maximumDemandAppendixC({ lightingPoints: 30, powerPoints: 30, aircon: [5], rangeKw: 8, hotWaterKw: 3.6, evChargerA: 32 }); return r.groups.length === 7 && r.groups[0].demandA === 5 && r.groups[1].demandA === 15 && Math.abs(r.groups[2].demandA - 17.4) < 0.1 && r.totalA > 100 && r.mainSwitchRecommendedA >= 125; } },
    { id: 'electrification.phaseBalance', title: 'Phase balancing assigns inverters and loads to the lightest phase', test: () => { const r = balancePhases({ items: [{ id: 'inv1', kva: 5 }, { id: 'inv2', kva: 5 }, { id: 'ev', kva: 7.4 }, { id: 'hw', kva: 3.6, phase: 'A' }], existing: { A: 2, B: 1, C: 1 } }); return r.withinLimit && r.assignments.find((a) => a.id === 'hw').phase === 'A' && r.assignments.find((a) => a.id === 'ev').phase !== 'A' && new Set(r.assignments.map((a) => a.phase)).size === 3; } },
    { id: 'electrification.flexibleLoads', title: 'Flexible load inventory with controllability and daily flexible energy', test: () => { const r = flexibleLoadInventory([{ load: 'HWS', type: 'hot_water', kw: 3.6, shed_priority: 2 }, { load: 'Pool', type: 'pool_pump', kw: 1.1, shed_priority: 1 }, { load: 'Fridge', kw: 0.15, shed_priority: 9 }]); return r.loads.length === 3 && r.controllable === 2 && r.totalFlexibleKwhPerDay === 35.4 && r.loads[2].control === 'none'; } },
    { id: 'electrification.shedding', title: 'Load shedding sheds in priority order until the target is met', test: () => { const loads = [{ load: 'HWS', kw: 3.6, shedPriority: 2 }, { load: 'Pool', kw: 1.1, shedPriority: 1 }, { load: 'Aircon', kw: 2.5, shedPriority: 3 }]; const r = loadSheddingPlan({ loads, targetReductionKw: 4 }); const big = loadSheddingPlan({ loads, targetReductionKw: 10 }); return r.shed.map((s) => s.load).join() === 'Pool,HWS' && r.met && r.kept[0] === 'Aircon' && !big.met && big.shortfallKw === 2.8; } },
    { id: 'electrification.demandResponse', title: 'Demand response participation settings and event energy caps', test: () => { const r = demandResponseSettings({ loads: [{ load: 'AC', type: 'aircon', kw: 2.5 }], battery: { dischargeKw: 5 }, dredModes: ['DRM1', 'DRM2'], maxEventHours: 2, maxEventsPerMonth: 5 }); return r.curtailableKw === 7.5 && r.kwhPerEvent === 15 && r.monthlyCapKwh === 75 && r.dredCapable; } },
    { id: 'electrification.vppCompare', title: 'VPP comparison nets payments against degradation and lost arbitrage', test: () => { const r = compareVpps({ offers: [{ provider: 'Alpha', signOnBonus: 1000, termYears: 5, annualPayment: 100, maxEventsPerYear: 40, reservePct: 20 }, { provider: 'Beta', perEventPayment: 2, maxEventsPerYear: 200, reservePct: 50, exitFee: 500 }] }); return r.ranked[0].provider === 'Alpha' && r.ranked[1].netValuePerYear < r.ranked[0].netValuePerYear && r.worthJoining && r.ranked[0].extraCyclesPerYear === 40; } },
    { id: 'electrification.vppConstraints', title: 'VPP contract constraint tracking: events, reserve, export, term end', test: () => { const r = vppConstraintCheck({ contract: { provider: 'Alpha', reserve_pct: 20, max_cycles: 50, ends: '2027-03-01', maxExportKw: 5 }, usage: { eventsThisYear: 55, minSocSeenPct: 10, exportKwToday: 6, asOf: '2027-01-15' } }); return !r.ok && r.findings.length === 3 && r.renewalDue && r.daysLeft === 45 && vppConstraintCheck({ contract: { reserve_pct: 20 }, usage: { minSocSeenPct: 30 } }).ok; } },
    { id: 'electrification.libraryLink', title: 'Builds on the appliance library and load profiles', test: () => APPLIANCE_LIBRARY.some((a) => a.id === 'ev_charger') && dailyKwh([{ id: 'heat_pump_hw' }]) === 2.7 }
];
