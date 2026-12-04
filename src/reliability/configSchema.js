/**
 * Startup configuration validation and secret readiness (items 903, 904).
 *
 * SCHEMA mirrors every key that src/config.js produces: its environment
 * variable, type, default and constraints. validateConfig() fails with one
 * clear message per offending key and also reports keys that exist in the
 * config object but not in the schema (so the two cannot silently diverge).
 * secretReadiness() lists missing secrets BY NAME ONLY: no values ever leave
 * this module.
 */
'use strict';

const path = require('path');

const MIN = 24 * 60 * 1000;
const S = (env, type, def, extra = {}) => ({ env, type, default: def, ...extra });

/** Dotted config key -> descriptor. `derived` keys are computed, not read from the environment. */
const SCHEMA = {
    env: S('NODE_ENV', 'enum', 'development', { values: ['development', 'test', 'staging', 'production'] }),
    isProduction: S(null, 'bool', false, { derived: true }),
    port: S('PORT', 'int', 3000, { min: 0, max: 65535 }),
    host: S('HOST', 'string', '0.0.0.0', { nonEmpty: true }),
    trustProxy: S('TRUST_PROXY', 'bool', false),
    logLevel: S('LOG_LEVEL', 'enum', 'debug', { values: ['error', 'warn', 'info', 'http', 'verbose', 'debug', 'silly'] }),
    rootDir: S(null, 'path', null, { derived: true }),
    docsDir: S(null, 'path', null, { derived: true }),
    dataDir: S('DATA_DIR', 'path', null, { derived: true }),
    logsDir: S('LOG_DIR', 'path', null, { derived: true }),

    'database.url': S('DATABASE_URL', 'string', '', { secret: true, pattern: /^(postgres(ql)?:\/\/.+)?$/, patternHint: 'postgres://user:pass@host:port/db' }),
    'database.enabled': S('DATABASE_ENABLED', 'bool', false),
    'database.ssl': S('DATABASE_SSL', 'bool', false),
    'database.sslInsecure': S('DATABASE_SSL_INSECURE', 'bool', false),
    'database.poolMax': S('DATABASE_POOL_MAX', 'int', 10, { min: 1, max: 500 }),
    'database.connectionTimeoutMs': S('DATABASE_CONNECT_TIMEOUT_MS', 'int', 5000, { min: 100 }),
    'database.retryDelayMs': S('DATABASE_RETRY_DELAY_MS', 'int', 10000, { min: 100 }),
    'database.maxRetries': S('DATABASE_MAX_RETRIES', 'int', 0, { min: 0 }),

    'auth.jwtSecret': S('JWT_SECRET', 'string', null, { secret: true, minLength: 32 }),
    'auth.jwtExpiresIn': S('JWT_EXPIRES_IN', 'string', '24h', { pattern: /^\d+(ms|s|m|h|d|w|y)?$/, patternHint: 'a duration such as 24h or 3600' }),
    'auth.jwtIssuer': S('JWT_ISSUER', 'string', 'solarflow', { nonEmpty: true }),
    'auth.bcryptRounds': S('BCRYPT_ROUNDS', 'int', 12, { min: 4, max: 31 }),
    'auth.maxFailedLogins': S('MAX_FAILED_LOGINS', 'int', 5, { min: 1 }),
    'auth.lockoutMs': S('LOGIN_LOCKOUT_MS', 'int', 60 * 60 * 1000, { min: 1000 }),

    'cors.origins': S('CORS_ORIGIN', 'list', null, { derived: true, itemPattern: /^https?:\/\/[^\s/]+$/, patternHint: 'origins like https://example.com' }),

    'rateLimit.windowMs': S('RATE_LIMIT_WINDOW_MS', 'int', 15 * 60 * 1000, { min: 1000 }),
    'rateLimit.max': S('RATE_LIMIT_MAX', 'int', 1000, { min: 1 }),
    'rateLimit.authMax': S('RATE_LIMIT_AUTH_MAX', 'int', 10, { min: 1 }),
    'rateLimit.modifyMax': S('RATE_LIMIT_MODIFY_MAX', 'int', 100, { min: 1 }),

    'state.allowAnonymousWrites': S('ALLOW_ANONYMOUS_STATE_WRITES', 'bool', false),
    'state.maxBytes': S('STATE_MAX_BYTES', 'int', 1024 * 1024, { min: 1024 }),

    'standards.allowRemoteFetch': S('STANDARDS_REMOTE_FETCH', 'bool', false),
    'standards.requestTimeoutMs': S('STANDARDS_REQUEST_TIMEOUT_MS', 'int', 10000, { min: 100 }),

    'business.token': S('BUSINESS_API_TOKEN', 'string', '', { secret: true, minLength: 16 }),
    'business.syncMinutes': S('BUSINESS_SYNC_MINUTES', 'int', 0, { min: 0 }),
    'business.requestTimeoutMs': S('BUSINESS_REQUEST_TIMEOUT_MS', 'int', 20000, { min: 100 }),
    'business.company.name': S('BUSINESS_NAME', 'string', ''),
    'business.company.domains': S('BUSINESS_DOMAINS', 'list', []),
    'business.company.timezone': S('BUSINESS_TIMEZONE', 'string', 'Australia/Sydney', { nonEmpty: true }),
    'business.servicem8.apiKey': S('SERVICEM8_API_KEY', 'string', '', { secret: true, group: 'servicem8' }),
    'business.servicem8.email': S('SERVICEM8_EMAIL', 'string', '', { group: 'servicem8' }),
    'business.servicem8.password': S('SERVICEM8_PASSWORD', 'string', '', { secret: true, group: 'servicem8' }),
    'business.servicem8.maxJobs': S('SERVICEM8_MAX_JOBS', 'int', 5000, { min: 1 }),
    'business.xero.clientId': S('XERO_CLIENT_ID', 'string', '', { group: 'xero' }),
    'business.xero.clientSecret': S('XERO_CLIENT_SECRET', 'string', '', { secret: true, group: 'xero' }),
    'business.xero.tenantId': S('XERO_TENANT_ID', 'string', '', { group: 'xero' }),
    'business.xero.months': S('XERO_MONTHS', 'int', 12, { min: 1, max: 120 }),
    'business.google.serviceAccount': S('GOOGLE_SERVICE_ACCOUNT_JSON', 'string', '', { secret: true, group: 'google' }),
    'business.google.subject': S('GOOGLE_IMPERSONATE', 'string', '', { group: 'google' }),
    'business.google.allUsers': S('GOOGLE_ALL_USERS', 'bool', false),
    'business.google.oauthClientId': S('GOOGLE_OAUTH_CLIENT_ID', 'string', '', { group: 'google-oauth' }),
    'business.google.oauthClientSecret': S('GOOGLE_OAUTH_CLIENT_SECRET', 'string', '', { secret: true, group: 'google-oauth' }),
    'business.google.oauthRefreshToken': S('GOOGLE_OAUTH_REFRESH_TOKEN', 'string', '', { secret: true, group: 'google-oauth' }),
    'business.google.handoverFolderId': S('GOOGLE_HANDOVER_FOLDER_ID', 'string', ''),
    'business.google.calendarId': S('GOOGLE_CALENDAR_ID', 'string', 'primary', { nonEmpty: true }),
    'business.google.mailQuery': S('GOOGLE_MAIL_QUERY', 'string', 'newer_than:365d -category:promotions -category:social'),
    'business.google.mailMaxThreads': S('GOOGLE_MAIL_MAX_THREADS', 'int', 2000, { min: 1 }),
    'business.bank.feedUrl': S('BANK_FEED_URL', 'string', '', { group: 'bank', pattern: /^(https?:\/\/.+)?$/, patternHint: 'an http(s) URL' }),
    'business.bank.feedToken': S('BANK_FEED_TOKEN', 'string', '', { secret: true, group: 'bank' }),
    'business.meta.accessToken': S('META_ACCESS_TOKEN', 'string', '', { secret: true, group: 'meta' }),
    'business.meta.pageIds': S('META_PAGE_IDS', 'list', [], { group: 'meta' }),
    'business.meta.igUserIds': S('META_IG_USER_IDS', 'list', []),
    'business.meta.maxPosts': S('META_MAX_POSTS', 'int', 200, { min: 1 }),
    'business.meta.maxCommentPosts': S('META_MAX_COMMENT_POSTS', 'int', 40, { min: 0 }),
    'business.meta.maxInsightPosts': S('META_MAX_INSIGHT_POSTS', 'int', 30, { min: 0 }),
    'business.meta.allowPublish': S('META_ALLOW_PUBLISH', 'bool', false),

    'websocket.heartbeatMs': S('WS_HEARTBEAT_MS', 'int', 30000, { min: 1000 }),
    'websocket.maxPayloadBytes': S('WS_MAX_PAYLOAD_BYTES', 'int', 64 * 1024, { min: 1024 }),

    bodyLimit: S('BODY_LIMIT', 'string', '1mb', { pattern: /^\d+(\.\d+)?\s*(b|kb|mb|gb)?$/i, patternHint: 'a size such as 1mb' }),
    shutdownTimeoutMs: S('SHUTDOWN_TIMEOUT_MS', 'int', 10000, { min: 0, max: 10 * MIN }),
    version: S(null, 'string', null, { derived: true, pattern: /^\d+\.\d+\.\d+/, patternHint: 'package.json semver' })
};

