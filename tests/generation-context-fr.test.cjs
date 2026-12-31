'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');

const MODULE_PATH = require.resolve('../src/utils/generationContext.ts');

class FakeFR {
  static instances = [];

  constructor(callback) {
    this.callback = callback;
    this.records = [];
    FakeFR.instances.push(this);
  }

  register(target, heldValue, token) {
    this.records.push({ target, heldValue, token, callback: this.callback });
  }

  unregister(token) {
    const idx = this.records.findIndex((r) => r.token === token);
    if (idx === -1) return false;
    this.records.splice(idx, 1);
    return true;
  }

  invokeCleanup(record) {
    record.callback(record.heldValue);
  }
}

function withFakeFinalizationRegistry(fn) {
  const OriginalFR = globalThis.FinalizationRegistry;
  const savedCacheEntry = require.cache[MODULE_PATH];
  FakeFR.instances = [];
  globalThis.FinalizationRegistry = FakeFR;
  delete require.cache[MODULE_PATH];
  try {
    const freshMod = require(MODULE_PATH);
    return fn(freshMod, FakeFR.instances[0]);
  } finally {
    globalThis.FinalizationRegistry = OriginalFR;
    if (savedCacheEntry) {
      require.cache[MODULE_PATH] = savedCacheEntry;
    } else {
      delete require.cache[MODULE_PATH];
    }
  }
}

function assertNoReferenceTo(root, target, message) {
  const visited = new Set();
  const walk = (val, depth) => {
    if (val === target) {
      assert.fail(message);
    }
    if (!val || typeof val !== 'object' || depth > 8 || visited.has(val)) return;
    visited.add(val);
    if (val instanceof Map) {
      for (const [k, v] of val) {
        walk(k, depth + 1);
        walk(v, depth + 1);
      }
      return;
    }
    if (val instanceof Set) {
      for (const v of val) walk(v, depth + 1);
      return;
    }
    for (const key of Object.keys(val)) {
      walk(val[key], depth + 1);
    }
  };
  walk(root, 0);
}

test('FinalizationRegistry held value never references the context target', () => {
  withFakeFinalizationRegistry(({ createGenerationContext }, registry) => {
    const ctx = createGenerationContext(777);
    const rec = registry.records.at(-1);
    assert.equal(rec.target, ctx);
    assertNoReferenceTo(rec.heldValue, ctx, 'held value must not strongly reference ctx (prevents GC)');
  });
});

test('FinalizationRegistry fallback cleans disposables added after construction and marks state disposed', async () => {
  await withFakeFinalizationRegistry(async ({ createGenerationContext }, registry) => {
    const ctx = createGenerationContext(778);
    const cleaned = [];
    ctx.trackDisposable(() => { cleaned.push('first'); }, { label: 't1' });
    ctx.trackDisposable(() => { throw new Error('boom-sync'); }, { label: 't2' });
    ctx.trackDisposable(() => { cleaned.push('third'); }, { label: 't3' });

    const rec = registry.records.find((r) => r.target === ctx);
    assert.ok(rec, 'context registered with FakeFR');
    assert.equal(ctx.state, 'active');

    const warnings = [];
    const origWarn = console.warn;
    const origError = console.error;
    console.warn = (...args) => warnings.push(args.join(' '));
    console.error = () => {};
    try {
      registry.invokeCleanup(rec);
    } finally {
      console.warn = origWarn;
      console.error = origError;
    }

    assert.deepEqual(cleaned, ['first', 'third']);
    assert.equal(ctx.state, 'disposed', 'fallback marks lifecycleState disposed');
    assert.equal(ctx.getTrackedTaskCount(), 0);
    assert.equal(warnings.length, 1);

    // Second cleanup invocation is a no-op (idempotent)
    registry.invokeCleanup(rec);
    assert.deepEqual(cleaned, ['first', 'third']);

    // Normal dispose after fallback cleanup must not re-run disposables
    const result = await ctx.dispose(5000);
    assert.equal(result.completed, true);
    assert.deepEqual(cleaned, ['first', 'third']);
  });
});

test('normal dispose unregisters from FinalizationRegistry and subsequent fallback is a no-op', async () => {
  await withFakeFinalizationRegistry(async ({ createGenerationContext }, registry) => {
    const unhandled = [];
    const onUnhandled = (err) => unhandled.push(err);
    process.on('unhandledRejection', onUnhandled);

    try {
      const ctx = createGenerationContext(779);
      const cleaned = [];
      ctx.trackDisposable(() => { cleaned.push('sync'); }, { label: 't' });

      const rec = registry.records.find((r) => r.target === ctx);
      assert.ok(rec, 'registered before dispose');
      assert.equal(rec.token, rec.heldValue);

      const result = await ctx.dispose(5000);
      assert.equal(result.completed, true);
      assert.deepEqual(cleaned, ['sync']);
      assert.equal(ctx.state, 'disposed');
      assert.equal(registry.records.find((r) => r.target === ctx), undefined, 'unregister removed record');

      registry.invokeCleanup(rec);
      assert.deepEqual(cleaned, ['sync']);
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(unhandled, []);
    } finally {
      process.removeListener('unhandledRejection', onUnhandled);
    }
  });
});
