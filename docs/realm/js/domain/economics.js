/**
 * Energy economics on top of yield.js (annualYield, financials, irr, lcoe),
 * incentives.js (solar STCs) and battery.js (battery STCs): yield forecasts
 * with weather-year selection and uncertainty bands, self-consumption /
 * export / arbitrage / demand-reduction savings, financial assumption sets,
 * cash-flow forecasts with discounted payback, NPV, IRR, loans, leases and
 * PPAs, sensitivity tables, incentive screening with versioned rates and
 * application tracking, certificate quantities and valuation scenarios.
 */
import { num, round } from './pv.js';
import { annualYield, monthlyYield, irr, selfConsumption } from './yield.js';
import { solarStcs, stateFromPostcode, zoneForPostcode } from './incentives.js';
import { batteryStcs, batteryStcFactor } from './battery.js';

/* ---------- 612 / 613 / 614: forecasts, weather years, uncertainty ---------- */
/** Weather-year factors relative to the long-term mean (annual irradiation variability for Australian capitals is roughly ±6 %). */
export const WEATHER_YEARS = { typical: { factor: 1.0, label: 'Typical meteorological year' }, p90: { factor: 0.935, label: 'P90 (exceeded 9 years in 10)' }, p10: { factor: 1.06, label: 'P10 (exceeded 1 year in 10)' }, cloudy: { factor: 0.92, label: 'Wet / La Niña year' }, sunny: { factor: 1.05, label: 'Dry / El Niño year' } };
export function selectWeatherYear(mode = 'typical', custom = {}) { const all = { ...WEATHER_YEARS, ...custom }; return all[mode] ? { id: mode, ...all[mode] } : { id: 'typical', ...WEATHER_YEARS.typical }; }
/** Yield forecast for a weather year with monthly values. */
export function yieldForecast({ kw, city, tiltDeg = 25, azimuthDeg = 0, shadingLossPct = 0, extraLossPct = 0, weatherYear = 'typical', customYears = {} }) {
    const base = annualYield({ kw, city, tiltDeg, azimuthDeg, shadingLossPct, extraLossPct });
    const wy = selectWeatherYear(weatherYear, customYears);
    const annual = round(base.annualKwh * wy.factor, 0);
    return { ...base, weatherYear: wy, annualKwh: annual, dailyKwh: round(annual / 365, 2), monthly: monthlyYield(annual), specificYield: round(annual / num(kw), 0) };
}
/** P-value bands from independent uncertainty components combined in quadrature (resource, model, shading, availability, degradation by year). */
export function uncertaintyBands({ annualKwh, resourcePct = 5, modelPct = 3, shadingPct = 2, availabilityPct = 1.5, years = 1, degradationPct = 0.5 }) {
    const sigma = Math.sqrt(resourcePct ** 2 + modelPct ** 2 + shadingPct ** 2 + availabilityPct ** 2) / 100;
    const z = { p50: 0, p75: -0.674, p90: -1.282, p95: -1.645, p10: 1.282 };
    const bands = {}; for (const [k, v] of Object.entries(z)) bands[k] = round(num(annualKwh) * (1 + v * sigma), 0);
    const byYear = []; for (let y = 1; y <= years; y++) { const g = num(annualKwh) * Math.pow(1 - degradationPct / 100, y - 1); byYear.push({ year: y, p50: round(g, 0), p90: round(g * (1 - 1.282 * sigma), 0), p10: round(g * (1 + 1.282 * sigma), 0) }); }
    return { sigmaPct: round(sigma * 100, 2), ...bands, byYear, chart: { low: bands.p90, mid: bands.p50, high: bands.p10 } };
}

