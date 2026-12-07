'use strict';
// Run with Node >= 24 and esbuild available via node_modules or NODE_PATH.
// Only the cron scheduler is mocked: both utility modules and ALS are real.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const { test, after } = require('node:test');
const esbuild = require('esbuild');
const root = path.resolve(__dirname, '..');
// drain() intentionally unrefs its timeout; keep isolated timeout tests alive.
const keepAlive = setInterval(() => {}, 1000);
after(() => clearInterval(keepAlive));

function load(relative, dependencies = {}) {
  const module = { exports: {} };
  const sandbox = {
    module, exports: module.exports,
    require(name) {
      if (Object.hasOwn(dependencies, name)) return dependencies[name];
      if (name === 'async_hooks' || name === 'node:async_hooks') return require(name);
      throw new Error(`Unexpected isolated dependency: ${name}`);
    },
    console, AbortController, FinalizationRegistry,
    setTimeout, clearTimeout, setInterval, clearInterval, Symbol,
  };
  const source = fs.readFileSync(path.join(root, relative), 'utf8');
  const { code } = esbuild.transformSync(source, {
    loader: 'ts', format: 'cjs', target: 'node24',
  });
  vm.runInNewContext(code, sandbox, { filename: relative });
  return module.exports;
}

function generation(t) {
  const { GenerationContext } = load('src/utils/generationContext.ts');
  const ctx = new GenerationContext(1);
  t.after(() => ctx.dispose(100));
  return ctx;
}

function scheduler(t) {
  class FakeCronJob {
    static jobs = [];
    constructor(expression, tick) {
      this.tick = tick;
      this.started = false;
      this.stopped = false;
      FakeCronJob.jobs.push(this);
    }
    start() { this.started = true; }
    stop() { this.stopped = true; }
  }
  const { cronManager } = load('src/utils/cronManager.ts', {
    cron: { CronJob: FakeCronJob, validateCronExpression: () => ({ valid: true }) },
  });
  t.after(() => cronManager.clear());
  return { manager: cronManager, jobs: FakeCronJob.jobs };
}

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

async function until(predicate) {
  const deadline = Date.now() + 2000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, 'isolated task did not settle');
    await new Promise(resolve => setTimeout(resolve, 2));
  }
}

function drained(result) {
  assert.equal(result.completed, true, 'drain must complete');
  assert.equal(result.timedOut, false, 'drain must not wait on its own task');
  assert.equal(result.pendingTasks, 0);
  assert.equal(result.pendingDisposables, 0);
  assert.equal(result.errors.length, 0);
}

test('runTask excludes itself before and after await', async t => {
  const ctx = generation(t);
  const counts = [];
  await ctx.runTask(async signal => {
    assert.equal(signal, ctx.signal);
    counts.push(ctx.getTrackedTaskCount());
    await Promise.resolve();
    counts.push(ctx.getTrackedTaskCount());
  });
  assert.deepEqual(counts, [0, 0], 'the current task is never busy work');
  assert.equal(ctx.getTrackedTaskCount(), 0);
});

test('runTask counts and drain waits for a genuine unrelated task', async t => {
  const ctx = generation(t);
  const other = deferred();
  const enteredDrain = deferred();
  ctx.trackTask(other.promise, { label: 'unrelated-work' });
  let counts;
  let finished = false;
  const task = ctx.runTask(async () => {
    const before = ctx.getTrackedTaskCount();
    await Promise.resolve();
    counts = [before, ctx.getTrackedTaskCount()];
    const result = ctx.drain(500);
    enteredDrain.resolve();
    const value = await result;
    finished = true;
    return value;
  });
  try {
    await enteredDrain.promise;
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(finished, false, 'drain must not ignore genuine other work');
  } finally {
    other.resolve();
  }
  const result = await task;
  assert.deepEqual(counts, [1, 1], 'only unrelated work is counted');
  drained(result);
});

test('runTask can drain its own generation without timeout', async t => {
  const ctx = generation(t);
  const result = await ctx.runTask(async () => {
    await Promise.resolve();
    return ctx.drain(80);
  });
  drained(result);
  assert.equal(ctx.state, 'disposed');
  assert.equal(ctx.getTrackedTaskCount(), 0);
});

