'use strict';

require('./helpers');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { tempDir } = require('./helpers');
const StateStore = require('../src/data/StateStore');
const { KeyRing, parseKeyMaterial } = require('../src/governance/keyring');
const { SecretVault, scanText, scanObject, scanFiles, shannonEntropy } = require('../src/governance/secrets');

const newStore = async () => new StateStore(tempDir()).init();

// -------------------------------------------------------- 876, 877 keyring

test('governance.keyring.envelope encrypts with wrapped data keys and detects tampering', async () => {
    const store = await newStore();
    const master = crypto.randomBytes(32);
    const ring = await new KeyRing({ store, masterKey: master }).init();
    const env = ring.encryptJson({ tfn: '123456782' }, 'customer:1');
    assert.equal(env.v, 1);
    assert.equal(env.keyId, ring.status().activeDataKeyId);
    assert.deepEqual(ring.decryptJson(env), { tfn: '123456782' });
    // Persisted state never contains plaintext key material.
    const raw = JSON.stringify(await store.get('governance_keyring'));
    assert.equal(raw.includes(master.toString('hex')), false);
    assert.equal(raw.includes(master.toString('base64')), false);
    // Tampered ciphertext or wrong AAD fails authentication.
    const bad = { ...env, ciphertext: Buffer.from('xx' + Buffer.from(env.ciphertext, 'base64').toString('hex').slice(2), 'hex').toString('base64') };
    assert.throws(() => ring.decrypt(bad), /Decryption failed/);
    assert.throws(() => ring.decrypt({ ...env, aad: 'customer:2' }), /Decryption failed/);
    assert.throws(() => ring.decrypt({ v: 2 }), (e) => e.status === 400);
    // A second process with the same master key can read what the first wrote.
    const ring2 = await new KeyRing({ store, masterKey: master.toString('hex') }).init();
    assert.deepEqual(ring2.decryptJson(env), { tfn: '123456782' });
    // ... and one without the master key cannot.
    const ring3 = await new KeyRing({ store, masterKey: crypto.randomBytes(32) }).init();
    assert.throws(() => ring3.decrypt(env), (e) => e.status === 503 || /Decryption failed/.test(e.message));
    assert.throws(() => parseKeyMaterial('short'), (e) => e.status === 400);
});

test('governance.keyring.rotation keeps old envelopes readable and re-encryption moves them', async () => {
    const store = await newStore();
    const audit = [];
    const ring = await new KeyRing({ store, masterKey: crypto.randomBytes(32), audit: (e) => audit.push(e.type) }).init();
    const first = ring.status().activeDataKeyId;
    for (let i = 0; i < 3; i++) await store.set(`doc_${i}`, { envelope: ring.encrypt(`secret ${i}`) });
    const rotated = await ring.rotateDataKey('admin');
    assert.notEqual(rotated.id, first);
    assert.equal(ring.status().dataKeys.find((k) => k.id === first).status, 'rotated');
    assert.equal(ring.decrypt((await store.get('doc_0')).envelope).toString(), 'secret 0');
    await assert.rejects(() => ring.retireDataKey(rotated.id), (e) => e.status === 409);
    const dry = await ring.reencryptStore(store, { match: (k) => k.startsWith('doc_'), dryRun: true });
    assert.equal(dry.reencrypted, 3);
    assert.equal((await store.get('doc_0')).envelope.keyId, first);
    const job = await ring.reencryptStore(store, { match: (k) => k.startsWith('doc_'), actor: 'job' });
    assert.deepEqual([job.processed, job.reencrypted, job.skipped, job.failed.length], [3, 3, 0, 0]);
    assert.equal((await store.get('doc_2')).envelope.keyId, rotated.id);
    assert.equal(ring.decrypt((await store.get('doc_2')).envelope).toString(), 'secret 2');
    await ring.retireDataKey(first, 'admin');
    assert.equal((await ring.reencryptStore(store, { match: (k) => k.startsWith('doc_') })).skipped, 3);
    assert.deepEqual(audit, ['keyring.datakey.rotated', 'keyring.datakey.rotated', 'keyring.reencrypt', 'keyring.reencrypt', 'keyring.datakey.retired', 'keyring.reencrypt']);
});

test('governance.keyring.orgMasterKey import re-wraps every data key under the organisation key', async () => {
    const store = await newStore();
    const ring = await new KeyRing({ store, masterKey: crypto.randomBytes(32) }).init();
    const env = ring.encrypt('hello');
    await ring.rotateDataKey();
    const orgKey = crypto.randomBytes(32).toString('base64');
    const result = await ring.importMasterKey(orgKey, { importedBy: 'org-admin', label: 'Org HSM key 2026' });
    const status = ring.status();
    assert.equal(status.activeMasterKeyId, result.id);
    assert.equal(status.masterKeys.find((m) => m.id === result.id).source, 'imported');
    assert.equal(status.masterKeys.find((m) => m.id === result.previous).status, 'retired');
    assert.ok(status.dataKeys.every((k) => k.wrappedBy === result.id));
    assert.equal(ring.decrypt(env).toString(), 'hello');
    // A fresh process with only the org key can open everything; the old provider key is useless.
    const fresh = await new KeyRing({ store, masterKey: orgKey }).init();
    assert.equal(fresh.decrypt(env).toString(), 'hello');
    assert.equal(fresh.status().activeMasterKeyId, result.id);
    await assert.rejects(() => ring.importMasterKey('not-a-key'), (e) => e.status === 400);
});

// --------------------------------------------------------- 878, 879 secrets

