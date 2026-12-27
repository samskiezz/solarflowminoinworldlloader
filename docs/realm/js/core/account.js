/**
 * Account client: the realm's side of the server's accounts API
 * (/api/v1/accounts) – register, sign in (with a second factor when the
 * server asks for one), profile, photo, time zone, sessions and login
 * history – plus the two administrator dashboards the server keeps
 * (security events, service objectives).
 *
 * The session token is deliberately NOT kept in the realm save: it lives in
 * memory and, where the browser offers it, in this tab's session storage, so
 * it never ends up in an exported save file or a cloud push. Only the email
 * address is remembered, to fill the sign-in form.
 */
const TOKEN_KEY = 'solarflow.account.token';
export const PHOTO_TYPES = ['image/png', 'image/jpeg', 'image/webp'];
export const PHOTO_MAX_BYTES = 256 * 1024;
const PHOTO_URI = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/;

/** A photo from the server is shown only if it is one of the image types the server accepts. */
export function safePhoto(photo) { const uri = photo && typeof photo.dataUri === 'string' ? photo.dataUri : null; return uri && PHOTO_URI.test(uri) ? uri : null; }

/** Checks a photo before it is sent, with the same limits the server applies. */
export function checkPhoto(dataUri) {
    const m = /^data:([a-z]+\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUri || ''));
    if (!m) return { ok: false, error: 'That file could not be read as a picture' };
    if (!PHOTO_TYPES.includes(m[1])) return { ok: false, error: 'Use a PNG, JPEG or WebP picture' };
    const bytes = Math.floor(m[2].replace(/=+$/, '').length * 3 / 4);
    if (bytes > PHOTO_MAX_BYTES) return { ok: false, error: `The picture is ${Math.ceil(bytes / 1024)} KB; the limit is ${PHOTO_MAX_BYTES / 1024} KB` };
    return { ok: true, type: m[1], bytes };
}

/** "Chrome on Windows" from a browser's user-agent line, so a session list reads as devices and not as codes. */
export function describeDevice(userAgent) {
    const ua = String(userAgent || ''); if (!ua) return 'Unknown device';
    const browser = /Edg(e|A|iOS)?\//.test(ua) ? 'Edge' : /OPR\/|Opera/.test(ua) ? 'Opera' : /Firefox\/|FxiOS/.test(ua) ? 'Firefox' : /Chrome\/|CriOS|HeadlessChrome/.test(ua) ? 'Chrome' : /Safari\//.test(ua) && /Version\//.test(ua) ? 'Safari' : null;
    const os = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android' : /Windows NT/.test(ua) ? 'Windows' : /Mac OS X|Macintosh/.test(ua) ? 'Mac' : /CrOS/.test(ua) ? 'Chromebook' : /Linux/.test(ua) ? 'Linux' : null;
    if (browser && os) return `${browser} on ${os}`;
    if (browser || os) return browser || os;
    const program = /^([A-Za-z][\w.-]{0,30})/.exec(ua);
    return program ? `Another program (${program[1]})` : 'Unknown device';
}

/** Time zones offered when the browser cannot list them itself. */
export const FALLBACK_TIMEZONES = ['Australia/Sydney', 'Australia/Melbourne', 'Australia/Brisbane', 'Australia/Adelaide', 'Australia/Darwin', 'Australia/Perth', 'Australia/Hobart', 'Pacific/Auckland', 'UTC'];
export function timezones() { try { const all = Intl.supportedValuesOf('timeZone'); if (Array.isArray(all) && all.length) return all.includes('UTC') ? all : [...all, 'UTC']; } catch { /* older browser */ } return FALLBACK_TIMEZONES; }

function sessionBox() { try { const s = globalThis.sessionStorage; if (s) { s.getItem(TOKEN_KEY); return s; } } catch { /* blocked */ } return null; }