/* ---------- 615–618: savings components ---------- */
/** Annual self-consumption and export energy from daily averages (monthly-aware when a monthly generation list is given). */
export function selfConsumptionForecast({ annualKwh, monthly = null, dailyLoadKwh = 18, daytimeLoadSharePct = 35, batteryUsableKwh = 0 }) {
    const months = monthly || monthlyYield(annualKwh); const DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    let self = 0; let exp = 0; let imp = 0; const rows = [];
    months.forEach((kwh, i) => { const d = selfConsumption({ dailyGenKwh: kwh / DAYS[i], dailyLoadKwh, daytimeLoadSharePct, batteryUsableKwh }); self += (d.directKwh + d.storedKwh) * DAYS[i]; exp += d.exportedKwh * DAYS[i]; imp += d.gridImportKwh * DAYS[i]; rows.push({ month: i + 1, selfKwh: round((d.directKwh + d.storedKwh) * DAYS[i], 0), exportKwh: round(d.exportedKwh * DAYS[i], 0), importKwh: round(d.gridImportKwh * DAYS[i], 0) }); });
    const gen = months.reduce((a, b) => a + b, 0);
    return { selfConsumedKwh: round(self, 0), exportedKwh: round(exp, 0), gridImportKwh: round(imp, 0), selfConsumptionPct: gen ? round((self / gen) * 100, 1) : 0, selfSufficiencyPct: round((self / (dailyLoadKwh * 365)) * 100, 1), monthly: rows };
}
export function exportRevenue({ exportedKwh, fitC = 5, timeVaryingFit = null, exportShareInPeakPct = 10, exportLimitKw = null, clippedPct = 0 }) {
    const kwh = num(exportedKwh) * (1 - num(clippedPct, 0) / 100);
    let revenue;
    if (timeVaryingFit) { const peak = kwh * (exportShareInPeakPct / 100); revenue = (peak * num(timeVaryingFit.peakC) + (kwh - peak) * num(timeVaryingFit.offPeakC)) / 100; } else revenue = (kwh * num(fitC)) / 100;
    return { exportedKwh: round(kwh, 0), revenueAud: round(revenue, 0), effectiveFitC: kwh ? round((revenue / kwh) * 100, 2) : 0, note: exportLimitKw !== null && clippedPct === 0 ? 'Export limit applied – pass clippedPct from the export-limit model' : null };
}
/** Battery arbitrage: cycle the usable window daily on the ToU spread, net of efficiency and a per-kWh degradation cost. */
export function batteryArbitrage({ usableKwh = 13, cyclingWindowPct = 80, peakC = 45, offPeakC = 20, roundTripEffPct = 90, cyclesPerDay = 1, degradationCPerKwh = 4, daysPerYear = 365, alreadySolarChargedKwh = 0 }) {
    const kwhPerCycle = Math.max(0, num(usableKwh) * (num(cyclingWindowPct) / 100) - num(alreadySolarChargedKwh, 0));
    const chargeKwh = kwhPerCycle / (num(roundTripEffPct) / 100);
    const perCycle = (kwhPerCycle * num(peakC) - chargeKwh * num(offPeakC)) / 100 - (kwhPerCycle * num(degradationCPerKwh)) / 100;
    const annual = perCycle * num(cyclesPerDay) * daysPerYear;
    return { kwhPerCycle: round(kwhPerCycle, 2), grossPerCycleAud: round(perCycle + (kwhPerCycle * num(degradationCPerKwh)) / 100, 2), netPerCycleAud: round(perCycle, 2), annualAud: round(annual, 0), worthwhile: perCycle > 0, breakEvenSpreadC: round(num(offPeakC) / (num(roundTripEffPct) / 100) + num(degradationCPerKwh) - num(offPeakC), 1) };
}
/** Demand charge reduction from peak shaving (battery or load management). */
export function demandReduction({ peakKw = 6, shavedKw = 3, cPerKwPerDay = 30, days = 365, reliabilityPct = 85 }) {
    const reduction = Math.min(num(peakKw), num(shavedKw)) * (num(reliabilityPct) / 100);
    return { reducedKw: round(reduction, 2), annualAud: round((reduction * num(cPerKwPerDay) * days) / 100, 0), newPeakKw: round(num(peakKw) - reduction, 2) };
}

/* ---------- 619–622: assumption sets ---------- */
export const DEFAULT_FINANCIAL_ASSUMPTIONS = { escalationPct: 3, fitEscalationPct: -2, degradationPct: 0.5, batteryDegradationPct: 2, maintenancePerYear: 150, inverterReplacementYear: 12, inverterReplacementCost: 1800, batteryReplacementYear: 15, batteryReplacementCost: 0, discountPct: 5, years: 25, insurancePerYear: 0 };
export function assumptionSet(overrides = {}) { const a = { ...DEFAULT_FINANCIAL_ASSUMPTIONS }; for (const [k, v] of Object.entries(overrides)) if (v !== undefined && v !== null && v !== '') a[k] = num(v, a[k]); return a; }
/** Build an assumption set from financial_assumptions register rows (parameter, value, unit, source). */
export function assumptionsFromRegister(rows = []) { const o = {}; for (const r of rows) if (r.parameter in DEFAULT_FINANCIAL_ASSUMPTIONS) o[r.parameter] = num(r.value); return assumptionSet(o); }
export function escalationScenarios({ base = 3, scenarios = { low: 1, base: 3, high: 6 }, tariffC = 33, years = 25 }) { return Object.entries(scenarios).map(([name, pct]) => ({ name, pct, tariffYear10C: round(tariffC * Math.pow(1 + pct / 100, 10), 1), tariffYear25C: round(tariffC * Math.pow(1 + pct / 100, years), 1) })); }

