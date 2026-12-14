'use strict';

require('./helpers');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');

const connectors = require('../src/platform/connectors');
const { httpRequest, asFetch, ConnectorError } = require('../src/platform/connectors/base');
const { normaliseTariff } = require('../src/platform/connectors/retailer');
const { validate: validateApplication, COLUMNS } = require('../src/platform/connectors/distributor');

/** A mocked HTTP layer: records calls and answers by URL. */
function mockHttp(routes) {
    const calls = [];
    const fn = async (url, opts = {}) => {
        calls.push({ url, ...opts });
        for (const [match, answer] of routes) if (typeof match === 'string' ? url.startsWith(match) : match.test(url)) { const r = typeof answer === 'function' ? answer(url, opts) : answer; const json = r.json !== undefined ? r.json : null; return { status: r.status || 200, headers: r.headers || {}, text: r.text !== undefined ? r.text : JSON.stringify(json), json }; }
        return { status: 404, headers: {}, text: '{"message":"no route"}', json: { message: 'no route' } };
    };
    fn.calls = calls; return fn;
}
const basic = (u, p) => `Basic ${Buffer.from(`${u}:${p}`).toString('base64')}`;

test('connectors.interface: every adapter exposes id/kind/configure/test/health/capabilities and fails cleanly without credentials', async () => {
    assert.equal(connectors.list.length, 11);
    for (const def of connectors.list) {
        const c = def.create({ http: async () => { throw new Error('network must not be touched'); } });
        assert.ok(c.id === def.id && c.kind === def.kind && typeof c.configure === 'function' && typeof c.test === 'function' && typeof c.health === 'function' && Array.isArray(c.capabilities()));
        assert.ok(c.capabilities().every((cap) => /^[a-z]+:(read|write)$/.test(cap.id) && ['read', 'write'].includes(cap.access) && Array.isArray(cap.data)));
        c.configure(null);
        const required = def.credentialFields.filter((f) => f.required !== false).map((f) => f.key);
        if (required.length) {
            const t = await c.test(); assert.equal(t.ok, false); assert.equal(t.reason, 'not_configured'); assert.deepEqual(t.missing, required); assert.ok(t.checkedAt);
            assert.equal((await c.health()).status, 'failing');
            const method = Object.keys(c).find((k) => !['id', 'kind', 'name', 'capabilities', 'credentialFields', 'configure', 'missing', 'isConfigured', 'test', 'health', 'lastTest', 'lastHealth'].includes(k));
            assert.throws(() => c[method]({}), (e) => e instanceof ConnectorError && e.code === 'not_configured');
        }
    }
});

test('connectors.accounting: Xero exchanges client credentials once, reads the organisation and invoices, and creates draft invoices', async () => {
    const http = mockHttp([
        ['https://identity.xero.com/connect/token', (u, o) => (o.headers.authorization === basic('id', 'secret') && /grant_type=client_credentials/.test(o.body) ? { json: { access_token: 'tok', expires_in: 1800 } } : { status: 401, json: { error: 'invalid_client' } })],
        ['https://api.xero.com/api.xro/2.0/Organisation', { json: { Organisations: [{ OrganisationID: 'o1', Name: 'Example', BaseCurrency: 'AUD' }] } }],
        [/Invoices\?/, { json: { Invoices: [{ InvoiceID: 'i1', InvoiceNumber: 'INV-1', Contact: { Name: 'Jo' }, Status: 'AUTHORISED', Total: '100.00', AmountDue: '50', Date: '/Date(1760000000000+0000)/' }] } }],
        ['https://api.xero.com/api.xro/2.0/Invoices', (u, o) => ({ json: { Invoices: [{ ...JSON.parse(JSON.stringify(o.body)).Invoices[0], InvoiceID: 'new', InvoiceNumber: 'INV-2', Total: 1100 }] } })]
    ]);
    const c = connectors.get('xero').create({ http });
    c.configure({ clientId: 'id', clientSecret: 'secret', tenantId: 'ten' });
    const t = await c.test(); assert.equal(t.ok, true); assert.equal(t.detail.organisation.currency, 'AUD');
    const inv = await c.listInvoices({ status: 'AUTHORISED' }); assert.equal(inv[0].due, 50); assert.equal(inv[0].date, '2025-10-09');
    assert.equal(http.calls.filter((x) => x.url.includes('connect/token')).length, 1, 'token cached');
    assert.ok(http.calls.every((x) => !x.url.includes('Organisation') || x.headers['xero-tenant-id'] === 'ten'));
    const created = await c.createInvoice({ contactName: 'Jo', lineItems: [{ description: '6.6 kW system', quantity: 1, unitAmount: 1000 }] });
    assert.equal(created.number, 'INV-2'); assert.equal(created.status, 'DRAFT');
    c.configure({ clientId: 'id', clientSecret: 'wrong' });
    const bad = await c.test(); assert.equal(bad.ok, false); assert.equal(bad.reason, 'unauthorized');
    const fetchLike = asFetch(http); const r = await fetchLike('https://api.xero.com/api.xro/2.0/Organisation'); assert.equal(r.ok, true); assert.ok((await r.text()).includes('Example'));
});

