/**
 * Web hardening (880–884): session fixation protection, double-submit
 * CSRF, per-request CSP nonces, trusted HTML policies and server-side
 * request destination controls.
 *
 * Sessions: ids are random, stored server-side, and `login()` always
 * rotates the id so an attacker who planted a session id before login
 * holds nothing afterwards. CSRF: a signed double-submit token – the cookie
 * value carries an HMAC so the server can verify it issued the token
 * without storing it, and the header must equal the cookie. CSP: a fresh
 * nonce per request, `applyNonce()` stamps inline script/style tags.
 * Trusted HTML: named sanitiser policies produce TrustedHTML values and
 * `render()` refuses raw strings. SSRF: an allowlist of destinations plus
 * DNS resolution with private-address rejection; `pinnedLookup()` makes
 * the HTTP client connect to the address that was validated so a
 * rebinding DNS answer cannot swap it between check and connect.
 */
'use strict';

const crypto = require('crypto');
const dns = require('dns');
const net = require('net');
const DOMPurify = require('isomorphic-dompurify');

// ---------------------------------------------------------- cookies/session

function parseCookies(header) {
    const out = {};
    for (const part of String(header || '').split(';')) {
        const idx = part.indexOf('=');
        if (idx < 0) continue;
        out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
    }
    return out;
}

function cookieString(name, value, options = {}) {
    const bits = [`${name}=${encodeURIComponent(value)}`, 'Path=/', 'HttpOnly', `SameSite=${options.sameSite || 'Lax'}`];
    if (options.secure) bits.push('Secure');
    if (options.maxAge !== undefined) bits.push(`Max-Age=${options.maxAge}`);
    return bits.join('; ');
}

class SessionManager {
    constructor(options = {}) {
        this.ttlMs = Number(options.ttlMs || 8 * 3600000);
        this.sessions = new Map();
        this.audit = options.audit || (() => {});
    }

    newId() { return crypto.randomBytes(32).toString('base64url'); }

    create(data = {}) {
        const id = this.newId();
        const now = Date.now();
        this.sessions.set(id, { id, data: { ...data }, createdAt: now, lastSeen: now, authenticated: false });
        return this.sessions.get(id);
    }

    get(id) {
        const s = id ? this.sessions.get(id) : null;
        if (!s) return null;
        if (Date.now() - s.lastSeen > this.ttlMs) { this.sessions.delete(id); return null; }
        s.lastSeen = Date.now();
        return s;
    }

    /** Copies the session to a fresh id and invalidates the old one. */
    rotate(id) {
        const old = this.get(id);
        const next = this.create(old ? old.data : {});
        if (old) { next.authenticated = old.authenticated; this.sessions.delete(id); }
        next.rotatedFrom = id ? crypto.createHash('sha256').update(id).digest('hex').slice(0, 12) : null;
        return next;
    }

    /** 880: the login path – always rotates before marking authenticated. */
    login(id, user) {
        const next = this.rotate(id);
        next.authenticated = true;
        next.data.user = user;
        next.data.auth_time = Math.floor(Date.now() / 1000);
        this.audit({ type: 'session.login', actor: String(user.userId ?? user.email ?? 'user'), details: { rotated: Boolean(id) } });
        return next;
    }

    destroy(id) { return this.sessions.delete(id); }

    /** Express middleware: `req.session`, `req.sessionLogin(user)`, cookie management. */
    middleware(options = {}) {
        const name = options.cookieName || 'sf.sid';
        const manager = this;
        return (req, res, next) => {
            const cookies = parseCookies(req.headers.cookie);
            let session = manager.get(cookies[name]);
            const issue = (s) => res.setHeader('Set-Cookie', [...(res.getHeader('Set-Cookie') || []), cookieString(name, s.id, { secure: options.secure, sameSite: options.sameSite, maxAge: Math.floor(manager.ttlMs / 1000) })]);
            if (!session) { session = manager.create(); issue(session); }
            req.session = session;
            req.sessionLogin = (user) => { req.session = manager.login(session.id, user); issue(req.session); return req.session; };
            req.sessionDestroy = () => { manager.destroy(req.session.id); res.setHeader('Set-Cookie', cookieString(name, '', { maxAge: 0 })); };
            next();
        };
    }
}

