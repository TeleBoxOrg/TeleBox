'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');
const SRC_ROOT = process.env.CYCLE_SRC_ROOT
  ? path.resolve(process.env.CYCLE_SRC_ROOT)
  : path.join(REPO_ROOT, 'src');
const ROOT_DIR = path.dirname(SRC_ROOT);

/**
 * Build a comment/string-masked copy of TS source that keeps the exact same
 * character offsets, and record string literal spans so module specifiers can
 * be read back from the original source.
 */
function maskSource(src) {
  const clean = src.split('');
  const strings = [];
  const n = src.length;
  let i = 0;

  const blank = (from, to) => {
    for (let k = from; k < to; k++) {
      clean[k] = src[k] === '\n' ? '\n' : ' ';
    }
  };

  while (i < n) {
    const ch = src[i];
    if (ch === '/' && src[i + 1] === '/') {
      let j = i + 2;
      while (j < n && src[j] !== '\n') j++;
      blank(i, j);
      i = j;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      let j = i + 2;
      while (j < n && !(src[j] === '*' && src[j + 1] === '/')) j++;
      j = Math.min(n, j + 2);
      blank(i, j);
      i = j;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      const start = i;
      let j = i + 1;
      while (j < n) {
        if (src[j] === '\\') {
          j += 2;
          continue;
        }
        if (src[j] === quote) {
          j++;
          break;
        }
        j++;
      }
      // Record value only for non-template-literal strings with quotes intact.
      if (quote !== '`') {
        strings.push({ start, end: j, value: src.slice(start + 1, j - 1) });
      }
      blank(start, j);
      i = j;
      continue;
    }
    i++;
  }

  return { clean: clean.join(''), strings };
}

function braceDepths(clean) {
  const depths = new Int32Array(clean.length);
  let d = 0;
  for (let i = 0; i < clean.length; i++) {
    depths[i] = d;
    const ch = clean[i];
    if (ch === '{') d++;
    else if (ch === '}') d = Math.max(0, d - 1);
  }
  return depths;
}

function skipSpaces(s, i) {
  while (i < s.length && /\s/.test(s[i])) i++;
  return i;
}

function findStatementEnd(src, start) {
  let braces = 0;
  for (let i = start; i < src.length; i++) {
    const ch = src[i];
    if (ch === '{') braces++;
    else if (ch === '}') {
      if (braces === 0) return i;
      braces--;
    } else if (ch === ';' && braces === 0) {
      return i + 1;
    } else if (ch === '\n' && braces === 0) {
      const before = src.slice(start, i);
      const trimmed = before.trimEnd();
      if (
        /\bfrom\s*$/i.test(trimmed) ||
        trimmed.endsWith('}') ||
        trimmed.endsWith(',') ||
        trimmed.endsWith('{')
      ) {
        continue;
      }
      if (trimmed.length > 0) return i;
    }
  }
  return src.length;
}

function isAllTypeSpecifiers(rawStatement) {
  const m = /^\s*(?:import|export)\s*\{([^}]*)\}\s*from\b/.exec(rawStatement);
  if (!m) return false;
  const items = m[1]
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return items.length > 0 && items.every((s) => s.startsWith('type '));
}

/**
 * Extract import/require specifiers according to the static graph rule:
 * - top-level `import ... from "..."` and side-effect `import "..."` (not `import type`,
 *   not pure `{ type X }` imports, not dynamic `import()`)
 * - top-level `export ... from "..."` re-exports (not `export type`)
 * - `require("...")` with a literal string argument: when includeRequiresInsideFunctions
 *   is false (default), only at top-level brace depth 0; when true, also inside functions.
 * Returns [{ kind: 'import' | 'export' | 'require', specifier, topLevel }].
 */
