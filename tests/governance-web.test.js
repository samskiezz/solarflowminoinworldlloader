'use strict';

require('./helpers');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const http = require('http');
const zlib = require('zlib');
const web = require('../src/governance/web');
const uploads = require('../src/governance/uploads');

async function listen(app) {
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    return { server, base: `http://127.0.0.1:${server.address().port}` };
}
const cookieOf = (res, name) => (res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get('set-cookie')]).map((c) => c.split(';')[0]).find((c) => c.startsWith(`${name}=`));

// ----------------------------------------------------------- 880 sessions

test('governance.web.sessionFixation rotates the session id on login', async () => {
    const manager = new web.SessionManager({ ttlMs: 1000 });
    const planted = manager.create({ cart: [1] });
    const after = manager.login(planted.id, { userId: 7 });
    assert.notEqual(after.id, planted.id);
    assert.equal(manager.get(planted.id), null); // the attacker's id is dead
    assert.equal(after.authenticated, true);
    assert.deepEqual(after.data.cart, [1]);
    assert.ok(after.data.auth_time > 0);
    const app = express();
    app.use(manager.middleware({ cookieName: 'sid' }));
    app.get('/me', (req, res) => res.json({ id: req.session.id, auth: req.session.authenticated }));
    app.post('/login', (req, res) => { const s = req.sessionLogin({ userId: 1 }); res.json({ id: s.id }); });
    app.post('/logout', (req, res) => { req.sessionDestroy(); res.json({ ok: true }); });
    const { server, base } = await listen(app);
    try {
        const first = await fetch(`${base}/me`);
        const sid = cookieOf(first, 'sid');
        assert.ok(sid);
        assert.match(first.headers.get('set-cookie'), /HttpOnly/);
        const login = await fetch(`${base}/login`, { method: 'POST', headers: { cookie: sid } });
        const newSid = cookieOf(login, 'sid');
        assert.notEqual(newSid, sid);
        const me = await fetch(`${base}/me`, { headers: { cookie: newSid } });
        assert.equal((await me.json()).auth, true);
        const stale = await fetch(`${base}/me`, { headers: { cookie: sid } });
        assert.equal((await stale.json()).auth, false); // old id is a brand new anonymous session
        const out = await fetch(`${base}/logout`, { method: 'POST', headers: { cookie: newSid } });
        assert.match(out.headers.get('set-cookie'), /Max-Age=0/);
    } finally { server.close(); }
});

// --------------------------------------------------------------- 881 CSRF

test('governance.web.csrf double-submit requires a signed cookie echoed in the header', async () => {
    const secret = 'csrf-secret';
    assert.equal(web.verifyCsrfToken(web.issueCsrfToken(secret), secret), true);
    assert.equal(web.verifyCsrfToken(web.issueCsrfToken('other'), secret), false);
    assert.equal(web.verifyCsrfToken('abc.def', secret), false);
    const app = express();
    app.use(express.json());
    app.use(web.csrfProtection({ secret, cookieName: 'csrf' }));
    app.get('/form', (req, res) => res.json({ token: res.locals.csrfToken }));
    app.post('/submit', (req, res) => res.json({ ok: true }));
    const { server, base } = await listen(app);
    try {
        const form = await fetch(`${base}/form`);
        const cookie = cookieOf(form, 'csrf');
        const token = (await form.json()).token;
        assert.equal(cookie, `csrf=${token}`);
        assert.equal((await fetch(`${base}/submit`, { method: 'POST' })).status, 403);
        const noHeader = await fetch(`${base}/submit`, { method: 'POST', headers: { cookie } });
        assert.equal((await noHeader.json()).error, 'csrf_token_invalid');
        const forged = `csrf=${web.issueCsrfToken('attacker')}`;
        assert.equal((await fetch(`${base}/submit`, { method: 'POST', headers: { cookie: forged, 'x-csrf-token': forged.slice(5) } })).status, 403);
        const ok = await fetch(`${base}/submit`, { method: 'POST', headers: { cookie, 'x-csrf-token': token } });
        assert.equal(ok.status, 200);
        const viaBody = await fetch(`${base}/submit`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ _csrf: token }) });
        assert.equal(viaBody.status, 200);
    } finally { server.close(); }
});

