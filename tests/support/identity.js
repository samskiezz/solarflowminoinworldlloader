'use strict';

// Stand-ins for the outside parties the accounts area talks to, shared by the route tests:
// a software passkey authenticator, a SAML identity provider (self-signed certificate, signed
// responses) and an OpenID Connect issuer on a local port.
const crypto = require('crypto');
const http = require('http');
const jwt = require('jsonwebtoken');
const xml = require('../../src/accounts/xml');
const cbor = require('../../src/accounts/cbor');
const { NS } = require('../../src/accounts/saml');

const b64u = (b) => Buffer.from(b).toString('base64url');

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

async function fakeIssuer({ clientId = 'solarflow-web', clientSecret = 's3cret', clock = Date.now } = {}) {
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
                const nowSec = Math.floor(clock() / 1000);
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

/** A software authenticator: builds attestation objects and assertions like a real one would. */
function authenticator({ kind = 'ec', rpId, origin }) {
    const RP_ID = rpId; const ORIGIN = origin;
    const pair = kind === 'ec' ? crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }) : crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const jwk = pair.publicKey.export({ format: 'jwk' });
    const alg = kind === 'ec' ? -7 : -257;
    const cose = kind === 'ec'
        ? new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x, 'base64url')], [-3, Buffer.from(jwk.y, 'base64url')]])
        : new Map([[1, 3], [3, -257], [-1, Buffer.from(jwk.n, 'base64url')], [-2, Buffer.from(jwk.e, 'base64url')]]);
    const credentialId = crypto.randomBytes(16);
    const rpIdHash = crypto.createHash('sha256').update(RP_ID).digest();
    const sign = (data) => crypto.sign('sha256', data, alg === -7 ? { key: pair.privateKey, dsaEncoding: 'der' } : pair.privateKey);
    const clientData = (type, challenge) => b64u(JSON.stringify({ type, challenge, origin: ORIGIN, crossOrigin: false }));
    return {
        id: b64u(credentialId), alg,
        register(challenge, { fmt = 'none', counter = 0, flags = 0x41, rpHash = rpIdHash } = {}) {
            const head = Buffer.alloc(37); rpHash.copy(head, 0); head[32] = flags; head.writeUInt32BE(counter, 33);
            const idLen = Buffer.alloc(2); idLen.writeUInt16BE(credentialId.length);
            const authData = Buffer.concat([head, Buffer.alloc(16, 0xab), idLen, credentialId, cbor.encode(cose)]);
            const clientDataJSON = clientData('webauthn.create', challenge);
            const clientHash = crypto.createHash('sha256').update(Buffer.from(clientDataJSON, 'base64url')).digest();
            const attStmt = fmt === 'packed' ? new Map([['alg', alg], ['sig', sign(Buffer.concat([authData, clientHash]))]]) : new Map();
            return { id: this.id, rawId: this.id, type: 'public-key', transports: ['internal'], response: { clientDataJSON, attestationObject: b64u(cbor.encode(new Map([['fmt', fmt], ['attStmt', attStmt], ['authData', authData]]))) } };
        },
        assert(challenge, { counter = 1, flags = 0x05, tamper = false, userHandle = null } = {}) {
            const authData = Buffer.alloc(37); rpIdHash.copy(authData, 0); authData[32] = flags; authData.writeUInt32BE(counter, 33);
            const clientDataJSON = clientData('webauthn.get', challenge);
            const clientHash = crypto.createHash('sha256').update(Buffer.from(clientDataJSON, 'base64url')).digest();
            let signature = sign(Buffer.concat([authData, clientHash]));
            if (tamper) signature = Buffer.concat([signature.subarray(0, -1), Buffer.from([signature.at(-1) ^ 1])]);
            return { id: this.id, rawId: this.id, type: 'public-key', response: { clientDataJSON, authenticatorData: b64u(authData), signature: b64u(signature), userHandle: userHandle && b64u(userHandle) } };
        }
    };
}

module.exports = { selfSignedCert, signElement, buildResponse, fakeIssuer, authenticator, b64u };