function collectModuleReferences(src, { includeRequiresInsideFunctions = false } = {}) {
  const { clean, strings } = maskSource(src);
  const depths = braceDepths(clean);
  const refs = [];
  const re = /\b(import|export|require)\b/g;
  let m;
  while ((m = re.exec(clean)) !== null) {
    const pos = m.index;
    const keyword = m[1];
    let p = pos - 1;
    while (p >= 0 && /\s/.test(clean[p])) p--;
    if (p >= 0 && clean[p] === '.') continue; // foo.require / obj.import

    if (keyword === 'require') {
      const open = skipSpaces(clean, pos + keyword.length);
      if (clean[open] !== '(') continue; // require.resolve / require.main
      const argStart = open + 1;
      const span = strings.find(
        (s) => s.start >= argStart && clean.slice(argStart, s.start).trim() === '',
      );
      if (!span) continue;
      let close = span.end;
      while (close < clean.length && /\s/.test(clean[close])) close++;
      if (clean[close] !== ')') continue;
      const topLevel = depths[pos] === 0;
      if (!topLevel && !includeRequiresInsideFunctions) continue;
      refs.push({ kind: 'require', specifier: span.value, topLevel });
      re.lastIndex = close + 1;
      continue;
    }

    if (depths[pos] !== 0) continue;

    if (keyword === 'import') {
      const next = skipSpaces(clean, pos + keyword.length);
      if (clean[next] === '(' || clean[next] === '.') continue; // dynamic import() / import.meta
      const end = findStatementEnd(clean, pos);
      const rawStatement = src.slice(pos, end);
      if (/^import\s+type\b/.test(rawStatement)) continue;
      if (isAllTypeSpecifiers(rawStatement)) continue;
      const spans = strings.filter((s) => s.start >= pos && s.end <= end);
      if (spans.length === 0) continue;
      refs.push({ kind: 'import', specifier: spans[spans.length - 1].value, topLevel: true });
      re.lastIndex = end;
      continue;
    }

    // export: only static re-export forms (`export { ... } from` / `export * from`) carry edges.
    const afterKeyword = skipSpaces(src, pos + keyword.length);
    if (/^export\s+type\b/.test(src.slice(pos))) continue;
    const firstChar = src[afterKeyword];
    if (firstChar !== '{' && firstChar !== '*') continue; // export function/const/class
    const end = findStatementEnd(clean, pos);
    const rawStatement = src.slice(pos, end);
    if (/^export\s+type\b/.test(rawStatement)) continue;
    if (isAllTypeSpecifiers(rawStatement)) continue;
    if (!/\bfrom\b/.test(clean.slice(pos, end))) continue;
    const spans = strings.filter((s) => s.start >= pos && s.end <= end);
    if (spans.length === 0) continue;
    refs.push({ kind: 'export', specifier: spans[spans.length - 1].value, topLevel: true });
    re.lastIndex = end;
  }

  return { refs, strings, clean, depths };
}

function toPosix(p) {
  return p.split(path.sep).join('/');
}

function listTsFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listTsFiles(full));
    else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) {
      out.push(full);
    }
  }
  return out;
}

function resolveSpecifier(rootDir, fromAbsFile, specifier) {
  const srcDir = path.join(rootDir, 'src');
  let base;
  if (specifier.startsWith('.')) {
    base = path.resolve(path.dirname(fromAbsFile), specifier);
  } else if (specifier.startsWith('@utils/')) {
    base = path.resolve(srcDir, 'utils', specifier.slice('@utils/'.length));
  } else {
    return null;
  }
  for (const candidate of [base, `${base}.ts`, path.join(base, 'index.ts')]) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      const rel = toPosix(path.relative(rootDir, candidate));
      if (rel.startsWith('src/') && rel.endsWith('.ts') && !rel.endsWith('.d.ts')) {
        return rel;
      }
      return null;
    }
  }
  return null;
}

/** Build static module graph of TypeScript files under src. Keys/values are rootDir-relative posix paths. */
function buildStaticGraph({ rootDir = ROOT_DIR, includeFunctionScopeRequires = false } = {}) {
  const files = listTsFiles(path.join(rootDir, 'src'));
  const adj = new Map();
  for (const file of files) {
    const rel = toPosix(path.relative(rootDir, file));
    const src = fs.readFileSync(file, 'utf-8');
    const { refs } = collectModuleReferences(src, {
      includeRequiresInsideFunctions: includeFunctionScopeRequires,
    });
    const edges = new Set();
    for (const ref of refs) {
      const target = resolveSpecifier(rootDir, file, ref.specifier);
      if (target && target !== rel) edges.add(target);
    }
    adj.set(rel, edges);
  }
  return adj;
}

