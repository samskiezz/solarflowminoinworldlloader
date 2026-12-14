/**
 * Photo evidence (programme items 341–344): JPEG EXIF parsing and
 * preservation, tamper indicators, capture-timestamp consistency and a
 * hash-chained custody history.
 *
 * The EXIF reader walks the JPEG segments to APP1 "Exif\0\0", reads the
 * TIFF header (byte order), IFD0, the Exif sub-IFD and the GPS IFD and
 * returns the tags that matter for evidence (camera, software, dates,
 * orientation, GPS). Originals are stored byte-for-byte (the store never
 * re-encodes), so preservation is proven by re-parsing the stored bytes.
 */
'use strict';

const crypto = require('crypto');
const { fail, newId } = require('./DocumentStore');

const TAGS = { 0x010f: 'Make', 0x0110: 'Model', 0x0112: 'Orientation', 0x0131: 'Software', 0x0132: 'DateTime', 0x013b: 'Artist', 0x8298: 'Copyright', 0x8769: 'ExifIFD', 0x8825: 'GPSIFD', 0x9003: 'DateTimeOriginal', 0x9004: 'DateTimeDigitized', 0x9291: 'SubSecTimeOriginal', 0xa420: 'ImageUniqueID', 0xa002: 'PixelXDimension', 0xa003: 'PixelYDimension', 0x0001: 'GPSLatitudeRef', 0x0002: 'GPSLatitude', 0x0003: 'GPSLongitudeRef', 0x0004: 'GPSLongitude', 0x0005: 'GPSAltitudeRef', 0x0006: 'GPSAltitude', 0x0007: 'GPSTimeStamp', 0x001d: 'GPSDateStamp' };
const TYPE_SIZE = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1, 9: 4, 10: 8 };
const EDITORS = ['photoshop', 'gimp', 'lightroom', 'snapseed', 'pixelmator', 'affinity', 'paint.net', 'picsart', 'facetune', 'canva', 'luminar', 'capture one'];

function readIfd(buf, tiff, offset, le, out, depth) {
    if (depth > 3 || offset + 2 > buf.length) return;
    const rd16 = (o) => (le ? buf.readUInt16LE(o) : buf.readUInt16BE(o)); const rd32 = (o) => (le ? buf.readUInt32LE(o) : buf.readUInt32BE(o));
    const count = rd16(tiff + offset); if (count > 500) return;
    for (let i = 0; i < count; i++) {
        const e = tiff + offset + 2 + i * 12; if (e + 12 > buf.length) return;
        const tag = rd16(e); const type = rd16(e + 2); const n = rd32(e + 4); const size = (TYPE_SIZE[type] || 1) * n;
        const valOff = size <= 4 ? e + 8 : tiff + rd32(e + 8); if (valOff + size > buf.length) continue;
        const name = TAGS[tag]; let value;
        if (type === 2) value = buf.subarray(valOff, valOff + n).toString('latin1').replace(/\0+$/, '');
        else if (type === 3) value = n === 1 ? rd16(valOff) : Array.from({ length: n }, (_, k) => rd16(valOff + 2 * k));
        else if (type === 4) value = n === 1 ? rd32(valOff) : Array.from({ length: n }, (_, k) => rd32(valOff + 4 * k));
        else if (type === 5) value = Array.from({ length: n }, (_, k) => { const num = rd32(valOff + 8 * k); const den = rd32(valOff + 8 * k + 4); return den ? num / den : 0; });
        else if (type === 1 || type === 7) value = n <= 8 ? Array.from(buf.subarray(valOff, valOff + n)) : `<${n} bytes>`;
        else continue;
        if (name === 'ExifIFD') readIfd(buf, tiff, value, le, out, depth + 1);
        else if (name === 'GPSIFD') readIfd(buf, tiff, value, le, out, depth + 1);
        else if (name) out[name] = value; else out.other = (out.other || 0) + 1;
    }
}

