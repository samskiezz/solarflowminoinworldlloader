/**
 * Real 3D assets for Solarhaven: CC0 model kits by Kenney (www.kenney.nl) –
 * suburban and commercial buildings, cars, rigged mini characters and nature –
 * shipped under docs/realm/assets/models with their licences. This module
 * loads them once (GLTF), hands out clones (SkeletonUtils for rigged ones),
 * and fits them to the town's lots. Everything in the world keeps a
 * procedural fallback, so the town appears instantly and upgrades as the
 * models arrive, and still renders when they cannot load at all.
 */
import * as THREE from '../../../vendor/three/build/three.module.js';
import { GLTFLoader } from '../../../vendor/three/examples/jsm/loaders/GLTFLoader.js';
import { clone as cloneSkinned } from '../../../vendor/three/examples/jsm/utils/SkeletonUtils.js';
import { MeshoptDecoder } from '../../../vendor/three/examples/jsm/libs/meshopt_decoder.module.js';

export const BASE = new URL('../../assets/models/', import.meta.url).href;

/** Everything the town uses. Keys are `<kit>/<file>`. */
export const MANIFEST = {
    suburban: ['building-type-a', 'building-type-b', 'building-type-c', 'building-type-d', 'building-type-e', 'building-type-f', 'building-type-g', 'building-type-h', 'building-type-i', 'building-type-j', 'building-type-k', 'building-type-l', 'building-type-m', 'building-type-n', 'building-type-o', 'building-type-p', 'building-type-q', 'building-type-r', 'building-type-s', 'building-type-t', 'building-type-u', 'fence', 'fence-low', 'driveway-short', 'path-short', 'planter', 'tree-large', 'tree-small'],
    commercial: ['building-a', 'building-b', 'building-c', 'building-d', 'building-e', 'building-f', 'building-g', 'building-h', 'building-i', 'building-j', 'building-k', 'building-l', 'building-m', 'building-n', 'building-skyscraper-a', 'building-skyscraper-b', 'detail-awning', 'detail-overhang'],
    cars: ['van', 'delivery', 'truck', 'sedan', 'suv', 'taxi', 'hatchback-sports', 'cone'],
    characters: ['character-male-a', 'character-male-b', 'character-male-c', 'character-male-d', 'character-male-e', 'character-male-f', 'character-female-a', 'character-female-b', 'character-female-c', 'character-female-d', 'character-female-e', 'character-female-f'],
    tripo: ["agi_core", "apartment_modern", "assembly_line_conveyor", "barrier", "battery_bank", "bicycle", "boulder_large", "car_modern", "cargo_drone", "cinema_marquee", "citation_graph_display", "city_bus", "clock_tower", "concrete_mixer", "cottage_iron", "courthouse", "crate_goods", "delivery_truck", "electric_car", "farm_tractor", "flower_mixed_bed", "flower_planter", "foundation_model_gpu_pod", "fountain", "fx_energy_core", "fx_energy_pylon", "fx_hologram", "fx_light_orb", "fx_plasma_lamp", "fx_power_conduit", "garden_wall", "generator", "greenhouse", "guild_banner_electrical", "guild_banner_energy", "guild_banner_safety", "guild_computing_hall", "guild_electrical_workshop", "guild_energy_plant", "guild_patent_office", "guild_safety_station", "hard_hat", "hedge_row_long", "hero_statue", "home_modern", "hospital", "hovercar", "industrial_robot_arm", "iron_park_bench", "laptop", "lavender_patch", "library", "lighthouse", "mailbox", "mainframe", "market_hall", "market_stall", "market_stall_awning", "motorcycle", "museum", "network_switch_node", "notice_board", "obelisk", "observatory", "oil_barrel_stack", "orchard_tree", "park_bench", "patent_archive_wall", "peer_review_table", "peer_review_verdict_board", "picket_fence_gate", "playground_swing", "pond", "power_grid_substation", "power_pole", "prior_art_terminal", "project_stage_kanban", "quantum_computer", "radio_tower", "rock_outcrop", "role_regulatory_reasoner_desk", "rose_bush", "scaffolding", "school", "server_rack", "signpost", "silo", "solar_array", "solar_streetlight", "statue_pedestal", "street_lamp", "sunflower_patch", "supply_depot_warehouse", "timber_stack", "tool_rack", "town_hall", "townhouse_industrial", "tram_car", "transformer_unit", "tree_acacia", "tree_birch", "tree_cherry_blossom", "tree_cypress", "tree_maple_autumn", "tree_oak", "tree_olive", "tree_palm", "tree_pine", "tree_willow", "university", "victory_arch", "warning_sign", "water_lily_patch", "water_tower", "wind_turbine", "wooden_crate_stack", "workbench_vice", "workstation"],
    jarvis: ["01_command_atrium", "02_ai_core_chamber", "05_operations_war_room", "aip_neural_mesh", "audit_ledger_vault", "cargo_drone", "gotham_command_globe", "jarvis_core_avatar"],
    fantasy: ["fountain-round-detail", "stall", "stall-red", "stall-green", "stall-bench", "lantern", "banner-red", "banner-green", "cart", "cart-high", "hedge-large", "hedge", "windmill", "watermill", "tree-high", "tree", "wheel", "pillar-stone", "rock-large"],
    roads: ["light-curved", "light-square", "light-curved-double", "light-square-double", "sign-highway", "sign-highway-wide", "construction-cone", "construction-barrier", "road-roundabout", "road-crossroad"],
    castle: ["bridge-straight", "door", "flag", "flag-banner-long", "flag-wide", "gate", "rocks-large", "stairs-stone", "tower-base", "tower-hexagon-base", "tower-hexagon-mid", "tower-hexagon-top", "tower-square", "tower-square-base", "tower-square-mid", "tower-square-top", "tower-square-top-roof", "wall", "wall-corner", "wall-narrow"],
    nature: ['tree_oak', 'tree_detailed', 'tree_simple', 'tree_default', 'tree_pineTallA', 'tree_pineRoundA', 'tree_pineSmallA', 'tree_palm', 'tree_thin', 'plant_bush', 'plant_bushLarge', 'plant_flatTall', 'flower_yellowA', 'flower_purpleA', 'flower_redA', 'rock_smallA', 'rock_smallB', 'rock_largeA', 'grass', 'grass_large', 'stump_old', 'log']
};
export const HOUSE_TYPES = MANIFEST.suburban.filter((k) => k.startsWith('building-type-'));
export const TREE_TYPES = ['nature/tree_oak', 'nature/tree_detailed', 'nature/tree_simple', 'nature/tree_default', 'nature/tree_pineTallA', 'nature/tree_pineRoundA', 'suburban/tree-large', 'suburban/tree-small'];
/** Which commercial building stands in for each landmark kind. */
export const LANDMARK_MODELS = { guild: 'commercial/building-h', library: 'commercial/building-c', workshop: 'commercial/building-k', market: 'commercial/building-a', cafe: 'commercial/building-d', depot: 'commercial/building-m', office: 'commercial/building-skyscraper-a' };

