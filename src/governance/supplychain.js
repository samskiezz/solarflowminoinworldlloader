/**
 * Software supply chain (887–891): CycloneDX SBOM from package-lock.json,
 * licence policy checks, advisory triage, Ed25519 release signing and
 * SLSA-style provenance statements in DSSE envelopes.
 *
 * Everything here uses Node built-ins only: the lockfile is parsed
 * directly (v1 tree and v2/v3 `packages` map), semver ranges are matched
 * by a small comparator set (`<`, `<=`, `>`, `>=`, `=`, `||`, `^`, `~`,
 * `*`) which covers what advisories publish, and signatures are raw
 * Ed25519 over the artifact digest or the DSSE pre-authentication
 * encoding of the provenance payload.
 */
'use strict';

const crypto = require('crypto');
const { Register, addDays } = require('./register');

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

// ------------------------------------------------------------------ SBOM

function packageName(lockKey) {
    const idx = lockKey.lastIndexOf('node_modules/');
    return idx >= 0 ? lockKey.slice(idx + 'node_modules/'.length) : lockKey;
}

function componentFrom(name, info) {
    const licenses = info.license ? [{ license: /\s(OR|AND)\s|\(/.test(info.license) ? { expression: info.license } : { id: info.license } }] : [];
    const hashes = [];
    const m = /^(sha256|sha512|sha1)-(.+)$/.exec(info.integrity || '');
    if (m) hashes.push({ alg: m[1] === 'sha512' ? 'SHA-512' : m[1] === 'sha256' ? 'SHA-256' : 'SHA-1', content: Buffer.from(m[2], 'base64').toString('hex') });
    return {
        type: 'library', 'bom-ref': `pkg:npm/${name}@${info.version}`, name, version: info.version, purl: `pkg:npm/${name}@${info.version}`,
        scope: info.dev ? 'optional' : 'required', licenses, hashes,
        externalReferences: info.resolved ? [{ type: 'distribution', url: info.resolved }] : []
    };
}

/** 889: a CycloneDX 1.5 JSON document from a parsed package-lock. */
function sbomFromLockfile(lock, meta = {}) {
    const components = new Map();
    const edges = new Map();
    if (lock.packages) {
        for (const [key, info] of Object.entries(lock.packages)) {
            if (!key || key === '' || !info.version) continue;
            const name = info.name || packageName(key);
            const ref = `pkg:npm/${name}@${info.version}`;
            if (!components.has(ref)) components.set(ref, componentFrom(name, info));
            else if (!info.dev) components.get(ref).scope = 'required';
            const deps = new Set(edges.get(ref) || []);
            for (const dep of Object.keys({ ...(info.dependencies || {}), ...(info.optionalDependencies || {}) })) {
                // Resolve to the nearest nested copy, then the top-level one.
                const nested = lock.packages[`${key}/node_modules/${dep}`] || lock.packages[`node_modules/${dep}`];
                if (nested && nested.version) deps.add(`pkg:npm/${dep}@${nested.version}`);
            }
            edges.set(ref, deps);
        }
    } else if (lock.dependencies) {
        const walk = (tree) => {
            for (const [name, info] of Object.entries(tree)) {
                const ref = `pkg:npm/${name}@${info.version}`;
                if (!components.has(ref)) components.set(ref, componentFrom(name, info));
                const deps = new Set(edges.get(ref) || []);
                for (const dep of Object.keys(info.requires || {})) {
                    const sub = (info.dependencies && info.dependencies[dep]) || tree[dep] || lock.dependencies[dep];
                    if (sub) deps.add(`pkg:npm/${dep}@${sub.version}`);
                }
                edges.set(ref, deps);
                if (info.dependencies) walk(info.dependencies);
            }
        };
        walk(lock.dependencies);
    }
    const root = lock.packages && lock.packages[''] ? lock.packages[''] : {};
    const name = meta.name || lock.name || root.name || 'application';
    const version = meta.version || lock.version || root.version || '0.0.0';
    const rootRef = `pkg:npm/${name}@${version}`;
    const rootDeps = Object.keys({ ...(root.dependencies || {}), ...(root.devDependencies || {}) }).map((d) => { const i = lock.packages ? lock.packages[`node_modules/${d}`] : lock.dependencies && lock.dependencies[d]; return i ? `pkg:npm/${d}@${i.version}` : null; }).filter(Boolean);
    return {
        bomFormat: 'CycloneDX', specVersion: '1.5', serialNumber: `urn:uuid:${crypto.randomUUID()}`, version: 1,
        metadata: { timestamp: new Date().toISOString(), tools: [{ vendor: 'SolarFlow', name: 'governance-sbom', version: '1.0.0' }], component: { type: 'application', 'bom-ref': rootRef, name, version, purl: rootRef } },
        components: [...components.values()].sort((a, b) => a.purl.localeCompare(b.purl)),
        dependencies: [{ ref: rootRef, dependsOn: rootDeps }, ...[...edges].map(([ref, deps]) => ({ ref, dependsOn: [...deps].sort() }))]
    };
}

// --------------------------------------------------------------- licences

function licenseOf(component) {
    const l = component.licenses && component.licenses[0] && component.licenses[0].license;
    return l ? (l.id || l.expression || l.name) : null;
}

/** Evaluates an SPDX expression against allow/deny lists ("MIT OR GPL-3.0" passes if either branch passes). */
function licenseAllowed(expr, policy) {
    const clean = String(expr).replace(/[()]/g, '').trim();
    if (/\sOR\s/i.test(clean)) return clean.split(/\sOR\s/i).some((p) => licenseAllowed(p, policy));
    if (/\sAND\s/i.test(clean)) return clean.split(/\sAND\s/i).every((p) => licenseAllowed(p, policy));
    const id = clean.replace(/\s+WITH\s+.*$/i, '').trim();
    if ((policy.deny || []).some((d) => matchLicense(d, id))) return false;
    if ((policy.allow || []).some((a) => matchLicense(a, id))) return true;
    return false;
}
const matchLicense = (pattern, id) => (pattern.endsWith('*') ? id.toUpperCase().startsWith(pattern.slice(0, -1).toUpperCase()) : pattern.toUpperCase() === id.toUpperCase());

/** 888: checks every component in the SBOM against a licence policy. */
function checkLicenses(sbom, policy = {}) {
    const pol = { allow: ['MIT', 'ISC', 'BSD-*', 'Apache-2.0', '0BSD', 'CC0-1.0', 'Unlicense', 'BlueOak-1.0.0', 'Python-2.0', 'CC-BY-4.0', 'MPL-2.0'], deny: ['GPL-*', 'AGPL-*', 'LGPL-*', 'SSPL-*', 'BUSL-*', 'CC-BY-NC-*'], unknown: 'warn', ...policy };
    const violations = [];
    const unknown = [];
    const summary = {};
    for (const c of sbom.components || []) {
        const lic = licenseOf(c);
        summary[lic || 'UNKNOWN'] = (summary[lic || 'UNKNOWN'] || 0) + 1;
        if (!lic) { unknown.push({ name: c.name, version: c.version }); continue; }
        if (!licenseAllowed(lic, pol)) violations.push({ name: c.name, version: c.version, license: lic, scope: c.scope, reason: (pol.deny || []).some((d) => matchLicense(d, lic)) ? 'denied' : 'not in allow list' });
    }
    const unknownFails = pol.unknown === 'fail' && unknown.length > 0;
    return { ok: violations.length === 0 && !unknownFails, components: (sbom.components || []).length, violations, unknown, summary, policy: { allow: pol.allow, deny: pol.deny, unknown: pol.unknown } };
}

// ------------------------------------------------------------- advisories

function parseVersion(v) {
    const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(String(v).trim());
    return m ? { parts: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] || null } : null;
}
function cmp(a, b) {
    for (let i = 0; i < 3; i++) if (a.parts[i] !== b.parts[i]) return a.parts[i] - b.parts[i];
    if (a.pre && !b.pre) return -1;
    if (!a.pre && b.pre) return 1;
    return 0;
}

