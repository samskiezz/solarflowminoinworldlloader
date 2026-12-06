'use strict';

require('./helpers');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const http = require('http');
const jwt = require('jsonwebtoken');
const { AccountsStore } = require('../src/accounts/store');
const xml = require('../src/accounts/xml');
const { SamlServiceProvider, NS } = require('../src/accounts/saml');
const { OidcClient } = require('../src/accounts/oidc');

// ---------------------------------------------------------------- helpers

/** Tiny DER encoder so the test can mint a self-signed X.509 certificate for the fake IdP. */
const der = {
    len(n) { if (n < 128) return Buffer.from([n]); const b = []; while (n) { b.unshift(n & 255); n >>= 8; } return Buffer.from([0x80 | b.length, ...b]); },
    tlv(tag, body) { return Buffer.concat([Buffer.from([tag]), der.len(body.length), body]); },
    seq(...items) { return der.tlv(0x30, Buffer.concat(items)); },
    set(...items) { return der.tlv(0x31, Buffer.concat(items)); },
    int(n) { let b = Buffer.from([n]); if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0]), b]); return der.tlv(0x02, b); },
    oid(s) { const p = s.split('.').map(Number); const out = [40 * p[0] + p[1]]; for (const v of p.slice(2)) { const chunk = []; let x = v; do { chunk.unshift(x & 127); x >>= 7; } while (x); for (let i = 0; i < chunk.length - 1; i++) chunk[i] |= 128; out.push(...chunk); } return der.tlv(0x06, Buffer.from(out)); },
    null() { return Buffer.from([0x05, 0x00]); },
    utf8(s) { return der.tlv(0x0c, Buffer.from(s)); },
    utc(d) { return der.tlv(0x17, Buffer.from(d.toISOString().replace(/[-:T]/g, '').slice(2, 14) + 'Z')); },
    bits(b) { return der.tlv(0x03, Buffer.concat([Buffer.from([0]), b])); },
    explicit(n, body) { return der.tlv(0xa0 | n, body); }
};

function selfSignedCert(privateKey, publicKey, cn = 'Fake IdP') {
    const sigAlg = der.seq(der.oid('1.2.840.113549.1.1.11'), der.null());
    const name = der.seq(der.set(der.seq(der.oid('2.5.4.3'), der.utf8(cn))));
    const tbs = der.seq(der.explicit(0, der.int(2)), der.int(7), sigAlg, name, der.seq(der.utc(new Date('2026-01-01T00:00:00Z')), der.utc(new Date('2036-01-01T00:00:00Z'))), name, publicKey.export({ type: 'spki', format: 'der' }));
    const cert = der.seq(tbs, sigAlg, der.bits(crypto.sign('sha256', tbs, privateKey)));
    return `-----BEGIN CERTIFICATE-----\n${cert.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----`;
}

/** Signs the element with the given ID inside `document` (enveloped, exclusive C14N, RSA-SHA256) and returns the new XML text. */
function signElement(document, id, privateKey, { hash = 'sha256', placeAfterIssuer = true } = {}) {
    const root = xml.parse(document);
    const target = id === root.attr('ID') ? root : root.all('Assertion').find((a) => a.attr('ID') === id);
    const digest = crypto.createHash(hash).update(xml.canonicalize(target, { exclusive: true })).digest('base64');
    const sigAlg = hash === 'sha1' ? 'http://www.w3.org/2000/09/xmldsig#rsa-sha1' : `http://www.w3.org/2001/04/xmldsig-more#rsa-${hash}`;
    const digAlg = hash === 'sha1' ? 'http://www.w3.org/2000/09/xmldsig#sha1' : `http://www.w3.org/2001/04/xmlenc#${hash}`;
    const signedInfo = `<ds:SignedInfo xmlns:ds="${NS.ds}"><ds:CanonicalizationMethod Algorithm="http://www.w3.org/2001/10/xml-exc-c14n#"/><ds:SignatureMethod Algorithm="${sigAlg}"/><ds:Reference URI="#${id}"><ds:Transforms><ds:Transform Algorithm="http://www.w3.org/2000/09/xmldsig#enveloped-signature"/><ds:Transform Algorithm="http://www.w3.org/2001/10/xml-exc-c14n#"/></ds:Transforms><ds:DigestMethod Algorithm="${digAlg}"/><ds:DigestValue>${digest}</ds:DigestValue></ds:Reference></ds:SignedInfo>`;
    const signatureValue = crypto.sign(hash, Buffer.from(xml.canonicalize(xml.parse(signedInfo), { exclusive: true })), privateKey).toString('base64');
    const signature = `<ds:Signature xmlns:ds="${NS.ds}">${signedInfo}<ds:SignatureValue>${signatureValue}</ds:SignatureValue></ds:Signature>`;
    // Insert right after the target element's Issuer (the conventional place).
    const open = new RegExp(`(<[^>]*ID="${id}"[^>]*>)`);
    const match = open.exec(document);
    const issuerEnd = placeAfterIssuer ? document.indexOf('</saml:Issuer>', match.index) + '</saml:Issuer>'.length : match.index + match[0].length;
    return document.slice(0, issuerEnd) + signature + document.slice(issuerEnd);
}

