/**
 * Upload type verification (885) and archive safety (886).
 *
 * A file is what its bytes say, not what its name or Content-Type claim:
 * `detectType()` reads magic numbers and `verifyUpload()` cross-checks the
 * detection against the declared type, the extension, the allowed list
 * and a few polyglot tricks (script tags inside "images", double
 * extensions, executables). The zip inspector is a pure-Node central
 * directory parser: it reads the end-of-central-directory record and every
 * entry header without inflating anything, then flags path traversal,
 * absolute paths, symlinks, nested archives and compression ratios that
 * look like a zip bomb. `buildZip()` writes small archives (stored or
 * deflated) so exports and tests do not need a dependency.
 */
'use strict';

const zlib = require('zlib');
const path = require('path');

const SIGNATURES = [
    { type: 'image/png', ext: ['png'], bytes: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] },
    { type: 'image/jpeg', ext: ['jpg', 'jpeg'], bytes: [0xff, 0xd8, 0xff] },
    { type: 'image/gif', ext: ['gif'], bytes: [0x47, 0x49, 0x46, 0x38] },
    { type: 'image/webp', ext: ['webp'], bytes: [0x52, 0x49, 0x46, 0x46], at: 0, also: { offset: 8, bytes: [0x57, 0x45, 0x42, 0x50] } },
    { type: 'image/bmp', ext: ['bmp'], bytes: [0x42, 0x4d] },
    { type: 'image/tiff', ext: ['tif', 'tiff'], bytes: [0x49, 0x49, 0x2a, 0x00] },
    { type: 'image/tiff', ext: ['tif', 'tiff'], bytes: [0x4d, 0x4d, 0x00, 0x2a] },
    { type: 'application/pdf', ext: ['pdf'], bytes: [0x25, 0x50, 0x44, 0x46, 0x2d] },
    { type: 'application/zip', ext: ['zip', 'docx', 'xlsx', 'pptx'], bytes: [0x50, 0x4b, 0x03, 0x04] },
    { type: 'application/zip', ext: ['zip'], bytes: [0x50, 0x4b, 0x05, 0x06] }, // empty archive
    { type: 'application/gzip', ext: ['gz', 'tgz'], bytes: [0x1f, 0x8b] },
    { type: 'application/x-7z-compressed', ext: ['7z'], bytes: [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c] },
    { type: 'application/x-rar-compressed', ext: ['rar'], bytes: [0x52, 0x61, 0x72, 0x21, 0x1a, 0x07] },
    { type: 'video/mp4', ext: ['mp4', 'm4v', 'mov'], bytes: [0x66, 0x74, 0x79, 0x70], at: 4 },
    { type: 'application/x-msdownload', ext: ['exe', 'dll'], bytes: [0x4d, 0x5a], executable: true },
    { type: 'application/x-elf', ext: ['elf', 'bin'], bytes: [0x7f, 0x45, 0x4c, 0x46], executable: true },
    { type: 'application/x-mach-binary', ext: [], bytes: [0xcf, 0xfa, 0xed, 0xfe], executable: true },
    { type: 'application/java-archive', ext: ['class'], bytes: [0xca, 0xfe, 0xba, 0xbe], executable: true }
];

const DANGEROUS_EXT = new Set(['exe', 'dll', 'bat', 'cmd', 'com', 'scr', 'pif', 'msi', 'ps1', 'sh', 'js', 'jar', 'vbs', 'hta', 'php', 'cgi']);

function startsWith(buf, bytes, at = 0) {
    if (buf.length < at + bytes.length) return false;
    for (let i = 0; i < bytes.length; i++) if (buf[at + i] !== bytes[i]) return false;
    return true;
}