/** Small semver range matcher sufficient for advisory ranges. */
function semverSatisfies(version, range) {
    const v = parseVersion(version);
    if (!v) return false;
    return String(range).split('||').some((alt) => alt.trim().split(/\s+/).filter(Boolean).every((token) => {
        if (token === '*' || token === 'x') return true;
        const m = /^(<=|>=|<|>|=|\^|~)?v?(\d+)(?:\.(\d+|x|\*))?(?:\.(\d+|x|\*))?(?:-([0-9A-Za-z.-]+))?$/.exec(token);
        if (!m) return false;
        const op = m[1] || '=';
        const major = Number(m[2]); const minor = m[3] === undefined || /x|\*/.test(m[3]) ? null : Number(m[3]); const patch = m[4] === undefined || /x|\*/.test(m[4]) ? null : Number(m[4]);
        const lo = { parts: [major, minor ?? 0, patch ?? 0], pre: m[5] || null };
        if (op === '^') { const hi = major > 0 ? [major + 1, 0, 0] : minor > 0 ? [0, minor + 1, 0] : [0, 0, (patch ?? 0) + 1]; return cmp(v, lo) >= 0 && cmp(v, { parts: hi, pre: null }) < 0; }
        if (op === '~') return cmp(v, lo) >= 0 && cmp(v, { parts: [major, (minor ?? 0) + 1, 0], pre: null }) < 0;
        if (op === '=') {
            if (minor === null) return v.parts[0] === major;
            if (patch === null) return v.parts[0] === major && v.parts[1] === minor;
            return cmp(v, lo) === 0;
        }
        const c = cmp(v, lo);
        return op === '<' ? c < 0 : op === '<=' ? c <= 0 : op === '>' ? c > 0 : c >= 0;
    }));
}

