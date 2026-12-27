/** Connector catalogue (830–840): every adapter keyed by id, with its kind. */
'use strict';

const list = [
    require('./accounting'), require('./crm'), require('./jobs'), require('./support'), require('./documents'),
    require('./esign'), require('./gis'), require('./weather'), require('./retailer'), require('./distributor'), require('./manufacturer')
];

const CONNECTORS = Object.fromEntries(list.map((c) => [c.id, c]));

function catalogue() { return list.map((c) => ({ id: c.id, kind: c.kind, name: c.name, docs: c.docs, credentials: c.credentialFields.map(({ key, label, secret = false, required = true }) => ({ key, label, secret, required })), capabilities: c.capabilities() })); }

function get(id) { return CONNECTORS[id] || null; }

module.exports = { CONNECTORS, catalogue, get, list };