/* ---------- 623–626: cash flow, payback, NPV, IRR ---------- */
export function cashFlowForecast({ systemCost, annualSavings, annualExportRevenue = 0, assumptions = {}, batteryReplacementCost = null }) {
    const a = assumptionSet(assumptions); const flows = [{ year: 0, savings: 0, costs: num(systemCost), net: -num(systemCost), cumulative: -num(systemCost), discounted: -num(systemCost), cumulativeDiscounted: -num(systemCost) }];
    let cum = -num(systemCost); let cumD = -num(systemCost); let payback = null; let dPayback = null;
    for (let y = 1; y <= a.years; y++) {
        const deg = Math.pow(1 - a.degradationPct / 100, y - 1);
        const savings = num(annualSavings) * deg * Math.pow(1 + a.escalationPct / 100, y - 1) + num(annualExportRevenue) * deg * Math.pow(1 + a.fitEscalationPct / 100, y - 1);
        let costs = a.maintenancePerYear + a.insurancePerYear;
        if (y === a.inverterReplacementYear) costs += a.inverterReplacementCost;
        if (y === a.batteryReplacementYear) costs += batteryReplacementCost !== null ? num(batteryReplacementCost) : a.batteryReplacementCost;
        const net = savings - costs; const prev = cum; cum += net; const disc = net / Math.pow(1 + a.discountPct / 100, y); const prevD = cumD; cumD += disc;
        if (payback === null && cum >= 0 && net > 0) payback = y - 1 + -prev / net;
        if (dPayback === null && cumD >= 0 && disc > 0) dPayback = y - 1 + -prevD / disc;
        flows.push({ year: y, savings: round(savings, 0), costs: round(costs, 0), net: round(net, 0), cumulative: round(cum, 0), discounted: round(disc, 0), cumulativeDiscounted: round(cumD, 0) });
    }
    const series = flows.map((f) => f.net);
    return { flows, npvAud: round(cumD, 0), simplePaybackYears: payback === null ? null : round(payback, 1), discountedPaybackYears: dPayback === null ? null : round(dPayback, 1), irrPct: round(irr(series) * 100, 1), lifetimeNetAud: round(cum, 0), roiPct: round((cum / num(systemCost)) * 100, 0), assumptions: a };
}
export function npv(cashflows = [], discountPct = 5) { return round(cashflows.reduce((s, cf, t) => s + num(cf) / Math.pow(1 + discountPct / 100, t), 0), 2); }