// --------------------------------------------------------------------- CSRF

function issueCsrfToken(secret) {
    const nonce = crypto.randomBytes(16).toString('base64url');
    const mac = crypto.createHmac('sha256', secret).update(nonce).digest('base64url');
    return `${nonce}.${mac}`;
}

function verifyCsrfToken(token, secret) {
    const [nonce, mac] = String(token || '').split('.');
    if (!nonce || !mac) return false;
    const expected = crypto.createHmac('sha256', secret).update(nonce).digest('base64url');
    return mac.length === expected.length && crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(expected));
}

/** 881: signed double-submit cookie. Safe methods get a token; unsafe ones must echo it in a header. */
function csrfProtection(options = {}) {
    const secret = options.secret;
    if (!secret) throw new Error('csrfProtection needs a secret');
    const cookieName = options.cookieName || 'sf.csrf';
    const headerName = (options.headerName || 'x-csrf-token').toLowerCase();
    const safe = new Set(['GET', 'HEAD', 'OPTIONS']);
    return (req, res, next) => {
        const cookies = parseCookies(req.headers.cookie);
        let token = cookies[cookieName];
        if (!token || !verifyCsrfToken(token, secret)) {
            token = issueCsrfToken(secret);
            // The CSRF cookie is deliberately readable by scripts (double submit).
            res.setHeader('Set-Cookie', [...(res.getHeader('Set-Cookie') || []), `${cookieName}=${token}; Path=/; SameSite=Strict${options.secure ? '; Secure' : ''}`]);
            if (!safe.has(req.method)) return res.status(403).json({ error: 'csrf_token_missing' });
        }
        res.locals.csrfToken = token;
        if (safe.has(req.method)) return next();
        const presented = req.headers[headerName] || (req.body && req.body._csrf) || '';
        if (presented.length !== token.length || !crypto.timingSafeEqual(Buffer.from(presented), Buffer.from(token))) {
            return res.status(403).json({ error: 'csrf_token_invalid' });
        }
        return next();
    };
}

// ---------------------------------------------------------------- CSP nonce

const DEFAULT_CSP = {
    'default-src': ["'self'"], 'script-src': ["'self'"], 'style-src': ["'self'"], 'img-src': ["'self'", 'data:', 'https:'],
    'connect-src': ["'self'"], 'font-src': ["'self'"], 'object-src': ["'none'"], 'base-uri': ["'self'"], 'frame-ancestors': ["'none'"], 'form-action': ["'self'"]
};

function buildCsp(nonce, directives = DEFAULT_CSP) {
    return Object.entries(directives).map(([k, v]) => {
        const values = [...v];
        if (k === 'script-src' || k === 'style-src') values.push(`'nonce-${nonce}'`);
        return `${k} ${values.join(' ')}`;
    }).join('; ');
}

/** 882: a new nonce per response; `res.locals.cspNonce` is for templates. */
function cspNonce(options = {}) {
    return (req, res, next) => {
        const nonce = crypto.randomBytes(16).toString('base64');
        res.locals.cspNonce = nonce;
        res.setHeader(options.reportOnly ? 'Content-Security-Policy-Report-Only' : 'Content-Security-Policy', buildCsp(nonce, options.directives));
        next();
    };
}

/** Stamps `nonce="…"` on inline <script> and <style> tags that lack one. */
function applyNonce(html, nonce) {
    return String(html).replace(/<(script|style)\b([^>]*)>/gi, (tag, name, attrs) => {
        if (/\bnonce=/.test(attrs)) return tag;
        return `<${name}${attrs} nonce="${nonce}">`;
    });
}

