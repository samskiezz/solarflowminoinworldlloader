/**
 * Electronic signature connector (835): DocuSign-style envelopes
 * (eSignature REST v2.1 with an OAuth access token and account id).
 */
'use strict';

const { defineConnector, expectOk } = require('./base');

const base = (ctx) => `${(ctx.creds.baseUri || 'https://demo.docusign.net').replace(/\/$/, '')}/restapi/v2.1/accounts/${encodeURIComponent(ctx.creds.accountId)}`;
const headers = (ctx) => ({ accept: 'application/json', authorization: `Bearer ${ctx.creds.accessToken}` });

module.exports = defineConnector({
    id: 'docusign', kind: 'esign', name: 'DocuSign eSignature', docs: 'https://developers.docusign.com/docs/esign-rest-api/reference/envelopes/envelopes/',
    credentials: [{ key: 'accessToken', label: 'OAuth access token', secret: true }, { key: 'accountId', label: 'Account id' }, { key: 'baseUri', label: 'Account base URI', required: false }],
    capabilities: [
        { id: 'envelopes:write', access: 'write', data: ['proposal PDFs', 'signer names and emails'], description: 'Send proposals and contracts for signature.' },
        { id: 'envelopes:read', access: 'read', data: ['envelope status', 'signing timestamps'], description: 'Track signing progress.' }
    ],
    async test(ctx) { const json = expectOk(await ctx.http(base(ctx), { headers: headers(ctx) }), 'DocuSign account probe'); return { account: { id: json.accountIdGuid || json.accountId, name: json.accountName } }; },
    methods: {
        /** documents: [{ name, base64, fileExtension }], signers: [{ name, email, anchor? }] */
        async createEnvelope(ctx, { subject, documents, signers, status = 'sent' }) {
            if (!Array.isArray(documents) || !documents.length || !Array.isArray(signers) || !signers.length) { const e = new Error('An envelope needs at least one document and one signer'); e.code = 'invalid_envelope'; throw e; }
            const body = { emailSubject: subject, status, documents: documents.map((d, i) => ({ documentId: String(i + 1), name: d.name, fileExtension: d.fileExtension || 'pdf', documentBase64: d.base64 })), recipients: { signers: signers.map((s, i) => ({ recipientId: String(i + 1), routingOrder: String(i + 1), name: s.name, email: s.email, tabs: { signHereTabs: [{ anchorString: s.anchor || '/sign_here/', anchorUnits: 'pixels', anchorYOffset: '10' }] } })) } };
            const json = expectOk(await ctx.http(`${base(ctx)}/envelopes`, { method: 'POST', headers: headers(ctx), body }), 'DocuSign create envelope');
            return { envelopeId: json.envelopeId, status: json.status, statusDateTime: json.statusDateTime || null };
        },
        async envelopeStatus(ctx, envelopeId) { const json = expectOk(await ctx.http(`${base(ctx)}/envelopes/${encodeURIComponent(envelopeId)}?include=recipients`, { headers: headers(ctx) }), 'DocuSign envelope status'); return { envelopeId: json.envelopeId, status: json.status, sentAt: json.sentDateTime || null, completedAt: json.completedDateTime || null, signers: ((json.recipients && json.recipients.signers) || []).map((s) => ({ name: s.name, email: s.email, status: s.status, signedAt: s.signedDateTime || null })) }; },
        async voidEnvelope(ctx, { envelopeId, reason }) { expectOk(await ctx.http(`${base(ctx)}/envelopes/${encodeURIComponent(envelopeId)}`, { method: 'PUT', headers: headers(ctx), body: { status: 'voided', voidedReason: reason } }), 'DocuSign void envelope'); return { envelopeId, status: 'voided' }; }
    }
});