const ADVISORY_STATUSES = ['open', 'triaged', 'mitigated', 'fixed', 'accepted', 'false_positive'];
const SLA_DAYS = { critical: 7, high: 30, medium: 90, low: 180 };

/** 887: advisories with triage decisions and SLAs, matched against the SBOM. */
class AdvisoryRegister extends Register {
    constructor(options = {}) {
        super({
            store: options.store, key: 'governance_vulnerabilities', onChange: options.onChange, statuses: ADVISORY_STATUSES,
            validate: (a) => {
                const errors = [];
                if (!a.advisoryId) errors.push('advisoryId is required (GHSA/CVE)');
                if (!a.package) errors.push('package is required');
                if (!a.affectedRange) errors.push('affectedRange is required');
                if (!SLA_DAYS[a.severity]) errors.push('severity must be critical, high, medium or low');
                return errors;
            }
        });
    }

    async record(input, actor) {
        const reportedAt = input.reportedAt || new Date().toISOString();
        const sla = SLA_DAYS[input.severity];
        return this.add({ ...input, status: input.status || 'open', reportedAt, dueAt: sla ? addDays(reportedAt, sla) : null }, actor);
    }

    async triage(id, decision, actor) {
        const allowed = ['triaged', 'mitigated', 'fixed', 'accepted', 'false_positive'];
        if (!allowed.includes(decision.status)) { const e = new Error(`status must be one of ${allowed.join(', ')}`); e.status = 400; throw e; }
        if (['accepted', 'false_positive'].includes(decision.status) && !decision.rationale) { const e = new Error('A rationale is required to accept or dismiss an advisory'); e.status = 400; throw e; }
        return this.update(id, { status: decision.status, rationale: decision.rationale || null, owner: decision.owner || actor, fixedVersion: decision.fixedVersion || null, triagedAt: new Date().toISOString() }, actor, 'triaged');
    }

