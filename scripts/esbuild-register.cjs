'use strict';
/**
 * Lightweight TypeScript loader using esbuild transformSync.
 * Replaces tsx at runtime to cut V8 heap waste:
 *   - No inline source-map data URIs
 *   - Minimal CJS interop polyfill vs tsx's bloated wrapper
 *   - Compiled JS is smaller than original TS source retained by tsx
 *   - Shared CJS helpers instead of per-file inlining
 *   - Precompiled plugins skip runtime compilation entirely
 *   - Disk transform cache for non-plugin .ts/.tsx files
 *
 * Path aliases (@utils/*, etc.) are resolved by tsconfig-paths/register,
 * which must be loaded via -r BEFORE this module.
 */
const esbuild = require('esbuild');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { register } = require('node:module');
const { pathToFileURL } = require('node:url');
const { stripAndLinkHelpers, getTransformOptions } = require('./ts-compile-shared.cjs');

// Register ESM loader for dynamic import() with path aliases and .ts files
register(pathToFileURL(path.join(__dirname, 'esbuild-esm-loader.mjs')).href);

// Read target from tsconfig.json once at startup
let target = 'es2020';
try {
  const tsconfig = JSON.parse(
    fs.readFileSync(path.join(process.cwd(), 'tsconfig.json'), 'utf8')
  );
  if (tsconfig.compilerOptions && tsconfig.compilerOptions.target) {
    target = tsconfig.compilerOptions.target;
  }
} catch {
  // fall back to es2020
}

// Precompiled plugin cache
const PROJECT_ROOT = path.join(__dirname, '..');
const CACHE_DIR = path.join(PROJECT_ROOT, '.plugin-cache');
const TRANSFORM_CACHE_DIR = path.join(CACHE_DIR, 'transform');
const PLUGIN_DIRS = [
  path.join(PROJECT_ROOT, 'plugins'),
  path.join(PROJECT_ROOT, 'src', 'plugin'),
];
const HELPERS_PATH = path.join(__dirname, 'cjs-helpers.js');

function getCachedPluginPath(filename) {
  const normalized = path.resolve(filename);
  for (const pluginDir of PLUGIN_DIRS) {
    if (normalized.startsWith(pluginDir + path.sep)) {
      const relPath = path.relative(PROJECT_ROOT, normalized);
      const cachePath = path.join(CACHE_DIR, relPath.replace(/\.ts$/, '.js'));
      try {
        const cacheStat = fs.statSync(cachePath);
        try {
          // 源文件比缓存新（如插件热更新后未重跑 precompile）→ 缓存失效，回退到即时编译
          if (fs.statSync(normalized).mtimeMs > cacheStat.mtimeMs) {
            return null;
          }
        } catch { /* source stat 失败则沿用缓存 */ }
        return cachePath;
      } catch {
        // 缓存不存在则回退到即时编译
      }
    }
  }
  return null;
}

function getTransformCachePath(source, loader) {
  const hash = crypto.createHash('sha256')
    .update(`${esbuild.version}\0${target}\0${loader}\0${source}`)
    .digest('hex');
  return path.join(TRANSFORM_CACHE_DIR, `${hash}.js`);
}

/**
 * Compile a .ts (or .tsx) file with esbuild and hand the JS to Node's module system.
 * - Precompiled plugins load cached .js directly (no runtime compilation)
 * - All other .ts files compile via a disk transform cache with shared CJS helpers
 */
function compileTS(module, filename) {
  // Check for precompiled cache first (plugin files)
  const cachedPath = getCachedPluginPath(filename);
  if (cachedPath) {
    const code = fs.readFileSync(cachedPath, 'utf8');
    module._compile(code, filename);
    return;
  }

  const source = fs.readFileSync(filename, 'utf8');
  const loader = path.extname(filename) === '.tsx' ? 'tsx' : 'ts';
  const cachePath = getTransformCachePath(source, loader);
  try {
    const cached = fs.readFileSync(cachePath, 'utf8');
    module._compile(cached, filename);
    return;
  } catch {
    // Cache miss or unreadable cache — fall through to fresh compile
  }

  const result = esbuild.transformSync(source, getTransformOptions(filename, target));
  const code = stripAndLinkHelpers(result.code, HELPERS_PATH);

  try {
    fs.mkdirSync(TRANSFORM_CACHE_DIR, { recursive: true });
    const tmpPath = `${cachePath}.tmp-${process.pid}`;
    fs.writeFileSync(tmpPath, code, 'utf8');
    fs.renameSync(tmpPath, cachePath);
  } catch {
    // Cache write failure must never break module loading
  }

  module._compile(code, filename);
}

require.extensions['.ts'] = compileTS;
require.extensions['.tsx'] = compileTS;

// lowdb 7 compatibility for stale plugins: they still do
// `import { Low } from "lowdb"` (value import), but lowdb 8 only exports
// `open`. Merge the compat classes into the module for plugin files only so
// core's own `import { open } from "lowdb"` stays untouched.
const Module = require('node:module');
const originalLoad = Module._load;
let lowdbCompat = null;
const lowdbMergedCache = new WeakMap();
function isPluginFilename(filename) {
  return (
    typeof filename === 'string' &&
    (filename.includes(path.sep + 'plugins' + path.sep) ||
      filename.includes(path.sep + 'src' + path.sep + 'plugin' + path.sep))
  );
}
Module._load = function (request, parent, isMain) {
  if (request !== 'lowdb') return originalLoad.apply(this, arguments);
  const loaded = originalLoad.apply(this, arguments);
  if (isPluginFilename(parent?.filename)) {
    if ((typeof loaded === 'object' && loaded !== null) || typeof loaded === 'function') {
      let merged = lowdbMergedCache.get(loaded);
      if (!merged) {
        if (!lowdbCompat) {
          lowdbCompat = require(path.join(__dirname, '..', 'src', 'utils', 'lowdbNodeCompat.ts'));
        }
        merged = {
          ...loaded,
          Low: lowdbCompat.Low,
          JSONFile: lowdbCompat.JSONFile,
          JSONFilePreset: lowdbCompat.JSONFilePreset,
        };
        lowdbMergedCache.set(loaded, merged);
      }
      return merged;
    }
  }
  return loaded;
};