test('connectors.crm: HubSpot contacts are listed/searched/upserted and deals created with the private-app token', async () => {
    const contacts = {};
    const http = mockHttp([
        [/\/crm\/v3\/objects\/contacts\/search$/, (u, o) => ({ json: { results: Object.values(contacts).filter((c) => c.properties.email === o.body.filterGroups[0].filters[0].value) } })],
        [/\/crm\/v3\/objects\/contacts\/[^/?]+$/, (u, o) => { const id = u.split('/').pop(); contacts[id].properties = { ...contacts[id].properties, ...o.body.properties }; return { json: contacts[id] }; }],
        [/\/crm\/v3\/objects\/contacts(\?|$)/, (u, o) => { if (o.method === 'POST') { const id = String(Object.keys(contacts).length + 1); contacts[id] = { id, properties: o.body.properties }; return { json: contacts[id] }; } return { json: { results: Object.values(contacts), paging: { next: { after: '2' } } } }; }],
        [/\/crm\/v3\/objects\/deals/, (u, o) => (o.method === 'POST' ? { json: { id: 'd1', properties: o.body.properties } } : { json: { results: [{ id: 'd1', properties: { dealname: 'Smith 6.6kW', amount: '9900', dealstage: 'qualifiedtobuy' } }] } })]
    ]);
    const c = connectors.get('hubspot').create({ http }); c.configure({ accessToken: 'pat-1' });
    assert.equal((await c.test()).ok, true);
    assert.ok(http.calls.every((x) => x.headers.authorization === 'Bearer pat-1'));
    const a = await c.upsertContact({ email: 'jo@example.com', firstName: 'Jo', lastName: 'Smith', phone: '0400' }); assert.equal(a.id, '1');
    const b = await c.upsertContact({ email: 'jo@example.com', firstName: 'Joanne' }); assert.equal(b.id, '1'); assert.equal(b.firstName, 'Joanne');
    const page = await c.listContacts(); assert.equal(page.contacts.length, 1); assert.equal(page.after, '2');
    const deal = await c.createDeal({ name: 'Smith 6.6kW', amount: 9900, contactId: '1' }); assert.equal(deal.id, 'd1');
    assert.equal((await c.listDeals())[0].amount, 9900);
    assert.deepEqual(http.calls.at(-2).body.associations[0].to, { id: '1' });
});

test('connectors.jobs: ServiceM8 uses the private-app key as basic auth, lists/creates jobs and pulls through the business adapter', async () => {
    const http = mockHttp([
        [/\/job\.json\?/, (u, o) => (o.headers.authorization === basic('key-1', 'x') ? { json: [{ uuid: 'j1', generated_job_id: '2001', status: 'Work Order', job_address: '4 Test St', job_description: 'Install', total_invoice_amount: '9900', company_uuid: 'c1' }] } : { status: 401, json: { message: 'nope' } })],
        [/\/job\.json$/, { status: 200, headers: { 'x-record-uuid': 'j-new' }, json: { success: true } }],
        [/\/note\.json$/, { status: 200, headers: { 'x-record-uuid': 'n1' }, json: {} }],
        [/\/(company|staff|queue|category|jobactivity)\.json/, (u) => ({ json: u.includes('company') ? [{ uuid: 'c1', name: 'Example Co' }] : [] })]
    ]);
    const c = connectors.get('servicem8').create({ http }); c.configure({ apiKey: 'key-1' });
    assert.equal((await c.test()).ok, true);
    const jobs = await c.listJobs(); assert.equal(jobs[0].number, '2001'); assert.equal(jobs[0].total, 9900);
    assert.equal((await c.createJob({ address: '1 St', description: 'Battery' })).uuid, 'j-new');
    assert.equal((await c.addNote({ jobUuid: 'j1', note: 'Called customer' })).uuid, 'n1');
    const pulled = await c.pull(); assert.equal(pulled.lists[0].jobs[0].title, 'Example Co');
    c.configure({ apiKey: 'bad' }); assert.equal((await c.test()).reason, 'unauthorized');
    c.configure({}); assert.equal((await c.test()).reason, 'not_configured');
});

