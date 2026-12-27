/**
 * Account: sign in to the SolarFlow server from inside the realm, look after
 * your profile (name, photo, time zone), see where you are signed in and the
 * history of sign-ins, and – for administrators and auditors – the server's
 * security events and service objectives.
 *
 * Everything here talks to the server (core/account.js). Without a server
 * address the window says so and offers a place to set one; nothing is
 * simulated.
 */
import { h, button, badge, select, empty, toast, field, sparkline, kv } from '../core/ui.js';
import { createAccount, safePhoto, timezones, describeDevice, fakeAccountServer } from '../core/account.js';
import { section, row, grid, statCard } from './_shared.js';
import { makeTestCtx, openWindow, q, qa } from './_testing.js';

/** One client and one view state per realm context. */
const VIEWS = new WeakMap();
export function accountOf(ctx) { if (!ctx.account) ctx.account = createAccount({ store: ctx.store, base: () => ctx.cloud.base() }); return ctx.account; }
function viewOf(ctx) { if (!VIEWS.has(ctx)) VIEWS.set(ctx, { me: null, sessions: null, history: null, security: null, objectives: null, status: null, needCode: false, message: null, adminError: null, loading: false }); return VIEWS.get(ctx); }
const say = (ctx, text, kind = 'info') => { viewOf(ctx).message = text ? { text, kind } : null; };
const when = (iso) => { const d = new Date(iso); return Number.isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 16).replace('T', ' '); };
const isStaff = (v) => Boolean(v.me && ['admin', 'auditor'].includes(v.me.user.role));

/* ------------------------------------------------------------------ actions (the buttons call these; so do the self-tests) */
/** Loads whatever the signed-in person can see. A dashboard they may not see is recorded as such, not as an error. */
export async function load(ctx) {
    const a = accountOf(ctx); const v = viewOf(ctx);
    if (!a.configured()) { ctx.refresh('account'); return v; }
    v.loading = true;
    try {
        v.status = await a.status();
        if (a.signedIn()) {
            try { v.me = await a.me(); } catch (e) { v.me = null; if (e.status !== 401) say(ctx, e.message, 'bad'); }
        } else v.me = null;
        if (v.me) {
            const [s, hist] = await Promise.all([a.sessions().catch(() => null), a.loginHistory().catch(() => null)]);
            v.sessions = s; v.history = hist; v.adminError = null;
            if (isStaff(v)) {
                const [sec, slo] = await Promise.all([a.securityEvents(24).catch((e) => ({ failed: e.message })), a.objectives().catch((e) => ({ failed: e.message }))]);
                v.security = sec.failed ? null : sec; v.objectives = slo.failed ? null : slo; v.adminError = sec.failed && slo.failed ? sec.failed : null;
                if (slo.failed && !sec.failed) v.objectivesNote = slo.failed; else v.objectivesNote = null;
            } else { v.security = null; v.objectives = null; }
        } else { v.sessions = null; v.history = null; v.security = null; v.objectives = null; }
    } finally { v.loading = false; }
    ctx.refresh('account');
    return v;
}
export async function signIn(ctx, { email, password, code }) {
    const a = accountOf(ctx); const v = viewOf(ctx);
    try {
        const out = await a.signIn({ email: String(email || '').trim(), password, code: code || undefined });
        if (out.mfaRequired) { v.needCode = true; say(ctx, 'Enter the 6-digit code from your authenticator app, then sign in again.', 'warn'); ctx.refresh('account'); return out; }
        v.needCode = false; say(ctx, out.flags && out.flags.length ? `Signed in. Noted on this sign-in: ${out.flags.join(', ')}.` : 'Signed in.', out.flags && out.flags.length ? 'warn' : 'ok');
        await load(ctx); return out;
    } catch (e) { say(ctx, e.message, 'bad'); ctx.refresh('account'); return { error: e.message }; }
}
export async function register(ctx, { email, password, name }) {
    try { const user = await accountOf(ctx).register({ email: String(email || '').trim(), password, name: String(name || '').trim() || undefined }); say(ctx, 'Account created. If the server has mail set up, a confirmation code is on its way.', 'ok'); await load(ctx); return { user }; } catch (e) { say(ctx, e.message, 'bad'); ctx.refresh('account'); return { error: e.message }; }
}
export async function signOut(ctx) { await accountOf(ctx).signOut(); const v = viewOf(ctx); Object.assign(v, { me: null, sessions: null, history: null, security: null, objectives: null, needCode: false }); say(ctx, 'Signed out.', 'ok'); ctx.refresh('account'); }
/** Runs one account call and reloads; a failure is shown in the window, never thrown at the click handler. */
export async function act(ctx, label, fn) { try { await fn(accountOf(ctx)); say(ctx, label, 'ok'); await load(ctx); return true; } catch (e) { say(ctx, e.message, 'bad'); ctx.refresh('account'); return false; } }