/* ---------- 627 / 628 / 629: loan, lease, PPA ---------- */
export function loanAmortisation({ principal, annualRatePct, years, monthlyExtra = 0, establishmentFee = 0 }) {
    const r = num(annualRatePct) / 100 / 12; const n = Math.round(num(years) * 12);
    const payment = r === 0 ? num(principal) / n : (num(principal) * r) / (1 - Math.pow(1 + r, -n));
    let bal = num(principal) + num(establishmentFee); const schedule = []; let interest = 0; let m = 0;
    while (bal > 0.005 && m < n * 2) { m++; const i = bal * r; const p = Math.min(bal, payment + num(monthlyExtra) - i); interest += i; bal -= p; schedule.push({ month: m, interest: round(i, 2), principal: round(p, 2), balance: round(Math.max(0, bal), 2) }); }
    const annual = []; for (let y = 1; y <= Math.ceil(m / 12); y++) annual.push({ year: y, repayments: round(schedule.slice((y - 1) * 12, y * 12).reduce((s, x) => s + x.interest + x.principal, 0), 0) });
    return { monthlyPayment: round(payment, 2), months: m, totalInterest: round(interest, 0), totalRepaid: round(num(principal) + num(establishmentFee) + interest, 0), schedule, annualRepayments: annual };
}
/** Net cash position when the system is financed: savings minus repayments by year. */
export function financedCashFlow({ systemCost, annualSavings, loan: { depositPct = 0, annualRatePct = 7.5, years = 7 } = {}, assumptions = {} }) {
    const deposit = num(systemCost) * (depositPct / 100); const l = loanAmortisation({ principal: num(systemCost) - deposit, annualRatePct, years });
    const base = cashFlowForecast({ systemCost: deposit, annualSavings, assumptions });
    let cum = -deposit; const flows = base.flows.map((f) => { if (f.year === 0) return { ...f, repayment: 0 }; const rep = (l.annualRepayments[f.year - 1] || { repayments: 0 }).repayments; cum += f.net - rep; return { year: f.year, savings: f.savings, repayment: rep, net: round(f.net - rep, 0), cumulative: round(cum, 0), cashPositive: f.net - rep >= 0 }; });
    return { loan: l, flows, cashPositiveFromYear1: flows[1] ? flows[1].cashPositive : false, lifetimeNetAud: round(cum, 0), totalInterest: l.totalInterest };
}
export function leaseScenario({ monthlyLease, years = 10, escalationPct = 2, annualSavings, buyoutAtEnd = 0, assumptions = {} }) {
    const a = assumptionSet(assumptions); const rows = []; let cum = 0;
    for (let y = 1; y <= a.years; y++) { const lease = y <= years ? num(monthlyLease) * 12 * Math.pow(1 + escalationPct / 100, y - 1) : 0; const sav = num(annualSavings) * Math.pow(1 + a.escalationPct / 100, y - 1) * Math.pow(1 - a.degradationPct / 100, y - 1); const buy = y === years ? num(buyoutAtEnd) : 0; cum += sav - lease - buy; rows.push({ year: y, lease: round(lease, 0), savings: round(sav, 0), net: round(sav - lease - buy, 0), cumulative: round(cum, 0) }); }
    return { rows, totalLeaseAud: round(rows.reduce((s, r) => s + r.lease, 0) + num(buyoutAtEnd), 0), lifetimeNetAud: round(cum, 0), year1Net: rows[0].net, positiveEveryYear: rows.every((r) => r.net >= 0) };
}
export function ppaScenario({ ppaCPerKwh = 15, escalatorPct = 2, termYears = 15, annualKwh, selfConsumptionPct = 60, tariffC = 33, fitC = 5, tariffEscalationPct = 3, degradationPct = 0.5 }) {
    const rows = []; let cum = 0;
    for (let y = 1; y <= termYears; y++) { const gen = num(annualKwh) * Math.pow(1 - degradationPct / 100, y - 1); const self = gen * (selfConsumptionPct / 100); const tariff = tariffC * Math.pow(1 + tariffEscalationPct / 100, y - 1); const ppa = ppaCPerKwh * Math.pow(1 + escalatorPct / 100, y - 1); const cost = (gen * ppa) / 100; const value = (self * tariff + (gen - self) * fitC) / 100; cum += value - cost; rows.push({ year: y, ppaCPerKwh: round(ppa, 2), tariffC: round(tariff, 2), ppaCost: round(cost, 0), gridValue: round(value, 0), net: round(value - cost, 0), cumulative: round(cum, 0) }); }
    return { rows, lifetimeNetAud: round(cum, 0), crossoverYear: rows.find((r) => r.ppaCPerKwh > r.tariffC)?.year || null, attractive: cum > 0 && rows.every((r) => r.net > 0) };
}

/* ---------- 630: sensitivity ---------- */
/** One-at-a-time sensitivity of NPV and payback to each parameter (±delta %). */
export function sensitivityTable({ systemCost, annualSavings, assumptions = {}, parameters = ['systemCost', 'annualSavings', 'escalationPct', 'degradationPct', 'discountPct'], deltaPct = 20 }) {
    const base = cashFlowForecast({ systemCost, annualSavings, assumptions });
    const rows = parameters.map((p) => {
        const run = (sign) => { const f = 1 + (sign * deltaPct) / 100; if (p === 'systemCost') return cashFlowForecast({ systemCost: systemCost * f, annualSavings, assumptions }); if (p === 'annualSavings') return cashFlowForecast({ systemCost, annualSavings: annualSavings * f, assumptions }); const a = assumptionSet(assumptions); return cashFlowForecast({ systemCost, annualSavings, assumptions: { ...a, [p]: a[p] * f } }); };
        const lo = run(-1); const hi = run(1);
        return { parameter: p, low: { npv: lo.npvAud, payback: lo.simplePaybackYears, irr: lo.irrPct }, high: { npv: hi.npvAud, payback: hi.simplePaybackYears, irr: hi.irrPct }, npvSwing: Math.abs(hi.npvAud - lo.npvAud) };
    }).sort((a, b) => b.npvSwing - a.npvSwing);
    return { base: { npv: base.npvAud, payback: base.simplePaybackYears, irr: base.irrPct }, deltaPct, rows, mostSensitive: rows[0] ? rows[0].parameter : null };
}

