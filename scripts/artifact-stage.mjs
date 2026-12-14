#!/usr/bin/env node
/**
 * Stage the realm for publishing as a Claude artifact: one folder holding the
 * page (the realm itself at the root, so the page gets the artifact runtime
 * and its capabilities), the realm's code and data, and every manifest model
 * re-wrapped from .glb to .json (glTF with the buffer embedded) because the
 * artifact host serves only web media types.
 *
 *   node scripts/artifact-stage.mjs <out-dir>
 * Prints the capabilities to declare and the file count.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const docs = path.join(here, '..', 'docs');
const out = path.resolve(process.argv[2] || 'artifact-stage');
fs.rmSync(out, { recursive: true, force: true }); fs.mkdirSync(out, { recursive: true });

const copy = (rel) => { const to = path.join(out, rel); fs.mkdirSync(path.dirname(to), { recursive: true }); fs.copyFileSync(path.join(docs, rel), to); };
const walk = (rel, keep) => { for (const e of fs.readdirSync(path.join(docs, rel), { withFileTypes: true })) { const r = path.join(rel, e.name); if (e.isDirectory()) walk(r, keep); else if (keep(r)) copy(r); } };
walk('realm/js', (r) => /\.(js|json)$/.test(r));
walk('realm/css', (r) => r.endsWith('.css'));
walk('vendor/three', (r) => r.endsWith('.js'));
walk('data/knowledge', (r) => r.endsWith('.json'));
for (const f of ['data/knowledge-sources.json', 'data/programme.json', 'data/programme-state.json', 'data/cec-products.json', 'realm/FEATURES.md', 'realm/selftest.html', 'realm/selftest-browser.json', 'solarflow-config.js', 'favicon.svg']) if (fs.existsSync(path.join(docs, f))) copy(f);
// A sealed business snapshot, when one has been built locally (data/ is never in the repo).
const sealed = path.join(here, '..', 'data', 'business-snapshot.enc.json'); if (fs.existsSync(sealed)) { fs.mkdirSync(path.join(out, 'data'), { recursive: true }); fs.copyFileSync(sealed, path.join(out, 'data', 'business-snapshot.enc.json')); }

// models: every manifest entry, .glb → .json with the binary chunk embedded
const assets = fs.readFileSync(path.join(docs, 'realm/js/game/assets.js'), 'utf8');
const manifest = assets.match(/export const MANIFEST = \{([\s\S]*?)\n\};/)[1];
let models = 0; let bytes = 0;
for (const [, kit, list] of manifest.matchAll(/\n\s*(\w+): \[([\s\S]*?)\]/g)) {
    for (const [, name] of list.matchAll(/["']([^"']+)["']/g)) {
        const glb = path.join(docs, 'realm/assets/models', kit, `${name}.glb`); if (!fs.existsSync(glb)) continue;
        const d = fs.readFileSync(glb); let off = 12; let json = null; let bin = null;
        while (off < d.length) { const len = d.readUInt32LE(off); const type = d.readUInt32LE(off + 4); const body = d.subarray(off + 8, off + 8 + len); off += 8 + len; if (type === 0x4E4F534A) json = JSON.parse(body.toString('utf8')); else if (type === 0x004E4942) bin = body; }
        if (bin && json.buffers && json.buffers[0]) json.buffers[0].uri = `data:application/octet-stream;base64,${bin.toString('base64')}`;
        const to = path.join(out, 'realm/assets/models', kit, `${name}.json`); fs.mkdirSync(path.dirname(to), { recursive: true }); const text = JSON.stringify(json); fs.writeFileSync(to, text); models++; bytes += text.length;
    }
    for (const extra of ['LICENSE.txt', 'Textures/colormap.png']) if (fs.existsSync(path.join(docs, 'realm/assets/models', kit, extra))) copy(`realm/assets/models/${kit}/${extra}`);
}

// the page: the realm's own markup, at the root, without an import map (modules import three by relative path)
const realm = fs.readFileSync(path.join(docs, 'realm/index.html'), 'utf8');
const body = realm.match(/<body[^>]*>([\s\S]*)<\/body>/)[1].replace('<script type="module" src="js/app.js"></script>', '<script type="module" src="realm/js/app.js"></script>');
const css = fs.readFileSync(path.join(docs, 'realm/css/realm.css'), 'utf8').match(/:root\s*\{[^}]*\}/)[0];
const page = `<title>Solarhaven Realm</title>
<meta name="claude:viewport-fit-sides" content="cover">
<link rel="stylesheet" href="realm/css/realm.css">
<style>
/* Single dark look, set explicitly so the page reads the same on any host theme. The realm's own themes live in realm.css. */
${css}
html, body { height: 100%; }
body { background: #0d1220; color: #e8ecf5; }
</style>
<script>(function () { function mark() { var b = document.body; if (!b) return false; b.dataset.phase = 'day'; b.dataset.theme = 'dusk'; b.classList.add('game'); return true; } if (!mark()) document.addEventListener('DOMContentLoaded', mark); })();</script>
<script src="solarflow-config.js"></script>
${body.trim()}
`;
fs.writeFileSync(path.join(out, 'index.html'), page);

const { CAPABILITIES } = await import(path.join(docs, 'realm/js/core/live.js'));
const count = (dir) => fs.readdirSync(dir, { withFileTypes: true }).reduce((n, e) => n + (e.isDirectory() ? count(path.join(dir, e.name)) : 1), 0);
console.log(JSON.stringify({ out, files: count(out), models, modelMB: Math.round(bytes / 1048576), capabilities: CAPABILITIES }));
