/**
 * Interior renderer: builds every room in interiors.js into the scene –
 * floor, walls with the doorway, a lit ceiling grid, the furniture (kit
 * models where one fits, built-in shapes otherwise), the terminal and the
 * exit sign. Rooms are lit by their own lamps, so they look the same at
 * midnight as at noon.
 */
import * as THREE from '../../../vendor/three/build/three.module.js';
import { has, instance, fitTo } from './assets.js';
import { ROOMS, ENTERABLE, WALL_HEIGHT, roomOrigin, wallBoxes, terminalOf, exitOf } from './interiors.js';

const mat = (colour, extra = {}) => new THREE.MeshStandardMaterial({ color: colour, roughness: 0.85, ...extra });
const box = (w, h, d, colour, extra) => { const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat(colour, extra)); m.castShadow = true; m.receiveShadow = true; return m; };

/** Built-in furniture shapes, each returned as a group standing on y = 0 and fitting the footprint w × d. */
const SHAPES = {
    bed: (f) => { const g = new THREE.Group(); const frame = box(f.w, 0.35, f.d, 0x6b4a2b); frame.position.y = 0.3; const mattress = box(f.w - 0.1, 0.22, f.d - 0.1, 0xf2efe6); mattress.position.y = 0.58; const blanket = box(f.w - 0.08, 0.1, f.d * 0.6, f.colour || 0x4f8cff); blanket.position.set(0, 0.72, f.d * 0.18); const pillow = box(f.w * 0.7, 0.14, 0.4, 0xffffff); pillow.position.set(0, 0.74, -f.d / 2 + 0.35); g.add(frame, mattress, blanket, pillow); return g; },
    shelf: (f) => { const g = new THREE.Group(); const h = f.h || 2.4; const long = Math.max(f.w, f.d); const deep = Math.min(f.w, f.d); const body = box(long, h, deep, 0x5a3f28); body.position.y = h / 2; g.add(body); const cols = [0xc0392b, 0x2e86c1, 0x27ae60, 0xf1c40f, 0x8e44ad, 0xe67e22, 0xecf0f1]; for (let lvl = 0; lvl < 4; lvl++) for (let i = 0; i < Math.floor(long / 0.28); i++) { const b = box(0.2, 0.34 + ((i * 7 + lvl) % 3) * 0.05, deep + 0.06, cols[(i + lvl * 3) % cols.length]); b.position.set(-long / 2 + 0.2 + i * 0.28, 0.35 + lvl * (h / 4.2), 0); g.add(b); } if (f.d > f.w) g.rotation.y = Math.PI / 2; return g; },
    table: (f) => { const g = new THREE.Group(); const h = f.h || 0.95; const top = box(f.w, 0.1, f.d, 0x8a6a45); top.position.y = h; g.add(top); for (const [x, z] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) { const leg = box(0.12, h, 0.12, 0x5a4530); leg.position.set(x * (f.w / 2 - 0.15), h / 2, z * (f.d / 2 - 0.15)); g.add(leg); } return g; },
    roundtable: (f) => { const g = new THREE.Group(); const top = new THREE.Mesh(new THREE.CylinderGeometry(f.w / 2, f.w / 2, 0.08, 18), mat(0x8a6a45)); top.position.y = 0.9; top.castShadow = true; const leg = new THREE.Mesh(new THREE.CylinderGeometry(0.08, 0.2, 0.9, 8), mat(0x444444)); leg.position.y = 0.45; g.add(top, leg); for (const sx of [-1, 1]) { const stool = new THREE.Mesh(new THREE.CylinderGeometry(0.28, 0.28, 0.5, 12), mat(0xc0392b)); stool.position.set(sx * (f.w / 2 + 0.65), 0.25, 0); g.add(stool); } return g; },
    desk: (f) => { const g = SHAPES.table({ ...f, h: 0.95 }); const screen = box(0.9, 0.55, 0.06, 0x111822, { emissive: 0x2a6cff, emissiveIntensity: 0.9 }); screen.position.set(0, 1.4, -f.d / 2 + 0.25); const stand = box(0.1, 0.25, 0.1, 0x333333); stand.position.set(0, 1.1, -f.d / 2 + 0.25); g.add(screen, stand); return g; },
    counter: (f) => { const g = new THREE.Group(); const body = box(f.w, 1.05, f.d, 0x6b4a2b); body.position.y = 0.52; const top = box(f.w + 0.15, 0.08, f.d + 0.15, 0xd9c9a8); top.position.y = 1.09; g.add(body, top); return g; },
    rack: (f) => { const g = new THREE.Group(); const h = f.h || 2.2; const long = Math.max(f.w, f.d); const deep = Math.min(f.w, f.d); const body = box(long, h, deep, 0x2a2f3a); body.position.y = h / 2; g.add(body); for (let i = 0; i < 6; i++) { const led = box(long * 0.8, 0.05, deep + 0.04, 0x0a0f18, { emissive: i % 2 ? 0x3ddc84 : 0x4f8cff, emissiveIntensity: 1.2 }); led.position.y = 0.3 + i * (h / 6.5); g.add(led); } if (f.d > f.w) g.rotation.y = Math.PI / 2; return g; },
    pallet: (f) => { const g = new THREE.Group(); const h = f.h || 2.4; for (let lvl = 0; lvl < 3; lvl++) { const beam = box(f.w, 0.08, f.d, 0xe67e22); beam.position.y = 0.2 + lvl * (h / 3); g.add(beam); for (let i = 0; i < 3; i++) { const carton = box(f.w / 3 - 0.2, h / 3 - 0.25, f.d - 0.25, [0xcaa472, 0xb8905e, 0xd9b98a][(i + lvl) % 3]); carton.position.set(-f.w / 3 + i * (f.w / 3), 0.2 + lvl * (h / 3) + (h / 3 - 0.25) / 2 + 0.05, 0); g.add(carton); } } for (const sx of [-1, 1]) { const post = box(0.1, h, 0.1, 0x2a4a8a); post.position.set(sx * f.w / 2, h / 2, 0); g.add(post); } return g; },
    stall: (f) => { const g = SHAPES.counter({ ...f, d: f.d * 0.6 }); const awn = box(f.w + 0.4, 0.1, f.d + 0.6, 0xc0392b); awn.position.y = 2.3; g.add(awn); for (const sx of [-1, 1]) { const p = box(0.1, 2.3, 0.1, 0x5a4530); p.position.set(sx * f.w / 2, 1.15, f.d / 2); g.add(p); } return g; },
    crate: (f) => { const g = new THREE.Group(); const h = f.h || 1.4; const c = box(f.w, h, f.d, 0xb8905e); c.position.y = h / 2; g.add(c); return g; },
    board: (f) => { const g = new THREE.Group(); const long = Math.max(f.w, f.d); const b = box(long, 1.4, 0.1, 0xf5f1e6); b.position.y = 1.6; const frame = box(long + 0.15, 1.55, 0.06, 0x5a4530); frame.position.y = 1.6; frame.position.z = -0.04; g.add(frame, b); for (let i = 0; i < 6; i++) { const note = box(0.5, 0.36, 0.02, [0xffe066, 0x9fd8ff, 0xffa8a8, 0xb8f2a0][i % 4]); note.position.set(-long / 2 + 0.6 + (i % 3) * (long / 3.2), 1.9 - Math.floor(i / 3) * 0.55, 0.07); g.add(note); } if (f.d > f.w) g.rotation.y = Math.PI / 2; return g; },
    plant: () => { const g = new THREE.Group(); const pot = new THREE.Mesh(new THREE.CylinderGeometry(0.32, 0.24, 0.5, 10), mat(0x8a4a2a)); pot.position.y = 0.25; const leaves = new THREE.Mesh(new THREE.SphereGeometry(0.55, 10, 8), mat(0x2f8a3a)); leaves.position.y = 1; leaves.scale.y = 1.3; g.add(pot, leaves); return g; }
};

