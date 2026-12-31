'use strict';
/**
 * Precompile all .ts plugin files to .js with shared CJS helpers.
 * Run this script to generate the plugin cache.
 * Usage: node scripts/precompile-plugins.cjs
 */
const esbuild = require('esbuild');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { stripAndLinkHelpers, getTransformOptions } = require('./ts-compile-shared.cjs');

const PROJECT_ROOT = path.join(__dirname, '..');
const PLUGIN_DIRS = [
  path.join(PROJECT_ROOT, 'plugins'),
  path.join(PROJECT_ROOT, 'src', 'plugin'),
];
const HELPERS_PATH = path.join(PROJECT_ROOT, 'scripts', 'cjs-helpers.js');
const CACHE_DIR = path.join(PROJECT_ROOT, '.plugin-cache');

// Read target from tsconfig.json
let target = 'es2020';
try {
  const tsconfig = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'tsconfig.json'), 'utf8'));
  if (tsconfig.compilerOptions && tsconfig.compilerOptions.target) {
    target = tsconfig.compilerOptions.target;
  }
} catch {
  // fall back to es2020
}

async function precompileFile(tsPath, relPath) {
  const source = fs.readFileSync(tsPath, 'utf8');
  const result = await esbuild.transform(source, getTransformOptions(tsPath, target));
  const code = stripAndLinkHelpers(result.code, HELPERS_PATH);

  const cachePath = path.join(CACHE_DIR, relPath.replace(/\.ts$/, '.js'));
  fs.mkdirSync(path.dirname(cachePath), { recursive: true });
  fs.writeFileSync(cachePath, code, 'utf8');
  return cachePath;
}

async function runPool(tasks, concurrency, worker) {
  let next = 0;
  const runners = Array.from({ length: Math.min(concurrency, tasks.length) }, async () => {
    while (next < tasks.length) {
      const index = next++;
      await worker(tasks[index]);
    }
  });
  await Promise.all(runners);
}

async function main() {
  // Clean only precompiled plugin outputs; preserve the runtime transform cache.
  for (const staleDir of [path.join(CACHE_DIR, 'plugins'), path.join(CACHE_DIR, 'src', 'plugin')]) {
    fs.rmSync(staleDir, { recursive: true, force: true });
  }
  fs.mkdirSync(CACHE_DIR, { recursive: true });

  const helpersSrc = path.join(PROJECT_ROOT, 'scripts', 'cjs-helpers.js');
  const helpersDst = path.join(CACHE_DIR, 'cjs-helpers.js');
  fs.copyFileSync(helpersSrc, helpersDst);

  const tasks = [];
  for (const dir of PLUGIN_DIRS) {
    if (!fs.existsSync(dir)) continue;
    for (const file of fs.readdirSync(dir).filter(f => f.endsWith('.ts'))) {
      const tsPath = path.join(dir, file);
      tasks.push({ tsPath, relPath: path.relative(PROJECT_ROOT, tsPath) });
    }
  }

  const concurrency = Math.max(1, Number(process.env.TB_PRECOMPILE_CONCURRENCY) ||
    Math.max(1, Math.min(8, os.cpus().length)));
  let totalSize = 0;
  let succeeded = 0;
  let failed = 0;

  await runPool(tasks, concurrency, async (task) => {
    try {
      const cachePath = await precompileFile(task.tsPath, task.relPath);
      totalSize += fs.statSync(cachePath).size;
      succeeded++;
    } catch (err) {
      failed++;
      console.error(`  ✗ ${task.relPath}: ${err.message}`);
    }
  });

  console.log(`[precompile] Done! ${succeeded}/${tasks.length} files, ${(totalSize / 1024 / 1024).toFixed(2)} MB total` +
    (failed ? ` (${failed} failed)` : ''));
  if (failed > 0) {
    process.exitCode = 1;
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`[precompile] Fatal error: ${err.message}`);
    process.exitCode = 1;
  });
}