/** Forgets what was learnt about the server and asks it again. */
export function recheck(ctx) { const v = viewOf(ctx); v.status = null; v.triedStatus = false; v.triedLoad = false; say(ctx, null); return load(ctx); }

function readFile(file) { return new Promise((resolve, reject) => { const r = new FileReader(); r.onload = () => resolve(String(r.result)); r.onerror = () => reject(new Error('That file could not be read')); r.readAsDataURL(file); }); }

/* ------------------------------------------------------------------ pieces */
function notice(ctx) { const m = viewOf(ctx).message; return m ? h('div', { class: `account-message badge badge-${m.kind === 'bad' ? 'bad' : m.kind === 'warn' ? 'warn' : m.kind === 'ok' ? 'ok' : 'neutral'}`, role: 'status', style: { display: 'block', whiteSpace: 'normal', margin: '0 0 10px', padding: '6px 8px' } }, m.text) : null; }

function noServer(ctx, unanswered) {
    const url = h('input', { type: 'url', class: 'input account-server', placeholder: 'https://your-server.example', 'aria-label': 'Server address' });
    const useIt = () => { const value = url.value.trim().replace(/\/+$/, ''); if (!/^https?:\/\/[^\s/]+/i.test(value)) { say(ctx, 'Enter the full address, starting with https://', 'bad'); ctx.refresh('account'); return; } ctx.cloud.save({ url: value }); say(ctx, null); recheck(ctx); };
    if (unanswered) {
        return section('No server answered',
            h('p', { class: 'account-unanswered' }, `Accounts live on the SolarFlow server, and nothing at ${unanswered.own ? 'the address this page was opened from' : unanswered.base} answered as one (${unanswered.reason}). There is nothing to sign in to from here. Everything else in the realm works without an account.`),
            h('p', { class: 'muted small' }, 'A page opened inside Claude cannot reach outside servers at all. To use accounts, run the server (npm start) and open the realm from it, or enter the address of a server this page is allowed to reach.'),
            row(url, button('Use this server', useIt, { kind: 'primary', small: true }), button('Try again', () => recheck(ctx), { small: true })));
    }
    return section('No server connected',
        h('p', {}, 'Accounts live on the SolarFlow server. This copy of the realm is running without one, so there is nothing to sign in to. Everything else in the realm works without an account.'),
        h('p', { class: 'muted small' }, 'If you run the server (npm start), enter its address here. The same address is used for cloud save in Settings.'),
        row(url, button('Use this server', useIt, { kind: 'primary', small: true })));
}

