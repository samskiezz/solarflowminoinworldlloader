/**
 * Customer support connector (833): Zendesk-style ticket API
 * (subdomain + email/API token basic auth).
 */
'use strict';

const { defineConnector, expectOk, basic } = require('./base');

const base = (ctx) => (ctx.creds.baseUrl || `https://${ctx.creds.subdomain}.zendesk.com`).replace(/\/$/, '');
const headers = (ctx) => ({ accept: 'application/json', authorization: basic(`${ctx.creds.email}/token`, ctx.creds.apiToken) });
const mapTicket = (t) => ({ id: t.id, subject: t.subject, status: t.status, priority: t.priority || null, requesterId: t.requester_id || null, createdAt: t.created_at, updatedAt: t.updated_at, tags: t.tags || [] });

module.exports = defineConnector({
    id: 'zendesk', kind: 'support', name: 'Zendesk Support', docs: 'https://developer.zendesk.com/api-reference/ticketing/tickets/tickets/',
    credentials: [{ key: 'subdomain', label: 'Zendesk subdomain' }, { key: 'email', label: 'Agent email' }, { key: 'apiToken', label: 'API token', secret: true }, { key: 'baseUrl', label: 'Base URL override', required: false }],
    capabilities: [
        { id: 'tickets:read', access: 'read', data: ['ticket subjects', 'statuses', 'requester ids'], description: 'Read support tickets for customers and sites.' },
        { id: 'tickets:write', access: 'write', data: ['tickets', 'comments'], description: 'Open tickets from monitoring alerts and add updates.' },
        { id: 'users:read', access: 'read', data: ['agent name', 'agent email'], description: 'Identify the connected agent.' }
    ],
    async test(ctx) { const json = expectOk(await ctx.http(`${base(ctx)}/api/v2/users/me.json`, { headers: headers(ctx) }), 'Zendesk identity probe'); if (!json.user || !json.user.id) { const e = new Error('Zendesk did not identify the agent (anonymous user)'); e.code = 'unauthorized'; throw e; } return { agent: { id: json.user.id, name: json.user.name, role: json.user.role } }; },
    methods: {
        async listTickets(ctx, { status = null, perPage = 100 } = {}) { const q = status ? `/api/v2/search.json?query=${encodeURIComponent(`type:ticket status:${status}`)}&per_page=${perPage}` : `/api/v2/tickets.json?per_page=${perPage}`; const json = expectOk(await ctx.http(`${base(ctx)}${q}`, { headers: headers(ctx) }), 'Zendesk list tickets'); return (json.tickets || json.results || []).map(mapTicket); },
        async getTicket(ctx, id) { return mapTicket(expectOk(await ctx.http(`${base(ctx)}/api/v2/tickets/${encodeURIComponent(id)}.json`, { headers: headers(ctx) }), 'Zendesk get ticket').ticket); },
        async createTicket(ctx, { subject, body, requesterEmail = null, requesterName = null, priority = 'normal', tags = [] }) { const ticket = { subject, comment: { body }, priority, tags }; if (requesterEmail) ticket.requester = { email: requesterEmail, name: requesterName || requesterEmail }; return mapTicket(expectOk(await ctx.http(`${base(ctx)}/api/v2/tickets.json`, { method: 'POST', headers: headers(ctx), body: { ticket } }), 'Zendesk create ticket').ticket); },
        async addComment(ctx, { id, body, isPublic = true }) { return mapTicket(expectOk(await ctx.http(`${base(ctx)}/api/v2/tickets/${encodeURIComponent(id)}.json`, { method: 'PUT', headers: headers(ctx), body: { ticket: { comment: { body, public: isPublic } } } }), 'Zendesk add comment').ticket); }
    }
});