/**
 * Secrets the server may need, each with the condition under which it is
 * REQUIRED (otherwise it is optional and merely reported as absent). The
 * condition only ever sees the config object, never raw environment values.
 */
const SECRETS = [
    { key: 'auth.jwtSecret', requiredWhen: () => true, purpose: 'signing user sessions' },
    { key: 'database.url', requiredWhen: (c) => c.database.enabled, purpose: 'PostgreSQL persistence (DATABASE_ENABLED is on)' },
    { key: 'business.token', requiredWhen: (c) => c.business.syncMinutes > 0, purpose: 'business API bearer token (scheduled sync is on)' },
    { key: 'business.servicem8.apiKey', requiredWhen: (c) => Boolean(c.business.servicem8.email || c.business.servicem8.password), purpose: 'ServiceM8 sync' },
    { key: 'business.servicem8.password', requiredWhen: (c) => Boolean(c.business.servicem8.email), purpose: 'ServiceM8 sync' },
    { key: 'business.xero.clientSecret', requiredWhen: (c) => Boolean(c.business.xero.clientId || c.business.xero.tenantId), purpose: 'Xero sync' },
    { key: 'business.google.serviceAccount', requiredWhen: (c) => Boolean(c.business.google.subject || c.business.google.allUsers), purpose: 'Google Workspace sync' },
    { key: 'business.google.oauthClientSecret', requiredWhen: (c) => Boolean(c.business.google.oauthClientId), purpose: 'Google OAuth' },
    { key: 'business.google.oauthRefreshToken', requiredWhen: (c) => Boolean(c.business.google.oauthClientId), purpose: 'Google OAuth' },
    { key: 'business.bank.feedToken', requiredWhen: (c) => Boolean(c.business.bank.feedUrl), purpose: 'bank feed' },
    { key: 'business.meta.accessToken', requiredWhen: (c) => c.business.meta.pageIds.length > 0 || c.business.meta.allowPublish, purpose: 'Meta pages' },
    { key: 'backup.encryptionKey', env: 'BACKUP_ENCRYPTION_KEY', requiredWhen: (c) => c.isProduction, purpose: 'AES-256-GCM backup encryption', external: true }
];

