/**
 * Minimal CBOR (RFC 8949) codec: enough for WebAuthn attestation objects and
 * COSE keys (unsigned/negative integers, byte and text strings, arrays, maps,
 * booleans and null). Integer map keys stay numeric so COSE lookups work.
 */
'use strict';

function decode(buffer, { allowTrailing = false } = {}) {
    const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
    let offset = 0;
    const need = (n) => { if (offset + n > buf.length) throw new Error('CBOR: unexpected end of data'); };
    const readLength = (info) => {
        if (info < 24) return info;
        if (info === 24) { need(1); return buf[offset++]; }
        if (info === 25) { need(2); const v = buf.readUInt16BE(offset); offset += 2; return v; }
        if (info === 26) { need(4); const v = buf.readUInt32BE(offset); offset += 4; return v; }
        if (info === 27) { need(8); const v = buf.readBigUInt64BE(offset); offset += 8; if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('CBOR: integer too large'); return Number(v); }
        throw new Error('CBOR: indefinite lengths are not supported');
    };
    const item = () => {
        need(1);
        const initial = buf[offset++];
        const major = initial >> 5; const info = initial & 0x1f;
        switch (major) {
            case 0: return readLength(info);
            case 1: return -1 - readLength(info);
            case 2: { const n = readLength(info); need(n); const v = buf.subarray(offset, offset + n); offset += n; return Buffer.from(v); }
            case 3: { const n = readLength(info); need(n); const v = buf.toString('utf8', offset, offset + n); offset += n; return v; }
            case 4: { const n = readLength(info); const out = []; for (let i = 0; i < n; i++) out.push(item()); return out; }
            case 5: { const n = readLength(info); const out = new Map(); for (let i = 0; i < n; i++) { const k = item(); out.set(k, item()); } return out; }
            case 6: { readLength(info); return item(); } // tags are ignored
            case 7:
                if (info === 20) return false;
                if (info === 21) return true;
                if (info === 22) return null;
                if (info === 23) return undefined;
                if (info === 26) { need(4); const v = buf.readFloatBE(offset); offset += 4; return v; }
                if (info === 27) { need(8); const v = buf.readDoubleBE(offset); offset += 8; return v; }
                throw new Error(`CBOR: unsupported simple value ${info}`);
            default: throw new Error(`CBOR: unsupported major type ${major}`);
        }
    };
    const value = item();
    if (!allowTrailing && offset !== buf.length) throw new Error('CBOR: trailing bytes');
    return allowTrailing ? { value, bytesRead: offset } : value;
}

function encodeHead(major, length) {
    if (length < 24) return Buffer.from([(major << 5) | length]);
    if (length < 0x100) return Buffer.from([(major << 5) | 24, length]);
    if (length < 0x10000) { const b = Buffer.alloc(3); b[0] = (major << 5) | 25; b.writeUInt16BE(length, 1); return b; }
    const b = Buffer.alloc(5); b[0] = (major << 5) | 26; b.writeUInt32BE(length, 1); return b;
}

/** Encodes plain objects (string keys), Maps (any keys), arrays, Buffers, integers, booleans and null. */
function encode(value) {
    if (value === null) return Buffer.from([0xf6]);
    if (value === true) return Buffer.from([0xf5]);
    if (value === false) return Buffer.from([0xf4]);
    if (typeof value === 'number') {
        if (!Number.isInteger(value)) throw new Error('CBOR: only integers are encoded');
        return value >= 0 ? encodeHead(0, value) : encodeHead(1, -1 - value);
    }
    if (typeof value === 'string') { const b = Buffer.from(value, 'utf8'); return Buffer.concat([encodeHead(3, b.length), b]); }
    if (Buffer.isBuffer(value)) return Buffer.concat([encodeHead(2, value.length), value]);
    if (Array.isArray(value)) return Buffer.concat([encodeHead(4, value.length), ...value.map(encode)]);
    const entries = value instanceof Map ? [...value.entries()] : Object.entries(value);
    return Buffer.concat([encodeHead(5, entries.length), ...entries.flatMap(([k, v]) => [encode(k), encode(v)])]);
}

module.exports = { decode, encode };
