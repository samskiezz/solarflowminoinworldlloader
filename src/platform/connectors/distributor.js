/**
 * Network distributor connector (839): connection applications (solar/battery
 * pre-approval) through a distributor's REST portal when one is configured,
 * with a CSV fallback that produces the bulk-upload row the portals accept.
 * Validates the application against AS/NZS 4777 inverter limits per phase.
 */
'use strict';

const { defineConnector, expectOk } = require('./base');
const { toCsv } = require('../csv');

const COLUMNS = ['reference', 'nmi', 'customer_name', 'site_address', 'postcode', 'phases', 'inverter_make', 'inverter_model', 'inverter_kva', 'inverter_count', 'pv_kw', 'battery_kwh', 'battery_kw', 'export_limit_kw', 'installer_accreditation', 'requested_date'];
const PHASE_LIMIT_KVA = { 1: 10, 2: 20, 3: 30 }; // typical DNSP basic-connection ceilings (per-distributor overrides via creds.limits)

function validate(app, limits = PHASE_LIMIT_KVA) {
    const errors = [];
    if (!/^\d{10,11}$/.test(String(app.nmi || ''))) errors.push({ field: 'nmi', message: 'NMI must be 10 or 11 digits' });
    if (!app.customerName) errors.push({ field: 'customerName', message: 'Customer name is required' });
    if (!app.siteAddress) errors.push({ field: 'siteAddress', message: 'Site address is required' });
    if (![1, 2, 3].includes(Number(app.phases))) errors.push({ field: 'phases', message: 'Phases must be 1, 2 or 3' });
    const kva = Number(app.inverterKva) * (Number(app.inverterCount) || 1);
    if (!(kva > 0)) errors.push({ field: 'inverterKva', message: 'Inverter capacity is required' });
    const limit = limits[Number(app.phases)];
    if (limit && kva > limit && (app.exportLimitKw == null || Number(app.exportLimitKw) > 5 * Number(app.phases))) errors.push({ field: 'inverterKva', message: `${kva} kVA exceeds the ${limit} kVA basic-connection limit for ${app.phases}-phase without an export limit of ${5 * Number(app.phases)} kW or less` });
    if (!app.installerAccreditation) errors.push({ field: 'installerAccreditation', message: 'Installer accreditation number is required' });
    return errors;
}

const row = (app) => ({ reference: app.reference || '', nmi: app.nmi, customer_name: app.customerName, site_address: app.siteAddress, postcode: app.postcode || '', phases: app.phases, inverter_make: app.inverterMake || '', inverter_model: app.inverterModel || '', inverter_kva: app.inverterKva, inverter_count: app.inverterCount || 1, pv_kw: app.pvKw || '', battery_kwh: app.batteryKwh || '', battery_kw: app.batteryKw || '', export_limit_kw: app.exportLimitKw ?? '', installer_accreditation: app.installerAccreditation, requested_date: app.requestedDate || '' });

module.exports = defineConnector({
    id: 'dnsp', kind: 'distributor', name: 'Network distributor connection applications', docs: null,
    credentials: [{ key: 'baseUrl', label: 'Distributor API base URL', required: false }, { key: 'apiKey', label: 'API key', secret: true, required: false }, { key: 'distributor', label: 'Distributor name (for CSV fallback)', required: false }],
    capabilities: [
        { id: 'applications:write', access: 'write', data: ['NMI', 'customer name', 'site address', 'inverter and battery specs', 'installer accreditation'], description: 'Submit solar/battery connection applications.' },
        { id: 'applications:read', access: 'read', data: ['application status'], description: 'Track approval status.' }
    ],
    async test(ctx) {
        if (!ctx.creds.baseUrl || !ctx.creds.apiKey) return { mode: 'csv', distributor: ctx.creds.distributor || 'unspecified', note: 'No portal API configured; applications are produced as CSV for manual upload.' };
        const json = expectOk(await ctx.http(`${ctx.creds.baseUrl.replace(/\/$/, '')}/status`, { headers: { accept: 'application/json', 'x-api-key': ctx.creds.apiKey } }), 'Distributor API probe');
        return { mode: 'api', status: json };
    },
    methods: {
        validate(ctx, app) { return validate(app, ctx.creds.limits || PHASE_LIMIT_KVA); },
        /** Submit through the API when configured; otherwise return a CSV row set (`mode: 'csv'`). */
        async submit(ctx, app) {
            const errors = validate(app, ctx.creds.limits || PHASE_LIMIT_KVA);
            if (errors.length) { const e = new Error('Connection application is invalid'); e.code = 'invalid_application'; e.details = errors; throw e; }
            if (ctx.creds.baseUrl && ctx.creds.apiKey) { const json = expectOk(await ctx.http(`${ctx.creds.baseUrl.replace(/\/$/, '')}/applications`, { method: 'POST', headers: { accept: 'application/json', 'x-api-key': ctx.creds.apiKey }, body: row(app) }), 'Distributor submit'); return { mode: 'api', applicationId: json.applicationId || json.id || null, status: json.status || 'submitted' }; }
            return { mode: 'csv', filename: `connection-application-${app.nmi}.csv`, csv: toCsv([row(app)], COLUMNS), columns: COLUMNS };
        },
        async status(ctx, applicationId) { if (!(ctx.creds.baseUrl && ctx.creds.apiKey)) { const e = new Error('Status tracking needs the portal API'); e.code = 'csv_mode'; throw e; } const json = expectOk(await ctx.http(`${ctx.creds.baseUrl.replace(/\/$/, '')}/applications/${encodeURIComponent(applicationId)}`, { headers: { accept: 'application/json', 'x-api-key': ctx.creds.apiKey } }), 'Distributor status'); return { applicationId, status: json.status, updatedAt: json.updatedAt || null, conditions: json.conditions || [] }; }
    }
});
module.exports.validate = validate;
module.exports.COLUMNS = COLUMNS;
