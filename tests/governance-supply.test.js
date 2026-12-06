'use strict';

require('./helpers');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { tempDir } = require('./helpers');
const StateStore = require('../src/data/StateStore');
const sc = require('../src/governance/supplychain');

const LOCK = {
    name: 'demo', version: '1.2.3', lockfileVersion: 3,
    packages: {
        '': { name: 'demo', version: '1.2.3', dependencies: { express: '^4.0.0' }, devDependencies: { eslint: '^9.0.0' } },
        'node_modules/express': { version: '4.22.3', resolved: 'https://registry.npmjs.org/express/-/express-4.22.3.tgz', integrity: 'sha512-AAAA', license: 'MIT', dependencies: { debug: '2.6.9' } },
        'node_modules/debug': { version: '4.3.0', license: 'MIT' },
        'node_modules/express/node_modules/debug': { version: '2.6.9', license: 'MIT' },
        'node_modules/eslint': { version: '9.36.0', dev: true, license: 'MIT', dependencies: { debug: '^4.0.0' } },
        'node_modules/mystery': { version: '0.0.1' },
        'node_modules/copyleft': { version: '2.0.0', license: 'GPL-3.0-only' },
        'node_modules/dual': { version: '1.0.0', license: '(MIT OR GPL-2.0)' }
    }
};

// ----------------------------------------------------------- 889 SBOM

