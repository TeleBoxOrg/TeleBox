'use strict';
/**
 * Precompile all .ts plugin files to .js with shared CJS helpers.
 * Run this script to generate the plugin cache.
 * Usage: node scripts/precompile-plugins.cjs
 */
const esbuild = require('esbuild');
const fs = require('node:fs');
const path = require('node:path');
const { stripAndLinkHelpers } = require('./ts-compile-shared.cjs');

const PROJECT_ROOT = path.join(__dirname, '..');
const PLUGIN_DIRS = [
  path.join(PROJECT_ROOT, 'plugins'),
  path.join(PROJECT_ROOT, 'src', 'plugin'),
];
const HELPERS_PATH = path.join(PROJECT_ROOT, 'scripts', 'cjs-helpers.js');
const CACHE_DIR = path.join(PROJECT_ROOT, '.plugin-cache');
const BATCH_OUT_DIR = path.join(CACHE_DIR, 'batch');
const STRICT_DIRECTIVE = '"use strict";\n';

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

// esbuild.build(format: 'cjs') emits a leading "use strict"; directive before
// inline helpers, whereas transform() output starts directly at `var __...`.
// Preserve that directive and apply identical helper linking to the body.
function linkBuildHelpers(code) {
  if (code.startsWith(STRICT_DIRECTIVE)) {
    return STRICT_DIRECTIVE + stripAndLinkHelpers(code.slice(STRICT_DIRECTIVE.length), HELPERS_PATH);
  }
  return stripAndLinkHelpers(code, HELPERS_PATH);
}

function writeAtomic(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}`;
  try {
    fs.writeFileSync(tmpPath, content, 'utf8');
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    fs.rmSync(tmpPath, { force: true });
    throw err;
  }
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
  tasks.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));

  if (tasks.length === 0) {
    console.log('[precompile] Done! 0 files, 0.00 MB total');
    return;
  }

  const entryPoints = {};
  const targetByOutput = new Map();
  for (const task of tasks) {
    const key = task.relPath.replace(/\.ts$/, '').split(path.sep).join('/');
    entryPoints[key] = task.tsPath;
    task.cachePath = path.join(CACHE_DIR, task.relPath.replace(/\.ts$/, '.js'));
    targetByOutput.set(path.resolve(BATCH_OUT_DIR, `${key}.js`), task);
  }

  let result;
  try {
    result = await esbuild.build({
      entryPoints,
      bundle: false,
      format: 'cjs',
      platform: 'node',
      target,
      outdir: BATCH_OUT_DIR,
      outExtension: { '.js': '.js' },
      sourcemap: false,
      write: false,
    });
  } catch (err) {
    if (Array.isArray(err.errors)) {
      for (const e of err.errors) {
        const file = e.location && e.location.file ? `${e.location.file}: ` : '';
        console.error(`  ✗ ${file}${e.text}`);
      }
    }
    throw err;
  }

  if (result.outputFiles.length !== tasks.length) {
    throw new Error(`Expected ${tasks.length} precompile outputs, got ${result.outputFiles.length}`);
  }

  let totalSize = 0;
  const seen = new Set();
  for (const out of result.outputFiles) {
    const task = targetByOutput.get(path.resolve(out.path));
    if (!task || seen.has(task.cachePath)) {
      throw new Error(`Unexpected precompile output path: ${out.path}`);
    }
    seen.add(task.cachePath);
    try {
      const code = linkBuildHelpers(out.text);
      writeAtomic(task.cachePath, code);
      totalSize += Buffer.byteLength(code, 'utf8');
    } catch (err) {
      console.error(`  ✗ ${task.relPath}: ${err.message}`);
      throw err;
    }
  }

  console.log(`[precompile] Done! ${seen.size} files, ${(totalSize / 1024 / 1024).toFixed(2)} MB total`);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`[precompile] Fatal error: ${err.message}`);
    process.exitCode = 1;
  });
}
