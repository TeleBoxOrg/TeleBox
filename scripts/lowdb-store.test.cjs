'use strict';

// Run with Node 24: node scripts/run-tsx.cjs --test scripts/lowdb-store.test.cjs
// Guards the lowdb 8 store layer: legacy .json migration, mutable data +
// write(), native update() drafts, one-open-per-file registry, compaction.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { openStore } = require('../src/utils/lowdbStore.ts');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'lowdb-store-'));
}

test('openStore seeds defaults and round-trips mutable data + write()', async () => {
  const dir = tmpDir();
  try {
    const file = path.join(dir, 'cfg.json');
    const db = await openStore(file, { hits: 0, list: [] });
    assert.deepEqual(db.data, { hits: 0, list: [] });
    db.data.hits += 1;
    db.data.list.push('a');
    await db.write();
    const again = await openStore(file, { hits: 0, list: [] });
    assert.equal(again.data.hits, 1);
    assert.deepEqual(again.data.list, ['a']);
    assert.ok(fs.existsSync(path.join(dir, 'cfg.jsonl')));
    again.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('legacy lowdb 7 .json files migrate to the JSONL snapshot', async () => {
  const dir = tmpDir();
  try {
    const legacy = path.join(dir, 'old.json');
    fs.writeFileSync(legacy, JSON.stringify({ users: { u1: { n: 3 } } }, null, 2));
    const db = await openStore(legacy, { users: {} });
    assert.deepEqual(db.data.users, { u1: { n: 3 } });
    assert.ok(!fs.existsSync(legacy), 'legacy file removed after migration');
    const jsonl = path.join(dir, 'old.jsonl');
    const lines = fs.readFileSync(jsonl, 'utf8').trim().split('\n');
    assert.equal(lines.length, 1, 'snapshot is a single line');
    assert.deepEqual(JSON.parse(lines[0]), { users: { u1: { n: 3 } } });
    db.data.users.u1.n = 4;
    await db.write();
    const reopened = await openStore(legacy, { users: {} });
    assert.equal(reopened.data.users.u1.n, 4);
    reopened.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('native update() drafts persist and refresh data', async () => {
  const dir = tmpDir();
  try {
    const db = await openStore(path.join(dir, 'd.json'), { tasks: [] });
    db.update((draft) => {
      draft.tasks.push({ id: 1, done: false });
    });
    assert.equal(db.data.tasks.length, 1);
    const again = await openStore(path.join(dir, 'd.json'), { tasks: [] });
    assert.equal(again.data.tasks[0].id, 1);
    again.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('one open per file: registry returns the live store', async () => {
  const dir = tmpDir();
  try {
    const file = path.join(dir, 'same.json');
    const a = await openStore(file, { v: 1 });
    const b = await openStore(file, { v: 99 });
    assert.equal(a, b);
    a.data.v = 2;
    await a.write();
    assert.equal(b.data.v, 2);
    a.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('close() compacts the patch log to one snapshot line', async () => {
  const dir = tmpDir();
  try {
    const file = path.join(dir, 'c.json');
    const db = await openStore(file, { n: 0 });
    for (let i = 1; i <= 5; i++) {
      db.data.n = i;
      await db.write();
    }
    const jsonl = path.join(dir, 'c.jsonl');
    assert.ok(fs.readFileSync(jsonl, 'utf8').trim().split('\n').length > 1);
    db.close();
    const lines = fs.readFileSync(jsonl, 'utf8').trim().split('\n');
    assert.equal(lines.length, 1);
    assert.deepEqual(JSON.parse(lines[0]), { n: 5 });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('repeated small writes append minimal ops, not whole-state copies', async () => {
  const dir = tmpDir();
  try {
    const file = path.join(dir, 'big.json');
    const db = await openStore(file, { cache: { a: { n: 0 }, b: { n: 0 } } });
    for (let i = 1; i <= 30; i++) {
      db.data.cache.a.n = i;
      await db.write();
    }
    const jsonl = path.join(dir, 'big.jsonl');
    const size = fs.statSync(jsonl).size;
    assert.ok(size < 8192, `log stayed small, got ${size} bytes`);
    const again = await openStore(file, { cache: {} });
    assert.equal(again.data.cache.a.n, 30);
    assert.equal(again.data.cache.b.n, 0);
    again.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('plain snapshots survive a root replace; stale views degrade to undefined', async () => {
  const dir = tmpDir();
  try {
    const file = path.join(dir, 't.json');
    const db = await openStore(file, { a: { _updatedAt: 7 }, b: { _updatedAt: 8 } });
    const snapshot = JSON.parse(JSON.stringify(db.data));
    const staleView = { ...db.data };
    db.data = {};
    assert.equal(snapshot.a._updatedAt, 7);
    assert.equal(staleView.a?._updatedAt, undefined);
    db.data.a = { _updatedAt: snapshot.a._updatedAt || 0 };
    await db.write();
    const again = await openStore(file, {});
    assert.equal(again.data.a._updatedAt, 7);
    again.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('mutating a nested view keeps its own keys when spread and saved', async () => {
  const dir = tmpDir();
  try {
    const file = path.join(dir, 'users.json');
    const db = await openStore(file, { users: {} });
    db.data.users.u1 = { user_id: 1, is_enabled: false, mode: 'time' };
    await db.write();

    // autochangename sequence: read view, mutate field, spread, save
    const settings = db.data.users.u1;
    settings.is_enabled = true;
    assert.equal(settings.user_id, 1);
    assert.deepEqual(Object.keys(settings).sort(), ['is_enabled', 'mode', 'user_id']);
    db.data.users.u1 = { ...settings };
    await db.write();

    const again = await openStore(file, { users: {} });
    assert.deepEqual(again.data.users.u1, { user_id: 1, is_enabled: true, mode: 'time' });
    assert.equal(again.data.users.u1.users, undefined, 'root keys must not leak into nested object');
    again.close();
    db.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('direct nested mutations persist without flattening or root leakage', async () => {
  const dir = tmpDir();
  try {
    const file = path.join(dir, 'nested.json');
    const db = await openStore(file, {
      users: { u1: { id: 1, profile: { name: 'x', tags: ['a'] } }, u2: { id: 2 } },
      keep: { n: 1 },
    });
    db.data.users.u1.profile.name = 'y';
    db.data.users.u1.profile.tags.push('b');
    assert.equal(db.data.users.u1.id, 1);
    assert.deepEqual(db.data.users.u2, { id: 2 });
    assert.deepEqual(db.data.keep, { n: 1 });
    // JSON.stringify / spread must see pending overlay mutations at any depth
    assert.equal(JSON.parse(JSON.stringify(db.data)).users.u1.profile.name, 'y');
    assert.deepEqual(JSON.parse(JSON.stringify(db.data.users.u1)).profile.tags, ['a', 'b']);
    await db.write();

    const again = await openStore(file, {});
    assert.deepEqual(again.data.users.u1, { id: 1, profile: { name: 'y', tags: ['a', 'b'] } });
    assert.deepEqual(again.data.users.u2, { id: 2 });
    assert.deepEqual(again.data.keep, { n: 1 });
    again.close();
    db.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('replacing a parent clears stale child overlay views', async () => {
  const dir = tmpDir();
  try {
    const file = path.join(dir, 'replace.json');
    const db = await openStore(file, { users: {} });
    db.data.users.u1 = { id: 1, name: 'old' };
    await db.write();
    const child = db.data.users.u1;
    child.name = 'pending';
    db.data.users.u1 = { id: 1, name: 'new' };
    assert.equal(db.data.users.u1.name, 'new');
    assert.equal(child.name, 'new');
    await db.write();
    const again = await openStore(file, {});
    assert.deepEqual(again.data.users.u1, { id: 1, name: 'new' });
    again.close();
    db.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('lowdb/node compat exposes JSONFilePreset and Low for legacy plugins', async () => {
  const dir = tmpDir();
  try {
    const { JSONFilePreset, Low, JSONFile } = require("lowdb/node");
    const preset = await JSONFilePreset(path.join(dir, 'preset.json'), { n: 0 });
    preset.data.n = 2;
    await preset.write();

    const low = new Low(new JSONFile(path.join(dir, 'low.json')), { n: 0, list: [] });
    await low.read();
    low.data.n += 1;
    low.data.list.push('a');
    await low.write();

    const checkPreset = await JSONFilePreset(path.join(dir, 'preset.json'), { n: 0 });
    assert.equal(checkPreset.data.n, 2);
    const checkLow = new Low(new JSONFile(path.join(dir, 'low.json')), { n: 0, list: [] });
    await checkLow.read();
    assert.deepEqual(JSON.parse(JSON.stringify(checkLow.data)), { n: 1, list: ['a'] });
    checkPreset.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test(':memory: stores stay independent of the registry', async () => {
  const a = await openStore(':memory:', { x: 1 });
  const b = await openStore(':memory:', { x: 2 });
  assert.notEqual(a, b);
  assert.equal(a.data.x, 1);
  assert.equal(b.data.x, 2);
});

test('mutating a proxied array/object in place and reassigning it persists minimal ops', async () => {
  const dir = tmpDir();
  try {
    const file = path.join(dir, 'pmcaptcha.json');
    const jsonl = path.join(dir, 'pmcaptcha.jsonl');
    const db = await openStore(file, {
      whitelist_user_ids: [],
      verified_users: [{ id: 1, name: 'alice' }],
    });

    // Common plugin pattern: read view, push/update in place, reassign same view
    const list = db.data.verified_users;
    list.push({ id: 2, name: 'bob' });
    db.data.verified_users = list;
    await db.write();

    assert.equal(db.data.verified_users.length, 2);
    assert.equal(db.data.verified_users[1].id, 2);

    const lines = fs.readFileSync(jsonl, 'utf8').trim().split('\n');
    const ops = JSON.parse(lines[lines.length - 1]);
    assert.ok(
      !ops.some((op) => op.op === 'replace' && op.path === '/verified_users'),
      'self-reassignment should not rewrite the entire array',
    );

    const list2 = db.data.verified_users;
    list2[1] = { id: 2, name: 'bob-updated' };
    db.data.verified_users = list2;
    await db.write();

    const wl = db.data.whitelist_user_ids;
    wl.push(42);
    db.data.whitelist_user_ids = wl;
    await db.write();

    db.close();
    const reopened = await openStore(file, { whitelist_user_ids: [], verified_users: [] });
    assert.deepEqual(JSON.parse(JSON.stringify(reopened.data)), {
      whitelist_user_ids: [42],
      verified_users: [
        { id: 1, name: 'alice' },
        { id: 2, name: 'bob-updated' },
      ],
    });
    reopened.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('reassigning a parent or root with references to pending child overlay mutations keeps them', async () => {
  const dir = tmpDir();
  try {
    const file = path.join(dir, 'nested-reassign.json');
    const db = await openStore(file, {
      nested: { a: 1, items: [10] },
      users: [{ id: 1, name: 'old' }, { id: 2, name: 'drop' }],
      extra: 0,
    });

    // Mutate nested child then assign a new parent referencing that child view
    db.data.nested.items.push(20);
    db.data.nested = { a: 2, items: db.data.nested.items };
    await db.write();

    // Mutate element then assign a filtered array containing the element proxy
    db.data.users[0].name = 'edited';
    db.data.users = db.data.users.filter((u) => u.id === 1);
    await db.write();

    // Mutate pending state then reassign root via store.data setter
    db.data.nested.items.push(30);
    db.data = { ...db.data, extra: 7 };
    await db.write();

    db.close();
    const reopened = await openStore(file, { nested: { a: 0, items: [] }, users: [], extra: 0 });
    assert.deepEqual(JSON.parse(JSON.stringify(reopened.data)), {
      nested: { a: 2, items: [10, 20, 30] },
      users: [{ id: 1, name: 'edited' }],
      extra: 7,
    });
    reopened.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});