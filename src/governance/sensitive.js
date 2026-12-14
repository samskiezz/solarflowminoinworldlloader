/**
 * Sensitive field classification, masking and personal data discovery
 * (861–863).
 *
 * The classifier recognises values by shape (email, phone, street address,
 * TFN and ABN with their check digits, BSB + account number, card numbers
 * by Luhn) and by field name (dateOfBirth, password, …). Masking keeps just
 * enough of a value to be recognisable (`j***@example.com`, `***-***-456`)
 * and the middleware applies it to JSON responses for roles that are not
 * privileged. Discovery walks a whole store and builds an inventory of
 * where personal data lives, compared with the declared register.
 */
'use strict';

const CATEGORY_LEVEL = {
    email: 'personal', phone: 'personal', address: 'personal', name: 'personal', dob: 'personal',
    tfn: 'restricted', abn: 'business', bankAccount: 'financial', card: 'financial', password: 'secret', token: 'secret', ip: 'personal'
};

const KEY_HINTS = [
    [/^(e[-_]?mail|emailaddress)$/i, 'email'],
    [/^(phone|mobile|tel|telephone|phonenumber|mobilenumber)$/i, 'phone'],
    [/^(address|streetaddress|street|address1|postaladdress|siteaddress)$/i, 'address'],
    [/^(first|last|full|given|family|sur)?name$/i, 'name'],
    [/^(dob|dateofbirth|birthdate|birthday)$/i, 'dob'],
    [/^(tfn|taxfilenumber)$/i, 'tfn'],
    [/^(abn)$/i, 'abn'],
    [/^(bsb|accountnumber|bankaccount|iban)$/i, 'bankAccount'],
    [/^(card|cardnumber|pan|creditcard)$/i, 'card'],
    [/^(password|passwd|secret|passwordhash)$/i, 'password'],
    [/^(token|apikey|api_key|accesstoken|refreshtoken|authorization)$/i, 'token'],
    [/^(ip|ipaddress|clientip|remoteaddr)$/i, 'ip']
];

