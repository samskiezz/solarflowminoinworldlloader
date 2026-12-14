/**
 * Job management connector (832): ServiceM8. Reuses the business adapter's
 * auth and full pull, and adds job listing/creation and notes.
 */
'use strict';

const servicem8 = require('../../business/adapters/servicem8');
const { defineConnector, asFetch, expectOk, basic } = require('./base');

const headers = (ctx) => { const a = servicem8.auth(ctx.creds); const [user, pass] = a.basic.split(/:(.*)/s); return { accept: 'application/json', authorization: basic(user, pass) }; };
const mapJob = (j) => ({ uuid: j.uuid, number: j.generated_job_id, status: j.status, address: j.job_address || '', description: j.job_description || '', total: Number(j.total_invoice_amount) || 0, companyUuid: j.company_uuid || null, editedAt: j.edit_date || null });

module.exports = defineConnector({
    id: 'servicem8', kind: 'jobs', name: 'ServiceM8', docs: 'https://developer.servicem8.com/reference',
    credentials: [{ key: 'apiKey', label: 'Private app API key', secret: true, required: false }, { key: 'email', label: 'Email', required: false }, { key: 'password', label: 'Password', secret: true, required: false }],
    capabilities: [
        { id: 'jobs:read', access: 'read', data: ['jobs', 'addresses', 'job descriptions', 'invoice totals'], description: 'Read jobs and the schedule.' },
        { id: 'jobs:write', access: 'write', data: ['jobs', 'job notes'], description: 'Create jobs and add notes from the platform.' },
        { id: 'staff:read', access: 'read', data: ['staff names'], description: 'Map installers to ServiceM8 staff.' }
    ],
    async test(ctx) { if (!servicem8.isConfigured(ctx.creds)) { const e = new Error('ServiceM8 needs apiKey or email+password'); e.code = 'not_configured'; throw e; } const res = await ctx.http(`${servicem8.BASE}/job.json?$top=1`, { headers: headers(ctx) }); const rows = expectOk(res, 'ServiceM8 jobs probe'); return { reachable: true, sample: Array.isArray(rows) ? rows.length : 0 }; },
    methods: {
        async listJobs(ctx, { filter = "active eq '1'", top = 100 } = {}) { const q = new URLSearchParams({ $filter: filter, $top: String(top) }); const rows = expectOk(await ctx.http(`${servicem8.BASE}/job.json?${q}`, { headers: headers(ctx) }), 'ServiceM8 list jobs'); return (rows || []).map(mapJob); },
        async getJob(ctx, uuid) { return mapJob(expectOk(await ctx.http(`${servicem8.BASE}/job/${encodeURIComponent(uuid)}.json`, { headers: headers(ctx) }), 'ServiceM8 get job')); },
        async createJob(ctx, { address, description, status = 'Quote', companyUuid = null }) { const res = await ctx.http(`${servicem8.BASE}/job.json`, { method: 'POST', headers: headers(ctx), body: { job_address: address, job_description: description, status, ...(companyUuid ? { company_uuid: companyUuid } : {}) } }); expectOk(res, 'ServiceM8 create job'); return { uuid: res.headers['x-record-uuid'] || (res.json && res.json.uuid) || null, status }; },
        async addNote(ctx, { jobUuid, note }) { const res = await ctx.http(`${servicem8.BASE}/note.json`, { method: 'POST', headers: headers(ctx), body: { related_object: 'job', related_object_uuid: jobUuid, note } }); expectOk(res, 'ServiceM8 add note'); return { uuid: res.headers['x-record-uuid'] || null }; },
        pull(ctx) { return servicem8.pull({ ...ctx.creds, maxJobs: ctx.creds.maxJobs || 5000 }, { fetchFn: asFetch(ctx.http) }); }
    }
});
