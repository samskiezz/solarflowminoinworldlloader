/**
 * Signed releases and build provenance for this application itself
 * (programme items 890–891).
 *
 * A release is a manifest: every shipped file with its SHA-256. The manifest
 * is signed with an Ed25519 key that never enters the repository, and a
 * signed provenance statement (in-toto / SLSA, DSSE envelope) records who
 * built it from which commit. The running server re-hashes its own files
 * against the manifest, so a file changed after signing is named.
 *
 *   node scripts/release-sign.mjs keygen --out /secure/place/release.key.pem
 *   node scripts/release-sign.mjs sign   --key /secure/place/release.key.pem
 *   RELEASE_PUBLIC_KEY_FILE=release/public-key.pem   (server environment)
 */
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { generateSigningKey, signArtifact, verifyArtifact, provenanceStatement, signStatement, verifyProvenance } = require('./supplychain');

const DEFAULT_INCLUDE = ['server.js', 'package.json', 'package-lock.json', 'src', 'docs/realm/js', 'docs/realm/index.html'];
const SKIP = new Set(['node_modules', '.git', 'release', 'data', 'coverage']);
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

/** Every file under the included paths, as sorted { path, sha256, size } rows. */
function collectFiles(rootDir, include = DEFAULT_INCLUDE) {
    const rows = [];
    const visit = (abs, rel) => {
        let stat;
        try { stat = fs.lstatSync(abs); } catch { return; }
        if (stat.isSymbolicLink()) return;
        if (stat.isDirectory()) {
            for (const name of fs.readdirSync(abs).sort()) { if (SKIP.has(name) || name.startsWith('.')) continue; visit(path.join(abs, name), `${rel}/${name}`); }
            return;
        }
        if (!stat.isFile()) return;
        const buf = fs.readFileSync(abs);
        rows.push({ path: rel, sha256: sha256(buf), size: buf.length });
    };
    for (const entry of include) visit(path.join(rootDir, entry), entry.replace(/\\/g, '/'));
    return rows.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

function buildManifest({ rootDir, include = DEFAULT_INCLUDE, name, version, createdAt = new Date().toISOString() }) {
    let pkg = {};
    try { pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8')); } catch { /* no package file */ }
    return { name: name || pkg.name || 'release', version: version || pkg.version || '0.0.0', createdAt, include, files: collectFiles(rootDir, include) };
}

/** Writes manifest.json, manifest.sig.json, provenance.json and public-key.pem into `outDir`. */
function signRelease({ rootDir, outDir = path.join(rootDir, 'release'), privateKeyPem, include = DEFAULT_INCLUDE, builderId = 'local-build', commit = null, parameters = {} }) {
    const manifest = buildManifest({ rootDir, include });
    const bytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
    const publicKeyPem = crypto.createPublicKey(crypto.createPrivateKey(privateKeyPem)).export({ type: 'spki', format: 'pem' });
    const signature = signArtifact(bytes, privateKeyPem, { name: manifest.name, version: manifest.version });
    const statement = provenanceStatement({
        subjects: [{ name: 'release/manifest.json', sha256: sha256(bytes) }], builderId, parameters: { version: manifest.version, files: manifest.files.length, ...parameters },
        materials: commit ? [{ uri: `git+commit:${commit}` }] : []
    });
    const provenance = signStatement(statement, privateKeyPem);
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, 'manifest.json'), bytes);
    fs.writeFileSync(path.join(outDir, 'manifest.sig.json'), `${JSON.stringify(signature, null, 2)}\n`);
    fs.writeFileSync(path.join(outDir, 'provenance.json'), `${JSON.stringify(provenance, null, 2)}\n`);
    fs.writeFileSync(path.join(outDir, 'public-key.pem'), publicKeyPem);
    return { outDir, version: manifest.version, files: manifest.files.length, keyId: signature.keyId, manifestSha256: signature.artifact.sha256, commit };
}