// ----------------------------------------------------- 882, 883 CSP & HTML

test('governance.web.cspNonce issues a fresh nonce per response and stamps inline tags', async () => {
    const app = express();
    app.use(web.cspNonce());
    app.get('/', (req, res) => res.send(web.applyNonce('<script>1</script><style>a{}</style><script nonce="x">2</script>', res.locals.cspNonce)));
    const { server, base } = await listen(app);
    try {
        const a = await fetch(`${base}/`); const b = await fetch(`${base}/`);
        const csp = a.headers.get('content-security-policy');
        const nonce = /script-src 'self' 'nonce-([^']+)'/.exec(csp)[1];
        assert.match(csp, /object-src 'none'/);
        assert.notEqual(nonce, /nonce-([^']+)/.exec(b.headers.get('content-security-policy'))[1]);
        const html = await a.text();
        assert.equal(html, `<script nonce="${nonce}">1</script><style nonce="${nonce}">a{}</style><script nonce="x">2</script>`);
        assert.match(web.buildCsp('n', { 'default-src': ["'none'"], 'style-src': ["'self'"] }), /style-src 'self' 'nonce-n'/);
    } finally { server.close(); }
});

test('governance.web.trustedHtml policies sanitise and the renderer refuses raw strings', () => {
    const audit = [];
    const factory = new web.TrustedHtmlPolicyFactory({ audit: (e) => audit.push(e) });
    const dirty = '<p onclick="x()">Hi <a href="javascript:alert(1)">bad</a> <a href="https://ok.example">ok</a><script>evil()</script><img src="x" onerror="e()"></p>';
    const rich = factory.sanitize('richText', dirty);
    assert.ok(factory.isTrusted(rich));
    assert.equal(rich.html.includes('script'), false);
    assert.equal(rich.html.includes('onclick'), false);
    assert.equal(rich.html.includes('javascript:'), false);
    assert.match(rich.html, /<a href="https:\/\/ok.example" rel="noopener noreferrer">ok<\/a>/);
    assert.equal(factory.sanitize('plain', '<b>bold</b> text').html, 'bold text');
    assert.equal(factory.sanitize('inline', '<b>bold</b><p>para</p>').html, '<b>bold</b>para');
    assert.equal(factory.render(rich), rich.html);
    assert.throws(() => factory.render('<b>raw</b>'), /untrusted/);
    assert.throws(() => factory.sanitize('nope', 'x'), (e) => e.status === 400);
    factory.createPolicy('headings', { ALLOWED_TAGS: ['h1'], ALLOWED_ATTR: [] });
    assert.equal(factory.sanitize('headings', '<h1>t</h1><h2>u</h2>').html, '<h1>t</h1>u');
    assert.equal(audit.filter((e) => e.type === 'html.sanitised').length, 4);
    assert.equal(JSON.stringify(rich).includes('"trusted":true'), true);
});

// ------------------------------------------------------------- 884 SSRF

test('governance.web.ssrf allowlist blocks private addresses, schemes and rebinding', async () => {
    const blocked = [];
    const dnsTable = { 'api.cer.gov.au': ['203.0.113.10'], 'evil.example': ['203.0.113.5', '10.0.0.1'], 'meta.example': ['169.254.169.254'], 'v6.example': ['::ffff:127.0.0.1'] };
    const policy = new web.DestinationPolicy({ allowHosts: ['api.cer.gov.au', '*.example'], resolve: async (h) => dnsTable[h] || [], audit: (e) => blocked.push(e.details.reason) });
    assert.equal((await policy.check('https://api.cer.gov.au/products')).ok, true);
    assert.equal((await policy.check('ftp://api.cer.gov.au/x')).reason, 'scheme_not_allowed');
    assert.equal((await policy.check('https://user:pw@api.cer.gov.au/')).reason, 'credentials_in_url');
    assert.equal((await policy.check('https://api.cer.gov.au:8443/')).reason, 'port_not_allowed');
    assert.equal((await policy.check('https://other.gov.au/')).reason, 'host_not_allowed');
    assert.equal((await policy.check('http://evil.example/')).reason, 'private_address'); // one private A record is enough to refuse
    assert.equal((await policy.check('http://meta.example/latest/meta-data')).reason, 'private_address');
    assert.equal((await policy.check('http://v6.example/')).reason, 'private_address');
    assert.equal((await policy.check('http://unknown.example/')).reason, 'dns_failed');
    assert.equal((await policy.check('not a url')).reason, 'invalid_url');
    assert.equal(blocked.length, 9);
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.5.5', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '::1', 'fd00::1', 'fe80::1', '::ffff:10.0.0.1']) assert.equal(web.isPrivateAddress(ip), true, ip);
    for (const ip of ['8.8.8.8', '203.0.113.1', '172.32.0.1', '2001:4860::8888']) assert.equal(web.isPrivateAddress(ip), false, ip);
    // Without an allowlist, IP literals are refused outright.
    const open = new web.DestinationPolicy({ resolve: async () => ['203.0.113.9'] });
    assert.equal((await open.check('http://203.0.113.9/')).reason, 'ip_literal_not_allowed');
    assert.equal((await open.check('http://anything.example/')).ok, true);
    // The pinned lookup hands the validated address to the HTTP client; a changed DNS answer is never consulted.
    const decision = await policy.check('https://api.cer.gov.au/x');
    dnsTable['api.cer.gov.au'] = ['10.9.9.9']; // rebinding attempt after validation
    const lookup = policy.pinnedLookup(decision);
    await new Promise((resolve) => lookup('api.cer.gov.au', { family: 0 }, (err, address, family) => { assert.equal(err, null); assert.equal(address, '203.0.113.10'); assert.equal(family, 4); resolve(); }));
    await new Promise((resolve) => lookup('api.cer.gov.au', { all: true }, (err, list) => { assert.deepEqual(list, [{ address: '203.0.113.10', family: 4 }]); resolve(); }));
    await new Promise((resolve) => lookup('other.host', {}, (err) => { assert.match(err.message, /not the validated host/); resolve(); }));
    // End to end against a local receiver (allowPrivate for the loopback test server).
    const app = express(); app.get('/ping', (req, res) => res.json({ pong: true }));
    const { server, base } = await listen(app);
    try {
        const local = new web.DestinationPolicy({ allowHosts: ['localhost'], allowPorts: [server.address().port], allowPrivate: true, resolve: async () => ['127.0.0.1'] });
        const d = await local.check(`http://localhost:${server.address().port}/ping`);
        assert.equal(d.ok, true);
        const body = await new Promise((resolve, reject) => http.get(d.url, { lookup: local.pinnedLookup(d) }, (res) => { let s = ''; res.on('data', (c) => { s += c; }); res.on('end', () => resolve(s)); }).on('error', reject));
        assert.deepEqual(JSON.parse(body), { pong: true });
        assert.ok(base);
    } finally { server.close(); }
});

// ------------------------------------------------------- 885, 886 uploads

test('governance.uploads.magicBytes verifies the real type against name, declaration and allowlist', () => {
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16)]);
    const pdf = Buffer.from('%PDF-1.7\n%âãÏÓ\n1 0 obj');
    const exe = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(64)]);
    assert.equal(uploads.detectType(png).type, 'image/png');
    assert.equal(uploads.detectType(pdf).type, 'application/pdf');
    assert.equal(uploads.detectType(Buffer.from([0xff, 0xd8, 0xff, 0xe0])).type, 'image/jpeg');
    assert.equal(uploads.detectType(Buffer.from('RIFF\0\0\0\0WEBPVP8 ')).type, 'image/webp');
    assert.equal(uploads.detectType(exe).executable, true);
    assert.equal(uploads.detectType(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')).type, 'image/svg+xml');
    assert.equal(uploads.detectType(Buffer.from('{"a":1}')).type, 'application/json');
    assert.equal(uploads.detectType(Buffer.from('name,kw\nA,6.6\n')).type, 'text/csv');
    assert.equal(uploads.detectType(Buffer.from('just words')).type, 'text/plain');
    const ok = uploads.verifyUpload({ buffer: pdf, filename: 'quote.pdf', declaredType: 'application/pdf', allowedTypes: ['application/pdf', 'image/png'] });
    assert.deepEqual(ok, { ok: true, detected: 'application/pdf', declared: 'application/pdf', extension: 'pdf', size: pdf.length, reasons: [] });
    assert.deepEqual(uploads.verifyUpload({ buffer: exe, filename: 'invoice.pdf', declaredType: 'application/pdf' }).reasons, ['executable_content', 'extension_mismatch', 'declared_type_mismatch']);
    assert.deepEqual(uploads.verifyUpload({ buffer: png, filename: 'photo.jpg' }).reasons, ['extension_mismatch']);
    assert.deepEqual(uploads.verifyUpload({ buffer: pdf, filename: 'report.pdf.exe' }).reasons, ['dangerous_extension', 'double_extension', 'extension_mismatch']);
    assert.deepEqual(uploads.verifyUpload({ buffer: png, filename: 'x.png', allowedTypes: ['application/pdf'] }).reasons, ['type_not_allowed']);
    assert.deepEqual(uploads.verifyUpload({ buffer: Buffer.alloc(0), filename: 'x.png' }).reasons, ['empty_file']);
    assert.deepEqual(uploads.verifyUpload({ buffer: png, filename: 'x.png', maxBytes: 4 }).reasons, ['too_large']);
    assert.deepEqual(uploads.verifyUpload({ buffer: Buffer.from('<svg onload="alert(1)"></svg>'), filename: 'x.svg' }).reasons, ['active_content']);
    assert.deepEqual(uploads.verifyUpload({ buffer: Buffer.from('<svg></svg>'), filename: 'x.svg', allowActive: true }).reasons, []);
    const polyglot = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('<?php system($_GET["c"]); ?>')]);
    assert.deepEqual(uploads.verifyUpload({ buffer: polyglot, filename: 'a.jpg', declaredType: 'image/jpg' }).reasons, ['polyglot_script']);
    assert.equal(uploads.normaliseType('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'), 'application/zip');
});

