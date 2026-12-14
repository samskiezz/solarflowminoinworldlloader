/**
 * Telemetry ingestion hub (841–844): readings from MQTT, Modbus/SunSpec
 * gateways, OCPP chargers and the REST API land in one store with a device
 * registry, simple alert rules (→ `telemetry.alert` webhooks) and
 * start/stop-able protocol listeners managed through the API.
 */
'use strict';

const crypto = require('crypto');
const { ApiError, paginate } = require('../errors');

const DEFAULT_RULES = [
    { id: 'inverter-hot', metric: 'temperatureC', op: '>', value: 70, description: 'Inverter cabinet above 70 °C' },
    { id: 'dc-overvoltage', metric: 'dcVoltage', op: '>', value: 600, description: 'DC bus above 600 V' },
    { id: 'fault', metric: 'fault', op: '!=', value: 0, description: 'Device reports a fault code' }
];
const OPS = { '>': (a, b) => a > b, '<': (a, b) => a < b, '>=': (a, b) => a >= b, '<=': (a, b) => a <= b, '==': (a, b) => a === b, '!=': (a, b) => a !== b };

function createTelemetry(store, { webhooks = null, now = () => Date.now(), logger = null, options = {} } = {}) {
    const listeners = new Map(); // id -> { id, kind, port, close() }
    const maxReadings = options.maxReadings || 20000;

    function rules() { return store.setting('telemetry.rules', DEFAULT_RULES); }

    function evaluate(reading) {
        const fired = [];
        for (const rule of rules()) {
            const v = reading.metrics[rule.metric]; if (v === undefined || v === null) continue;
            const op = OPS[rule.op]; if (op && op(Number(v), Number(rule.value))) fired.push({ rule: rule.id, metric: rule.metric, value: Number(v) });
        }
        if (fired.length && webhooks) for (const f of fired) { try { webhooks.emit('telemetry.alert', { device: reading.device, rule: f.rule, value: f.value }, { namespace: reading.namespace }); } catch (e) { if (logger) logger.warn('telemetry alert failed', { message: e.message }); } }
        return fired;
    }

    /** Record a reading `{ device, source, at?, metrics: {name: number}, namespace?, raw? }` and update the device registry. */
    function ingest({ device, source = 'api', at = null, metrics = {}, namespace = 'live', raw = null, meta = null }) {
        if (!device || typeof device !== 'string') throw ApiError.validation({ device: 'A device id is required' });
        const clean = {}; for (const [k, v] of Object.entries(metrics || {})) { const n = Number(v); if (/^[A-Za-z][A-Za-z0-9_]{0,40}$/.test(k) && Number.isFinite(n)) clean[k] = n; }
        if (!Object.keys(clean).length) throw ApiError.validation({ metrics: 'At least one numeric metric is required' });
        const reading = store.insert('telemetry', { id: `rd_${crypto.randomBytes(6).toString('hex')}`, kind: 'reading', device, source, namespace, at: at ? new Date(at).toISOString() : new Date(now()).toISOString(), receivedAt: new Date(now()).toISOString(), metrics: clean, raw: raw ? String(raw).slice(0, 512) : null });
        const col = store.col('telemetry'); if (col.length > maxReadings) col.splice(0, col.length - maxReadings);
        const dev = store.get('devices', device) || store.insert('devices', { id: device, namespace, firstSeenAt: reading.receivedAt, sources: [], readings: 0, meta: {} });
        store.update('devices', device, { lastSeenAt: reading.receivedAt, lastSource: source, sources: [...new Set([...dev.sources, source])], readings: dev.readings + 1, last: { ...(dev.last || {}), ...clean }, meta: meta ? { ...dev.meta, ...meta } : dev.meta });
        reading.alerts = evaluate(reading);
        return reading;
    }

    function devices({ namespace = null } = {}) { return store.col('devices').filter((d) => !namespace || d.namespace === namespace); }

    /** Start a protocol listener (`mqtt` broker, `ocpp` central system, `modbus` poller). Port 0 picks a free port. */
    async function startListener({ kind, port = 0, host = '127.0.0.1', namespace = 'live', config = {} }) {
        const id = `lst_${crypto.randomBytes(4).toString('hex')}`;
        let handle;
        if (kind === 'mqtt') { const { MqttBroker } = require('./mqtt'); handle = await new MqttBroker({ onPublish: (topic, payload, client) => onMqtt(topic, payload, client, namespace), logger }).listen(port, host); }
        else if (kind === 'ocpp') { const { OcppCentralSystem } = require('./ocpp'); handle = await new OcppCentralSystem({ store, now, logger, namespace, onMeterValues: (chargerId, metrics, at) => ingest({ device: chargerId, source: 'ocpp', at, metrics, namespace }) }).listen(port, host); }
        else if (kind === 'modbus') { const { ModbusPoller } = require('./modbus'); handle = await new ModbusPoller({ ...config, now, logger, onReading: (device, metrics, raw) => ingest({ device, source: 'modbus', metrics, namespace, meta: raw && raw.common ? { manufacturer: raw.common.manufacturer, model: raw.common.model, serial: raw.common.serial } : null }) }).start(); }
        else throw ApiError.validation({ kind: 'kind must be mqtt, ocpp or modbus' });
        const entry = { id, kind, port: handle.port || null, host, namespace, startedAt: new Date(now()).toISOString(), close: () => handle.close(), handle };
        listeners.set(id, entry);
        return publicListener(entry);
    }
    const publicListener = ({ id, kind, port, host, namespace, startedAt, handle }) => ({ id, kind, port, host, namespace, startedAt, stats: handle && handle.stats ? handle.stats() : null });

    /** MQTT topic convention: solarflow/<site>/<device>/telemetry with a JSON object of metrics (or a bare number for .../<metric>). */
    function onMqtt(topic, payload, client, namespace) {
        const parts = topic.split('/'); if (parts[0] !== 'solarflow' || parts.length < 4) return;
        const device = parts[2]; const text = payload.toString('utf8');
        try {
            if (parts[3] === 'telemetry') { const obj = JSON.parse(text); ingest({ device, source: 'mqtt', at: obj.at || obj.ts || null, metrics: obj.metrics || obj, namespace, meta: { site: parts[1], clientId: client && client.clientId } }); }
            else { const n = Number(text); if (Number.isFinite(n)) ingest({ device, source: 'mqtt', metrics: { [parts[3]]: n }, namespace, meta: { site: parts[1] } }); }
        } catch (e) { if (logger) logger.warn('mqtt message ignored', { topic, message: e.message }); }
    }

    async function stopListener(id) { const l = listeners.get(id); if (!l) throw ApiError.notFound('Listener'); await l.close(); listeners.delete(id); return true; }
    async function stop() { for (const id of [...listeners.keys()]) { try { await stopListener(id); } catch { /* closing */ } } }
    function chargers(namespace = null) { return store.col('chargers').filter((c) => !namespace || c.namespace === namespace); }
    function ocppFor(chargerId) { for (const l of listeners.values()) if (l.kind === 'ocpp' && l.handle.has(chargerId)) return l.handle; return null; }

    return { ingest, devices, rules, startListener, stopListener, listeners: () => [...listeners.values()].map(publicListener), stop, chargers, ocppFor, DEFAULT_RULES };
}

