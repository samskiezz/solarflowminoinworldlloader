/**
 * A small SMTP client: enough of RFC 5321 to hand one plain-text message to
 * a mail server. No dependency, no retries, no queue.
 *
 * - `secure: true` speaks TLS from the first byte (port 465). Otherwise the
 *   connection is upgraded with STARTTLS whenever the server offers it.
 * - A password is never sent over an unencrypted connection unless the
 *   server is on this machine or `requireTls` is switched off on purpose.
 * - Subject, sender and recipient cannot carry line breaks, so a value from
 *   a form cannot add headers. The body is base64, so its content cannot end
 *   the message early.
 */
'use strict';

const net = require('net');
const tls = require('tls');
const os = require('os');
const crypto = require('crypto');

const ADDRESS = /^[^\s<>"(),;:\\@]+@[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/;
const LOOPBACK = /^(localhost|127\.\d+\.\d+\.\d+|::1)$/i;

class SmtpError extends Error {
    constructor(message, { code = null, stage = null } = {}) { super(message); this.name = 'SmtpError'; this.code = code; this.stage = stage; }
}

const oneLine = (value) => String(value ?? '').replace(/[\r\n\0]+/g, ' ').trim();
const address = (value, what) => { const clean = oneLine(value); if (!ADDRESS.test(clean)) throw new SmtpError(`${what} is not an email address`, { stage: 'validate' }); return clean; };
/** RFC 2047 for anything that is not plain ASCII. */
const header = (value) => { const clean = oneLine(value); return /^[\x20-\x7e]*$/.test(clean) ? clean : `=?UTF-8?B?${Buffer.from(clean, 'utf8').toString('base64')}?=`; };

/** The message as it goes on the wire after DATA. */
function compose({ from, fromName = null, to, subject, text, messageId = null, date = new Date() }) {
    const sender = address(from, 'from'); const recipient = address(to, 'to');
    const body = Buffer.from(String(text ?? '').replace(/\r?\n/g, '\r\n'), 'utf8').toString('base64').match(/.{1,76}/g) || [''];
    return [
        `From: ${fromName ? `${header(fromName).replace(/[<>"]/g, '')} <${sender}>` : sender}`,
        `To: ${recipient}`,
        `Subject: ${header(subject)}`,
        `Date: ${date.toUTCString().replace('GMT', '+0000')}`,
        `Message-ID: ${messageId || `<${crypto.randomBytes(12).toString('hex')}@${sender.split('@')[1]}>`}`,
        'MIME-Version: 1.0',
        'Content-Type: text/plain; charset=utf-8',
        'Content-Transfer-Encoding: base64',
        'Auto-Submitted: auto-generated',
        '',
        ...body
    ].join('\r\n');
}

/** Reads replies off a socket: each resolves to { code, lines } once the last line of the reply arrives. */
function replies(socket) {
    let buffer = ''; let lines = []; const waiting = []; const ready = []; let failure = null;
    const settle = () => { while (waiting.length && (ready.length || failure)) { const next = waiting.shift(); if (ready.length) next.resolve(ready.shift()); else next.reject(failure); } };
    const onData = (chunk) => {
        buffer += chunk.toString('utf8');
        let at;
        while ((at = buffer.indexOf('\n')) !== -1) {
            const line = buffer.slice(0, at).replace(/\r$/, ''); buffer = buffer.slice(at + 1);
            lines.push(line.slice(4));
            if (/^\d{3}( |$)/.test(line)) { ready.push({ code: Number(line.slice(0, 3)), lines }); lines = []; }
        }
        settle();
    };
    const fail = (error) => { failure = failure || error; settle(); };
    socket.on('data', onData);
    socket.on('error', (error) => fail(new SmtpError(`Connection failed: ${error.message}`, { stage: 'connection' })));
    socket.on('close', () => fail(new SmtpError('The mail server closed the connection', { stage: 'connection' })));
    socket.on('timeout', () => { fail(new SmtpError('The mail server did not answer in time', { stage: 'timeout' })); socket.destroy(); });
    return { next: () => new Promise((resolve, reject) => { waiting.push({ resolve, reject }); settle(); }), detach: () => socket.removeListener('data', onData) };
}

/**
 * Sends one message. Resolves with { accepted, response, encrypted }, or
 * rejects with an SmtpError naming the stage that failed.
 */
async function send({ host, port, secure = false, user = null, pass = null, from, fromName = null, to, subject, text, name = os.hostname(), timeoutMs = 15000, requireTls, tlsOptions = {} }) {
    if (!host) throw new SmtpError('No mail server configured', { stage: 'validate' });
    const message = compose({ from, fromName, to, subject, text });
    const sender = address(from, 'from'); const recipient = address(to, 'to');
    const mustEncrypt = requireTls === undefined ? Boolean(user) && !LOOPBACK.test(host) : Boolean(requireTls);
    const tlsSettings = { servername: net.isIP(host) ? undefined : host, ...tlsOptions };
    let socket = secure ? tls.connect({ host, port: port || 465, ...tlsSettings }) : net.connect({ host, port: port || 587 });
    socket.setTimeout(timeoutMs);
    let reader = replies(socket);
    let encrypted = Boolean(secure);
    const expect = async (codes, stage) => {
        const reply = await reader.next();
        if (![].concat(codes).includes(reply.code)) throw new SmtpError(`Mail server refused at ${stage}: ${reply.code} ${reply.lines.join(' ').slice(0, 200)}`, { code: reply.code, stage });
        return reply;
    };
    const command = async (line, codes, stage) => { socket.write(`${line}\r\n`); return expect(codes, stage); };
    try {
        await expect(220, 'greeting');
        let hello = await command(`EHLO ${oneLine(name) || 'localhost'}`, 250, 'EHLO');
        const offers = (reply, word) => reply.lines.some((l) => l.toUpperCase().split(' ')[0] === word);
        if (!encrypted && offers(hello, 'STARTTLS')) {
            await command('STARTTLS', 220, 'STARTTLS');
            reader.detach(); socket.removeAllListeners('timeout');
            const plain = socket;
            socket = await new Promise((resolve, reject) => { const upgraded = tls.connect({ socket: plain, ...tlsSettings }, () => resolve(upgraded)); upgraded.once('error', (error) => reject(new SmtpError(`TLS failed: ${error.message}`, { stage: 'STARTTLS' }))); });
            socket.setTimeout(timeoutMs);
            reader = replies(socket);
            encrypted = true;
            hello = await command(`EHLO ${oneLine(name) || 'localhost'}`, 250, 'EHLO');
        }
        if (mustEncrypt && !encrypted) throw new SmtpError('The mail server does not offer encryption; the password was not sent', { stage: 'STARTTLS' });
        if (user) {
            const methods = (hello.lines.find((l) => /^AUTH\b/i.test(l)) || '').toUpperCase();
            if (methods.includes('PLAIN') || !methods.includes('LOGIN')) await command(`AUTH PLAIN ${Buffer.from(`\0${user}\0${pass || ''}`).toString('base64')}`, 235, 'sign-in');
            else { await command('AUTH LOGIN', 334, 'sign-in'); await command(Buffer.from(String(user)).toString('base64'), 334, 'sign-in'); await command(Buffer.from(String(pass || '')).toString('base64'), 235, 'sign-in'); }
        }
        await command(`MAIL FROM:<${sender}>`, 250, 'sender');
        await command(`RCPT TO:<${recipient}>`, [250, 251], 'recipient');
        await command('DATA', 354, 'DATA');
        const accepted = await command(`${message}\r\n.`, 250, 'message');
        socket.write('QUIT\r\n');
        return { accepted: true, response: accepted.lines.join(' ').slice(0, 200), encrypted };
    } finally {
        socket.end(); socket.destroy();
    }
}

module.exports = { send, compose, SmtpError };