    /** Which SBOM components fall inside an advisory's affected range. */
    async matchSbom(sbom) {
        const advisories = await this.list();
        const hits = [];
        for (const c of sbom.components || []) {
            for (const a of advisories) {
                if (a.package === c.name && semverSatisfies(c.version, a.affectedRange)) hits.push({ advisoryId: a.advisoryId, id: a.id, package: c.name, version: c.version, severity: a.severity, status: a.status, scope: c.scope, dueAt: a.dueAt });
            }
        }
        return hits;
    }

    async overdue(now = Date.now()) {
        return (await this.list()).filter((a) => ['open', 'triaged'].includes(a.status) && Date.parse(a.dueAt) < now).map((a) => ({ id: a.id, advisoryId: a.advisoryId, package: a.package, severity: a.severity, dueAt: a.dueAt }));
    }
}

// ----------------------------------------------------------- signing (890)

function generateSigningKey(label = 'release') {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const pub = publicKey.export({ type: 'spki', format: 'pem' });
    return { keyId: sha256(pub).slice(0, 16), label, publicKey: pub, privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }), createdAt: new Date().toISOString() };
}

function signArtifact(artifact, privateKeyPem, meta = {}) {
    const buf = Buffer.isBuffer(artifact) ? artifact : Buffer.from(artifact);
    const digest = sha256(buf);
    const key = crypto.createPrivateKey(privateKeyPem);
    const keyId = meta.keyId || sha256(crypto.createPublicKey(key).export({ type: 'spki', format: 'pem' })).slice(0, 16);
    const signedAt = new Date().toISOString();
    const message = Buffer.from(`solarflow-release\n${digest}\n${buf.length}\n${meta.name || ''}\n${meta.version || ''}`);
    return { artifact: { name: meta.name || null, version: meta.version || null, sha256: digest, size: buf.length }, keyId, algorithm: 'ed25519', signedAt, signature: crypto.sign(null, message, key).toString('base64') };
}

function verifyArtifact(artifact, envelope, publicKeyPem) {
    const buf = Buffer.isBuffer(artifact) ? artifact : Buffer.from(artifact);
    const checks = [];
    const digest = sha256(buf);
    checks.push({ check: 'digest', ok: envelope.artifact && envelope.artifact.sha256 === digest });
    checks.push({ check: 'size', ok: envelope.artifact && envelope.artifact.size === buf.length });
    let sigOk = false;
    try {
        const message = Buffer.from(`solarflow-release\n${envelope.artifact.sha256}\n${envelope.artifact.size}\n${envelope.artifact.name || ''}\n${envelope.artifact.version || ''}`);
        sigOk = crypto.verify(null, message, crypto.createPublicKey(publicKeyPem), Buffer.from(envelope.signature || '', 'base64'));
    } catch { sigOk = false; }
    checks.push({ check: 'signature', ok: sigOk });
    const keyId = sha256(crypto.createPublicKey(publicKeyPem).export({ type: 'spki', format: 'pem' })).slice(0, 16);
    checks.push({ check: 'keyId', ok: envelope.keyId === keyId });
    return { ok: checks.every((c) => c.ok), checks, reason: checks.filter((c) => !c.ok).map((c) => c.check).join(',') || null };
}

// -------------------------------------------------------- provenance (891)

const STATEMENT_TYPE = 'https://in-toto.io/Statement/v1';
const PREDICATE_TYPE = 'https://slsa.dev/provenance/v1';
const PAYLOAD_TYPE = 'application/vnd.in-toto+json';

/** DSSE pre-authentication encoding. */
function pae(payloadType, payload) {
    return Buffer.concat([Buffer.from(`DSSEv1 ${Buffer.byteLength(payloadType)} ${payloadType} ${payload.length} `), payload]);
}