/* ---------- 631 / 632 / 633: incentives ---------- */
/** Versioned incentive rates: the amount in force on a date. */
export const INCENTIVE_RATE_VERSIONS = {
    stc_price: [{ from: '2024-01-01', value: 39.5, unit: 'AUD/STC' }, { from: '2025-07-01', value: 38, unit: 'AUD/STC' }, { from: '2026-01-01', value: 37, unit: 'AUD/STC' }],
    solar_vic_pv: [{ from: '2023-07-01', value: 1400, unit: 'AUD' }, { from: '2025-07-01', value: 1400, unit: 'AUD' }],
    solar_vic_battery_loan: [{ from: '2024-07-01', value: 8800, unit: 'AUD interest-free loan' }],
    nsw_pdrs_battery: [{ from: '2024-11-01', value: 1.5, unit: 'AUD/kWh usable (VPP sign-up)' }],
    act_shs_loan: [{ from: '2021-01-01', value: 15000, unit: 'AUD zero-interest loan' }]
};
export function rateOn(program, dateIso) { const v = (INCENTIVE_RATE_VERSIONS[program] || []).filter((r) => r.from <= String(dateIso).slice(0, 10)).sort((a, b) => (a.from < b.from ? 1 : -1))[0]; return v ? { ...v, program } : null; }
/** Screen every program for a job. */
export function screenIncentives({ kw = 6.6, batteryUsableKwh = 0, batteryNominalKwh = null, postcode = '2000', installDate = '2026-03-01', householdIncome = null, ownerOccupier = true, vppJoin = false, existingSolar = false } = {}) {
    const state = stateFromPostcode(postcode); const year = Number(String(installDate).slice(0, 4)); const results = [];
    const solar = solarStcs({ kw, postcode, installYear: year, stcPrice: rateOn('stc_price', installDate)?.value });
    results.push({ program: 'SRES solar STCs', eligible: Boolean(solar.eligible) && num(kw) > 0, value: solar.valueAud || 0, reason: solar.eligible ? `${solar.stcs} STCs, zone ${solar.zone}` : 'over 100 kW or scheme ended', rateVersion: `${rateOn('stc_price', installDate)?.value} AUD/STC` });
    if (num(batteryUsableKwh) > 0) { const b = batteryStcs({ usableKwh: batteryUsableKwh, nominalKwh: batteryNominalKwh ?? batteryUsableKwh, dateIso: installDate, stcPrice: rateOn('stc_price', installDate)?.value }); results.push({ program: 'Cheaper Home Batteries Program', eligible: b.eligible, value: b.valueAud, reason: b.eligible ? `${b.stcs} STCs at factor ${b.factor}` : 'outside 5–100 kWh nominal or scheme ended', rateVersion: `factor ${batteryStcFactor(installDate)}` }); }
    if (state === 'VIC') { const ok = ownerOccupier && (householdIncome === null || num(householdIncome) <= 210000) && !existingSolar; results.push({ program: 'Solar Victoria PV rebate', eligible: ok && num(kw) > 0, value: ok ? rateOn('solar_vic_pv', installDate)?.value || 0 : 0, reason: ok ? 'owner-occupier under the income cap' : 'income cap / existing solar / not owner-occupier', rateVersion: String(rateOn('solar_vic_pv', installDate)?.value) }); if (num(batteryUsableKwh) > 0) results.push({ program: 'Solar Victoria battery loan', eligible: ok, value: ok ? rateOn('solar_vic_battery_loan', installDate)?.value || 0 : 0, reason: 'interest-free loan, repaid over 4 years', rateVersion: 'loan' }); }
    if (state === 'NSW' && num(batteryUsableKwh) > 0) { const r = rateOn('nsw_pdrs_battery', installDate); results.push({ program: 'NSW PDRS VPP incentive', eligible: vppJoin, value: vppJoin ? round(num(batteryUsableKwh) * (r ? r.value : 0) * 100, 0) : 0, reason: vppJoin ? 'joining a VPP' : 'requires VPP sign-up', rateVersion: r ? `${r.value}/kWh` : 'n/a' }); }
    if (state === 'ACT') results.push({ program: 'ACT Sustainable Household Scheme loan', eligible: ownerOccupier, value: rateOn('act_shs_loan', installDate)?.value || 0, reason: 'zero-interest loan up to the cap', rateVersion: 'loan' });
    const grants = results.filter((r) => r.eligible && !/loan/i.test(r.program)).reduce((s, r) => s + r.value, 0);
    return { state, zone: zoneForPostcode(postcode)?.zone ?? null, results, eligibleCount: results.filter((r) => r.eligible).length, totalGrantsAud: round(grants, 0) };
}
export const APPLICATION_STATUSES = ['screening', 'lodged', 'approved', 'paid', 'rejected'];
const APPLICATION_TRANSITIONS = { screening: ['lodged', 'rejected'], lodged: ['approved', 'rejected'], approved: ['paid'], paid: [], rejected: ['screening'] };
export function applicationTransition(app, next, { at = '2026-01-01', note = '' } = {}) {
    const allowed = APPLICATION_TRANSITIONS[app.status || 'screening'] || [];
    if (!allowed.includes(next)) return { ok: false, error: `cannot move from ${app.status} to ${next}` };
    if (next === 'lodged' && !app.eligible) return { ok: false, error: 'cannot lodge an ineligible application' };
    const history = [...(app.history || []), { from: app.status, to: next, at, note }];
    const due = next === 'lodged' ? new Date(Date.parse(at) + 28 * 86400000).toISOString().slice(0, 10) : next === 'approved' ? new Date(Date.parse(at) + 14 * 86400000).toISOString().slice(0, 10) : null;
    return { ok: true, application: { ...app, status: next, history, followUpDue: due } };
}
export function applicationsSummary(apps = [], today = '2026-01-01') { const by = Object.fromEntries(APPLICATION_STATUSES.map((s) => [s, 0])); let overdue = 0; let value = 0; for (const a of apps) { by[a.status || 'screening']++; if (a.followUpDue && a.followUpDue < today && !['paid', 'rejected'].includes(a.status)) overdue++; if (a.status === 'paid') value += num(a.value, 0); } return { byStatus: by, overdueFollowUps: overdue, paidValueAud: round(value, 0), open: apps.filter((a) => !['paid', 'rejected'].includes(a.status)).length }; }

