/**
 * Cloud document storage connector (834): Google Drive. Reuses the business
 * Google adapter for the service-account/OAuth token exchange and folder
 * listing, and adds folder creation and multipart file upload.
 */
'use strict';

const google = require('../../business/adapters/google');
const { defineConnector, asFetch, expectOk } = require('./base');

const DRIVE = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true';

async function bearer(ctx) {
    if (ctx.state.token && ctx.state.tokenExpiresAt > ctx.now() + 30000) return ctx.state.token;
    if (!google.isConfigured(ctx.creds)) { const e = new Error('Google Drive needs serviceAccount+subject or oauthClientId+oauthClientSecret+oauthRefreshToken'); e.code = 'not_configured'; throw e; }
    const fetchFn = asFetch(ctx.http);
    // google.accessToken is internal; replicate its two paths through the exported assertion builder for service accounts.
    if (ctx.creds.serviceAccount) {
        const key = typeof ctx.creds.serviceAccount === 'string' && ctx.creds.serviceAccount.trim().startsWith('{') ? JSON.parse(ctx.creds.serviceAccount) : ctx.creds.serviceAccount;
        const assertion = google.serviceAccountAssertion(key, ctx.creds.subject, { now: Math.floor(ctx.now() / 1000), scopes: ['https://www.googleapis.com/auth/drive'] });
        const res = await ctx.http('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }).toString() });
        const json = expectOk(res, 'Google token exchange'); ctx.state.token = json.access_token; ctx.state.tokenExpiresAt = ctx.now() + (Number(json.expires_in) || 3600) * 1000; return ctx.state.token;
    }
    const res = await fetchFn('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'refresh_token', client_id: ctx.creds.oauthClientId, client_secret: ctx.creds.oauthClientSecret, refresh_token: ctx.creds.oauthRefreshToken }).toString() });
    const json = await res.json(); if (!res.ok) { const e = new Error(`Google token refresh failed: ${json && json.error_description || res.status}`); e.code = 'unauthorized'; throw e; }
    ctx.state.token = json.access_token; ctx.state.tokenExpiresAt = ctx.now() + (Number(json.expires_in) || 3600) * 1000; return ctx.state.token;
}

module.exports = defineConnector({
    id: 'gdrive', kind: 'documents', name: 'Google Drive', docs: 'https://developers.google.com/drive/api/reference/rest/v3',
    credentials: [{ key: 'serviceAccount', label: 'Service account key (JSON)', secret: true, required: false }, { key: 'subject', label: 'Impersonated user', required: false }, { key: 'oauthClientId', label: 'OAuth client id', required: false }, { key: 'oauthClientSecret', label: 'OAuth client secret', secret: true, required: false }, { key: 'oauthRefreshToken', label: 'OAuth refresh token', secret: true, required: false }, { key: 'rootFolderId', label: 'Root folder id', required: false }],
    capabilities: [
        { id: 'files:read', access: 'read', data: ['file names', 'folder structure', 'owners'], description: 'List job folders and documents.' },
        { id: 'files:write', access: 'write', data: ['files'], description: 'Upload generated documents (proposals, compliance certificates) into job folders.' },
        { id: 'folders:write', access: 'write', data: ['folders'], description: 'Create a folder per job.' }
    ],
    async test(ctx) { const token = await bearer(ctx); const json = expectOk(await ctx.http(`${DRIVE}/about?fields=user,storageQuota`, { headers: { authorization: `Bearer ${token}` } }), 'Drive about'); return { user: json.user && json.user.emailAddress, quota: json.storageQuota || null }; },
    methods: {
        async listFolder(ctx, folderId = ctx.creds.rootFolderId) { const token = await bearer(ctx); return google.driveChildren(token, asFetch(ctx.http), folderId); },
        async createFolder(ctx, { name, parentId = ctx.creds.rootFolderId }) { const token = await bearer(ctx); const json = expectOk(await ctx.http(`${DRIVE}/files?supportsAllDrives=true`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: { name, mimeType: 'application/vnd.google-apps.folder', parents: parentId ? [parentId] : undefined } }), 'Drive create folder'); return { id: json.id, name: json.name }; },
        async upload(ctx, { name, mimeType, content, parentId = ctx.creds.rootFolderId }) {
            const token = await bearer(ctx); const boundary = `sf${ctx.now().toString(36)}`;
            const meta = JSON.stringify({ name, parents: parentId ? [parentId] : undefined });
            const body = Buffer.concat([Buffer.from(`--${boundary}\r\ncontent-type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${boundary}\r\ncontent-type: ${mimeType}\r\n\r\n`), Buffer.isBuffer(content) ? content : Buffer.from(String(content)), Buffer.from(`\r\n--${boundary}--`)]);
            const json = expectOk(await ctx.http(UPLOAD, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': `multipart/related; boundary=${boundary}` }, body }), 'Drive upload'); return { id: json.id, name: json.name || name };
        }
    }
});