function signedOut(ctx) {
    const a = accountOf(ctx); const v = viewOf(ctx);
    const email = h('input', { type: 'email', class: 'input account-email', autocomplete: 'username', value: a.email() }); const password = h('input', { type: 'password', class: 'input account-password', autocomplete: 'current-password' });
    const code = h('input', { type: 'text', class: 'input account-code', inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: 8 });
    const go = () => signIn(ctx, { email: email.value, password: password.value, code: code.value.trim() });
    const signInForm = h('form', { class: 'account-signin', onsubmit: (e) => { e.preventDefault(); go(); } }, field('Email', email), field('Password', password), v.needCode ? field('Code from your authenticator app', code) : null, row(h('button', { class: 'btn primary', type: 'submit' }, 'Sign in')));
    const rName = h('input', { type: 'text', class: 'input account-new-name', autocomplete: 'name' }); const rEmail = h('input', { type: 'email', class: 'input account-new-email', autocomplete: 'email' }); const rPass = h('input', { type: 'password', class: 'input account-new-password', autocomplete: 'new-password' });
    const registerForm = h('form', { class: 'account-register', onsubmit: (e) => { e.preventDefault(); register(ctx, { email: rEmail.value, password: rPass.value, name: rName.value }); } }, field('Name', rName), field('Email', rEmail), field('Password', rPass, { hint: 'A long phrase is best. The server says if it is too short.' }), row(h('button', { class: 'btn', type: 'submit' }, 'Create account')));
    const fEmail = h('input', { type: 'email', class: 'input account-forgot-email', autocomplete: 'email' }); const fCode = h('input', { type: 'text', class: 'input account-reset-code', autocomplete: 'off' }); const fPass = h('input', { type: 'password', class: 'input account-reset-password', autocomplete: 'new-password' });
    const mail = v.status && v.status.ok ? v.status.mailConfigured : null;
    return [
        grid(2, section('Sign in', signInForm), section('New here', registerForm)),
        section('Forgotten password, or a code to enter',
            mail === false ? h('p', { class: 'muted small' }, 'This server has no outgoing mail set up, so it cannot send codes. An administrator can reset your access.') : null,
            row(fEmail, button('Send me a reset code', async () => { try { await a.requestReset(fEmail.value.trim()); say(ctx, 'If that address has an account, a code has been sent to it.', 'ok'); } catch (e) { say(ctx, e.message, 'bad'); } ctx.refresh('account'); }, { small: true })),
            row(fCode, fPass, button('Set new password', async () => { try { await a.resetPassword(fCode.value.trim(), fPass.value); say(ctx, 'Password changed. Sign in with the new one.', 'ok'); } catch (e) { say(ctx, e.message, 'bad'); } ctx.refresh('account'); }, { small: true }),
                button('Confirm my email with this code', async () => { try { await a.verifyEmail(fCode.value.trim()); say(ctx, 'Email confirmed.', 'ok'); } catch (e) { say(ctx, e.message, 'bad'); } ctx.refresh('account'); }, { small: true })))
    ];
}

function profile(ctx) {
    const v = viewOf(ctx); const u = v.me.user; const p = u.profile || {};
    const photo = safePhoto(p.photo);
    const picture = photo ? h('img', { class: 'account-photo', src: photo, alt: `Photo of ${u.name || u.email}`, width: 96, height: 96, style: { borderRadius: '50%', objectFit: 'cover', border: '1px solid var(--border)' } }) : h('div', { class: 'account-photo account-photo-none', 'aria-label': 'No photo', style: { width: '96px', height: '96px', borderRadius: '50%', border: '1px dashed var(--border)', display: 'grid', placeItems: 'center', fontSize: '32px' } }, (u.name || u.email || '?').slice(0, 1).toUpperCase());
    const file = h('input', { type: 'file', class: 'account-photo-file', accept: 'image/png,image/jpeg,image/webp', 'aria-label': 'Choose a photo' });
    file.addEventListener('change', async () => { const f = file.files && file.files[0]; if (!f) return; let uri; try { uri = await readFile(f); } catch (e) { say(ctx, e.message, 'bad'); ctx.refresh('account'); return; } act(ctx, 'Photo saved.', (a) => a.setPhoto(uri)); });
    const name = h('input', { type: 'text', class: 'input account-name', value: u.name || '', autocomplete: 'name' });
    const zones = timezones(); const zone = select([{ value: '', label: 'Not set (times shown in UTC)' }, ...zones.map((z) => ({ value: z, label: z.replace(/_/g, ' ') }))], { value: p.timezone || '' }); zone.classList.add('account-timezone');
    let local = ''; if (p.timezone) { try { local = new Intl.DateTimeFormat('en-AU', { timeZone: p.timezone, dateStyle: 'medium', timeStyle: 'short' }).format(new Date(ctx.now())); } catch { local = ''; } }
    return [
        section('You', row(picture, h('div', {}, h('div', { class: 'account-identity', style: { fontSize: '16px', fontWeight: '700' } }, u.name || u.email), h('div', { class: 'muted' }, u.email), row(badge(u.role, u.role === 'admin' ? 'accent' : 'neutral'), u.emailVerified === false ? badge('email not confirmed', 'warn') : null, u.mfa && u.mfa.totp ? badge('second factor on', 'ok') : badge('no second factor', 'neutral')))),
            row(file, photo ? button('Remove photo', () => act(ctx, 'Photo removed.', (a) => a.setPhoto(null)), { small: true }) : null), h('p', { class: 'muted small' }, 'PNG, JPEG or WebP, up to 256 KB.')),
        section('Profile', field('Name', name), field('Time zone', zone, { hint: local ? `It is ${local} there now.` : 'Used for the times in mail and reminders the server sends you.' }),
            row(button('Save profile', () => act(ctx, 'Profile saved.', (a) => a.updateProfile({ name: name.value.trim(), timezone: zone.value || null })), { kind: 'primary', small: true }), button('Sign out', () => signOut(ctx), { small: true })))
    ];
}

