/**
 * Weather connector (837): Open-Meteo (no credentials; an optional API key
 * routes to the commercial endpoint). Forecast and historical irradiance for
 * yield estimates.
 */
'use strict';

const { defineConnector, expectOk } = require('./base');

const base = (ctx) => (ctx.creds.baseUrl || (ctx.creds.apiKey ? 'https://customer-api.open-meteo.com/v1' : 'https://api.open-meteo.com/v1')).replace(/\/$/, '');
const archive = (ctx) => (ctx.creds.archiveUrl || (ctx.creds.apiKey ? 'https://customer-archive-api.open-meteo.com/v1' : 'https://archive-api.open-meteo.com/v1')).replace(/\/$/, '');
const withKey = (ctx, q) => { if (ctx.creds.apiKey) q.set('apikey', ctx.creds.apiKey); return q; };

function series(json, key) { const t = (json.hourly && json.hourly.time) || []; const v = (json.hourly && json.hourly[key]) || []; return t.map((time, i) => ({ time, value: v[i] == null ? null : Number(v[i]) })); }

module.exports = defineConnector({
    id: 'openmeteo', kind: 'weather', name: 'Open-Meteo', docs: 'https://open-meteo.com/en/docs',
    credentials: [{ key: 'apiKey', label: 'API key (commercial plan only)', secret: true, required: false }, { key: 'baseUrl', label: 'Forecast base URL', required: false }, { key: 'archiveUrl', label: 'Archive base URL', required: false }],
    capabilities: [
        { id: 'forecast:read', access: 'read', data: ['site latitude/longitude'], description: 'Hourly temperature, cloud cover and irradiance forecast for a site.' },
        { id: 'history:read', access: 'read', data: ['site latitude/longitude'], description: 'Historical irradiance to calibrate yield models.' }
    ],
    async test(ctx) { const q = withKey(ctx, new URLSearchParams({ latitude: '-33.87', longitude: '151.21', current: 'temperature_2m', timezone: 'auto' })); const json = expectOk(await ctx.http(`${base(ctx)}/forecast?${q}`, {}), 'Open-Meteo probe'); return { current: json.current || null, timezone: json.timezone || null }; },
    methods: {
        async forecast(ctx, { lat, lon, days = 7, timezone = 'Australia/Sydney' }) {
            const q = withKey(ctx, new URLSearchParams({ latitude: String(lat), longitude: String(lon), hourly: 'temperature_2m,cloud_cover,shortwave_radiation,direct_normal_irradiance,diffuse_radiation', forecast_days: String(Math.max(1, Math.min(16, days))), timezone }));
            const json = expectOk(await ctx.http(`${base(ctx)}/forecast?${q}`, {}), 'Open-Meteo forecast');
            const ghi = series(json, 'shortwave_radiation');
            const daily = {}; for (const p of ghi) { const d = p.time.slice(0, 10); daily[d] = (daily[d] || 0) + (p.value || 0) / 1000; } // W/m² hourly → kWh/m²/day
            return { lat, lon, timezone: json.timezone || timezone, hourly: { temperature: series(json, 'temperature_2m'), cloudCover: series(json, 'cloud_cover'), ghi, dni: series(json, 'direct_normal_irradiance'), dhi: series(json, 'diffuse_radiation') }, dailyInsolationKwhM2: daily };
        },
        async history(ctx, { lat, lon, start, end, timezone = 'Australia/Sydney' }) {
            const q = withKey(ctx, new URLSearchParams({ latitude: String(lat), longitude: String(lon), start_date: start, end_date: end, hourly: 'shortwave_radiation,temperature_2m', timezone }));
            const json = expectOk(await ctx.http(`${archive(ctx)}/archive?${q}`, {}), 'Open-Meteo archive');
            const ghi = series(json, 'shortwave_radiation'); const daily = {}; for (const p of ghi) { const d = p.time.slice(0, 10); daily[d] = (daily[d] || 0) + (p.value || 0) / 1000; }
            return { lat, lon, start, end, hourly: { ghi, temperature: series(json, 'temperature_2m') }, dailyInsolationKwhM2: daily };
        }
    }
});
