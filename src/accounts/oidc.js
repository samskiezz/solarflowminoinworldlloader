/**
 * OpenID Connect relying party (item 7): discovery, authorization-code flow
 * with PKCE (S256), state/nonce binding, token exchange and id_token
 * verification (RS256 via the issuer's JWKS, iss/aud/azp/exp/iat/nonce).
 * `fetch` is injectable so tests can run against an in-process issuer.
 */
'use strict';

const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { HttpError, newId, randomToken } = require('./store');

const b64u = (b) => Buffer.from(b).toString('base64url');

class OidcClient {
    constructor(store, { issuer, clientId, clientSecret = null, redirectUri, scopes = ['openid', 'email', 'profile'], fetch: fetchImpl = globalThis.fetch, clockSkewSec = 60, pendingTtlMs = 10 * 60000, httpTimeoutMs = 10000 }) {
        if (!issuer || !clientId || !redirectUri) throw new HttpError(500, 'OIDC client needs issuer, clientId and redirectUri');
        this.store = store;
        this.issuer = issuer.replace(/\/+$/, '');
        this.clientId = clientId;
        this.clientSecret = clientSecret;
        this.redirectUri = redirectUri;
        this.scopes = scopes;
        this.fetch = fetchImpl;
        this.clockSkewSec = clockSkewSec;
        this.pendingTtlMs = pendingTtlMs;
        this.httpTimeoutMs = httpTimeoutMs;
        this.pending = store.collection('oidc_pending');
        this.metadata = null;
        this.jwks = { keys: [], fetchedAt: 0 };
    }

    async http(url, options = {}) {
        if (!this.fetch) throw new HttpError(500, 'No fetch implementation available');
        let response;
        try { response = await this.fetch(url, { ...options, signal: AbortSignal.timeout(this.httpTimeoutMs) }); } catch (error) { throw new HttpError(502, `OIDC request to ${url} failed: ${error.message}`); }
        const text = await response.text();
        let body = null;
        try { body = text ? JSON.parse(text) : null; } catch { body = null; }
        if (!response.ok) throw new HttpError(502, `OIDC ${url} returned ${response.status}${body && body.error ? `: ${body.error}` : ''}`);
        if (body === null) throw new HttpError(502, `OIDC ${url} returned non-JSON`);
        return body;
    }

    /** Fetches and validates the issuer's discovery document (once). */
    async discover() {
        if (this.metadata) return this.metadata;
        const meta = await this.http(`${this.issuer}/.well-known/openid-configuration`);
        if (meta.issuer !== this.issuer && meta.issuer !== `${this.issuer}/`) throw new HttpError(502, `Discovery issuer ${meta.issuer} does not match ${this.issuer}`);
        for (const field of ['authorization_endpoint', 'token_endpoint', 'jwks_uri']) if (!meta[field]) throw new HttpError(502, `Discovery document lacks ${field}`);
        if (Array.isArray(meta.id_token_signing_alg_values_supported) && !meta.id_token_signing_alg_values_supported.includes('RS256')) throw new HttpError(502, 'Issuer does not support RS256 id_tokens');
        if (Array.isArray(meta.code_challenge_methods_supported) && !meta.code_challenge_methods_supported.includes('S256')) throw new HttpError(502, 'Issuer does not support PKCE S256');
        this.metadata = meta;
        return meta;
    }

    async loadJwks(force = false) {
        if (!force && this.jwks.keys.length && this.store.now() - this.jwks.fetchedAt < 3600000) return this.jwks.keys;
        const meta = await this.discover();
        const body = await this.http(meta.jwks_uri);
        if (!Array.isArray(body.keys)) throw new HttpError(502, 'JWKS has no keys');
        this.jwks = { keys: body.keys, fetchedAt: this.store.now() };
        return this.jwks.keys;
    }

    async keyFor(kid) {
        let keys = await this.loadJwks();
        let match = keys.find((k) => k.kid === kid && (!k.use || k.use === 'sig'));
        if (!match) { keys = await this.loadJwks(true); match = keys.find((k) => k.kid === kid); }
        if (!match) throw new HttpError(401, `id_token key ${kid} is not in the issuer's JWKS`);
        if (match.kty !== 'RSA') throw new HttpError(401, 'Only RSA signing keys are supported');
        return crypto.createPublicKey({ key: match, format: 'jwk' });
    }