function getPath(obj, key) {
    return key.split('.').reduce((o, part) => (o == null ? undefined : o[part]), obj);
}

function leafKeys(obj, prefix = '') {
    const keys = [];
    for (const [k, v] of Object.entries(obj)) {
        const full = prefix ? `${prefix}.${k}` : k;
        if (v && typeof v === 'object' && !Array.isArray(v)) keys.push(...leafKeys(v, full));
        else keys.push(full);
    }
    return keys;
}

function describe(desc) {
    return desc.env ? `${desc.env}` : '(derived)';
}

/**
 * Validates a config object against SCHEMA. Returns { ok, errors, warnings,
 * unknownKeys, checked }. Every error names the key AND its environment
 * variable so an operator can fix it without reading the code.
 */
function validateConfig(config, { env = process.env, production = Boolean(config && config.isProduction) } = {}) {
    const errors = [];
    const warnings = [];
    if (!config || typeof config !== 'object') return { ok: false, errors: [{ key: '', message: 'config is not an object' }], warnings, unknownKeys: [], checked: 0 };

    for (const [key, desc] of Object.entries(SCHEMA)) {
        const value = getPath(config, key);
        const where = describe(desc);
        const fail = (message) => errors.push({ key, env: desc.env, message: `${key} (${where}): ${message}` });
        if (value === undefined) { fail('is missing from config'); continue; }
        if (desc.env && env[desc.env] !== undefined && env[desc.env] !== '' && desc.type === 'int' && !/^-?\d+$/.test(String(env[desc.env]).trim())) {
            fail(`environment value "${String(env[desc.env]).slice(0, 20)}" is not an integer; the default ${desc.default} is in use`);
        }
        if (desc.env && env[desc.env] !== undefined && env[desc.env] !== '' && desc.type === 'bool' && !['1', '0', 'true', 'false', 'yes', 'no', 'on', 'off'].includes(String(env[desc.env]).toLowerCase())) {
            fail(`environment value "${String(env[desc.env]).slice(0, 20)}" is not a boolean (use true/false)`);
        }
        switch (desc.type) {
            case 'int':
                if (!Number.isInteger(value)) { fail(`expected an integer, got ${typeof value}`); break; }
                if (desc.min !== undefined && value < desc.min) fail(`must be >= ${desc.min}, got ${value}`);
                if (desc.max !== undefined && value > desc.max) fail(`must be <= ${desc.max}, got ${value}`);
                break;
            case 'bool':
                if (typeof value !== 'boolean') fail(`expected a boolean, got ${typeof value}`);
                break;
            case 'enum':
                if (!desc.values.includes(value)) fail(`must be one of ${desc.values.join(', ')}, got "${value}"`);
                break;
            case 'list':
                if (!Array.isArray(value)) { fail('expected a list'); break; }
                if (desc.itemPattern) value.forEach((item) => { if (!desc.itemPattern.test(String(item))) fail(`"${item}" is not ${desc.patternHint}`); });
                break;
            case 'path':
                if (typeof value !== 'string' || !path.isAbsolute(value)) fail('must be an absolute path');
                break;
            case 'string':
            default:
                if (typeof value !== 'string') { fail(`expected a string, got ${typeof value}`); break; }
                if (desc.nonEmpty && !value.trim()) fail('must not be empty');
                if (desc.minLength && value && value.length < desc.minLength) fail(desc.secret ? `must be at least ${desc.minLength} characters` : `must be at least ${desc.minLength} characters, got ${value.length}`);
                if (desc.pattern && !desc.pattern.test(value)) fail(`must be ${desc.patternHint || 'in the expected format'}${desc.secret ? '' : `, got "${value.slice(0, 40)}"`}`);
                break;
        }
    }

    // Cross-field rules with clear operator guidance.
    if (config.database && config.database.enabled && !config.database.url) errors.push({ key: 'database.url', env: 'DATABASE_URL', message: 'database.url (DATABASE_URL): required because DATABASE_ENABLED is on' });
    if (config.database && config.database.sslInsecure && production) warnings.push('DATABASE_SSL_INSECURE is on in production: certificate validation is disabled');
    if (config.state && config.state.allowAnonymousWrites && production) warnings.push('ALLOW_ANONYMOUS_STATE_WRITES is on in production: anyone can overwrite shared state');
    if (config.cors && Array.isArray(config.cors.origins) && production && config.cors.origins.some((o) => /localhost|127\.0\.0\.1/.test(o))) warnings.push('CORS_ORIGIN allows localhost in production');
    if (config.business && config.business.meta && config.business.meta.allowPublish && !config.business.meta.accessToken) warnings.push('META_ALLOW_PUBLISH is on without META_ACCESS_TOKEN');

    const unknownKeys = leafKeys(config).filter((k) => !SCHEMA[k]);
    for (const k of unknownKeys) warnings.push(`config key "${k}" is not described in the reliability schema`);
    return { ok: errors.length === 0, errors, warnings, unknownKeys, checked: Object.keys(SCHEMA).length };
}

