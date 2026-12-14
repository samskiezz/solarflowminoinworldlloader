/**
 * Town growth: Solarhaven expands as real work gets done.
 *
 * Build points come from things that actually happened – tasks the workforce
 * signed off, real sites pulled from the business, sites installed, the
 * population growing, the company index, and days lived. Points are spent on
 * expansion plots in the four corner blocks outside the suburb streets, one
 * plot after another: surveyed → foundation → frame → built. The plan is a
 * pure function of the points, so a reload shows the same town and more work
 * always means more town.
 *
 * Pure: no THREE, no DOM. growth-scene.js draws what plan() returns.
 */
import { DISTRICT, ROADS } from './town.js';
import { districtObstacles } from './layout.js';

export const STAGES = ['surveyed', 'foundation', 'frame', 'built'];
export const STAGE_COST = 2;                       // build points per stage
export const PLOT_COST = STAGE_COST * (STAGES.length - 1);
export const PLOT_SIZE = 12;

/** What gets built, in rotation. Homes dominate; every fourth plot is energy or civic. */
export const BUILDINGS = [
    { key: 'tripo/home_modern', name: 'Modern home', h: 6, colour: 0xe8dcc4 },
    { key: 'tripo/townhouse_industrial', name: 'Townhouse', h: 8, colour: 0xb5651d },
    { key: 'tripo/cottage_iron', name: 'Cottage', h: 5, colour: 0x9aa7b0 },
    { key: 'tripo/solar_array', name: 'Solar array', h: 3, colour: 0x1f3a6b, energy: true },
    { key: 'tripo/apartment_modern', name: 'Apartment block', h: 13, colour: 0xcfd6dd },
    { key: 'tripo/home_modern', name: 'Modern home', h: 6, colour: 0xf0e6d2 },
    { key: 'tripo/greenhouse', name: 'Greenhouse', h: 4, colour: 0x9fd8a8 },
    { key: 'tripo/battery_bank', name: 'Community battery', h: 3.5, colour: 0x3ddc84, energy: true },
    { key: 'tripo/townhouse_industrial', name: 'Townhouse', h: 8, colour: 0xa0522d },
    { key: 'tripo/cottage_iron', name: 'Cottage', h: 5, colour: 0x8fa0aa },
    { key: 'tripo/market_stall_awning', name: 'Corner shop', h: 4, colour: 0xc0392b },
    { key: 'tripo/wind_turbine', name: 'Wind turbine', h: 16, colour: 0xf2f2f2, energy: true },
    { key: 'tripo/apartment_modern', name: 'Apartment block', h: 13, colour: 0xd9dee4 },
    { key: 'tripo/water_tower', name: 'Water tower', h: 11, colour: 0x7f8c8d },
    { key: 'tripo/playground_swing', name: 'Playground', h: 3, colour: 0xf1c40f },
    { key: 'tripo/power_grid_substation', name: 'Substation', h: 5, colour: 0x566573, energy: true }
];

const QUARTERS = [{ id: 'ne', name: 'North-East Rise', sx: 1, sz: -1 }, { id: 'se', name: 'South-East Fields', sx: 1, sz: 1 }, { id: 'sw', name: 'South-West Grove', sx: -1, sz: 1 }, { id: 'nw', name: 'North-West Heights', sx: -1, sz: -1 }];
// Free land: outside the suburb streets (|x| > 138) and clear of the cross roads at |z| = 108, 156 and the ring road at 180/192.
const COLS = [148, 164]; const ROWS = [98, 122, 142, 168, 182];

const overlaps = (a, b, pad = 0) => Math.abs(a.x - b.x) < (a.w + b.w) / 2 + pad && Math.abs(a.z - b.z) < (a.d + b.d) / 2 + pad;

/** Every expansion lot, nearest the town first and spread evenly over the four quarters. */
export const GROWTH_LOTS = (() => {
    const blocked = [...districtObstacles(), ...DISTRICT.map((d) => ({ x: d.x, z: d.z, w: d.w + 6, d: d.d + 6 })), ...ROADS];
    const rings = [];
    for (const a of COLS) for (const b of ROWS) rings.push({ a, b, r: Math.hypot(a, b) });
    rings.sort((p, q) => p.r - q.r || p.a - q.a);
    const lots = [];
    for (const { a, b } of rings) for (const q of QUARTERS) {
        const lot = { x: q.sx * a, z: q.sz * b, w: PLOT_SIZE, d: PLOT_SIZE, quarter: q.id, quarterName: q.name };
        if (blocked.some((o) => overlaps(lot, o, 1))) continue;
        lot.facing = lot.x > 0 ? -Math.PI / 2 : Math.PI / 2; // door toward the town
        lots.push(lot);
    }
    return lots.map((l, i) => ({ ...l, id: `plot${i + 1}`, number: i + 1 }));
})();

