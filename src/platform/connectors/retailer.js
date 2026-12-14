/**
 * Electricity retailer connector (838): Consumer Data Right (CDR) energy
 * "generic plans" endpoints (`/cds-au/v1/energy/plans`), which every
 * Australian retailer publishes without authentication. Tariffs are
 * normalised to a flat shape the pricing engine can consume.
 */
'use strict';

const { defineConnector, expectOk } = require('./base');

const base = (ctx) => ctx.creds.baseUrl.replace(/\/$/, '');
const headers = (ctx) => ({ accept: 'application/json', 'x-v': String(ctx.creds.version || 1) });
/** CDR prices are dollars as strings; cents are rounded to 4 decimals to avoid float noise. */
const cents = (dollars) => Math.round(Number(dollars) * 1e6) / 1e4;

/** Flatten a CDR plan detail into { supplyChargeCentsPerDay, rates: [{ name, centsPerKwh, times? }], feedIn: [{ name, centsPerKwh }] }. */
function normaliseTariff(detail) {
    const contract = (detail.electricityContract) || (detail.electricity && detail.electricity.contract) || {};
    const out = { planId: detail.planId, brand: detail.brandName || detail.brand || null, displayName: detail.displayName || null, fuelType: detail.fuelType || 'ELECTRICITY', pricingModel: contract.pricingModel || null, supplyChargeCentsPerDay: null, rates: [], controlledLoad: [], feedIn: [], demand: [] };
    for (const t of contract.tariffPeriod || []) {
        if (t.dailySupplyCharges != null && out.supplyChargeCentsPerDay == null) out.supplyChargeCentsPerDay = cents(t.dailySupplyCharges);
        for (const r of (t.singleRate && t.singleRate.rates) || []) out.rates.push({ name: t.singleRate.displayName || 'Single rate', centsPerKwh: cents(r.unitPrice), volume: r.volume || null, period: t.displayName || null });
        for (const tou of t.timeOfUseRates || []) for (const r of tou.rates || []) out.rates.push({ name: tou.displayName || tou.type, type: tou.type || null, centsPerKwh: cents(r.unitPrice), volume: r.volume || null, times: (tou.timeOfUse || []).map((x) => ({ days: x.days, start: x.startTime, end: x.endTime })), period: t.displayName || null });
        for (const d of t.demandCharges || []) out.demand.push({ name: d.displayName, dollarsPerKwPerDay: Number(d.amount), start: d.startTime, end: d.endTime, days: d.days });
    }
    for (const cl of contract.controlledLoad || []) for (const r of (cl.singleRate && cl.singleRate.rates) || []) out.controlledLoad.push({ name: cl.displayName, centsPerKwh: cents(r.unitPrice), supplyChargeCentsPerDay: cl.singleRate.dailySupplyCharge != null ? cents(cl.singleRate.dailySupplyCharge) : null });
    for (const f of contract.solarFeedInTariff || []) { const rate = (f.singleTariff && f.singleTariff.rates && f.singleTariff.rates[0]) || (f.singleTariff && { unitPrice: f.singleTariff.amount }) || null; out.feedIn.push({ name: f.displayName, scheme: f.scheme || null, type: f.payerType || null, centsPerKwh: rate ? cents(rate.unitPrice) : null, timeVarying: (f.timeVaryingTariffs || []).map((t) => ({ type: t.type, centsPerKwh: cents(t.amount) })) }); }
    return out;
}

module.exports = defineConnector({
    id: 'cdr-energy', kind: 'retailer', name: 'Electricity retailer (CDR energy plans)', docs: 'https://consumerdatastandardsaustralia.github.io/standards/#cdr-energy-api_get-generic-plans',
    credentials: [{ key: 'baseUrl', label: 'Retailer CDR base URL (e.g. https://cdr.energymadeeasy.gov.au/<brand>)' }, { key: 'version', label: 'x-v API version', required: false }],
    capabilities: [
        { id: 'plans:read', access: 'read', data: ['public plan catalogue'], description: 'List the retailer’s published plans for a postcode/fuel type.' },
        { id: 'tariffs:read', access: 'read', data: ['public tariff rates'], description: 'Read plan detail (supply, usage, feed-in, demand charges) for bill modelling.' }
    ],
    async test(ctx) { const json = expectOk(await ctx.http(`${base(ctx)}/cds-au/v1/energy/plans?page-size=1`, { headers: headers(ctx) }), 'CDR plans probe'); return { plans: (json.data && json.data.plans && json.data.plans.length) || 0, totalRecords: (json.meta && json.meta.totalRecords) || null }; },
    methods: {
        async listPlans(ctx, { fuelType = 'ELECTRICITY', type = 'ALL', postcode = null, page = 1, pageSize = 100 } = {}) {
            const q = new URLSearchParams({ 'fuel-type': fuelType, type, page: String(page), 'page-size': String(pageSize) }); if (postcode) q.set('postcode', String(postcode));
            const json = expectOk(await ctx.http(`${base(ctx)}/cds-au/v1/energy/plans?${q}`, { headers: headers(ctx) }), 'CDR list plans');
            return { plans: ((json.data && json.data.plans) || []).map((p) => ({ planId: p.planId, brand: p.brandName || p.brand, displayName: p.displayName, fuelType: p.fuelType, type: p.type, customerType: p.customerType, effectiveFrom: p.effectiveFrom || null, distributors: (p.geography && p.geography.distributors) || [] })), totalRecords: (json.meta && json.meta.totalRecords) || null, totalPages: (json.meta && json.meta.totalPages) || null };
        },
        async planDetail(ctx, planId) { const json = expectOk(await ctx.http(`${base(ctx)}/cds-au/v1/energy/plans/${encodeURIComponent(planId)}`, { headers: headers(ctx) }), 'CDR plan detail'); return normaliseTariff(json.data || json); }
    }
});
module.exports.normaliseTariff = normaliseTariff;