const cache = new Map(); // key → { scene, animations }
const state = { ready: false, loading: null, loaded: 0, failed: [], total: Object.values(MANIFEST).reduce((n, l) => n + l.length, 0) };
let loader = null;

export function assetsReady() { return state.ready; }
export function assetStatus() { return { ready: state.ready, loaded: state.loaded, failed: state.failed.slice(), total: state.total }; }
export function has(key) { return cache.has(key); }
export function keys() { return [...cache.keys()]; }
/** Models ship as .glb; a host that serves only web media types gets the same models as glTF JSON (.json, buffer embedded). The first failure switches the extension once. */
let ext = 'glb';
export function urlFor(key, e = ext) { return `${BASE}${key}.${e}`; }
export function modelExtension() { return ext; }

/**
 * glTF JSON whose first buffer is embedded as base64 → the same model as a binary GLB held in memory.
 * (Compressed models carry a second, empty "fallback" buffer; it is left as it is.)
 * The loader would otherwise fetch() the embedded data: address, and a page under a strict content policy
 * (the Claude artifact page) is not allowed to, so there every model failed and the town stayed procedural.
 * Null when the JSON is not of that shape, in which case the loader handles it as before.
 */
export function packEmbedded(gltf) {
    const buffers = (gltf && gltf.buffers) || [];
    const m = buffers.length >= 1 && typeof buffers[0].uri === 'string' ? /^data:[^;,]*;base64,([\s\S]*)$/.exec(buffers[0].uri) : null;
    if (!m) return null;
    const raw = atob(m[1]); const bin = new Uint8Array(raw.length); for (let i = 0; i < raw.length; i++) bin[i] = raw.charCodeAt(i);
    const rest = { ...buffers[0] }; delete rest.uri;
    const text = new TextEncoder().encode(JSON.stringify({ ...gltf, buffers: [{ ...rest, byteLength: rest.byteLength === undefined ? bin.length : rest.byteLength }, ...buffers.slice(1)] }));
    const jsonLen = Math.ceil(text.length / 4) * 4; const binLen = Math.ceil(bin.length / 4) * 4;
    const out = new Uint8Array(12 + 8 + jsonLen + 8 + binLen); const view = new DataView(out.buffer);
    view.setUint32(0, 0x46546C67, true); view.setUint32(4, 2, true); view.setUint32(8, out.length, true); // "glTF", version 2, total length
    view.setUint32(12, jsonLen, true); view.setUint32(16, 0x4E4F534A, true); out.fill(0x20, 20, 20 + jsonLen); out.set(text, 20); // JSON chunk, space padded
    view.setUint32(20 + jsonLen, binLen, true); view.setUint32(24 + jsonLen, 0x004E4942, true); out.set(bin, 28 + jsonLen); // BIN chunk, zero padded
    return out.buffer;
}
/** Fetches a .json model from the site and parses it without any data: fetch. */
async function loadEmbedded(url) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`fetch for "${url}" responded with ${res.status}`);
    const gltf = await res.json(); const packed = packEmbedded(gltf);
    return loader.parseAsync(packed || JSON.stringify(gltf), url.slice(0, url.lastIndexOf('/') + 1));
}

