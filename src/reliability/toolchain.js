/**
 * Toolchain checks (programme items 901, 902).
 *
 * 901 Reproducible dependency installation: every package in package-lock.json
 *     must carry a resolved URL and an integrity hash, every declared
 *     dependency must be locked to a version satisfying its range, and (when
 *     node_modules is present) the installed version must equal the locked one.
 * 902 Pinned runtime toolchains: the running Node/npm must satisfy
 *     package.json "engines" and match the major pinned in .nvmrc; .nvmrc and
 *     .npmrc (save-exact=true) can be written when missing.
 *
 * No dependencies: a small semver range matcher is included (caret, tilde,
 * comparators, exact, "x" wildcards, "||" alternatives) which covers every
 * range used in this repository's manifests.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const INTEGRITY_RE = /^sha(256|384|512)-[A-Za-z0-9+/]+={0,2}$/;

// ----------------------------------------------------------------- semver

function parseVersion(input) {
    const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(String(input).trim());
    if (!match) return null;
    return { major: +match[1], minor: +match[2], patch: +match[3], pre: match[4] || null };
}

function compareVersions(a, b) {
    for (const part of ['major', 'minor', 'patch']) {
        if (a[part] !== b[part]) return a[part] < b[part] ? -1 : 1;
    }
    if (a.pre && !b.pre) return -1;
    if (!a.pre && b.pre) return 1;
    return 0;
}

/** Expands one comparator ("^1.2.3", ">=18", "1.x", "*") into comparator bounds. */
function comparatorBounds(token) {
    const t = token.trim();
    if (t === '' || t === '*' || t === 'x' || t === 'latest') return [];
    const m = /^(\^|~|>=|<=|>|<|=)?v?(\d+|x|\*)(?:\.(\d+|x|\*))?(?:\.(\d+|x|\*))?(?:-[0-9A-Za-z.-]+)?$/.exec(t);
    if (!m) throw new Error(`Unsupported version range: ${token}`);
    const op = m[1] || '';
    const wild = (v) => v === undefined || v === 'x' || v === '*';
    if (wild(m[2])) return [];
    const major = +m[2];
    const minorWild = wild(m[3]);
    const patchWild = wild(m[4]);
    const minor = minorWild ? 0 : +m[3];
    const patch = patchWild ? 0 : +m[4];
    const base = { major, minor, patch, pre: null };
    const next = (lvl) => lvl === 'major' ? { major: major + 1, minor: 0, patch: 0, pre: null }
        : lvl === 'minor' ? { major, minor: minor + 1, patch: 0, pre: null }
            : { major, minor, patch: patch + 1, pre: null };
    const ge = (v) => ({ op: '>=', v });
    const lt = (v) => ({ op: '<', v });
    if (op === '^') {
        if (major > 0 || minorWild) return [ge(base), lt(next('major'))];
        if (minor > 0 || patchWild) return [ge(base), lt(next('minor'))];
        return [ge(base), lt(next('patch'))];
    }
    if (op === '~') return [ge(base), lt(minorWild ? next('major') : next('minor'))];
    if (op === '' || op === '=') {
        if (minorWild) return [ge(base), lt(next('major'))];
        if (patchWild) return [ge(base), lt(next('minor'))];
        return [ge(base), { op: '<=', v: base }];
    }
    return [{ op, v: base }];
}

/** True when `version` satisfies the npm-style `range`. */
function satisfies(version, range) {
    const v = typeof version === 'string' ? parseVersion(version) : version;
    if (!v) return false;
    return String(range).split('||').some((alt) => {
        const tokens = alt.trim().split(/\s+/).filter(Boolean);
        if (!tokens.length) return true;
        return tokens.flatMap(comparatorBounds).every(({ op, v: bound }) => {
            const c = compareVersions(v, bound);
            return op === '>=' ? c >= 0 : op === '>' ? c > 0 : op === '<=' ? c <= 0 : op === '<' ? c < 0 : c === 0;
        });
    });
}

// ------------------------------------------------------- lock integrity

function readJson(file) {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/**
 * Verifies package-lock.json (lockfile v2/v3) against package.json and, when
 * present, the installed node_modules tree. Pure read; never touches the net.
 */
function verifyLockIntegrity({ rootDir, checkInstalled = true } = {}) {
    const root = rootDir || path.join(__dirname, '..', '..');
    const pkgFile = path.join(root, 'package.json');
    const lockFile = path.join(root, 'package-lock.json');
    const result = { ok: false, lockfile: 'package-lock.json', lockfileVersion: null, packages: 0, problems: [], missingIntegrity: [], unresolved: [], rangeMismatch: [], installedMismatch: [], notInstalled: [] };
    if (!fs.existsSync(lockFile)) { result.problems.push('package-lock.json is missing: run "npm install" and commit the lock'); return result; }
    const pkg = readJson(pkgFile);
    const lock = readJson(lockFile);
    result.lockfileVersion = lock.lockfileVersion || 1;
    if (result.lockfileVersion < 2 || !lock.packages) { result.problems.push(`lockfileVersion ${result.lockfileVersion} is unsupported; regenerate with npm >= 7`); return result; }
    if (lock.name !== pkg.name || lock.version !== pkg.version) result.problems.push(`lock name/version (${lock.name}@${lock.version}) differs from package.json (${pkg.name}@${pkg.version})`);

    const entries = Object.entries(lock.packages).filter(([key]) => key !== '');
    result.packages = entries.length;
    for (const [key, entry] of entries) {
        if (entry.link) continue; // workspace symlink, no tarball
        const name = key.slice(key.lastIndexOf('node_modules/') + 'node_modules/'.length);
        if (!entry.integrity || !INTEGRITY_RE.test(entry.integrity)) result.missingIntegrity.push(`${name}@${entry.version || '?'}`);
        if (!entry.resolved) result.unresolved.push(`${name}@${entry.version || '?'}`);
    }

    const nodeModulesPresent = checkInstalled && fs.existsSync(path.join(root, 'node_modules'));
    const declared = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}), ...(pkg.optionalDependencies || {}) };
    for (const [name, range] of Object.entries(declared)) {
        const locked = lock.packages[`node_modules/${name}`];
        if (!locked) { result.rangeMismatch.push({ name, range, locked: null, reason: 'not in lock' }); continue; }
        let ok = true;
        try { ok = satisfies(locked.version, range); } catch (error) { result.problems.push(`${name}: ${error.message}`); }
        if (!ok) result.rangeMismatch.push({ name, range, locked: locked.version, reason: 'locked version outside declared range' });
        if (nodeModulesPresent) {
            const installed = path.join(root, 'node_modules', name, 'package.json');
            if (!fs.existsSync(installed)) { result.notInstalled.push(name); continue; }
            let installedVersion = null;
            try { installedVersion = readJson(installed).version; } catch (error) { installedVersion = null; }
            if (installedVersion !== locked.version) result.installedMismatch.push({ name, locked: locked.version, installed: installedVersion });
        }
    }

    result.ok = result.problems.length === 0 && result.missingIntegrity.length === 0 && result.unresolved.length === 0
        && result.rangeMismatch.length === 0 && result.installedMismatch.length === 0 && result.notInstalled.length === 0;
    result.summary = result.ok ? `${result.packages} locked packages verified` : 'lock integrity problems found';
    return result;
}

