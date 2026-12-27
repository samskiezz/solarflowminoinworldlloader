/**
 * GIS connector (836): ArcGIS REST feature-layer queries (public layers or
 * a token), used for parcel/boundary/zoning lookups around a site.
 */
'use strict';

const { defineConnector, expectOk } = require('./base');

const layer = (ctx) => ctx.creds.serviceUrl.replace(/\/$/, '');
const withToken = (ctx, q) => { if (ctx.creds.token) q.set('token', ctx.creds.token); return q; };

function arcgisError(json, what) { if (json && json.error) { const e = new Error(`${what} failed: ${json.error.message || json.error.code}`); e.code = json.error.code === 498 || json.error.code === 499 ? 'unauthorized' : 'arcgis_error'; e.details = json.error; throw e; } return json; }

module.exports = defineConnector({
    id: 'arcgis', kind: 'gis', name: 'ArcGIS feature service', docs: 'https://developers.arcgis.com/rest/services-reference/enterprise/query-feature-service-layer/',
    credentials: [{ key: 'serviceUrl', label: 'Feature layer URL (…/FeatureServer/0)' }, { key: 'token', label: 'Access token', secret: true, required: false }],
    capabilities: [
        { id: 'features:read', access: 'read', data: ['parcel geometry', 'layer attributes'], description: 'Query features near a site (parcels, easements, flood zones).' },
        { id: 'layer:read', access: 'read', data: ['layer metadata'], description: 'Read the layer schema to map attributes.' }
    ],
    async test(ctx) { const json = arcgisError(expectOk(await ctx.http(`${layer(ctx)}?${withToken(ctx, new URLSearchParams({ f: 'json' }))}`, {}), 'ArcGIS layer probe'), 'ArcGIS layer probe'); return { layer: { name: json.name, geometryType: json.geometryType, fields: (json.fields || []).length } }; },
    methods: {
        /** Query by SQL where-clause and/or a point with a search distance (metres). */
        async query(ctx, { where = '1=1', outFields = ['*'], point = null, distanceM = 0, limit = 100, returnGeometry = true } = {}) {
            const q = new URLSearchParams({ f: 'json', where, outFields: outFields.join(','), resultRecordCount: String(limit), returnGeometry: String(returnGeometry), outSR: '4326' });
            if (point) { q.set('geometry', JSON.stringify({ x: point.lon, y: point.lat, spatialReference: { wkid: 4326 } })); q.set('geometryType', 'esriGeometryPoint'); q.set('inSR', '4326'); q.set('spatialRel', 'esriSpatialRelIntersects'); if (distanceM) { q.set('distance', String(distanceM)); q.set('units', 'esriSRUnit_Meter'); } }
            const json = arcgisError(expectOk(await ctx.http(`${layer(ctx)}/query?${withToken(ctx, q)}`, {}), 'ArcGIS query'), 'ArcGIS query');
            return { count: (json.features || []).length, exceededLimit: Boolean(json.exceededTransferLimit), fields: (json.fields || []).map((f) => f.name), features: (json.features || []).map((f) => ({ attributes: f.attributes, geometry: f.geometry || null })) };
        },
        async fields(ctx) { const json = arcgisError(expectOk(await ctx.http(`${layer(ctx)}?${withToken(ctx, new URLSearchParams({ f: 'json' }))}`, {}), 'ArcGIS layer'), 'ArcGIS layer'); return (json.fields || []).map((f) => ({ name: f.name, type: f.type, alias: f.alias })); }
    }
});
