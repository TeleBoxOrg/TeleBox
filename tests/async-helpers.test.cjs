'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  sleep,
  withTimeout,
  safeJsonParse,
  abortError,
  throwIfAborted,
  getAbortedSignal,
  withRetry,
} = require('../src/utils/asyncHelpers.ts');

test('abortError returns Error reasons unchanged', () => {
  const err = new Error('boom');
  assert.equal(abortError(err), err);
});

test('abortError wraps string reasons and applies fallback otherwise', () => {
  assert.equal(abortError('stop now').message, 'stop now');
  assert.equal(abortError(undefined).message, 'Operation aborted');
  assert.equal(abortError(42, 'Custom fallback').message, 'Custom fallback');
  assert.equal(abortError(null).message, 'Operation aborted');
});

test('throwIfAborted handles plain AbortSignal, {signal}, null/undefined and non-aborted', () => {
  assert.doesNotThrow(() => throwIfAborted(undefined));
  assert.doesNotThrow(() => throwIfAborted(null));
  const live = new AbortController();
  assert.doesNotThrow(() => throwIfAborted(live.signal));
  assert.doesNotThrow(() => throwIfAborted({ signal: live.signal }));

  const ctrl = new AbortController();
  ctrl.abort('stop');
  assert.throws(() => throwIfAborted(ctrl.signal), /stop/);
  assert.throws(() => throwIfAborted({ signal: ctrl.signal }, 'Custom fallback'), /stop/);

  const emptyCtrl = new AbortController();
  emptyCtrl.abort(123);
  assert.throws(
    () => throwIfAborted(emptyCtrl, 'Custom fallback'),
    (err) => err instanceof Error && err.message === 'Custom fallback'
  );
});

test('getAbortedSignal returns first aborted signal and skips nullish entries', () => {
  const a = new AbortController();
  const b = new AbortController();
  const c = new AbortController();
  b.abort();
  c.abort();
  assert.equal(getAbortedSignal([null, a.signal, b.signal, c.signal]), b.signal);
  assert.equal(getAbortedSignal([undefined, a.signal, null]), undefined);
  assert.equal(getAbortedSignal([]), undefined);
});

test('sleep resolves after delay', async () => {
  const start = Date.now();
  await sleep(20);
  assert.ok(Date.now() - start >= 15);
});

test('withTimeout resolves fast promises and rejects slow ones', async () => {
  assert.equal(await withTimeout(Promise.resolve('ok'), 50, 'job'), 'ok');
  await assert.rejects(
    withTimeout(new Promise(() => {}), 20, 'job'),
    /job timed out after 20ms/
  );
});

test('safeJsonParse parses valid JSON and returns undefined on invalid input', () => {
  assert.deepEqual(safeJsonParse('{"a":1}'), { a: 1 });
  assert.equal(safeJsonParse('{broken'), undefined);
  assert.equal(safeJsonParse(''), undefined);
});

async function withMutedWarn(run) {
  const originalWarn = console.warn;
  const warnings = [];
  console.warn = (...args) => {
    warnings.push(args);
  };
  try {
    await run(warnings);
  } finally {
    console.warn = originalWarn;
  }
}

test('withRetry resolves on first attempt without retrying', async () => {
  await withMutedWarn(async (warnings) => {
    let attempts = 0;
    const result = await withRetry(
      async () => {
        attempts++;
        return 'ok';
      },
      { maxRetries: 3, baseDelayMs: 1, label: 'first-try' }
    );
    assert.equal(result, 'ok');
    assert.equal(attempts, 1);
    assert.equal(warnings.length, 0);
  });
});

test('withRetry retries after failures and resolves once fn succeeds', async () => {
  await withMutedWarn(async (warnings) => {
    let attempts = 0;
    const result = await withRetry(
      async () => {
        attempts++;
        if (attempts < 3) throw new Error(`transient ${attempts}`);
        return 'recovered';
      },
      { maxRetries: 5, baseDelayMs: 1, label: 'flaky' }
    );
    assert.equal(result, 'recovered');
    assert.equal(attempts, 3);
    assert.equal(warnings.length, 2);
    assert.match(String(warnings[0][0]), /\[flaky\] Attempt 1\/5 failed:/);
    assert.match(String(warnings[0][2]), /retrying in 1ms/);
    assert.match(String(warnings[1][2]), /retrying in 2ms/);
  });
});

test('withRetry throws the last error after maxRetries attempts', async () => {
  await withMutedWarn(async (warnings) => {
    let attempts = 0;
    await assert.rejects(
      withRetry(
        async () => {
          attempts++;
          throw new Error(`attempt-${attempts}`);
        },
        { maxRetries: 3, baseDelayMs: 1, label: 'always-fails' }
      ),
      /attempt-3/
    );
    assert.equal(attempts, 3);
    assert.equal(warnings.length, 2);
  });
});