function buildResponse({ sp, idpEntityId, requestId, now, nameId = 'ann@sunny.example', audience, recipient, attributes = {}, notOnOrAfterMs = 5 * 60000, status = 'urn:oasis:names:tc:SAML:2.0:status:Success' }) {
    const iso = (ms) => new Date(ms).toISOString();
    const attrs = Object.entries(attributes).map(([k, v]) => `<saml:Attribute Name="${k}">${[].concat(v).map((x) => `<saml:AttributeValue xsi:type="xs:string">${x}</saml:AttributeValue>`).join('')}</saml:Attribute>`).join('');
    return `<samlp:Response xmlns:samlp="${NS.samlp}" xmlns:saml="${NS.saml}" ID="_resp1" Version="2.0" IssueInstant="${iso(now)}" Destination="${sp.acsUrl}"${requestId ? ` InResponseTo="${requestId}"` : ''}><saml:Issuer>${idpEntityId}</saml:Issuer><samlp:Status><samlp:StatusCode Value="${status}"/></samlp:Status><saml:Assertion xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xs="http://www.w3.org/2001/XMLSchema" ID="_assert1" Version="2.0" IssueInstant="${iso(now)}"><saml:Issuer>${idpEntityId}</saml:Issuer><saml:Subject><saml:NameID Format="urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress">${nameId}</saml:NameID><saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer"><saml:SubjectConfirmationData NotOnOrAfter="${iso(now + notOnOrAfterMs)}" Recipient="${recipient || sp.acsUrl}"${requestId ? ` InResponseTo="${requestId}"` : ''}/></saml:SubjectConfirmation></saml:Subject><saml:Conditions NotBefore="${iso(now - 60000)}" NotOnOrAfter="${iso(now + notOnOrAfterMs)}"><saml:AudienceRestriction><saml:Audience>${audience || sp.entityId}</saml:Audience></saml:AudienceRestriction></saml:Conditions><saml:AuthnStatement AuthnInstant="${iso(now)}" SessionIndex="_sess1"><saml:AuthnContext><saml:AuthnContextClassRef>urn:oasis:names:tc:SAML:2.0:ac:classes:PasswordProtectedTransport</saml:AuthnContextClassRef></saml:AuthnContext></saml:AuthnStatement><saml:AttributeStatement>${attrs}</saml:AttributeStatement></saml:Assertion></samlp:Response>`;
}

async function samlHarness(overrides = {}) {
    let now = Date.parse('2026-03-01T09:00:00Z');
    const store = new AccountsStore(null, { clock: () => now });
    await store.init();
    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const certificate = selfSignedCert(privateKey, publicKey);
    const sp = new SamlServiceProvider(store, { entityId: 'https://sp.solarflow.test/saml', acsUrl: 'https://sp.solarflow.test/api/v1/accounts/saml/acs', idp: { entityId: 'https://idp.example/metadata', ssoUrl: 'https://idp.example/sso', certificate }, ...overrides });
    return { store, sp, privateKey, publicKey, certificate, clock: () => now, advance: (ms) => { now += ms; } };
}