function sessionsTab(ctx) {
    const v = viewOf(ctx); const list = (v.sessions && v.sessions.sessions) || []; const d = v.history && v.history.dashboard; const events = (v.history && v.history.history) || [];
    const days = d ? Object.keys(d.byDay).sort() : [];
    // The server groups by a device code; the history carries the browser line that code was made from.
    const names = new Map(); for (const e of events) if (e.device && e.userAgent && !names.has(e.device)) names.set(e.device, describeDevice(e.userAgent)); for (const s of list) if (s.device && s.userAgent && !names.has(s.device)) names.set(s.device, describeDevice(s.userAgent));
    const deviceName = (x) => (x && x.userAgent ? describeDevice(x.userAgent) : (x && names.get(x.device)) || 'Unknown device');
    return [
        d ? grid(4, statCard('Sign-ins', d.successes, `last ${d.days} days`), statCard('Failed attempts', d.failures, d.failures ? 'check the list below' : 'none', d.failures ? 'var(--warn)' : null), statCard('Flagged', d.suspicious, 'new device, network or hour', d.suspicious ? 'var(--warn)' : null), statCard('Signed in now', d.activeSessions, d.activeSessions === 1 ? 'this device only' : 'devices')) : null,
        section('Where you are signed in', list.length ? h('table', { class: 'data-table account-sessions' }, h('thead', {}, h('tr', {}, h('th', {}, 'Device'), h('th', {}, 'Network address'), h('th', {}, 'Signed in'), h('th', {}, 'Last seen'), h('th', {}, ''))),
            h('tbody', {}, list.map((s) => h('tr', { class: 'account-session' }, h('td', { title: s.device ? `Device code ${s.device}` : null }, deviceName(s), s.current ? [' ', badge('this one', 'ok')] : null), h('td', {}, s.ip || ''), h('td', {}, when(s.createdAt)), h('td', {}, when(s.lastSeenAt)), h('td', {}, s.current ? null : button('Sign it out', () => act(ctx, 'That device is signed out.', (a) => a.revokeSession(s.id)), { small: true })))))) : empty('No sessions to show.'),
            list.length > 1 ? row(button('Sign out everywhere else', () => act(ctx, 'Every other device is signed out.', (a) => a.revokeOthers()), { small: true })) : null),
        d ? section('Sign-in history', days.length > 1 ? row(h('span', { class: 'muted small' }, 'Per day:'), sparkline(days.map((k) => d.byDay[k].success + d.byDay[k].failure))) : null,
            kv([['Devices used', [...new Set(Object.keys(d.devices).map((k) => names.get(k) || 'Unknown device'))].join(', ') || 'none'], ['Networks used', Object.keys(d.networks).join(', ') || 'none'], ['Last sign-in', d.lastSuccess ? `${when(d.lastSuccess.at)} from ${deviceName(d.lastSuccess)}` : 'none']]),
            events.length ? h('table', { class: 'data-table account-history' }, h('thead', {}, h('tr', {}, h('th', {}, 'When'), h('th', {}, 'Result'), h('th', {}, 'How'), h('th', {}, 'Device'), h('th', {}, 'Notes'))),
                h('tbody', {}, events.slice(0, 50).map((e) => h('tr', { class: `account-login ${e.success ? '' : 'failed'}` }, h('td', {}, when(e.at)), h('td', {}, badge(e.success ? 'signed in' : 'refused', e.success ? 'ok' : 'bad')), h('td', {}, e.method || ''), h('td', {}, deviceName(e)), h('td', {}, [...(e.flags || []), e.reason || ''].filter(Boolean).join(', ')))))) : empty('No sign-ins recorded yet.')) : null
    ];
}

