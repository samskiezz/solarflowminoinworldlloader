/**
 * SAML 2.0 service provider (item 6) for the HTTP-POST binding: AuthnRequest
 * generation, XML Signature verification (RSA with SHA-1/256/512 over the
 * canonicalised SignedInfo, enveloped-signature + exclusive C14N reference
 * transforms) against the configured IdP certificate, Conditions / Audience /
 * SubjectConfirmation / InResponseTo checks and attribute mapping.
 */
'use strict';

const crypto = require('crypto');
const zlib = require('zlib');
const xml = require('./xml');
const { HttpError, newId, randomToken } = require('./store');

const NS = {
    saml: 'urn:oasis:names:tc:SAML:2.0:assertion',
    samlp: 'urn:oasis:names:tc:SAML:2.0:protocol',
    ds: 'http://www.w3.org/2000/09/xmldsig#',
    ec: 'http://www.w3.org/2001/10/xml-exc-c14n#'
};
const SIG_ALGS = {
    'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256': 'sha256',
    'http://www.w3.org/2001/04/xmldsig-more#rsa-sha512': 'sha512',
    'http://www.w3.org/2000/09/xmldsig#rsa-sha1': 'sha1'
};
const DIGEST_ALGS = {
    'http://www.w3.org/2001/04/xmlenc#sha256': 'sha256',
    'http://www.w3.org/2001/04/xmlenc#sha512': 'sha512',
    'http://www.w3.org/2000/09/xmldsig#sha1': 'sha1'
};
const C14N = {
    'http://www.w3.org/2001/10/xml-exc-c14n#': { exclusive: true },
    'http://www.w3.org/2001/10/xml-exc-c14n#WithComments': { exclusive: true },
    'http://www.w3.org/TR/2001/REC-xml-c14n-20010315': { exclusive: false },
    'http://www.w3.org/TR/2001/REC-xml-c14n-20010315#WithComments': { exclusive: false },
    'http://www.w3.org/2006/12/xml-c14n11': { exclusive: false }
};
const ENVELOPED = 'http://www.w3.org/2000/09/xmldsig#enveloped-signature';
const STATUS_SUCCESS = 'urn:oasis:names:tc:SAML:2.0:status:Success';
const DEFAULT_ATTRIBUTE_MAP = {
    email: ['email', 'mail', 'emailaddress', 'urn:oid:0.9.2342.19200300.100.1.3', 'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress'],
    name: ['displayName', 'name', 'cn', 'urn:oid:2.16.840.1.113730.3.1.241', 'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/name'],
    firstName: ['givenName', 'firstName', 'urn:oid:2.5.4.42', 'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/givenname'],
    lastName: ['sn', 'surname', 'lastName', 'urn:oid:2.5.4.4', 'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/surname'],
    groups: ['groups', 'memberOf', 'http://schemas.microsoft.com/ws/2008/06/identity/claims/groups', 'http://schemas.xmlsoap.org/claims/Group']
};

function findById(root, id) {
    const walk = (el) => {
        for (const key of ['ID', 'Id', 'id']) if (el.attr(key) === id) return el;
        for (const child of el.elements) { const hit = walk(child); if (hit) return hit; }
        return null;
    };
    return walk(root);
}

function keyFrom({ certificate, publicKey }) {
    if (publicKey) return crypto.createPublicKey(publicKey);
    if (!certificate) throw new HttpError(500, 'IdP certificate or public key is not configured');
    const pem = /-----BEGIN/.test(certificate) ? certificate : `-----BEGIN CERTIFICATE-----\n${certificate.replace(/\s+/g, '').match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----`;
    return new crypto.X509Certificate(pem).publicKey;
}

/**
 * Verifies one ds:Signature. Returns the signed element. The reference must
 * point at the Signature's own parent (no signature wrapping) and digests
 * must match after the declared transforms.
 */