/** Parses EXIF from a JPEG buffer. Returns null for non-JPEGs; `{ present: false }` when a JPEG has no APP1 Exif. */
function parseExif(buffer) {
    if (!buffer || buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) return null;
    let pos = 2; const segments = []; let exif = null;
    while (pos + 4 <= buffer.length && buffer[pos] === 0xff) {
        const marker = buffer[pos + 1]; if (marker === 0xd9 || marker === 0xda) break;
        const len = buffer.readUInt16BE(pos + 2); segments.push({ marker, len });
        if (marker === 0xe1 && buffer.subarray(pos + 4, pos + 10).toString('latin1') === 'Exif\0\0' && !exif) {
            const tiff = pos + 10; const le = buffer.subarray(tiff, tiff + 2).toString('latin1') === 'II'; const ifd0 = le ? buffer.readUInt32LE(tiff + 4) : buffer.readUInt32BE(tiff + 4);
            exif = { present: true, byteOrder: le ? 'II' : 'MM', tags: {} }; readIfd(buffer, tiff, ifd0, le, exif.tags, 0);
            exif.raw = buffer.subarray(pos + 4, pos + 2 + len);
        }
        if (marker === 0xe1 && buffer.subarray(pos + 4, pos + 33).toString('latin1').startsWith('http://ns.adobe.com/xap/1.0/')) {
            const xmp = buffer.subarray(pos + 4, pos + 2 + len).toString('utf8'); const grab = (re) => (re.exec(xmp) || [])[1] || null;
            (exif = exif || { present: false, tags: {} }).xmp = { ModifyDate: grab(/xmp:ModifyDate(?:="|>)([^"<]+)/), CreateDate: grab(/xmp:CreateDate(?:="|>)([^"<]+)/), CreatorTool: grab(/xmp:CreatorTool(?:="|>)([^"<]+)/), historyCount: (xmp.match(/stEvt:action/g) || []).length };
        }
        pos += 2 + len;
    }
    const out = exif || { present: false, tags: {} }; out.segments = segments.map((s) => `APP${s.marker - 0xe0 >= 0 && s.marker - 0xe0 < 16 ? s.marker - 0xe0 : s.marker.toString(16)}`);
    const t = out.tags; if (t.GPSLatitude && t.GPSLongitude) out.gps = { lat: dms(t.GPSLatitude) * (t.GPSLatitudeRef === 'S' ? -1 : 1), lon: dms(t.GPSLongitude) * (t.GPSLongitudeRef === 'W' ? -1 : 1), altitude: t.GPSAltitude ? t.GPSAltitude[0] : null };
    out.captured = exifDate(t.DateTimeOriginal || t.DateTimeDigitized); out.modified = exifDate(t.DateTime);
    return out;
}
const dms = (v) => (Array.isArray(v) ? v[0] + (v[1] || 0) / 60 + (v[2] || 0) / 3600 : Number(v));
function exifDate(s) { const m = /^(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2}):(\d{2})/.exec(String(s || '')); return m ? `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}` : null; }