const STATUS_KIND = { met: 'ok', 'at-risk': 'warn', breached: 'bad', 'no-data': 'neutral' };
const STATUS_TEXT = { met: 'met', 'at-risk': 'at risk', breached: 'missed', 'no-data': 'no data yet' };
function securityTab(ctx) {
    const v = viewOf(ctx);
    if (!isStaff(v)) return [section('Security', h('p', { class: 'account-staff-only' }, 'These views are for administrator and auditor accounts. Your account is an ordinary one, so there is nothing to show here.'))];
    if (v.adminError) return [section('Security', h('p', { class: 'account-admin-error' }, `The server did not provide these views: ${v.adminError}`))];
    const s = v.security; const o = v.objectives; const out = [];
    if (s) {
        const failures = (s.byOutcome && s.byOutcome.failure) || 0;
        out.push(grid(4, statCard('Events', s.total, `last ${s.windowHours} hours`), statCard('Failed sign-ins', s.failedLogins, s.suspiciousIps.length ? `${s.suspiciousIps.length} address(es) with repeated failures` : 'no repeat offenders', s.failedLogins ? 'var(--warn)' : null), statCard('Refused actions', failures, 'of all kinds'), statCard('Audit log', s.chain.ok ? 'intact' : 'ALTERED', `${s.chain.entries} entries, kept ${s.retentionDays} days`, s.chain.ok ? 'var(--ok)' : 'var(--bad)')));
        out.push(section('Security events', s.timeline && s.timeline.length > 1 ? row(h('span', { class: 'muted small' }, 'Per hour:'), sparkline(s.timeline.map((b) => b.events)), h('span', { class: 'muted small' }, 'failures:'), sparkline(s.timeline.map((b) => b.failures), { colour: 'var(--bad)' })) : null,
            kv([['By severity', Object.entries(s.bySeverity || {}).map(([k, n]) => `${k} ${n}`).join(' · ') || 'none'], ['Most active', (s.topActors || []).slice(0, 5).map((a) => `${a.actor} (${a.events})`).join(', ') || 'none'], ['Repeated failures from', s.suspiciousIps.map((i) => `${i.ip} (${i.attempts})`).join(', ') || 'nowhere'], ['Forwarding', s.forwarding && s.forwarding.url ? `to ${s.forwarding.url}, ${s.forwarding.pending} waiting` : 'off']]),
            s.critical && s.critical.length ? h('table', { class: 'data-table account-critical' }, h('thead', {}, h('tr', {}, h('th', {}, 'When'), h('th', {}, 'Event'), h('th', {}, 'By'), h('th', {}, 'Severity'))), h('tbody', {}, s.critical.slice().reverse().map((e) => h('tr', { class: 'account-critical-row' }, h('td', {}, when(e.at)), h('td', {}, e.type), h('td', {}, e.actor || ''), h('td', {}, badge(e.severity, e.severity === 'critical' ? 'bad' : 'warn')))))) : h('p', { class: 'muted small' }, 'No high-severity events in this period.')));
    }
    if (o) {
        out.push(section('Service objectives', row(badge(`${o.summary.met} met`, 'ok'), o.summary.atRisk ? badge(`${o.summary.atRisk} at risk`, 'warn') : null, o.summary.breached ? badge(`${o.summary.breached} missed`, 'bad') : null, o.summary.noData ? badge(`${o.summary.noData} without data`, 'neutral') : null),
            h('table', { class: 'data-table account-objectives' }, h('thead', {}, h('tr', {}, h('th', {}, 'Objective'), h('th', {}, 'Target'), h('th', {}, 'Measured'), h('th', {}, 'Error budget left'), h('th', {}, 'Status'))),
                h('tbody', {}, o.objectives.map((x) => h('tr', { class: `account-objective ${x.status}` }, h('td', {}, x.description || x.id), h('td', {}, `${Math.round(x.target * 10000) / 100} %`), h('td', {}, x.sliPct === null || x.sliPct === undefined ? '' : `${x.sliPct} % of ${x.total}`), h('td', {}, x.errorBudget && Number.isFinite(x.errorBudget.remainingFraction) ? `${Math.round(x.errorBudget.remainingFraction * 100)} %` : ''), h('td', {}, badge(STATUS_TEXT[x.status] || x.status, STATUS_KIND[x.status] || 'neutral'))))))));
    } else if (v.objectivesNote) out.push(section('Service objectives', h('p', { class: 'muted' }, `Not available to this account: ${v.objectivesNote}`)));
    if (!out.length) out.push(section('Security', empty('Nothing loaded yet.')));
    out.push(row(button('Refresh', () => load(ctx), { small: true })));
    return out;
}

