'use strict';

// Run with node --test scripts/memory-post-gc.test.cjs (requires esbuild).
// Compile real functions without importing the plugin or running its initializer.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const test = require('node:test');
const esbuild = require('esbuild');

const source = fs.readFileSync(path.join(__dirname, '../src/plugin/memory.ts'), 'utf8');
const compiled = esbuild.transformSync(source, {
  loader: 'ts', format: 'cjs', target: 'es2022',
}).code;
function span(start, end) {
  const a = compiled.indexOf(start);
  const b = compiled.indexOf(end, a + start.length);
  assert.ok(a >= 0 && b > a, `Missing compiled function boundary: ${start}`);
  return compiled.slice(a, b);
}
const functions = [
  span('function formatMb(', 'function updateMemoryBaseline('),
  span('function updateMemoryBaseline(', 'function formatBaselineMode('),
  span('function getMemoryUsage()', 'function scheduleTrackedTimeout('),
  span('async function healthMonitorTask()', 'const DEFAULT_TEMPLATE ='),
].join('\n');
const sample = (heapUsed, rss) => ({ heapUsed, rss });
const high = sample(180, 350);
const normal = sample(90, 250);

function monitor(options = {}) {
  const now = 1_000_000;
  const config = {
    leakfixEnabled: true, memoryThreshold: 150, rssThreshold: 500,
    runtimeGrowthThreshold: 100, baselineHeapUsed: 80, baselineRss: 200,
    baselineMode: 'manual', silentEnabled: false, softStreak: 2, hardStreak: 3,
    actionCooldownMs: 900_000, busyDeferMaxMs: 300_000, lastActionAt: null,
    ...options.config,
  };
  const state = {
    memory: { ...high }, gc: 0, reloads: 0, writes: 0, notifications: [],
    schedules: [], exits: [], logs: [], errors: [],
  };
  const runtime = {
    isRuntimeTransitioning: () => false,
    tryGetCurrentGenerationContext: () => ({ getTrackedTaskCount: () => options.busy ?? 0 }),
    reloadRuntime: async () => {
      state.reloads++;
      if (options.reloadError) throw new Error('simulated reload failure');
      if (options.afterReload) state.memory = { ...options.afterReload };
      return {};
    },
  };
  const sandbox = {
    console: {
      log: (...args) => state.logs.push(args.join(' ')),
      warn: (...args) => state.logs.push(args.join(' ')),
      error: (...args) => state.errors.push(args.join(' ')),
    },
    Date: { now: () => now },
    process: {
      memoryUsage: () => ({
        heapUsed: state.memory.heapUsed * 1024 ** 2, heapTotal: 256 * 1024 ** 2,
        rss: state.memory.rss * 1024 ** 2, external: 0, arrayBuffers: 0,
      }),
      exit: code => state.exits.push(code),
    },
    global: { gc: () => { state.gc++; state.memory = { ...(options.afterGc ?? normal) }; } },
    initHealthConfig: async () => ({ data: config, write: async () => { state.writes++; } }),
    notifyMe: async text => { state.notifications.push(text); },
    // Capture only: never create a real timer or execute an exit callback.
    scheduleTrackedTimeout: (callback, delay) => { state.schedules.push({ callback, delay }); },
    DEFAULT_STREAK_SOFT: 2, DEFAULT_STREAK_HARD: 3,
    DEFAULT_COOLDOWN_MS: 900_000, DEFAULT_BUSY_DEFER_MS: 300_000,
    DEFAULT_GC_COOLDOWN_MS: 60_000,
    overThresholdStreak: options.streak ?? 1,
    busyDeferSince: options.defer ?? null, lastGcAt: 0, lastSample: null,
  };
  // Resolve esbuild's import aliases from the compiled functions, not module initialization.
  for (const name of new Set(functions.match(/import_runtimeManager\d*/g))) sandbox[name] = runtime;
  for (const name of new Set(functions.match(/import_versionSwitchProgress\d*/g))) {
    sandbox[name] = { isSwitchInProgress: () => false };
  }
  vm.createContext(sandbox);
  vm.runInContext(functions + '\nthis.execute = healthMonitorTask; this.reasons = collectReasons;', sandbox);
  return {
    state, config, sandbox, now,
    execute: async () => {
      await sandbox.execute();
      assert.equal(state.exits.length, 0, 'No exit callback may execute');
      if (!options.reloadError) assert.deepEqual(state.errors, [], 'Unexpected monitor error');
    },
  };
}
function noDisruption(m) {
  assert.equal(m.state.reloads, 0, 'Must not reload');
  assert.equal(m.state.notifications.length, 0, 'Must not notify');
  assert.equal(m.state.schedules.length, 0, 'Must not schedule exit');
  assert.equal(m.state.writes, 0, 'Must not persist an action');
  assert.equal(m.config.lastActionAt, null);
}