    /** Starts the flow: PKCE verifier/challenge, state and nonce are stored until the callback. */
    async createAuthorizationUrl({ loginHint = null, prompt = null, returnTo = null } = {}) {
        const meta = await this.discover();
        const verifier = randomToken(48); // 64 chars, within the 43..128 range
        const challenge = b64u(crypto.createHash('sha256').update(verifier).digest());
        const state = randomToken(24); const nonce = randomToken(24);
        await this.pending.put({ id: state, nonce, verifier, returnTo, createdAt: this.store.iso(), expiresAt: this.store.iso(this.store.now() + this.pendingTtlMs) });
        const params = new URLSearchParams({ response_type: 'code', client_id: this.clientId, redirect_uri: this.redirectUri, scope: this.scopes.join(' '), state, nonce, code_challenge: challenge, code_challenge_method: 'S256' });
        if (loginHint) params.set('login_hint', loginHint);
        if (prompt) params.set('prompt', prompt);
        return { url: `${meta.authorization_endpoint}${meta.authorization_endpoint.includes('?') ? '&' : '?'}${params}`, state, nonce };
    }

    /** Completes the flow from the callback query: exchanges the code and verifies the id_token. */
    async handleCallback({ code, state, error, error_description: errorDescription }) {
        if (error) throw new HttpError(401, `Identity provider error: ${error}${errorDescription ? ` (${errorDescription})` : ''}`);
        if (!code || !state) throw new HttpError(400, 'code and state are required');
        const pendingRecord = this.pending.get(state);
        if (!pendingRecord) throw new HttpError(401, 'Unknown or already used state');
        await this.pending.remove(state);
        if (Date.parse(pendingRecord.expiresAt) <= this.store.now()) throw new HttpError(401, 'Login attempt expired; start again');
        const meta = await this.discover();
        const form = new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: this.redirectUri, client_id: this.clientId, code_verifier: pendingRecord.verifier });
        const headers = { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' };
        if (this.clientSecret) headers.authorization = `Basic ${Buffer.from(`${encodeURIComponent(this.clientId)}:${encodeURIComponent(this.clientSecret)}`).toString('base64')}`;
        const tokens = await this.http(meta.token_endpoint, { method: 'POST', headers, body: form.toString() });
        if (!tokens.id_token) throw new HttpError(502, 'Token response has no id_token');
        const claims = await this.verifyIdToken(tokens.id_token, { nonce: pendingRecord.nonce });
        if (tokens.access_token && claims.at_hash) {
            const expected = b64u(crypto.createHash('sha256').update(tokens.access_token).digest().subarray(0, 16));
            if (expected !== claims.at_hash) throw new HttpError(401, 'at_hash does not match the access token');
        }
        return { claims, tokens: { access_token: tokens.access_token || null, refresh_token: tokens.refresh_token || null, expires_in: tokens.expires_in || null, token_type: tokens.token_type || null }, returnTo: pendingRecord.returnTo };
    }

    async verifyIdToken(idToken, { nonce }) {
        const decoded = jwt.decode(idToken, { complete: true });
        if (!decoded || !decoded.header) throw new HttpError(401, 'id_token is not a JWT');
        if (decoded.header.alg !== 'RS256') throw new HttpError(401, `id_token alg ${decoded.header.alg} is not RS256`);
        const key = await this.keyFor(decoded.header.kid);
        let claims;
        try {
            claims = jwt.verify(idToken, key.export({ type: 'spki', format: 'pem' }), { algorithms: ['RS256'], audience: this.clientId, clockTimestamp: Math.floor(this.store.now() / 1000), clockTolerance: this.clockSkewSec });
        } catch (error) { throw new HttpError(401, `id_token rejected: ${error.message}`); }
        if (claims.iss !== this.issuer && claims.iss !== `${this.issuer}/`) throw new HttpError(401, `id_token issuer ${claims.iss} does not match`);
        if (Array.isArray(claims.aud) && claims.aud.length > 1 && claims.azp !== this.clientId) throw new HttpError(401, 'id_token azp does not match the client');
        if (typeof claims.iat !== 'number' || claims.iat > Math.floor(this.store.now() / 1000) + this.clockSkewSec) throw new HttpError(401, 'id_token iat is in the future');
        if (!claims.sub) throw new HttpError(401, 'id_token has no sub');
        if (nonce !== undefined && claims.nonce !== nonce) throw new HttpError(401, 'id_token nonce mismatch');
        return claims;
    }

    async expirePending(now = this.store.now()) {
        for (const p of this.pending.find((p) => Date.parse(p.expiresAt) <= now)) await this.pending.remove(p.id);
    }

    static profileFrom(claims) {
        return { subject: claims.sub, email: claims.email || null, emailVerified: Boolean(claims.email_verified), name: claims.name || [claims.given_name, claims.family_name].filter(Boolean).join(' ') || null, groups: Array.isArray(claims.groups) ? claims.groups : [], picture: claims.picture || null, id: newId('oidc') };
    }
}

module.exports = { OidcClient };
