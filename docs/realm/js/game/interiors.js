/**
 * Interiors: the inside of every enterable building in Solarhaven – pure
 * layout data and arithmetic (no renderer), so steering, the minimap and the
 * Node tests can read it. Each room has walls with a door gap, furniture
 * (which is also what the minions and the player walk around), work spots
 * with the activity done there, a terminal that opens the building's window,
 * and an exit. Rooms sit far to the east of the town, out of sight, each on
 * its own pad; walking through a building's door moves you (or a minion) to
 * its pad, and walking out of the room's door brings you back to the street.
 */
import { landmark, doorOf } from './town.js';

const WALL = 0.5; const DOOR = 3.2; export const WALL_HEIGHT = 3.4;
/** Furniture item: { type | key, x, z, w, d, h?, rot?, colour?, solid? } – x/z relative to the room centre. `key` names a kit model; `type` a built-in shape used when no model fits (and as the fallback). */
const F = (type, x, z, w, d, extra = {}) => ({ type, x, z, w, d, solid: true, ...extra });
const row = (n, fn) => Array.from({ length: n }, (_, i) => fn(i));

export const ROOMS = {
    guild: { name: 'Guild Hall', w: 30, d: 22, floor: 0x7a5a3a, wall: 0xd8c7a6, light: 0xffe2b0, terminal: { x: 0, z: -8.2, label: 'Open the company dashboard' },
        furniture: [
            ...row(12, (i) => F('bed', -12.5 + (i % 6) * 2.6, -8.6 + Math.floor(i / 6) * 3.6, 1.2, 2.2, { colour: [0x4f8cff, 0xe2b14a, 0x3ddc84, 0xa06bff][i % 4] })),
            F('table', 7.5, -6, 6, 2.6, { key: 'tripo/peer_review_table', h: 1.1 }), F('board', 13.6, -6, 0.5, 5, { key: 'tripo/project_stage_kanban', h: 2.4, rot: -Math.PI / 2 }),
            F('desk', 0, -9.4, 3.2, 1.2, { key: 'tripo/workstation', h: 1.5 }), F('rack', -13.8, 4, 0.9, 5, { key: 'tripo/tool_rack', h: 2.2, rot: Math.PI / 2 }),
            F('counter', 9, 5.5, 5, 1.2), F('plant', -13.5, 9.5, 1, 1), F('plant', 13.5, 9.5, 1, 1)
        ],
        spots: [...row(12, (i) => ({ x: -12.5 + (i % 6) * 2.6, z: -6.6 + Math.floor(i / 6) * 3.6, activity: 'sleep', group: 'bunk' })), ...row(6, (i) => ({ x: 5 + (i % 3) * 2.5, z: i < 3 ? -8.2 : -3.8, activity: 'talk', group: 'plan' })), ...row(4, (i) => ({ x: 7.5 + i * 1.3, z: 7.2, activity: 'sit', group: 'break' }))] },
    library: { name: 'Standards Library', w: 26, d: 20, floor: 0x5a4632, wall: 0xcfd6e2, light: 0xfff1d0, terminal: { x: 0, z: -7.4, label: 'Open the Codex' },
        furniture: [
            ...row(5, (i) => F('shelf', -10 + i * 5, -8.9, 4, 0.8, { h: 2.6 })), ...row(2, (i) => F('shelf', -12.1, -3 + i * 5, 0.8, 4, { h: 2.6 })), ...row(2, (i) => F('shelf', 12.1, -3 + i * 5, 0.8, 4, { h: 2.6 })),
            ...row(4, (i) => F('table', -6 + (i % 2) * 12, -1.5 + Math.floor(i / 2) * 5, 4.4, 1.6, { h: 0.95 })), F('desk', 0, -7.4 - 1.2, 3, 1, { key: 'tripo/prior_art_terminal', h: 1.8 }), F('board', 0, 8.9, 5, 0.4, { key: 'tripo/citation_graph_display', h: 2.2, solid: false, y: 0 })
        ],
        spots: row(12, (i) => ({ x: -7.5 + (i % 2) * 3 + (i % 4 >= 2 ? 12 : 0), z: (i < 4 ? -2.9 : i < 8 ? 2.1 : -0.1) + (i >= 8 ? (i % 2) * 5 - 0.1 : 0), activity: 'read', group: 'study' })) },
    workshop: { name: 'Design Workshop', w: 26, d: 20, floor: 0x4a4f58, wall: 0xb9c0cc, light: 0xdfeaff, terminal: { x: 0, z: -7.6, label: 'Open the calculators' },
        furniture: [
            ...row(8, (i) => F('desk', -9 + (i % 4) * 6, -3.5 + Math.floor(i / 4) * 5.5, 3, 1.3, { key: 'tripo/workstation', h: 1.5 })), F('desk', 0, -8.8, 3.4, 1.1, { key: 'tripo/role_regulatory_reasoner_desk', h: 1.6 }),
            F('rack', 12.2, -6, 0.8, 4, { key: 'tripo/server_rack', h: 2.4 }), F('rack', 12.2, 0, 0.8, 4, { key: 'tripo/server_rack', h: 2.4 }), F('board', -12.3, -4, 0.5, 5, { key: 'tripo/peer_review_verdict_board', h: 2.3, rot: Math.PI / 2 }),
            F('table', -9, 7.6, 4, 1.4, { key: 'tripo/workbench_vice', h: 1.2 })
        ],
        spots: row(8, (i) => ({ x: -9 + (i % 4) * 6, z: -2 + Math.floor(i / 4) * 5.5, activity: 'read', group: 'desk' })) },
    cafe: { name: 'Cafe', w: 20, d: 16, floor: 0x8a5a3a, wall: 0xf0d9b5, light: 0xffd9a0, terminal: { x: 6, z: -5.2, label: 'See the crew' },
        furniture: [F('counter', 4, -6.6, 8, 1.2), F('shelf', 4, -7.5, 8, 0.4, { h: 2.2, solid: false }), ...row(6, (i) => F('roundtable', -6 + (i % 3) * 5, -1 + Math.floor(i / 3) * 4.6, 1.5, 1.5)), F('plant', -9, -7, 1, 1), F('plant', 9, 6.5, 1, 1)],
        spots: row(12, (i) => ({ x: -6 + (Math.floor(i / 2) % 3) * 5 + (i % 2 ? 1.4 : -1.4), z: -1 + Math.floor(i / 6) * 4.6, activity: 'sit', group: 'table' })) },
    market: { name: 'Market', w: 20, d: 16, floor: 0x6f6a5a, wall: 0xe6c88f, light: 0xffe9c0, terminal: { x: 0, z: -5.4, label: 'Open the market' },
        furniture: [...row(3, (i) => F('stall', -6 + i * 6, -6.2, 4, 1.6, { key: 'tripo/market_stall', h: 2.4 })), ...row(2, (i) => F('crate', -8 + i * 16, 2, 1.8, 1.8, { key: 'tripo/crate_goods', h: 1.4 })), F('crate', 0, 3, 2, 2, { key: 'tripo/wooden_crate_stack', h: 1.8 })],
        spots: row(6, (i) => ({ x: -6 + (i % 3) * 6, z: i < 3 ? -4.2 : 0.4, activity: 'look', group: 'shop' })) },
    depot: { name: 'Product Depot', w: 32, d: 22, floor: 0x55585e, wall: 0x9aa7b8, light: 0xe6f0ff, terminal: { x: -12, z: -8.6, label: 'Open the product vault' },
        furniture: [...row(8, (i) => F('pallet', -9 + (i % 4) * 7, -4.5 + Math.floor(i / 4) * 7, 4.6, 1.6, { h: 2.6 })), F('crate', 13.5, 8, 2.2, 2.2, { key: 'tripo/wooden_crate_stack', h: 2 }), F('crate', 13.5, 4.5, 2, 2, { key: 'tripo/battery_bank', h: 1.8 }), F('desk', -12, -9.8, 3, 1.1, { key: 'tripo/workstation', h: 1.5 }), F('crate', -14, 8.5, 2, 2, { key: 'tripo/oil_barrel_stack', h: 1.6 })],
        spots: row(8, (i) => ({ x: -9 + (i % 4) * 7, z: -2.6 + Math.floor(i / 4) * 7, activity: 'look', group: 'aisle' })) },
    office: { name: 'Network Office', w: 20, d: 16, floor: 0x3f4a5a, wall: 0xc9d2de, light: 0xe8f1ff, terminal: { x: 0, z: -5.6, label: 'Open network applications' },
        furniture: [...row(4, (i) => F('desk', -6 + (i % 2) * 12, -3 + Math.floor(i / 2) * 5, 3, 1.3, { key: 'tripo/workstation', h: 1.5 })), F('desk', 0, -6.9, 3.2, 1, { key: 'tripo/network_switch_node', h: 1.8 }), F('rack', 9.2, -5, 0.8, 3, { key: 'tripo/server_rack', h: 2.4 }), F('plant', -9, 6.5, 1, 1)],
        spots: row(4, (i) => ({ x: -6 + (i % 2) * 12, z: -1.5 + Math.floor(i / 2) * 5, activity: 'read', group: 'desk' })) }
};
export const ENTERABLE = Object.keys(ROOMS);
/** Which room group a minion heads for, from what it is doing. */
export const GROUP_FOR = { sleep: 'bunk', sit: 'break', talk: 'plan' };