/** Heuristic tamper indicators (342): each has an id, severity and explanation; the score is informational. */
function tamperIndicators(buffer, exif, { uploadedAt, declaredCapturedAt } = {}) {
    const ind = []; const t = (exif && exif.tags) || {};
    const push = (id, severity, detail) => ind.push({ id, severity, detail });
    if (!exif) return { indicators: [{ id: 'not-jpeg', severity: 'info', detail: 'not a JPEG; EXIF indicators do not apply' }], score: 0 };
    if (!exif.present) push('no-exif', 'medium', 'JPEG carries no EXIF block: either stripped by an app/messaging platform or re-saved by an editor');
    const software = String(t.Software || (exif.xmp && exif.xmp.CreatorTool) || '').toLowerCase(); const editor = EDITORS.find((e) => software.includes(e));
    if (editor) push('editing-software', 'high', `Software tag names an image editor (${t.Software || exif.xmp.CreatorTool})`);
    if (exif.captured && exif.modified && exif.modified !== exif.captured) push('modified-after-capture', 'medium', `DateTime ${exif.modified} differs from DateTimeOriginal ${exif.captured}`);
    if (exif.xmp && exif.xmp.ModifyDate && exif.xmp.CreateDate && exif.xmp.ModifyDate !== exif.xmp.CreateDate) push('xmp-modified', 'medium', 'XMP ModifyDate differs from CreateDate');
    if (exif.xmp && exif.xmp.historyCount) push('xmp-history', 'high', `XMP edit history has ${exif.xmp.historyCount} event(s)`);
    if (exif.present && !t.Make && !t.Model) push('no-camera', 'low', 'EXIF present but no camera make/model (typical of generated or re-encoded images)');
    if (t.PixelXDimension && t.PixelYDimension) { const sof = sofDimensions(buffer); if (sof && (sof.width !== t.PixelXDimension || sof.height !== t.PixelYDimension)) push('dimension-mismatch', 'high', `EXIF says ${t.PixelXDimension}x${t.PixelYDimension} but the image is ${sof.width}x${sof.height} (resized or cropped)`); }
    if (exif.captured && uploadedAt && new Date(exif.captured) > new Date(uploadedAt)) push('capture-in-future', 'high', `capture time ${exif.captured} is after upload time ${uploadedAt}`);
    if (exif.captured && declaredCapturedAt && Math.abs(new Date(exif.captured) - new Date(declaredCapturedAt)) > 15 * 60 * 1000) push('declared-time-mismatch', 'medium', `declared capture ${declaredCapturedAt} is more than 15 minutes from EXIF ${exif.captured}`);
    const weights = { high: 3, medium: 2, low: 1, info: 0 }; const score = Math.min(10, ind.reduce((s, i) => s + weights[i.severity], 0));
    return { indicators: ind, score, verdict: score >= 5 ? 'suspicious' : score >= 2 ? 'review' : 'clean' };
}
function sofDimensions(buffer) {
    let pos = 2; while (pos + 9 < buffer.length && buffer[pos] === 0xff) { const m = buffer[pos + 1]; const len = buffer.readUInt16BE(pos + 2); if ((m >= 0xc0 && m <= 0xc3) || (m >= 0xc5 && m <= 0xc7) || (m >= 0xc9 && m <= 0xcb) || (m >= 0xcd && m <= 0xcf)) return { height: buffer.readUInt16BE(pos + 5), width: buffer.readUInt16BE(pos + 7) }; if (m === 0xda) break; pos += 2 + len; } return null;
}

class EvidenceService {
    constructor(store) { this.store = store; }
    chain(docId) { return this.store.collection('custody').filter((c) => c.docId === docId).sort((a, b) => a.seq - b.seq); }

    /** Registers a stored document as evidence: parses EXIF, records timestamps and opens the custody chain. */
    async register(docId, { by = 'system', declaredCapturedAt = null, device = null, location = null, note = '' } = {}) {
        const doc = this.store.get(docId); const data = await this.store.readBlob(docId);
        const exif = parseExif(data); const tamper = tamperIndicators(data, exif, { uploadedAt: doc.createdAt, declaredCapturedAt });
        const timestamps = { captured: exif && exif.captured ? exif.captured : null, capturedSource: exif && exif.captured ? 'exif' : declaredCapturedAt ? 'declared' : null, declared: declaredCapturedAt, uploaded: doc.createdAt, registered: this.store.now().toISOString() };
        if (!timestamps.captured && declaredCapturedAt) timestamps.captured = declaredCapturedAt;
        timestamps.consistent = !(exif && exif.captured && declaredCapturedAt) || Math.abs(new Date(exif.captured) - new Date(declaredCapturedAt)) <= 15 * 60 * 1000;
        doc.evidence = { exif: exif ? { present: exif.present, tags: exif.tags, gps: exif.gps || null, xmp: exif.xmp || null, segments: exif.segments, rawSha256: exif.raw ? crypto.createHash('sha256').update(exif.raw).digest('hex') : null } : null, tamper, timestamps, device, location, note };
        await this.record(docId, { action: 'captured', by: device || by, at: timestamps.captured || doc.createdAt, note: 'capture (from EXIF/declared time)', sha256: doc.sha256 }, false);
        await this.record(docId, { action: 'uploaded', by: doc.createdBy, at: doc.createdAt, sha256: doc.sha256 }, false);
        await this.record(docId, { action: 'registered', by, note, sha256: doc.sha256 });
        return doc.evidence;
    }