export function createAccount({ store, fetchFn = (...a) => globalThis.fetch(...a), base = () => '', session = sessionBox(), now = () => Date.now() } = {}) {
    let token = null; let proof = null; // proof: { token, until } from a fresh password check
    try { token = session ? session.getItem(TOKEN_KEY) : null; } catch { token = null; }
    const remember = (value) => { token = value || null; try { if (session) { if (token) session.setItem(TOKEN_KEY, token); else session.removeItem(TOKEN_KEY); } } catch { /* memory only */ } };
    const root = () => String(base() || '').replace(/\/+$/, '');

    async function call(method, path, { body, area = 'accounts', anonymous = false, withProof = false, keepSession = false } = {}) {
        if (!root()) { const e = new Error('No server address is set'); e.status = 0; throw e; }
        const headers = {};
        if (body !== undefined) headers['content-type'] = 'application/json';
        if (!anonymous && token) headers.authorization = `Bearer ${token}`;
        if (withProof && proof && proof.until > now()) headers['x-reauth-token'] = proof.token;
        let res;
        try { res = await fetchFn(`${root()}/api/v1/${area}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }); } catch { const e = new Error('The server could not be reached'); e.status = 0; throw e; }
        let data = null; try { data = await res.json(); } catch { data = null; }
        if (!res.ok) {
            const raw = data && data.error; const message = typeof raw === 'string' ? raw : (raw && raw.message) || `The server answered ${res.status}`;
            const e = new Error(message); e.status = res.status; e.data = data;
            if (res.status === 401 && !anonymous && !keepSession && token && !(data && data.error === 'step_up_required')) remember(null); // the session ended on the server
            throw e;
        }
        return data || {};
    }

    const api = {
        configured: () => Boolean(root()),
        signedIn: () => Boolean(token),
        email: () => store.get('ui.account.email', ''),
        /** { ok, mailConfigured, policies } or { ok: false, reason }. Never throws. */
        async status() { try { return await call('GET', '/status', { anonymous: true }); } catch (e) { return { ok: false, reason: e.message }; } },
        async register({ email, password, name }) { const out = await call('POST', '/register', { body: { email, password, name }, anonymous: true }); remember(out.token); store.set('ui.account.email', out.user.email); return out.user; },
        /** Resolves with the user, or with { mfaRequired: true, methods } when the server wants the second factor. */
        async signIn({ email, password, code, recoveryCode }) {
            try {
                const out = await call('POST', '/login', { body: { email, password, ...(code ? { code } : {}), ...(recoveryCode ? { recoveryCode } : {}) }, anonymous: true });
                remember(out.token); store.set('ui.account.email', out.user.email);
                return { user: out.user, flags: out.flags || [] };
            } catch (e) { if (e.status === 401 && e.data && e.data.mfaRequired) return { mfaRequired: true, methods: e.data.methods || [] }; throw e; }
        },
        async signOut() { try { if (token) await call('POST', '/logout'); } catch { /* already gone on the server */ } remember(null); proof = null; },
        me: () => call('GET', '/me'),
        async updateProfile(patch) { return (await call('PATCH', '/me', { body: patch })).user; },
        async setPhoto(dataUri) { if (dataUri !== null) { const c = checkPhoto(dataUri); if (!c.ok) throw new Error(c.error); } return (await call('PUT', '/me/photo', { body: { photo: dataUri } })).user; },
        sessions: () => call('GET', '/sessions'),
        revokeSession: (id) => call('DELETE', `/sessions/${encodeURIComponent(id)}`),
        revokeOthers: () => call('POST', '/sessions/revoke-others'),
        loginHistory: (limit = 50) => call('GET', `/login-history?limit=${Number(limit) || 50}`),
        requestReset: (email) => call('POST', '/password/reset-request', { body: { email }, anonymous: true }),
        resetPassword: (code, password) => call('POST', '/password/reset', { body: { token: code, password }, anonymous: true }),
        verifyEmail: (code) => call('POST', '/email/verify', { body: { token: code }, anonymous: true }),
        /** A fresh password check; the proof it returns unlocks sensitive administrator actions for five minutes. A wrong password here is not a lost session. */
        async confirmPassword(password) { const out = await call('POST', '/reauth', { body: { password }, keepSession: true }); proof = { token: out.reauthToken, until: now() + (Number(out.expiresInSeconds) || 300) * 1000 }; return { until: proof.until }; },
        hasProof: () => Boolean(proof && proof.until > now()),
        // Administrator and auditor views kept by other areas of the server.
        securityEvents: (hours = 24) => call('GET', `/audit/dashboard?hours=${Number(hours) || 24}`, { area: 'governance' }),
        objectives: () => call('GET', '/slo', { area: 'reliability' }),
        call
    };
    return api;
}

/* ------------------------------------------------------------------ a stand-in server for the self-tests */
const UA = { chromeWindows: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36', safariIphone: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1', firefoxLinux: 'Mozilla/5.0 (X11; Linux x86_64; rv:127.0) Gecko/20100101 Firefox/127.0' };
export function fakeAccountServer({ mfaFor = [] } = {}) {
    const users = new Map(); const sessions = new Map(); const history = []; let n = 0;
    const reply = (status, data) => { const wire = JSON.stringify(data); return { ok: status >= 200 && status < 300, status, json: async () => JSON.parse(wire) }; }; // answers are copies, as over a real connection
    const view = (u) => ({ id: u.id, email: u.email, name: u.name, role: u.role, profile: u.profile, mfa: { totp: mfaFor.includes(u.email) } });
    const server = {
        calls: [], users, sessions,
        async fetch(url, init = {}) {
            const { pathname, searchParams } = new URL(url); const method = init.method || 'GET'; const body = init.body ? JSON.parse(init.body) : {};
            const auth = (init.headers && init.headers.authorization) || ''; const s = sessions.get(auth.replace(/^Bearer /, '')); const me = s ? users.get(s.email) : null;
            server.calls.push({ method, path: pathname, authorised: Boolean(me), proof: Boolean(init.headers && init.headers['x-reauth-token']) });
            const p = pathname.replace('/api/v1', '');
            const open = (u, device = UA.chromeWindows) => { const tok = `tok-${++n}`; sessions.set(tok, { id: `s${n}`, email: u.email, device: `fp${n}`, userAgent: device, ip: '203.0.113.9', method: 'password', mfa: false, createdAt: '2026-01-05T00:00:00.000Z', lastSeenAt: '2026-01-05T00:00:00.000Z' }); return tok; };
            if (p === '/accounts/status') return reply(200, { ok: true, mailConfigured: false, policies: { mfaRequired: false } });
            if (p === '/accounts/register' && method === 'POST') {
                if (!/^\S+@\S+\.\S+$/.test(body.email || '')) return reply(400, { error: 'Enter a valid email address' });
                if (String(body.password || '').length < 12) return reply(400, { error: 'Use at least 12 characters' });
                if (users.has(body.email)) return reply(409, { error: 'That address already has an account' });
                const u = { id: `u${users.size + 1}`, email: body.email, password: body.password, name: body.name || body.email.split('@')[0], role: users.size ? 'user' : 'admin', profile: { photo: null, timezone: null, language: null, title: null, phone: null } };
                users.set(u.email, u); history.push({ email: u.email, at: '2026-01-05T00:00:00.000Z', success: true, method: 'register', device: 'fpA', userAgent: UA.chromeWindows, network: '203.0.113.0/24', flags: [] });
                return reply(201, { user: view(u), token: open(u) });
            }
            if (p === '/accounts/login' && method === 'POST') {
                const u = users.get(body.email);
                if (!u || u.password !== body.password) { history.push({ email: body.email, at: '2026-01-05T01:00:00.000Z', success: false, method: 'password', device: 'fpC', userAgent: UA.firefoxLinux, network: '198.51.100.0/24', flags: [], reason: 'wrong password' }); return reply(401, { error: 'Wrong email or password' }); }
                if (mfaFor.includes(u.email) && body.code !== '123456') return body.code ? reply(401, { error: 'That code is not right' }) : reply(401, { error: 'A second factor is required', mfaRequired: true, methods: ['totp'] });
                history.push({ email: u.email, at: '2026-01-05T02:00:00.000Z', success: true, method: body.code ? 'password+mfa' : 'password', device: 'fpB', userAgent: UA.safariIphone, network: '203.0.113.0/24', flags: ['new-device'] });
                return reply(200, { user: view(u), token: open(u, UA.safariIphone), flags: ['new-device'] });
            }
            if (p === '/accounts/password/reset-request') return reply(202, { accepted: true });
            if (!me) return reply(401, { error: 'Sign in first' });
            if (p === '/accounts/me' && method === 'GET') return reply(200, { user: view(me), session: { id: s.id, orgId: null, method: 'password', mfa: false }, organisations: [] });
            if (p === '/accounts/me' && method === 'PATCH') { if (body.timezone !== undefined && body.timezone !== null && !/^[A-Za-z_]+(\/[A-Za-z_+-]+)*$/.test(body.timezone)) return reply(400, { error: 'Unknown IANA time zone' }); Object.assign(me.profile, body.timezone !== undefined ? { timezone: body.timezone } : {}, body.language !== undefined ? { language: body.language } : {}); if (body.name) me.name = body.name; return reply(200, { user: view(me) }); }
            if (p === '/accounts/me/photo' && method === 'PUT') { me.profile.photo = body.photo === null ? null : { dataUri: body.photo, type: /^data:([^;]+)/.exec(body.photo)[1], bytes: 68, updatedAt: '2026-01-05T03:00:00.000Z' }; return reply(200, { user: view(me) }); }
            if (p === '/accounts/sessions' && method === 'GET') return reply(200, { current: s.id, sessions: [...sessions.values()].filter((x) => x.email === me.email).map((x) => ({ ...x, current: x.id === s.id })) });
            if (p.startsWith('/accounts/sessions/') && method === 'DELETE') { const id = p.split('/').pop(); for (const [tok, x] of sessions) if (x.id === id && x.email === me.email) { sessions.delete(tok); return reply(200, { ok: true }); } return reply(404, { error: 'Session not found' }); }
            if (p === '/accounts/sessions/revoke-others') { for (const [tok, x] of sessions) if (x.email === me.email && x.id !== s.id) sessions.delete(tok); return reply(200, { ok: true, sessions: 1 }); }
            if (p === '/accounts/login-history') { const mine = history.filter((e) => e.email === me.email).slice(-Number(searchParams.get('limit') || 50)).reverse(); const ok = mine.filter((e) => e.success); return reply(200, { history: mine, dashboard: { days: 30, total: mine.length, successes: ok.length, failures: mine.length - ok.length, suspicious: mine.filter((e) => e.flags.length).length, byDay: { '2026-01-05': { success: ok.length, failure: mine.length - ok.length } }, devices: Object.fromEntries(ok.map((e) => [e.device, 1])), networks: { '203.0.113.0/24': ok.length }, lastSuccess: ok[0] || null, activeSessions: [...sessions.values()].filter((x) => x.email === me.email).length } }); }
            if (p === '/accounts/logout') { sessions.delete(auth.replace(/^Bearer /, '')); return reply(200, { ok: true }); }
            if (p === '/accounts/reauth') return body.password === me.password ? reply(200, { reauthToken: 'proof-1', header: 'X-Reauth-Token', expiresInSeconds: 300 }) : reply(401, { error: 'That password is not right' });
            if (p === '/governance/audit/dashboard') return me.role === 'admin' ? reply(200, { generatedAt: '2026-01-05T04:00:00.000Z', windowHours: Number(searchParams.get('hours') || 24), total: 42, bySeverity: { info: 30, medium: 9, high: 3 }, byType: { 'login.failed': 6, 'breach.opened': 1 }, byOutcome: { success: 34, failure: 8 }, topActors: [{ actor: 'ops@example.test', events: 20 }], failedLogins: 6, suspiciousIps: [{ ip: '198.51.100.7', attempts: 4 }], critical: [{ seq: 40, at: '2026-01-05T03:30:00.000Z', type: 'breach.opened', actor: 'ops@example.test', severity: 'high', outcome: 'success' }], timeline: [{ hour: '2026-01-05T02', events: 12, failures: 2 }, { hour: '2026-01-05T03', events: 30, failures: 6 }], chain: { ok: true, entries: 420 }, forwarding: { url: null, pending: 0, failures: 0, lastForwardAt: null }, retentionDays: 365 }) : reply(403, { error: { code: 'forbidden', message: 'Insufficient role' } });
            if (p === '/reliability/slo') return me.role === 'admin' ? reply(200, { generatedAt: '2026-01-05T04:00:00.000Z', objectives: [{ id: 'api-availability', service: 'api', type: 'availability', description: '99.5 % of requests succeed', target: 0.995, sliPct: 99.9, good: 999, total: 1000, failures: 1, errorBudget: { remainingFraction: 0.8, burnRate: 0.4 }, status: 'met' }, { id: 'api-latency', service: 'api', type: 'latency', description: '95 % of requests within 500 ms', target: 0.95, thresholdMs: 500, sliPct: 93.1, good: 931, total: 1000, failures: 69, errorBudget: { remainingFraction: 0, burnRate: 3.1 }, status: 'breached' }], summary: { met: 1, atRisk: 0, breached: 1, noData: 0 } }) : reply(403, { error: 'Insufficient role' });
            return reply(404, { error: 'Not found' });
        }
    };
    return server;
}

const memStore = () => { const data = { ui: {} }; return { state: data, get: (p, f) => p.split('.').reduce((o, k) => (o == null ? undefined : o[k]), data) ?? f, set: (p, v) => { const ks = p.split('.'); let o = data; for (const k of ks.slice(0, -1)) { o[k] = o[k] || {}; o = o[k]; } o[ks.at(-1)] = v; } }; };
const memSession = () => { const m = new Map(); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), size: () => m.size }; };
const pair = (opts) => { const srv = fakeAccountServer(opts); const store = memStore(); const session = memSession(); const account = createAccount({ store, session, fetchFn: (u, i) => srv.fetch(u, i), base: () => 'https://server.example/' }); return { srv, store, session, account }; };
const PNG_1PX = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

export const FEATURES = [
    { id: 'core.account.unconfigured', title: 'Without a server address the account client is inert and says why', test: async () => { const a = createAccount({ store: memStore(), session: memSession(), base: () => '' }); const s = await a.status(); let refused = false; try { await a.me(); } catch (e) { refused = e.status === 0; } return !a.configured() && !a.signedIn() && s.ok === false && /server address/.test(s.reason) && refused; } },
    { id: 'core.account.registerSignIn', title: 'Register, sign out and sign in again; a wrong password is refused with the server\'s reason', test: async () => { const { account, srv } = pair(); const u = await account.register({ email: 'ann@example.test', password: 'a long enough pass', name: 'Ann' }); const in1 = account.signedIn(); await account.signOut(); const out = !account.signedIn(); let wrong = ''; try { await account.signIn({ email: 'ann@example.test', password: 'nope' }); } catch (e) { wrong = e.message; } const back = await account.signIn({ email: 'ann@example.test', password: 'a long enough pass' }); const me = await account.me(); return u.name === 'Ann' && in1 && out && wrong === 'Wrong email or password' && back.user.email === 'ann@example.test' && back.flags.includes('new-device') && me.user.id === u.id && account.email() === 'ann@example.test' && srv.calls.find((c) => c.path.endsWith('/me')).authorised; } },
    { id: 'core.account.secondFactor', title: 'When the server asks for a second factor the sign-in pauses for the code instead of failing', test: async () => { const { account } = pair({ mfaFor: ['bo@example.test'] }); await account.register({ email: 'bo@example.test', password: 'a long enough pass' }); await account.signOut(); const first = await account.signIn({ email: 'bo@example.test', password: 'a long enough pass' }); const still = !account.signedIn(); let bad = ''; try { await account.signIn({ email: 'bo@example.test', password: 'a long enough pass', code: '000000' }); } catch (e) { bad = e.message; } const done = await account.signIn({ email: 'bo@example.test', password: 'a long enough pass', code: '123456' }); return first.mfaRequired === true && first.methods[0] === 'totp' && still && bad === 'That code is not right' && done.user.email === 'bo@example.test' && account.signedIn(); } },
    { id: 'core.account.tokenStaysOffTheSave', title: 'The session token lives in the tab\'s session storage only: never in the realm save, an export or a cloud push', test: async () => { const { account, store, session } = pair(); await account.register({ email: 'cy@example.test', password: 'a long enough pass' }); const saved = JSON.stringify(store.state); const held = session.getItem(TOKEN_KEY); await account.signOut(); return /^tok-/.test(held) && !saved.includes(held) && !saved.includes('tok-') && saved.includes('cy@example.test') && session.getItem(TOKEN_KEY) === null; } },
    { id: 'core.account.profile', title: 'Time zone and photo are saved through the server; an oversized or non-image photo is refused before it is sent', test: async () => { const { account, srv } = pair(); await account.register({ email: 'di@example.test', password: 'a long enough pass' }); const tz = await account.updateProfile({ timezone: 'Australia/Perth' }); let badTz = ''; try { await account.updateProfile({ timezone: 'Mars/Olympus Mons' }); } catch (e) { badTz = e.message; } const withPhoto = await account.setPhoto(PNG_1PX); const before = srv.calls.length; let big = ''; let svg = ''; try { await account.setPhoto(`data:image/png;base64,${'A'.repeat(400000)}`); } catch (e) { big = e.message; } try { await account.setPhoto('data:image/svg+xml;base64,PHN2Zz48L3N2Zz4='); } catch (e) { svg = e.message; } const cleared = await account.setPhoto(null); return tz.profile.timezone === 'Australia/Perth' && badTz === 'Unknown IANA time zone' && safePhoto(withPhoto.profile.photo) === PNG_1PX && /limit is 256 KB/.test(big) && /PNG, JPEG or WebP/.test(svg) && srv.calls.length === before + 1 && cleared.profile.photo === null && safePhoto({ dataUri: 'javascript:alert(1)' }) === null && timezones().includes('UTC'); } },
    { id: 'core.account.describeDevice', title: 'A session is named by browser and system (Chrome on Windows), not by a code', test: () => describeDevice('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36') === 'Chrome on Windows' && describeDevice('Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1') === 'Safari on iPhone' && describeDevice('Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:127.0) Gecko/20100101 Firefox/127.0') === 'Firefox on Mac' && describeDevice('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36 Edg/126.0.0.0') === 'Edge on Windows' && describeDevice('Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36') === 'Chrome on Android' && describeDevice('node') === 'Another program (node)' && describeDevice('') === 'Unknown device' && describeDevice('<script>') === 'Unknown device' },
    { id: 'core.account.sessionsHistory', title: 'Sessions are listed and revoked, and the login history comes with its dashboard figures', test: async () => { const { account } = pair(); await account.register({ email: 'ed@example.test', password: 'a long enough pass' }); await account.signIn({ email: 'ed@example.test', password: 'a long enough pass' }); try { await account.signIn({ email: 'ed@example.test', password: 'wrong' }); } catch { /* counted below */ } const list = await account.sessions(); const other = list.sessions.find((s) => !s.current); await account.revokeSession(other.id); const after = await account.sessions(); const h = await account.loginHistory(); return list.sessions.length === 2 && list.sessions.filter((s) => s.current).length === 1 && after.sessions.length === 1 && h.dashboard.successes === 2 && h.dashboard.failures === 1 && h.history[0].success === false && h.history.length === 3; } },
    { id: 'core.account.sessionEnded', title: 'When the server says the session is over the client forgets the token instead of resending it', test: async () => { const { account, srv } = pair(); await account.register({ email: 'flo@example.test', password: 'a long enough pass' }); srv.sessions.clear(); let status = 0; try { await account.me(); } catch (e) { status = e.status; } return status === 401 && !account.signedIn(); } },
    { id: 'core.account.adminViews', title: 'Security events and service objectives load for an administrator, carry the password proof when one is held, and are refused for others', test: async () => { const { account, srv } = pair(); await account.register({ email: 'admin@example.test', password: 'a long enough pass' }); const sec = await account.securityEvents(24); const slo = await account.objectives(); let wrong = 0; try { await account.confirmPassword('nope'); } catch (e) { wrong = e.status; } const noProof = !account.hasProof(); await account.confirmPassword('a long enough pass'); await account.call('GET', '/slo', { area: 'reliability', withProof: true }); const sent = srv.calls.at(-1).proof; await account.signOut(); await account.register({ email: 'user@example.test', password: 'a long enough pass' }); let refused = ''; try { await account.securityEvents(); } catch (e) { refused = `${e.status} ${e.message}`; } return sec.total === 42 && sec.chain.ok && slo.summary.breached === 1 && wrong === 401 && noProof && account.signedIn() && sent === true && refused === '403 Insufficient role'; } }
];