/** Tarjan strongly connected components; returns only SCCs of size >= 2 (sorted). */
function findStronglyConnectedComponents(adj) {
  let index = 0;
  const indices = new Map();
  const lowlink = new Map();
  const onStack = new Set();
  const stack = [];
  const sccs = [];

  function strongconnect(v) {
    indices.set(v, index);
    lowlink.set(v, index);
    index++;
    stack.push(v);
    onStack.add(v);

    for (const w of adj.get(v) || []) {
      if (!adj.has(w)) continue;
      if (!indices.has(w)) {
        strongconnect(w);
        lowlink.set(v, Math.min(lowlink.get(v), lowlink.get(w)));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v), indices.get(w)));
      }
    }

    if (lowlink.get(v) === indices.get(v)) {
      const comp = [];
      let w;
      do {
        w = stack.pop();
        onStack.delete(w);
        comp.push(w);
      } while (w !== v);
      if (comp.length >= 2) sccs.push(comp.sort());
    }
  }

  for (const v of adj.keys()) {
    if (!indices.has(v)) strongconnect(v);
  }
  return sccs.sort((a, b) => a[0].localeCompare(b[0]));
}

function sortedEdges(pairs) {
  return pairs.sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
}

/** Return [from, to] pairs where src/utils/** depends on src/plugin/**. */
function collectUtilsToPluginEdges(adj) {
  const pairs = [];
  for (const [from, targets] of adj) {
    if (!from.startsWith('src/utils/')) continue;
    for (const to of targets) {
      if (to.startsWith('src/plugin/')) pairs.push([from, to]);
    }
  }
  return sortedEdges(pairs);
}

const FOUNDATION_FILES = [
  'src/utils/errors.ts',
  'src/utils/asyncHelpers.ts',
  'src/utils/htmlEscape.ts',
  'src/utils/atomicWrite.ts',
  'src/utils/startupHooks.ts',
  'src/utils/lowdbStore.ts',
  'src/utils/lowdbNodeCompat.ts',
  'src/utils/pathHelpers.ts',
  'src/utils/prefixes.ts',
];

/** Return [from, to] pairs where a foundation module depends on non-foundation src/**. */
function collectFoundationViolations(adj, foundationFiles = FOUNDATION_FILES) {
  const foundation = new Set(foundationFiles);
  const pairs = [];
  for (const [from, targets] of adj) {
    if (!foundation.has(from)) continue;
    for (const to of targets) {
      if (to.startsWith('src/') && !foundation.has(to)) pairs.push([from, to]);
    }
  }
  return sortedEdges(pairs);
}

/**
 * Scan static named imports from specifiers ending in `pluginManager` for
 * getPrefixes/setPrefixes (matching imported name before `as`, ignoring type-only imports).
 * Input: [{ file, source }]. Returns [{ file, names }].
 */
function findPluginManagerPrefixImports(sources) {
  const watched = new Set(['getPrefixes', 'setPrefixes']);
  const out = [];
  for (const { file, source } of sources) {
    const { clean, strings } = maskSource(source);
    const re = /\bimport\s*\{([^}]*)\}\s*from\b/g;
    const names = new Set();
    let m;
    while ((m = re.exec(clean)) !== null) {
      const stmtStart = m.index;
      if (/^import\s+type\b/.test(source.slice(stmtStart))) continue;
      const afterBrace = stmtStart + m[0].lastIndexOf('}');
      const span = strings.find((s) => s.start > afterBrace);
      if (!span || !span.value.endsWith('pluginManager')) continue;
      for (const rawItem of m[1].split(',')) {
        const item = rawItem.trim();
        if (!item || item.startsWith('type ')) continue;
        const idMatch = /^([A-Za-z_$][\w$]*)(?:\s+as\s+[A-Za-z_$][\w$]*)?$/.exec(item);
        if (idMatch && watched.has(idMatch[1])) names.add(idMatch[1]);
      }
    }
    if (names.size > 0) out.push({ file, names: [...names].sort() });
  }
  return out;
}

// ---------- Tests ----------