function render(body, ctx, tab) {
    const a = accountOf(ctx); const v = viewOf(ctx);
    const add = (...nodes) => { for (const n of nodes.flat()) if (n) body.append(n); };
    add(notice(ctx));
    if (!a.configured()) return add(noServer(ctx));
    // First look after opening with a session from earlier in this tab: fetch once.
    if (a.signedIn() && !v.me && !v.loading && !v.triedLoad) { v.triedLoad = true; load(ctx); return add(section(null, h('p', { class: 'muted' }, 'Loading your account…'))); }
    if (!a.signedIn() || !v.me) {
        // The forms are offered only once a server has answered; a page that cannot reach one says so instead.
        if (!v.status) { if (!v.loading && !v.triedStatus) { v.triedStatus = true; load(ctx); } return add(section(null, h('p', { class: 'muted account-looking' }, 'Looking for the server…'))); }
        if (v.status.ok !== true) return add(noServer(ctx, { base: ctx.cloud.base(), own: typeof location !== 'undefined' && ctx.cloud.base() === location.origin, reason: v.status.reason || 'no answer' }));
        return add(signedOut(ctx));
    }
    if (tab === 'sessions') return add(sessionsTab(ctx));
    if (tab === 'security') return add(securityTab(ctx));
    return add(profile(ctx));
}

export function def(ctx) {
    return {
        id: 'account', title: 'Account', icon: '👤', hotkey: null, width: 900, height: 640,
        tabs: [{ id: 'you', label: 'You', icon: '👤' }, { id: 'sessions', label: 'Sign-ins', icon: '🖥' }, { id: 'security', label: 'Security', icon: '🛡' }],
        render(body, { tab }) { render(body, ctx, tab); }
    };
}

/* ------------------------------------------------------------------ self-tests */
const PNG_1PX = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
function harness(opts) {
    const t = makeTestCtx({ withJob: false }); const srv = fakeAccountServer(opts); const m = new Map();
    const session = { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, x) => m.set(k, String(x)), removeItem: (k) => m.delete(k) };
    t.ctx.cloud.save({ url: 'https://server.example' });
    t.ctx.account = createAccount({ store: t.ctx.store, session, fetchFn: (u, i) => srv.fetch(u, i), base: () => t.ctx.cloud.base() });
    const body = (tab) => { openWindow(t.ctx, def(t.ctx), tab ? { tab } : {}); return t.ctx.wm.windows.get('account').body; };
    return { t, srv, body, ctx: t.ctx };
}