function furnish(f) {
    if (f.key && has(f.key)) { const m = instance(f.key); const turned = Math.abs(Math.sin(f.rot || 0)) > 0.7; fitTo(m, { h: f.h || 1.6, w: (turned ? f.d : f.w) * 1.15, d: (turned ? f.w : f.d) * 1.6 }); if (f.rot) m.rotation.y = f.rot; m.userData.model = f.key; return m; }
    const make = SHAPES[f.type] || SHAPES.crate; const g = make(f); if (f.rot && f.type !== 'shelf' && f.type !== 'rack' && f.type !== 'board') g.rotation.y = f.rot; return g;
}

/** Build every room. Returns { rooms: Map(id → group), refreshModels() }. */
export function buildInteriors(scene) {
    const rooms = new Map();
    const buildRoom = (id) => {
        const r = ROOMS[id]; const o = roomOrigin(id); const g = new THREE.Group(); g.name = `room:${id}`; g.position.set(o.x, 0, o.z);
        const floor = new THREE.Mesh(new THREE.PlaneGeometry(r.w, r.d), mat(r.floor, { roughness: 0.95 })); floor.rotation.x = -Math.PI / 2; floor.receiveShadow = true; floor.name = 'floor'; g.add(floor);
        const apron = new THREE.Mesh(new THREE.PlaneGeometry(r.w + 60, r.d + 60), new THREE.MeshBasicMaterial({ color: 0x07090f })); apron.rotation.x = -Math.PI / 2; apron.position.y = -0.05; g.add(apron);
        // floor boards / tiles: thin lines so the floor reads as a floor
        for (let x = -r.w / 2 + 2; x < r.w / 2; x += 2) { const line = new THREE.Mesh(new THREE.PlaneGeometry(0.04, r.d), new THREE.MeshBasicMaterial({ color: 0x000000, transparent: true, opacity: 0.12 })); line.rotation.x = -Math.PI / 2; line.position.set(x, 0.01, 0); g.add(line); }
        for (const w of wallBoxes(id)) { if (w.wall === 'stop') continue; const m = box(w.w, WALL_HEIGHT, w.d, r.wall); m.position.set(w.x - o.x, WALL_HEIGHT / 2, w.z - o.z); m.name = `wall:${w.wall}`; g.add(m); const skirt = box(w.w + 0.02, 0.18, w.d + 0.06, 0x3a2f25); skirt.position.set(w.x - o.x, 0.09, w.z - o.z); g.add(skirt); }
        // the doorway: a lintel, a mat, and a green exit sign
        const lintel = box(3.6, 0.5, 0.55, r.wall); lintel.position.set(0, WALL_HEIGHT - 0.25, r.d / 2); g.add(lintel);
        const doormat = new THREE.Mesh(new THREE.PlaneGeometry(2.6, 1.4), mat(0x2d6a3a)); doormat.rotation.x = -Math.PI / 2; doormat.position.set(0, 0.02, r.d / 2 - 0.9); g.add(doormat);
        const sign = box(1.4, 0.36, 0.08, 0x0a2a12, { emissive: 0x3ddc84, emissiveIntensity: 1.6 }); sign.position.set(0, WALL_HEIGHT - 0.75, r.d / 2 - 0.34); sign.name = 'exit-sign'; g.add(sign);
        // lamps: a grid of point lights with visible fittings, plus a soft fill
        const fill = new THREE.HemisphereLight(r.light, 0x2a2420, 0.55); fill.name = 'fill'; g.add(fill);
        const nx = Math.max(1, Math.round(r.w / 12)); const nz = Math.max(1, Math.round(r.d / 12));
        for (let i = 0; i < nx; i++) for (let j = 0; j < nz; j++) { const x = -r.w / 2 + (i + 0.5) * (r.w / nx); const z = -r.d / 2 + (j + 0.5) * (r.d / nz); const lamp = new THREE.PointLight(r.light, 26, 22, 1.6); lamp.position.set(x, WALL_HEIGHT + 0.6, z); g.add(lamp); const fitting = new THREE.Mesh(new THREE.CylinderGeometry(0.5, 0.7, 0.18, 12), new THREE.MeshStandardMaterial({ color: 0xffffff, emissive: r.light, emissiveIntensity: 1.4 })); fitting.position.set(x, WALL_HEIGHT + 0.2, z); fitting.name = 'lamp'; g.add(fitting); }
        const furn = new THREE.Group(); furn.name = 'furniture'; g.add(furn);
        const fill2 = () => { while (furn.children.length) furn.remove(furn.children[0]); for (const f of r.furniture) { const m = furnish(f); m.position.x = f.x; m.position.z = f.z; if (f.y !== undefined) m.position.y = f.y; m.name = `furniture:${f.key || f.type}`; furn.add(m); } };
        fill2(); g.userData.refurnish = fill2;
        // the terminal: a glowing console that opens the building's window
        const t = r.terminal; const term = new THREE.Group(); term.name = 'terminal'; const post = box(0.5, 1.1, 0.4, 0x1c2433); post.position.y = 0.55; const scr = box(0.9, 0.6, 0.08, 0x0a1220, { emissive: 0xe2b14a, emissiveIntensity: 1.3 }); scr.position.set(0, 1.45, 0.05); scr.rotation.x = -0.25; term.add(post, scr); term.position.set(t.x, 0, t.z); g.add(term);
        scene.add(g); rooms.set(id, g); return g;
    };
    for (const id of ENTERABLE) buildRoom(id);
    return { rooms, refreshModels() { for (const g of rooms.values()) g.userData.refurnish(); return rooms.size; }, terminalOf, exitOf };
}