test('governance.secrets.vault audits every access and enforces who may read', async () => {
    const audit = [];
    const vault = new SecretVault({ audit: (e) => audit.push(e) });
    vault.register('STRIPE_KEY', 'sk_live_abcdefghijklmnopqrst', { allow: ['role:admin', 'service:billing'] });
    vault.registerEnv(['DB_PASSWORD'], { DB_PASSWORD: 'hunter2hunter2' });
    vault.register('UNSET', () => undefined);
    assert.equal(await vault.get('STRIPE_KEY', { actor: 'service:billing', purpose: 'charge invoice' }), 'sk_live_abcdefghijklmnopqrst');
    assert.equal(await vault.get('STRIPE_KEY', { actor: 'alice', role: 'admin', purpose: 'rotate' }), 'sk_live_abcdefghijklmnopqrst');
    await assert.rejects(() => vault.get('STRIPE_KEY', { actor: 'mallory', role: 'user', purpose: 'curious' }), (e) => e.status === 403);
    await assert.rejects(() => vault.get('STRIPE_KEY', { actor: 'alice', role: 'admin' }), (e) => e.status === 400);
    await assert.rejects(() => vault.get('NOPE', { actor: 'alice', purpose: 'x' }), (e) => e.status === 404);
    await assert.rejects(() => vault.get('UNSET', { actor: 'alice', purpose: 'x' }), (e) => e.status === 503);
    assert.equal(await vault.get('DB_PASSWORD', { actor: 'app', purpose: 'connect' }), 'hunter2hunter2');
    await assert.rejects(() => vault.get('DB_PASSWORD', { purpose: 'connect' }), (e) => e.status === 403);
    assert.equal(audit.length, 8);
    assert.equal(JSON.stringify(audit).includes('hunter2'), false);
    assert.equal(JSON.stringify(audit).includes('sk_live'), false);
    const denied = vault.accessLog({ outcome: 'failure' });
    assert.equal(denied.length, 5);
    assert.equal(denied.find((d) => d.actor === 'mallory').details.reason, 'not permitted');
    assert.equal(denied.find((d) => d.actor === 'mallory').severity, 'high');
    assert.equal(vault.accessLog({ target: 'STRIPE_KEY', outcome: 'success' }).length, 2);
    assert.match(vault.accessLog({ target: 'STRIPE_KEY', outcome: 'success' })[0].details.fingerprint, /^[a-f0-9]{12}$/);
    assert.equal(vault.inventory().find((i) => i.name === 'STRIPE_KEY').reads, 2);
});

test('governance.secrets.leakScanner finds credentials in text, objects and files and redacts them', async () => {
    const jwt = `eyJhbGciOiJIUzI1NiJ9.${Buffer.from('{"sub":"1","role":"admin"}').toString('base64url')}.c2lnbmF0dXJlc2lnbmF0dXJl`;
    const text = [
        'AWS_ACCESS_KEY_ID=AKIAIOSFODNN7EXAMPLE',
        'aws_secret_access_key = wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
        `Authorization: Bearer ${jwt}`,
        '-----BEGIN RSA PRIVATE KEY-----',
        'token: ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghij',
        'DATABASE_URL=postgres://app:S3cretPassw0rd@db.internal:5432/app',
        'api_key = "k8Jd93kLs02mXq7Rt5Vz1Pw4Yb6N"',
        'password = ${DB_PASSWORD}',
        'name = "hello world example"',
        'secret = process.env.SECRET'
    ].join('\n');
    const findings = scanText(text);
    const types = findings.map((f) => f.type);
    for (const t of ['aws_access_key', 'aws_secret_key', 'jwt', 'private_key', 'github_token', 'database_url', 'high_entropy_secret']) assert.ok(types.includes(t), `missing ${t}`);
    assert.equal(findings.find((f) => f.type === 'aws_access_key').line, 1);
    assert.equal(findings.find((f) => f.type === 'github_token').redacted, 'ghp_…ij');
    assert.equal(findings.filter((f) => f.line >= 8).length, 0); // placeholders and plain words are not secrets
    assert.equal(JSON.stringify(findings).includes('AKIAIOSFODNN7EXAMPLE'), false);
    assert.equal(scanText(text, { allowlist: [/EXAMPLE/] }).some((f) => f.type === 'aws_access_key'), false);
    assert.ok(shannonEntropy('k8Jd93kLs02mXq7Rt5Vz1Pw4Yb6N') > 4);
    assert.ok(shannonEntropy('aaaaaaaaaaaaaaaaaaaaaa') < 1);
    const obj = scanObject({ config: { db: { url: 'mysql://u:pw@host/db' } }, note: 'fine' });
    assert.equal(obj.length, 1);
    assert.equal(obj[0].source, 'config.db.url');
    const dir = tempDir('leak-');
    fs.mkdirSync(path.join(dir, 'node_modules', 'x'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'node_modules', 'x', 'index.js'), 'const k = "AKIAIOSFODNN7EXAMPLE";');
    fs.writeFileSync(path.join(dir, '.env'), 'STRIPE=sk_live_ABCDEFGHIJKLMNOPQRSTUV\n');
    fs.writeFileSync(path.join(dir, 'app.js'), 'const ok = process.env.STRIPE;\n');
    fs.writeFileSync(path.join(dir, 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]));
    const report = await scanFiles(dir);
    assert.equal(report.files, 2);
    assert.equal(report.findings.length, 1);
    assert.equal(report.findings[0].source, '.env');
    assert.equal(report.findings[0].type, 'stripe_key');
    assert.equal(report.bySeverity.critical, 1);
});
