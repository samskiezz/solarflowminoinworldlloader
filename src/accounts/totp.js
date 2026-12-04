/**
 * HOTP (RFC 4226) and TOTP (RFC 6238): base32 secrets, SHA-1/256/512,
 * configurable digits and step, otpauth:// provisioning URIs and a drift
 * window for verification. Pure functions; the MFA service wraps them.
 */
'use strict';

const crypto = require('crypto');

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32Encode(buffer) {
    let bits = 0; let value = 0; let out = '';
    for (const byte of buffer) {
        value = (value << 8) | byte; bits += 8;
        while (bits >= 5) { out += BASE32[(value >>> (bits - 5)) & 31]; bits -= 5; }
    }
    if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
    return out;
}

function base32Decode(text) {
    const clean = String(text).toUpperCase().replace(/=+$/, '').replace(/[\s-]/g, '');
    let bits = 0; let value = 0; const out = [];
    for (const ch of clean) {
        const idx = BASE32.indexOf(ch);
        if (idx === -1) throw new Error(`Invalid base32 character ${ch}`);
        value = (value << 5) | idx; bits += 5;
        if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
    }
    return Buffer.from(out);
}

function hotp(secret, counter, { algorithm = 'sha1', digits = 6 } = {}) {
    const key = Buffer.isBuffer(secret) ? secret : base32Decode(secret);
    const msg = Buffer.alloc(8);
    msg.writeBigUInt64BE(BigInt(counter));
    const mac = crypto.createHmac(algorithm, key).update(msg).digest();
    const offset = mac[mac.length - 1] & 0x0f;
    const code = ((mac[offset] & 0x7f) << 24) | ((mac[offset + 1] & 0xff) << 16) | ((mac[offset + 2] & 0xff) << 8) | (mac[offset + 3] & 0xff);
    return String(code % 10 ** digits).padStart(digits, '0');
}

function totp(secret, { time = Date.now(), step = 30, algorithm = 'sha1', digits = 6, t0 = 0 } = {}) {
    const counter = Math.floor((Math.floor(time / 1000) - t0) / step);
    return hotp(secret, counter, { algorithm, digits });
}

/** Returns the step delta (0 = current, -1 = previous ...) that matched, or null. Constant-time per candidate. */
function verifyTotp(secret, code, { time = Date.now(), step = 30, algorithm = 'sha1', digits = 6, window = 1 } = {}) {
    const given = String(code || '').replace(/\s+/g, '');
    if (!/^\d+$/.test(given) || given.length !== digits) return null;
    const current = Math.floor(Math.floor(time / 1000) / step);
    let matched = null;
    for (let delta = -window; delta <= window; delta++) {
        const candidate = hotp(secret, current + delta, { algorithm, digits });
        if (crypto.timingSafeEqual(Buffer.from(candidate), Buffer.from(given)) && matched === null) matched = delta;
    }
    return matched === null ? null : { delta: matched, counter: current + matched };
}

function generateSecret(bytes = 20) { return base32Encode(crypto.randomBytes(bytes)); }

function otpauthUri({ secret, label, issuer, algorithm = 'sha1', digits = 6, period = 30 }) {
    const enc = encodeURIComponent;
    return `otpauth://totp/${enc(issuer)}:${enc(label)}?secret=${secret}&issuer=${enc(issuer)}&algorithm=${algorithm.toUpperCase()}&digits=${digits}&period=${period}`;
}

module.exports = { base32Encode, base32Decode, hotp, totp, verifyTotp, generateSecret, otpauthUri };