    /** Appends a custody event; each entry hashes the previous one so the history cannot be edited unnoticed. */
    async record(docId, { action, by = 'system', at, note = '', sha256, location = null }, save = true) {
        const doc = this.store.get(docId); const chain = this.chain(docId); const prev = chain[chain.length - 1];
        const entry = { id: newId('cus'), docId, seq: chain.length + 1, action, by, at: at || this.store.now().toISOString(), recordedAt: this.store.now().toISOString(), note, location, sha256: sha256 || doc.sha256, prevHash: prev ? prev.hash : null };
        entry.hash = crypto.createHash('sha256').update(JSON.stringify({ ...entry, hash: undefined })).digest('hex');
        this.store.collection('custody').push(entry); if (save) await this.store.save();
        return entry;
    }

    /** Verifies the chain links, the hash continuity and that the stored bytes still match. */
    async verifyChain(docId) {
        const chain = this.chain(docId); const problems = [];
        chain.forEach((e, i) => {
            const expected = crypto.createHash('sha256').update(JSON.stringify({ ...e, hash: undefined })).digest('hex');
            if (expected !== e.hash) problems.push({ seq: e.seq, code: 'entry-hash' });
            if (i > 0 && e.prevHash !== chain[i - 1].hash) problems.push({ seq: e.seq, code: 'broken-link' });
            if (i === 0 && e.prevHash !== null) problems.push({ seq: e.seq, code: 'bad-genesis' });
            if (i > 0 && new Date(e.recordedAt) < new Date(chain[i - 1].recordedAt)) problems.push({ seq: e.seq, code: 'out-of-order' });
        });
        const data = await this.store.readBlob(docId); const current = crypto.createHash('sha256').update(data).digest('hex');
        if (chain.length && chain[chain.length - 1].sha256 !== current) problems.push({ code: 'bytes-changed', detail: `stored sha256 ${current} ≠ last custody record ${chain[chain.length - 1].sha256}` });
        return { docId, entries: chain.length, intact: problems.length === 0, problems, chain };
    }

    /** Preservation proof (341): the stored bytes still carry the exact EXIF block seen at registration. */
    async verifyMetadata(docId) {
        const doc = this.store.get(docId); if (!doc.evidence) throw fail('not registered as evidence', 409);
        const data = await this.store.readBlob(docId); const exif = parseExif(data);
        const rawSha256 = exif && exif.raw ? crypto.createHash('sha256').update(exif.raw).digest('hex') : null;
        return { docId, preserved: rawSha256 === doc.evidence.exif.rawSha256, exifPresent: Boolean(exif && exif.present), rawSha256, registeredRawSha256: doc.evidence.exif.rawSha256, tags: exif ? exif.tags : null };
    }
}

