/**
 * Bills, interval data and tariffs: a plain-text electricity bill parser with
 * line-item extraction, NEM12 interval import, consumption profile
 * reconstruction (from intervals or from bills alone), tariff plans (flat,
 * time-of-use, demand, feed-in, dynamic) with effective dates, bill
 * simulation against a plan and retailer plan comparison.
 */
import { num, round } from './pv.js';
import { hourlyProfile } from './loads.js';

/* ---------- 601 / 602: bill import and line items ---------- */
const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
/** Parse "12 Mar 2026", "12/03/2026", "2026-03-12" into ISO. */
export function parseDate(text) {
    if (!text) return null; const t = String(text).trim();
    let m = t.match(/^(\d{4})-(\d{2})-(\d{2})/); if (m) return `${m[1]}-${m[2]}-${m[3]}`;
    m = t.match(/^(\d{1,2})[\/.](\d{1,2})[\/.](\d{2,4})/); if (m) { const y = m[3].length === 2 ? `20${m[3]}` : m[3]; return `${y}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`; }
    m = t.match(/^(\d{1,2})\s+([A-Za-z]{3})[a-z]*\s+(\d{4})/); if (m && MONTHS[m[2].toLowerCase()] !== undefined) return `${m[3]}-${String(MONTHS[m[2].toLowerCase()] + 1).padStart(2, '0')}-${m[1].padStart(2, '0')}`;
    return null;
}
const DATE_RE = '(\\d{4}-\\d{2}-\\d{2}|\\d{1,2}[\\/.]\\d{1,2}[\\/.]\\d{2,4}|\\d{1,2}\\s+[A-Za-z]{3,9}\\s+\\d{4})';
const LINE_KINDS = [
    [/feed[- ]?in|solar export|export/i, 'feed_in'], [/supply|service to property|daily charge/i, 'supply'], [/demand/i, 'demand'],
    [/peak/i, 'peak'], [/off[- ]?peak/i, 'off_peak'], [/shoulder/i, 'shoulder'], [/controlled load|hot water/i, 'controlled_load'], [/usage|general|anytime|consumption|energy/i, 'energy'],
    [/gst/i, 'gst'], [/discount|credit|rebate|concession/i, 'credit'], [/total|amount due|balance/i, 'total']
];
export function classifyLine(desc) { for (const [re, kind] of LINE_KINDS) { if (re.test(desc)) { if (kind === 'peak' && /off[- ]?peak/i.test(desc)) return 'off_peak'; return kind; } } return 'other'; }
/** Extract charge lines: "<description> <qty> <unit> [x|@] <rate> [c|$] ... $<amount>". Tolerates dollar/cents rates and negative credits. */
export function extractLineItems(text = '') {
    const items = [];
    for (const raw of String(text).split(/\r?\n/)) {
        const line = raw.trim(); if (!line || /^total|amount due|balance/i.test(line) && !/\d/.test(line)) continue;
        const amountM = line.match(/(-?\$?-?\s?\d[\d,]*\.\d{2})\s*(CR)?\s*$/i); if (!amountM) continue;
        let amount = Number(amountM[1].replace(/[$,\s]/g, '')); if (amountM[2]) amount = -Math.abs(amount);
        const head = line.slice(0, amountM.index).trim();
        const qm = head.match(/(-?\d[\d,]*\.?\d*)\s*(kWh|kW|days?|kVA)\b/i);
        const after = qm ? head.slice(qm.index + qm[0].length) : '';
        const rm = after.match(/(?:@|x|×|at)?\s*(\$)?(\d+\.\d+)\s*(c|¢|cents|\$)?\s*(?:\/|per)?\s*(kWh|kW|day|kVA)?/i);
        const quantity = qm ? Number(qm[1].replace(/,/g, '')) : null; const unit = qm ? qm[2].toLowerCase().replace(/s$/, '') : null;
        let rate = null; if (rm && rm[2]) { rate = Number(rm[2]); if (rm[1] === '$' || rm[3] === '$') rate *= 100; }
        const description = head.replace(/\s{2,}.*$/, '').replace(/\s*\d[\d,]*\.?\d*\s*(kWh|kW|days?|kVA).*$/i, '').trim() || head;
        const kind = classifyLine(description);
        items.push({ description, quantity, unit, rateCents: rate !== null ? round(rate, 4) : null, amount: round(amount, 2), kind });
    }
    return items;
}
/** Parse a plain-text bill into the bills register shape plus structured line items and a reconciliation of totals. */
export function parseBill(text = '') {
    const t = String(text);
    const retailer = (t.match(/^(?:retailer|from)\s*[:\-]\s*(.+)$/im) || t.match(/^([A-Z][A-Za-z&' ]{2,40}(?:Energy|Power|Electric|Retail))\b/m) || [])[1] || null;
    const nmi = (t.match(/\bNMI\s*[:#]?\s*([A-Z0-9]{10,11})\b/i) || [])[1] || null;
    const period = t.match(new RegExp(`(?:billing )?period\\s*[:\\-]?\\s*${DATE_RE}\\s*(?:to|-|–)\\s*${DATE_RE}`, 'i'));
    const start = period ? parseDate(period[1]) : null; const end = period ? parseDate(period[2]) : null;
    const items = extractLineItems(t);
    const energy = items.filter((i) => ['energy', 'peak', 'off_peak', 'shoulder', 'controlled_load'].includes(i.kind));
    const kwh = round(energy.reduce((s, i) => s + (i.unit === 'kwh' ? num(i.quantity, 0) : 0), 0), 2);
    const totalLine = items.find((i) => i.kind === 'total');
    const charges = items.filter((i) => !['total', 'gst'].includes(i.kind));
    const subtotal = round(charges.reduce((s, i) => s + i.amount, 0), 2);
    const gst = items.find((i) => i.kind === 'gst'); const computedTotal = round(subtotal + (gst ? gst.amount : subtotal * 0.1), 2);
    const amount = totalLine ? totalLine.amount : computedTotal;
    const days = start && end ? Math.round((Date.parse(end) - Date.parse(start)) / 86400000) + 1 : null;
    const exportKwh = round(items.filter((i) => i.kind === 'feed_in').reduce((s, i) => s + num(i.quantity, 0), 0), 2);
    return { retailer, nmi, period_start: start, period_end: end, days, kwh, exportKwh, amount, line_items: items, kwhPerDay: days ? round(kwh / days, 2) : null, reconciled: totalLine ? Math.abs(computedTotal - totalLine.amount) < 1 : null, warnings: [!retailer && 'retailer not found', !start && 'billing period not found', kwh === 0 && 'no energy lines found'].filter(Boolean) };
}

/* ---------- 603: NEM12 ---------- */
/** Parse NEM12 (AEMO MDFF) text: 100 header, 200 NMI data details, 300 interval records, 400 quality, 900 end. */
export function parseNem12(text = '') {
    const channels = {}; let current = null; let nmi = null; const errors = []; let records = 0;
    for (const raw of String(text).split(/\r?\n/)) {
        const line = raw.trim(); if (!line) continue; const f = line.split(',');
        const ind = f[0];
        if (ind === '100') { if (f[1] !== 'NEM12') errors.push(`unexpected version ${f[1]}`); continue; }
        if (ind === '200') { nmi = f[1]; const suffix = f[3] || f[4] || 'E1'; const interval = parseInt(f[8], 10) || 30; current = { suffix, uom: f[7] || 'KWH', intervalMinutes: interval, days: [], register: f[3] }; channels[suffix] = current; continue; }
        if (ind === '300') { if (!current) { errors.push('300 record before 200'); continue; } const n = (24 * 60) / current.intervalMinutes; const vals = f.slice(2, 2 + n).map((v) => Number(v)); if (vals.length !== n || vals.some((v) => !Number.isFinite(v))) { errors.push(`bad 300 record ${f[1]}`); continue; } const d = f[1]; current.days.push({ date: `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`, values: vals, quality: f[2 + n] || 'A', total: round(vals.reduce((a, b) => a + b, 0), 3) }); records++; continue; }
        if (ind === '400' || ind === '500' || ind === '900') continue;
        errors.push(`unknown record ${ind}`);
    }
    const summary = Object.fromEntries(Object.entries(channels).map(([k, c]) => [k, { days: c.days.length, totalKwh: round(c.days.reduce((s, d) => s + d.total, 0), 2), uom: c.uom }]));
    return { nmi, channels, records, errors, ok: records > 0 && errors.length === 0, summary, from: records ? Object.values(channels).flatMap((c) => c.days).map((d) => d.date).sort()[0] : null, to: records ? Object.values(channels).flatMap((c) => c.days).map((d) => d.date).sort().at(-1) : null };
}

/* ---------- 604: profile reconstruction ---------- */
/** Average hourly profile (24 values, kWh/h) from an interval channel, optionally filtered by month(s) or weekday/weekend. */
export function profileFromIntervals(channel, { months = null, weekend = null } = {}) {
    const hours = new Array(24).fill(0); let days = 0;
    for (const d of channel.days || []) {
        const dt = new Date(d.date + 'T00:00:00Z'); const m = dt.getUTCMonth() + 1; const we = [0, 6].includes(dt.getUTCDay());
        if (months && !months.includes(m)) continue; if (weekend !== null && we !== weekend) continue;
        const per = d.values.length / 24;
        for (let h = 0; h < 24; h++) for (let i = 0; i < per; i++) hours[h] += d.values[h * per + i];
        days++;
    }
    return { profile: hours.map((v) => round(days ? v / days : 0, 3)), days, dailyKwh: round(days ? hours.reduce((a, b) => a + b, 0) / days : 0, 2) };
}
/** Reconstruct a profile from bills alone: scale a typical residential shape (or a load-library selection) to the billed kWh/day; seasonal bills give winter/summer scaling. */
export function reconstructProfile({ bills = [], selection = null } = {}) {
    const shape = selection ? hourlyProfile(selection) : hourlyProfile([{ id: 'fridge' }, { id: 'standby' }, { id: 'lighting' }, { id: 'tv' }, { id: 'oven' }, { id: 'cooktop' }, { id: 'dishwasher' }, { id: 'washing' }, { id: 'aircon_split' }, { id: 'hot_water_electric' }]);
    const total = shape.reduce((a, b) => a + b, 0);
    const valid = bills.filter((b) => num(b.kwh) > 0 && num(b.days) > 0);
    if (!valid.length) return { ok: false, error: 'no bills with kWh and days' };
    const kwhPerDay = valid.reduce((s, b) => s + num(b.kwh), 0) / valid.reduce((s, b) => s + num(b.days), 0);
    const seasonal = valid.map((b) => { const m = b.period_start ? new Date(b.period_start).getMonth() + 1 : null; return { period: `${b.period_start || '?'}→${b.period_end || '?'}`, kwhPerDay: round(num(b.kwh) / num(b.days), 2), season: m === null ? 'unknown' : [12, 1, 2].includes(m) ? 'summer' : [6, 7, 8].includes(m) ? 'winter' : 'shoulder' }; });
    const profile = shape.map((v) => round((v / total) * kwhPerDay, 3));
    const daytime = profile.slice(9, 17).reduce((a, b) => a + b, 0);
    return { ok: true, kwhPerDay: round(kwhPerDay, 2), annualKwh: round(kwhPerDay * 365, 0), profile, daytimeSharePct: round((daytime / kwhPerDay) * 100, 1), eveningSharePct: round(((kwhPerDay - daytime) / kwhPerDay) * 100, 1), seasonal, basis: selection ? 'appliance selection' : 'typical residential shape' };
}

/* ---------- 605–611: tariff plans ---------- */
/**
 * A tariff plan. `kind`: flat | tou | demand | dynamic. ToU windows: [{ name, cPerKwh, hours: [..], days: 'weekdays'|'all'|'weekends' }].
 * Demand: { cPerKwPerDay, windowHours, months } charged on the monthly maximum kW within the window. Dynamic: prices [{ hour, cPerKwh }] or a function.
 */
export function tariffPlan({ id, name, retailer = '', kind = 'flat', cPerKwh = 30, windows = [], supplyCPerDay = 100, feedInCPerKwh = 5, feedInWindows = null, demand = null, dynamicPrices = null, controlledLoadCPerKwh = null, effectiveFrom = '2000-01-01', effectiveTo = null, discountPct = 0, membershipPerYear = 0 } = {}) {
    return { id: id || name, name, retailer, kind, cPerKwh, windows, supplyCPerDay, feedInCPerKwh, feedInWindows, demand, dynamicPrices, controlledLoadCPerKwh, effectiveFrom, effectiveTo, discountPct, membershipPerYear };
}
export function planFromRegister(row) { return tariffPlan({ id: row.id, name: row.name, kind: { 'time-of-use': 'tou', flat: 'flat', demand: 'demand', dynamic: 'dynamic' }[row.kind] || 'flat', cPerKwh: num(row.peak_c_kwh, 30), windows: row.kind === 'time-of-use' ? [{ name: 'peak', cPerKwh: num(row.peak_c_kwh, 40), hours: [14, 15, 16, 17, 18, 19], days: 'weekdays' }, { name: 'off-peak', cPerKwh: num(row.offpeak_c_kwh, 20), hours: 'rest', days: 'all' }] : [], feedInCPerKwh: num(row.feed_in_c_kwh, 5), demand: row.kind === 'demand' ? { cPerKwPerDay: num(row.demand_c_kw_day, 25), windowHours: [16, 17, 18, 19, 20] } : null, effectiveFrom: row.effective || '2000-01-01' }); }
/** The plan version that applies on a date (latest effectiveFrom ≤ date and not expired). */
export function effectivePlan(versions = [], dateIso) {
    const d = String(dateIso).slice(0, 10);
    const live = versions.filter((p) => p.effectiveFrom <= d && (!p.effectiveTo || p.effectiveTo >= d)).sort((a, b) => (a.effectiveFrom < b.effectiveFrom ? 1 : -1));
    return live[0] || null;
}
/** Rate in c/kWh at an hour on a weekday/weekend for a plan. */
export function rateAt(plan, { hour, weekend = false, month = 1 } = {}) {
    if (plan.kind === 'dynamic' && plan.dynamicPrices) { const p = typeof plan.dynamicPrices === 'function' ? plan.dynamicPrices({ hour, weekend, month }) : (plan.dynamicPrices.find((x) => x.hour === hour) || {}).cPerKwh; return num(p, plan.cPerKwh); }
    if ((plan.kind === 'tou' || plan.kind === 'demand') && plan.windows.length) {
        const dayOk = (w) => w.days === 'all' || !w.days || (w.days === 'weekdays' && !weekend) || (w.days === 'weekends' && weekend);
        const monthOk = (w) => !w.months || w.months.includes(month);
        const hit = plan.windows.find((w) => Array.isArray(w.hours) && w.hours.includes(hour) && dayOk(w) && monthOk(w));
        if (hit) return num(hit.cPerKwh); const rest = plan.windows.find((w) => w.hours === 'rest'); if (rest) return num(rest.cPerKwh);
    }
    return num(plan.cPerKwh);
}
export function feedInRateAt(plan, { hour } = {}) { if (plan.feedInWindows) { const w = plan.feedInWindows.find((x) => x.hours.includes(hour)); if (w) return num(w.cPerKwh); } return num(plan.feedInCPerKwh, 0); }
/**
 * Simulate a year on a plan from hourly import/export profiles (kWh per hour) – optionally per month – returning the annual bill by component.
 * @param {object} p { importProfile: [24] or {month:[24]}, exportProfile, peakKwByMonth: [12] (for demand), controlledLoadKwhPerDay, weekendImportProfile }
 */
export function simulateBill(plan, { importProfile, exportProfile = null, weekendImportProfile = null, peakKwByMonth = null, controlledLoadKwhPerDay = 0, days = 365 } = {}) {
    const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    let energy = 0; let feedIn = 0; let kwhImport = 0; let kwhExport = 0; const byWindow = {};
    for (let m = 1; m <= 12; m++) {
        const imp = Array.isArray(importProfile) ? importProfile : importProfile[m] || importProfile.default; const exp = exportProfile ? (Array.isArray(exportProfile) ? exportProfile : exportProfile[m] || exportProfile.default) : null;
        const weekdays = Math.round(MONTH_DAYS[m - 1] * 5 / 7); const weekends = MONTH_DAYS[m - 1] - weekdays;
        for (let h = 0; h < 24; h++) {
            const wdKwh = num(imp[h], 0) * weekdays; const weKwh = num((weekendImportProfile || imp)[h], 0) * weekends;
            const rWd = rateAt(plan, { hour: h, weekend: false, month: m }); const rWe = rateAt(plan, { hour: h, weekend: true, month: m });
            energy += (wdKwh * rWd + weKwh * rWe) / 100; kwhImport += wdKwh + weKwh;
            const name = plan.kind === 'tou' ? (plan.windows.find((w) => Array.isArray(w.hours) && w.hours.includes(h) && (w.days !== 'weekends')) || { name: 'off-peak' }).name : 'energy';
            byWindow[name] = round((byWindow[name] || 0) + (wdKwh * rWd + weKwh * rWe) / 100, 2);
            if (exp) { const e = num(exp[h], 0) * MONTH_DAYS[m - 1]; feedIn += (e * feedInRateAt(plan, { hour: h })) / 100; kwhExport += e; }
        }
    }
    const scale = days / 365;
    const supply = (num(plan.supplyCPerDay) * days) / 100;
    const demandCharge = plan.demand && peakKwByMonth ? peakKwByMonth.reduce((s, kw, i) => s + (num(kw) * num(plan.demand.cPerKwPerDay) * MONTH_DAYS[i]) / 100, 0) * scale : 0;
    const controlled = (num(controlledLoadKwhPerDay) * days * num(plan.controlledLoadCPerKwh ?? plan.cPerKwh)) / 100;
    const gross = energy * scale + supply + demandCharge + controlled;
    const discount = gross * (num(plan.discountPct, 0) / 100);
    const total = gross - discount - feedIn * scale + num(plan.membershipPerYear, 0) * scale;
    return { plan: plan.name, energy: round(energy * scale, 2), byWindow, supply: round(supply, 2), demandCharge: round(demandCharge, 2), controlledLoad: round(controlled, 2), feedInCredit: round(feedIn * scale, 2), discount: round(discount, 2), total: round(total, 2), kwhImport: round(kwhImport * scale, 0), kwhExport: round(kwhExport * scale, 0), effectiveCPerKwh: kwhImport ? round(((energy + demandCharge / scale + controlled / scale) / kwhImport) * 100, 2) : null };
}
/** Compare plans on the same usage; cheapest first with the saving against the current plan. */
export function comparePlans(plans = [], usage = {}, { currentPlanId = null } = {}) {
    const rows = plans.map((p) => ({ id: p.id, ...simulateBill(p, usage), kind: p.kind, retailer: p.retailer }));
    const ranked = [...rows].sort((a, b) => a.total - b.total);
    const current = currentPlanId ? rows.find((r) => r.id === currentPlanId) : null;
    return { ranked: ranked.map((r) => ({ ...r, savingVsCurrent: current ? round(current.total - r.total, 2) : null })), best: ranked[0] || null, current };
}
/** Demand charge modelling: the monthly peak within the window from an hourly profile (kW), with a battery peak-shave option. */
export function demandPeaks({ profile = [], windowHours = [16, 17, 18, 19, 20], batteryKw = 0, monthsScale = null }) {
    const base = Math.max(...windowHours.map((h) => num(profile[h], 0)), 0);
    const shaved = Math.max(0, base - num(batteryKw, 0));
    const scale = monthsScale || new Array(12).fill(1);
    return { peakKw: round(base, 2), shavedPeakKw: round(shaved, 2), peakKwByMonth: scale.map((s) => round(base * s, 2)), shavedKwByMonth: scale.map((s) => round(Math.max(0, base * s - num(batteryKw, 0)), 2)) };
}

export const FEATURES = [
    { id: 'tariffs.parseDate', title: 'Bill date formats', test: () => parseDate('12 Mar 2026') === '2026-03-12' && parseDate('12/03/26') === '2026-03-12' && parseDate('2026-03-12') === '2026-03-12' && parseDate('nope') === null },
    { id: 'tariffs.lineItems', title: 'Bill line-item extraction with quantity, rate, amount and kind', test: () => { const items = extractLineItems('Peak usage 412.5 kWh @ 45.21 c/kWh $186.49\nOff-peak usage 610 kWh x 22.10c $134.81\nSupply charge 91 days @ $1.1200/day $101.92\nSolar feed-in 820 kWh @ 5.00 c/kWh -$41.00\nGST $38.22\nTotal amount due $420.44'); return items.length === 6 && items[0].kind === 'peak' && items[0].quantity === 412.5 && items[0].rateCents === 45.21 && items[1].kind === 'off_peak' && items[2].kind === 'supply' && items[2].rateCents === 112 && items[3].kind === 'feed_in' && items[3].amount === -41 && items[5].kind === 'total'; } },
    { id: 'tariffs.parseBill', title: 'Bill import finds retailer, NMI, period, kWh, amount and reconciles totals', test: () => { const b = parseBill('Retailer: Sunny Energy\nNMI: 4103456789\nBilling period: 1 Jan 2026 to 31 Mar 2026\nGeneral usage 1,250.0 kWh @ 32.00 c/kWh $400.00\nSupply charge 90 days @ 110.00 c/day $99.00\nSolar feed-in 300 kWh @ 5.00 c/kWh $15.00 CR\nGST $48.40\nTotal amount due $532.40'); return b.retailer === 'Sunny Energy' && b.nmi === '4103456789' && b.period_start === '2026-01-01' && b.days === 90 && b.kwh === 1250 && b.exportKwh === 300 && b.amount === 532.4 && b.reconciled === true && b.kwhPerDay === 13.89 && b.warnings.length === 0; } },
    { id: 'tariffs.nem12', title: 'NEM12 interval import (200/300 records, two channels, quality flags)', test: () => { const day = (d, v) => `300,${d},${new Array(48).fill(v).join(',')},A,,,20260102000000`; const txt = ['100,NEM12,202601020000,MDP,RETAIL', '200,4103456789,E1,E1,E1,N1,METER1,KWH,30,', day('20260101', 0.25), day('20260102', 0.5), '200,4103456789,B1,B1,B1,N1,METER1,KWH,30,', day('20260101', 0.1), '900'].join('\n'); const r = parseNem12(txt); return r.ok && r.nmi === '4103456789' && r.records === 3 && r.summary.E1.days === 2 && r.summary.E1.totalKwh === 36 && r.summary.B1.totalKwh === 4.8 && r.from === '2026-01-01' && r.to === '2026-01-02' && !parseNem12('300,20260101,1,2').ok; } },
    { id: 'tariffs.profileFromIntervals', title: 'Hourly profile from 30-minute intervals with month/weekend filters', test: () => { const vals = new Array(48).fill(0).map((_, i) => (i >= 36 && i < 44 ? 1 : 0.2)); const ch = { days: [{ date: '2026-01-05', values: vals }, { date: '2026-01-10', values: vals.map((v) => v * 2) }, { date: '2026-06-01', values: vals }] }; const wd = profileFromIntervals(ch, { weekend: false }); const jan = profileFromIntervals(ch, { months: [1] }); return wd.days === 2 && wd.profile[18] === 2 && wd.profile[3] === 0.4 && jan.days === 2 && jan.profile[18] === 3 && jan.dailyKwh > 0; } },
    { id: 'tariffs.reconstruct', title: 'Profile reconstruction from bills alone with seasonal split', test: () => { const r = reconstructProfile({ bills: [{ kwh: 1800, days: 90, period_start: '2026-01-01' }, { kwh: 2200, days: 92, period_start: '2026-07-01' }] }); return r.ok && r.kwhPerDay === 21.98 && r.profile.length === 24 && Math.abs(r.profile.reduce((a, b) => a + b, 0) - 21.98) < 0.1 && r.seasonal[1].season === 'winter' && r.daytimeSharePct + r.eveningSharePct === 100 && !reconstructProfile({ bills: [] }).ok; } },
    { id: 'tariffs.effectivePlan', title: 'Tariff effective-date tracking picks the version in force', test: () => { const v = [tariffPlan({ id: 'a', name: 'Plan', cPerKwh: 28, effectiveFrom: '2025-07-01', effectiveTo: '2026-06-30' }), tariffPlan({ id: 'b', name: 'Plan', cPerKwh: 31, effectiveFrom: '2026-07-01' })]; return effectivePlan(v, '2026-03-01').cPerKwh === 28 && effectivePlan(v, '2026-08-01').cPerKwh === 31 && effectivePlan(v, '2024-01-01') === null; } },
    { id: 'tariffs.rateAt', title: 'Time-of-use, weekend and dynamic rates', test: () => { const tou = tariffPlan({ name: 'ToU', kind: 'tou', windows: [{ name: 'peak', cPerKwh: 45, hours: [14, 15, 16, 17, 18, 19], days: 'weekdays' }, { name: 'shoulder', cPerKwh: 28, hours: [7, 8, 9, 10, 11, 12, 13, 20, 21], days: 'all' }, { name: 'off-peak', cPerKwh: 20, hours: 'rest' }] }); const dyn = tariffPlan({ name: 'Dyn', kind: 'dynamic', cPerKwh: 30, dynamicPrices: ({ hour }) => (hour >= 10 && hour <= 14 ? 5 : hour >= 17 && hour <= 20 ? 60 : 25) }); return rateAt(tou, { hour: 17 }) === 45 && rateAt(tou, { hour: 17, weekend: true }) === 20 && rateAt(tou, { hour: 9 }) === 28 && rateAt(tou, { hour: 2 }) === 20 && rateAt(dyn, { hour: 12 }) === 5 && rateAt(dyn, { hour: 18 }) === 60; } },
    { id: 'tariffs.simulate.flat', title: 'Flat plan simulation: energy + supply − feed-in', test: () => { const p = tariffPlan({ name: 'Flat', cPerKwh: 30, supplyCPerDay: 100, feedInCPerKwh: 5 }); const imp = new Array(24).fill(0.5); const exp = new Array(24).fill(0).map((_, h) => (h >= 9 && h <= 15 ? 1 : 0)); const r = simulateBill(p, { importProfile: imp, exportProfile: exp }); return r.kwhImport === 4380 && r.energy === 1314 && r.supply === 365 && r.kwhExport === 2555 && r.feedInCredit === 127.75 && r.total === 1551.25 && r.effectiveCPerKwh === 30; } },
    { id: 'tariffs.simulate.demand', title: 'Demand charge modelling from monthly peaks with battery peak shaving', test: () => { const p = tariffPlan({ name: 'Demand', kind: 'demand', cPerKwh: 25, supplyCPerDay: 120, demand: { cPerKwPerDay: 30, windowHours: [16, 17, 18, 19, 20] } }); const profile = new Array(24).fill(0.5).map((v, h) => (h === 18 ? 4 : v)); const d = demandPeaks({ profile, batteryKw: 3 }); const base = simulateBill(p, { importProfile: profile, peakKwByMonth: d.peakKwByMonth }); const shaved = simulateBill(p, { importProfile: profile, peakKwByMonth: d.shavedKwByMonth }); return d.peakKw === 4 && d.shavedPeakKw === 1 && base.demandCharge === 438 && shaved.demandCharge === 109.5 && base.total - shaved.total === 328.5; } },
    { id: 'tariffs.simulate.tou', title: 'ToU simulation splits the bill by window and prices weekends off-peak', test: () => { const p = tariffPlan({ name: 'ToU', kind: 'tou', windows: [{ name: 'peak', cPerKwh: 50, hours: [16, 17, 18, 19], days: 'weekdays' }, { name: 'off-peak', cPerKwh: 20, hours: 'rest' }], supplyCPerDay: 100 }); const imp = new Array(24).fill(0).map((_, h) => (h >= 16 && h <= 19 ? 2 : 0.25)); const r = simulateBill(p, { importProfile: imp }); return r.byWindow.peak > r.byWindow['off-peak'] && r.energy > 1500 && r.energy < 1650 && r.effectiveCPerKwh > 30; } },
    { id: 'tariffs.comparePlans', title: 'Retailer plan comparison ranks plans on the same usage with savings vs current', test: () => { const imp = new Array(24).fill(0).map((_, h) => (h >= 17 && h <= 21 ? 1.5 : 0.4)); const plans = [tariffPlan({ id: 'flat', name: 'Flat 32', retailer: 'A', cPerKwh: 32, supplyCPerDay: 100 }), tariffPlan({ id: 'tou', name: 'ToU', retailer: 'B', kind: 'tou', windows: [{ name: 'peak', cPerKwh: 55, hours: [15, 16, 17, 18, 19, 20], days: 'weekdays' }, { name: 'off-peak', cPerKwh: 22, hours: 'rest' }], supplyCPerDay: 110 }), tariffPlan({ id: 'cheap', name: 'Flat 28', retailer: 'C', cPerKwh: 28, supplyCPerDay: 95, discountPct: 5 })]; const r = comparePlans(plans, { importProfile: imp }, { currentPlanId: 'flat' }); return r.best.id === 'cheap' && r.ranked[0].savingVsCurrent > 0 && r.current.id === 'flat' && r.ranked.length === 3 && r.ranked.find((x) => x.id === 'flat').savingVsCurrent === 0; } },
    { id: 'tariffs.planFromRegister', title: 'Tariff register rows become plans', test: () => { const p = planFromRegister({ name: 'Reg ToU', kind: 'time-of-use', peak_c_kwh: 44, offpeak_c_kwh: 21, feed_in_c_kwh: 6, effective: '2026-07-01' }); return p.kind === 'tou' && rateAt(p, { hour: 17 }) === 44 && rateAt(p, { hour: 3 }) === 21 && p.feedInCPerKwh === 6 && p.effectiveFrom === '2026-07-01'; } }
];
