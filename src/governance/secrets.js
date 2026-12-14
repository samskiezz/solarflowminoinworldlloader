/**
 * Audited secret access (878) and credential leak detection (879).
 *
 * SecretVault hands out secrets only through `get()`, which records who
 * asked, for what, and whether the access was allowed – the value itself
 * never reaches the audit log (only a fingerprint). The leak scanner finds
 * AWS keys, JWTs, private keys, GitHub/Slack/Google tokens and high-entropy
 * strings sitting next to secret-ish words in text, objects or files, and
 * reports them redacted.
 */
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const fingerprint = (value) => crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, 12);

class SecretVault {
    /**
     * @param {object} options
     * @param {function} [options.audit]
     * @param {object} [options.secrets]   name -> value or resolver()
     */
    constructor(options = {}) {
        this.audit = options.audit || (() => {});
        this.entries = new Map();
        this.accesses = [];
        this.maxAccessLog = Number(options.maxAccessLog || 1000);
        for (const [name, value] of Object.entries(options.secrets || {})) this.register(name, value);
    }

    /** `allow` lists principals (actor ids or `role:<role>`) permitted to read; empty = anyone authenticated. */
    register(name, valueOrResolver, { allow = [], description = '' } = {}) {
        this.entries.set(name, { resolver: typeof valueOrResolver === 'function' ? valueOrResolver : () => valueOrResolver, allow, description, reads: 0 });
        return this;
    }

    /** Registers environment variables so reads of them are audited. */
    registerEnv(names, env = process.env, options = {}) {
        for (const name of names) this.register(name, () => env[name], options);
        return this;
    }

    permitted(entry, principal) {
        if (!entry.allow.length) return Boolean(principal && principal.actor);
        return entry.allow.some((p) => p === principal.actor || (principal.role && p === `role:${principal.role}`));
    }

    /**
     * @param {string} name
     * @param {{actor:string, role?:string, purpose:string}} principal
     */
    async get(name, principal = {}) {
        const entry = this.entries.get(name);
        const base = { type: 'secret.access', actor: principal.actor || 'anonymous', target: name, details: { purpose: principal.purpose || null, role: principal.role || null } };
        if (!entry) { this.record({ ...base, outcome: 'failure', details: { ...base.details, reason: 'unknown' } }); const e = new Error(`Unknown secret ${name}`); e.status = 404; throw e; }
        if (!principal.purpose) { this.record({ ...base, outcome: 'failure', severity: 'medium', details: { ...base.details, reason: 'no purpose' } }); const e = new Error('Secret access needs a purpose'); e.status = 400; throw e; }
        if (!this.permitted(entry, principal)) { this.record({ ...base, outcome: 'failure', severity: 'high', details: { ...base.details, reason: 'not permitted' } }); const e = new Error(`Access to ${name} denied`); e.status = 403; throw e; }
        const value = await entry.resolver();
        if (value === undefined || value === null || value === '') { this.record({ ...base, outcome: 'failure', details: { ...base.details, reason: 'unset' } }); const e = new Error(`Secret ${name} is not configured`); e.status = 503; throw e; }
        entry.reads += 1;
        this.record({ ...base, outcome: 'success', details: { ...base.details, fingerprint: fingerprint(value) } });
        return value;
    }

    record(event) {
        const row = { at: new Date().toISOString(), ...event };
        this.accesses.push(row);
        if (this.accesses.length > this.maxAccessLog) this.accesses.shift();
        this.audit(row);
    }

    accessLog(filter = {}) {
        return this.accesses.filter((a) => (!filter.target || a.target === filter.target) && (!filter.outcome || a.outcome === filter.outcome));
    }

    inventory() {
        return [...this.entries].map(([name, e]) => ({ name, description: e.description, allow: e.allow, reads: e.reads }));
    }
}

// ---------------------------------------------------------------- scanner

