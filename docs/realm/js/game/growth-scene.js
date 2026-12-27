/**
 * Draws the expansion plots from growth.js: survey stakes, then a slab with a
 * mixer and timber, then scaffolding around a rising shell, then the finished
 * building (a kit model when it is loaded, a built-in shape otherwise). Only
 * plots whose stage changed are rebuilt, and a finished building rises out of
 * its scaffolding instead of popping in.
 */
import * as THREE from '../../../vendor/three/build/three.module.js';
import { has, instance, fitTo } from './assets.js';
import { PLOT_SIZE, STAGES } from './growth.js';

const mat = (colour, extra = {}) => new THREE.MeshStandardMaterial({ color: colour, roughness: 0.9, ...extra });
const box = (w, h, d, colour, extra) => { const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat(colour, extra)); m.castShadow = true; m.receiveShadow = true; return m; };
const kit = (key, fit, fallback) => { if (has(key)) { const m = instance(key); fitTo(m, fit); m.userData.model = key; return m; } return fallback(); };

function dirt() { const g = box(PLOT_SIZE, 0.06, PLOT_SIZE, 0x8a6f4d); g.position.y = 0.03; g.castShadow = false; return g; }
function stakes() {
    const g = new THREE.Group(); const half = PLOT_SIZE / 2 - 0.3;
    for (const [x, z] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) { const s = box(0.14, 1.1, 0.14, 0xf2d16b); s.position.set(x * half, 0.55, z * half); const flag = box(0.5, 0.3, 0.03, 0xff5f3d); flag.position.set(x * half + 0.28, 0.95, z * half); g.add(s, flag); }
    for (const [x, z, w, d] of [[0, -half, PLOT_SIZE - 0.6, 0.04], [0, half, PLOT_SIZE - 0.6, 0.04], [-half, 0, 0.04, PLOT_SIZE - 0.6], [half, 0, 0.04, PLOT_SIZE - 0.6]]) { const rope = box(w, 0.04, d, 0xffffff); rope.position.set(x, 0.8, z); rope.castShadow = false; g.add(rope); }
    return g;
}
function sign(text) {
    const g = new THREE.Group(); const post = box(0.12, 1.6, 0.12, 0x5a4530); post.position.y = 0.8;
    const c = document.createElement('canvas'); c.width = 256; c.height = 128; const x = c.getContext('2d'); x.fillStyle = '#fdf6e3'; x.fillRect(0, 0, 256, 128); x.strokeStyle = '#5a4530'; x.lineWidth = 8; x.strokeRect(4, 4, 248, 120); x.fillStyle = '#2b2b2b'; x.textAlign = 'center'; x.font = 'bold 26px sans-serif'; const words = String(text).split(' '); const lines = ['']; for (const w of words) { if ((lines[lines.length - 1] + ' ' + w).trim().length > 15) lines.push(w); else lines[lines.length - 1] = (lines[lines.length - 1] + ' ' + w).trim(); } lines.slice(0, 3).forEach((l, i) => x.fillText(l, 128, 48 + i * 30 - (Math.min(lines.length, 3) - 1) * 12));
    const tex = new THREE.CanvasTexture(c); tex.colorSpace = THREE.SRGBColorSpace;
    const board = new THREE.Mesh(new THREE.PlaneGeometry(1.8, 0.9), new THREE.MeshBasicMaterial({ map: tex, side: THREE.DoubleSide })); board.position.y = 1.55; board.position.z = 0.07;
    g.add(post, board); return g;
}
function slab() { const s = box(PLOT_SIZE - 2, 0.35, PLOT_SIZE - 2, 0xb8b8b2); s.position.y = 0.2; return s; }
function frameShell(h) {
    const g = new THREE.Group(); const half = PLOT_SIZE / 2 - 1.6; const hh = Math.max(3, h * 0.55);
    for (const [x, z] of [[-1, -1], [1, -1], [1, 1], [-1, 1], [0, -1], [0, 1], [-1, 0], [1, 0]]) { const post = box(0.22, hh, 0.22, 0xc49a5a); post.position.set(x * half, 0.35 + hh / 2, z * half); g.add(post); }
    for (const y of [0.35 + hh * 0.5, 0.35 + hh]) for (const [x, z, w, d] of [[0, -half, half * 2, 0.18], [0, half, half * 2, 0.18], [-half, 0, 0.18, half * 2], [half, 0, 0.18, half * 2]]) { const beam = box(w, 0.18, d, 0xc49a5a); beam.position.set(x, y, z); g.add(beam); }
    return g;
}
function shape(building) {
    const g = new THREE.Group(); const w = PLOT_SIZE - 3; const h = Math.min(building.h, 9);
    const body = box(w, h, w * 0.8, building.colour || 0xd8d0c0); body.position.y = h / 2; g.add(body);
    if (!building.energy) { const roof = new THREE.Mesh(new THREE.ConeGeometry(w * 0.72, 2.2, 4), mat(0x8a3b2b)); roof.rotation.y = Math.PI / 4; roof.position.y = h + 1.1; roof.castShadow = true; const door = box(1.1, 2, 0.1, 0x4a3320); door.position.set(0, 1, w * 0.4 + 0.05); const win = box(1.2, 1, 0.08, 0xfff1a8, { emissive: 0xffd36b, emissiveIntensity: 0.25 }); win.position.set(w * 0.28, h * 0.6, w * 0.4 + 0.05); g.add(roof, door, win); }
    return g;
}

