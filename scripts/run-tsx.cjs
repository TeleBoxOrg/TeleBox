'use strict';
/**
 * Node 22+ exposes global localStorage backed by --localstorage-file.
 * teleproto → store2 touches localStorage at load time; without a valid path,
 * Node warns. tsx may spawn child processes that only inherit env, not
 * the parent argv flag — so this sets NODE_OPTIONS (merged with any existing).
 *
 * Only applies the flag on Node.js 22+, as it causes errors on earlier versions.
 * Override file path with TB_LOCALSTORAGE_FILE.
 */
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const root = path.join(__dirname, '..');
const cacheBase = process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache');
const defaultFile = path.join(cacheBase, 'telebox', 'node-localstorage');
const lsFile = process.env.TB_LOCALSTORAGE_FILE || defaultFile;

fs.mkdirSync(path.dirname(lsFile), { recursive: true });

// Check Node.js version - --localstorage-file requires Node 22+
const nodeVersion = process.versions.node.split('.').map(Number);
const majorVersion = nodeVersion[0];

const esbuildRegister = path.join(__dirname, 'esbuild-register.cjs');
const entryArgs = process.argv.slice(2);
if (entryArgs.length === 0) {
  console.error('usage: node scripts/run-tsx.cjs <script.ts> [args...]');
  process.exit(1);
}

const env = { ...process.env };

// Only add --localstorage-file for Node.js 22+
if (majorVersion >= 22) {
  const flag = `--localstorage-file=${lsFile}`;
  let existing = (env.NODE_OPTIONS || '').trim();
  // Deduplicate any inherited --localstorage-file to avoid V8 flag confusion
  existing = existing.replace(/--localstorage-file=\S+/g, '').trim();
  env.NODE_OPTIONS = existing ? `${existing} ${flag}` : flag;
}

// Limit V8 heap to 512 MB and expose gc() for the health plugin.
// 192 MB was too low for teleproto's baseline (233+ MB), causing repeated
// OOM crashes. 512 MB matches PM2 max_memory_restart for graceful restart.
// Replace any existing --max-old-space-size so an inherited mtcute-era
// NODE_OPTIONS (e.g. --max-semi-space-size) cannot confuse V8 heap config.
const heapFlag = '--max-old-space-size=512';
let existingOpts = (env.NODE_OPTIONS || '').trim();
existingOpts = existingOpts.replace(/--max-old-space-size=\d+/g, '').trim();
env.NODE_OPTIONS = existingOpts ? `${existingOpts} ${heapFlag} --expose-gc` : `${heapFlag} --expose-gc`;

// Strip any inherited --max-semi-space-size (mtcute-specific tuning) —
// teleproto's baseline doesn't need a 128 MB young generation, and combining
// it with a fresh 512 MB old-space cap blew past the heap limit at startup.
existingOpts = (env.NODE_OPTIONS || '').trim();
existingOpts = existingOpts.replace(/--max-semi-space-size=\d+/g, '').trim();
env.NODE_OPTIONS = existingOpts ? existingOpts : env.NODE_OPTIONS;

// Use esbuild-register instead of tsx to eliminate heap waste from
// inline source maps, CJS polyfill duplication, and source string retention.
// Precompile plugins to shared-helpers cache if cache is missing.
const cacheDir = path.join(root, '.plugin-cache');
if (!fs.existsSync(path.join(cacheDir, 'cjs-helpers.js'))) {
  console.log('[run-tsx] Plugin cache missing, precompiling...');
  const pre = spawnSync(process.execPath, [path.join(__dirname, 'precompile-plugins.cjs')], {
    cwd: root, stdio: 'inherit',
  });
  if (pre.status !== 0) {
    console.error('[run-tsx] Precompile failed, continuing with on-the-fly compilation');
  }
}

const child = spawn(
  process.execPath,
  ['-r', 'tsconfig-paths/register', '-r', esbuildRegister, ...entryArgs],
  { cwd: root, env, stdio: 'inherit' }
);

const forwardedSignals = ['SIGTERM', 'SIGINT', 'SIGHUP'];
const seenSignals = new Set();
let childExited = false;

function cleanupSignalHandlers() {
  for (const signal of forwardedSignals) {
    process.removeListener(signal, handlers[signal]);
  }
}

const handlers = {};
for (const signal of forwardedSignals) {
  handlers[signal] = () => {
    if (childExited) return;
    if (seenSignals.has(signal)) {
      process.exit(1);
    }
    seenSignals.add(signal);
    child.kill(signal);
  };
  process.on(signal, handlers[signal]);
}

child.on('error', (err) => {
  childExited = true;
  cleanupSignalHandlers();
  console.error(`[run-tsx] Failed to spawn child: ${err.message}`);
  process.exit(1);
});

child.on('exit', (code, signal) => {
  childExited = true;
  cleanupSignalHandlers();
  if (code !== null) {
    process.exit(code);
  }
  if (signal) {
    // Re-raise the fatal signal to self with default disposition so callers
    // (PM2, shells, test runners) observe signal termination rather than exit 1.
    process.removeAllListeners(signal);
    try {
      process.kill(process.pid, signal);
    } catch {
      process.exit(1);
    }
    setTimeout(() => process.exit(1), 200);
    return;
  }
  process.exit(1);
});