test('extractor handles imports/re-exports/top-level require and ignores type/dynamic/lazy', () => {
  const src = `
import fs from "fs";
import type { T } from "./types";
import {
  a,
  type B,
} from "./multi";
import { type OnlyType } from "./typeOnlyNamed";
import "./sideEffect";
export { x } from "./reexport";
export * from "./starExport";
export type { Y } from "./typeExport";
export { type Z } from "./allTypeExport";
export const localValue = "import q from './fakeInString'";
// import fake from "./fakeInComment";
/* import alsoFake from "./alsoFakeComment" */
const topReq = require("./topRequire");
import("./dynamicImport");
const fn = () => {
  const lazy = require("./lazyInFunction");
  return lazy;
};
if (cond) {
  require("./conditionalLazy");
}
mod.require("./methodCall");
console.log('require("./fakeInRuntimeString")');
`;
  const { refs } = collectModuleReferences(src);
  assert.deepEqual(refs.map((r) => r.specifier), [
    'fs',
    './multi',
    './sideEffect',
    './reexport',
    './starExport',
    './topRequire',
  ]);
  for (const ref of refs) assert.equal(ref.topLevel, true);

  const all = collectModuleReferences(src, { includeRequiresInsideFunctions: true });
  assert.ok(all.refs.some((r) => r.kind === 'require' && r.specifier === './lazyInFunction' && r.topLevel === false));
});