test('governance.uploads.zipSafety parses the central directory and flags bombs, traversal and symlinks', () => {
    const good = uploads.buildZip([{ name: 'docs/readme.txt', data: 'hello hello hello' }, { name: 'docs/', data: '', deflate: false, unixMode: 0o040755 }, { name: 'raw.bin', data: Buffer.from([1, 2, 3]), deflate: false }]);
    const parsed = uploads.parseCentralDirectory(good);
    assert.deepEqual(parsed.entries.map((e) => [e.name, e.method, e.isDirectory]), [['docs/readme.txt', 8, false], ['docs/', 0, true], ['raw.bin', 0, false]]);
    assert.equal(uploads.readEntry(good, parsed.entries[0]).toString(), 'hello hello hello');
    assert.deepEqual([...uploads.readEntry(good, parsed.entries[2])], [1, 2, 3]);
    assert.equal(uploads.detectType(good).type, 'application/zip');
    const safe = uploads.checkZipSafety(good);
    assert.equal(safe.ok, true);
    assert.equal(safe.entries, 3);
    assert.deepEqual(safe.names, ['docs/readme.txt', 'docs/', 'raw.bin']);
    // A real bomb: 1 MiB of zeros deflates to ~1 KiB.
    const zeros = uploads.buildZip([{ name: 'zeros.bin', data: Buffer.alloc(1024 * 1024) }]);
    const bomb = uploads.checkZipSafety(zeros, { maxRatio: 100 });
    assert.equal(bomb.ok, false);
    assert.ok(bomb.ratio > 500);
    assert.deepEqual(bomb.issues.map((i) => i.issue), ['bomb_ratio', 'bomb_ratio']);
    assert.equal(uploads.checkZipSafety(zeros, { maxRatio: 5000 }).ok, true);
    // Forged headers claiming a huge size are caught before anything is inflated.
    const forged = uploads.buildZip([{ name: 'claim.bin', data: 'tiny', declaredUncompressed: 4 * 1024 * 1024 * 1024 - 1 }]);
    const f = uploads.checkZipSafety(forged);
    assert.ok(f.issues.some((i) => i.issue === 'entry_too_large'));
    assert.ok(f.issues.some((i) => i.issue === 'total_too_large'));
    const nasty = uploads.buildZip([
        { name: '../../etc/passwd', data: 'root' }, { name: '/abs/path', data: 'x' }, { name: 'C:\\win\\boot.ini', data: 'x' },
        { name: 'link', data: '/etc/shadow', unixMode: 0o120777 }, { name: 'inner.zip', data: 'PK' }, { name: 'ok.txt', data: 'fine' }
    ]);
    const n = uploads.checkZipSafety(nasty);
    assert.deepEqual(n.issues.map((i) => [i.entry, i.issue]), [['../../etc/passwd', 'path_traversal'], ['/abs/path', 'absolute_path'], ['C:\\win\\boot.ini', 'absolute_path'], ['link', 'symlink'], ['inner.zip', 'nested_archive']]);
    assert.equal(uploads.checkZipSafety(nasty, { allowNested: true }).issues.length, 4);
    assert.equal(uploads.checkZipSafety(Buffer.from('not a zip at all, really')).issues[0].issue, 'unparseable');
    assert.equal(uploads.checkZipSafety(good, { maxEntries: 2 }).issues[0].issue, 'too_many_entries');
    // Local-header data matches what zlib would produce (round trip through the parser).
    const deflated = zlib.inflateRawSync(zlib.deflateRawSync(Buffer.from('round trip')));
    assert.equal(deflated.toString(), 'round trip');
    const corrupt = Buffer.from(good); corrupt.writeUInt32LE(0xdeadbeef, parsed.centralDirectoryOffset);
    assert.throws(() => uploads.parseCentralDirectory(corrupt), /Corrupt central directory/);
});

test('governance.uploads.middleware rejects mismatched uploads with 415', async () => {
    const app = express();
    app.post('/upload', express.raw({ type: '*/*', limit: '1mb' }), uploads.uploadVerifier({ allowedTypes: ['application/pdf', 'image/png'] }), (req, res) => res.json(req.upload));
    const { server, base } = await listen(app);
    try {
        const ok = await fetch(`${base}/upload`, { method: 'POST', headers: { 'content-type': 'application/pdf', 'x-filename': 'q.pdf' }, body: Buffer.from('%PDF-1.4 x') });
        assert.equal(ok.status, 200);
        assert.equal((await ok.json()).detected, 'application/pdf');
        const bad = await fetch(`${base}/upload`, { method: 'POST', headers: { 'content-type': 'application/pdf', 'x-filename': 'q.pdf' }, body: Buffer.concat([Buffer.from('MZ'), Buffer.alloc(10)]) });
        assert.equal(bad.status, 415);
        const body = await bad.json();
        assert.equal(body.error, 'upload_rejected');
        assert.ok(body.reasons.includes('executable_content'));
    } finally { server.close(); }
});