function buildPlot(plot) {
    const g = new THREE.Group(); g.position.set(plot.lot.x, 0, plot.lot.z); g.rotation.y = plot.lot.facing; g.userData.plot = plot.id; g.userData.stage = plot.stage; g.name = `growth:${plot.id}`;
    g.add(dirt());
    if (plot.stage === 0) { g.add(stakes()); const s = sign(`Coming soon ${plot.building.name}`); s.position.set(PLOT_SIZE / 2 - 1.4, 0, PLOT_SIZE / 2 + 0.4); g.add(s); }
    if (plot.stage === 1 || plot.stage === 2) {
        g.add(slab());
        const mixer = kit('tripo/concrete_mixer', { h: 2.4, w: 3 }, () => { const m = box(1.6, 1.6, 1.6, 0xe67e22); m.position.y = 0.8; return m; }); mixer.position.x += PLOT_SIZE / 2 - 1.2; mixer.position.z += PLOT_SIZE / 2 + 1.2; g.add(mixer);
        const timber = kit('tripo/timber_stack', { h: 1.4, w: 3 }, () => { const m = box(2.6, 0.8, 1.2, 0xb8905e); m.position.y = 0.4; return m; }); timber.position.x -= PLOT_SIZE / 2 - 1.6; timber.position.z += PLOT_SIZE / 2 + 1.2; g.add(timber);
        for (const sx of [-1, 1]) { const cone = kit('roads/construction-cone', { h: 0.8 }, () => { const m = new THREE.Mesh(new THREE.ConeGeometry(0.25, 0.8, 8), mat(0xff6a00)); m.position.y = 0.4; return m; }); cone.position.x += sx * (PLOT_SIZE / 2 - 0.4); cone.position.z += PLOT_SIZE / 2 + 0.3; g.add(cone); }
    }
    if (plot.stage === 2) {
        g.add(frameShell(plot.building.h));
        const scaffold = kit('tripo/scaffolding', { h: Math.max(4, Math.min(plot.building.h, 9) * 0.8), w: PLOT_SIZE - 1 }, () => new THREE.Group()); g.add(scaffold);
    }
    if (plot.stage === 3) {
        const b = kit(plot.building.key, { h: plot.building.h, w: PLOT_SIZE - 1.5, d: PLOT_SIZE - 1.5 }, () => shape(plot.building));
        const holder = new THREE.Group(); holder.add(b); holder.userData.rise = true; g.add(holder); g.userData.holder = holder;
        const path = box(1.6, 0.05, 2.4, 0xcfc6b4); path.position.set(0, 0.07, PLOT_SIZE / 2 - 0.2); path.castShadow = false; g.add(path);
    }
    return g;
}

export function buildGrowth(scene) {
    const root = new THREE.Group(); root.name = 'growth'; scene.add(root);
    const groups = new Map(); const rising = new Set(); let current = { plots: [] }; let first = true;
    const dispose = (g) => { root.remove(g); }; // kit instances share geometry with the asset cache, so nothing is freed here
    function place(plot, animate) {
        const old = groups.get(plot.id); if (old) { rising.delete(old); dispose(old); }
        const g = buildPlot(plot); groups.set(plot.id, g); root.add(g);
        if (plot.stage === 3 && animate && g.userData.holder) { g.userData.holder.scale.y = 0.05; g.userData.t = 0; rising.add(g); }
    }
    return {
        root, groups,
        /** Draw a plan; returns the ids that were rebuilt. Nothing animates on the very first draw (a reload shows the town as it stands). */
        set(pl) { const changed = []; for (const p of pl.plots) { const g = groups.get(p.id); if (!g || g.userData.stage !== p.stage) { place(p, !first); changed.push(p.id); } } current = pl; first = false; return changed; },
        /** Swap built-in shapes for kit models once they are loaded. */
        refreshModels() { for (const p of current.plots) place(p, false); },
        update(dt) { for (const g of [...rising]) { g.userData.t += dt; const k = Math.min(1, g.userData.t / 2.5); const e = 1 - (1 - k) ** 3; g.userData.holder.scale.y = 0.05 + 0.95 * e; if (k >= 1) rising.delete(g); } },
        get plan() { return current; },
        stageOf(id) { const g = groups.get(id); return g ? g.userData.stage : null; },
        dispose() { for (const g of groups.values()) dispose(g); groups.clear(); scene.remove(root); }
    };
}

export const FEATURES = [
    { id: 'game.growthScene.stages', title: 'Each plot is drawn for its stage – stakes, slab, frame, then the finished building – and only changed plots are rebuilt', dom: true, test: async () => { const { plan } = await import('./growth.js'); const scene = new THREE.Scene(); const g = buildGrowth(scene); const a = g.set(plan(0)); const b = g.set(plan(0)); const c = g.set(plan(9)); const stages = plan(9).plots.map((p) => g.stageOf(p.id)); const built = g.groups.get('plot1'); const ok = a.length === 1 && b.length === 0 && c.length === 2 && stages[0] === 3 && stages[1] === 1 && Boolean(built.userData.holder) && built.userData.holder.scale.y < 0.1; g.update(3); const risen = built.userData.holder.scale.y > 0.99; g.dispose(); return ok && risen && STAGES.length === 4; } },
    { id: 'game.growthScene.reload', title: 'A reload draws the town as it stands, with no construction animation replayed', dom: true, test: async () => { const { plan } = await import('./growth.js'); const scene = new THREE.Scene(); const g = buildGrowth(scene); g.set(plan(30)); const b = g.groups.get('plot1'); const ok = b.userData.holder.scale.y === 1 && g.groups.size === plan(30).plots.length && scene.getObjectByName('growth:plot1') !== undefined; g.dispose(); return ok; } }
];