/** Build points from what has really happened. Every input is a count; missing ones are zero. */
export function growthPoints({ days = 0, signoffs = 0, realSites = 0, installedSites = 0, population = 0, index = 0 } = {}) {
    const n = (v) => (Number.isFinite(v) && v > 0 ? v : 0);
    return Math.floor(n(days) * 0.5 + n(signoffs) + n(realSites) * 0.5 + n(installedSites) + Math.max(0, n(population) - 8) * 2 + n(index) * 0.2);
}

/** The inputs, read from the running world and (when loaded) the real business model. */
export function growthInputs(world, model = null) {
    const jobs = (world && world.jobs) || []; const real = jobs.filter((j) => j.real);
    const installed = (real.length ? real : jobs).filter((j) => ['claim', 'handover', 'complete'].includes(j.stage)).length;
    const wf = world && world.workforce ? world.workforce.stats || {} : {};
    return {
        days: world && world.clock ? Math.max(0, world.clock.day - 1) : 0,
        signoffs: wf.signoffs || 0,
        realSites: model && model.sites ? model.sites.length : real.length,
        installedSites: model ? (model.stats?.jobs?.installedSites || installed) : installed,
        population: world && world.agents ? world.agents.length : 0,
        index: world && typeof world.epoch === 'function' ? world.epoch(model).index || 0 : (world && world.stats ? world.stats.companyIndex || 0 : 0)
    };
}

/**
 * The town for a number of points. Plot i is worked on once plot i-1 has its
 * frame up, so two sites are usually live at once.
 */
export function plan(points = 0, { lots = GROWTH_LOTS } = {}) {
    const p = Math.max(0, Math.floor(points)); const plots = [];
    for (let i = 0; i < lots.length; i++) {
        const spent = Math.max(0, Math.min(PLOT_COST, p - i * PLOT_COST));
        const opens = i * PLOT_COST - STAGE_COST;                 // surveyed one stage before its turn
        if (p < opens) break;
        const stage = Math.floor(spent / STAGE_COST); const building = BUILDINGS[i % BUILDINGS.length];
        plots.push({ id: lots[i].id, number: lots[i].number, lot: lots[i], building, stage, stageName: STAGES[stage], progress: Math.round((spent / PLOT_COST) * 100) / 100, built: stage === STAGES.length - 1 });
    }
    const built = plots.filter((x) => x.built).length; const active = plots.find((x) => !x.built) || null;
    const full = built === lots.length;
    return { points: p, plots, built, total: lots.length, active, full, toNext: active ? (active.stage + 1) * STAGE_COST - Math.round(active.progress * PLOT_COST) : 0, quarters: QUARTERS.map((q) => ({ id: q.id, name: q.name, built: plots.filter((x) => x.built && x.lot.quarter === q.id).length })) };
}

/** What changed between two plans, as plain events: a plot was surveyed, moved a stage, or finished. */
export function changes(before, after) {
    const prev = new Map(((before && before.plots) || []).map((p) => [p.id, p.stage])); const out = [];
    for (const p of after.plots) {
        const was = prev.has(p.id) ? prev.get(p.id) : -1; if (p.stage === was) continue;
        const where = `plot ${p.number}, ${p.lot.quarterName}`;
        out.push({ id: p.id, plot: p, from: was, to: p.stage, kind: p.built ? 'built' : was < 0 ? 'surveyed' : 'stage', text: p.built ? `The town grew: ${p.building.name} finished on ${where}.` : was < 0 ? `New site surveyed for a ${p.building.name.toLowerCase()} on ${where}.` : `${p.building.name} on ${where}: ${p.stageName} done.` });
    }
    return out;
}

/** Solid boxes for steering: anything with a slab or more. */
export function growthObstacles(pl) { return ((pl && pl.plots) || []).filter((p) => p.stage >= 1).map((p) => ({ id: `growth:${p.id}`, x: p.lot.x, z: p.lot.z, w: PLOT_SIZE - 2, d: PLOT_SIZE - 2 })); }

/** Where a builder stands at a plot: just outside the footprint on the town side, spread by index. */
export function builderSpot(plot, index = 0) {
    const f = plot.lot.facing; const out = PLOT_SIZE / 2 + 1.6; const side = ((index % 3) - 1) * 2.4;
    return { x: plot.lot.x + Math.sin(f) * out + Math.cos(f) * side, z: plot.lot.z + Math.cos(f) * out - Math.sin(f) * side };
}

/**
 * Whether this minion goes to the live site instead of its usual place: by day,
 * with no job of its own, not asleep, and one minion in four (which four moves
 * on with each plot, so the whole crew takes turns). Returns the place or null.
 */
export function builderPlace(site, { agent = null, place = null, index = 0, hour = 12 } = {}) {
    if (!site || site.stage === 0 || site.built) return null;
    if (hour < 7 || hour >= 18) return null;
    if ((agent && agent.currentTask) || (place && place.activity === 'sleep')) return null;
    if (index % 4 !== site.number % 4) return null;
    return { place: 'site', position: builderSpot(site, Math.floor(index / 4)), activity: 'work', inside: null, label: `Building the ${site.building.name.toLowerCase()} on plot ${site.number}`, plotId: site.id };
}

