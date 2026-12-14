'use strict';
// The programme record must stay honest: every test it cites has to exist, and a limited item may not be called live.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const programme = JSON.parse(fs.readFileSync(path.join(root, 'docs', 'data', 'programme.json'), 'utf8'));
const ledger = fs.readFileSync(path.join(root, 'docs', 'realm', 'FEATURES.md'), 'utf8');
const realmIds = new Set([...ledger.matchAll(/^\| \d+ \| `([^`]+)` \|/gm)].map((m) => m[1]));
const serverNames = new Set();
for (const f of fs.readdirSync(__dirname).filter((x) => /\.test\.(js|mjs)$/.test(x))) for (const m of fs.readFileSync(path.join(__dirname, f), 'utf8').matchAll(/\btest\(\s*(['"`])((?:\\.|(?!\1).)*)\1/g)) serverNames.add(m[2]);

test('programme record: every cited test exists in the realm ledger or the server suite', () => {
    const missing = [];
    for (const item of programme.items) for (const id of item.features) if (!realmIds.has(id) && !serverNames.has(id)) missing.push(`${item.n}: ${id}`);
    assert.deepEqual(missing, []);
});

test('programme record: live and built items have backing, built items say their limit, and the counts add up', () => {
    for (const item of programme.items) {
        if (item.status === 'live') { assert.ok(item.features.length, `#${item.n} is live without a test`); assert.equal(item.limit, null, `#${item.n} is live but has a limit`); }
        if (item.status === 'built') { assert.ok(item.features.length, `#${item.n} is built without a test`); assert.ok(item.limit && item.limit.length > 20, `#${item.n} is built without a stated limit`); }
        if (item.status !== 'live' && item.status !== 'built') assert.equal(item.features.length, 0, `#${item.n} has tests but is ${item.status}`);
    }
    assert.equal(programme.items.length, 1000);
    assert.equal(Object.values(programme.counts).reduce((a, b) => a + b, 0), 1000);
});

test('programme manifests: every manifest item and limit refers to a real programme item', () => {
    const dir = path.join(root, 'docs', 'data', 'manifests');
    for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.json'))) {
        const m = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
        for (const [n, rec] of Object.entries(m.items)) { const item = programme.items[Number(n) - 1]; assert.ok(item, `${f}: no item ${n}`); assert.equal(item.title, rec.title, `${f}: item ${n} title drifted`); assert.ok(rec.tests.length, `${f}: item ${n} has no tests`); }
        for (const l of m.limits) assert.ok(m.items[l.n], `${f}: limit for ${l.n} has no item`);
    }
});
