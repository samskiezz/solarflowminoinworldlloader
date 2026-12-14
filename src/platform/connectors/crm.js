/**
 * CRM connector (831): HubSpot-style REST (private-app bearer token) with
 * contacts, deals and a search; the v3 CRM object endpoints are used as-is.
 */
'use strict';

const { defineConnector, expectOk } = require('./base');

const headers = (ctx) => ({ accept: 'application/json', authorization: `Bearer ${ctx.creds.accessToken}` });
const base = (ctx) => (ctx.creds.baseUrl || 'https://api.hubapi.com').replace(/\/$/, '');
const mapContact = (c) => ({ id: c.id, email: c.properties?.email || null, firstName: c.properties?.firstname || null, lastName: c.properties?.lastname || null, phone: c.properties?.phone || null, updatedAt: c.updatedAt || null });

async function searchContacts(ctx, { email }) {
    const json = expectOk(await ctx.http(`${base(ctx)}/crm/v3/objects/contacts/search`, { method: 'POST', headers: headers(ctx), body: { filterGroups: [{ filters: [{ propertyName: 'email', operator: 'EQ', value: email }] }], properties: ['email', 'firstname', 'lastname', 'phone'] } }), 'HubSpot search contacts');
    return (json.results || []).map(mapContact);
}

module.exports = defineConnector({
    id: 'hubspot', kind: 'crm', name: 'HubSpot CRM', docs: 'https://developers.hubspot.com/docs/api/crm/contacts',
    credentials: [{ key: 'accessToken', label: 'Private app access token', secret: true }, { key: 'baseUrl', label: 'API base URL', required: false }],
    capabilities: [
        { id: 'contacts:read', access: 'read', data: ['names', 'emails', 'phone numbers'], description: 'Read and search contacts.' },
        { id: 'contacts:write', access: 'write', data: ['contacts'], description: 'Create or update contacts from leads and customers.' },
        { id: 'deals:read', access: 'read', data: ['deal names', 'amounts', 'stages'], description: 'Read the sales pipeline.' },
        { id: 'deals:write', access: 'write', data: ['deals'], description: 'Create deals for proposals and move stages.' }
    ],
    async test(ctx) { const res = await ctx.http(`${base(ctx)}/crm/v3/objects/contacts?limit=1`, { headers: headers(ctx) }); const json = expectOk(res, 'HubSpot contacts probe'); return { contacts: Array.isArray(json.results) ? json.results.length : 0 }; },
    methods: {
        async listContacts(ctx, { limit = 100, after = null, properties = ['email', 'firstname', 'lastname', 'phone'] } = {}) { const q = new URLSearchParams({ limit: String(limit), properties: properties.join(',') }); if (after) q.set('after', after); const json = expectOk(await ctx.http(`${base(ctx)}/crm/v3/objects/contacts?${q}`, { headers: headers(ctx) }), 'HubSpot list contacts'); return { contacts: (json.results || []).map(mapContact), after: json.paging?.next?.after || null }; },
        searchContacts,
        async upsertContact(ctx, { email, firstName, lastName, phone }) {
            const [existing] = await searchContacts(ctx, { email });
            const properties = { email, firstname: firstName, lastname: lastName, phone };
            if (existing) return mapContact(expectOk(await ctx.http(`${base(ctx)}/crm/v3/objects/contacts/${existing.id}`, { method: 'PATCH', headers: headers(ctx), body: { properties } }), 'HubSpot update contact'));
            return mapContact(expectOk(await ctx.http(`${base(ctx)}/crm/v3/objects/contacts`, { method: 'POST', headers: headers(ctx), body: { properties } }), 'HubSpot create contact'));
        },
        async listDeals(ctx, { limit = 100 } = {}) { const json = expectOk(await ctx.http(`${base(ctx)}/crm/v3/objects/deals?limit=${limit}&properties=dealname,amount,dealstage,closedate`, { headers: headers(ctx) }), 'HubSpot list deals'); return (json.results || []).map((d) => ({ id: d.id, name: d.properties?.dealname, amount: Number(d.properties?.amount) || 0, stage: d.properties?.dealstage, closeDate: d.properties?.closedate || null })); },
        async createDeal(ctx, { name, amount, stage = 'appointmentscheduled', contactId = null }) { const body = { properties: { dealname: name, amount: String(amount), dealstage: stage } }; if (contactId) body.associations = [{ to: { id: contactId }, types: [{ associationCategory: 'HUBSPOT_DEFINED', associationTypeId: 3 }] }]; const d = expectOk(await ctx.http(`${base(ctx)}/crm/v3/objects/deals`, { method: 'POST', headers: headers(ctx), body }), 'HubSpot create deal'); return { id: d.id, name: d.properties?.dealname, stage: d.properties?.dealstage }; }
    }
});