test('GC recovery resets streak/defer and skips notifications, reload and exit', async () => {
  const m = monitor({ defer: 900_000 });
  await m.execute();
  noDisruption(m);
  assert.equal(m.state.gc, 1);
  assert.equal(m.sandbox.overThresholdStreak, 0);
  assert.equal(m.sandbox.busyDeferSince, null);
  assert.equal(m.sandbox.lastSample.heapUsed, normal.heapUsed);
  assert.equal(m.sandbox.lastSample.rss, normal.rss);
});

test('GC recovery clears existing busy deferral before checking genuine busy tasks', async () => {
  const m = monitor({ busy: 1, defer: 900_000 });
  await m.execute();
  noDisruption(m);
  assert.equal(m.sandbox.overThresholdStreak, 0);
  assert.equal(m.sandbox.busyDeferSince, null);
});

test('persistent high memory retains soft reload below hard streak', async () => {
  const m = monitor({ afterGc: high });
  await m.execute();
  assert.equal(m.state.gc, 1);
  assert.equal(m.state.reloads, 1);
  assert.equal(m.state.schedules.length, 0);
  assert.equal(m.state.notifications.length, 2);
  assert.equal(m.config.lastActionAt, m.now);
  assert.equal(m.sandbox.overThresholdStreak, 2);
});

test('persistent high memory retains hard fallback after soft reload', async () => {
  const m = monitor({ afterGc: high, streak: 2 });
  await m.execute();
  assert.equal(m.state.reloads, 1);
  assert.equal(m.state.schedules.length, 1);
  assert.equal(m.state.schedules[0].delay, 1500);
  assert.equal(m.state.notifications.length, 2);
  assert.equal(m.config.lastActionAt, m.now);
});

test('failed soft reload retains hard fallback', async () => {
  const m = monitor({ afterGc: high, streak: 2, reloadError: true });
  await m.execute();
  assert.equal(m.state.reloads, 1);
  assert.equal(m.state.schedules.length, 1);
  assert.equal(m.state.errors.length, 1);
  assert.match(m.state.errors[0], /simulated reload failure/);
});

test('genuine busy task still defers recovery when GC cannot restore memory', async () => {
  const m = monitor({ afterGc: high, busy: 1 });
  await m.execute();
  noDisruption(m);
  assert.equal(m.state.gc, 1);
  assert.equal(m.sandbox.busyDeferSince, m.now);
  assert.equal(m.sandbox.overThresholdStreak, 2);
});

for (const [name, afterGc, config, reason] of [
  ['RSS alone', sample(90, 550), { runtimeGrowthThreshold: 1000 }, /总占用 .*超过上限/],
  ['heap growth alone', sample(140, 250), { runtimeGrowthThreshold: 50 }, /程序内存比起点多了/],
  ['RSS growth alone', sample(90, 350), {}, /总占用比起点多了/],
]) {
  test(`${name} remaining high after GC must not be treated as recovery`, async () => {
    const m = monitor({ afterGc, config });
    const reasons = m.sandbox.reasons(m.config, afterGc).reasons;
    assert.equal(reasons.length, 1);
    assert.match(reasons[0], reason);
    await m.execute();
    assert.equal(m.state.reloads, 1);
    assert.equal(m.sandbox.overThresholdStreak, 2);
    assert.equal(m.state.schedules.length, 0);
  });
}

test('below soft streak still only attempts GC without resetting streak prematurely', async () => {
  const m = monitor({ streak: 0 });
  await m.execute();
  noDisruption(m);
  assert.equal(m.state.gc, 1);
  assert.equal(m.sandbox.overThresholdStreak, 1);
});

test('action cooldown still suppresses GC and disruptive recovery', async () => {
  const m = monitor({ config: { lastActionAt: 999_000 } });
  await m.execute();
  assert.equal(m.state.gc, 0);
  assert.equal(m.state.reloads, 0);
  assert.equal(m.state.notifications.length, 0);
  assert.equal(m.state.schedules.length, 0);
  assert.equal(m.state.writes, 0);
  assert.equal(m.config.lastActionAt, 999_000);
});

test('soft reload that restores memory still clears streak and busy defer', async () => {
  const m = monitor({ afterGc: high, afterReload: normal });
  await m.execute();
  assert.equal(m.state.reloads, 1);
  assert.equal(m.sandbox.overThresholdStreak, 0);
  assert.equal(m.sandbox.busyDeferSince, null);
  assert.equal(m.state.schedules.length, 0);
  assert.equal(m.state.notifications.length, 2);
});