export const FEATURES = [
    { id: 'win.account.noServer', title: 'Without a server the window says accounts are unavailable and takes a server address; nothing is simulated', dom: true, test: () => { const t = makeTestCtx({ withJob: false }); t.ctx.cloud.save({ url: '' }); t.ctx.account = createAccount({ store: t.ctx.store, session: null, base: () => t.ctx.cloud.base() }); let b = openWindow(t.ctx, def(t.ctx)); const told = /running without one/.test(b.textContent) && !q(b, '.account-signin'); const url = q(b, '.account-server'); url.value = 'server.example'; qa(b, 'button').find((x) => x.textContent === 'Use this server').click(); b = t.ctx.wm.windows.get('account').body; const refused = /starting with https/.test(q(b, '.account-message').textContent) && !t.ctx.account.configured(); t.done(); return told && refused; } },
    { id: 'win.account.noAnswer', title: 'When a server address is set but nothing answers there, the window says so and offers no sign-in form; Try again finds a server that has come up', dom: true, test: async () => { const t = makeTestCtx({ withJob: false }); const srv = fakeAccountServer(); let up = false; t.ctx.cloud.save({ url: 'https://server.example' }); t.ctx.account = createAccount({ store: t.ctx.store, session: null, fetchFn: (u, i) => (up ? srv.fetch(u, i) : Promise.resolve({ ok: false, status: 404, headers: { get: () => 'text/html' }, text: async () => '<html>not here</html>', json: async () => { throw new Error('not JSON'); } })), base: () => t.ctx.cloud.base() }); await load(t.ctx); let b = openWindow(t.ctx, def(t.ctx)); const said = /nothing at https:\/\/server\.example answered/.test(q(b, '.account-unanswered').textContent) && !q(b, '.account-signin') && !q(b, '.account-register') && /inside Claude cannot reach outside servers/.test(b.textContent); up = true; await recheck(t.ctx); b = t.ctx.wm.windows.get('account').body; const found = Boolean(q(b, '.account-signin')) && !q(b, '.account-unanswered'); t.done(); return said && found; } },
    { id: 'win.account.signIn', title: 'Register from the window, sign out, be refused with a wrong password, and sign in again', dom: true, test: async () => { const { t, body, ctx, srv } = harness(); let b = body(); const looking = Boolean(q(b, '.account-looking')) && !q(b, '.account-signin'); await load(ctx); b = body(); const forms = looking && Boolean(q(b, '.account-signin') && q(b, '.account-register')); await register(ctx, { email: 'ann@example.test', password: 'a long enough pass', name: 'Ann Lee' }); b = body(); const inAs = q(b, '.account-identity').textContent === 'Ann Lee' && !q(b, '.account-signin'); await signOut(ctx); b = body(); const out = Boolean(q(b, '.account-signin')) && q(b, '.account-email').value === 'ann@example.test'; await signIn(ctx, { email: 'ann@example.test', password: 'wrong' }); b = body(); const refused = q(b, '.account-message').textContent === 'Wrong email or password' && Boolean(q(b, '.account-signin')); q(b, '.account-password').value = 'a long enough pass'; await signIn(ctx, { email: q(b, '.account-email').value, password: q(b, '.account-password').value }); b = body(); const back = q(b, '.account-identity').textContent === 'Ann Lee' && /new-device/.test(q(b, '.account-message').textContent); const saved = JSON.stringify(ctx.store.state); t.done(); return forms && inAs && out && refused && back && !saved.includes('tok-') && srv.users.size === 1; } },
    { id: 'win.account.secondFactor', title: 'The code field appears only when the server asks for a second factor, and the code completes the sign-in', dom: true, test: async () => { const { t, body, ctx } = harness({ mfaFor: ['bo@example.test'] }); await register(ctx, { email: 'bo@example.test', password: 'a long enough pass' }); await signOut(ctx); let b = body(); const hidden = !q(b, '.account-code'); await signIn(ctx, { email: 'bo@example.test', password: 'a long enough pass' }); b = body(); const asked = Boolean(q(b, '.account-code')) && /authenticator/.test(q(b, '.account-message').textContent) && !ctx.account.signedIn(); await signIn(ctx, { email: 'bo@example.test', password: 'a long enough pass', code: '123456' }); b = body(); const done = Boolean(q(b, '.account-identity')) && /second factor on/.test(b.textContent); t.done(); return hidden && asked && done; } },
    { id: 'win.account.profile', title: 'Name, time zone and photo are saved to the server and shown back; the photo can be removed', dom: true, test: async () => { const { t, body, ctx, srv } = harness(); await register(ctx, { email: 'di@example.test', password: 'a long enough pass', name: 'Di' }); let b = body(); const none = Boolean(q(b, '.account-photo-none')) && q(b, '.account-timezone').value === ''; q(b, '.account-name').value = 'Di Santos'; q(b, '.account-timezone').value = 'Australia/Perth'; const ok = await act(ctx, 'Profile saved.', (a) => a.updateProfile({ name: q(b, '.account-name').value, timezone: q(b, '.account-timezone').value })); b = body(); const saved = ok && q(b, '.account-identity').textContent === 'Di Santos' && q(b, '.account-timezone').value === 'Australia/Perth' && /there now/.test(b.textContent) && srv.users.get('di@example.test').profile.timezone === 'Australia/Perth'; await act(ctx, 'Photo saved.', (a) => a.setPhoto(PNG_1PX)); b = body(); const img = q(b, 'img.account-photo'); const shown = Boolean(img) && img.getAttribute('src') === PNG_1PX && /Photo of Di Santos/.test(img.alt); const big = await act(ctx, 'x', (a) => a.setPhoto(`data:image/png;base64,${'A'.repeat(400000)}`)); b = body(); const refused = big === false && /limit is 256 KB/.test(q(b, '.account-message').textContent) && Boolean(q(b, 'img.account-photo')); qa(b, 'button').find((x) => x.textContent === 'Remove photo').click(); await new Promise((r) => setTimeout(r, 30)); b = body(); const removed = Boolean(q(b, '.account-photo-none')); t.done(); return none && saved && shown && refused && removed; } },
    { id: 'win.account.loginHistory', title: 'The sign-ins tab shows each device with a way to sign it out, and the login history with its figures', dom: true, test: async () => { const { t, body, ctx } = harness(); await register(ctx, { email: 'ed@example.test', password: 'a long enough pass' }); await signIn(ctx, { email: 'ed@example.test', password: 'a long enough pass' }); try { await ctx.account.signIn({ email: 'ed@example.test', password: 'wrong' }); } catch { /* shows in the history */ } await load(ctx); let b = body('sessions'); const rows = qa(b, '.account-session'); const two = rows.length === 2 && rows.filter((r) => /this one/.test(r.textContent)).length === 1; const stats = qa(b, '.stat-value').map((x) => x.textContent).join(','); const hist = qa(b, '.account-login'); const history = hist.length === 3 && hist.filter((r) => r.classList.contains('failed')).length === 1 && /wrong password/.test(q(b, '.account-login.failed').textContent) && /new-device/.test(b.textContent) && /Safari on iPhone/.test(rows.find((r) => /this one/.test(r.textContent)).textContent) && /Firefox on Linux/.test(q(b, '.account-login.failed').textContent) && !/fp\d|fp[A-C]/.test(q(b, '.account-sessions').textContent); qa(b, 'button').find((x) => x.textContent === 'Sign it out').click(); await new Promise((r) => setTimeout(r, 30)); b = body('sessions'); const one = qa(b, '.account-session').length === 1 && !qa(b, 'button').some((x) => x.textContent === 'Sign out everywhere else'); t.done(); return two && stats === '2,1,1,2' && history && one; } },
    { id: 'win.account.security', title: 'Administrators see security events and service objectives; an ordinary account is told the views are not for it', dom: true, test: async () => { const { t, body, ctx } = harness(); await register(ctx, { email: 'admin@example.test', password: 'a long enough pass' }); let b = body('security'); const stats = qa(b, '.stat-value').map((x) => x.textContent); const events = stats[0] === '42' && stats[1] === '6' && stats[3] === 'intact' && /198\.51\.100\.7 \(4\)/.test(b.textContent) && qa(b, '.account-critical-row').length === 1; const objectives = qa(b, '.account-objective'); const slo = objectives.length === 2 && /missed/.test(q(b, '.account-objective.breached').textContent) && /99\.9 % of 1000/.test(objectives[0].textContent) && /80 %/.test(objectives[0].textContent); await signOut(ctx); await register(ctx, { email: 'user@example.test', password: 'a long enough pass' }); b = body('security'); const plain = Boolean(q(b, '.account-staff-only')) && !q(b, '.account-objectives') && !q(b, '.account-message.badge-bad'); t.done(); return events && slo && plain; } }
];