const EMAIL = /^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i;
const PHONE = /^(\+?61|0)[2-478](?:[ -]?\d){8}$|^\+?\d{1,3}[ -]?\(?\d{1,4}\)?(?:[ -]?\d{2,4}){2,3}$/;
const STREET = /\b\d{1,5}[a-z]?(?:\/\d{1,5})?\s+[A-Za-z][A-Za-z' ]{1,40}\s(?:St|Street|Rd|Road|Ave|Avenue|Dr|Drive|Ct|Court|Pl|Place|Cres|Crescent|Pde|Parade|Hwy|Highway|Ln|Lane|Way|Blvd|Boulevard|Tce|Terrace|Cl|Close)\b/i;
const BSB_ACCOUNT = /^\d{3}-?\d{3}\s*[- ]?\s*\d{6,10}$/;
const IPV4 = /^(?:\d{1,3}\.){3}\d{1,3}$/;

const digitsOf = (s) => String(s).replace(/\D/g, '');

/** Australian Tax File Number check digit (8 or 9 digits). */
function isValidTfn(value) {
    const d = digitsOf(value);
    if (d.length === 9) return d.split('').reduce((s, c, i) => s + Number(c) * [1, 4, 3, 7, 5, 8, 6, 9, 10][i], 0) % 11 === 0;
    if (d.length === 8) return d.split('').reduce((s, c, i) => s + Number(c) * [10, 7, 8, 4, 6, 3, 5, 1][i], 0) % 11 === 0;
    return false;
}

/** Australian Business Number check (11 digits, weights mod 89). */
function isValidAbn(value) {
    const d = digitsOf(value);
    if (d.length !== 11) return false;
    const weights = [10, 1, 3, 5, 7, 9, 11, 13, 15, 17, 19];
    const sum = d.split('').reduce((s, c, i) => s + (Number(c) - (i === 0 ? 1 : 0)) * weights[i], 0);
    return sum % 89 === 0;
}

function luhn(value) {
    const d = digitsOf(value);
    if (d.length < 13 || d.length > 19) return false;
    let sum = 0;
    for (let i = 0; i < d.length; i++) {
        let n = Number(d[d.length - 1 - i]);
        if (i % 2 === 1) { n *= 2; if (n > 9) n -= 9; }
        sum += n;
    }
    return sum % 10 === 0;
}

/** Categories a bare value matches by shape. */
function classifyValue(value) {
    if (typeof value !== 'string' && typeof value !== 'number') return [];
    const s = String(value).trim();
    const out = [];
    if (EMAIL.test(s)) out.push('email');
    if (STREET.test(s)) out.push('address');
    const compact = s.replace(/[\s-]/g, '');
    if (/^\d{3}-?\d{3}\s*[- ]?\s*\d{6,10}$/.test(s) && BSB_ACCOUNT.test(s) && /[-\s]/.test(s)) out.push('bankAccount');
    else if (/^\d{8,9}$/.test(compact) && isValidTfn(compact)) out.push('tfn');
    else if (/^\d{11}$/.test(compact) && isValidAbn(compact)) out.push('abn');
    else if (/^[\d\s-]{13,23}$/.test(s) && luhn(s)) out.push('card');
    else if (PHONE.test(s) && compact.length >= 9 && compact.length <= 13) out.push('phone');
    if (IPV4.test(s)) out.push('ip');
    return out;
}

/** Categories for a field: name hints first, then the value's shape. */
function classifyField(key, value) {
    const cats = new Set();
    const bare = String(key || '').replace(/[^a-z]/gi, '');
    for (const [re, cat] of KEY_HINTS) if (re.test(bare)) cats.add(cat);
    if (typeof value === 'string' && /^\$2[aby]\$\d{2}\$/.test(value)) cats.add('password');
    for (const c of classifyValue(value)) cats.add(c);
    return [...cats];
}

function levelOf(categories) {
    const rank = { secret: 4, restricted: 3, financial: 2, personal: 1, business: 1 };
    return categories.map((c) => CATEGORY_LEVEL[c] || 'personal').sort((a, b) => (rank[b] || 0) - (rank[a] || 0))[0] || null;
}

/** Walks an object and returns every sensitive leaf with its path. */
function classifyObject(obj, options = {}) {
    const hits = [];
    const walk = (node, path, depth) => {
        if (depth > (options.maxDepth || 12) || node === null || typeof node !== 'object') return;
        for (const [key, value] of Object.entries(node)) {
            const here = path ? `${path}.${key}` : key;
            if (value && typeof value === 'object') { walk(value, here, depth + 1); continue; }
            const categories = classifyField(Array.isArray(node) ? path.split('.').pop() : key, value);
            if (categories.length) hits.push({ path: here, categories, level: levelOf(categories) });
        }
    };
    walk(obj, '', 0);
    return hits;
}

// ------------------------------------------------------------------ masking

function maskEmail(s) {
    const [user, domain] = String(s).split('@');
    return `${user.slice(0, 1)}***@${domain}`;
}
function maskTail(s, keep) {
    const str = String(s);
    return str.replace(/[A-Za-z0-9]/g, (c, i) => (i >= str.length - keep ? c : '*'));
}

function mask(value, categories) {
    const cats = Array.isArray(categories) ? categories : [categories];
    if (value === null || value === undefined) return value;
    if (cats.includes('password') || cats.includes('token')) return '[redacted]';
    if (cats.includes('email')) return maskEmail(value);
    if (cats.includes('tfn') || cats.includes('card')) return maskTail(value, 2);
    if (cats.includes('bankAccount') || cats.includes('phone')) return maskTail(value, 3);
    if (cats.includes('abn')) return maskTail(value, 3);
    if (cats.includes('address')) return '[address withheld]';
    if (cats.includes('dob')) return '[date of birth withheld]';
    if (cats.includes('ip')) return String(value).replace(/\.\d+$/, '.x');
    if (cats.includes('name')) return `${String(value).slice(0, 1)}.`;
    return '[withheld]';
}

/** Returns a deep copy of `obj` with sensitive leaves masked. */
function maskObject(obj, options = {}) {
    const keep = new Set(options.allowCategories || []);
    const walk = (node, parentKey) => {
        if (Array.isArray(node)) return node.map((v) => walk(v, parentKey));
        if (node && typeof node === 'object') {
            const out = {};
            for (const [key, value] of Object.entries(node)) out[key] = walk(value, key);
            return out;
        }
        const categories = classifyField(parentKey, node).filter((c) => !keep.has(c));
        return categories.length ? mask(node, categories) : node;
    };
    return walk(obj, '');
}

/**
 * Express middleware: wraps res.json so users without a privileged role see
 * masked values. Privileged roles (default admin, auditor) see everything;
 * every masked response gets an `X-Data-Masked: 1` header.
 */
function maskingMiddleware(options = {}) {
    const privileged = new Set(options.privilegedRoles || ['admin', 'auditor']);
    return (req, res, next) => {
        const role = req.user && req.user.role;
        if (privileged.has(role)) return next();
        const original = res.json.bind(res);
        res.json = (body) => {
            const masked = maskObject(body, options);
            res.setHeader('X-Data-Masked', '1');
            return original(masked);
        };
        return next();
    };
}

// ---------------------------------------------------------------- discovery

/**
 * Scans every record in a store and reports where personal data lives.
 * Values are never copied into the report, only paths, categories, counts.
 * `declared` is the sensitive_fields register (entity.field → category).
 */
async function discoverPersonalData(store, options = {}) {
    const skip = options.skipPrefix || 'governance_';
    const keys = (await store.keys()).filter((k) => !k.startsWith(skip) && (!options.keys || options.keys.includes(k)));
    const fields = new Map();
    let records = 0;
    for (const key of keys) {
        const value = await store.get(key);
        if (value === null) continue;
        records += 1;
        const entity = key.replace(/__.*$/, '').replace(/[-_]?\d+$/, '');
        for (const hit of classifyObject(value)) {
            const field = hit.path.replace(/\.\d+(?=\.|$)/g, '[]');
            const id = `${entity}.${field}`;
            const entry = fields.get(id) || { entity, field, categories: new Set(), level: hit.level, occurrences: 0, keys: new Set() };
            hit.categories.forEach((c) => entry.categories.add(c));
            entry.occurrences += 1;
            entry.keys.add(key);
            fields.set(id, entry);
        }
    }
    const declared = new Map((options.declared || []).map((d) => [`${d.entity}.${d.field}`, d]));
    const found = [...fields.entries()].map(([id, f]) => ({
        id, entity: f.entity, field: f.field, categories: [...f.categories], level: f.level, occurrences: f.occurrences,
        records: f.keys.size, declared: declared.has(id)
    }));
    return {
        scannedAt: new Date().toISOString(), keys: keys.length, records,
        fields: found,
        undeclared: found.filter((f) => !f.declared),
        missing: [...declared.values()].filter((d) => !fields.has(`${d.entity}.${d.field}`)),
        byCategory: found.reduce((acc, f) => { f.categories.forEach((c) => { acc[c] = (acc[c] || 0) + f.occurrences; }); return acc; }, {})
    };
}

module.exports = { classifyValue, classifyField, classifyObject, mask, maskObject, maskingMiddleware, discoverPersonalData, isValidTfn, isValidAbn, luhn, levelOf, CATEGORY_LEVEL };