// ------------------------------------------------------- runtime pinning

function readNvmrc(root) {
    const file = path.join(root, '.nvmrc');
    if (!fs.existsSync(file)) return null;
    const raw = fs.readFileSync(file, 'utf8').trim().replace(/^v/, '');
    return raw || null;
}

/**
 * Checks the running toolchain against package.json "engines" (hard) and
 * .nvmrc (the pinned major: a different major is a warning, since the engines
 * range is what actually gates installation).
 */
function checkRuntimeVersions({ rootDir, nodeVersion = process.version, npmVersion = null } = {}) {
    const root = rootDir || path.join(__dirname, '..', '..');
    const pkg = readJson(path.join(root, 'package.json'));
    const engines = pkg.engines || {};
    const pinned = readNvmrc(root);
    const node = parseVersion(nodeVersion);
    const result = { ok: true, node: String(nodeVersion).replace(/^v/, ''), npm: npmVersion, engines, nvmrc: pinned, failures: [], warnings: [] };
    if (!node) result.failures.push(`cannot parse Node version "${nodeVersion}"`);
    else if (engines.node && !satisfies(node, engines.node)) result.failures.push(`Node ${result.node} does not satisfy engines.node "${engines.node}"`);
    if (npmVersion && engines.npm && !satisfies(npmVersion, engines.npm)) result.failures.push(`npm ${npmVersion} does not satisfy engines.npm "${engines.npm}"`);
    if (!pinned) result.warnings.push('.nvmrc is missing: run ensureToolchainFiles() to pin the Node major');
    else if (node) {
        const pinnedMajor = parseInt(pinned, 10);
        if (Number.isFinite(pinnedMajor) && pinnedMajor !== node.major) result.warnings.push(`.nvmrc pins Node ${pinned} but Node ${result.node} is running`);
    }
    const npmrc = path.join(root, '.npmrc');
    if (!fs.existsSync(npmrc) || !/^\s*save-exact\s*=\s*true/m.test(fs.readFileSync(npmrc, 'utf8'))) result.warnings.push('.npmrc does not set save-exact=true: new dependencies would be added as ranges');
    result.ok = result.failures.length === 0;
    return result;
}

/**
 * Writes .nvmrc (pinned Node major) and .npmrc (save-exact=true) when they
 * are missing. Never overwrites; returns what was written.
 */
function ensureToolchainFiles({ rootDir, nodeMajor } = {}) {
    const root = rootDir || path.join(__dirname, '..', '..');
    const written = [];
    const major = nodeMajor || parseVersion(process.version).major;
    const nvmrc = path.join(root, '.nvmrc');
    if (!fs.existsSync(nvmrc)) { fs.writeFileSync(nvmrc, `${major}\n`); written.push('.nvmrc'); }
    const npmrc = path.join(root, '.npmrc');
    if (!fs.existsSync(npmrc)) {
        fs.writeFileSync(npmrc, '# Pin exact versions so package.json and package-lock.json always agree.\nsave-exact=true\nengine-strict=true\n');
        written.push('.npmrc');
    }
    return { written, nvmrc: fs.readFileSync(nvmrc, 'utf8').trim(), npmrc: fs.readFileSync(npmrc, 'utf8') };
}

/** Everything in one call, for the deployment preflight and the ops API. */
function checkToolchain(options = {}) {
    const lock = verifyLockIntegrity(options);
    const runtime = checkRuntimeVersions(options);
    return { ok: lock.ok && runtime.ok, lock, runtime };
}

/** CLI entry: `node src/reliability/toolchain.js [--write]`, exit 1 on failure. */
function cli(argv = process.argv.slice(2)) {
    let npmVersion = null;
    try { npmVersion = require('child_process').execFileSync('npm', ['--version'], { encoding: 'utf8' }).trim(); } catch (error) { npmVersion = null; }
    if (argv.includes('--write')) ensureToolchainFiles();
    const report = checkToolchain({ npmVersion });
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return report.ok ? 0 : 1;
}

module.exports = { parseVersion, compareVersions, satisfies, verifyLockIntegrity, checkRuntimeVersions, ensureToolchainFiles, checkToolchain, cli };

if (require.main === module) process.exitCode = cli();