// ------------------------------------------------------------------ tests

test('accounts.xml parses namespaces, entities and CDATA and rejects malformed documents', () => {
    const doc = xml.parse('<?xml version="1.0"?><a:root xmlns:a="urn:a" xmlns="urn:d" x="1 &amp; 2"><!-- c --><child y=\'q"\'>t&lt;x<![CDATA[<raw>]]></child><a:k/></a:root>');
    assert.equal(doc.namespace, 'urn:a');
    assert.equal(doc.attr('x'), '1 & 2');
    const child = doc.first('child');
    assert.equal(child.namespace, 'urn:d');
    assert.equal(child.text, 't<x<raw>');
    assert.equal(child.attr('y'), 'q"');
    assert.equal(doc.all('k', 'urn:a').length, 1);
    assert.throws(() => xml.parse('<a><b></a>'), /mismatched/);
    assert.throws(() => xml.parse('<!DOCTYPE x><a/>'), /DOCTYPE/);
    assert.throws(() => xml.parse('<a/><b/>'), /multiple root/);
    assert.throws(() => xml.parse('<a x="1" x="2"/>'), /duplicate/);
});

test('accounts.xml.c14n matches the exclusive canonicalization specification example', () => {
    const doc = xml.parse('<n0:local xmlns:n0="foo:bar" xmlns:n3="ftp://example.org">\n  <n1:elem2 xmlns:n1="http://example.net" xml:lang="en">\n    <n3:stuff xmlns:n3="ftp://example.org"/>\n  </n1:elem2>\n</n0:local>');
    const elem2 = doc.first('elem2');
    assert.equal(xml.canonicalize(elem2, { exclusive: true }), '<n1:elem2 xmlns:n1="http://example.net" xml:lang="en">\n    <n3:stuff xmlns:n3="ftp://example.org"></n3:stuff>\n  </n1:elem2>');
    assert.equal(xml.canonicalize(elem2, { exclusive: false }), '<n1:elem2 xmlns:n0="foo:bar" xmlns:n1="http://example.net" xmlns:n3="ftp://example.org" xml:lang="en">\n    <n3:stuff></n3:stuff>\n  </n1:elem2>');
    // Attribute ordering (no-namespace first, then by namespace URI) and escaping.
    const doc2 = xml.parse('<r xmlns:b="urn:b" xmlns:a="urn:a" b:z="1" a:y="2" m="&quot;&#10;" /><!-- -->');
    assert.equal(xml.canonicalize(doc2), '<r xmlns:a="urn:a" xmlns:b="urn:b" m="&quot;&#xA;" a:y="2" b:z="1"></r>');
    const doc3 = xml.parse('<r xmlns="urn:d"><c xmlns="">x &gt; y</c></r>');
    assert.equal(xml.canonicalize(doc3), '<r xmlns="urn:d"><c xmlns="">x &gt; y</c></r>');
});

test('accounts.saml.login builds a POST-binding AuthnRequest and the SP metadata', async () => {
    const h = await samlHarness();
    const req = await h.sp.createLoginRequest({ relayState: '/jobs' });
    assert.equal(req.binding, 'HTTP-POST');
    assert.equal(req.url, 'https://idp.example/sso');
    const parsed = xml.parse(Buffer.from(req.form.SAMLRequest, 'base64').toString());
    assert.equal(parsed.local, 'AuthnRequest');
    assert.equal(parsed.attr('ID'), req.id);
    assert.equal(parsed.attr('AssertionConsumerServiceURL'), h.sp.acsUrl);
    assert.match(req.redirect, /^https:\/\/idp\.example\/sso\?SAMLRequest=.+&RelayState=%2Fjobs$/);
    assert.match(h.sp.metadata(), /entityID="https:\/\/sp\.solarflow\.test\/saml"/);
});