function provenanceStatement(input) {
    const subjects = (input.subjects || []).map((s) => ({ name: s.name, digest: { sha256: s.sha256 || (s.content ? sha256(s.content) : undefined) } }));
    return {
        _type: STATEMENT_TYPE, subject: subjects, predicateType: PREDICATE_TYPE,
        predicate: {
            buildDefinition: {
                buildType: input.buildType || 'https://solarflow.example/build/v1',
                externalParameters: input.parameters || {},
                internalParameters: input.internalParameters || {},
                resolvedDependencies: (input.materials || []).map((m) => ({ uri: m.uri, digest: m.digest ? { sha256: m.digest } : undefined }))
            },
            runDetails: {
                builder: { id: input.builderId },
                metadata: { invocationId: input.invocationId || crypto.randomUUID(), startedOn: input.startedOn || new Date().toISOString(), finishedOn: input.finishedOn || new Date().toISOString() }
            }
        }
    };
}

function signStatement(statement, privateKeyPem, keyId) {
    const payload = Buffer.from(JSON.stringify(statement));
    const key = crypto.createPrivateKey(privateKeyPem);
    const kid = keyId || sha256(crypto.createPublicKey(key).export({ type: 'spki', format: 'pem' })).slice(0, 16);
    return { payloadType: PAYLOAD_TYPE, payload: payload.toString('base64'), signatures: [{ keyid: kid, sig: crypto.sign(null, pae(PAYLOAD_TYPE, payload), key).toString('base64') }] };
}

/**
 * Verifies a DSSE provenance envelope: signature by a trusted key, the
 * artifact is a listed subject, the builder is expected, and required
 * materials (e.g. the source commit) are present.
 */
function verifyProvenance(envelope, trustedKeys, expectations = {}) {
    const checks = [];
    const payload = Buffer.from(envelope.payload || '', 'base64');
    const keys = Array.isArray(trustedKeys) ? trustedKeys : [trustedKeys];
    const signed = (envelope.signatures || []).some((s) => keys.some((pem) => {
        const kid = sha256(crypto.createPublicKey(pem).export({ type: 'spki', format: 'pem' })).slice(0, 16);
        if (s.keyid && s.keyid !== kid) return false;
        try { return crypto.verify(null, pae(envelope.payloadType, payload), crypto.createPublicKey(pem), Buffer.from(s.sig, 'base64')); } catch { return false; }
    }));
    checks.push({ check: 'signature', ok: signed });
    let statement = null;
    try { statement = JSON.parse(payload.toString('utf8')); } catch { /* handled below */ }
    checks.push({ check: 'payloadType', ok: envelope.payloadType === PAYLOAD_TYPE });
    checks.push({ check: 'statementType', ok: Boolean(statement) && statement._type === STATEMENT_TYPE && statement.predicateType === PREDICATE_TYPE });
    if (expectations.artifact !== undefined) {
        const digest = sha256(Buffer.isBuffer(expectations.artifact) ? expectations.artifact : Buffer.from(expectations.artifact));
        checks.push({ check: 'subject', ok: Boolean(statement) && statement.subject.some((s) => s.digest && s.digest.sha256 === digest) });
    }
    if (expectations.builderId) checks.push({ check: 'builder', ok: Boolean(statement) && statement.predicate.runDetails.builder.id === expectations.builderId });
    for (const uri of expectations.materials || []) {
        checks.push({ check: `material:${uri}`, ok: Boolean(statement) && statement.predicate.buildDefinition.resolvedDependencies.some((d) => d.uri === uri) });
    }
    return { ok: checks.every((c) => c.ok), checks, statement: checks[0].ok ? statement : null };
}

module.exports = {
    sbomFromLockfile, packageName, checkLicenses, licenseAllowed, licenseOf,
    AdvisoryRegister, semverSatisfies, SLA_DAYS, ADVISORY_STATUSES,
    generateSigningKey, signArtifact, verifyArtifact,
    provenanceStatement, signStatement, verifyProvenance, pae, STATEMENT_TYPE, PREDICATE_TYPE, PAYLOAD_TYPE
};
