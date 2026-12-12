'use strict';

// Run with Node 24: node --test scripts/lowdb-compat.test.cjs
// Regression guard for the lowdb 8 crash-loop: lowdb 8 rewrote the core
// (open()/JSONL/proxies) and dropped both the "./node" subpath export and
// the Low/JSONFile/JSONFilePreset API. src/ and plugins/ import lowdb/node
// in 20+ modules, so a major bump kills the bot at boot with
// ERR_PACKAGE_PATH_NOT_EXPORTED. lowdb stays on 7.x (see dependabot ignore).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

test('lowdb exposes the node adapter subpath used across src/ and plugins/', () => {
  const node = require('lowdb/node');
  assert.equal(typeof node.JSONFilePreset, 'function');
  assert.equal(typeof node.JSONFile, 'function');
  const { Low } = require('lowdb');
  assert.equal(typeof Low, 'function');
});

test('JSONFilePreset round-trips data through the real adapter', async () => {
  const { JSONFilePreset } = require('lowdb/node');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lowdb-compat-'));
  const file = path.join(dir, 'db.json');
  try {
    const db = await JSONFilePreset(file, { hits: 0 });
    db.data.hits += 1;
    await db.write();
    const again = await JSONFilePreset(file, { hits: 0 });
    assert.equal(again.data.hits, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});