test('accounts.saml.response verifies a signed assertion against the IdP certificate and maps attributes', async () => {
    const h = await samlHarness();
    const req = await h.sp.createLoginRequest();
    const unsigned = buildResponse({ sp: h.sp, idpEntityId: 'https://idp.example/metadata', requestId: req.id, now: h.clock(), attributes: { 'urn:oid:0.9.2342.19200300.100.1.3': 'ann@sunny.example', displayName: 'Ann Nguyen', groups: ['installers', 'admins'] } });
    const signed = signElement(unsigned, '_assert1', h.privateKey);
    const identity = await h.sp.consumeResponse(Buffer.from(signed).toString('base64'), { relayState: req.relayState });
    assert.equal(identity.email, 'ann@sunny.example');
    assert.equal(identity.name, 'Ann Nguyen');
    assert.deepEqual(identity.groups, ['installers', 'admins']);
    assert.equal(identity.sessionIndex, '_sess1');
    assert.equal(identity.requestId, req.id);
    // Replay of the same assertion is refused, and the request id is consumed.
    await assert.rejects(h.sp.consumeResponse(Buffer.from(signed).toString('base64')), /InResponseTo does not match/);
});

test('accounts.saml.response accepts a Response-level signature (SHA-1 and SHA-256) and rejects tampering or wrong keys', async () => {
    const h = await samlHarness();
    for (const hash of ['sha256', 'sha1']) {
        const req = await h.sp.createLoginRequest();
        const unsigned = buildResponse({ sp: h.sp, idpEntityId: 'https://idp.example/metadata', requestId: req.id, now: h.clock(), nameId: `u-${hash}@sunny.example` });
        const signed = signElement(unsigned, '_resp1', h.privateKey, { hash });
        const identity = await h.sp.consumeResponse(Buffer.from(signed).toString('base64'));
        assert.equal(identity.email, `u-${hash}@sunny.example`);
        // The replay cache keys on the assertion id; the same id is reused by buildResponse, so clear it.
        await h.store.collection('saml_seen').remove('_assert1');
    }
    const req = await h.sp.createLoginRequest();
    const unsigned = buildResponse({ sp: h.sp, idpEntityId: 'https://idp.example/metadata', requestId: req.id, now: h.clock() });
    const signed = signElement(unsigned, '_resp1', h.privateKey);
    await assert.rejects(h.sp.consumeResponse(Buffer.from(signed.replace('ann@sunny.example', 'eve@evil.example')).toString('base64')), /digest mismatch/);
    const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    await assert.rejects(h.sp.consumeResponse(Buffer.from(signElement(unsigned, '_resp1', other.privateKey)).toString('base64')), /Signature verification failed/);
    await assert.rejects(h.sp.consumeResponse(Buffer.from(unsigned).toString('base64')), /is signed/);
    // Signature wrapping: a signed assertion moved under an unsigned one must not be accepted.
    const wrapped = signElement(unsigned, '_assert1', h.privateKey).replace('<saml:AttributeStatement></saml:AttributeStatement>', '');
    const forgedAssertion = unsigned.slice(unsigned.indexOf('<saml:Assertion'), unsigned.indexOf('</saml:Assertion>') + '</saml:Assertion>'.length).replace('_assert1', '_forged').replace('ann@sunny.example', 'eve@evil.example');
    const wrappedDoc = wrapped.replace('<saml:Assertion', `${forgedAssertion}<saml:Assertion`);
    await assert.rejects(h.sp.consumeResponse(Buffer.from(wrappedDoc).toString('base64')), /exactly one Assertion/);
});