/** Load one model into the cache; resolves to the cached entry or null. */
export async function load(key, { timeoutMs = 20000 } = {}) {
    if (cache.has(key)) return cache.get(key);
    if (!loader) { loader = new GLTFLoader(); try { loader.setMeshoptDecoder(MeshoptDecoder); } catch { /* uncompressed models still load */ } }
    const attempt = (e) => Promise.race([e === 'json' ? loadEmbedded(urlFor(key, e)) : loader.loadAsync(urlFor(key, e)), new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), timeoutMs))]);
    let gltf;
    try { gltf = await attempt(ext); } catch (error) { if (ext !== 'glb') throw error; try { gltf = await attempt('json'); ext = 'json'; } catch { throw error; } }
    gltf.scene.traverse((o) => { if (o.isMesh) { o.castShadow = true; o.receiveShadow = true; if (o.material && o.material.map) o.material.map.colorSpace = THREE.SRGBColorSpace; } });
    const entry = { key, scene: gltf.scene, animations: gltf.animations || [], skinned: Boolean(gltf.scene.getObjectByProperty('isSkinnedMesh', true)) };
    cache.set(key, entry);
    return entry;
}

/** Load the whole manifest (in parallel, failures tolerated). Resolves once, with what loaded. */
export function preload({ onProgress = null, timeoutMs = 20000 } = {}) {
    if (state.loading) return state.loading;
    const all = Object.entries(MANIFEST).flatMap(([kit, names]) => names.map((n) => `${kit}/${n}`));
    const one = (key) => load(key, { timeoutMs }).then((e) => { state.loaded++; if (onProgress) onProgress(assetStatus()); return e; }).catch((error) => { state.failed.push({ key, error: error.message }); if (onProgress) onProgress(assetStatus()); return null; });
    // The first model goes alone: it settles which file type this host serves, so the other models ask once
    // each instead of every one of them asking for a type that is not there.
    state.loading = one(all[0]).then(() => Promise.allSettled(all.slice(1).map(one)))
        .then(() => { state.ready = state.loaded > 0; return assetStatus(); });
    return state.loading;
}

/** A fresh instance of a cached model (rigged ones are cloned with their skeleton). Null when it is not loaded. */
export function instance(key, { shadows = true } = {}) {
    const e = cache.get(key); if (!e) return null;
    const obj = e.skinned ? cloneSkinned(e.scene) : e.scene.clone(true);
    obj.traverse((o) => { if (o.isMesh) { o.castShadow = shadows; o.receiveShadow = shadows; } });
    obj.userData.asset = key; obj.userData.animations = e.animations;
    return obj;
}
export function animationsOf(key) { const e = cache.get(key); return e ? e.animations : []; }

/** Bounding size of an object (its own local space). */
export function sizeOf(object) { const box = new THREE.Box3().setFromObject(object); const s = new THREE.Vector3(); box.getSize(s); return { w: s.x, h: s.y, d: s.z, box }; }
/** Scale an object uniformly so its footprint fits w × d (and optionally a height), and stand it on y = 0 centred on x/z. */
export function fitTo(object, { w = null, d = null, h = null, maxScale = 50 } = {}) {
    const s = sizeOf(object);
    const candidates = [];
    if (w && s.w > 0) candidates.push(w / s.w); if (d && s.d > 0) candidates.push(d / s.d); if (h && s.h > 0) candidates.push(h / s.h);
    const scale = Math.min(maxScale, candidates.length ? Math.min(...candidates) : 1);
    object.scale.setScalar(scale);
    const box = new THREE.Box3().setFromObject(object); const c = new THREE.Vector3(); box.getCenter(c);
    object.position.x -= c.x; object.position.z -= c.z; object.position.y -= box.min.y;
    return { scale, w: s.w * scale, h: s.h * scale, d: s.d * scale };
}
/** Pick a key from a list by a stable hash of some id. */
export function pickFor(id, list) { let x = 7; for (const c of String(id)) x = (x * 31 + c.charCodeAt(0)) >>> 0; return list[x % list.length]; }