/* ---------- 634 / 635: certificates ---------- */
export function certificateQuantities({ kw, postcode, installDate, batteryUsableKwh = 0, batteryNominalKwh = null }) {
    const year = Number(String(installDate).slice(0, 4)); const solar = solarStcs({ kw, postcode, installYear: year });
    const battery = num(batteryUsableKwh) > 0 ? batteryStcs({ usableKwh: batteryUsableKwh, nominalKwh: batteryNominalKwh ?? batteryUsableKwh, dateIso: installDate }) : null;
    return { solarStcs: solar.stcs || 0, batteryStcs: battery ? battery.stcs : 0, totalStcs: (solar.stcs || 0) + (battery ? battery.stcs : 0), deemingYears: solar.deemingYears, zone: solar.zone, batteryFactor: battery ? battery.factor : null, references: [solar.reference, battery ? battery.reference : null].filter(Boolean) };
}
export function certificateValuation({ stcs, scenarios = { spot: 37, clearingHouse: 40, low: 32 }, agentFeePerStc = 1.5, assignmentDiscountPct = 0 }) {
    const rows = Object.entries(scenarios).map(([name, price]) => { const gross = num(stcs) * num(price); const net = gross - num(stcs) * agentFeePerStc; return { scenario: name, pricePerStc: price, grossAud: round(gross, 0), netAud: round(net * (1 - assignmentDiscountPct / 100), 0) }; });
    const spread = Math.max(...rows.map((r) => r.netAud)) - Math.min(...rows.map((r) => r.netAud));
    return { rows, spreadAud: round(spread, 0), recommendation: rows.find((r) => r.scenario === 'spot') ? `Quote the point-of-sale discount at the spot scenario (${rows.find((r) => r.scenario === 'spot').netAud} AUD) and show the range` : null };
}

