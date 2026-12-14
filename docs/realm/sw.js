/* SolarFlow Realm service worker (programme items 751–770).
 * - Versioned precache of the shell (HTML, CSS, bootstrap modules, manifest).
 * - Navigations: network first, cache fallback, then an inline offline page.
 * - Realm code (modules and CSS): network first, cache fallback – a new release is seen on the first load, and the last good copy still runs offline.
 * - Data (JSON under /data, library markdown): stale-while-revalidate.
 * - Models (assets/models, vendor three.js): cache first – they never change within a version.
 * - Messages: { type: 'skipWaiting' }, { type: 'version' }, { type: 'revoke' } (wipes every cache after a lost-device revocation).
 * Classic script (no ES module exports) so it registers on every browser; the pure routing table is exposed on `self.__SW` for tests.
 */
/* global self, caches, fetch, Response */
(function swMain(scope) {
    'use strict';
    var VERSION = 'realm-sw-2.13.0';
    var PRECACHE = VERSION + ':shell'; var DATA = VERSION + ':data'; var MODELS = VERSION + ':models';
    var SHELL = ['./', './index.html', './selftest.html', './css/realm.css', './manifest.webmanifest', './js/app.js', './js/shell.js', './js/modules.js', './js/core/context.js', './js/core/ui.js', './js/core/offline.js', '../favicon.svg', '../solarflow-config.js'];
    var OFFLINE_HTML = '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>SolarFlow Realm – offline</title><body style="background:#0d1220;color:#e6ecff;font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:16px;text-align:center"><div role="main"><h1>You are offline</h1><p>The Realm shell was not cached yet, so it cannot start without a connection.</p><p>Open it once while online and it will work offline afterwards. Your queued changes are kept on this device and sync when you reconnect.</p><p><a href="./index.html" style="color:#8fd0ff">Try again</a></p></div></body></html>';

    /** Which strategy a request URL gets: 'shell' | 'code' | 'data' | 'models' | 'network'. Pure, so the Node tests can check the table. */
    function routeFor(url, mode) {
        var u = String(url);
        if (mode === 'navigate') return 'shell';
        if (/\/assets\/models\//.test(u) || /\/vendor\//.test(u)) return 'models';
        if (/\/realm\/(js|css)\//.test(u)) return 'code';
        if (/\/data\/.*\.(json|md|txt)(\?|$)/.test(u) || /\.webmanifest(\?|$)/.test(u)) return 'data';
        if (/\.(glb|gltf|bin|png|jpg|jpeg|webp|svg|woff2?)(\?|$)/.test(u)) return 'models';
        return 'network';
    }

    function precache() {
        return caches.open(PRECACHE).then(function (cache) {
            // Tolerate a missing optional file: cache what resolves, never fail the install on one 404.
            return Promise.all(SHELL.map(function (p) { return fetch(new Request(p, { cache: 'reload' })).then(function (r) { if (r && r.ok) return cache.put(p, r); return null; }).catch(function () { return null; }); }));
        });
    }
    function cleanOld() {
        return caches.keys().then(function (keys) { return Promise.all(keys.filter(function (k) { return k.indexOf(VERSION) !== 0 && k.indexOf('realm-sw-') === 0; }).map(function (k) { return caches.delete(k); })); });
    }
    function staleWhileRevalidate(req, cacheName) {
        return caches.open(cacheName).then(function (cache) {
            return cache.match(req).then(function (hit) {
                var refresh = fetch(req).then(function (res) { if (res && res.ok) cache.put(req, res.clone()); return res; }).catch(function () { return hit || offlineResponse(req); });
                return hit || refresh;
            });
        });
    }
    function cacheFirst(req, cacheName) {
        return caches.open(cacheName).then(function (cache) {
            return cache.match(req).then(function (hit) { if (hit) return hit; return fetch(req).then(function (res) { if (res && res.ok) cache.put(req, res.clone()); return res; }).catch(function () { return offlineResponse(req); }); });
        });
    }
    function networkFirst(req) {
        return fetch(req).then(function (res) { if (res && res.ok) caches.open(PRECACHE).then(function (c) { c.put(req, res.clone()); }); return res; })
            .catch(function () { return caches.match(req, { ignoreSearch: true }).then(function (hit) { return hit || caches.match('./index.html').then(function (idx) { return idx || offlineResponse(req); }); }); });
    }
    function codeFirst(req) {
        return fetch(req).then(function (res) { if (res && res.ok) { var copy = res.clone(); caches.open(DATA).then(function (c) { c.put(req, copy); }); } return res; })
            .catch(function () { return caches.match(req).then(function (hit) { return hit || offlineResponse(req); }); });
    }
    function offlineResponse(req) {
        var accept = (req && req.headers && req.headers.get && req.headers.get('accept')) || '';
        if (accept.indexOf('text/html') >= 0) return new Response(OFFLINE_HTML, { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
        return new Response(JSON.stringify({ offline: true, error: 'offline' }), { status: 503, headers: { 'Content-Type': 'application/json' } });
    }
    function handle(req) {
        var route = routeFor(req.url, req.mode);
        if (route === 'shell') return networkFirst(req);
        if (route === 'code') return codeFirst(req);
        if (route === 'data') return staleWhileRevalidate(req, DATA);
        if (route === 'models') return cacheFirst(req, MODELS);
        return fetch(req).catch(function () { return caches.match(req).then(function (hit) { return hit || offlineResponse(req); }); });
    }

    scope.__SW = { VERSION: VERSION, SHELL: SHELL, routeFor: routeFor, OFFLINE_HTML: OFFLINE_HTML };
    if (typeof scope.addEventListener !== 'function') return; // loaded outside a worker (tests)
    scope.addEventListener('install', function (e) { e.waitUntil(precache().then(function () { return scope.skipWaiting && scope.skipWaiting(); })); });
    scope.addEventListener('activate', function (e) { e.waitUntil(cleanOld().then(function () { return scope.clients && scope.clients.claim ? scope.clients.claim() : null; })); });
    scope.addEventListener('fetch', function (e) { if (e.request.method !== 'GET') return; if (!/^https?:/.test(e.request.url)) return; e.respondWith(handle(e.request)); });
    scope.addEventListener('message', function (e) {
        var d = e.data || {};
        if (d.type === 'skipWaiting' && scope.skipWaiting) scope.skipWaiting();
        if (d.type === 'version' && e.source && e.source.postMessage) e.source.postMessage({ type: 'version', version: VERSION });
        if (d.type === 'revoke') caches.keys().then(function (keys) { return Promise.all(keys.map(function (k) { return caches.delete(k); })); }).then(function () { if (e.source && e.source.postMessage) e.source.postMessage({ type: 'revoked', version: VERSION }); });
    });
}(typeof self !== 'undefined' ? self : globalThis));
