'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '..');
const TSCONFIG_REGISTER = require.resolve('tsconfig-paths/register');
const ESBUILD_REGISTER = path.join(REPO_ROOT, 'scripts', 'esbuild-register.cjs');
const PROCESS_MOD = path.join(REPO_ROOT, 'src', 'utils', 'versionSwitch', 'process.ts');
const CONTROLLER_MOD = path.join(REPO_ROOT, 'src', 'utils', 'versionSwitchController.ts');
const LOGIN_MOD = path.join(REPO_ROOT, 'src', 'utils', 'loginManager.ts');

const processMod = require('../src/utils/versionSwitch/process.ts');
const progressMod = require('../src/utils/versionSwitchProgress.ts');
const stateMod = require('../src/utils/versionSwitchState.ts');

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function makeRepo(dir, version, { runnable = true } = {}) {
  fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  const deps = version === 'teleproto' ? { teleproto: '^1.0.0' } : { '@mtcute/node': '^1.0.0' };
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: path.basename(dir), version: '1.0.0', dependencies: deps }, null, 2),
  );
  fs.writeFileSync(path.join(dir, 'scripts', 'run-tsx.cjs'), "'use strict';\n");
  if (runnable) {
    fs.mkdirSync(path.join(dir, 'node_modules', 'some-dep'), { recursive: true });
  }
  return dir;
}

function makeFakeTools(root, logFile) {
  const bin = path.join(root, 'fake-bin');
  fs.mkdirSync(bin, { recursive: true });
  for (const tool of ['git', 'npm', 'pm2']) {
    const file = path.join(bin, tool);
    fs.writeFileSync(file, `#!/bin/sh\necho "${tool} $@" >> ${JSON.stringify(logFile)}\nexit 1\n`);
    fs.chmodSync(file, 0o755);
  }
  return bin;
}

function runIsolated({ code, cwd, home, env = {}, timeout = 30_000, resultDir }) {
  const base = resultDir || fs.mkdtempSync(path.join(os.tmpdir(), 'tb-vsl-iso-'));
  fs.mkdirSync(base, { recursive: true });
  const logFile = path.join(base, 'tool-calls.log');
  const fakeBin = makeFakeTools(base, logFile);
  const script = path.join(base, `snippet-${process.pid}-${Math.random().toString(36).slice(2)}.cjs`);
  fs.writeFileSync(
    script,
    `'use strict';\nconst fs = require('node:fs');\nconst path = require('node:path');\nconst assert = require('node:assert/strict');\n` + code + '\n',
  );
  const childEnv = {
    ...process.env,
    ...env,
    HOME: home,
    XDG_CACHE_HOME: path.join(base, 'xdg-cache'),
    PATH: `${fakeBin}:${process.env.PATH || ''}`,
    NODE_OPTIONS: '',
    TS_NODE_PROJECT: path.join(REPO_ROOT, 'tsconfig.json'),
  };
  delete childEnv.SWITCH_RUN_ID;
  for (const k of Object.keys(env)) {
    if (env[k] === undefined) delete childEnv[k];
  }
  try {
    const r = spawnSync(
      process.execPath,
      ['-r', TSCONFIG_REGISTER, '-r', ESBUILD_REGISTER, script],
      { cwd, env: childEnv, encoding: 'utf8', timeout },
    );
    const toolCalls = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '';
    return { ...r, toolCalls };
  } finally {
    if (!resultDir) fs.rmSync(base, { recursive: true, force: true });
  }
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code !== 'ESRCH';
  }
}

