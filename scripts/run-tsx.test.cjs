'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { test } = require('node:test');

const WRAPPER = path.resolve(__dirname, 'run-tsx.cjs');
const REPO_ROOT = path.join(__dirname, '..');

function killQuiet(pid, signal = 'SIGKILL') {
  if (!pid) return;
  try {
    process.kill(pid, signal);
  } catch {
    // already exited
  }
}

function spawnWrapper(args, env) {
  const child = spawn(process.execPath, [WRAPPER, ...args], {
    cwd: REPO_ROOT,
    env: { ...process.env, TMPDIR: process.env.TMPDIR, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => { stdout += d.toString(); });
  child.stderr.on('data', (d) => { stderr += d.toString(); });
  return { child, getOutput: () => ({ stdout, stderr }) };
}

function waitForExit(child, ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), ms);
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
}

test('run-tsx wrapper forwards SIGTERM from wrapper to child and exits', { timeout: 20000 }, async (t) => {
  assert.ok(process.env.TMPDIR && path.isAbsolute(process.env.TMPDIR));
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR, 'tb-run-tsx-sig-'));
  const entry = path.join(dir, 'child.ts');
  const sigFile = path.join(dir, 'sigterm.txt');
  const pidFile = path.join(dir, 'child.pid');
  fs.writeFileSync(entry, `
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
process.on('SIGTERM', () => {
  fs.writeFileSync(${JSON.stringify(sigFile)}, 'GOT_SIGTERM');
  process.exit(0);
});
console.log('ready ' + process.pid);
setInterval(() => {}, 1000);
`);

  let childPid = null;
  let wrapperChild = null;
  try {
    const spawned = spawnWrapper([entry], {});
    wrapperChild = spawned.child;
    const ready = await new Promise((resolve) => {
      const deadline = setTimeout(() => resolve(false), 8000);
      const poll = setInterval(() => {
        const m = spawned.getOutput().stdout.match(/ready (\d+)/);
        if (m) {
          clearTimeout(deadline);
          clearInterval(poll);
          resolve(Number(m[1]));
        }
      }, 25);
    });
    assert.ok(ready, `child never became ready: ${JSON.stringify(spawned.getOutput())}`);
    childPid = ready;

    wrapperChild.kill('SIGTERM');
    const exitInfo = await waitForExit(wrapperChild, 8000);
    assert.ok(exitInfo !== null, 'wrapper did not exit within 8s after SIGTERM');
    assert.ok(fs.existsSync(sigFile), 'child did not receive SIGTERM (GOT_SIGTERM file missing)');
    assert.equal(fs.readFileSync(sigFile, 'utf8'), 'GOT_SIGTERM');
  } finally {
    killQuiet(wrapperChild && wrapperChild.exitCode === null ? wrapperChild.pid : null);
    const recordedPid = childPid || (fs.existsSync(pidFile) ? Number(fs.readFileSync(pidFile, 'utf8')) : null);
    killQuiet(recordedPid);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('run-tsx wrapper propagates child exit code 7', { timeout: 20000 }, async (t) => {
  assert.ok(process.env.TMPDIR && path.isAbsolute(process.env.TMPDIR));
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR, 'tb-run-tsx-exit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const entry = path.join(dir, 'exit7.ts');
  fs.writeFileSync(entry, 'process.exit(7);\n');

  const { child } = spawnWrapper([entry], {});
  const exitInfo = await waitForExit(child, 10000);
  assert.ok(exitInfo !== null, 'wrapper did not exit');
  assert.equal(exitInfo.code, 7);
  assert.equal(exitInfo.signal, null);
});