test('governance.sbom.cyclonedx builds components and dependency graph from a v3 lockfile', () => {
    const sbom = sc.sbomFromLockfile(LOCK);
    assert.equal(sbom.bomFormat, 'CycloneDX');
    assert.equal(sbom.specVersion, '1.5');
    assert.match(sbom.serialNumber, /^urn:uuid:/);
    assert.equal(sbom.metadata.component.purl, 'pkg:npm/demo@1.2.3');
    const purls = sbom.components.map((c) => c.purl);
    assert.deepEqual(purls, ['pkg:npm/copyleft@2.0.0', 'pkg:npm/debug@2.6.9', 'pkg:npm/debug@4.3.0', 'pkg:npm/dual@1.0.0', 'pkg:npm/eslint@9.36.0', 'pkg:npm/express@4.22.3', 'pkg:npm/mystery@0.0.1']);
    const express = sbom.components.find((c) => c.name === 'express');
    assert.equal(express.scope, 'required');
    assert.deepEqual(express.licenses, [{ license: { id: 'MIT' } }]);
    assert.equal(express.hashes[0].alg, 'SHA-512');
    assert.equal(express.externalReferences[0].url, LOCK.packages['node_modules/express'].resolved);
    assert.equal(sbom.components.find((c) => c.name === 'eslint').scope, 'optional');
    assert.deepEqual(sbom.components.find((c) => c.name === 'dual').licenses, [{ license: { expression: '(MIT OR GPL-2.0)' } }]);
    const deps = Object.fromEntries(sbom.dependencies.map((d) => [d.ref, d.dependsOn]));
    assert.deepEqual(deps['pkg:npm/demo@1.2.3'], ['pkg:npm/express@4.22.3', 'pkg:npm/eslint@9.36.0']);
    assert.deepEqual(deps['pkg:npm/express@4.22.3'], ['pkg:npm/debug@2.6.9']); // nested copy wins
    assert.deepEqual(deps['pkg:npm/eslint@9.36.0'], ['pkg:npm/debug@4.3.0']);
    // The real lockfile of this repository parses too.
    const real = sc.sbomFromLockfile(JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package-lock.json'), 'utf8')));
    assert.ok(real.components.length > 100);
    assert.ok(real.components.some((c) => c.name === 'express'));
    assert.ok(real.dependencies.length === real.components.length + 1);
    // v1 lockfiles (nested `dependencies` tree) still work.
    const v1 = sc.sbomFromLockfile({ name: 'old', version: '0.1.0', lockfileVersion: 1, dependencies: { a: { version: '1.0.0', requires: { b: '^1' }, dependencies: { b: { version: '1.5.0' } } }, b: { version: '2.0.0' } } });
    assert.deepEqual(v1.components.map((c) => c.purl), ['pkg:npm/a@1.0.0', 'pkg:npm/b@1.5.0', 'pkg:npm/b@2.0.0']);
});

// ------------------------------------------------------- 888 licences

test('governance.sbom.licensePolicy flags denied and unknown licences with SPDX expressions', () => {
    const sbom = sc.sbomFromLockfile(LOCK);
    const check = sc.checkLicenses(sbom);
    assert.equal(check.ok, false);
    assert.deepEqual(check.violations.map((v) => [v.name, v.license, v.reason]), [['copyleft', 'GPL-3.0-only', 'denied']]);
    assert.deepEqual(check.unknown, [{ name: 'mystery', version: '0.0.1' }]);
    assert.equal(check.summary.MIT, 4);
    assert.equal(sc.checkLicenses(sbom, { unknown: 'fail', deny: [] }).ok, false);
    assert.equal(sc.checkLicenses({ components: sbom.components.filter((c) => c.name !== 'mystery') }, { allow: ['MIT', 'GPL-3.0-only'], deny: [] }).ok, true);
    assert.equal(sc.licenseAllowed('(MIT OR GPL-2.0)', { allow: ['MIT'], deny: ['GPL-*'] }), true);
    assert.equal(sc.licenseAllowed('MIT AND GPL-2.0', { allow: ['MIT'], deny: ['GPL-*'] }), false);
    assert.equal(sc.licenseAllowed('Apache-2.0 WITH LLVM-exception', { allow: ['Apache-2.0'], deny: [] }), true);
    assert.equal(sc.licenseAllowed('BSD-3-Clause', { allow: ['BSD-*'], deny: [] }), true);
    assert.equal(sc.licenseAllowed('WTFPL', { allow: ['MIT'], deny: [] }), false);
    const strict = sc.checkLicenses(sbom, { allow: ['MIT'], deny: ['GPL-*'] });
    assert.deepEqual(strict.violations.map((v) => v.name), ['copyleft']);
});

// ------------------------------------------------------- 887 advisories

test('governance.vulnerabilities.triage records advisories, matches the SBOM by semver and tracks SLAs', async () => {
    assert.equal(sc.semverSatisfies('4.22.3', '<4.22.4'), true);
    assert.equal(sc.semverSatisfies('4.22.4', '<4.22.4'), false);
    assert.equal(sc.semverSatisfies('2.6.9', '>=2.0.0 <3.0.0 || >=4.0.0 <4.3.1'), true);
    assert.equal(sc.semverSatisfies('4.3.1', '>=2.0.0 <3.0.0 || >=4.0.0 <4.3.1'), false);
    assert.equal(sc.semverSatisfies('1.4.0', '^1.2.0'), true);
    assert.equal(sc.semverSatisfies('2.0.0', '^1.2.0'), false);
    assert.equal(sc.semverSatisfies('1.2.9', '~1.2.0'), true);
    assert.equal(sc.semverSatisfies('1.3.0', '~1.2.0'), false);
    assert.equal(sc.semverSatisfies('0.0.1', '*'), true);
    assert.equal(sc.semverSatisfies('9.36.0', '9.x'), true);
    assert.equal(sc.semverSatisfies('1.0.0-beta', '<1.0.0'), true);
    assert.equal(sc.semverSatisfies('garbage', '*'), false);
    const store = await new StateStore(tempDir()).init();
    const reg = new sc.AdvisoryRegister({ store });
    await assert.rejects(() => reg.record({ advisoryId: 'X', package: 'p', affectedRange: '*', severity: 'scary' }), (e) => e.status === 400);
    const a = await reg.record({ advisoryId: 'GHSA-xxxx', package: 'debug', affectedRange: '<2.6.10 || >=3.0.0 <3.1.0', severity: 'high', cvss: 7.5, reportedAt: '2026-01-01T00:00:00Z' }, 'bot');
    assert.equal(a.status, 'open');
    assert.equal(a.dueAt, '2026-01-31T00:00:00.000Z');
    await reg.record({ advisoryId: 'CVE-2026-1', package: 'express', affectedRange: '<4.22.0', severity: 'critical', reportedAt: '2026-01-01T00:00:00Z' }, 'bot');
    const hits = await reg.matchSbom(sc.sbomFromLockfile(LOCK));
    assert.deepEqual(hits.map((h) => [h.advisoryId, h.package, h.version]), [['GHSA-xxxx', 'debug', '2.6.9']]);
    assert.deepEqual((await reg.overdue(Date.parse('2026-03-01T00:00:00Z'))).map((o) => o.advisoryId).sort(), ['CVE-2026-1', 'GHSA-xxxx']);
    await assert.rejects(() => reg.triage(a.id, { status: 'accepted' }, 'sec'), (e) => e.status === 400);
    await assert.rejects(() => reg.triage(a.id, { status: 'nope' }, 'sec'), (e) => e.status === 400);
    const t = await reg.triage(a.id, { status: 'accepted', rationale: 'only in dev tooling', owner: 'sec' }, 'sec');
    assert.equal(t.status, 'accepted');
    assert.equal((await reg.overdue(Date.parse('2026-03-01T00:00:00Z'))).length, 1);
});

// --------------------------------------------------- 890 signing, 891 provenance

test('governance.release.ed25519 signs artifacts and verification fails on any change', () => {
    const key = sc.generateSigningKey('release-2026');
    assert.match(key.publicKey, /BEGIN PUBLIC KEY/);
    assert.match(key.privateKey, /BEGIN PRIVATE KEY/);
    const artifact = Buffer.from('solarflow-2.13.0.tgz contents');
    const env = sc.signArtifact(artifact, key.privateKey, { name: 'solarflow', version: '2.13.0' });
    assert.equal(env.algorithm, 'ed25519');
    assert.equal(env.keyId, key.keyId);
    assert.equal(sc.verifyArtifact(artifact, env, key.publicKey).ok, true);
    const tampered = sc.verifyArtifact(Buffer.from('solarflow-2.13.0.tgz contentz'), env, key.publicKey);
    assert.equal(tampered.ok, false);
    assert.equal(tampered.reason, 'digest');
    assert.equal(sc.verifyArtifact(artifact, { ...env, artifact: { ...env.artifact, version: '2.13.1' } }, key.publicKey).reason, 'signature');
    assert.equal(sc.verifyArtifact(artifact, { ...env, signature: Buffer.alloc(64).toString('base64') }, key.publicKey).reason, 'signature');
    const other = sc.generateSigningKey();
    const wrongKey = sc.verifyArtifact(artifact, env, other.publicKey);
    assert.equal(wrongKey.ok, false);
    assert.deepEqual(wrongKey.checks.filter((c) => !c.ok).map((c) => c.check), ['signature', 'keyId']);
});

test('governance.release.provenance produces a signed in-toto statement that verifies against expectations', () => {
    const builder = sc.generateSigningKey('ci');
    const artifact = Buffer.from('bundle bytes');
    const statement = sc.provenanceStatement({
        subjects: [{ name: 'solarflow-2.13.0.tgz', content: artifact }],
        builderId: 'https://ci.example/solarflow/builder@v1', buildType: 'https://ci.example/build/v1',
        parameters: { ref: 'refs/tags/v2.13.0' }, materials: [{ uri: 'git+https://github.com/example/solarflow@abc123', digest: 'abc123' }]
    });
    assert.equal(statement._type, sc.STATEMENT_TYPE);
    assert.equal(statement.predicateType, sc.PREDICATE_TYPE);
    assert.equal(statement.subject[0].digest.sha256.length, 64);
    const envelope = sc.signStatement(statement, builder.privateKey, builder.keyId);
    assert.equal(envelope.payloadType, sc.PAYLOAD_TYPE);
    assert.equal(envelope.signatures[0].keyid, builder.keyId);
    const ok = sc.verifyProvenance(envelope, builder.publicKey, { artifact, builderId: 'https://ci.example/solarflow/builder@v1', materials: ['git+https://github.com/example/solarflow@abc123'] });
    assert.equal(ok.ok, true);
    assert.equal(ok.statement.predicate.buildDefinition.externalParameters.ref, 'refs/tags/v2.13.0');
    const wrongArtifact = sc.verifyProvenance(envelope, builder.publicKey, { artifact: Buffer.from('other bytes') });
    assert.equal(wrongArtifact.ok, false);
    assert.deepEqual(wrongArtifact.checks.filter((c) => !c.ok).map((c) => c.check), ['subject']);
    const wrongBuilder = sc.verifyProvenance(envelope, builder.publicKey, { builderId: 'https://evil.example/builder' });
    assert.deepEqual(wrongBuilder.checks.filter((c) => !c.ok).map((c) => c.check), ['builder']);
    const missingMaterial = sc.verifyProvenance(envelope, builder.publicKey, { materials: ['git+https://github.com/example/solarflow@def456'] });
    assert.equal(missingMaterial.ok, false);
    const untrusted = sc.verifyProvenance(envelope, sc.generateSigningKey().publicKey, {});
    assert.equal(untrusted.ok, false);
    assert.equal(untrusted.statement, null);
    // Payload tampering is caught by the PAE signature.
    const tampered = { ...envelope, payload: Buffer.from(JSON.stringify({ ...statement, subject: [] })).toString('base64') };
    assert.equal(sc.verifyProvenance(tampered, builder.publicKey, {}).checks[0].ok, false);
    assert.equal(sc.pae('t', Buffer.from('ab')).toString(), 'DSSEv1 1 t 2 ab');
});