function getPpid(pid) {
  try {
    const out = spawnSync('ps', ['-o', 'ppid=', '-p', String(pid)], { encoding: 'utf8' });
    const n = Number(String(out.stdout || '').trim());
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

function listDescendants(rootPid) {
  const out = spawnSync('ps', ['-eo', 'pid=,ppid='], { encoding: 'utf8' });
  const rows = [];
  for (const line of String(out.stdout || '').split('\n')) {
    const m = line.trim().match(/^(\d+)\s+(\d+)$/);
    if (m) rows.push({ pid: Number(m[1]), ppid: Number(m[2]) });
  }
  const result = [];
  const queue = [rootPid];
  const seen = new Set(queue);
  while (queue.length) {
    const cur = queue.shift();
    for (const row of rows) {
      if (row.ppid === cur && !seen.has(row.pid)) {
        seen.add(row.pid);
        result.push(row.pid);
        queue.push(row.pid);
      }
    }
  }
  return { descendants: result, all: [...result, rootPid] };
}

// 1. Pure ensureNestedLayout / resolveRepoRoot on bot hot path: no git/npm, no deletes.
test('ensureNestedLayout + resolveRepoRoot never clone, npm install or delete repos', () => {
  // Case A: nested source without peer — base unconditionally clones missing peer even with prepareMissing:false.
  const tmpA = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-vsl-pure-a-'));
  try {
    const home = path.join(tmpA, 'user-home');
    const nestHome = path.join(tmpA, 'nest');
    fs.mkdirSync(home, { recursive: true });
    const tele = makeRepo(path.join(nestHome, 'telebox-classic'), 'teleproto', { runnable: false });
    const out = runIsolated({
      cwd: tele,
      home,
      resultDir: tmpA,
      code: `
        const layoutMod = require(${JSON.stringify(path.join(REPO_ROOT, 'src/utils/versionSwitch/layout.ts'))});
        const repoMod = require(${JSON.stringify(path.join(REPO_ROOT, 'src/utils/versionSwitch/repo.ts'))});
        const t0 = Date.now();
        const l1 = layoutMod.ensureNestedLayout({ prepareMissing: false });
        const l2 = layoutMod.ensureNestedLayout({ prepareMissing: true });
        const srcRoot = repoMod.resolveRepoRoot('teleproto');
        fs.writeFileSync(process.env.OUT_JSON, JSON.stringify({ ms: Date.now() - t0, l1, l2, srcRoot }));
      `,
      env: { OUT_JSON: path.join(tmpA, 'out-a.json') },
    });
    assert.equal(out.status, 0, out.stderr || out.stdout);
    const data = JSON.parse(fs.readFileSync(path.join(tmpA, 'out-a.json'), 'utf8'));
    assert.ok(data.ms < 5000, `took ${data.ms}ms`);
    assert.equal(out.toolCalls, '', `unexpected git/npm/pm2 calls:\n${out.toolCalls}`);
    assert.equal(fs.existsSync(path.join(nestHome, 'telebox-next')), false);
    assert.equal(fs.existsSync(tele), true);
  } finally {
    fs.rmSync(tmpA, { recursive: true, force: true });
  }

  // Case B: flat layout with a valid stale nested subdir — must not be rmSync'd.
  const tmpB = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-vsl-pure-b-'));
  try {
    const home = path.join(tmpB, 'user-home');
    const flatHome = path.join(tmpB, 'flat');
    fs.mkdirSync(home, { recursive: true });
    const flatTele = makeRepo(path.join(flatHome, 'telebox'), 'teleproto');
    const staleNested = makeRepo(path.join(flatHome, 'telebox-classic'), 'teleproto');
    fs.writeFileSync(path.join(staleNested, 'KEEP'), 'do-not-delete');
    const out = runIsolated({
      cwd: flatTele,
      home,
      code: `
        const layoutMod = require(${JSON.stringify(path.join(REPO_ROOT, 'src/utils/versionSwitch/layout.ts'))});
        layoutMod.ensureNestedLayout({ prepareMissing: false });
        fs.writeFileSync(process.env.OUT_JSON, JSON.stringify({ kept: fs.existsSync(${JSON.stringify(path.join(staleNested, 'KEEP'))}) }));
      `,
      env: { OUT_JSON: path.join(tmpB, 'out-b.json') },
    });
    assert.equal(out.status, 0, out.stderr || out.stdout);
    const data = JSON.parse(fs.readFileSync(path.join(tmpB, 'out-b.json'), 'utf8'));
    assert.equal(data.kept, true, 'stale nested directory must never be deleted');
    assert.equal(out.toolCalls, '', `unexpected tool calls: ${out.toolCalls}`);
  } finally {
    fs.rmSync(tmpB, { recursive: true, force: true });
  }
});

// 2. prepareEdition must prefer cached/existing peer paths instead of cloning over them.
test('prepareEdition uses cached/existing custom peer repos without git clone', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-vsl-prep-'));
  try {
    const userHome = path.join(tmp, 'home');
    const outer = path.join(tmp, 'outer');
    fs.mkdirSync(userHome, { recursive: true });
    fs.mkdirSync(outer, { recursive: true });
    const customTele = makeRepo(path.join(tmp, 'projects', 'telebox'), 'teleproto');
    const customMt = makeRepo(path.join(tmp, 'projects', 'telebox-next'), 'mtcute');
    fs.mkdirSync(path.join(userHome, '.telebox-switch'), { recursive: true });
    fs.writeFileSync(
      path.join(userHome, '.telebox-switch', 'paths.json'),
      JSON.stringify({ runtimeHome: outer, teleproto: customTele, mtcute: customMt }),
    );

    const out = runIsolated({
      cwd: customTele,
      home: userHome,
      code: `
        const repoMod = require(${JSON.stringify(path.join(REPO_ROOT, 'src/utils/versionSwitch/repo.ts'))});
        const layoutMod = require(${JSON.stringify(path.join(REPO_ROOT, 'src/utils/versionSwitch/layout.ts'))});
        const layout = layoutMod.ensureNestedLayout({ prepareMissing: false });
        const mt = repoMod.prepareEdition('mtcute');
        fs.writeFileSync(process.env.OUT_JSON, JSON.stringify({ layout, mt }));
      `,
      env: { OUT_JSON: path.join(tmp, 'prep.json') },
    });
    assert.equal(out.status, 0, out.stderr || out.stdout);
    const data = JSON.parse(fs.readFileSync(path.join(tmp, 'prep.json'), 'utf8'));
    assert.equal(data.mt, customMt);
    assert.equal(data.layout.flat, true);
    assert.equal(data.layout.roots.teleproto, customTele);
    assert.equal(data.layout.roots.mtcute, customMt);
    assert.equal(out.toolCalls, '', `git/npm should not run:\n${out.toolCalls}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// 3. Controller pure plugin planning handles null indices / null targetIdxPath.
test('resolvePluginPlan handles null plugin indices without throwing or .replace on null', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-vsl-plan-'));
  try {
    const home = path.join(tmp, 'home');
    fs.mkdirSync(home, { recursive: true });
    const cwd = makeRepo(path.join(tmp, 'telebox'), 'teleproto');
    const out = runIsolated({
      cwd,
      home,
      code: `
        const c = require(${JSON.stringify(CONTROLLER_MOD)});
        const r1 = c.resolvePluginPlan({ sourceIndex: null, targetIndex: null, targetIdxPath: null });
        const r2 = c.resolvePluginPlan({
          sourceIndex: { a: { url: 'https://example.com/a' } },
          targetIndex: { a: { url: 'https://example.com/a2' } },
          targetIdxPath: null,
          sourceInstalled: ['a.ts'],
          targetAvailable: [],
        });
        const r3 = c.resolvePluginPlan({
          sourceIndex: { a: { url: 'https://example.com/a' } },
          targetIndex: { a: { url: 'https://example.com/a2' } },
          targetIdxPath: ${JSON.stringify(path.join(tmp, 'plugins-repo', 'plugins.json'))},
          sourceInstalled: ['a.ts', 'b.ts'],
          targetAvailable: ['a'],
        });
        fs.writeFileSync(process.env.OUT_JSON, JSON.stringify({ r1, r2, r3 }));
      `,
      env: { OUT_JSON: path.join(tmp, 'plan.json') },
    });
    assert.equal(out.status, 0, out.stderr || out.stdout);
    const { r1, r2, r3 } = JSON.parse(fs.readFileSync(path.join(tmp, 'plan.json'), 'utf8'));
    assert.deepEqual(r1, { install: [], unavailable: [] });
    assert.deepEqual(r2, { install: [], unavailable: [] });
    assert.equal(r3.install.length, 1);
    assert.deepEqual(r3.unavailable, ['b']);
    assert.equal(out.toolCalls, '', `plugin planning must not invoke git/pm2:\n${out.toolCalls}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// 4. Real double-fork detach: controller.pid = real surviving PID, reparented outside spawner tree.
test('spawnTsxDetached writes real grandchild pid, reparents away and survives spawner tree SIGINT', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-vsl-detach-'));
  let dummyPid = null;
  let spawnerPid = null;
  try {
    const fakeRepo = path.join(tmp, 'repo');
    fs.mkdirSync(path.join(fakeRepo, 'scripts'), { recursive: true });
    fs.symlinkSync(ESBUILD_REGISTER, path.join(fakeRepo, 'scripts', 'esbuild-register.cjs'));
    const dummyScript = path.join(fakeRepo, 'dummy-controller.cjs');
    const infoFile = path.join(tmp, 'dummy-info.json');
    const beatFile = path.join(tmp, 'dummy-beat.txt');
    fs.writeFileSync(
      dummyScript,
      [
        "const fs = require('node:fs');",
        `fs.writeFileSync(${JSON.stringify(infoFile)}, JSON.stringify({ pid: process.pid, ppid: process.ppid }));`,
        'let n = 0;',
        `setInterval(() => { n += 1; fs.writeFileSync(${JSON.stringify(beatFile)}, String(n)); }, 100);`,
      ].join('\n'),
    );

    const pidFile = path.join(tmp, 'controller.pid');
    const spawnerPidFile = path.join(tmp, 'spawner.pid');
    const spawnerScript = path.join(tmp, 'spawner.cjs');
    fs.writeFileSync(
      spawnerScript,
      [
        `const { spawnTsxDetached } = require(${JSON.stringify(PROCESS_MOD)});`,
        `const child = spawnTsxDetached(${JSON.stringify(fakeRepo)}, ${JSON.stringify(dummyScript)}, {`,
        '  stdio: "ignore",',
        '  env: { ...process.env, SWITCH_CONTROLLER_PID_FILE: ' + JSON.stringify(pidFile) + ' },',
        '});',
        `require('fs').writeFileSync(${JSON.stringify(spawnerPidFile)}, String(process.pid));`,
        'child.unref();',
        'setInterval(() => {}, 1000);',
      ].join('\n'),
    );

    const spawner = spawn(
      process.execPath,
      ['-r', TSCONFIG_REGISTER, '-r', ESBUILD_REGISTER, spawnerScript],
      {
        cwd: fakeRepo,
        env: {
          ...process.env,
          NODE_OPTIONS: '',
          TS_NODE_PROJECT: path.join(REPO_ROOT, 'tsconfig.json'),
        },
        stdio: 'ignore',
      },
    );
    spawnerPid = spawner.pid;
    spawner.unref();

    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      if (fs.existsSync(pidFile) && fs.existsSync(infoFile) && fs.existsSync(spawnerPidFile)) break;
      await delay(50);
    }
    assert.ok(fs.existsSync(pidFile) && fs.existsSync(infoFile), 'controller pid + info files written');

    spawnerPid = Number(fs.readFileSync(spawnerPidFile, 'utf8'));
    dummyPid = Number(fs.readFileSync(pidFile, 'utf8'));
    const info = JSON.parse(fs.readFileSync(infoFile, 'utf8'));
    assert.equal(info.pid, dummyPid, 'controller.pid must be the actual script PID, not intermediate bootstrap PID');
    assert.ok(isAlive(dummyPid), 'dummy controller alive');

    // Wait for bootstrap exit / reparenting to init or subreaper.
    let ppid = getPpid(dummyPid);
    const ppidDeadline = Date.now() + 5000;
    while ((ppid === null || ppid === spawnerPid) && Date.now() < ppidDeadline) {
      await delay(50);
      ppid = getPpid(dummyPid);
    }
    assert.ok(ppid !== null && ppid !== spawnerPid, `expected PPID != spawner (${spawnerPid}), got ${ppid}`);

    // Simulate PM2 TreeKill.js bottom-up SIGINT of the spawner's descendant tree.
    const { all } = listDescendants(spawnerPid);
    for (const pid of all.reverse()) {
      if (pid !== dummyPid) {
        try { process.kill(pid, 'SIGINT'); } catch { /* already gone */ }
      }
    }
    await delay(300);
    assert.ok(isAlive(dummyPid), 'detached controller must survive spawner tree SIGINT');
    const beat1 = Number(fs.readFileSync(beatFile, 'utf8'));
    await delay(350);
    const beat2 = Number(fs.readFileSync(beatFile, 'utf8'));
    assert.ok(beat2 > beat1, `heartbeat must advance (${beat1} -> ${beat2})`);
  } finally {
    if (!dummyPid && fs.existsSync(path.join(tmp, 'controller.pid'))) {
      dummyPid = Number(fs.readFileSync(path.join(tmp, 'controller.pid'), 'utf8')) || null;
    }
    if (dummyPid) { try { process.kill(dummyPid, 'SIGKILL'); } catch {} }
    if (spawnerPid) { try { process.kill(spawnerPid, 'SIGKILL'); } catch {} }
    await delay(100);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// 5. spawnTsxSync uses direct node + SIGKILL timeout so no orphan converter is left behind.
test('spawnTsxSync kills timed-out target process without leaving orphans', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-vsl-sync-'));
  let targetPid = null;
  try {
    const fakeRepo = path.join(tmp, 'repo');
    fs.mkdirSync(path.join(fakeRepo, 'scripts'), { recursive: true });
    fs.symlinkSync(ESBUILD_REGISTER, path.join(fakeRepo, 'scripts', 'esbuild-register.cjs'));
    // Old wrapper simulation: spawns grandchild without forwarding timeout signals.
    fs.writeFileSync(
      path.join(fakeRepo, 'scripts', 'run-tsx.cjs'),
      [
        "const { spawn } = require('node:child_process');",
        "const c = spawn(process.execPath, process.argv.slice(2), { stdio: 'inherit' });",
        'c.unref();',
        'setInterval(() => {}, 1000);',
      ].join('\n'),
    );
    const script = path.join(fakeRepo, 'convert-sleep.cjs');
    const pidOut = path.join(tmp, 'target.pid');
    fs.writeFileSync(
      script,
      [
        `require('fs').writeFileSync(${JSON.stringify(pidOut)}, String(process.pid));`,
        "process.on('SIGTERM', () => {});",
        'setInterval(() => {}, 1000);',
      ].join('\n'),
    );

    const t0 = Date.now();
    const r = processMod.spawnTsxSync(fakeRepo, script, {
      stdio: 'pipe',
      timeout: 500,
      env: { ...process.env, NODE_OPTIONS: '' },
    });
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 5000, `spawnTsxSync timeout took ${elapsed}ms`);
    assert.ok(r.status !== 0 || r.error || r.signal, `expected non-zero/killed result: ${JSON.stringify({ status: r.status, signal: r.signal })}`);
    assert.ok(fs.existsSync(pidOut), 'script recorded its pid');
    targetPid = Number(fs.readFileSync(pidOut, 'utf8'));
    sleepSync(150);
    assert.equal(isAlive(targetPid), false, `target pid ${targetPid} survived timeout`);
    targetPid = null;
  } finally {
    if (targetPid) { try { process.kill(targetPid, 'SIGKILL'); } catch {} }
    // Also clean any run-tsx wrapper left by base code.
    const ps = spawnSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8' });
    for (const line of String(ps.stdout || '').split('\n')) {
      if (line.includes(path.join(tmp, 'repo')) && line.includes('node')) {
        const m = line.trim().match(/^(\d+)/);
        if (m) { try { process.kill(Number(m[1]), 'SIGKILL'); } catch {} }
      }
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// 6. Lock liveness (dead pid vs live pid vs stale heartbeat).
test('isSwitchInProgress respects pid liveness and 60s progress heartbeat freshness', () => {
  const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-vsl-lock2-'));
  let live = null;
  try {
    try { process.kill(999999, 0); } catch (err) { assert.equal(err.code, 'ESRCH'); }
    const home = path.join(tmp2, 'switch-home');
    fs.mkdirSync(home, { recursive: true });
    const lockFile = path.join(home, 'in-progress.lock');

    progressMod.markSwitchInProgress({ source: 'teleproto', target: 'mtcute', pid: 999999 }, home);
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(lockFile, old, old);
    assert.equal(progressMod.isSwitchInProgress(home), false, 'dead-pid lock must be ignored');
    assert.equal(fs.existsSync(lockFile), false, 'stale dead-pid lock removed');

    // Live external pid backdated 60s (> 30s dead-pid threshold) -> still true.
    live = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    progressMod.markSwitchInProgress({ source: 'teleproto', target: 'mtcute', pid: live.pid }, home);
    fs.utimesSync(lockFile, old, old);
    assert.equal(progressMod.isSwitchInProgress(home), true, 'live external controller pid keeps lock active');

    // Own PID -> true.
    fs.unlinkSync(lockFile);
    progressMod.markSwitchInProgress({ source: 'teleproto', target: 'mtcute' }, home);
    assert.equal(JSON.parse(fs.readFileSync(lockFile, 'utf8')).pid, process.pid);
    assert.equal(progressMod.isSwitchInProgress(home), true);

    // Stale progress snapshot (5 min old, non-done, no lock) -> false.
    fs.unlinkSync(lockFile);
    progressMod.writeProgressSnapshot({
      source: 'teleproto', target: 'mtcute', steps: [], text: 'running',
      updatedAt: Date.now() - 5 * 60_000,
    }, home);
    assert.equal(progressMod.isSwitchInProgress(home), false, '5min-old progress without lock is stale');

    // Fresh non-done progress heartbeat -> true.
    progressMod.writeProgressSnapshot({
      source: 'teleproto', target: 'mtcute', steps: [], text: 'running',
      updatedAt: Date.now(),
    }, home);
    assert.equal(progressMod.isSwitchInProgress(home), true);
  } finally {
    if (live) { try { live.kill('SIGKILL'); } catch {} }
    fs.rmSync(tmp2, { recursive: true, force: true });
  }
});

// 6b. Reporter heartbeat refreshes updatedAt via unref'd 10s timer and stops on done/fail/close.
test('SwitchProgressReporter heartbeat refreshes updatedAt and is cleaned up', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-vsl-hb-'));
  const origSetInterval = global.setInterval;
  const origClearInterval = global.clearInterval;
  let tickFn = null;
  let intervalMs = null;
  let timerCleared = false;
  let unrefCalled = false;
  const fakeTimer = { unref() { unrefCalled = true; } };
  global.setInterval = (fn, ms) => {
    if (ms === 10_000) { tickFn = fn; intervalMs = ms; return fakeTimer; }
    return origSetInterval(fn, ms);
  };
  global.clearInterval = (t) => {
    if (t === fakeTimer) timerCleared = true;
    else origClearInterval(t);
  };
  try {
    const home = path.join(tmp, 'hb-home');
    const reporter = new progressMod.SwitchProgressReporter('teleproto', 'mtcute', home);
    progressMod.markSwitchInProgress({ source: 'teleproto', target: 'mtcute' }, home);
    await reporter.init();
    assert.equal(intervalMs, 10_000);
    assert.equal(unrefCalled, true);

    // Backdate snapshot updatedAt and lock mtime then invoke heartbeat tick manually.
    const snap = progressMod.readProgressSnapshot(home);
    progressMod.writeProgressSnapshot({ ...snap, updatedAt: Date.now() - 45_000 }, home);
    const lockFile = path.join(home, 'in-progress.lock');
    const oldLockDate = new Date(Date.now() - 5 * 60_000);
    fs.utimesSync(lockFile, oldLockDate, oldLockDate);
    const beforeMtime = fs.statSync(lockFile).mtimeMs;
    tickFn();
    const refreshed = progressMod.readProgressSnapshot(home);
    assert.ok(Date.now() - refreshed.updatedAt < 2_000, 'heartbeat refreshed updatedAt');
    assert.ok(fs.statSync(lockFile).mtimeMs > beforeMtime, 'heartbeat also refreshes in-progress.lock mtime');

    await reporter.done('done');
    assert.equal(timerCleared, true, 'done() clears heartbeat timer');
    assert.equal(progressMod.isSwitchInProgress(home), false, 'done() clears lock and done snapshot is not active');

    // fail() also stops timer and writes failed terminal snapshot.
    timerCleared = false;
    const r2 = new progressMod.SwitchProgressReporter('teleproto', 'mtcute', home);
    await r2.init();
    await r2.fail('模拟失败原因');
    assert.equal(timerCleared, true, 'fail() clears heartbeat timer');
    const failSnap = progressMod.readProgressSnapshot(home);
    assert.equal(failSnap.failed, true);
    assert.match(failSnap.text, /切换失败/);
    assert.match(failSnap.text, /模拟失败原因/);
    await r2.close();

    // Very long error message must be truncated in step detail and footer (Telegram < 4096 limit).
    const r3 = new progressMod.SwitchProgressReporter('teleproto', 'mtcute', home);
    await r3.init();
    await r3.set('plugins', 'running');
    await r3.fail('E'.repeat(9000));
    const longFailSnap = progressMod.readProgressSnapshot(home);
    assert.ok(longFailSnap.text.length < 3500, `9000-char failure produced ${longFailSnap.text.length} chars`);
    assert.ok(longFailSnap.text.length < 4096);
    assert.equal(longFailSnap.failed, true);
    await r3.close();
  } finally {
    global.setInterval = origSetInterval;
    global.clearInterval = origClearInterval;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// 7. Ready marker round-trip + pure isTargetReady predicate.
test('runtime ready marker round-trips and isTargetReady rejects stale/mismatched markers', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-vsl-ready-'));
  try {
    assert.equal(typeof progressMod.writeRuntimeReadyMarker, 'function', 'writeRuntimeReadyMarker exported');
    assert.equal(typeof progressMod.readRuntimeReadyMarker, 'function', 'readRuntimeReadyMarker exported');
    assert.equal(typeof progressMod.clearRuntimeReadyMarker, 'function', 'clearRuntimeReadyMarker exported');

    const prevRunId = process.env.SWITCH_RUN_ID;
    try {
      process.env.SWITCH_RUN_ID = 'env-run-123';
      progressMod.writeRuntimeReadyMarker({ version: 'teleproto', home: tmp });
      const m1 = progressMod.readRuntimeReadyMarker(tmp);
      assert.equal(m1.version, 'teleproto');
      assert.equal(m1.runId, 'env-run-123');
      assert.equal(m1.pid, process.pid);
      assert.equal(typeof m1.writtenAt, 'number');

      progressMod.writeRuntimeReadyMarker({ version: 'teleproto', runId: 'explicit-run', home: tmp });
      assert.equal(progressMod.readRuntimeReadyMarker(tmp).runId, 'explicit-run');
    } finally {
      if (prevRunId === undefined) delete process.env.SWITCH_RUN_ID;
      else process.env.SWITCH_RUN_ID = prevRunId;
    }

    const home = path.join(tmp, 'home');
    fs.mkdirSync(home);
    const cwd = makeRepo(path.join(tmp, 'telebox'), 'teleproto');
    const out = runIsolated({
      cwd,
      home,
      code: `
        const c = require(${JSON.stringify(CONTROLLER_MOD)});
        const now = Date.now();
        const base = { version: 'teleproto', runId: 'run-A', pid: 4242, writtenAt: now };
        const opts = { version: 'teleproto', runId: 'run-A', notBeforeMs: now - 1000, isPidAlive: (pid) => pid === 4242 };
        const r = {
          ok: c.isTargetReady(base, opts),
          wrongRun: c.isTargetReady({ ...base, runId: 'old' }, opts),
          nullRun: c.isTargetReady({ ...base, runId: null }, opts),
          tooOld: c.isTargetReady({ ...base, writtenAt: now - 10_000 }, opts),
          wrongVer: c.isTargetReady({ ...base, version: 'mtcute' }, opts),
          deadPid: c.isTargetReady(base, { ...opts, isPidAlive: () => false }),
          nullMarker: c.isTargetReady(null, opts),
        };
        fs.writeFileSync(process.env.OUT_JSON, JSON.stringify(r));
      `,
      env: { OUT_JSON: path.join(tmp, 'ready.json') },
    });
    assert.equal(out.status, 0, out.stderr || out.stdout);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(tmp, 'ready.json'), 'utf8')), {
      ok: true, wrongRun: false, nullRun: false, tooOld: false,
      wrongVer: false, deadPid: false, nullMarker: false,
    });
    progressMod.clearRuntimeReadyMarker(tmp);
    assert.equal(progressMod.readRuntimeReadyMarker(tmp), null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// 8. failureReason validation + pure notification text formatter.
test('SwitchNotification failureReason validation and failure formatter text', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-vsl-state-'));
  try {
    const state = stateMod.createDefaultSwitchState();
    state.pendingNotification = {
      chatId: 123, msgId: 45, target: 'teleproto', failureReason: 'npm install 失败：网络超时',
    };
    stateMod.saveSwitchState(state, tmp);
    const loaded = stateMod.loadSwitchState(tmp);
    assert.equal(loaded.pendingNotification.failureReason, 'npm install 失败：网络超时');

    state.pendingNotification.failureReason = 123;
    assert.throws(() => stateMod.saveSwitchState(state, tmp), /invalid switch state/i);

    assert.equal(typeof progressMod.formatSwitchNotificationText, 'function', 'formatSwitchNotificationText exported');
    const failText = progressMod.formatSwitchNotificationText(
      { chatId: 1, msgId: 2, target: 'teleproto', failureReason: 'session 转换失败' },
      'teleproto',
    );
    assert.match(failText, /切换失败/);
    assert.match(failText, /session 转换失败/);
    const okText = progressMod.formatSwitchNotificationText(
      { chatId: 1, msgId: 2, target: 'mtcute', summary: '插件：已同步 3 个' },
      'mtcute',
    );
    assert.match(okText, /切换完成/);
    assert.match(okText, /已同步 3 个/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// 8b. Failure notification policy (no stale replay when source never restarted) + READY_TIMEOUT_MS.
test('failure notification only targets restarted source and READY_TIMEOUT_MS is 180s', () => {
  const controller = require('../src/utils/versionSwitchController.ts');
  assert.equal(typeof controller.buildFailureNotification, 'function');
  const orig = { chatId: 555, msgId: 777 };

  const none = controller.buildFailureNotification({
    source: 'teleproto',
    reason: 'convert boom',
    restartSource: false,
    originalNotification: orig,
  });
  assert.equal(none, null, 'source still live: clear pendingNotification so later restart does not replay failure');

  const restarted = controller.buildFailureNotification({
    source: 'teleproto',
    reason: 'convert boom',
    restartSource: true,
    originalNotification: orig,
  });
  assert.deepEqual(restarted, {
    chatId: 555, msgId: 777, target: 'teleproto', failureReason: 'convert boom',
  });

  const ctrlSrc = fs.readFileSync(CONTROLLER_MOD, 'utf8');
  assert.match(ctrlSrc, /const READY_TIMEOUT_MS = 180_000;/);
  assert.match(ctrlSrc, /failState\.pendingNotification\s*=\s*buildFailureNotification\(/);
});

// 9. Non-interactive login guard blocks QR prompt / session reset in non-TTY / TELEBOX_NON_INTERACTIVE.
test('loginManager exposes non-interactive guard predicate and assertion', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-vsl-login-'));
  try {
    const home = path.join(tmp, 'home');
    fs.mkdirSync(home);
    const cwd = path.join(tmp, 'cwd');
    fs.mkdirSync(cwd);
    const out = runIsolated({
      cwd,
      home,
      code: `
        const m = require(${JSON.stringify(LOGIN_MOD)});
        const results = {
          type: typeof m.canPromptInteractiveLogin,
          nonTty: m.canPromptInteractiveLogin({}, undefined),
          ttyNonInteractive: m.canPromptInteractiveLogin({ TELEBOX_NON_INTERACTIVE: '1' }, true),
          ttyInteractive: m.canPromptInteractiveLogin({}, true),
          assertThrew: false,
          msg: '',
        };
        try { m.assertInteractiveLoginAllowed({}, undefined); }
        catch (e) { results.assertThrew = true; results.msg = e.message; }
        fs.writeFileSync(process.env.OUT_JSON, JSON.stringify(results));
      `,
      env: {
        OUT_JSON: path.join(tmp, 'login.json'),
        TELEBOX_NON_INTERACTIVE: undefined,
      },
    });
    assert.equal(out.status, 0, out.stderr || out.stdout);
    const r = JSON.parse(fs.readFileSync(path.join(tmp, 'login.json'), 'utf8'));
    assert.equal(r.type, 'function');
    assert.equal(r.nonTty, false);
    assert.equal(r.ttyNonInteractive, false);
    assert.equal(r.ttyInteractive, true);
    assert.equal(r.assertThrew, true);
    assert.match(r.msg, /非交互模式/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
