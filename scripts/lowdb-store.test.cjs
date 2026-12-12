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

test(':memory: stores stay independent of the registry', async () => {
  const a = await openStore(':memory:', { x: 1 });
  const b = await openStore(':memory:', { x: 2 });
  assert.notEqual(a, b);
  assert.equal(a.data.x, 1);
  assert.equal(b.data.x, 2);
});