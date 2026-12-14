/**
 * Integration platform area: mounts the versioned public API at /api/v1.
 *
 *   mount(app, deps) → { stop(), registry, services }
 *
 * deps = { security, store, config, logger, ... } as server.js provides. Every
 * request through /api/v1 gets a correlation id, bearer authentication
 * (integration token or user JWT), scope checks, per-token rate limiting,
 * usage accounting, deprecation headers and the single error envelope.
 */
'use strict';

const express = require('express');
const { PlatformStore } = require('./store');
const { RouteRegistry, docsHtml, BASE_PATH } = require('./registry');
const { correlation, errorHandler, notFoundHandler, ApiError } = require('./errors');
const { CredentialService, DEFAULT_POLICY } = require('./credentials');
const { idempotency, sweepIdempotency, OperationService } = require('./operations');
const { WebhookService } = require('./webhooks');
const { IntegrationService } = require('./integrations');
const { ImportService } = require('./csv');
const { defineRoutes } = require('./api');
const telemetry = require('./protocols/telemetry');

function mount(app, deps = {}, options = {}) {
    const { security = null, logger = console, config = {} } = deps;
    const now = options.now || (() => Date.now());
    const store = new PlatformStore(deps.store || null);
    const secret = (config.auth && config.auth.jwtSecret) || options.secret || 'solarflow-platform';
    const credentials = new CredentialService(store, { security, now });
    const webhooks = new WebhookService(store, { now, logger, baseDelayMs: options.webhookBaseDelayMs || 1000, maxDelayMs: options.webhookMaxDelayMs || 3600000, timeoutMs: options.webhookTimeoutMs || 10000, allowPrivate: options.allowPrivateWebhooks !== undefined ? options.allowPrivateWebhooks : (config.env !== 'production') });
    const operations = new OperationService(store, { now, logger });
    const integrations = new IntegrationService(store, { secret, credentials, webhooks, http: options.connectorHttp, now, logger });
    const imports = new ImportService(store, { now });
    const registry = new RouteRegistry({ title: 'SolarFlow Integration API', version: config.version || '1.0.0', basePath: BASE_PATH, description: 'Versioned public API for integrations: projects, webhooks, connectors, imports and usage. Every error is { error: { code, message, details, requestId } }.' });
    const services = { store, credentials, webhooks, operations, integrations, imports, registry, now, cursorSecret: secret, policy: (name) => store.setting(name, DEFAULT_POLICY[name]), telemetry: null };
    services.telemetry = telemetry.createTelemetry(store, { webhooks, now, logger, options });

    const ready = store.load().then(() => { sweepIdempotency(store, now()); }).catch((e) => logger.error && logger.error('platform store failed to load', { message: e.message }));

    defineRoutes(registry, services);
    telemetry.defineRoutes(registry, services);

    const router = express.Router();
    router.use(correlation());
    router.use(express.json({ limit: options.bodyLimit || '5mb' }));
    router.use(express.text({ type: ['text/csv', 'text/plain'], limit: options.bodyLimit || '20mb' }));
    router.use((req, res, next) => { ready.then(() => next(), next); });
    // Usage accounting for every bound route (routeId is set by the per-route middleware below).
    router.use((req, res, next) => { const started = now(); res.on('finish', () => { if (req.routeId) credentials.recordUsage(req.auth || null, req.routeId, res.statusCode, now() - started); }); next(); });

    router.get('/openapi.json', (req, res) => res.json(registry.toOpenApi({ serverUrl: BASE_PATH, noticeDays: services.policy('api.deprecationNoticeDays') })));
    router.get('/docs', (req, res) => { res.setHeader('Content-Type', 'text/html; charset=utf-8'); res.send(docsHtml({ specUrl: `${BASE_PATH}/openapi.json`, title: registry.title })); });

    registry.bind(router, {
        policy: () => ({ deprecationNoticeDays: services.policy('api.deprecationNoticeDays') }),
        middlewareFor: (route) => {
            const stack = [(req, res, next) => { req.routeId = route.id; next(); }];
            if (route.auth) stack.push((req, res, next) => {
                const header = req.get('Authorization') || '';
                const bearer = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
                let auth;
                try { auth = credentials.authenticate(bearer); } catch (e) { return next(e.status === 401 && !e.code ? ApiError.unauthorized(e.message) : e); }
                req.auth = auth;
                const wanted = String(req.get('X-SolarFlow-Environment') || '').toLowerCase();
                req.namespace = auth.kind === 'token' ? auth.namespace : (wanted === 'sandbox' ? 'sandbox' : 'live');
                res.setHeader('X-SolarFlow-Environment', req.namespace);
                if (auth.viaGrace) res.setHeader('X-SolarFlow-Token-Rotation', 'grace-period');
                try { for (const [k, v] of Object.entries(credentials.rateLimit(auth))) res.setHeader(k, v); } catch (e) { return next(e); }
                try { credentials.requireScopes(auth, route.scopes || []); } catch (e) { return next(e); }
                next();
            });
            else stack.push((req, res, next) => { req.namespace = 'live'; next(); });
            if (route.idempotent) stack.push(idempotency(store, route.id, { now }));
            return stack;
        }
    });

    router.use(notFoundHandler());
    router.use(errorHandler(logger));
    app.use(BASE_PATH, router);

    if (options.startWorkers !== false) { webhooks.start(options.webhookIntervalMs || 1000); integrations.startMonitor(options.healthIntervalMs || 5 * 60 * 1000); }
    const sweeper = setInterval(() => sweepIdempotency(store, now()), 10 * 60 * 1000); sweeper.unref();

    return {
        registry, services, ready,
        async stop() { webhooks.stop(); integrations.stopMonitor(); clearInterval(sweeper); await services.telemetry.stop(); await store.save(); }
    };
}

module.exports = { mount, BASE_PATH };
