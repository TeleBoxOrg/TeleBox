'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');

const REGISTRY = Symbol.for('telebox.startupHooks');
const modPath = require.resolve('../src/utils/startupHooks.ts');
const { registerStartupHook, runStartupHooks } = require('../src/utils/startupHooks.ts');

function cleanupNames(t, names) {
  t.after(() => {
    const map = globalThis[REGISTRY];
    if (map) {
      for (const name of names) map.delete(name);
    }
  });
}

test('runStartupHooks resolves with zero registered hooks (no-op)', async () => {
  assert.equal(globalThis[REGISTRY]?.size || 0, 0);
  await assert.doesNotReject(() => runStartupHooks());
});

test('register + run invokes hooks in insertion order and cleans up', async (t) => {
  const names = ['tb-sh-test-a', 'tb-sh-test-b'];
  cleanupNames(t, names);
  const calls = [];
  registerStartupHook(names[0], () => { calls.push('a'); });
  registerStartupHook(names[1], async () => { calls.push('b'); });

  await runStartupHooks();
  // Give scheduled hooks a microtask turn to complete side effects.
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(calls, ['a', 'b']);
});

test('re-registering the same name replaces previous hook (no duplicates)', async (t) => {
  const name = 'tb-sh-test-replace';
  cleanupNames(t, [name]);
  const calls = [];
  registerStartupHook(name, () => { calls.push('old'); });
  registerStartupHook(name, () => { calls.push('new'); });
  assert.equal(globalThis[REGISTRY].size, 1);

  await runStartupHooks();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(calls, ['new']);
});

test('sync throw and async rejection in one hook do not stop other hooks and log warnings', async (t) => {
  const names = ['tb-sh-test-throw', 'tb-sh-test-reject', 'tb-sh-test-ok'];
  cleanupNames(t, names);
  const warnings = [];
  const origWarn = console.warn;
  console.warn = (...args) => { warnings.push(args); };
  t.after(() => { console.warn = origWarn; });

  const calls = [];
  registerStartupHook(names[0], () => { throw new Error('sync-boom'); });
  registerStartupHook(names[1], async () => { throw new Error('async-boom'); });
  registerStartupHook(names[2], () => { calls.push('survived'); });

  await runStartupHooks();
  await new Promise((r) => setImmediate(r));

  assert.deepEqual(calls, ['survived']);
  assert.equal(warnings.length, 2);
  const warnByName = new Map(warnings.map((w) => [w[0], w[1]]));
  assert.equal(warnByName.get('[RUNTIME] tb-sh-test-throw:').message, 'sync-boom');
  assert.equal(warnByName.get('[RUNTIME] tb-sh-test-reject:').message, 'async-boom');
});

test('fire-and-forget semantics: runStartupHooks resolves before slow hook finishes', async (t) => {
  const name = 'tb-sh-test-deferred';
  cleanupNames(t, [name]);

  let resolveDeferred;
  const gate = new Promise((r) => { resolveDeferred = r; });
  let started = false;
  let finished = false;

  registerStartupHook(name, async () => {
    started = true;
    await gate;
    finished = true;
  });

  await runStartupHooks();
  // Hook has been invoked (scheduled in an earlier microtask), but its deferred
  // work has NOT completed and did not block runStartupHooks().
  assert.equal(started, true);
  assert.equal(finished, false);

  resolveDeferred();
  await new Promise((r) => setImmediate(r));
  assert.equal(finished, true);
});

test('registry survives module cache purge and re-registration stays name-keyed', async (t) => {
  const names = ['pending reactions', 'resume autofix'];
  cleanupNames(t, names);

  const first = require(modPath);
  const calls = [];
  first.registerStartupHook('pending reactions', () => { calls.push('old-pr'); });
  first.registerStartupHook('resume autofix', () => { calls.push('old-ra'); });
  const mapBefore = globalThis[REGISTRY];

  // Simulate pluginManager purging require.cache and re-requiring modules.
  delete require.cache[modPath];
  const second = require(modPath);
  assert.notEqual(first, second);
  second.registerStartupHook('pending reactions', () => { calls.push('new-pr'); });
  second.registerStartupHook('resume autofix', () => { calls.push('new-ra'); });

  assert.equal(globalThis[REGISTRY], mapBefore, 'Map on globalThis must survive reload');
  assert.equal(globalThis[REGISTRY].size, 2);

  await second.runStartupHooks();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(calls, ['new-pr', 'new-ra']);
  assert.equal(typeof registerStartupHook, 'function');
  assert.equal(typeof runStartupHooks, 'function');
});