test('graph builder + Tarjan find real static cycles, @utils aliases, and skip lazy cycles', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-cycles-fixture-'));
  try {
    const files = {
      'src/utils/panel/a.ts': `import { b } from "@utils/panel/b";\nexport const a = 1;\n`,
      'src/utils/panel/b.ts': `import { a } from "./a";\nexport const b = 2;\n`,
      'src/utils/panel/types.ts': `export interface X { a: number }\n`,
      'src/utils/panel/typeOnly.ts': `import type { X } from "./types";\nexport type Y = X;\n`,
      'src/utils/panel/lazyA.ts': `export function run() { const { lazyB } = require("./lazyB"); return lazyB; }\n`,
      'src/utils/panel/lazyB.ts': `import { run } from "./lazyA";\nexport function lazyB() { return run; }\n`,
      'src/utils/panel/index.ts': `export { a } from "./a";\n`,
      'src/plugin/consumer.ts': `import { a } from "@utils/panel";\nexport const c = a;\n`,
    };
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(tmpRoot, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, 'utf-8');
    }

    const adj = buildStaticGraph({ rootDir: tmpRoot });
    assert.ok(adj.get('src/utils/panel/a.ts').has('src/utils/panel/b.ts'));
    assert.ok(adj.get('src/utils/panel/b.ts').has('src/utils/panel/a.ts'));
    assert.ok(adj.get('src/utils/panel/typeOnly.ts').size === 0);
    assert.ok(adj.get('src/utils/panel/lazyA.ts').size === 0);
    assert.ok(adj.get('src/plugin/consumer.ts').has('src/utils/panel/index.ts'));

    const sccs = findStronglyConnectedComponents(adj);
    assert.deepEqual(sccs, [['src/utils/panel/a.ts', 'src/utils/panel/b.ts']]);

    // With function-body requires counted, lazyA/lazyB also form an SCC.
    const adjWithLazy = buildStaticGraph({ rootDir: tmpRoot, includeFunctionScopeRequires: true });
    const lazySccs = findStronglyConnectedComponents(adjWithLazy);
    assert.ok(lazySccs.some((c) => c.includes('src/utils/panel/lazyA.ts') && c.includes('src/utils/panel/lazyB.ts')));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('src/utils/panel has zero static strongly connected components', () => {
  const adj = buildStaticGraph({ rootDir: ROOT_DIR });
  const sccs = findStronglyConnectedComponents(adj);
  const panelSccs = sccs.filter((comp) =>
    comp.some((file) => file.startsWith('src/utils/panel/')),
  );
  assert.deepEqual(panelSccs, [], `Unexpected cycles in src/utils/panel: ${JSON.stringify(panelSccs)}`);
});

test('panel runtime cycle breaker structure is in place', () => {
  const adj = buildStaticGraph({ rootDir: ROOT_DIR });

  const panelRuntimeId = 'src/utils/panel/panelRuntime.ts';
  const controllerId = 'src/utils/panel/controller.ts';
  const httpServerId = 'src/utils/panel/httpServer.ts';
  const indexId = 'src/utils/panel/index.ts';

  assert.ok(adj.has(panelRuntimeId), 'src/utils/panel/panelRuntime.ts must exist');
  assert.deepEqual([...adj.get(controllerId)], [panelRuntimeId], 'controller.ts must only re-export from panelRuntime');
  assert.ok(adj.get(panelRuntimeId).has(httpServerId), 'panelRuntime imports httpServer at top level');
  assert.ok(!adj.get(httpServerId).has(controllerId), 'httpServer must not statically import controller');

  const panelRuntimeSrc = fs.readFileSync(path.join(SRC_ROOT, 'utils/panel/panelRuntime.ts'), 'utf-8');
  for (const name of [
    'ensurePanelProviders',
    'teardownPanelProviders',
    'applyPanelRuntimeFromConfig',
    'shutdownPanelRuntime',
  ]) {
    assert.match(panelRuntimeSrc, new RegExp(`export (?:async )?function ${name}\\b`));
  }

  const controllerSrc = fs.readFileSync(path.join(SRC_ROOT, 'utils/panel/controller.ts'), 'utf-8');
  assert.doesNotMatch(controllerSrc, /export\s+(?:async\s+)?function\b/);
  assert.doesNotMatch(controllerSrc, /from\s+["']\.\/httpServer["']/);

  const httpServerSrc = fs.readFileSync(path.join(SRC_ROOT, 'utils/panel/httpServer.ts'), 'utf-8');
  const httpRefs = collectModuleReferences(httpServerSrc, {
    includeRequiresInsideFunctions: true,
  }).refs;
  const controllerRequires = httpRefs.filter(
    (r) => r.kind === 'require' && r.specifier === './controller',
  );
  assert.deepEqual(controllerRequires, [], 'httpServer must not require("./controller")');
  const runtimeRequires = httpRefs.filter(
    (r) => r.kind === 'require' && r.specifier === './panelRuntime',
  );
  assert.equal(runtimeRequires.length, 1, 'httpServer lazily requires ./panelRuntime once');
  assert.equal(runtimeRequires[0].topLevel, false, 'require("./panelRuntime") stays lazy inside handler');

  const indexSrc = fs.readFileSync(path.join(SRC_ROOT, 'utils/panel/index.ts'), 'utf-8');
  const indexRefs = collectModuleReferences(indexSrc).refs.map((r) => r.specifier);
  assert.ok(indexRefs.includes('./controller'), 'panel barrel still re-exports from ./controller');
});

test('versionSwitch modules, barrel, state and core have zero static cycles', () => {
  const adj = buildStaticGraph({ rootDir: ROOT_DIR });
  const sccs = findStronglyConnectedComponents(adj);
  const isVersionSwitchScope = (file) =>
    file.startsWith('src/utils/versionSwitch/') ||
    file === 'src/utils/versionSwitchPaths.ts' ||
    file === 'src/utils/versionSwitchState.ts' ||
    file === 'src/utils/versionSwitchCore.ts';
  const versionSwitchSccs = sccs.filter((comp) => comp.some(isVersionSwitchScope));
  assert.deepEqual(
    versionSwitchSccs,
    [],
    `Unexpected cycles touching versionSwitch modules: ${JSON.stringify(versionSwitchSccs)}`,
  );

  const barrelId = 'src/utils/versionSwitchPaths.ts';
  const pathsId = 'src/utils/versionSwitch/paths.ts';
  const installId = 'src/utils/versionSwitch/install.ts';
  const layoutId = 'src/utils/versionSwitch/layout.ts';
  const repoId = 'src/utils/versionSwitch/repo.ts';
  const processId = 'src/utils/versionSwitch/process.ts';
  const stateId = 'src/utils/versionSwitchState.ts';
  const coreId = 'src/utils/versionSwitchCore.ts';

  for (const id of [barrelId, pathsId, installId, layoutId, repoId, processId, stateId, coreId]) {
    assert.ok(adj.has(id), `${id} must exist`);
  }

  // Dependency direction: barrel -> submodules -> paths/install -> state (never back to barrel).
  for (const sub of [pathsId, layoutId, repoId, processId]) {
    assert.ok(adj.get(barrelId).has(sub), `barrel must re-export from ${sub}`);
  }
  assert.ok(adj.get(pathsId).has(stateId), 'paths.ts imports DEFAULT_SWITCH_HOME from versionSwitchState');
  assert.ok(!adj.get(pathsId).has(layoutId) && !adj.get(pathsId).has(repoId), 'paths.ts stays below layout/repo');
  assert.ok(adj.get(installId).has(pathsId), 'install.ts uses node_modules/repo helpers from paths.ts');
  assert.ok(!adj.get(installId).has(layoutId) && !adj.get(installId).has(repoId), 'install.ts stays below layout/repo');
  assert.ok(adj.get(layoutId).has(pathsId) && !adj.get(layoutId).has(installId), 'layout.ts imports paths.ts and not install.ts');
  assert.ok(!adj.get(layoutId).has(repoId), 'layout.ts must not import repo.ts');
  assert.ok(adj.get(repoId).has(layoutId) && adj.get(repoId).has(pathsId), 'repo.ts imports layout.ts and paths.ts');
  assert.ok(adj.get(processId).has(pathsId) && !adj.get(processId).has(layoutId) && !adj.get(processId).has(repoId));
  assert.ok(!adj.get(stateId).has(barrelId), 'versionSwitchState.ts must not statically import versionSwitchPaths barrel');
  assert.ok(!adj.get(coreId).has(barrelId), 'versionSwitchCore.ts must not statically import versionSwitchPaths barrel');

  const barrelSrc = fs.readFileSync(path.join(SRC_ROOT, 'utils/versionSwitchPaths.ts'), 'utf-8');
  assert.doesNotMatch(barrelSrc, /\bfunction\b/, 'barrel must only re-export, not implement functions');
});

// ---------- Architecture governance guards (C-01) ----------

test('src/** has zero global static strongly connected components', () => {
  const adj = buildStaticGraph({ rootDir: ROOT_DIR });
  assert.deepEqual(findStronglyConnectedComponents(adj), []);
});

test('src/utils/** never depends on src/plugin/** (static or lazy require)', () => {
  const adj = buildStaticGraph({ rootDir: ROOT_DIR, includeFunctionScopeRequires: true });
  assert.deepEqual(collectUtilsToPluginEdges(adj), []);
});

test('collectUtilsToPluginEdges flags lazy and aliased utils->plugin edges, ignores reverse', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-layer-fixture-'));
  try {
    const files = {
      'src/utils/bad-lazy.ts': 'export function f(){ return require("../plugin/target"); }\n',
      'src/utils/bad-static.ts': 'import { t } from "@utils/../plugin/target";\nexport const x = t;\n',
      'src/utils/ok.ts': 'export const ok = 1;\n',
      'src/plugin/target.ts': 'export const t = 1;\n',
      'src/plugin/ok.ts': 'import { ok } from "@utils/ok";\nexport const v = ok;\n',
    };
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(tmpRoot, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, 'utf-8');
    }
    const adj = buildStaticGraph({ rootDir: tmpRoot, includeFunctionScopeRequires: true });
    assert.deepEqual(collectUtilsToPluginEdges(adj), [
      ['src/utils/bad-lazy.ts', 'src/plugin/target.ts'],
      ['src/utils/bad-static.ts', 'src/plugin/target.ts'],
    ]);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('foundation modules only depend on other foundation modules', () => {
  const adj = buildStaticGraph({ rootDir: ROOT_DIR, includeFunctionScopeRequires: true });
  assert.deepEqual(collectFoundationViolations(adj, FOUNDATION_FILES), []);
});

test('collectFoundationViolations flags runtime imports and allows foundation edges', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-foundation-fixture-'));
  try {
    const files = {
      'src/utils/errors.ts': 'import { rm } from "../runtimeManager";\nimport { getPrefixes } from "./prefixes";\nexport const e = [rm, getPrefixes];\n',
      'src/utils/prefixes.ts': 'export const getPrefixes = () => ["."];\n',
      'src/runtimeManager.ts': 'export const rm = 1;\n',
    };
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(tmpRoot, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, 'utf-8');
    }
    const adj = buildStaticGraph({ rootDir: tmpRoot });
    assert.deepEqual(collectFoundationViolations(adj, FOUNDATION_FILES), [
      ['src/utils/errors.ts', 'src/runtimeManager.ts'],
    ]);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('core imports getPrefixes from @utils/prefixes, not pluginManager', () => {
  const sources = listTsFiles(path.join(ROOT_DIR, 'src')).map((file) => ({
    file: toPosix(path.relative(ROOT_DIR, file)),
    source: fs.readFileSync(file, 'utf-8'),
  }));
  const violations = findPluginManagerPrefixImports(sources).filter(
    (entry) => entry.file !== 'src/utils/pluginManager.ts',
  );
  assert.deepEqual(violations, []);

  const managerSrc = fs.readFileSync(path.join(SRC_ROOT, 'utils/pluginManager.ts'), 'utf-8');
  assert.match(managerSrc, /export\s*\{[^}]*\bgetPrefixes\b[^}]*\}/, 'pluginManager must re-export getPrefixes');

  const prefixesSrc = fs.readFileSync(path.join(SRC_ROOT, 'utils/prefixes.ts'), 'utf-8');
  assert.deepEqual(collectModuleReferences(prefixesSrc).refs, [], 'prefixes.ts must be self-contained');
});

test('findPluginManagerPrefixImports detects pluginManager prefix imports with aliases/multiline', () => {
  const sources = [
    { file: 'a.ts', source: 'import { getPrefixes } from "@utils/pluginManager";\n' },
    { file: 'b.ts', source: 'import { getPrefixes } from "@utils/prefixes";\n' },
    { file: 'c.ts', source: 'import { loadPlugins, setPrefixes as sp } from "./pluginManager";\n' },
    {
      file: 'd.ts',
      source: 'import {\n  type Plugin,\n  setPrefixes,\n  getPrefixes as gp,\n} from "../utils/pluginManager";\nimport type { getPrefixes as t } from "./pluginManager";\n',
    },
  ];
  assert.deepEqual(findPluginManagerPrefixImports(sources), [
    { file: 'a.ts', names: ['getPrefixes'] },
    { file: 'c.ts', names: ['setPrefixes'] },
    { file: 'd.ts', names: ['getPrefixes', 'setPrefixes'] },
  ]);
});

test('logger depends on channelGapBreaker, never the reverse', () => {
  const adj = buildStaticGraph({ rootDir: ROOT_DIR });
  const loggerId = 'src/utils/logger.ts';
  const breakerId = 'src/utils/channelGapBreaker.ts';
  assert.ok(adj.get(loggerId).has(breakerId), 'logger.ts must import channelGapBreaker.ts');
  assert.ok(!adj.get(breakerId).has(loggerId), 'channelGapBreaker.ts must not import logger.ts');

  const breakerAbs = path.join(SRC_ROOT, 'utils/channelGapBreaker.ts');
  const breakerSrc = fs.readFileSync(breakerAbs, 'utf-8');
  const refs = collectModuleReferences(breakerSrc, { includeRequiresInsideFunctions: true }).refs;
  const loggerRefs = refs.filter(
    (r) =>
      r.specifier === './logger' ||
      r.specifier === '@utils/logger' ||
      resolveSpecifier(ROOT_DIR, breakerAbs, r.specifier) === loggerId,
  );
  assert.deepEqual(loggerRefs, []);
});

test('logger import detector catches lazy require("./logger") in channelGapBreaker source', () => {
  const sample = 'export function f() { const log = require("./logger"); return log; }\n';
  const refs = collectModuleReferences(sample, { includeRequiresInsideFunctions: true }).refs;
  const loggerRefs = refs.filter((r) => r.specifier === './logger' || r.specifier === '@utils/logger');
  assert.deepEqual(loggerRefs, [{ kind: 'require', specifier: './logger', topLevel: false }]);
});
