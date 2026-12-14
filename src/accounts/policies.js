/**
 * Account policies: the tunable settings the realm exposes as `auth.*`,
 * `session.*`, `org.*` and `profile.*` policies, stored per organisation
 * with platform-wide defaults. Values are validated against the definition.
 */
'use strict';

const { HttpError } = require('./store');

const DEFINITIONS = {
    'session.timeoutMinutes': { type: 'number', default: 60, min: 5, max: 1440 },
    'session.absoluteHours': { type: 'number', default: 24 * 7, min: 1, max: 24 * 90 },
    'auth.mfaRequired': { type: 'bool', default: false },
    'auth.passkeys': { type: 'bool', default: true },
    'auth.recoveryCodes': { type: 'number', default: 8, min: 4, max: 16 },
    'auth.inviteExpiryDays': { type: 'number', default: 7, min: 1, max: 90 },
    'auth.inviteDomainsOnly': { type: 'bool', default: false },
    'auth.inactiveSuspendDays': { type: 'number', default: 90, min: 30, max: 730 },
    'auth.trustedDeviceDays': { type: 'number', default: 30, min: 1, max: 365 },
    'auth.deletionCoolingOffDays': { type: 'number', default: 14, min: 0, max: 90 },
    'auth.breakGlassMinutes': { type: 'number', default: 60, min: 5, max: 720 },
    'org.autoProvision': { type: 'bool', default: false },
    'profile.timezone': { type: 'string', default: 'Australia/Sydney' },
    'profile.language': { type: 'string', default: 'en-AU' }
};

class PolicyService {
    constructor(store) {
        this.store = store;
        this.settings = store.collection('settings');
    }

    static definitions() { return DEFINITIONS; }

    coerce(key, value) {
        const def = DEFINITIONS[key];
        if (!def) throw new HttpError(400, `Unknown policy ${key}`);
        if (def.type === 'bool') return value === true || value === 'true' || value === 1 || value === '1';
        if (def.type === 'number') {
            const n = Number(value);
            if (!Number.isFinite(n)) throw new HttpError(400, `${key} must be a number`);
            if (n < def.min || n > def.max) throw new HttpError(400, `${key} must be between ${def.min} and ${def.max}`);
            return n;
        }
        if (typeof value !== 'string' || !value.trim()) throw new HttpError(400, `${key} must be a string`);
        return value.trim();
    }

    /** Effective value: org override → platform override → definition default. */
    get(key, orgId = null) {
        const def = DEFINITIONS[key];
        if (!def) throw new HttpError(400, `Unknown policy ${key}`);
        const org = orgId ? this.settings.get(`org:${orgId}`) : null;
        if (org && org.values && key in org.values) return org.values[key];
        const platform = this.settings.get('platform');
        if (platform && platform.values && key in platform.values) return platform.values[key];
        return def.default;
    }

    all(orgId = null) {
        const out = {};
        for (const key of Object.keys(DEFINITIONS)) out[key] = this.get(key, orgId);
        return out;
    }

    async set(key, value, orgId = null) {
        const coerced = this.coerce(key, value);
        const id = orgId ? `org:${orgId}` : 'platform';
        const record = this.settings.get(id) || { id, values: {} };
        record.values = { ...record.values, [key]: coerced };
        record.updatedAt = this.store.iso();
        await this.settings.put(record);
        return coerced;
    }
}

module.exports = { PolicyService, DEFINITIONS };
