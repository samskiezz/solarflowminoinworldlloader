/**
 * Streaming multipart/form-data parser (RFC 7578) with no dependencies.
 *
 * The parser is a Writable: pipe a request into it and it emits a `part`
 * event for every field or file with `{ name, filename, contentType,
 * headers, stream }` where `stream` is a Readable that receives the part's
 * bytes as they arrive. Bytes are never buffered beyond one chunk plus the
 * boundary tail, so a 50 MB upload costs 50 MB of disk/hash work, not RAM.
 *
 * `parseMultipart(req, options)` is the convenience wrapper used by the
 * routes: it collects fields and files (hashing each file with SHA-256 as
 * it streams) and enforces per-file and total size limits.
 */
'use strict';

const { Writable, PassThrough } = require('stream');
const crypto = require('crypto');

const MAX_HEADER_BYTES = 16 * 1024;

function parseContentDisposition(value) {
    const out = {};
    for (const piece of String(value || '').split(';').slice(1)) {
        const idx = piece.indexOf('=');
        if (idx < 0) continue;
        const key = piece.slice(0, idx).trim().toLowerCase();
        let val = piece.slice(idx + 1).trim();
        if (val.startsWith('"') && val.endsWith('"')) val = val.slice(1, -1);
        // RFC 2231 style filename*=UTF-8''name
        if (key === 'filename*') {
            const m = val.match(/^([^']*)'[^']*'(.*)$/);
            if (m) { try { out.filename = decodeURIComponent(m[2]); } catch { out.filename = m[2]; } continue; }
        }
        out[key] = val.replace(/\\"/g, '"');
    }
    return out;
}

function boundaryFromContentType(contentType) {
    const m = /multipart\/form-data\s*;.*boundary=(?:"([^"]+)"|([^;]+))/i.exec(String(contentType || ''));
    if (!m) return null;
    return (m[1] || m[2]).trim();
}

class MultipartParser extends Writable {
    constructor({ boundary }) {
        super();
        if (!boundary) throw new Error('multipart boundary required');
        this.delimiter = Buffer.from(`--${boundary}`);
        this.partDelimiter = Buffer.from(`\r\n--${boundary}`);
        this.buffer = Buffer.alloc(0);
        this.state = 'preamble';
        this.part = null;
        this.partCount = 0;
        this.finished = false;
    }

    _write(chunk, _enc, callback) {
        this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
        try {
            this.consume();
            callback();
        } catch (error) {
            callback(error);
        }
    }

    _final(callback) {
        if (this.part) { this.part.stream.end(); this.part = null; }
        if (!this.finished && this.state !== 'done') return callback(new Error('multipart body ended before the closing boundary'));
        callback();
    }

    /** Runs the state machine over whatever is buffered. */
    consume() {
        for (;;) {
            if (this.state === 'preamble') {
                const idx = this.buffer.indexOf(this.delimiter);
                if (idx < 0) { this.buffer = this.buffer.subarray(Math.max(0, this.buffer.length - this.delimiter.length)); return; }
                this.buffer = this.buffer.subarray(idx + this.delimiter.length);
                this.state = 'afterDelimiter';
            }
            if (this.state === 'afterDelimiter') {
                if (this.buffer.length < 2) return;
                if (this.buffer[0] === 0x2d && this.buffer[1] === 0x2d) { this.state = 'done'; this.finished = true; this.buffer = Buffer.alloc(0); return; }
                if (this.buffer[0] === 0x0d && this.buffer[1] === 0x0a) { this.buffer = this.buffer.subarray(2); this.state = 'headers'; }
                else throw new Error('malformed multipart delimiter');
            }
            if (this.state === 'headers') {
                const end = this.buffer.indexOf('\r\n\r\n');
                if (end < 0) { if (this.buffer.length > MAX_HEADER_BYTES) throw new Error('multipart part headers too large'); return; }
                this.startPart(this.buffer.subarray(0, end).toString('utf8'));
                this.buffer = this.buffer.subarray(end + 4);
                this.state = 'body';
            }
            if (this.state === 'body') {
                const idx = this.buffer.indexOf(this.partDelimiter);
                if (idx >= 0) {
                    if (idx > 0) this.part.stream.write(this.buffer.subarray(0, idx));
                    this.part.stream.end();
                    this.part = null;
                    this.buffer = this.buffer.subarray(idx + this.partDelimiter.length);
                    this.state = 'afterDelimiter';
                    continue;
                }
                // Keep enough tail to detect a delimiter split across chunks.
                const safe = this.buffer.length - (this.partDelimiter.length - 1);
                if (safe > 0) { this.part.stream.write(this.buffer.subarray(0, safe)); this.buffer = this.buffer.subarray(safe); }
                return;
            }
            if (this.state === 'done') { this.buffer = Buffer.alloc(0); return; }
        }
    }

    startPart(rawHeaders) {
        const headers = {};
        for (const line of rawHeaders.split('\r\n')) {
            const idx = line.indexOf(':');
            if (idx > 0) headers[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
        }
        const disposition = parseContentDisposition(headers['content-disposition']);
        const stream = new PassThrough();
        this.part = { index: this.partCount++, name: disposition.name || '', filename: disposition.filename, contentType: headers['content-type'] || (disposition.filename ? 'application/octet-stream' : 'text/plain'), headers, stream };
        this.emit('part', this.part);
    }
}

/**
 * Collects a multipart request into `{ fields, files }`. Each file is
 * `{ field, filename, contentType, size, sha256, data }`. Limits: `maxFileBytes`
 * per file and `maxTotalBytes` overall; exceeding either rejects with a
 * 413-style error (`error.status = 413`).
 */
function parseMultipart(req, { maxFileBytes = 50 * 1024 * 1024, maxTotalBytes = 200 * 1024 * 1024, maxFiles = 100 } = {}) {
    return new Promise((resolve, reject) => {
        const boundary = boundaryFromContentType(req.headers['content-type']);
        if (!boundary) { const e = new Error('content-type must be multipart/form-data with a boundary'); e.status = 400; return reject(e); }
        const parser = new MultipartParser({ boundary });
        const fields = {}; const files = []; let total = 0; let failed = null;
        const fail = (message, status) => { if (failed) return; failed = Object.assign(new Error(message), { status }); req.unpipe(parser); parser.destroy(); reject(failed); };
        parser.on('part', (part) => {
            const chunks = []; let size = 0;
            const hash = part.filename !== undefined ? crypto.createHash('sha256') : null;
            part.stream.on('data', (chunk) => {
                size += chunk.length; total += chunk.length;
                if (hash && size > maxFileBytes) return fail(`file ${part.filename} exceeds ${maxFileBytes} bytes`, 413);
                if (total > maxTotalBytes) return fail(`upload exceeds ${maxTotalBytes} bytes`, 413);
                if (hash) hash.update(chunk);
                chunks.push(chunk);
            });
            part.stream.on('end', () => {
                if (failed) return;
                if (hash) {
                    if (files.length >= maxFiles) return fail(`more than ${maxFiles} files`, 413);
                    files.push({ field: part.name, filename: part.filename, contentType: part.contentType, size, sha256: hash.digest('hex'), data: Buffer.concat(chunks) });
                } else {
                    const value = Buffer.concat(chunks).toString('utf8');
                    if (fields[part.name] === undefined) fields[part.name] = value;
                    else fields[part.name] = [].concat(fields[part.name], value);
                }
            });
        });
        parser.on('error', (error) => fail(error.message, 400));
        parser.on('finish', () => { if (!failed) resolve({ fields, files }); });
        req.on('error', (error) => fail(error.message, 400));
        req.pipe(parser);
    });
}

module.exports = { MultipartParser, parseMultipart, boundaryFromContentType, parseContentDisposition };
