/**
 * Pure-Node ZIP writer/reader (programme item 346: document packages).
 * Writes local headers, a central directory and the end-of-central-directory
 * record with CRC-32 and either STORE (0) or DEFLATE (8). UTF-8 names use
 * general-purpose bit 11. `listZip` reads the central directory back so
 * tests (and the realm, if it wants to) can inspect a package.
 */
'use strict';

const zlib = require('zlib');

const CRC_TABLE = (() => { const t = new Int32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c; } return t; })();
function crc32(buf) { let c = -1; for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8); return (c ^ -1) >>> 0; }

function dosDateTime(date) {
    const d = date instanceof Date ? date : new Date(date || Date.now());
    const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
    const day = ((Math.max(1980, d.getFullYear()) - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
    return { time, day };
}

/** entries: [{ name, data: Buffer|string, mtime?, compress? }] */
function buildZip(entries, { compress = true, comment = '' } = {}) {
    const locals = []; const centrals = []; let offset = 0;
    for (const entry of entries) {
        const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data ?? ''), 'utf8');
        const name = Buffer.from(String(entry.name).replace(/^\/+/, ''), 'utf8');
        const useDeflate = (entry.compress ?? compress) && data.length > 0;
        const payload = useDeflate ? zlib.deflateRawSync(data) : data; const method = useDeflate ? 8 : 0;
        const crc = crc32(data); const { time, day } = dosDateTime(entry.mtime);
        const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6); local.writeUInt16LE(method, 8); local.writeUInt16LE(time, 10); local.writeUInt16LE(day, 12);
        local.writeUInt32LE(crc, 14); local.writeUInt32LE(payload.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(name.length, 26); local.writeUInt16LE(0, 28);
        const central = Buffer.alloc(46); central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(0x0800, 8); central.writeUInt16LE(method, 10); central.writeUInt16LE(time, 12); central.writeUInt16LE(day, 14);
        central.writeUInt32LE(crc, 16); central.writeUInt32LE(payload.length, 20); central.writeUInt32LE(data.length, 24); central.writeUInt16LE(name.length, 28); central.writeUInt16LE(0, 30); central.writeUInt16LE(0, 32); central.writeUInt16LE(0, 34); central.writeUInt16LE(0, 36); central.writeUInt32LE(0, 38); central.writeUInt32LE(offset, 42);
        locals.push(local, name, payload); centrals.push(central, name);
        offset += local.length + name.length + payload.length;
    }
    const centralStart = offset; const centralBuf = Buffer.concat(centrals); const commentBuf = Buffer.from(comment, 'utf8');
    const eocd = Buffer.alloc(22); eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(0, 4); eocd.writeUInt16LE(0, 6); eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10); eocd.writeUInt32LE(centralBuf.length, 12); eocd.writeUInt32LE(centralStart, 16); eocd.writeUInt16LE(commentBuf.length, 20);
    return Buffer.concat([...locals, centralBuf, eocd, commentBuf]);
}

/** Reads the central directory and inflates each entry: [{ name, size, crc, method, data }]. */
function listZip(buffer) {
    let eocd = -1; for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 65557); i--) if (buffer.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
    if (eocd < 0) throw new Error('not a zip file (no end-of-central-directory record)');
    const count = buffer.readUInt16LE(eocd + 10); let pos = buffer.readUInt32LE(eocd + 16); const out = [];
    for (let i = 0; i < count; i++) {
        if (buffer.readUInt32LE(pos) !== 0x02014b50) throw new Error('corrupt central directory');
        const method = buffer.readUInt16LE(pos + 10); const crc = buffer.readUInt32LE(pos + 16); const csize = buffer.readUInt32LE(pos + 20); const size = buffer.readUInt32LE(pos + 24);
        const nameLen = buffer.readUInt16LE(pos + 28); const extraLen = buffer.readUInt16LE(pos + 30); const commentLen = buffer.readUInt16LE(pos + 32); const localOffset = buffer.readUInt32LE(pos + 42);
        const name = buffer.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
        const lNameLen = buffer.readUInt16LE(localOffset + 26); const lExtraLen = buffer.readUInt16LE(localOffset + 28); const dataStart = localOffset + 30 + lNameLen + lExtraLen;
        const payload = buffer.subarray(dataStart, dataStart + csize); const data = method === 8 ? zlib.inflateRawSync(payload) : Buffer.from(payload);
        out.push({ name, size, crc, method, data, crcOk: crc32(data) === crc });
        pos += 46 + nameLen + extraLen + commentLen;
    }
    return out;
}

module.exports = { buildZip, listZip, crc32 };