test('cron execution excludes itself and self-drains without timeout', async t => {
  const ctx = generation(t);
  const { manager, jobs } = scheduler(t);
  let result;
  let counts;
  manager.set('fixture-job', '* * * * *', async () => {
    const before = ctx.getTrackedTaskCount();
    await Promise.resolve();
    counts = [before, ctx.getTrackedTaskCount()];
    result = await ctx.drain(80);
  }, ctx);
  const state = manager.ls(true).get('fixture-job');
  assert.equal(jobs[0].started, true);
  jobs[0].tick();
  await until(() => result !== undefined && state.executionsFinished === 1);
  assert.deepEqual(counts, [0, 0], 'cron execution is identified across await');
  drained(result);
  assert.equal(state.running, 0);
  assert.equal(state.executionsStarted, 1);
  assert.equal(ctx.state, 'disposed');
  assert.equal(manager.has('fixture-job'), false);
  assert.equal(jobs[0].stopped, true);
});

test('runTask converts synchronous throw to rejection and cleans tracking', async t => {
  const ctx = generation(t);
  const failure = new Error('fixture-sync-failure');
  let task;
  assert.doesNotThrow(() => {
    task = ctx.runTask(() => { throw failure; });
  }, 'factory failure must be delivered as a rejected promise');
  await assert.rejects(task, error => error === failure);
  await Promise.resolve();
  assert.equal(ctx.getTrackedTaskCount(), 0);
  drained(await ctx.drain(80));
});

test('runTask preserves asynchronous rejection and cleans tracking', async t => {
  const ctx = generation(t);
  const failure = new Error('fixture-async-failure');
  await assert.rejects(ctx.runTask(async () => {
    await Promise.resolve();
    throw failure;
  }), error => error === failure);
  await Promise.resolve();
  assert.equal(ctx.getTrackedTaskCount(), 0);
  drained(await ctx.drain(80));
});

test('aborted generation never executes runTask factory or cron handler', async t => {
  const ctx = generation(t);
  const { manager, jobs } = scheduler(t);
  let calls = 0;
  manager.set('aborted-job', '* * * * *', () => { calls++; }, ctx);
  const state = manager.ls(true).get('aborted-job');
  ctx.abort('fixture-abort');
  await assert.rejects(ctx.runTask(async () => { calls++; }), /fixture-abort/);
  jobs[0].tick();
  assert.equal(calls, 0);
  assert.equal(state.executionsStarted, 0);
  assert.equal(state.running, 0);
  assert.equal(ctx.getTrackedTaskCount(), 0);
  drained(await ctx.drain(80));
});

test('listener retains self-exclusion across await and self-drain cleanup', async t => {
  const ctx = generation(t);
  let listener;
  let removed;
  let result;
  let counts;
  const tracked = ctx.trackListener(
    handler => { listener = handler; },
    handler => { removed = handler; },
    async event => {
      assert.equal(event.kind, 'fixture');
      const before = ctx.getTrackedTaskCount();
      await Promise.resolve();
      counts = [before, ctx.getTrackedTaskCount()];
      result = await ctx.drain(80);
    },
  );
  assert.equal(listener, tracked);
  await listener({ kind: 'fixture' });
  assert.deepEqual(counts, [0, 0]);
  drained(result);
  assert.equal(removed, tracked);
  await Promise.resolve();
  assert.equal(ctx.getTrackedTaskCount(), 0);
});

test('listener retains synchronous return and ignores calls after abort', async t => {
  const ctx = generation(t);
  let calls = 0;
  let removals = 0;
  const listener = ctx.trackListener(() => {}, () => { removals++; }, () => { calls++; });
  assert.equal(listener({}), undefined);
  await Promise.resolve();
  assert.equal(ctx.getTrackedTaskCount(), 0);
  ctx.abort('fixture-abort');
  assert.equal(listener({}), undefined);
  assert.equal(calls, 1);
  drained(await ctx.drain(80));
  assert.equal(removals, 1);
});