/** Builds a tiny valid JPEG with an EXIF APP1 block – used by tests and as a fixture generator. */
function makeTestJpeg({ make = 'TestCam', model = 'X1', software = null, dateTime = '2026:11:02 10:15:30', dateTimeOriginal = '2026:11:02 10:15:30', gps = null, width = 2, height = 2 } = {}) {
    const entries = [];
    const addStr = (tag, s) => entries.push({ tag, type: 2, value: Buffer.from(`${s}\0`, 'latin1') });
    addStr(0x010f, make); addStr(0x0110, model); if (software) addStr(0x0131, software); addStr(0x0132, dateTime);
    entries.push({ tag: 0x0112, type: 3, short: 1 });
    const exifEntries = [{ tag: 0x9003, type: 2, value: Buffer.from(`${dateTimeOriginal}\0`, 'latin1') }, { tag: 0xa002, type: 4, long: width }, { tag: 0xa003, type: 4, long: height }];
    const gpsEntries = gps ? [{ tag: 1, type: 2, value: Buffer.from(`${gps.lat < 0 ? 'S' : 'N'}\0\0`, 'latin1'), pad: true }, { tag: 2, type: 5, rat: toDms(Math.abs(gps.lat)) }, { tag: 3, type: 2, value: Buffer.from(`${gps.lon < 0 ? 'W' : 'E'}\0\0`, 'latin1'), pad: true }, { tag: 4, type: 5, rat: toDms(Math.abs(gps.lon)) }] : [];
    // Layout: TIFF header(8) | IFD0 | ExifIFD | GPSIFD | data area
    const ifd0Count = entries.length + 1 + (gps ? 1 : 0); const ifd0Off = 8; const exifOff = ifd0Off + 2 + ifd0Count * 12 + 4; const gpsOff = exifOff + 2 + exifEntries.length * 12 + 4; let dataOff = gps ? gpsOff + 2 + gpsEntries.length * 12 + 4 : gpsOff;
    const data = []; const writeEntry = (buf, pos, e) => {
        buf.writeUInt16BE(e.tag, pos); buf.writeUInt16BE(e.type, pos + 2);
        if (e.type === 3) { buf.writeUInt32BE(1, pos + 4); buf.writeUInt16BE(e.short, pos + 8); }
        else if (e.type === 4) { buf.writeUInt32BE(1, pos + 4); buf.writeUInt32BE(e.long, pos + 8); }
        else if (e.type === 5) { buf.writeUInt32BE(3, pos + 4); buf.writeUInt32BE(dataOff, pos + 8); const r = Buffer.alloc(24); e.rat.forEach(([n, d], i) => { r.writeUInt32BE(n, i * 8); r.writeUInt32BE(d, i * 8 + 4); }); data.push(r); dataOff += 24; }
        else { buf.writeUInt32BE(e.value.length, pos + 4); if (e.value.length <= 4) e.value.copy(buf, pos + 8); else { buf.writeUInt32BE(dataOff, pos + 8); data.push(e.value); dataOff += e.value.length; } }
    };
    const tiff = Buffer.alloc(dataOff); tiff.write('MM', 0, 'latin1'); tiff.writeUInt16BE(42, 2); tiff.writeUInt32BE(ifd0Off, 4);
    tiff.writeUInt16BE(ifd0Count, ifd0Off); let p = ifd0Off + 2; for (const e of entries) { writeEntry(tiff, p, e); p += 12; }
    tiff.writeUInt16BE(0x8769, p); tiff.writeUInt16BE(4, p + 2); tiff.writeUInt32BE(1, p + 4); tiff.writeUInt32BE(exifOff, p + 8); p += 12;
    if (gps) { tiff.writeUInt16BE(0x8825, p); tiff.writeUInt16BE(4, p + 2); tiff.writeUInt32BE(1, p + 4); tiff.writeUInt32BE(gpsOff, p + 8); p += 12; }
    tiff.writeUInt32BE(0, p);
    tiff.writeUInt16BE(exifEntries.length, exifOff); p = exifOff + 2; for (const e of exifEntries) { writeEntry(tiff, p, e); p += 12; } tiff.writeUInt32BE(0, p);
    if (gps) { tiff.writeUInt16BE(gpsEntries.length, gpsOff); p = gpsOff + 2; for (const e of gpsEntries) { writeEntry(tiff, p, e); p += 12; } tiff.writeUInt32BE(0, p); }
    const exifPayload = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff, ...data]);
    const app1 = Buffer.concat([Buffer.from([0xff, 0xe1]), Buffer.from([(exifPayload.length + 2) >> 8, (exifPayload.length + 2) & 0xff]), exifPayload]);
    // Minimal baseline frame: SOF0 + a short scan; decoders may reject the pixels but the structure is valid for metadata tools.
    const sof = Buffer.from([0xff, 0xc0, 0x00, 0x0b, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff, 0x01, 0x01, 0x11, 0x00]);
    const sos = Buffer.from([0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0x00, 0x00]);
    return Buffer.concat([Buffer.from([0xff, 0xd8]), app1, sof, sos, Buffer.from([0xff, 0xd9])]);
}
function toDms(v) { const d = Math.floor(v); const m = Math.floor((v - d) * 60); const s = Math.round(((v - d) * 60 - m) * 60 * 100); return [[d, 1], [m, 1], [s, 100]]; }

module.exports = { EvidenceService, parseExif, tamperIndicators, makeTestJpeg, sofDimensions };