test('connectors.support: Zendesk identifies the agent, lists/creates tickets and adds comments with token basic auth', async () => {
    const http = mockHttp([
        [/\/api\/v2\/users\/me\.json/, (u, o) => ({ json: o.headers.authorization === basic('agent@example.com/token', 'tok') ? { user: { id: 7, name: 'Agent', role: 'agent' } } : { user: { id: null } } })],
        [/\/api\/v2\/search\.json/, { json: { results: [{ id: 2, subject: 'Inverter offline', status: 'open', created_at: 'x', updated_at: 'y' }] } }],
        [/\/api\/v2\/tickets\/2\.json/, (u, o) => ({ json: { ticket: { id: 2, subject: 'Inverter offline', status: 'open', tags: o.method === 'PUT' ? ['updated'] : [] } } })],
        [/\/api\/v2\/tickets\.json/, (u, o) => ({ json: o.method === 'POST' ? { ticket: { id: 3, subject: o.body.ticket.subject, status: 'new', priority: o.body.ticket.priority, requester_id: 9 } } : { tickets: [] } })]
    ]);
    const c = connectors.get('zendesk').create({ http }); c.configure({ subdomain: 'example', email: 'agent@example.com', apiToken: 'tok' });
    const t = await c.test(); assert.equal(t.ok, true); assert.equal(t.detail.agent.name, 'Agent'); assert.ok(http.calls[0].url.startsWith('https://example.zendesk.com/'));
    assert.equal((await c.listTickets({ status: 'open' }))[0].subject, 'Inverter offline');
    const created = await c.createTicket({ subject: 'Alert: INV-1 fault', body: 'Fault 23', requesterEmail: 'jo@example.com', priority: 'high' }); assert.equal(created.id, 3); assert.equal(created.priority, 'high');
    assert.deepEqual((await c.addComment({ id: 2, body: 'Fixed' })).tags, ['updated']);
    c.configure({ subdomain: 'example', email: 'agent@example.com', apiToken: 'wrong' }); assert.equal((await c.test()).reason, 'unauthorized');
});