export const FEATURES = [
    { id: 'game.growth.lots', title: 'Expansion lots fill the four corner blocks, clear of roads, districts and the skyline ring', test: () => { const clash = GROWTH_LOTS.filter((l) => [...districtObstacles(), ...ROADS].some((o) => overlaps(l, o))); const ids = new Set(GROWTH_LOTS.map((l) => l.id)); const quarters = new Set(GROWTH_LOTS.map((l) => l.quarter)); return GROWTH_LOTS.length >= 32 && !clash.length && ids.size === GROWTH_LOTS.length && quarters.size === 4 && Math.hypot(GROWTH_LOTS[0].x, GROWTH_LOTS[0].z) <= Math.hypot(GROWTH_LOTS[GROWTH_LOTS.length - 1].x, GROWTH_LOTS[GROWTH_LOTS.length - 1].z); } },
    { id: 'game.growth.points', title: 'Build points come from sign-offs, real sites, installs, population, index and days – never from nothing', test: () => { const zero = growthPoints({}); const a = growthPoints({ signoffs: 10 }); const b = growthPoints({ signoffs: 10, realSites: 40, installedSites: 12, population: 14, index: 50, days: 6 }); return zero === 0 && a === 10 && b === 10 + 20 + 12 + 12 + 10 + 3 && growthPoints({ signoffs: -5, days: NaN }) === 0; } },
    { id: 'game.growth.plan', title: 'Points build plots one stage at a time, the next site is surveyed while the last one is framed, and more points never un-build', test: () => { const p0 = plan(0); const p3 = plan(3); const p6 = plan(6); const p40 = plan(40); let mono = true; let last = -1; for (let i = 0; i <= GROWTH_LOTS.length * PLOT_COST + 5; i++) { const b = plan(i).plots.reduce((s, x) => s + x.stage, 0); if (b < last) mono = false; last = b; } const all = plan(GROWTH_LOTS.length * PLOT_COST); return p0.plots.length === 1 && p0.plots[0].stage === 0 && p3.plots[0].stageName === 'foundation' && p3.plots.length === 1 && plan(4).plots.length === 2 && p6.built === 1 && p6.active.id === 'plot2' && p40.built === 6 && mono && all.full && all.active === null; } },
    { id: 'game.growth.changes', title: 'Each survey, stage and finished building is reported once as the plan moves', test: () => { const c1 = changes(plan(0), plan(2)); const c2 = changes(plan(5), plan(6)); const none = changes(plan(9), plan(9)); const first = changes(null, plan(0)); return c1.length === 1 && c1[0].kind === 'stage' && c2.some((c) => c.kind === 'built' && /The town grew/.test(c.text)) && none.length === 0 && first.length === 1 && first[0].kind === 'surveyed'; } },
    { id: 'game.growth.builders', title: 'By day one idle minion in four walks to the live site and works on it; busy, sleeping and night-time minions do not', test: () => { const site = plan(9).active; const idx = site.number % 4; const yes = builderPlace(site, { agent: {}, place: { activity: 'idle' }, index: idx, hour: 10 }); const busy = builderPlace(site, { agent: { currentTask: { id: 1 } }, index: idx, hour: 10 }); const night = builderPlace(site, { agent: {}, index: idx, hour: 22 }); const asleep = builderPlace(site, { agent: {}, place: { activity: 'sleep' }, index: idx, hour: 10 }); const other = builderPlace(site, { agent: {}, index: idx + 1, hour: 10 }); const surveyed = builderPlace(plan(0).active, { agent: {}, index: 1, hour: 10 }); return Boolean(yes) && yes.plotId === site.id && yes.activity === 'work' && /Building the/.test(yes.label) && !busy && !night && !asleep && !other && !surveyed; } },
    { id: 'game.growth.inputs', title: 'Inputs are read from the world and the real business model', test: () => { const world = { jobs: [{ real: true, stage: 'complete' }, { real: true, stage: 'design' }, { stage: 'complete' }], workforce: { stats: { signoffs: 7 } }, clock: { day: 5 }, agents: new Array(10).fill(0), stats: { companyIndex: 25 } }; const a = growthInputs(world); const b = growthInputs(world, { sites: new Array(30).fill(0), stats: { jobs: { installedSites: 9 } } }); const spot = builderSpot(plan(0).plots[0], 1); const o = growthObstacles(plan(6)); return a.signoffs === 7 && a.realSites === 2 && a.installedSites === 1 && a.days === 4 && a.population === 10 && b.realSites === 30 && b.installedSites === 9 && Number.isFinite(spot.x) && o.length === 1 && growthInputs(null).signoffs === 0; } }
];