export function hasRoom(id) { return Boolean(ROOMS[id]); }
/** Each room's pad: far east of the town (the town spans ±300). */
export function roomOrigin(id) { const i = ENTERABLE.indexOf(id); return { x: 1400 + i * 90, z: 0 }; }
export function toWorld(id, p) { const o = roomOrigin(id); return { x: o.x + p.x, z: o.z + p.z }; }
export function roomBounds(id) { const r = ROOMS[id]; const o = roomOrigin(id); return { x: o.x, z: o.z, w: r.w - 1.6, d: r.d - 1.6 }; }
/** Just inside the door (the door is in the middle of the +z wall). */
export function entranceOf(id) { return toWorld(id, { x: 0, z: ROOMS[id].d / 2 - 2.2 }); }
/** Where you stand to leave: at the door. */
export function exitOf(id) { return toWorld(id, { x: 0, z: ROOMS[id].d / 2 - 1.1 }); }
export function terminalOf(id) { const t = ROOMS[id].terminal; return { ...toWorld(id, t), label: t.label }; }
/** The street side of a building's door. */
export function streetDoor(id) { const l = landmark(id); return l ? doorOf(l) : null; }
/** Which room a world position is in, if any. */
export function roomAt(pos) { if (!pos || pos.x < 1000) return null; for (const id of ENTERABLE) { const b = roomBounds(id); if (Math.abs(pos.x - b.x) <= b.w / 2 + 2 && Math.abs(pos.z - b.z) <= b.d / 2 + 2) return id; } return null; }

