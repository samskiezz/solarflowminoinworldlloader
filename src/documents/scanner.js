/**
 * Pluggable malware scanning for uploads (programme item 304).
 *
 * Engines, tried in order until one gives a verdict:
 *   1. `signature` – always available: the EICAR test string plus a small
 *      table of byte signatures (executable headers inside documents that
 *      claim to be PDFs/images, embedded JavaScript launch actions in PDFs).
 *   2. `clamscan` – used when the ClamAV CLI is on PATH; parsed from its
 *      exit code (0 clean, 1 infected) and `FOUND` lines.
 * When no engine can give a definitive verdict the status is "unscanned"
 * so callers can quarantine or warn rather than silently trusting a file.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const EICAR = 'X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*';

/** Byte-level indicators that are suspicious given the declared type. */
const SIGNATURES = [
    { id: 'eicar', name: 'EICAR-Test-Signature', test: (buf) => buf.includes(EICAR) },
    { id: 'pe-in-document', name: 'Win32 executable inside a document', test: (buf, mime) => /^(application\/pdf|image\/)/.test(mime || '') && buf.length > 64 && buf[0] === 0x4d && buf[1] === 0x5a },
    { id: 'pdf-launch', name: 'PDF launch action', test: (buf, mime) => mime === 'application/pdf' && /\/Launch\b/.test(buf.subarray(0, 2 * 1024 * 1024).toString('latin1')) },
    { id: 'pdf-js-openaction', name: 'PDF JavaScript on open', test: (buf, mime) => mime === 'application/pdf' && /\/OpenAction[^>]*\/JavaScript|\/JS\s*\(/.test(buf.subarray(0, 2 * 1024 * 1024).toString('latin1')) },
    { id: 'office-macro', name: 'Office macro container (vbaProject.bin)', test: (buf) => buf.includes('vbaProject.bin') }
];

function findOnPath(binary) {
    const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
    for (const dir of dirs) {
        const candidate = path.join(dir, binary);
        try { fs.accessSync(candidate, fs.constants.X_OK); return candidate; } catch { /* keep looking */ }
    }
    return null;
}

function signatureScan(buffer, mime) {
    const hits = SIGNATURES.filter((sig) => { try { return sig.test(buffer, mime); } catch { return false; } });
    return { engine: 'signature', status: hits.length ? 'infected' : 'clean', threats: hits.map((h) => h.name), definitive: hits.length > 0 };
}

function clamscan(buffer, binary, timeoutMs = 20000) {
    return new Promise((resolve) => {
        const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'scan-')), 'file');
        fs.writeFileSync(tmp, buffer, { mode: 0o600 });
        const child = spawn(binary, ['--no-summary', '--stdout', tmp]);
        let out = '';
        const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
        child.stdout.on('data', (d) => { out += d; });
        child.on('error', () => { clearTimeout(timer); cleanup(); resolve({ engine: 'clamscan', status: 'unscanned', threats: [], error: 'clamscan failed to start' }); });
        child.on('close', (code) => {
            clearTimeout(timer); cleanup();
            const threats = [...out.matchAll(/: (.+) FOUND/g)].map((m) => m[1]);
            if (code === 0) return resolve({ engine: 'clamscan', status: 'clean', threats: [], definitive: true });
            if (code === 1) return resolve({ engine: 'clamscan', status: 'infected', threats, definitive: true });
            resolve({ engine: 'clamscan', status: 'unscanned', threats: [], error: `clamscan exit ${code}` });
        });
        function cleanup() { try { fs.rmSync(path.dirname(tmp), { recursive: true, force: true }); } catch { /* ignore */ } }
    });
}

class MalwareScanner {
    /**
     * @param {object} options
     * @param {boolean} [options.enabled=true]  honours the documents.scanUploads policy
     * @param {Array} [options.engines]         custom engines: { name, scan(buffer, mime) → { status, threats } }
     * @param {string|null} [options.clamscanPath] override PATH lookup (tests inject a fake)
     */
    constructor({ enabled = true, engines = [], clamscanPath } = {}) {
        this.enabled = enabled;
        this.custom = engines;
        this.clamscanPath = clamscanPath === undefined ? findOnPath('clamscan') : clamscanPath;
    }

    get engines() {
        return ['signature', ...(this.clamscanPath ? ['clamscan'] : []), ...this.custom.map((e) => e.name)];
    }

    async scan(buffer, mime) {
        const at = new Date().toISOString();
        if (!this.enabled) return { status: 'skipped', engine: null, threats: [], at, reason: 'scanning disabled by policy' };
        const sig = signatureScan(buffer, mime);
        if (sig.definitive) return { ...sig, at };
        for (const engine of this.custom) {
            const result = await engine.scan(buffer, mime);
            if (result && result.status && result.status !== 'unscanned') return { engine: engine.name, status: result.status, threats: result.threats || [], at };
        }
        if (this.clamscanPath) {
            const result = await clamscan(buffer, this.clamscanPath);
            if (result.status !== 'unscanned') return { ...result, at };
            return { ...result, at, reason: result.error };
        }
        // Signature engine found nothing but is not a full AV: say so honestly.
        return { engine: 'signature', status: 'unscanned', threats: [], at, reason: 'no antivirus engine available (install clamscan for full scanning); signature checks passed' };
    }
}

module.exports = { MalwareScanner, signatureScan, EICAR, findOnPath, SIGNATURES };