const PATTERNS = [
    { type: 'aws_access_key', severity: 'critical', re: /\b((?:AKIA|ASIA|AGPA|AIDA|AROA|ANPA)[0-9A-Z]{16})\b/g },
    { type: 'aws_secret_key', severity: 'critical', re: /(?:aws)?_?secret(?:_access)?_?key["']?\s*[:=]\s*["']?([A-Za-z0-9/+=]{40})\b/gi, group: 1 },
    { type: 'private_key', severity: 'critical', re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY(?: BLOCK)?-----/g },
    { type: 'jwt', severity: 'high', re: /\b(eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})\b/g },
    { type: 'github_token', severity: 'critical', re: /\b((?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,})\b/g },
    { type: 'github_pat', severity: 'critical', re: /\b(github_pat_[A-Za-z0-9_]{60,})\b/g },
    { type: 'slack_token', severity: 'high', re: /\b(xox[baprs]-[A-Za-z0-9-]{10,})\b/g },
    { type: 'google_api_key', severity: 'high', re: /\b(AIza[0-9A-Za-z_-]{35})\b/g },
    { type: 'stripe_key', severity: 'critical', re: /\b((?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,})\b/g },
    { type: 'anthropic_key', severity: 'critical', re: /\b(sk-ant-[A-Za-z0-9_-]{20,})\b/g },
    { type: 'openai_key', severity: 'critical', re: /\b(sk-(?:proj-)?[A-Za-z0-9]{20,})\b/g },
    { type: 'database_url', severity: 'high', re: /\b((?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis):\/\/[^:\s/]+:[^@\s]+@[^\s"']+)/gi },
    { type: 'basic_auth_url', severity: 'medium', re: /\b(https?:\/\/[^:\s/]+:[^@\s]+@[^\s"']+)/gi }
];

const KEYWORD_ASSIGN = /(?:secret|token|passw(?:or)?d|api[_-]?key|private[_-]?key|auth|credential|bearer)[a-z_]*["']?\s*[:=]\s*["']?([A-Za-z0-9_\-+/=.]{20,})/gi;

function shannonEntropy(s) {
    const freq = {};
    for (const c of s) freq[c] = (freq[c] || 0) + 1;
    return Object.values(freq).reduce((h, n) => { const p = n / s.length; return h - p * Math.log2(p); }, 0);
}

const redact = (m) => (m.length <= 8 ? '****' : `${m.slice(0, 4)}…${m.slice(-2)}`);

function lineCol(text, index) {
    const before = text.slice(0, index);
    const line = before.split('\n').length;
    return { line, column: index - before.lastIndexOf('\n') };
}

/** Scans a string; returns redacted findings. */
function scanText(text, options = {}) {
    const src = String(text);
    const allow = options.allowlist || [];
    const findings = [];
    const seen = new Set();
    const push = (type, severity, match, index, extra = {}) => {
        if (allow.some((a) => (a instanceof RegExp ? a.test(match) : match.includes(a)))) return;
        const key = `${type}:${index}`;
        if (seen.has(key)) return;
        seen.add(key);
        findings.push({ type, severity, ...lineCol(src, index), redacted: redact(match), fingerprint: fingerprint(match), source: options.source || null, ...extra });
    };
    for (const p of PATTERNS) {
        p.re.lastIndex = 0;
        let m;
        while ((m = p.re.exec(src))) push(p.type, p.severity, m[p.group || 1] || m[0], m.index);
    }
    KEYWORD_ASSIGN.lastIndex = 0;
    let m;
    while ((m = KEYWORD_ASSIGN.exec(src))) {
        const value = m[1];
        const entropy = shannonEntropy(value);
        if (entropy >= (options.minEntropy || 3.5) && !/^(?:\$\{|process\.env|\$[A-Z_]+$)/.test(value) && !/^[a-z_]+$/i.test(value)) {
            push('high_entropy_secret', 'medium', value, m.index + m[0].indexOf(value), { entropy: Math.round(entropy * 100) / 100 });
        }
    }
    return findings.sort((a, b) => a.line - b.line || a.column - b.column);
}

/** Walks an object's strings (config, request bodies, log lines). */
function scanObject(obj, options = {}) {
    const findings = [];
    const walk = (node, p) => {
        if (typeof node === 'string') { for (const f of scanText(node, { ...options, source: p })) findings.push(f); return; }
        if (node && typeof node === 'object') for (const [k, v] of Object.entries(node)) walk(v, p ? `${p}.${k}` : k);
    };
    walk(obj, options.source || '');
    return findings;
}

const DEFAULT_IGNORE = ['node_modules', '.git', 'dist', 'build', 'coverage', 'vendor'];
const TEXT_EXT = /\.(js|mjs|cjs|ts|json|ya?ml|env|txt|md|sh|py|toml|ini|cfg|conf|html|xml|csv|pem|key|tf|properties)$/i;

/** Scans files under `root` (or a single file); binary and ignored folders are skipped. */
async function scanFiles(root, options = {}) {
    const ignore = new Set(options.ignore || DEFAULT_IGNORE);
    const maxBytes = options.maxBytes || 1024 * 1024;
    const findings = [];
    let files = 0;
    const visit = async (p) => {
        const stat = await fs.promises.lstat(p);
        if (stat.isSymbolicLink()) return;
        if (stat.isDirectory()) {
            if (ignore.has(path.basename(p))) return;
            for (const name of await fs.promises.readdir(p)) await visit(path.join(p, name));
            return;
        }
        if (!stat.isFile() || stat.size > maxBytes) return;
        if (!(TEXT_EXT.test(p) || /(^|\/)\.env/.test(p) || options.allFiles)) return;
        const buf = await fs.promises.readFile(p);
        if (buf.includes(0)) return; // binary
        files += 1;
        for (const f of scanText(buf.toString('utf8'), { ...options, source: path.relative(options.base || root, p) || path.basename(p) })) findings.push(f);
    };
    await visit(root);
    return { scannedAt: new Date().toISOString(), files, findings, bySeverity: findings.reduce((m, f) => { m[f.severity] = (m[f.severity] || 0) + 1; return m; }, {}) };
}

module.exports = { SecretVault, scanText, scanObject, scanFiles, shannonEntropy, PATTERNS, fingerprint };