/** The spot a minion takes in a room: by activity group when the room has one, spread by index. */
export function spotIn(id, index = 0, activity = null) {
    const r = ROOMS[id]; const group = GROUP_FOR[activity]; let pool = group ? r.spots.filter((s) => s.group === group) : [];
    if (!pool.length) pool = r.spots.filter((s) => !activity || s.activity === activity); if (!pool.length) pool = r.spots;
    const s = pool[index % pool.length]; return { ...toWorld(id, s), activity: s.activity, group: s.group };
}

/** Walls (with the door gap) of one room, as world-space boxes. */
export function wallBoxes(id) {
    const r = ROOMS[id]; const o = roomOrigin(id); const hw = r.w / 2; const hd = r.d / 2; const side = (r.w - DOOR) / 2;
    return [
        { x: o.x, z: o.z - hd, w: r.w + WALL, d: WALL, wall: 'n' }, { x: o.x - hw, z: o.z, w: WALL, d: r.d + WALL, wall: 'w' }, { x: o.x + hw, z: o.z, w: WALL, d: r.d + WALL, wall: 'e' },
        { x: o.x - (DOOR / 2 + side / 2), z: o.z + hd, w: side, d: WALL, wall: 's' }, { x: o.x + (DOOR / 2 + side / 2), z: o.z + hd, w: side, d: WALL, wall: 's' },
        { x: o.x, z: o.z + hd + 1.4, w: DOOR + 1, d: WALL, wall: 'stop' } // a stop just outside the door so nobody walks off the pad
    ];
}
/** Furniture footprints (solid pieces only), world space; rotated pieces swap their sides. */
export function furnitureBoxes(id) {
    const o = roomOrigin(id);
    return ROOMS[id].furniture.filter((f) => f.solid !== false).map((f) => { const turned = Math.abs(Math.sin(f.rot || 0)) > 0.7; return { x: o.x + f.x, z: o.z + f.z, w: turned ? f.d : f.w, d: turned ? f.w : f.d, furniture: f.type }; });
}
let cache = null;
/** Every room's walls and furniture – added to the town's obstacles (the rooms are far from the town, so one list serves both). */
export function interiorObstacles() { if (!cache) cache = ENTERABLE.flatMap((id) => [...wallBoxes(id), ...furnitureBoxes(id)].map((b) => ({ ...b, id: `room:${id}` }))); return cache; }