// ------------------------------------------------------------ trusted HTML

class TrustedHTML {
    constructor(html, policy) { this.html = String(html); this.policy = policy; Object.freeze(this); }
    toString() { return this.html; }
    toJSON() { return { trusted: true, policy: this.policy, html: this.html }; }
}

const POLICIES = {
    plain: { ALLOWED_TAGS: [], ALLOWED_ATTR: [] },
    inline: { ALLOWED_TAGS: ['b', 'i', 'em', 'strong', 'code', 'br'], ALLOWED_ATTR: [] },
    richText: { ALLOWED_TAGS: ['p', 'br', 'b', 'i', 'em', 'strong', 'u', 's', 'code', 'pre', 'ul', 'ol', 'li', 'h1', 'h2', 'h3', 'h4', 'blockquote', 'a', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'img'], ALLOWED_ATTR: ['href', 'title', 'src', 'alt', 'width', 'height'], ALLOWED_URI_REGEXP: /^(?:https?:|mailto:|\/(?!\/))/i }
};

/** 883: every HTML string must pass through a named policy to become TrustedHTML. */
class TrustedHtmlPolicyFactory {
    constructor(options = {}) {
        this.policies = { ...POLICIES, ...(options.policies || {}) };
        this.audit = options.audit || (() => {});
    }

    createPolicy(name, config) { this.policies[name] = config; return this; }

    sanitize(policyName, html) {
        const policy = this.policies[policyName];
        if (!policy) { const e = new Error(`Unknown HTML policy ${policyName}`); e.status = 400; throw e; }
        const input = String(html ?? '');
        let clean = DOMPurify.sanitize(input, { ...policy, USE_PROFILES: { html: true }, ADD_ATTR: [] });
        // Links open safely; anything that is not an allowed scheme was already dropped.
        if ((policy.ALLOWED_TAGS || []).includes('a')) clean = clean.replace(/<a\b([^>]*)>/gi, (t, attrs) => (/\brel=/.test(attrs) ? t : `<a${attrs} rel="noopener noreferrer">`));
        if (clean !== input) this.audit({ type: 'html.sanitised', details: { policy: policyName, removed: input.length - clean.length } });
        return new TrustedHTML(clean, policyName);
    }

    isTrusted(value) { return value instanceof TrustedHTML; }

    /** The rendering boundary: raw strings are refused, trusted values pass. */
    render(value) {
        if (!(value instanceof TrustedHTML)) { const e = new Error('Refusing to render untrusted HTML'); e.status = 500; throw e; }
        return value.html;
    }
}

// --------------------------------------------------------------------- SSRF

function ipToInt(ip) { return ip.split('.').reduce((n, o) => n * 256 + Number(o), 0); }

/** True for loopback, private, link-local, metadata, multicast and unspecified addresses. */
function isPrivateAddress(ip) {
    const v = net.isIP(ip);
    if (v === 4) {
        const n = ipToInt(ip);
        const inRange = (cidr, bits) => (n >>> (32 - bits)) === (ipToInt(cidr) >>> (32 - bits));
        return inRange('0.0.0.0', 8) || inRange('10.0.0.0', 8) || inRange('127.0.0.0', 8) || inRange('169.254.0.0', 16) || inRange('172.16.0.0', 12) ||
            inRange('192.168.0.0', 16) || inRange('100.64.0.0', 10) || inRange('192.0.0.0', 24) || inRange('198.18.0.0', 15) || n >= ipToInt('224.0.0.0');
    }
    if (v === 6) {
        const lower = ip.toLowerCase();
        if (lower === '::' || lower === '::1') return true;
        if (/^::ffff:(\d+\.\d+\.\d+\.\d+)$/.test(lower)) return isPrivateAddress(lower.replace(/^::ffff:/, ''));
        if (/^(fc|fd)/.test(lower)) return true; // unique local
        if (/^fe[89ab]/.test(lower)) return true; // link local
        if (/^ff/.test(lower)) return true; // multicast
        if (/^64:ff9b::/.test(lower) || /^2002:/.test(lower)) return true; // NAT64 / 6to4 can hide v4 ranges
        return false;
    }
    return true;
}

