#!/usr/bin/env node
// Sign a release of this application, or check one.
//
//   node scripts/release-sign.mjs keygen --out /secure/place/release.key.pem
//   node scripts/release-sign.mjs sign   --key /secure/place/release.key.pem [--builder name]
//   node scripts/release-sign.mjs verify --pub release/public-key.pem
//
// The private key is never written inside the repository: keygen refuses a path under it.
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const release = require('../src/governance/release.js');
const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const [command, ...rest] = process.argv.slice(2);
const flag = (name) => { const at = rest.indexOf(`--${name}`); return at === -1 ? null : rest[at + 1] || null; };
const stop = (message) => { console.error(message); process.exit(1); };

if (command === 'keygen') {
    const out = flag('out'); if (!out) stop('keygen needs --out <file outside the repository>');
    const target = path.resolve(out);
    if (target === rootDir || target.startsWith(rootDir + path.sep)) stop('Refusing to write a private key inside the repository. Choose a path outside it.');
    if (fs.existsSync(target)) stop(`${target} already exists; not overwriting a key.`);
    const key = release.generateSigningKey('release');
    fs.writeFileSync(target, key.privateKey, { mode: 0o600 });
    console.log(`Private key written to ${target} (keep it out of the repository and out of backups others can read).`);
    console.log(`Key id: ${key.keyId}\nPublic key:\n${key.publicKey}`);
} else if (command === 'sign') {
    const keyFile = flag('key') || process.env.RELEASE_SIGNING_KEY_FILE; if (!keyFile) stop('sign needs --key <private key file> (or RELEASE_SIGNING_KEY_FILE)');
    let commit = null;
    try { commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: rootDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { /* not a git checkout */ }
    const out = release.signRelease({ rootDir, privateKeyPem: fs.readFileSync(keyFile, 'utf8'), builderId: flag('builder') || process.env.RELEASE_BUILDER_ID || 'local-build', commit });
    console.log(`Signed version ${out.version}: ${out.files} files, key ${out.keyId}${commit ? `, commit ${commit.slice(0, 12)}` : ''}.`);
    console.log(`Written to ${path.relative(rootDir, out.outDir)}/. Give the server RELEASE_PUBLIC_KEY_FILE (a copy of public-key.pem kept somewhere you trust).`);
} else if (command === 'verify') {
    const pub = flag('pub') || process.env.RELEASE_PUBLIC_KEY_FILE; if (!pub) stop('verify needs --pub <public key file> (or RELEASE_PUBLIC_KEY_FILE)');
    const out = release.verifyRelease({ rootDir, publicKeyPem: fs.readFileSync(pub, 'utf8'), builderId: flag('builder') || process.env.RELEASE_BUILDER_ID || null });
    for (const check of out.checks || []) console.log(`${check.ok ? 'ok  ' : 'FAIL'} ${check.check}: ${check.detail}`);
    if (!out.signed) stop(out.reason);
    if (!out.ok) { for (const f of out.changed) console.log(`  changed: ${f}`); for (const f of out.missing) console.log(`  missing: ${f}`); for (const f of out.added) console.log(`  not in manifest: ${f}`); process.exit(1); }
    console.log(`Release ${out.version} verified.`);
} else stop('Usage: release-sign.mjs keygen --out <file> | sign --key <file> [--builder name] | verify --pub <file>');