/**
 * Checks a release folder against a trusted public key and against the files on disk.
 * `publicKeyPem` must come from outside the release folder: the key file written beside the manifest is a
 * convenience copy and proves nothing by itself.
 */
function verifyRelease({ rootDir, dir = path.join(rootDir, 'release'), publicKeyPem = null, builderId = null }) {
    const read = (name) => { try { return fs.readFileSync(path.join(dir, name)); } catch { return null; } };
    const bytes = read('manifest.json'); const sigRaw = read('manifest.sig.json'); const provRaw = read('provenance.json');
    if (!bytes || !sigRaw) return { signed: false, ok: false, reason: 'This copy has no signed release manifest (run the release signing step when you publish a build)' };
    let manifest; let signature; let provenance = null;
    try { manifest = JSON.parse(bytes.toString('utf8')); signature = JSON.parse(sigRaw.toString('utf8')); if (provRaw) provenance = JSON.parse(provRaw.toString('utf8')); }
    catch { return { signed: true, ok: false, reason: 'The release files cannot be read' }; }
    const checks = [];
    if (!publicKeyPem) checks.push({ check: 'trusted key', ok: false, detail: 'RELEASE_PUBLIC_KEY or RELEASE_PUBLIC_KEY_FILE is not set, so the signature cannot be checked' });
    else {
        let result;
        try { result = verifyArtifact(bytes, signature, publicKeyPem); } catch (error) { result = { ok: false, reason: `key unreadable: ${error.message}` }; }
        checks.push({ check: 'signature', ok: result.ok, detail: result.ok ? `signed by key ${signature.keyId}` : `failed: ${result.reason}` });
        if (provenance) {
            let prov;
            try { prov = verifyProvenance(provenance, [publicKeyPem], { artifact: bytes, ...(builderId ? { builderId } : {}) }); } catch (error) { prov = { ok: false, checks: [{ check: 'provenance', ok: false }] }; }
            checks.push({ check: 'provenance', ok: prov.ok, detail: prov.ok ? `built by ${prov.statement.predicate.runDetails.builder.id}` : `failed: ${prov.checks.filter((c) => !c.ok).map((c) => c.check).join(', ')}` });
        } else checks.push({ check: 'provenance', ok: false, detail: 'no provenance statement beside the manifest' });
    }
    const current = new Map(collectFiles(rootDir, Array.isArray(manifest.include) ? manifest.include : DEFAULT_INCLUDE).map((f) => [f.path, f]));
    const listed = new Map((manifest.files || []).map((f) => [f.path, f]));
    const changed = []; const missing = []; const added = [];
    for (const [file, row] of listed) { const now = current.get(file); if (!now) missing.push(file); else if (now.sha256 !== row.sha256) changed.push(file); }
    for (const file of current.keys()) if (!listed.has(file)) added.push(file);
    checks.push({ check: 'files', ok: !changed.length && !missing.length && !added.length, detail: `${listed.size} file(s) listed; ${changed.length} changed, ${missing.length} missing, ${added.length} not in the manifest` });
    const builder = provenance && checks.find((c) => c.check === 'provenance' && c.ok) ? JSON.parse(Buffer.from(provenance.payload, 'base64').toString('utf8')) : null;
    return {
        signed: true, ok: checks.every((c) => c.ok), version: manifest.version, name: manifest.name, createdAt: manifest.createdAt, signedAt: signature.signedAt, keyId: signature.keyId, checks,
        changed: changed.slice(0, 50), missing: missing.slice(0, 50), added: added.slice(0, 50),
        builtBy: builder ? builder.predicate.runDetails.builder.id : null, builtFrom: builder ? builder.predicate.buildDefinition.resolvedDependencies.map((d) => d.uri) : []
    };
}

module.exports = { collectFiles, buildManifest, signRelease, verifyRelease, generateSigningKey, DEFAULT_INCLUDE };