export const FEATURES = [
    { id: 'game.interiorScene.build', title: 'Every room is built into the scene: floor, walls with a doorway, lamps, furniture, a terminal and an exit sign', dom: true, test: () => { const scene = new THREE.Scene(); const b = buildInteriors(scene); const g = b.rooms.get('guild'); const names = []; g.traverse((o) => names.push(o.name)); const lamps = names.filter((n) => n === 'lamp').length; const ok = b.rooms.size === 7 && names.includes('floor') && names.filter((n) => n.startsWith('wall:')).length === 5 && lamps >= 2 && g.getObjectByName('furniture').children.length === ROOMS.guild.furniture.length && names.includes('terminal') && names.includes('exit-sign') && g.position.x === roomOrigin('guild').x; return ok; } },
    { id: 'game.interiorScene.shapes', title: 'Built-in furniture stands on the floor and fits its footprint (beds, shelves, desks, racks, pallets)', dom: true, test: () => ['bed', 'shelf', 'table', 'desk', 'counter', 'rack', 'pallet', 'stall', 'crate', 'board', 'plant', 'roundtable'].every((type) => { const g = SHAPES[type]({ type, w: 3, d: 1.2, h: 2 }); const bb = new THREE.Box3().setFromObject(g); return bb.min.y >= -0.01 && bb.max.y > 0.4 && bb.max.y < 3.2 && (bb.max.x - bb.min.x) < 5; }) }
];