test('accounts.saml.response enforces audience, recipient, time window, status, issuer and request binding', async () => {
    const h = await samlHarness();
    const idp = 'https://idp.example/metadata';
    const attempt = async (opts, extra = {}) => {
        const req = await h.sp.createLoginRequest();
        const doc = signElement(buildResponse({ sp: h.sp, idpEntityId: idp, requestId: req.id, now: h.clock(), ...opts }), '_assert1', h.privateKey);
        await h.store.collection('saml_seen').remove('_assert1');
        return h.sp.consumeResponse(Buffer.from(doc).toString('base64'), extra);
    };
    await assert.rejects(attempt({ audience: 'https://someone-else' }), /audience/);
    await assert.rejects(attempt({ recipient: 'https://sp.solarflow.test/other' }), /Recipient/);
    await assert.rejects(attempt({ notOnOrAfterMs: -120000 }), /expired/);
    await assert.rejects(attempt({ status: 'urn:oasis:names:tc:SAML:2.0:status:Responder' }), /IdP returned/);
    await assert.rejects(attempt({ idpEntityId: 'https://idp.other/metadata' }), /issuer/);
    await assert.rejects(attempt({}, { relayState: 'wrong' }), /RelayState/);
    await assert.rejects(attempt({ requestId: '' }), /Unsolicited/);
    const req = await h.sp.createLoginRequest();
    h.advance(11 * 60000);
    const late = signElement(buildResponse({ sp: h.sp, idpEntityId: idp, requestId: req.id, now: h.clock() }), '_assert1', h.privateKey);
    await assert.rejects(h.sp.consumeResponse(Buffer.from(late).toString('base64')), /AuthnRequest has expired/);
    await assert.rejects(h.sp.consumeResponse('bm90IHhtbA=='), /well-formed/);
    const lenient = await samlHarness({ allowUnsolicited: true });
    const ok = await lenient.sp.consumeResponse(Buffer.from(signElement(buildResponse({ sp: lenient.sp, idpEntityId: idp, requestId: '', now: lenient.clock() }), '_assert1', lenient.privateKey)).toString('base64'));
    assert.equal(ok.requestId, null);
});

// ------------------------------------------------------------------- OIDC

