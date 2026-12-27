// The Account window in a real browser against the real server: register through the form, see the profile, set a
// time zone, look at the sign-ins tab, sign out and back in.
// Usage: node tests/browser/realm-account-live.js [screenshot.png]   (needs playwright; CHROMIUM_PATH optional)
/* global window, document */
const { chromium } = require('playwright');
const { startServer } = require('../helpers');

const shot = process.argv[2];
// Clicks go straight to the element: under software 3D rendering the wait for an element to hold still for two frames can outlast any timeout.
const tap = (page, selector) => page.evaluate((sel) => { const el = document.querySelector(sel); if (!el) throw new Error(`nothing matches ${sel}`); el.click(); }, selector);
const tapText = (page, text) => page.evaluate((label) => { const el = [...document.querySelectorAll('.window button, .win button, button')].find((b) => b.textContent.trim() === label); if (!el) throw new Error(`no button "${label}"`); el.click(); }, text);
const results = []; const check = (name, ok, detail = '') => { results.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` – ${detail}` : ''}`); };

(async () => {
    const { server, baseUrl } = await startServer();
    const gl = ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'];
    const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH, headless: false, args: ['--headless=new', '--no-sandbox', ...gl] } : { headless: true, args: gl });
    const errors = []; let page = null;
    try {
        page = await (await browser.newContext({ viewport: { width: 1200, height: 760 } })).newPage();
        page.setDefaultTimeout(60000); // the 3D world behind the window is drawn in software here, so the page answers slowly
        page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
        // The server's own content policy must not block anything the realm needs (WebAssembly decoders, embedded textures).
        page.on('console', (m) => { if (m.type() === 'error' && /Content Security Policy|Couldn't load texture/.test(m.text())) errors.push(`blocked: ${m.text().slice(0, 160)}`); });
        await page.goto(`${baseUrl}/realm/index.html`);
        await page.waitForSelector('#realm-title:not(.hidden)', { timeout: 30000 });
        await page.waitForFunction(() => window.GAME && window.GAME.engine.state.frames > 2, null, { timeout: 60000 });
        await tap(page, '#realm-play');
        await page.waitForSelector('#realm-dialogs .onboard', { timeout: 30000 });
        await page.fill('#realm-dialogs .onboard input >> nth=0', 'Ada'); await page.fill('#realm-dialogs .onboard input >> nth=1', 'Sunworks'); await page.fill('#realm-dialogs .onboard input >> nth=2', '3000');
        await tap(page, '#realm-dialogs .dialog-buttons .primary');
        await page.waitForFunction(() => window.REALM_READY, null, { timeout: 30000 });
        await page.keyboard.press('Escape'); await page.keyboard.press('Escape');
        check('served by the real server, so the realm knows its address', await page.evaluate((b) => window.REALM.cloud.base() === b, baseUrl));
        check('the Account button is in the menu', (await page.locator('.micro-btn[data-win="account"]').count()) === 1);
        await page.evaluate(() => window.REALM.open('account'));
        await page.waitForSelector('.account-register');
        check('signed out: sign-in and register forms shown', (await page.locator('.account-signin').count()) === 1);
        const email = `live-${Date.now().toString(36)}@example.test`; const password = 'a long enough pass phrase';
        await page.fill('.account-new-name', 'Ada Lovelace'); await page.fill('.account-new-email', email); await page.fill('.account-new-password', 'short');
        await tap(page, '.account-register button[type=submit]');
        await page.waitForSelector('.account-message');
        check('a weak password is refused with the server\'s reason', (await page.locator('.account-register').count()) === 1, await page.textContent('.account-message'));
        await page.fill('.account-new-name', 'Ada Lovelace'); await page.fill('.account-new-email', email); await page.fill('.account-new-password', password);
        await tap(page, '.account-register button[type=submit]');
        await page.waitForSelector('.account-identity');
        check('registered through the form and shown as signed in', (await page.textContent('.account-identity')) === 'Ada Lovelace');
        await page.selectOption('.account-timezone', 'Australia/Perth');
        await tapText(page, 'Save profile');
        await page.waitForFunction(() => /Profile saved/.test((document.querySelector('.account-message') || {}).textContent || ''), null);
        check('time zone saved on the server and shown back', (await page.inputValue('.account-timezone')) === 'Australia/Perth' && /there now/.test(await page.textContent('.window[data-win="account"], body')));
        check('the token is not in the saved realm', await page.evaluate(() => { const all = Object.keys(window.localStorage).map((k) => window.localStorage.getItem(k)).join(''); return !/eyJ[A-Za-z0-9_-]{10,}\./.test(all); }));
        await page.evaluate(() => window.REALM.open('account', { tab: 'sessions' }));
        await page.waitForSelector('.account-session');
        check('sign-ins tab lists this device and the history', (await page.locator('.account-session').count()) === 1 && (await page.locator('.account-login').count()) >= 1);
        if (shot) await page.screenshot({ path: shot });
        await page.evaluate(() => window.REALM.open('account', { tab: 'security' }));
        await page.waitForSelector('.account-staff-only');
        check('an ordinary account is told the security views are not for it', true);
        await page.evaluate(() => window.REALM.open('account', { tab: 'you' }));
        await tapText(page, 'Sign out');
        await page.waitForSelector('.account-signin');
        check('signed out; the email is remembered for next time', (await page.inputValue('.account-email')) === email);
        await page.fill('.account-password', password); await tap(page, '.account-signin button[type=submit]');
        await page.waitForSelector('.account-identity');
        check('signed in again through the form', (await page.textContent('.account-identity')) === 'Ada Lovelace');
        check('no page errors', errors.length === 0, errors.slice(0, 3).join(' | '));
    } catch (e) { check('run completed', false, e.message.split('\n').slice(0, 6).join(' | ')); if (shot && page) await page.screenshot({ path: shot }).catch(() => null); } finally { await browser.close(); await server.stop(); }
    const failed = results.filter((r) => !r.ok).length;
    console.log(`${results.length - failed}/${results.length} passed`);
    process.exit(failed ? 1 : 0);
})();