function defineRoutes(registry, s) {
    const R = registry; const t = () => s.telemetry;
    R.add({ id: 'telemetry.devices', method: 'get', path: '/telemetry/devices', scopes: ['telemetry:read'], tags: ['Telemetry'], summary: 'Devices seen on any ingestion path with their last values', handler: (req, res) => res.json(t().devices({ namespace: req.namespace })) });
    R.add({ id: 'telemetry.readings', method: 'get', path: '/telemetry/readings', scopes: ['telemetry:read'], tags: ['Telemetry'], summary: 'Readings (cursor pagination, newest last)', query: { device: { type: 'string' }, source: { type: 'string' }, limit: { type: 'integer' }, cursor: { type: 'string' } }, handler: (req, res) => res.json(paginate(s.store.find('telemetry', (r) => r.namespace === req.namespace && (!req.query.device || r.device === req.query.device) && (!req.query.source || r.source === req.query.source)), { cursor: req.query.cursor, limit: req.query.limit, sortKey: 'at', filterKey: `rd|${req.query.device || ''}|${req.query.source || ''}`, secret: s.cursorSecret })) });
    R.add({ id: 'telemetry.ingest', method: 'post', path: '/telemetry/readings', scopes: ['telemetry:write'], tags: ['Telemetry'], summary: 'Push a reading over REST', body: { type: 'object', required: ['device', 'metrics'], properties: { device: { type: 'string', example: 'INV-001' }, at: { type: 'string' }, metrics: { type: 'object', additionalProperties: { type: 'number' }, example: { acPowerW: 4200, temperatureC: 41 } } } }, responses: { 201: { description: 'Stored (with any alerts fired)' } }, handler: (req, res) => res.status(201).json(t().ingest({ ...(req.body || {}), source: 'api', namespace: req.namespace })) });
    R.add({ id: 'telemetry.rules', method: 'get', path: '/telemetry/rules', scopes: ['telemetry:read'], tags: ['Telemetry'], summary: 'Alert rules evaluated on every reading', handler: (req, res) => res.json(t().rules()) });
    R.add({ id: 'telemetry.setRules', method: 'put', path: '/telemetry/rules', scopes: ['integrations:manage'], tags: ['Telemetry'], summary: 'Replace the alert rules', body: { type: 'array', items: { type: 'object', required: ['id', 'metric', 'op', 'value'], properties: { id: { type: 'string' }, metric: { type: 'string' }, op: { type: 'string', enum: Object.keys(OPS) }, value: { type: 'number' }, description: { type: 'string' } } } }, handler: (req, res) => { const list = req.body; if (!Array.isArray(list) || list.some((r) => !r || !r.id || !r.metric || !OPS[r.op] || !Number.isFinite(Number(r.value)))) throw ApiError.validation({ rules: 'Each rule needs id, metric, op and a numeric value' }); res.json(s.store.setSetting('telemetry.rules', list.map((r) => ({ id: String(r.id), metric: String(r.metric), op: r.op, value: Number(r.value), description: r.description || '' })))); } });
    R.add({ id: 'telemetry.listeners', method: 'get', path: '/telemetry/listeners', scopes: ['integrations:read'], tags: ['Telemetry'], summary: 'Running protocol listeners (MQTT broker, OCPP central system, Modbus pollers)', handler: (req, res) => res.json(t().listeners()) });
    R.add({ id: 'telemetry.startListener', method: 'post', path: '/telemetry/listeners', scopes: ['integrations:manage'], tags: ['Telemetry'], summary: 'Start a listener', body: { type: 'object', required: ['kind'], properties: { kind: { type: 'string', enum: ['mqtt', 'ocpp', 'modbus'] }, port: { type: 'integer' }, host: { type: 'string' }, config: { type: 'object', additionalProperties: true } } }, responses: { 201: { description: 'Started' } }, handler: async (req, res) => res.status(201).json(await t().startListener({ ...(req.body || {}), namespace: req.namespace })) });
    R.add({ id: 'telemetry.stopListener', method: 'delete', path: '/telemetry/listeners/:id', scopes: ['integrations:manage'], tags: ['Telemetry'], summary: 'Stop a listener', params: { id: { type: 'string' } }, responses: { 204: { description: 'Stopped' } }, handler: async (req, res) => { await t().stopListener(req.params.id); res.status(204).end(); } });
    R.add({ id: 'telemetry.sunspecDecode', method: 'post', path: '/telemetry/sunspec/decode', scopes: ['telemetry:read'], tags: ['Telemetry'], summary: 'Decode a SunSpec register block (model 1/101/103/160/802) into named, scaled values', body: { type: 'object', required: ['model', 'registers'], properties: { model: { type: 'integer', example: 103 }, registers: { type: 'array', items: { type: 'integer' } } } }, handler: (req, res) => { const { decodeModel } = require('./sunspec'); const { model, registers } = req.body || {}; if (!Array.isArray(registers)) throw ApiError.validation({ registers: 'An array of 16-bit register values is required' }); res.json(decodeModel(Number(model), registers)); } });
    R.add({ id: 'telemetry.sunspecModels', method: 'get', path: '/telemetry/sunspec/models', scopes: ['telemetry:read'], tags: ['Telemetry'], summary: 'Supported SunSpec models and their point maps', handler: (req, res) => { const { MODELS } = require('./sunspec'); res.json(Object.fromEntries(Object.entries(MODELS).map(([id, m]) => [id, { name: m.name, length: m.length, points: m.points.map((p) => ({ name: p.name, offset: p.offset, type: p.type, sf: p.sf || null, units: p.units || null })) }]))); } });
    R.add({ id: 'telemetry.chargers', method: 'get', path: '/telemetry/chargers', scopes: ['telemetry:read'], tags: ['Telemetry'], summary: 'OCPP charge points, connector status and transactions', handler: (req, res) => res.json(t().chargers(req.namespace)) });
    R.add({ id: 'telemetry.remoteStart', method: 'post', path: '/telemetry/chargers/:id/remote-start', scopes: ['telemetry:write'], tags: ['Telemetry'], summary: 'OCPP RemoteStartTransaction', params: { id: { type: 'string' } }, body: { type: 'object', required: ['idTag'], properties: { idTag: { type: 'string' }, connectorId: { type: 'integer' } } }, handler: async (req, res) => { const cs = t().ocppFor(req.params.id); if (!cs) throw ApiError.notFound('Connected charger'); res.json(await cs.call(req.params.id, 'RemoteStartTransaction', { idTag: String(req.body.idTag), connectorId: req.body.connectorId || 1 })); } });
    R.add({ id: 'telemetry.remoteStop', method: 'post', path: '/telemetry/chargers/:id/remote-stop', scopes: ['telemetry:write'], tags: ['Telemetry'], summary: 'OCPP RemoteStopTransaction', params: { id: { type: 'string' } }, body: { type: 'object', required: ['transactionId'], properties: { transactionId: { type: 'integer' } } }, handler: async (req, res) => { const cs = t().ocppFor(req.params.id); if (!cs) throw ApiError.notFound('Connected charger'); res.json(await cs.call(req.params.id, 'RemoteStopTransaction', { transactionId: Number(req.body.transactionId) })); } });
}

module.exports = { createTelemetry, defineRoutes, DEFAULT_RULES };