function verifySignature(signature, root, key) {
    if (signature.namespace !== NS.ds) throw new HttpError(400, 'Signature is not in the XML DSig namespace');
    const signedInfo = signature.first('SignedInfo', NS.ds);
    const sigValue = signature.first('SignatureValue', NS.ds);
    if (!signedInfo || !sigValue) throw new HttpError(400, 'Signature is missing SignedInfo or SignatureValue');
    const c14nMethod = signedInfo.first('CanonicalizationMethod', NS.ds);
    const c14n = C14N[c14nMethod && c14nMethod.attr('Algorithm')];
    if (!c14n) throw new HttpError(400, `Unsupported canonicalization ${c14nMethod && c14nMethod.attr('Algorithm')}`);
    const sigMethod = signedInfo.first('SignatureMethod', NS.ds);
    const hash = SIG_ALGS[sigMethod && sigMethod.attr('Algorithm')];
    if (!hash) throw new HttpError(400, `Unsupported signature algorithm ${sigMethod && sigMethod.attr('Algorithm')}`);
    const references = signedInfo.find('Reference', NS.ds);
    if (references.length !== 1) throw new HttpError(400, 'Exactly one Reference is required');
    const reference = references[0];
    const uri = reference.attr('URI') || '';
    const target = uri === '' ? root : findById(root, uri.replace(/^#/, ''));
    if (!target) throw new HttpError(400, `Reference ${uri} not found`);
    if (target !== signature.parent) throw new HttpError(400, 'Reference does not point at the element enclosing the signature');
    const transforms = (reference.first('Transforms', NS.ds) || { find: () => [] }).find('Transform', NS.ds).map((t) => t);
    let enveloped = false; let refC14n = { exclusive: false }; let inclusivePrefixes = [];
    for (const t of transforms) {
        const alg = t.attr('Algorithm');
        if (alg === ENVELOPED) enveloped = true;
        else if (C14N[alg]) {
            refC14n = C14N[alg];
            const inc = t.first('InclusiveNamespaces', NS.ec);
            inclusivePrefixes = inc && inc.attr('PrefixList') ? inc.attr('PrefixList').trim().split(/\s+/) : [];
        } else throw new HttpError(400, `Unsupported transform ${alg}`);
    }
    if (!enveloped) throw new HttpError(400, 'Reference must use the enveloped-signature transform');
    const digestMethod = reference.first('DigestMethod', NS.ds);
    const digestAlg = DIGEST_ALGS[digestMethod && digestMethod.attr('Algorithm')];
    if (!digestAlg) throw new HttpError(400, `Unsupported digest ${digestMethod && digestMethod.attr('Algorithm')}`);
    const digestValue = Buffer.from((reference.first('DigestValue', NS.ds) || { text: '' }).text.replace(/\s+/g, ''), 'base64');
    const canonicalTarget = xml.canonicalize(target, { ...refC14n, inclusivePrefixes, exclude: signature });
    const actual = crypto.createHash(digestAlg).update(canonicalTarget).digest();
    if (actual.length !== digestValue.length || !crypto.timingSafeEqual(actual, digestValue)) throw new HttpError(400, 'Reference digest mismatch');
    const siC14n = c14nMethod.first('InclusiveNamespaces', NS.ec);
    const canonicalSignedInfo = xml.canonicalize(signedInfo, { ...c14n, inclusivePrefixes: siC14n && siC14n.attr('PrefixList') ? siC14n.attr('PrefixList').trim().split(/\s+/) : [] });
    const ok = crypto.verify(hash, Buffer.from(canonicalSignedInfo), key, Buffer.from(sigValue.text.replace(/\s+/g, ''), 'base64'));
    if (!ok) throw new HttpError(400, 'Signature verification failed');
    return target;
}

class SamlServiceProvider {
    constructor(store, { entityId, acsUrl, idp, attributeMap = {}, clockSkewMs = 60000, allowUnsolicited = false, requestTtlMs = 10 * 60000 }) {
        if (!entityId || !acsUrl || !idp || !idp.entityId || !idp.ssoUrl) throw new HttpError(500, 'SAML SP needs entityId, acsUrl and idp { entityId, ssoUrl, certificate }');
        this.store = store;
        this.entityId = entityId;
        this.acsUrl = acsUrl;
        this.idp = idp;
        this.attributeMap = { ...DEFAULT_ATTRIBUTE_MAP, ...attributeMap };
        this.clockSkewMs = clockSkewMs;
        this.allowUnsolicited = allowUnsolicited;
        this.requestTtlMs = requestTtlMs;
        this.requests = store.collection('saml_requests');
    }

    static verifySignature(signature, root, key) { return verifySignature(signature, root, key); }

    /** HTTP-POST (and Redirect-ready deflated) AuthnRequest. */
    async createLoginRequest({ relayState = null } = {}) {
        const id = `_${randomToken(20)}`;
        const issueInstant = this.store.iso();
        const body = `<samlp:AuthnRequest xmlns:samlp="${NS.samlp}" xmlns:saml="${NS.saml}" ID="${id}" Version="2.0" IssueInstant="${issueInstant}" Destination="${xml.escapeAttr(this.idp.ssoUrl)}" ProtocolBinding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" AssertionConsumerServiceURL="${xml.escapeAttr(this.acsUrl)}"><saml:Issuer>${xml.escapeText(this.entityId)}</saml:Issuer><samlp:NameIDPolicy Format="urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress" AllowCreate="true"/></samlp:AuthnRequest>`;
        const relay = relayState || newId('rs');
        await this.requests.put({ id, relayState: relay, createdAt: issueInstant, expiresAt: this.store.iso(this.store.now() + this.requestTtlMs) });
        return {
            id, relayState: relay, url: this.idp.ssoUrl, binding: 'HTTP-POST',
            form: { SAMLRequest: Buffer.from(body).toString('base64'), RelayState: relay },
            redirect: `${this.idp.ssoUrl}${this.idp.ssoUrl.includes('?') ? '&' : '?'}SAMLRequest=${encodeURIComponent(zlib.deflateRawSync(body).toString('base64'))}&RelayState=${encodeURIComponent(relay)}`,
            xml: body
        };
    }

    inWindow(notBefore, notOnOrAfter, now) {
        if (notBefore && Date.parse(notBefore) - this.clockSkewMs > now) return `not yet valid (NotBefore ${notBefore})`;
        if (notOnOrAfter && Date.parse(notOnOrAfter) + this.clockSkewMs <= now) return `expired (NotOnOrAfter ${notOnOrAfter})`;
        return null;
    }

    /** Validates a SAMLResponse (base64, HTTP-POST binding) and returns the mapped identity. */
    async consumeResponse(samlResponse, { relayState = null, now = this.store.now() } = {}) {
        let doc;
        try { doc = xml.parse(Buffer.from(String(samlResponse || ''), 'base64').toString('utf8')); } catch (error) { throw new HttpError(400, `SAMLResponse is not well-formed XML: ${error.message}`); }
        if (doc.local !== 'Response' || doc.namespace !== NS.samlp) throw new HttpError(400, 'Root element is not a samlp:Response');
        if (doc.attr('Destination') && doc.attr('Destination') !== this.acsUrl) throw new HttpError(400, 'Response Destination does not match the ACS URL');
        const status = doc.first('Status', NS.samlp);
        const statusCode = status && status.first('StatusCode', NS.samlp);
        if (!statusCode || statusCode.attr('Value') !== STATUS_SUCCESS) {
            const message = status && status.first('StatusMessage', NS.samlp);
            throw new HttpError(401, `IdP returned ${statusCode ? statusCode.attr('Value') : 'no status'}${message ? `: ${message.text}` : ''}`);
        }
        const issuer = doc.first('Issuer', NS.saml);
        if (issuer && issuer.text.trim() !== this.idp.entityId) throw new HttpError(400, `Unexpected Response issuer ${issuer.text.trim()}`);
        if (doc.first('EncryptedAssertion', NS.saml)) throw new HttpError(400, 'Encrypted assertions are not supported; configure the IdP to sign, not encrypt');
        const assertions = doc.find('Assertion', NS.saml);
        if (assertions.length !== 1) throw new HttpError(400, 'Response must contain exactly one Assertion');
        const assertion = assertions[0];
        const key = keyFrom(this.idp);
        // The Response signature (covering everything) or the Assertion signature must verify.
        const responseSig = doc.find('Signature', NS.ds)[0] || null;
        const assertionSig = assertion.find('Signature', NS.ds)[0] || null;
        if (!responseSig && !assertionSig) throw new HttpError(400, 'Neither the Response nor the Assertion is signed');
        const verified = [];
        if (responseSig) verified.push(verifySignature(responseSig, doc, key));
        if (assertionSig) verified.push(verifySignature(assertionSig, doc, key));
        if (!verified.includes(doc) && !verified.includes(assertion)) throw new HttpError(400, 'No signature covers the Assertion');
        const assertionIssuer = assertion.first('Issuer', NS.saml);
        if (!assertionIssuer || assertionIssuer.text.trim() !== this.idp.entityId) throw new HttpError(400, 'Unexpected Assertion issuer');
        // Conditions: validity window and audience.
        const conditions = assertion.first('Conditions', NS.saml);
        if (!conditions) throw new HttpError(400, 'Assertion has no Conditions');
        const windowError = this.inWindow(conditions.attr('NotBefore'), conditions.attr('NotOnOrAfter'), now);
        if (windowError) throw new HttpError(401, `Assertion ${windowError}`);
        const audiences = conditions.all('Audience', NS.saml).map((a) => a.text.trim());
        if (!audiences.includes(this.entityId)) throw new HttpError(401, `Assertion audience ${audiences.join(', ') || '(none)'} does not include ${this.entityId}`);
        // Subject confirmation: bearer, delivered to our ACS, in time, answering a request we made.
        const subject = assertion.first('Subject', NS.saml);
        const nameIdEl = subject && subject.first('NameID', NS.saml);
        const confirmation = subject && subject.find('SubjectConfirmation', NS.saml).find((c) => c.attr('Method') === 'urn:oasis:names:tc:SAML:2.0:cm:bearer');
        const data = confirmation && confirmation.first('SubjectConfirmationData', NS.saml);
        if (!nameIdEl || !data) throw new HttpError(400, 'Assertion lacks a bearer SubjectConfirmation');
        if (data.attr('Recipient') !== this.acsUrl) throw new HttpError(401, 'SubjectConfirmationData Recipient does not match the ACS URL');
        const confirmError = this.inWindow(data.attr('NotBefore'), data.attr('NotOnOrAfter'), now);
        if (confirmError) throw new HttpError(401, `Subject confirmation ${confirmError}`);
        const inResponseTo = data.attr('InResponseTo') || doc.attr('InResponseTo');
        let request = null;
        if (inResponseTo) {
            request = this.requests.get(inResponseTo);
            if (!request) throw new HttpError(401, 'InResponseTo does not match an outstanding request');
            if (Date.parse(request.expiresAt) <= now) throw new HttpError(401, 'The matching AuthnRequest has expired');
            if (relayState && request.relayState !== relayState) throw new HttpError(401, 'RelayState mismatch');
            await this.requests.remove(request.id);
        } else if (!this.allowUnsolicited) throw new HttpError(401, 'Unsolicited responses are not accepted');
        // Replay protection on the assertion id.
        const replay = this.store.collection('saml_seen');
        if (replay.get(assertion.attr('ID'))) throw new HttpError(401, 'Assertion replayed');
        await replay.put({ id: assertion.attr('ID'), seenAt: this.store.iso(now), expiresAt: conditions.attr('NotOnOrAfter') });
        for (const seen of replay.find((s) => s.expiresAt && Date.parse(s.expiresAt) + this.clockSkewMs < now)) await replay.remove(seen.id);
        const attributes = {};
        for (const attr of assertion.all('Attribute', NS.saml)) attributes[attr.attr('Name')] = attr.find('AttributeValue', NS.saml).map((v) => v.text.trim());
        const mapped = {};
        for (const [field, names] of Object.entries(this.attributeMap)) {
            const hit = names.find((n) => attributes[n] && attributes[n].length);
            if (hit) mapped[field] = field === 'groups' ? attributes[hit] : attributes[hit][0];
        }
        const authn = assertion.first('AuthnStatement', NS.saml);
        const nameIdFormat = nameIdEl.attr('Format') || 'urn:oasis:names:tc:SAML:1.1:nameid-format:unspecified';
        if (!mapped.email && /emailAddress$/.test(nameIdFormat)) mapped.email = nameIdEl.text.trim();
        return {
            nameId: nameIdEl.text.trim(), nameIdFormat, issuer: this.idp.entityId, sessionIndex: authn ? authn.attr('SessionIndex') : null,
            requestId: request ? request.id : null, relayState: request ? request.relayState : relayState, attributes, ...mapped
        };
    }

    async expireRequests(now = this.store.now()) {
        for (const r of this.requests.find((r) => Date.parse(r.expiresAt) <= now)) await this.requests.remove(r.id);
    }

    metadata() {
        return `<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" entityID="${xml.escapeAttr(this.entityId)}"><md:SPSSODescriptor AuthnRequestsSigned="false" WantAssertionsSigned="true" protocolSupportEnumeration="${NS.samlp}"><md:NameIDFormat>urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress</md:NameIDFormat><md:AssertionConsumerService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" Location="${xml.escapeAttr(this.acsUrl)}" index="0" isDefault="true"/></md:SPSSODescriptor></md:EntityDescriptor>`;
    }
}

module.exports = { SamlServiceProvider, verifySignature, findById, NS, SIG_ALGS, DIGEST_ALGS, DEFAULT_ATTRIBUTE_MAP };
