/** SolarFlow Realm – bootstrap: the 3D game plus the window system as its UI. */
import { createContext } from './core/context.js';
import { loadAll } from './modules.js';
import { registerWindows, mountShell, restoreSession, showOnboarding, startAutosave } from './shell.js';
import { toast } from './core/ui.js';
import { installA11y } from './core/a11y.js';
import { createOffline } from './core/offline.js';
import { startAutomation } from './core/automation.js';

async function boot() {
    const root = document.getElementById('realm-desktop');
    let storage = null;
    try { storage = window.localStorage; storage.setItem('__realm_probe', '1'); storage.removeItem('__realm_probe'); } catch (error) { storage = null; }
    const ctx = createContext({ storage, root });
    window.REALM = ctx;
    const modules = await loadAll();
    registerWindows(ctx, modules);
    mountShell(ctx, { top: document.getElementById('realm-top'), bottom: document.getElementById('realm-bottom'), minimap: document.getElementById('realm-minimap'), dock: document.getElementById('realm-dock') });
    // Keyboard, screen-reader and caption support; offline queue and vault; notifications and workflows that run themselves.
    try { ctx.a11y = installA11y(ctx); } catch (error) { console.warn('accessibility layer', error); }
    try { ctx.offline = createOffline(ctx); } catch (error) { console.warn('offline layer', error); }
    try { ctx.automation = startAutomation(ctx); } catch (error) { console.warn('automation', error); }
    ctx.store.set('stats.sessions', (ctx.store.get('stats.sessions') || 0) + 1);
    // Data sits beside the realm folder; resolve it from this module so the realm runs from any page (its own, or the artifact's root page).
    const DATA = new URL('../../data/', import.meta.url).href;
    ctx.dataUrl = DATA;
    ctx.loadProducts(`${DATA}cec-products.json`);
    ctx.loadLibrary(`${DATA}knowledge`);
    ctx.loadProgramme(`${DATA}programme.json`);
    // A sealed real-business snapshot shipped next to the site: offer to unseal it until a model is loaded.
    ctx.business.probeShipped(`${DATA}business-snapshot.enc.json`).then((url) => { if (url && !ctx.business.model) { ctx.refresh(); toast('Your sealed business snapshot is here – open Business (Shift+B) and unseal it with your passphrase', { kind: 'info', timeout: 9000 }); } });
    // The real business: model from the server (or the cached/imported snapshot), mirrored into the world as houses and quests.
    ctx.business.load().then((model) => { if (model) { const r = ctx.business.syncWorld(); ctx.saveWorld(); if (r.created) toast(`${r.created} real sites added to Solarhaven`, { kind: 'ok' }); ctx.refresh(); } }).catch((error) => console.warn('business model unavailable', error));
    ctx.bus.on('business:loaded', () => { const r = ctx.business.syncWorld(); ctx.saveWorld(); ctx.refresh(); if (r.created) toast(`${r.created} real sites added to Solarhaven`, { kind: 'ok' }); });
    if (!storage) toast('Browser storage is unavailable – progress will not persist', { kind: 'warn', timeout: 8000 });

    // The live bridge: inside a Claude artifact the page can read the owner's real connectors and ask Claude.
    ctx.live.connect().then(async (live) => {
        if (!live.available) return;
        ctx.refresh();
        if (live.canSync && ctx.store.get('live.enabled')) { const r = await live.sync(); if (r.ok) toast(`Live business synced: ${r.jobs} jobs, ${r.invoices} invoices, ${r.findings} findings`, { kind: 'ok', timeout: 6000 }); }
        else toast('Your real business can be connected here – open Live (Alt+L) and press Connect', { kind: 'info', timeout: 9000 });
    }).catch((error) => console.warn('live bridge', error));
    ctx.bus.on('business:loaded', () => { ctx.world.workforce.sweep(ctx.world, { findings: ctx.world.findings || [] }); });

    // The world
    let game = null;
    const title = document.getElementById('realm-title'); const play = document.getElementById('realm-play'); const loading = document.getElementById('realm-loading');
    try {
        const { startGame } = await import('./game/game.js');
        game = startGame(ctx, { canvas: document.getElementById('realm-game'), overlayHost: document.getElementById('realm-overlay'), minimapHost: document.getElementById('realm-minimap'), trackerHost: document.getElementById('realm-tracker') });
        window.GAME = game;
        loading.textContent = `World ready · ${ctx.world.agents.length} crew in town`;
    } catch (error) {
        console.error(error);
        document.body.classList.remove('game');
        loading.textContent = `3D world unavailable (${error.message}). The workstation still works.`;
    }
    const enter = async () => {
        title.classList.add('hidden');
        document.getElementById('realm-game').focus();
        if (!ctx.store.get('onboarding.done')) await showOnboarding(ctx);
        else { restoreSession(ctx); toast(ctx.t('toast.welcome', { name: ctx.profile().name }), { kind: 'ok', timeout: 2500 }); }
        startAutosave(ctx);
        ctx.clock.start();
        window.REALM_READY = true;
        if (ctx.live.available && !ctx.store.get('live.enabled')) ctx.open('live');
        // The installable, works-offline shell only makes sense on the realm's own page over http(s); an artifact frame has no service worker.
        if (ctx.offline && /^https?:$/.test(location.protocol) && /\/realm\/(index\.html)?$/.test(location.pathname) && !ctx.live.available) ctx.offline.start().catch((error) => console.warn('offline start', error));
        const open = new URLSearchParams(location.search).get('open'); if (open && ctx.wm.has(open)) ctx.open(open);
    };
    play.addEventListener('click', enter);
    if (new URLSearchParams(location.search).has('autoplay')) enter();
}

boot().catch((error) => {
    console.error(error);
    const el = document.createElement('div');
    el.style.cssText = 'position:fixed;inset:0;display:flex;align-items:center;justify-content:center;background:#0d1220;color:#ff5f6d;font-family:sans-serif;padding:20px;text-align:center;z-index:99';
    el.innerHTML = `<div><h2>SolarFlow Realm failed to start</h2><p>${String(error && error.message || error).replace(/</g, '&lt;')}</p><p>Try a current browser (ES modules, WebGL) and reload.</p></div>`;
    document.body.append(el);
});