function hostMatches(pattern, host) {
    if (pattern === host) return true;
    if (pattern.startsWith('*.')) return host.endsWith(pattern.slice(1)) && host.length > pattern.length - 1;
    return false;
}

/** 884: destination allowlist with DNS resolution and private-address checks. */
class DestinationPolicy {
    /**
     * @param {object} options
     * @param {string[]} [options.allowHosts]   exact hosts or `*.example.com`
     * @param {number[]} [options.allowPorts]   default 80, 443
     * @param {function} [options.resolve]      (host) => Promise<string[]> (dns.lookup all by default)
     * @param {boolean} [options.allowPrivate]  for tests against local receivers
     */
    constructor(options = {}) {
        this.allowHosts = (options.allowHosts || []).map((h) => h.toLowerCase());
        this.allowPorts = options.allowPorts || [80, 443];
        this.allowPrivate = Boolean(options.allowPrivate);
        this.resolve = options.resolve || (async (host) => (await dns.promises.lookup(host, { all: true })).map((a) => a.address));
        this.audit = options.audit || (() => {});
    }

    /** Returns { ok, reason, url, host, port, addresses } – never throws for policy failures. */
    async check(input, actor = 'system') {
        const deny = (reason, extra = {}) => { this.audit({ type: 'ssrf.blocked', actor, outcome: 'failure', severity: 'high', details: { url: String(input).slice(0, 200), reason } }); return { ok: false, reason, ...extra }; };
        let url;
        try { url = new URL(String(input)); } catch { return deny('invalid_url'); }
        if (!['http:', 'https:'].includes(url.protocol)) return deny('scheme_not_allowed', { scheme: url.protocol });
        if (url.username || url.password) return deny('credentials_in_url');
        const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
        const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
        if (!this.allowPorts.includes(port)) return deny('port_not_allowed', { port });
        if (this.allowHosts.length && !this.allowHosts.some((p) => hostMatches(p, host))) return deny('host_not_allowed', { host });
        let addresses;
        if (net.isIP(host)) {
            addresses = [host];
            if (!this.allowHosts.length) return deny('ip_literal_not_allowed', { host });
        } else {
            try { addresses = await this.resolve(host); } catch { return deny('dns_failed', { host }); }
            if (!addresses || !addresses.length) return deny('dns_failed', { host });
        }
        if (!this.allowPrivate) {
            const bad = addresses.find((a) => isPrivateAddress(a));
            if (bad) return deny('private_address', { host, address: bad });
        }
        return { ok: true, url: url.toString(), host, port, addresses };
    }

    /**
     * A `lookup` function for http.request/axios that returns only the
     * addresses validated by `check()`, so a second DNS answer cannot
     * redirect the connection (DNS rebinding).
     */
    pinnedLookup(decision) {
        const addresses = decision.addresses;
        return (hostname, options, callback) => {
            const cb = typeof options === 'function' ? options : callback;
            if (hostname.toLowerCase() !== decision.host) return cb(new Error(`lookup refused for ${hostname}: not the validated host`));
            const family = net.isIP(addresses[0]);
            if (options && typeof options === 'object' && options.all) return cb(null, addresses.map((address) => ({ address, family: net.isIP(address) })));
            return cb(null, addresses[0], family);
        };
    }
}

module.exports = {
    SessionManager, parseCookies, cookieString,
    csrfProtection, issueCsrfToken, verifyCsrfToken,
    cspNonce, buildCsp, applyNonce, DEFAULT_CSP,
    TrustedHTML, TrustedHtmlPolicyFactory, POLICIES,
    DestinationPolicy, isPrivateAddress, hostMatches
};
