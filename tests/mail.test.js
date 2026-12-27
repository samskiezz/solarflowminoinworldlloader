'use strict';

// Outgoing mail: the SMTP client against a local stand-in mail server (plain, STARTTLS and TLS from the first
// byte), the templates, and the accounts area sending a real reset mail through it.
const { tempDir } = require('./helpers');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const net = require('net');
const tls = require('tls');
const express = require('express');
const http = require('http');
const jwt = require('jsonwebtoken');
const config = require('../src/config');
const StateStore = require('../src/data/StateStore');
const smtp = require('../src/mail/smtp');
const mail = require('../src/mail');
const { selfSignedCert } = require('./support/identity');

const pair = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const cert = selfSignedCert(pair.privateKey, pair.publicKey, 'localhost');
const key = pair.privateKey.export({ type: 'pkcs8', format: 'pem' });
const trust = { ca: cert, checkServerIdentity: () => undefined };

/** A mail server that speaks just enough SMTP and keeps what it was given. */
async function mailServer({ mode = 'plain', user = 'mailer', pass = 'app-password', starttls = false, rejectRecipient = null } = {}) {
    const inbox = []; const seen = { auth: [], commands: [] };
    const session = (socket, encrypted, greet = true) => {
        let buffer = ''; let data = null; let envelope = { from: null, to: [] }; let authed = false;
        const say = (line) => socket.write(`${line}\r\n`);
        const handle = (line) => {
            if (data !== null) {
                if (line === '.') { inbox.push({ ...envelope, raw: data.join('\r\n'), encrypted, authed }); data = null; envelope = { from: null, to: [] }; return say('250 2.0.0 queued as TEST1'); }
                return data.push(line.startsWith('..') ? line.slice(1) : line);
            }
            seen.commands.push(line.split(' ')[0].toUpperCase());
            const upper = line.toUpperCase();
            if (upper.startsWith('EHLO')) { say('250-stand-in.test'); if (starttls && !encrypted) say('250-STARTTLS'); say('250-AUTH PLAIN LOGIN'); return say('250 SIZE 1000000'); }
            if (upper === 'STARTTLS') { say('220 go ahead'); socket.removeAllListeners('data'); const secure = new tls.TLSSocket(socket, { isServer: true, secureContext: tls.createSecureContext({ key, cert }) }); return session(secure, true, false); }
            if (upper.startsWith('AUTH PLAIN')) { const [, u, p] = Buffer.from(line.slice(11), 'base64').toString().split('\0'); seen.auth.push({ u, encrypted }); authed = u === user && p === pass; return say(authed ? '235 2.7.0 ok' : '535 5.7.8 bad credentials'); }
            if (upper.startsWith('MAIL FROM:')) { envelope.from = /<([^>]*)>/.exec(line)[1]; return say('250 ok'); }
            if (upper.startsWith('RCPT TO:')) { const to = /<([^>]*)>/.exec(line)[1]; if (to === rejectRecipient) return say('550 5.1.1 no such user'); envelope.to.push(to); return say('250 ok'); }
            if (upper === 'DATA') { data = []; return say('354 end with .'); }
            if (upper === 'QUIT') { say('221 bye'); return socket.end(); }
            return say('502 not implemented');
        };
        socket.on('error', () => {});
        socket.on('data', (chunk) => { buffer += chunk.toString(); let at; while ((at = buffer.indexOf('\r\n')) !== -1) { const line = buffer.slice(0, at); buffer = buffer.slice(at + 2); handle(line); } });
        if (greet) say('220 stand-in.test ESMTP');
    };
    const server = mode === 'tls' ? tls.createServer({ key, cert }, (socket) => session(socket, true)) : net.createServer((socket) => session(socket, false));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    return { inbox, seen, port: server.address().port, close: () => new Promise((resolve) => server.close(resolve)) };
}
const bodyOf = (raw) => Buffer.from(raw.split('\r\n\r\n')[1].replace(/\r\n/g, ''), 'base64').toString('utf8');
const base = { host: '127.0.0.1', from: 'no-reply@solarflow.test', fromName: 'SolarFlow', name: 'test-host', timeoutMs: 4000 };