export const FEATURES = [
    { id: 'economics.weatherYear', title: 'Weather-year selection scales the forecast', test: () => { const t = yieldForecast({ kw: 6.6, city: 'Sydney' }); const p90 = yieldForecast({ kw: 6.6, city: 'Sydney', weatherYear: 'p90' }); return t.annualKwh === 9348 && p90.annualKwh < t.annualKwh && p90.weatherYear.id === 'p90' && t.monthly.length === 12 && selectWeatherYear('nope').id === 'typical'; } },
    { id: 'economics.uncertainty', title: 'P50/P90/P10 bands from quadrature-combined uncertainties', test: () => { const u = uncertaintyBands({ annualKwh: 10000, years: 3 }); return u.sigmaPct > 6 && u.sigmaPct < 7 && u.p90 < u.p50 && u.p10 > u.p50 && u.p95 < u.p90 && u.byYear.length === 3 && u.byYear[2].p50 < u.byYear[0].p50 && u.chart.low === u.p90; } },
    { id: 'economics.selfConsumption', title: 'Monthly self-consumption forecast with and without a battery', test: () => { const a = selfConsumptionForecast({ annualKwh: 9400, dailyLoadKwh: 18 }); const b = selfConsumptionForecast({ annualKwh: 9400, dailyLoadKwh: 18, batteryUsableKwh: 10 }); return a.monthly.length === 12 && a.selfConsumedKwh + a.exportedKwh === 9400 && b.selfConsumptionPct > a.selfConsumptionPct && b.selfSufficiencyPct > 60; } },
    { id: 'economics.exportRevenue', title: 'Export revenue with flat or time-varying feed-in and clipping', test: () => exportRevenue({ exportedKwh: 5000, fitC: 5 }).revenueAud === 250 && exportRevenue({ exportedKwh: 5000, timeVaryingFit: { peakC: 10, offPeakC: 3 }, exportShareInPeakPct: 20 }).revenueAud === 220 && exportRevenue({ exportedKwh: 5000, fitC: 5, clippedPct: 10 }).exportedKwh === 4500 },
    { id: 'economics.arbitrage', title: 'Battery arbitrage nets efficiency and degradation against the ToU spread', test: () => { const good = batteryArbitrage({ usableKwh: 13, peakC: 45, offPeakC: 20 }); const bad = batteryArbitrage({ usableKwh: 13, peakC: 28, offPeakC: 25 }); return good.worthwhile && good.annualAud > 500 && good.annualAud < 1200 && !bad.worthwhile && good.breakEvenSpreadC > 5; } },
    { id: 'economics.demandReduction', title: 'Demand charge savings from peak shaving with a reliability factor', test: () => { const r = demandReduction({ peakKw: 6, shavedKw: 3, cPerKwPerDay: 30, reliabilityPct: 80 }); return r.reducedKw === 2.4 && r.annualAud === 263 && r.newPeakKw === 3.6; } },
    { id: 'economics.assumptions', title: 'Financial assumption sets with overrides, register rows and escalation scenarios', test: () => { const a = assumptionSet({ escalationPct: 4, maintenancePerYear: '' }); const r = assumptionsFromRegister([{ parameter: 'degradationPct', value: 0.7 }, { parameter: 'bogus', value: 9 }]); const e = escalationScenarios({ tariffC: 30 }); return a.escalationPct === 4 && a.maintenancePerYear === 150 && r.degradationPct === 0.7 && r.bogus === undefined && e.length === 3 && e[2].tariffYear10C > e[0].tariffYear10C; } },
    { id: 'economics.cashFlow', title: 'Cash-flow forecast with replacements, discounted payback, NPV and IRR', test: () => { const r = cashFlowForecast({ systemCost: 8000, annualSavings: 1800, assumptions: { years: 25 } }); return r.flows.length === 26 && r.flows[12].costs === 1950 && r.simplePaybackYears > 4 && r.simplePaybackYears < 6 && r.discountedPaybackYears > r.simplePaybackYears && r.npvAud > 15000 && r.irrPct > 15 && r.roiPct > 300; } },
    { id: 'economics.npv', title: 'Net present value of an arbitrary series', test: () => npv([-1000, 500, 500, 500], 10) === 243.43 && npv([-100, 110], 10) === 0 },
    { id: 'economics.loan', title: 'Loan amortisation schedule and financed cash flow', test: () => { const l = loanAmortisation({ principal: 10000, annualRatePct: 7.5, years: 5 }); const f = financedCashFlow({ systemCost: 10000, annualSavings: 2800, loan: { annualRatePct: 7.5, years: 5 } }); return l.monthlyPayment === 200.38 && l.months === 60 && l.totalInterest > 2000 && l.totalInterest < 2100 && l.schedule.at(-1).balance === 0 && f.flows[1].repayment > 2400 && f.cashPositiveFromYear1 && f.flows[6].repayment === 0; } },
    { id: 'economics.lease', title: 'Lease scenario: payments, buyout and lifetime net', test: () => { const r = leaseScenario({ monthlyLease: 120, years: 10, annualSavings: 1800, buyoutAtEnd: 500 }); return r.rows.length === 25 && r.rows[0].lease === 1440 && r.rows[10].lease === 0 && r.lifetimeNetAud > 20000 && r.totalLeaseAud > 15000 && r.year1Net === 360; } },
    { id: 'economics.ppa', title: 'PPA scenario finds the crossover year when the escalating PPA rate beats the tariff', test: () => { const r = ppaScenario({ ppaCPerKwh: 15, escalatorPct: 5, termYears: 15, annualKwh: 9400, tariffC: 20, tariffEscalationPct: 1 }); const good = ppaScenario({ ppaCPerKwh: 12, annualKwh: 9400, tariffC: 33 }); return r.crossoverYear === 9 && !r.attractive && good.attractive && good.crossoverYear === null; } },
    { id: 'economics.sensitivity', title: 'Sensitivity table ranks parameters by NPV swing', test: () => { const s = sensitivityTable({ systemCost: 8000, annualSavings: 1800 }); return s.rows.length === 5 && s.mostSensitive === 'annualSavings' && s.rows[0].low.npv < s.base.npv && s.rows[0].high.npv > s.base.npv && s.rows.every((r) => r.npvSwing >= 0); } },
    { id: 'economics.rateVersions', title: 'Incentive rate versioning by effective date', test: () => rateOn('stc_price', '2025-12-31').value === 38 && rateOn('stc_price', '2026-02-01').value === 37 && rateOn('stc_price', '2020-01-01') === null && rateOn('nope', '2026-01-01') === null },
    { id: 'economics.screen', title: 'Incentive screening by state, battery, VPP and income', test: () => { const vic = screenIncentives({ kw: 6.6, batteryUsableKwh: 13, postcode: '3000', householdIncome: 150000 }); const nsw = screenIncentives({ kw: 6.6, batteryUsableKwh: 13, postcode: '2000', vppJoin: true }); const none = screenIncentives({ kw: 120, postcode: '6000' }); return vic.results.length === 4 && vic.eligibleCount === 4 && vic.totalGrantsAud > 4000 && nsw.results.find((r) => /PDRS/.test(r.program)).value === 1950 && none.eligibleCount === 0 && vic.state === 'VIC'; } },
    { id: 'economics.applications', title: 'Incentive application tracking with valid transitions and follow-up dates', test: () => { let app = { program: 'SRES', eligible: true, status: 'screening', value: 1600 }; const bad = applicationTransition(app, 'paid'); app = applicationTransition(app, 'lodged', { at: '2026-02-01' }).application; const due = app.followUpDue === '2026-03-01'; app = applicationTransition(app, 'approved', { at: '2026-02-20' }).application; app = applicationTransition(app, 'paid', { at: '2026-03-01' }).application; const s = applicationsSummary([app, { status: 'lodged', followUpDue: '2026-01-01' }], '2026-03-05'); return !bad.ok && due && app.history.length === 3 && s.paidValueAud === 1600 && s.overdueFollowUps === 1 && s.open === 1 && !applicationTransition({ status: 'screening', eligible: false }, 'lodged').ok; } },
    { id: 'economics.certificates', title: 'Certificate quantities for solar plus battery', test: () => { const c = certificateQuantities({ kw: 6.6, postcode: '2000', installDate: '2026-03-01', batteryUsableKwh: 13 }); return c.solarStcs === 45 && c.batteryStcs === 109 && c.totalStcs === 154 && c.references.length === 2; } },
    { id: 'economics.certValuation', title: 'Certificate valuation scenarios with agent fees', test: () => { const v = certificateValuation({ stcs: 154 }); return v.rows.length === 3 && v.rows[0].grossAud === 5698 && v.rows[0].netAud === 5467 && v.spreadAud === 1232 && /spot/.test(v.recommendation); } }
];
