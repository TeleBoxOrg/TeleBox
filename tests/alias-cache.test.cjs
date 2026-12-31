'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const Database = require('better-sqlite3');

const { AliasDB, getCachedAliasMap, invalidateAliasCache } = require('../src/utils/aliasDB.ts');

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alias-cache-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('getCachedAliasMap on non-existent path returns empty map without creating a file', (t) => {
  const dir = makeTempDir(t);
  const file = path.join(dir, 'alias.db');
  const map = getCachedAliasMap(file);
  assert.equal(map.size, 0);
  assert.equal(fs.existsSync(file), false);
});

test('getCachedAliasMap caches AliasDB contents and returns the same map on repeated reads', (t) => {
  const dir = makeTempDir(t);
  const file = path.join(dir, 'alias.db');
  const db = new AliasDB(file);
  t.after(() => db.close());
  db.set('h', 'help');

  const first = getCachedAliasMap(file);
  assert.equal(first.get('h'), 'help');
  assert.equal(first.size, 1);
  const second = getCachedAliasMap(file);
  assert.equal(second, first, 'unchanged DB must return the cached Map instance');
});

test('getCachedAliasMap reflects AliasDB set and del writes immediately', (t) => {
  const dir = makeTempDir(t);
  const file = path.join(dir, 'alias.db');
  const db = new AliasDB(file);
  t.after(() => db.close());
  db.set('h', 'help');

  assert.equal(getCachedAliasMap(file).get('h'), 'help');

  db.set('h', 'reload');
  const afterSet = getCachedAliasMap(file);
  assert.equal(afterSet.get('h'), 'reload');
  assert.notEqual(afterSet, undefined);

  assert.equal(db.del('h'), true);
  const afterDel = getCachedAliasMap(file);
  assert.equal(afterDel.has('h'), false);
  assert.equal(afterDel.size, 0);
});

test('getCachedAliasMap picks up external SQLite writes when mtime/size stamp changes', (t) => {
  const dir = makeTempDir(t);
  const file = path.join(dir, 'alias.db');
  const db = new AliasDB(file);
  db.set('h', 'help');
  db.close();

  const cached = getCachedAliasMap(file);
  assert.equal(cached.get('h'), 'help');

  const raw = new Database(file);
  raw.prepare('UPDATE aliases SET final = ? WHERE original = ?').run('ping', 'h');
  raw.close();

  // Ensure the file stamp differs regardless of filesystem mtime granularity.
  const future = new Date(Date.now() + 5000);
  fs.utimesSync(file, future, future);

  const refreshed = getCachedAliasMap(file);
  assert.equal(refreshed.get('h'), 'ping');
});

test('invalidateAliasCache forces a refresh and caches stay isolated per DB path', (t) => {
  const dir = makeTempDir(t);
  const fileA = path.join(dir, 'a.db');
  const fileB = path.join(dir, 'b.db');
  const a = new AliasDB(fileA);
  const b = new AliasDB(fileB);
  t.after(() => { a.close(); b.close(); });

  a.set('cmd', 'alpha');
  b.set('cmd', 'beta');
  assert.equal(getCachedAliasMap(fileA).get('cmd'), 'alpha');
  assert.equal(getCachedAliasMap(fileB).get('cmd'), 'beta');

  const mapA = getCachedAliasMap(fileA);
  invalidateAliasCache();
  assert.notEqual(getCachedAliasMap(fileA), mapA);
});
