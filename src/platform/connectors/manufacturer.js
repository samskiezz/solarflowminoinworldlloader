/**
 * Manufacturer portal connector (840): Fronius Solar.web Query API
 * (AccessKeyId/AccessKeyValue headers): PV systems, live flow data and
 * historical energy channels. SMA-style portals share the shape (system list
 * + per-system channels) and can be selected with `vendor: 'sma'`, which
 * maps onto the Sunny Portal-style `plants` endpoints under the same methods.
 */
'use strict';

const { defineConnector, expectOk } = require('./base');

const VENDORS = {
    fronius: { base: 'https://api.solarweb.com/swqapi', headers: (c) => ({ accept: 'application/json', AccessKeyId: c.accessKeyId, AccessKeyValue: c.accessKeyValue }), systems: '/pvsystems', system: (id) => `/pvsystems/${encodeURIComponent(id)}`, flow: (id) => `/pvsystems/${encodeURIComponent(id)}/flowdata`, history: (id, q) => `/pvsystems/${encodeURIComponent(id)}/histdata?${q}` },
    sma: { base: 'https://monitoring.smaapis.de/v1', headers: (c) => ({ accept: 'application/json', authorization: `Bearer ${c.accessKeyValue}` }), systems: '/plants', system: (id) => `/plants/${encodeURIComponent(id)}`, flow: (id) => `/plants/${encodeURIComponent(id)}/measurements/sets/EnergyAndPowerPv/Recent`, history: (id, q) => `/plants/${encodeURIComponent(id)}/measurements/sets/EnergyAndPowerPv/Day?${q}` }
};
const vendor = (ctx) => VENDORS[ctx.creds.vendor || 'fronius'] || VENDORS.fronius;
const base = (ctx) => (ctx.creds.baseUrl || vendor(ctx).base).replace(/\/$/, '');
const get = async (ctx, path, what) => expectOk(await ctx.http(`${base(ctx)}${path}`, { headers: vendor(ctx).headers(ctx.creds) }), what);

function mapSystem(s) { return { id: s.pvSystemId || s.plantId || s.id, name: s.name, peakPowerKw: s.peakPower != null ? Number(s.peakPower) / 1000 : null, installedAt: s.installationDate || null, timezone: s.timeZone || null, address: s.address ? [s.address.street, s.address.city, s.address.zipCode].filter(Boolean).join(', ') : null }; }
const channel = (list, name) => { const c = (list || []).find((x) => x.channelName === name); return c ? Number(c.value) : null; };

module.exports = defineConnector({
    id: 'solarweb', kind: 'manufacturer', name: 'Manufacturer portal (Fronius Solar.web / SMA)', docs: 'https://www.solarweb.com/',
    credentials: [{ key: 'accessKeyId', label: 'Access key id' }, { key: 'accessKeyValue', label: 'Access key value', secret: true }, { key: 'vendor', label: 'Vendor (fronius|sma)', required: false }, { key: 'baseUrl', label: 'Base URL override', required: false }],
    capabilities: [
        { id: 'systems:read', access: 'read', data: ['system names', 'peak power', 'site addresses'], description: 'List monitored PV systems.' },
        { id: 'flow:read', access: 'read', data: ['live power flows'], description: 'Live production, consumption, grid and battery power.' },
        { id: 'history:read', access: 'read', data: ['energy history'], description: 'Daily/hourly energy for performance-ratio checks.' }
    ],
    async test(ctx) { const json = await get(ctx, `${vendor(ctx).systems}?limit=1`, 'Portal systems probe'); const list = json.pvSystems || json.plants || json.items || []; return { vendor: ctx.creds.vendor || 'fronius', systems: Array.isArray(list) ? list.length : 0, total: json.totalCount ?? json.total ?? null }; },
    methods: {
        async listSystems(ctx, { limit = 100, offset = 0 } = {}) { const json = await get(ctx, `${vendor(ctx).systems}?limit=${limit}&offset=${offset}`, 'Portal list systems'); return (json.pvSystems || json.plants || json.items || []).map(mapSystem); },
        async getSystem(ctx, id) { return mapSystem(await get(ctx, vendor(ctx).system(id), 'Portal get system')); },
        async liveFlow(ctx, id) { const json = await get(ctx, vendor(ctx).flow(id), 'Portal flow data'); const ch = json.data ? json.data.channels : json.channels || json.set || []; return { systemId: id, at: (json.data && json.data.logDateTime) || json.logDateTime || null, online: json.status ? json.status.isOnline !== false : true, powerW: { pv: channel(ch, 'PowerPV') ?? channel(ch, 'pvGeneration'), load: channel(ch, 'PowerLoad'), grid: channel(ch, 'PowerGrid'), battery: channel(ch, 'PowerBattery'), feedIn: channel(ch, 'PowerFeedIn') }, batterySoc: channel(ch, 'StateOfCharge') }; },
        async history(ctx, { id, from, to, channels = ['EnergyProductionTotal', 'EnergyFeedIn', 'EnergyPurchased'] }) { const q = new URLSearchParams({ from, to, channel: channels.join(',') }); const json = await get(ctx, vendor(ctx).history(id, q), 'Portal history'); return { systemId: id, from, to, points: (json.data || json.set || []).map((d) => ({ at: d.logDateTime || d.time, values: Object.fromEntries((d.channels || []).map((c) => [c.channelName, Number(c.value)])), ...(d.pvGeneration != null ? { values: { EnergyProductionTotal: Number(d.pvGeneration) } } : {}) })) }; }
    }
});
module.exports.VENDORS = VENDORS;