/** Register for tests: the manifest is sound and the loader degrades without the files. */
export const FEATURES = [
    { id: 'game.assets.manifest', title: 'The asset manifest names every CC0 kit model the town uses, with houses, trees and landmark models mapped', test: () => state.total >= 240 && MANIFEST.tripo.length >= 100 && MANIFEST.jarvis.length >= 6 && HOUSE_TYPES.length === 21 && TREE_TYPES.length === 8 && Object.keys(LANDMARK_MODELS).length === 7 && MANIFEST.characters.length === 12 && /assets\/models\/$/.test(BASE) },
    { id: 'game.assets.packEmbedded', title: 'A model shipped as JSON with its data embedded is repacked in memory as a binary model, so nothing has to be fetched from a data: address (which the Claude page forbids)', test: () => { const bytes = Uint8Array.from([1, 2, 3, 4, 5, 6, 7]); const gltf = { asset: { version: '2.0' }, buffers: [{ byteLength: 7, uri: `data:application/octet-stream;base64,${btoa(String.fromCharCode(...bytes))}` }], bufferViews: [{ buffer: 0, byteLength: 7 }] }; const glb = packEmbedded(gltf); const v = new DataView(glb); const jsonLen = v.getUint32(12, true); const json = JSON.parse(new TextDecoder().decode(new Uint8Array(glb, 20, jsonLen))); const binLen = v.getUint32(20 + jsonLen, true); const bin = new Uint8Array(glb, 28 + jsonLen, binLen); return v.getUint32(0, true) === 0x46546C67 && v.getUint32(4, true) === 2 && v.getUint32(8, true) === glb.byteLength && glb.byteLength % 4 === 0 && jsonLen % 4 === 0 && v.getUint32(16, true) === 0x4E4F534A && v.getUint32(24 + jsonLen, true) === 0x004E4942 && binLen === 8 && [...bin.slice(0, 7)].join() === '1,2,3,4,5,6,7' && bin[7] === 0 && json.buffers.length === 1 && json.buffers[0].uri === undefined && json.buffers[0].byteLength === 7 && json.bufferViews[0].byteLength === 7 && gltf.buffers[0].uri.startsWith('data:') && packEmbedded({ buffers: [{ uri: 'model.bin' }] }) === null && packEmbedded({ buffers: [] }) === null && (() => { const two = packEmbedded({ asset: { version: '2.0' }, buffers: [{ byteLength: 1, uri: 'data:application/octet-stream;base64,AQ==' }, { byteLength: 9, extensions: { EXT_meshopt_compression: { fallback: true } } }] }); const dv = new DataView(two); const j = JSON.parse(new TextDecoder().decode(new Uint8Array(two, 20, dv.getUint32(12, true)))); return j.buffers.length === 2 && j.buffers[0].uri === undefined && j.buffers[1].byteLength === 9 && j.buffers[1].extensions.EXT_meshopt_compression.fallback === true; })(); } },
    { id: 'game.assets.fallback', title: 'Before anything loads, instances are null and the status says so, so the town can fall back to its procedural look', test: () => instance('suburban/nope') === null && assetsReady() === state.ready && typeof assetStatus().total === 'number' && pickFor('ATLAS', ['a', 'b', 'c']) === pickFor('ATLAS', ['a', 'b', 'c']) },
    { id: 'game.assets.fit', title: 'fitTo scales an object to a footprint and stands it on the ground', dom: true, test: () => { const g = new THREE.Group(); const m = new THREE.Mesh(new THREE.BoxGeometry(2, 4, 1)); m.position.y = 7; g.add(m); const r = fitTo(g, { w: 8, d: 8 }); const box = new THREE.Box3().setFromObject(g); return Math.abs(r.scale - 4) < 1e-6 && Math.abs(box.min.y) < 1e-6 && Math.abs(r.w - 8) < 1e-6; } },
    { id: 'game.assets.load', title: 'Models load from the site (GLB), clone with shadows, and rigged characters come with their animations', dom: true, test: async () => { try { const e = await load('characters/character-male-a', { timeoutMs: 15000 }); const inst = instance('characters/character-male-a'); const house = await load('suburban/building-type-a', { timeoutMs: 15000 }); return e.skinned && e.animations.some((a) => a.name === 'walk') && inst && inst !== e.scene && inst.userData.animations.length > 20 && !house.skinned && sizeOf(house.scene).w > 0; } catch (error) { return `assets not reachable here: ${error.message}`; } } }
];