test('mail.smtp delivers a message with the right envelope, headers and body, signing in first', async () => {
    const server = await mailServer();
    try {
        const out = await smtp.send({ ...base, port: server.port, user: 'mailer', pass: 'app-password', to: 'ann@example.test', subject: 'Réinitialisation – code', text: 'Line one\n.leading dot\nUnicode: ☀' });
        assert.equal(out.accepted, true); assert.equal(out.encrypted, false);
        const [got] = server.inbox;
        assert.equal(got.from, 'no-reply@solarflow.test'); assert.deepEqual(got.to, ['ann@example.test']); assert.equal(got.authed, true);
        assert.match(got.raw, /^From: SolarFlow <no-reply@solarflow\.test>\r\nTo: ann@example\.test\r\nSubject: =\?UTF-8\?B\?/);
        assert.match(got.raw, /Content-Transfer-Encoding: base64/);
        assert.equal(bodyOf(got.raw), 'Line one\r\n.leading dot\r\nUnicode: ☀');
        assert.deepEqual(server.seen.commands.slice(0, 5), ['EHLO', 'AUTH', 'MAIL', 'RCPT', 'DATA']);
    } finally { await server.close(); }
});

test('mail.smtp refuses header injection, bad addresses, a wrong password and an unknown recipient, naming the stage', async () => {
    const server = await mailServer({ rejectRecipient: 'gone@example.test' });
    try {
        await smtp.send({ ...base, port: server.port, to: 'ann@example.test', subject: 'Hello\r\nBcc: thief@example.test', text: 'x' });
        assert.ok(!/^Bcc:/m.test(server.inbox[0].raw), 'a line break in the subject cannot add a header');
        assert.match(server.inbox[0].raw, /Subject: Hello Bcc: thief@example\.test\r\n/);
        await assert.rejects(smtp.send({ ...base, port: server.port, to: 'ann@example.test\r\nRCPT TO:<x@y.test>', subject: 's', text: 'x' }), /to is not an email address/);
        await assert.rejects(smtp.send({ ...base, port: server.port, from: 'not-an-address', to: 'ann@example.test', subject: 's', text: 'x' }), /from is not an email address/);
        await assert.rejects(smtp.send({ ...base, port: server.port, user: 'mailer', pass: 'wrong', to: 'ann@example.test', subject: 's', text: 'x' }), (e) => e.stage === 'sign-in' && e.code === 535);
        await assert.rejects(smtp.send({ ...base, port: server.port, to: 'gone@example.test', subject: 's', text: 'x' }), (e) => e.stage === 'recipient' && e.code === 550);
        await assert.rejects(smtp.send({ ...base, port: 1, to: 'ann@example.test', subject: 's', text: 'x' }), (e) => e.stage === 'connection');
        assert.equal(server.inbox.length, 1, 'nothing else was delivered');
    } finally { await server.close(); }
});

test('mail.smtp upgrades with STARTTLS, speaks TLS from the first byte, and never sends a password unencrypted when told to require encryption', async () => {
    const upgrade = await mailServer({ starttls: true }); const direct = await mailServer({ mode: 'tls' }); const plain = await mailServer();
    try {
        const a = await smtp.send({ ...base, port: upgrade.port, user: 'mailer', pass: 'app-password', to: 'ann@example.test', subject: 's', text: 'over starttls', tlsOptions: trust, requireTls: true });
        assert.equal(a.encrypted, true); assert.equal(upgrade.inbox[0].encrypted, true); assert.deepEqual(upgrade.seen.auth, [{ u: 'mailer', encrypted: true }]);
        const b = await smtp.send({ ...base, port: direct.port, secure: true, user: 'mailer', pass: 'app-password', to: 'ann@example.test', subject: 's', text: 'over tls', tlsOptions: trust, requireTls: true });
        assert.equal(b.encrypted, true); assert.equal(bodyOf(direct.inbox[0].raw), 'over tls');
        await assert.rejects(smtp.send({ ...base, port: plain.port, user: 'mailer', pass: 'app-password', to: 'ann@example.test', subject: 's', text: 'x', requireTls: true }), /does not offer encryption; the password was not sent/);
        assert.deepEqual(plain.seen.auth, [], 'no credentials reached the unencrypted server');
        await assert.rejects(smtp.send({ ...base, port: upgrade.port, to: 'ann@example.test', subject: 's', text: 'x' }), (e) => e.stage === 'STARTTLS', 'an untrusted certificate is refused');
    } finally { await upgrade.close(); await direct.close(); await plain.close(); }
});