test('connectors.documents: Google Drive signs a service-account JWT, lists folders, creates folders and uploads multipart files', async () => {
    const { generateKeyPairSync } = require('crypto');
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const key = { client_email: 'svc@example.iam', private_key_id: 'k1', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) };
    const http = mockHttp([
        ['https://oauth2.googleapis.com/token', (u, o) => (/assertion=ey/.test(o.body) ? { json: { access_token: 'g-at', expires_in: 3600 } } : { status: 400, json: { error: 'bad' } })],
        [/drive\/v3\/about/, { json: { user: { emailAddress: 'ops@example.com' }, storageQuota: { limit: '1' } } }],
        [/drive\/v3\/files\?q=/, { json: { files: [{ id: 'f1', name: 'Job 2001', mimeType: 'application/vnd.google-apps.folder', owners: [{ emailAddress: 'ops@example.com' }] }] } }],
        [/drive\/v3\/files\?supportsAllDrives/, (u, o) => ({ json: { id: 'new-folder', name: o.body.name } })],
        [/upload\/drive\/v3\/files/, (u, o) => ({ json: { id: 'up1', name: /name":"([^"]+)/.exec(o.body.toString())[1] } })]
    ]);
    const c = connectors.get('gdrive').create({ http }); c.configure({ serviceAccount: JSON.stringify(key), subject: 'ops@example.com', rootFolderId: 'root' });
    const t = await c.test(); assert.equal(t.ok, true); assert.equal(t.detail.user, 'ops@example.com');
    assert.equal((await c.listFolder())[0].title, 'Job 2001'); assert.ok(decodeURIComponent(http.calls.at(-1).url).replace(/\+/g, ' ').includes("'root' in parents"));
    assert.equal((await c.createFolder({ name: 'Job 2002' })).id, 'new-folder');
    const up = await c.upload({ name: 'proposal.pdf', mimeType: 'application/pdf', content: Buffer.from('%PDF-1.4') }); assert.equal(up.name, 'proposal.pdf');
    assert.match(http.calls.at(-1).headers['content-type'], /^multipart\/related; boundary=/);
    assert.equal(http.calls.filter((x) => x.url.includes('oauth2')).length, 1, 'token cached');
});

test('connectors.esign: DocuSign envelopes are created with anchored sign-here tabs, polled and voided', async () => {
    const http = mockHttp([
        [/\/restapi\/v2\.1\/accounts\/acc-1\/envelopes\/env-1(\?|$)/, (u, o) => ({ json: o.method === 'PUT' ? {} : { envelopeId: 'env-1', status: 'completed', sentDateTime: 's', completedDateTime: 'c', recipients: { signers: [{ name: 'Jo', email: 'jo@example.com', status: 'completed', signedDateTime: 'd' }] } } })],
        [/\/restapi\/v2\.1\/accounts\/acc-1\/envelopes$/, (u, o) => ({ status: 201, json: { envelopeId: 'env-1', status: o.body.status } })],
        [/\/restapi\/v2\.1\/accounts\/acc-1$/, { json: { accountIdGuid: 'acc-1', accountName: 'Example Solar' } }]
    ]);
    const c = connectors.get('docusign').create({ http }); c.configure({ accessToken: 'at', accountId: 'acc-1' });
    assert.equal((await c.test()).detail.account.name, 'Example Solar');
    const env = await c.createEnvelope({ subject: 'Please sign', documents: [{ name: 'contract.pdf', base64: 'JVBERi0=' }], signers: [{ name: 'Jo', email: 'jo@example.com' }] });
    assert.equal(env.envelopeId, 'env-1'); assert.equal(env.status, 'sent');
    const sent = http.calls.at(-1).body; assert.equal(sent.recipients.signers[0].tabs.signHereTabs[0].anchorString, '/sign_here/'); assert.equal(sent.documents[0].documentId, '1');
    assert.equal((await c.envelopeStatus('env-1')).signers[0].status, 'completed');
    assert.equal((await c.voidEnvelope({ envelopeId: 'env-1', reason: 'cancelled' })).status, 'voided');
    await assert.rejects(c.createEnvelope({ subject: 'x', documents: [], signers: [] }), (e) => e.code === 'invalid_envelope');
});

test('connectors.gis: ArcGIS feature queries send a point + distance in WGS84 and surface ArcGIS error objects', async () => {
    const http = mockHttp([
        [/FeatureServer\/0\/query/, (u) => { const q = new URL(u).searchParams; return q.get('token') === 'bad' ? { json: { error: { code: 498, message: 'Invalid token' } } } : { json: { fields: [{ name: 'LOT' }], features: [{ attributes: { LOT: '12', PLAN: 'DP1' }, geometry: { rings: [] } }], exceededTransferLimit: false } }; }],
        [/FeatureServer\/0\?/, { json: { name: 'Cadastre', geometryType: 'esriGeometryPolygon', fields: [{ name: 'LOT', type: 'esriFieldTypeString', alias: 'Lot' }] } }]
    ]);
    const c = connectors.get('arcgis').create({ http }); c.configure({ serviceUrl: 'https://maps.example.gov.au/arcgis/rest/services/Cadastre/FeatureServer/0/' });
    assert.equal((await c.test()).detail.layer.name, 'Cadastre');
    const r = await c.query({ point: { lat: -33.87, lon: 151.21 }, distanceM: 25, outFields: ['LOT', 'PLAN'] });
    assert.equal(r.count, 1); assert.equal(r.features[0].attributes.LOT, '12');
    const q = new URL(http.calls.at(-1).url).searchParams; assert.equal(q.get('geometryType'), 'esriGeometryPoint'); assert.equal(q.get('distance'), '25'); assert.equal(q.get('units'), 'esriSRUnit_Meter'); assert.equal(JSON.parse(q.get('geometry')).spatialReference.wkid, 4326);
    assert.equal((await c.fields())[0].alias, 'Lot');
    c.configure({ serviceUrl: 'https://maps.example.gov.au/arcgis/rest/services/Cadastre/FeatureServer/0', token: 'bad' });
    await assert.rejects(c.query({}), (e) => e.code === 'unauthorized');
});

test('connectors.weather: Open-Meteo needs no credentials; hourly irradiance is summed into daily insolation', async () => {
    const hours = Array.from({ length: 48 }, (_, i) => `2026-12-0${1 + Math.floor(i / 24)}T${String(i % 24).padStart(2, '0')}:00`);
    const http = mockHttp([[/\/v1\/forecast/, (u) => { const q = new URL(u).searchParams; return q.get('current') ? { json: { current: { temperature_2m: 24.1 }, timezone: 'Australia/Sydney' } } : { json: { timezone: 'Australia/Sydney', hourly: { time: hours, temperature_2m: hours.map(() => 20), cloud_cover: hours.map(() => 10), shortwave_radiation: hours.map((h) => (Number(h.slice(11, 13)) >= 6 && Number(h.slice(11, 13)) < 18 ? 500 : 0)), direct_normal_irradiance: hours.map(() => 400), diffuse_radiation: hours.map(() => 100) } } }; }],
        [/\/v1\/archive/, { json: { hourly: { time: hours.slice(0, 24), shortwave_radiation: hours.slice(0, 24).map(() => 250), temperature_2m: hours.slice(0, 24).map(() => 18) } } }]]);
    const c = connectors.get('openmeteo').create({ http }); c.configure({});
    assert.equal(c.isConfigured(), true);
    const t = await c.test(); assert.equal(t.ok, true); assert.equal(t.detail.current.temperature_2m, 24.1);
    const f = await c.forecast({ lat: -33.87, lon: 151.21, days: 2 });
    assert.equal(f.hourly.ghi.length, 48); assert.equal(f.dailyInsolationKwhM2['2026-12-01'], 6); assert.equal(f.dailyInsolationKwhM2['2026-12-02'], 6);
    assert.ok(http.calls.at(-1).url.startsWith('https://api.open-meteo.com/v1/forecast?') && http.calls.at(-1).url.includes('forecast_days=2'));
    const h = await c.history({ lat: -33.87, lon: 151.21, start: '2026-12-01', end: '2026-12-01' }); assert.equal(h.dailyInsolationKwhM2['2026-12-01'], 6);
    c.configure({ apiKey: 'k' }); await c.forecast({ lat: 0, lon: 0 }); assert.ok(http.calls.at(-1).url.startsWith('https://customer-api.open-meteo.com/') && http.calls.at(-1).url.includes('apikey=k'));
});

test('connectors.retailer: CDR energy plans are listed with x-v and plan detail is normalised into supply, usage, feed-in and demand rates', async () => {
    const detail = { planId: 'RET123', displayName: 'Solar Saver', fuelType: 'ELECTRICITY', electricityContract: { pricingModel: 'TIME_OF_USE', tariffPeriod: [{ displayName: 'All year', dailySupplyCharges: '1.10', timeOfUseRates: [{ displayName: 'Peak', type: 'PEAK', rates: [{ unitPrice: '0.45' }], timeOfUse: [{ days: ['MON', 'TUE'], startTime: '1600', endTime: '2000' }] }, { displayName: 'Off peak', type: 'OFF_PEAK', rates: [{ unitPrice: '0.20' }], timeOfUse: [] }], demandCharges: [{ displayName: 'Demand', amount: '0.30', startTime: '1600', endTime: '2000', days: ['MON'] }] }], controlledLoad: [{ displayName: 'CL1', singleRate: { rates: [{ unitPrice: '0.18' }], dailySupplyCharge: '0.05' } }], solarFeedInTariff: [{ displayName: 'Solar FIT', scheme: 'OTHER', payerType: 'RETAILER', singleTariff: { rates: [{ unitPrice: '0.05' }] } }] } };
    const http = mockHttp([[/\/cds-au\/v1\/energy\/plans\/RET123/, { json: { data: detail } }], [/\/cds-au\/v1\/energy\/plans/, (u, o) => ({ json: o.headers['x-v'] === '1' ? { data: { plans: [{ planId: 'RET123', brandName: 'Example Energy', displayName: 'Solar Saver', fuelType: 'ELECTRICITY', type: 'MARKET', customerType: 'RESIDENTIAL', geography: { distributors: ['Ausgrid'] } }] }, meta: { totalRecords: 1, totalPages: 1 } } : { data: { plans: [] } } })]]);
    const c = connectors.get('cdr-energy').create({ http }); c.configure({ baseUrl: 'https://cdr.energymadeeasy.gov.au/example' });
    assert.equal((await c.test()).detail.totalRecords, 1);
    const plans = await c.listPlans({ postcode: 2000 }); assert.equal(plans.plans[0].distributors[0], 'Ausgrid'); assert.ok(http.calls.at(-1).url.includes('postcode=2000'));
    const t = await c.planDetail('RET123');
    assert.equal(t.supplyChargeCentsPerDay, 110); assert.equal(t.rates[0].centsPerKwh, 45); assert.deepEqual(t.rates[0].times[0], { days: ['MON', 'TUE'], start: '1600', end: '2000' });
    assert.equal(t.controlledLoad[0].centsPerKwh, 18); assert.equal(t.feedIn[0].centsPerKwh, 5); assert.equal(t.demand[0].dollarsPerKwPerDay, 0.3);
    assert.equal(normaliseTariff({ planId: 'x' }).rates.length, 0);
});

test('connectors.distributor: applications are validated against AS/NZS 4777 phase limits, submitted via API when configured, else rendered as CSV', async () => {
    const app = { nmi: '41020012345', customerName: 'Jo Smith', siteAddress: '4 Test St', postcode: '2000', phases: 1, inverterMake: 'Fronius', inverterModel: 'Primo 5', inverterKva: 5, pvKw: 6.6, batteryKwh: 10, installerAccreditation: 'A1234567' };
    assert.deepEqual(validateApplication(app), []);
    const tooBig = validateApplication({ ...app, inverterKva: 10, inverterCount: 2 }); assert.equal(tooBig[0].field, 'inverterKva');
    assert.deepEqual(validateApplication({ ...app, inverterKva: 10, inverterCount: 2, exportLimitKw: 5 }), [], 'export limited systems pass');
    assert.ok(validateApplication({ ...app, nmi: '12' }).some((e) => e.field === 'nmi'));
    const csvMode = connectors.get('dnsp').create({ http: async () => { throw new Error('no network in csv mode'); } }); csvMode.configure({ distributor: 'Ausgrid' });
    const t = await csvMode.test(); assert.equal(t.ok, true); assert.equal(t.detail.mode, 'csv');
    const out = await csvMode.submit(app); assert.equal(out.mode, 'csv'); assert.deepEqual(out.columns, COLUMNS);
    assert.equal(out.csv.split('\r\n')[0], COLUMNS.join(',')); assert.ok(out.csv.split('\r\n')[1].startsWith(',41020012345,Jo Smith,4 Test St,2000,1,Fronius,Primo 5,5,1,6.6,10,,,A1234567'));
    await assert.rejects(csvMode.submit({ ...app, nmi: 'x' }), (e) => e.code === 'invalid_application' && e.details.length === 1);
    await assert.rejects(csvMode.status('a1'), (e) => e.code === 'csv_mode');
    const http = mockHttp([[/\/applications\/app-9$/, { json: { status: 'approved', conditions: ['export limit 5 kW'] } }], [/\/applications$/, (u, o) => ({ status: 201, json: o.headers['x-api-key'] === 'k' && o.body.nmi === app.nmi ? { applicationId: 'app-9', status: 'submitted' } : { error: 'denied' } })], [/\/status$/, { json: { up: true } }]]);
    const apiMode = connectors.get('dnsp').create({ http }); apiMode.configure({ baseUrl: 'https://connect.example-dnsp.com.au/v1', apiKey: 'k' });
    assert.equal((await apiMode.test()).detail.mode, 'api');
    assert.equal((await apiMode.submit(app)).applicationId, 'app-9'); assert.deepEqual((await apiMode.status('app-9')).conditions, ['export limit 5 kW']);
});

test('connectors.manufacturer: Fronius Solar.web systems, live flow and history are read with access-key headers; the SMA vendor map swaps endpoints', async () => {
    const http = mockHttp([
        [/\/pvsystems\/sys-1\/flowdata/, { json: { data: { logDateTime: '2026-12-01T02:00:00Z', channels: [{ channelName: 'PowerPV', value: '4200' }, { channelName: 'PowerLoad', value: '-900' }, { channelName: 'PowerGrid', value: '-3300' }, { channelName: 'StateOfCharge', value: '80' }] }, status: { isOnline: true } } }],
        [/\/pvsystems\/sys-1\/histdata/, { json: { data: [{ logDateTime: '2026-12-01T00:00:00Z', channels: [{ channelName: 'EnergyProductionTotal', value: '31000' }] }] } }],
        [/\/pvsystems\/sys-1$/, { json: { pvSystemId: 'sys-1', name: 'Smith', peakPower: 6600, address: { street: '4 Test St', city: 'Sydney', zipCode: '2000' } } }],
        [/\/pvsystems\?/, (u, o) => ({ json: o.headers.AccessKeyId === 'FKIA' ? { pvSystems: [{ pvSystemId: 'sys-1', name: 'Smith', peakPower: 6600 }], totalCount: 1 } : { message: 'denied' }, status: o.headers.AccessKeyId === 'FKIA' ? 200 : 401 })],
        [/monitoring\.smaapis\.de\/v1\/plants\?/, { json: { plants: [{ plantId: 'p1', name: 'SMA site', peakPower: 5000 }] } }]
    ]);
    const c = connectors.get('solarweb').create({ http }); c.configure({ accessKeyId: 'FKIA', accessKeyValue: 'FKIV' });
    const t = await c.test(); assert.equal(t.ok, true); assert.equal(t.detail.total, 1);
    assert.equal((await c.listSystems())[0].peakPowerKw, 6.6); assert.equal((await c.getSystem('sys-1')).address, '4 Test St, Sydney, 2000');
    const flow = await c.liveFlow('sys-1'); assert.equal(flow.powerW.pv, 4200); assert.equal(flow.batterySoc, 80); assert.equal(flow.online, true);
    const h = await c.history({ id: 'sys-1', from: '2026-12-01T00:00:00Z', to: '2026-12-02T00:00:00Z' }); assert.equal(h.points[0].values.EnergyProductionTotal, 31000); assert.ok(http.calls.at(-1).url.includes('channel=EnergyProductionTotal%2CEnergyFeedIn%2CEnergyPurchased'));
    c.configure({ accessKeyId: 'wrong', accessKeyValue: 'x' }); assert.equal((await c.test()).reason, 'unauthorized');
    const sma = connectors.get('solarweb').create({ http }); sma.configure({ accessKeyId: 'n/a', accessKeyValue: 'bearer-token', vendor: 'sma' });
    assert.equal((await sma.listSystems())[0].id, 'p1'); assert.equal(http.calls.at(-1).headers.authorization, 'Bearer bearer-token');
});

test('connectors.http: the default Node http client speaks to a real local server and reports non-JSON bodies and timeouts', async () => {
    const srv = http.createServer((req, res) => { if (req.url === '/slow') return; if (req.url === '/text') { res.setHeader('content-type', 'text/plain'); return res.end('hello'); } const chunks = []; req.on('data', (c) => chunks.push(c)); req.on('end', () => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ method: req.method, body: Buffer.concat(chunks).toString(), ct: req.headers['content-type'] })); }); });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r)); const url = `http://127.0.0.1:${srv.address().port}`;
    try {
        const r = await httpRequest(`${url}/echo`, { method: 'POST', body: { a: 1 } }); assert.equal(r.status, 200); assert.equal(r.json.body, '{"a":1}'); assert.equal(r.json.ct, 'application/json');
        const t = await httpRequest(`${url}/text`); assert.equal(t.text, 'hello'); assert.equal(t.json, null);
        await assert.rejects(httpRequest(`${url}/slow`, { timeoutMs: 50 }), /timeout/);
        await assert.rejects(httpRequest('not a url'), /invalid url/);
    } finally { srv.closeAllConnections(); srv.close(); }
});