/**
 * Where a minion should head right now, given where it is (`zone`: the room it
 * is in, or null on the street) and where its work is (`want`: a room id or null).
 * Returns { target, arrive } where arrive says what happens on arrival:
 * 'enter' (step through the door into `want`), 'leave' (step out to the street), or null.
 */
export function routeFor({ zone = null, want = null, index = 0, activity = null, street = null } = {}) {
    if (zone && zone !== want) return { target: exitOf(zone), arrive: 'leave' };
    if (!zone && want && hasRoom(want)) return { target: streetDoor(want), arrive: 'enter' };
    if (zone) return { target: spotIn(zone, index, activity), arrive: null };
    return { target: street, arrive: null };
}

const inBox = (p, b, m = 0) => Math.abs(p.x - b.x) < b.w / 2 + m && Math.abs(p.z - b.z) < b.d / 2 + m;
export const FEATURES = [
    { id: 'game.interiors.rooms', title: 'Seven buildings have real interiors: walls with a door, furniture, work spots, a terminal and an exit', test: () => ENTERABLE.length === 7 && ENTERABLE.every((id) => { const r = ROOMS[id]; return landmark(id) && r.spots.length >= 4 && r.furniture.length >= 4 && r.terminal && wallBoxes(id).length === 6 && streetDoor(id); }) },
    { id: 'game.interiors.walkable', title: 'Every work spot, entrance, exit and terminal approach is clear of furniture and inside the walls', test: () => ENTERABLE.every((id) => { const boxes = [...furnitureBoxes(id), ...wallBoxes(id).filter((w) => w.wall !== 'stop')]; const b = roomBounds(id); const inside = (p) => Math.abs(p.x - b.x) <= b.w / 2 && Math.abs(p.z - b.z) <= b.d / 2 + 0.6; const pts = [...ROOMS[id].spots.map((s) => toWorld(id, s)), entranceOf(id), exitOf(id)]; const t = terminalOf(id); const approach = { x: t.x, z: t.z + 1.4 }; return pts.every((p) => inside(p) && !boxes.some((x) => inBox(p, x, 0.25))) && !boxes.some((x) => inBox(approach, x, 0.2)); }) },
    { id: 'game.interiors.apart', title: 'Rooms sit far from the town and from each other; a position resolves to its room', test: () => { const os = ENTERABLE.map(roomOrigin); return os.every((o) => o.x > 1000) && os.every((o, i) => os.every((p, j) => i === j || Math.abs(o.x - p.x) >= 60)) && roomAt(spotIn('library', 2)) === 'library' && roomAt({ x: 0, z: 0 }) === null && roomAt(entranceOf('guild')) === 'guild'; } },
    { id: 'game.interiors.route', title: 'A minion heading for work inside walks to the street door, steps in, takes a spot for its activity; leaving, it walks to the exit and steps out', test: () => { const a = routeFor({ zone: null, want: 'guild', index: 3, activity: 'sleep' }); const b = routeFor({ zone: 'guild', want: 'guild', index: 3, activity: 'sleep' }); const c = routeFor({ zone: 'guild', want: null, street: { x: 5, z: 5 } }); const d = routeFor({ zone: 'guild', want: 'library' }); const e = routeFor({ zone: null, want: null, street: { x: 5, z: 5 } }); return a.arrive === 'enter' && a.target.x === streetDoor('guild').x && b.arrive === null && b.target.group === 'bunk' && b.target.activity === 'sleep' && c.arrive === 'leave' && c.target.x === exitOf('guild').x && d.arrive === 'leave' && e.target.x === 5 && routeFor({ zone: 'guild', want: 'guild', index: 0, activity: 'talk' }).target.group === 'plan'; } },
    { id: 'game.interiors.obstacles', title: 'Room walls leave the doorway open and block everywhere else', test: () => ENTERABLE.every((id) => { const walls = wallBoxes(id).filter((w) => w.wall !== 'stop'); const r = ROOMS[id]; const o = roomOrigin(id); const doorway = { x: o.x, z: o.z + r.d / 2 }; const corner = { x: o.x + r.w / 2 - 1, z: o.z + r.d / 2 }; return !walls.some((w) => inBox(doorway, w, 0.4)) && walls.some((w) => inBox(corner, w, 0.1)); }) && interiorObstacles().length > 80 }
];