test('mail.templates carry the code but no link, never dump unknown fields, and nothing is configured without a server and a sender', () => {
    const reset = mail.render({ template: 'password-reset', subject: 'Reset your SolarFlow password', token: 'CODE-123', link: 'https://app.example/reset-password?token=CODE-123', expiresAt: '2026-12-27T10:30:00Z' });
    assert.equal(reset.subject, 'Reset your SolarFlow password');
    assert.ok(reset.text.includes('    CODE-123') && reset.text.includes('2026-12-27 10:30 UTC') && !reset.text.includes('https://'));
    const unknown = mail.render({ template: 'something-new', subject: 'Heads up', token: 'SECRET', internal: 'x' });
    assert.ok(!unknown.text.includes('SECRET'));
    assert.ok(mail.render({ template: 'break-glass-used', subject: 's', reason: 'idp down', ip: '10.0.0.9', at: '2026-12-27T10:30:00Z' }).text.includes('Reason given: idp down'));
    assert.equal(mail.fromEnv({}), null);
    assert.equal(mail.fromEnv({ SMTP_HOST: 'smtp.example.test' }), null, 'a sender address is required');
    const set = mail.settings({ SMTP_HOST: 'smtp.example.test', MAIL_FROM: 'no-reply@example.test', SMTP_SECURE: 'true', SMTP_USER: 'u', SMTP_PASS: 'p' });
    assert.equal(set.port, 465); assert.equal(set.secure, true);
    const mailer = mail.fromEnv({ SMTP_HOST: 'smtp.example.test', MAIL_FROM: 'no-reply@example.test', SMTP_USER: 'u', SMTP_PASS: 'p' });
    assert.deepEqual(mailer.describe(), { host: 'smtp.example.test', port: 587, secure: false, from: 'no-reply@example.test', signsIn: true });
    assert.ok(!JSON.stringify(mailer.describe()).includes('"p"'), 'the password is never described');
});

test('mail.accounts a password reset really arrives by mail and its code works; a mail server that is down does not break sign-up', async () => {
    const inboxServer = await mailServer();
    const S = StateStore.StateStore || StateStore;
    const mount = async (mailer) => {
        const app = express();
        const area = require('../src/accounts/routes').mount(app, { security: new (require('../src/security/SecurityService'))(), config, logger: { info() {}, warn() {}, error() {} }, store: await new S(tempDir('mail-accounts-')).init() }, { bcryptRounds: 4, mailer });
        const server = http.createServer(app); await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve)); await area.ready;
        const url = `http://127.0.0.1:${server.address().port}/api/v1/accounts`;
        const api = async (method, path, { body, token } = {}) => { const res = await fetch(url + path, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined }); return { status: res.status, json: await res.json().catch(() => null) }; };
        return { api, close: () => new Promise((resolve) => server.close(resolve)) };
    };
    const admin = jwt.sign({ userId: 1, email: 'root@example.test', role: 'admin' }, config.auth.jwtSecret, { issuer: config.auth.jwtIssuer, expiresIn: '1h' });
    const live = await mount(mail.create({ host: '127.0.0.1', port: inboxServer.port, from: 'no-reply@solarflow.test', fromName: 'SolarFlow' }));
    const down = await mount(mail.create({ host: '127.0.0.1', port: 1, from: 'no-reply@solarflow.test' }));
    try {
        assert.equal((await live.api('GET', '/status')).json.mailConfigured, true);
        assert.equal((await live.api('POST', '/register', { body: { email: 'ann@example.test', password: 'first pass phrase' } })).status, 201);
        assert.equal((await live.api('POST', '/password/reset-request', { body: { email: 'ann@example.test' } })).status, 202);
        const reset = inboxServer.inbox.map((m) => ({ to: m.to[0], text: bodyOf(m.raw), raw: m.raw })).find((m) => /Subject: Reset your SolarFlow password/.test(m.raw));
        assert.ok(reset, 'the reset mail arrived at the mail server'); assert.equal(reset.to, 'ann@example.test');
        const code = /\n {4}(\S+)\r?\n/.exec(reset.text)[1];
        assert.equal((await live.api('POST', '/password/reset', { body: { token: code, password: 'second pass phrase' } })).status, 200);
        assert.equal((await live.api('POST', '/login', { body: { email: 'ann@example.test', password: 'second pass phrase' } })).status, 200);
        const tested = await live.api('POST', '/admin/mail/test', { token: admin, body: { to: 'owner@example.test' } });
        assert.equal(tested.status, 200); assert.equal(tested.json.ok, true);
        assert.ok(inboxServer.inbox.some((m) => m.to[0] === 'owner@example.test' && bodyOf(m.raw).includes('outgoing mail works')));
        assert.equal((await live.api('GET', '/admin/mail', { token: admin })).json.server.from, 'no-reply@solarflow.test');
        // The other server's mail host is unreachable: the action still succeeds and the test send reports why.
        assert.equal((await down.api('POST', '/register', { body: { email: 'bea@example.test', password: 'first pass phrase' } })).status, 201);
        assert.equal((await down.api('POST', '/password/reset-request', { body: { email: 'bea@example.test' } })).status, 202);
        const failed = await down.api('POST', '/admin/mail/test', { token: admin, body: { to: 'owner@example.test' } });
        assert.equal(failed.status, 502); assert.equal(failed.json.stage, 'connection');
    } finally { await live.close(); await down.close(); await inboxServer.close(); }
});