/** Throws a single error listing every problem; for use at startup. */
function assertValidConfig(config, options) {
    const report = validateConfig(config, options);
    if (!report.ok) {
        const error = new Error(`Configuration invalid (${report.errors.length} problem${report.errors.length === 1 ? '' : 's'}):\n  - ${report.errors.map((e) => e.message).join('\n  - ')}`);
        error.report = report;
        throw error;
    }
    return report;
}

/**
 * Secret readiness: which secrets are present, which required ones are
 * missing. Returns names (env variables) only; never any value or length.
 */
function secretReadiness(config, { env = process.env } = {}) {
    const present = [];
    const missing = [];
    const optionalMissing = [];
    for (const secret of SECRETS) {
        const desc = SCHEMA[secret.key];
        const name = secret.env || (desc && desc.env) || secret.key;
        const value = secret.external ? env[name] : getPath(config, secret.key);
        const has = typeof value === 'string' ? value.trim().length > 0 : Boolean(value);
        let required = false;
        try { required = Boolean(secret.requiredWhen(config)); } catch (error) { required = false; }
        const entry = { name, key: secret.key, purpose: secret.purpose, required };
        if (has) present.push(entry);
        else if (required) missing.push(entry);
        else optionalMissing.push(entry);
    }
    return { ready: missing.length === 0, present: present.map((e) => e.name), missing, optionalMissing: optionalMissing.map((e) => e.name), checked: SECRETS.length };
}

/** Default values per key (for drift detection), with the env name alongside. */
function defaults() {
    const out = {};
    for (const [key, desc] of Object.entries(SCHEMA)) if (!desc.derived) out[key] = { env: desc.env, default: desc.default, secret: Boolean(desc.secret) };
    return out;
}

function isSecretKey(key) {
    const desc = SCHEMA[key];
    return Boolean(desc && desc.secret);
}

module.exports = { SCHEMA, SECRETS, validateConfig, assertValidConfig, secretReadiness, defaults, isSecretKey, getPath, leafKeys };