/** Detects the real type from the leading bytes; text types by content. */
function detectType(buffer) {
    const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
    for (const sig of SIGNATURES) {
        if (startsWith(buf, sig.bytes, sig.at || 0) && (!sig.also || startsWith(buf, sig.also.bytes, sig.also.offset))) {
            return { type: sig.type, ext: sig.ext, executable: Boolean(sig.executable), confidence: 'magic' };
        }
    }
    const head = buf.subarray(0, 512);
    if (head.includes(0)) return { type: 'application/octet-stream', ext: [], executable: false, confidence: 'binary' };
    const text = head.toString('utf8').replace(/^\u{FEFF}/u, '').trimStart();
    if (/^<\?xml[^>]*>\s*<svg|^<svg\b/i.test(text)) return { type: 'image/svg+xml', ext: ['svg'], executable: false, confidence: 'content', active: true };
    if (/^<!doctype html|^<html\b/i.test(text)) return { type: 'text/html', ext: ['html', 'htm'], executable: false, confidence: 'content', active: true };
    if (/^<\?xml/i.test(text)) return { type: 'application/xml', ext: ['xml'], executable: false, confidence: 'content' };
    if (/^[[{]/.test(text)) { try { JSON.parse(buf.toString('utf8')); return { type: 'application/json', ext: ['json'], executable: false, confidence: 'content' }; } catch { /* not json */ } }
    if (/^(?:[^\n,]*,){1,}[^\n]*\n/.test(text) || (/,/.test(text) && !/[<>{}]/.test(text))) return { type: 'text/csv', ext: ['csv', 'txt'], executable: false, confidence: 'content' };
    return { type: 'text/plain', ext: ['txt', 'md', 'csv', 'log'], executable: false, confidence: 'content' };
}

const POLYGLOT = /<script\b|<\?php|<%[=@]|javascript:|onload\s*=|onerror\s*=/i;

/**
 * @param {{buffer:Buffer, filename?:string, declaredType?:string, allowedTypes?:string[], maxBytes?:number}} input
 */
function verifyUpload(input) {
    const buffer = Buffer.isBuffer(input.buffer) ? input.buffer : Buffer.from(input.buffer || '');
    const reasons = [];
    const filename = path.basename(String(input.filename || ''));
    const parts = filename.toLowerCase().split('.');
    const ext = parts.length > 1 ? parts.pop() : '';
    const detected = buffer.length ? detectType(buffer) : { type: null, ext: [], executable: false, confidence: 'empty' };
    if (!buffer.length) reasons.push('empty_file');
    if (input.maxBytes && buffer.length > input.maxBytes) reasons.push('too_large');
    if (detected.executable) reasons.push('executable_content');
    if (ext && DANGEROUS_EXT.has(ext)) reasons.push('dangerous_extension');
    // "report.pdf.exe" and "shell.php.jpg": a second extension that is dangerous anywhere in the name.
    if (parts.length > 1 && [...parts, ext].some((p) => DANGEROUS_EXT.has(p))) reasons.push('double_extension');
    if (ext && detected.type && detected.ext.length && !detected.ext.includes(ext)) reasons.push('extension_mismatch');
    if (input.declaredType && detected.type && normaliseType(input.declaredType) !== detected.type) reasons.push('declared_type_mismatch');
    if (input.allowedTypes && input.allowedTypes.length && detected.type && !input.allowedTypes.map(normaliseType).includes(detected.type)) reasons.push('type_not_allowed');
    if (/^image\//.test(detected.type || '') && !detected.active && POLYGLOT.test(buffer.subarray(0, 64 * 1024).toString('latin1'))) reasons.push('polyglot_script');
    if (detected.active && !(input.allowActive)) reasons.push('active_content');
    return { ok: reasons.length === 0, detected: detected.type, declared: input.declaredType || null, extension: ext || null, size: buffer.length, reasons };
}

function normaliseType(t) {
    const s = String(t || '').toLowerCase().split(';')[0].trim();
    const alias = { 'image/jpg': 'image/jpeg', 'application/x-zip-compressed': 'application/zip', 'application/x-pdf': 'application/pdf', 'text/xml': 'application/xml',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'application/zip', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'application/zip' };
    return alias[s] || s;
}

/** Express middleware for raw uploads: expects `req.body` as a Buffer (express.raw). */
function uploadVerifier(options = {}) {
    return (req, res, next) => {
        const result = verifyUpload({ buffer: req.body, filename: req.headers['x-filename'] || req.query.filename, declaredType: req.headers['content-type'], allowedTypes: options.allowedTypes, maxBytes: options.maxBytes });
        req.upload = result;
        if (!result.ok) return res.status(415).json({ error: 'upload_rejected', ...result });
        return next();
    };
}

// ---------------------------------------------------------------------- zip

const EOCD = 0x06054b50;
const CEN = 0x02014b50;
const LOC = 0x04034b50;

/** Parses the central directory without inflating anything. */
function parseCentralDirectory(buffer) {
    const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
    const minEocd = 22;
    if (buf.length < minEocd) throw new Error('Not a zip archive (too short)');
    let eocd = -1;
    for (let i = buf.length - minEocd; i >= Math.max(0, buf.length - minEocd - 65535); i--) {
        if (buf.readUInt32LE(i) === EOCD) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('Not a zip archive (no end of central directory)');
    const entriesCount = buf.readUInt16LE(eocd + 10);
    const cdSize = buf.readUInt32LE(eocd + 12);
    const cdOffset = buf.readUInt32LE(eocd + 16);
    if (entriesCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) throw new Error('ZIP64 archives are not supported');
    if (cdOffset + cdSize > buf.length) throw new Error('Central directory extends past the end of the archive');
    const entries = [];
    let p = cdOffset;
    for (let i = 0; i < entriesCount; i++) {
        if (p + 46 > buf.length || buf.readUInt32LE(p) !== CEN) throw new Error(`Corrupt central directory entry ${i}`);
        const method = buf.readUInt16LE(p + 10);
        const crc32 = buf.readUInt32LE(p + 16);
        const compressedSize = buf.readUInt32LE(p + 20);
        const uncompressedSize = buf.readUInt32LE(p + 24);
        const nameLen = buf.readUInt16LE(p + 28);
        const extraLen = buf.readUInt16LE(p + 30);
        const commentLen = buf.readUInt16LE(p + 32);
        const externalAttrs = buf.readUInt32LE(p + 38);
        const localOffset = buf.readUInt32LE(p + 42);
        const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8');
        const unixMode = externalAttrs >>> 16;
        entries.push({
            name, method, crc32, compressedSize, uncompressedSize, localOffset,
            isDirectory: name.endsWith('/') || (unixMode & 0o170000) === 0o040000,
            isSymlink: (unixMode & 0o170000) === 0o120000,
            encrypted: Boolean(buf.readUInt16LE(p + 8) & 1)
        });
        p += 46 + nameLen + extraLen + commentLen;
    }
    return { entries, count: entriesCount, centralDirectoryOffset: cdOffset, comment: buf.subarray(eocd + 22, eocd + 22 + buf.readUInt16LE(eocd + 20)).toString('utf8') };
}

const ARCHIVE_EXT = /\.(zip|jar|war|7z|rar|gz|tgz|tar|bz2|xz)$/i;

function unsafePath(name) {
    if (/^[a-zA-Z]:[\\/]/.test(name) || name.startsWith('/') || name.startsWith('\\')) return 'absolute_path';
    const parts = name.split(/[\\/]+/);
    if (parts.includes('..')) return 'path_traversal';
    if (name.includes('\0')) return 'null_byte';
    return null;
}

/**
 * @param {Buffer} buffer
 * @param {{maxEntries?:number, maxTotalUncompressed?:number, maxEntryUncompressed?:number, maxRatio?:number, allowNested?:boolean}} limits
 */
function checkZipSafety(buffer, limits = {}) {
    const maxEntries = limits.maxEntries || 10000;
    const maxTotal = limits.maxTotalUncompressed || 512 * 1024 * 1024;
    const maxEntry = limits.maxEntryUncompressed || 256 * 1024 * 1024;
    const maxRatio = limits.maxRatio || 100;
    let parsed;
    try { parsed = parseCentralDirectory(buffer); }
    catch (error) { return { ok: false, issues: [{ entry: null, issue: 'unparseable', detail: error.message }], entries: 0 }; }
    const issues = [];
    let totalCompressed = 0;
    let totalUncompressed = 0;
    for (const e of parsed.entries) {
        const bad = unsafePath(e.name);
        if (bad) issues.push({ entry: e.name, issue: bad });
        if (e.isSymlink) issues.push({ entry: e.name, issue: 'symlink' });
        if (e.encrypted) issues.push({ entry: e.name, issue: 'encrypted_entry' });
        if (!limits.allowNested && ARCHIVE_EXT.test(e.name)) issues.push({ entry: e.name, issue: 'nested_archive' });
        if (e.uncompressedSize > maxEntry) issues.push({ entry: e.name, issue: 'entry_too_large', size: e.uncompressedSize });
        if (e.compressedSize > 0 && e.uncompressedSize / e.compressedSize > maxRatio) issues.push({ entry: e.name, issue: 'bomb_ratio', ratio: Math.round(e.uncompressedSize / e.compressedSize) });
        if (![0, 8].includes(e.method)) issues.push({ entry: e.name, issue: 'unsupported_method', method: e.method });
        totalCompressed += e.compressedSize;
        totalUncompressed += e.uncompressedSize;
    }
    if (parsed.entries.length > maxEntries) issues.push({ entry: null, issue: 'too_many_entries', count: parsed.entries.length });
    if (totalUncompressed > maxTotal) issues.push({ entry: null, issue: 'total_too_large', size: totalUncompressed });
    const ratio = totalCompressed > 0 ? totalUncompressed / totalCompressed : 1;
    if (totalCompressed > 0 && ratio > maxRatio) issues.push({ entry: null, issue: 'bomb_ratio', ratio: Math.round(ratio) });
    return { ok: issues.length === 0, entries: parsed.entries.length, totalCompressed, totalUncompressed, ratio: Math.round(ratio * 100) / 100, issues, names: parsed.entries.map((e) => e.name) };
}

/** Extracts one entry's bytes (after a safety check) using the local header. */
function readEntry(buffer, entry) {
    const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
    const p = entry.localOffset;
    if (buf.readUInt32LE(p) !== LOC) throw new Error('Corrupt local header');
    const nameLen = buf.readUInt16LE(p + 26);
    const extraLen = buf.readUInt16LE(p + 28);
    const start = p + 30 + nameLen + extraLen;
    const data = buf.subarray(start, start + entry.compressedSize);
    if (entry.method === 0) return Buffer.from(data);
    if (entry.method === 8) return zlib.inflateRawSync(data, { maxOutputLength: entry.uncompressedSize + 1 });
    throw new Error(`Unsupported compression method ${entry.method}`);
}

// CRC-32 (IEEE) for writing archives.
const CRC_TABLE = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(buf) { let c = 0xffffffff; for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }

/**
 * Builds a zip from [{ name, data, deflate?, unixMode?, declaredUncompressed? }].
 * `declaredUncompressed` lets tests forge bomb-like headers.
 */
function buildZip(files) {
    const locals = [];
    const centrals = [];
    let offset = 0;
    for (const f of files) {
        const data = Buffer.isBuffer(f.data) ? f.data : Buffer.from(String(f.data ?? ''), 'utf8');
        const deflate = f.deflate !== false;
        const payload = deflate ? zlib.deflateRawSync(data) : data;
        const name = Buffer.from(f.name, 'utf8');
        const crc = crc32(data);
        const uncompressed = f.declaredUncompressed ?? data.length;
        const local = Buffer.alloc(30);
        local.writeUInt32LE(LOC, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0, 6); local.writeUInt16LE(deflate ? 8 : 0, 8);
        local.writeUInt16LE(0, 10); local.writeUInt16LE(0x21, 12); local.writeUInt32LE(crc, 14); local.writeUInt32LE(payload.length, 18); local.writeUInt32LE(uncompressed, 22);
        local.writeUInt16LE(name.length, 26); local.writeUInt16LE(0, 28);
        const central = Buffer.alloc(46);
        central.writeUInt32LE(CEN, 0); central.writeUInt16LE(0x031e, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(0, 8); central.writeUInt16LE(deflate ? 8 : 0, 10);
        central.writeUInt16LE(0, 12); central.writeUInt16LE(0x21, 14); central.writeUInt32LE(crc, 16); central.writeUInt32LE(payload.length, 20); central.writeUInt32LE(uncompressed, 24);
        central.writeUInt16LE(name.length, 28); central.writeUInt16LE(0, 30); central.writeUInt16LE(0, 32); central.writeUInt16LE(0, 34); central.writeUInt16LE(0, 36);
        central.writeUInt32LE(((f.unixMode ?? 0o100644) << 16) >>> 0, 38); central.writeUInt32LE(offset, 42);
        locals.push(local, name, payload);
        centrals.push(central, name);
        offset += local.length + name.length + payload.length;
    }
    const cd = Buffer.concat(centrals);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(EOCD, 0); eocd.writeUInt16LE(0, 4); eocd.writeUInt16LE(0, 6); eocd.writeUInt16LE(files.length, 8); eocd.writeUInt16LE(files.length, 10);
    eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(offset, 16); eocd.writeUInt16LE(0, 20);
    return Buffer.concat([...locals, cd, eocd]);
}

module.exports = { detectType, verifyUpload, uploadVerifier, normaliseType, parseCentralDirectory, checkZipSafety, readEntry, buildZip, crc32, SIGNATURES, DANGEROUS_EXT };