/** An in-process OpenID provider: discovery, JWKS, token endpoint with PKCE checking. */
async function fakeIssuer({ clientId = 'solarflow-web', clientSecret = 's3cret' } = {}) {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig', alg: 'RS256' };
    const codes = new Map(); const state = { issuer: null, tokenCalls: 0, idTokenOverrides: {}, nextKid: 'k1' };
    const server = http.createServer((req, res) => {
        const url = new URL(req.url, state.issuer);
        const json = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
        if (url.pathname === '/.well-known/openid-configuration') return json(200, { issuer: state.issuer, authorization_endpoint: `${state.issuer}/authorize`, token_endpoint: `${state.issuer}/token`, jwks_uri: `${state.issuer}/jwks`, id_token_signing_alg_values_supported: ['RS256'], code_challenge_methods_supported: ['S256'] });
        if (url.pathname === '/jwks') return json(200, { keys: [jwk] });
        if (url.pathname === '/token' && req.method === 'POST') {
            let body = '';
            req.on('data', (c) => { body += c; });
            req.on('end', () => {
                state.tokenCalls++;
                const form = new URLSearchParams(body);
                const auth = Buffer.from((req.headers.authorization || '').replace('Basic ', ''), 'base64').toString();
                if (auth !== `${clientId}:${clientSecret}`) return json(401, { error: 'invalid_client' });
                const grant = codes.get(form.get('code'));
                if (!grant || form.get('grant_type') !== 'authorization_code') return json(400, { error: 'invalid_grant' });
                codes.delete(form.get('code'));
                const challenge = crypto.createHash('sha256').update(form.get('code_verifier') || '').digest('base64url');
                if (challenge !== grant.challenge) return json(400, { error: 'invalid_grant', error_description: 'PKCE verification failed' });
                const nowSec = Math.floor(Date.now() / 1000);
                const accessToken = crypto.randomBytes(16).toString('hex');
                const claims = { iss: state.issuer, sub: 'user-42', aud: clientId, exp: nowSec + 300, iat: nowSec, nonce: grant.nonce, email: 'ann@sunny.example', email_verified: true, name: 'Ann Nguyen', groups: ['installers'], at_hash: crypto.createHash('sha256').update(accessToken).digest().subarray(0, 16).toString('base64url'), ...state.idTokenOverrides };
                const idToken = jwt.sign(claims, privateKey.export({ type: 'pkcs1', format: 'pem' }), { algorithm: 'RS256', keyid: state.nextKid });
                return json(200, { access_token: accessToken, token_type: 'Bearer', expires_in: 300, id_token: idToken });
            });
            return undefined;
        }
        return json(404, { error: 'not_found' });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    state.issuer = `http://127.0.0.1:${server.address().port}`;
    return {
        state, issuer: state.issuer, clientId, clientSecret,
        /** Simulates the user authorising at /authorize: returns the code the IdP would redirect back with. */
        authorise(url) { const u = new URL(url); const code = crypto.randomBytes(8).toString('hex'); codes.set(code, { challenge: u.searchParams.get('code_challenge'), nonce: u.searchParams.get('nonce') }); return { code, state: u.searchParams.get('state'), params: u.searchParams }; },
        close: () => new Promise((r) => server.close(r))
    };
}

test('accounts.oidc.flow runs discovery, PKCE authorization code exchange and id_token verification', async () => {
    const idp = await fakeIssuer();
    try {
        const store = new AccountsStore(null);
        await store.init();
        const client = new OidcClient(store, { issuer: idp.issuer, clientId: idp.clientId, clientSecret: idp.clientSecret, redirectUri: 'https://sp.solarflow.test/api/v1/accounts/oidc/callback' });
        const start = await client.createAuthorizationUrl({ returnTo: '/dashboard' });
        const granted = idp.authorise(start.url);
        assert.equal(granted.params.get('code_challenge_method'), 'S256');
        assert.equal(granted.params.get('scope'), 'openid email profile');
        const result = await client.handleCallback({ code: granted.code, state: granted.state });
        assert.equal(result.claims.sub, 'user-42');
        assert.equal(result.claims.email, 'ann@sunny.example');
        assert.equal(result.returnTo, '/dashboard');
        assert.equal(OidcClient.profileFrom(result.claims).name, 'Ann Nguyen');
        // state is single use
        await assert.rejects(client.handleCallback({ code: granted.code, state: granted.state }), /Unknown or already used state/);
        // a stolen code without the verifier fails PKCE at the issuer
        const second = idp.authorise((await client.createAuthorizationUrl()).url);
        const attacker = new OidcClient(store, { issuer: idp.issuer, clientId: idp.clientId, clientSecret: idp.clientSecret, redirectUri: 'https://sp.solarflow.test/api/v1/accounts/oidc/callback' });
        const theirs = idp.authorise((await attacker.createAuthorizationUrl()).url);
        await assert.rejects(attacker.handleCallback({ code: second.code, state: theirs.state }), /PKCE verification failed|invalid_grant/);
        await assert.rejects(client.handleCallback({ error: 'access_denied', error_description: 'user said no' }), /access_denied/);
    } finally { await idp.close(); }
});

test('accounts.oidc.idToken rejects wrong issuer, audience, nonce, expiry and unknown signing keys', async () => {
    const idp = await fakeIssuer();
    try {
        const store = new AccountsStore(null);
        await store.init();
        const client = new OidcClient(store, { issuer: idp.issuer, clientId: idp.clientId, clientSecret: idp.clientSecret, redirectUri: 'https://sp/cb' });
        const run = async (overrides, kid = 'k1') => { idp.state.idTokenOverrides = overrides; idp.state.nextKid = kid; const g = idp.authorise((await client.createAuthorizationUrl()).url); return client.handleCallback({ code: g.code, state: g.state }); };
        await assert.rejects(run({ iss: 'https://evil.example' }), /issuer/);
        await assert.rejects(run({ aud: 'someone-else' }), /audience/);
        await assert.rejects(run({ nonce: 'stale' }), /nonce/);
        await assert.rejects(run({ exp: Math.floor(Date.now() / 1000) - 600 }), /expired/);
        await assert.rejects(run({ aud: [idp.clientId, 'other'], azp: 'other' }), /azp/);
        await assert.rejects(run({}, 'k-unknown'), /not in the issuer's JWKS/);
        const ok = await run({ aud: [idp.clientId, 'other'], azp: idp.clientId });
        assert.equal(ok.claims.sub, 'user-42');
        const wrongIssuer = new OidcClient(store, { issuer: `${idp.issuer}/tenant`, clientId: 'x', redirectUri: 'https://sp/cb' });
        await assert.rejects(wrongIssuer.discover(), /returned 404|does not match/);
    } finally { await idp.close(); }
});
