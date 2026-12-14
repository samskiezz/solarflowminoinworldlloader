/**
 * Accounting connector (830): Xero, via an OAuth2 "custom connection"
 * (client credentials). Reuses the business Xero adapter for the full pull
 * and adds the connector interface (test/health) plus invoice and contact
 * reads and invoice creation.
 */
'use strict';

const xero = require('../../business/adapters/xero');
const { defineConnector, asFetch, expectOk, form, basic } = require('./base');

const TOKEN_URL = 'https://identity.xero.com/connect/token';
const API = 'https://api.xero.com/api.xro/2.0';
const SCOPE = 'accounting.reports.read accounting.transactions.read accounting.contacts.read accounting.settings.read accounting.transactions';

async function bearer(ctx) {
    if (ctx.state.token && ctx.state.tokenExpiresAt > ctx.now() + 30000) return ctx.state.token;
    const res = await ctx.http(TOKEN_URL, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', authorization: basic(ctx.creds.clientId, ctx.creds.clientSecret) }, body: form({ grant_type: 'client_credentials', scope: ctx.creds.scope || SCOPE }) });
    const json = expectOk(res, 'Xero token request');
    ctx.state.token = json.access_token; ctx.state.tokenExpiresAt = ctx.now() + (Number(json.expires_in) || 1800) * 1000;
    return ctx.state.token;
}

async function get(ctx, path, query = null) {
    const token = await bearer(ctx);
    const res = await ctx.http(`${API}/${path}${query ? `?${form(query)}` : ''}`, { headers: { accept: 'application/json', authorization: `Bearer ${token}`, ...(ctx.creds.tenantId ? { 'xero-tenant-id': ctx.creds.tenantId } : {}) } });
    return expectOk(res, `Xero GET ${path}`);
}

module.exports = defineConnector({
    id: 'xero', kind: 'accounting', name: 'Xero', docs: 'https://developer.xero.com/documentation/api/accounting/overview',
    credentials: [{ key: 'clientId', label: 'Client id' }, { key: 'clientSecret', label: 'Client secret', secret: true }, { key: 'tenantId', label: 'Tenant id', required: false }],
    capabilities: [
        { id: 'organisation:read', access: 'read', data: ['organisation name', 'base currency'], description: 'Read the connected organisation.' },
        { id: 'invoices:read', access: 'read', data: ['invoices', 'amounts due', 'customer names'], description: 'List sales invoices and bills.' },
        { id: 'invoices:write', access: 'write', data: ['invoices'], description: 'Create draft sales invoices for completed jobs.' },
        { id: 'contacts:read', access: 'read', data: ['contact names', 'emails'], description: 'Match customers to Xero contacts.' },
        { id: 'reports:read', access: 'read', data: ['profit and loss', 'balance sheet'], description: 'Business health reports.' }
    ],
    async test(ctx) { const org = await get(ctx, 'Organisation'); const o = org.Organisations && org.Organisations[0]; return { organisation: o ? { id: o.OrganisationID, name: o.Name, currency: o.BaseCurrency } : null }; },
    async health(ctx) { await get(ctx, 'Organisation'); return null; },
    methods: {
        async listInvoices(ctx, { status = null, page = 1 } = {}) { const q = { page }; if (status) q.where = `Status=="${status}"`; const res = await get(ctx, 'Invoices', q); return (res.Invoices || []).map((i) => ({ id: i.InvoiceID, number: i.InvoiceNumber, contact: i.Contact && i.Contact.Name, status: i.Status, total: Number(i.Total) || 0, due: Number(i.AmountDue) || 0, date: xero.xeroDate(i.DateString || i.Date).toISOString().slice(0, 10) })); },
        async listContacts(ctx, { search = null } = {}) { const res = await get(ctx, 'Contacts', search ? { where: `Name.Contains("${String(search).replace(/"/g, '')}")` } : null); return (res.Contacts || []).map((c) => ({ id: c.ContactID, name: c.Name, email: c.EmailAddress || null })); },
        async createInvoice(ctx, { contactName, lineItems, reference = null, dueDate = null }) {
            const token = await bearer(ctx);
            const body = { Type: 'ACCREC', Contact: { Name: contactName }, Reference: reference, DueDate: dueDate, Status: 'DRAFT', LineItems: lineItems.map((l) => ({ Description: l.description, Quantity: l.quantity, UnitAmount: l.unitAmount, AccountCode: l.accountCode || '200' })) };
            const res = await ctx.http(`${API}/Invoices`, { method: 'POST', headers: { accept: 'application/json', authorization: `Bearer ${token}`, ...(ctx.creds.tenantId ? { 'xero-tenant-id': ctx.creds.tenantId } : {}) }, body: { Invoices: [body] } });
            const json = expectOk(res, 'Xero create invoice'); const inv = json.Invoices && json.Invoices[0];
            return inv ? { id: inv.InvoiceID, number: inv.InvoiceNumber, status: inv.Status, total: Number(inv.Total) || 0 } : null;
        },
        /** Full business pull through the existing adapter (reports, AR/AP, unreconciled). */
        pull(ctx, opts = {}) { return xero.pull({ clientId: ctx.creds.clientId, clientSecret: ctx.creds.clientSecret, tenantId: ctx.creds.tenantId, months: opts.months || 12 }, { fetchFn: asFetch(ctx.http), now: opts.now || new Date(ctx.now()) }); }
    }
});
