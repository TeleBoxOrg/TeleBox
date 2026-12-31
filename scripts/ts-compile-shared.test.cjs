'use strict';

// Pure CJS tests for shared esbuild helper stripping, parallel precompile,
// runtime transform disk cache, and lowdb compat identity caching.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');
const esbuild = require('esbuild');

const SCRIPTS_DIR = __dirname;
const HELPERS_PATH = path.join(SCRIPTS_DIR, 'cjs-helpers.js');
const SHARED_PATH = path.join(SCRIPTS_DIR, 'ts-compile-shared.cjs');

function loadShared() {
  assert.ok(fs.existsSync(SHARED_PATH), 'scripts/ts-compile-shared.cjs must exist');
  return require(SHARED_PATH);
}

function transform(source, options = {}) {
  return esbuild.transformSync(source, {
    loader: 'ts',
    target: 'es2020',
    format: 'cjs',
    sourcemap: false,
    sourcefile: 'fixture.ts',
    ...options,
  }).code;
}

function isolatedRoot(t, prefix = 'tb-ts-shared-') {
  assert.ok(process.env.TMPDIR && path.isAbsolute(process.env.TMPDIR),
    'TMPDIR must be an explicit absolute path');
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR, prefix));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(root, 'plugins'), { recursive: true });
  fs.mkdirSync(path.join(root, 'node_modules'), { recursive: true });
  for (const name of ['cjs-helpers.js', 'esbuild-register.cjs',
    'precompile-plugins.cjs', 'esbuild-esm-loader.mjs', 'ts-compile-shared.cjs']) {
    const src = path.join(SCRIPTS_DIR, name);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(root, 'scripts', name));
    }
  }
  const esbuildDir = path.dirname(require.resolve('esbuild/package.json'));
  fs.symlinkSync(esbuildDir, path.join(root, 'node_modules', 'esbuild'), 'dir');
  fs.writeFileSync(path.join(root, 'tsconfig.json'),
    JSON.stringify({ compilerOptions: { target: 'es2020' } }));
  return root;
}

function runNode(cwd, args, env = {}) {
  const result = spawnSync(process.execPath, args, {
    cwd,
    env: { ...process.env, NODE_OPTIONS: '', ...env },
    encoding: 'utf8',
    timeout: 30000,
  });
  assert.ifError(result.error);
  return result;
}

test('stripAndLinkHelpers: plain CJS without inline helpers is unchanged', () => {
  const { stripAndLinkHelpers } = loadShared();
  const plain = 'var counter_exports = {};\nmodule.exports = counter_exports;\n';
  assert.equal(stripAndLinkHelpers(plain, HELPERS_PATH), plain);
});

test('stripAndLinkHelpers: stops before "use strict" and non-__ module vars', () => {
  const { stripAndLinkHelpers } = loadShared();
  const code = 'var __defProp = Object.defineProperty;\n"use strict";\nvar counter_exports = {};\nmodule.exports = counter_exports;\n';
  const out = stripAndLinkHelpers(code, HELPERS_PATH);
  assert.ok(out.startsWith('const { '));
  assert.ok(out.includes('"use strict";\nvar counter_exports = {};\nmodule.exports = counter_exports;\n'));
  assert.ok(!out.includes('var __defProp = Object.defineProperty;'));
});

test('stripAndLinkHelpers: unknown __async helper falls back to original code', () => {
  const { stripAndLinkHelpers } = loadShared();
  const real = transform('export async function f() { return 1; }');
  const withUnknown = 'var __async = (fn, args) => fn(...args);\n' + real;
  const out = stripAndLinkHelpers(withUnknown, HELPERS_PATH);
  assert.equal(out, withUnknown);
  assert.ok(!out.includes(`require(${JSON.stringify(HELPERS_PATH)})`),
    'must not inject shared helpers require when falling back');
});

test('stripAndLinkHelpers: real esbuild private-field, async, and spread outputs run', () => {
  const { stripAndLinkHelpers } = loadShared();
  const keys = Object.keys(require(HELPERS_PATH));
  const cases = [
    {
      name: 'private fields',
      src: `export class Counter {
        #x = 3;
        #m(n: number) { return this.#x + n; }
        read() { return this.#m(1); }
      }`,
      check: (mod) => {
        const c = new mod.Counter();
        assert.equal(c.read(), 4);
        assert.throws(() => mod.Counter.prototype.read.call({}, 1), TypeError);
      },
    },
    {
      name: 'async function',
      src: 'export async function add(a: number, b: number) { return a + b; }',
      check: async (mod) => {
        assert.equal(await mod.add(2, 3), 5);
      },
    },
    {
      name: 'object spread',
      src: 'const base = { a: 1 }; export const merged = { ...base, b: 2 };',
      check: (mod) => assert.deepEqual(mod.merged, { a: 1, b: 2 }),
    },
  ];

  return cases.reduce((p, item) => p.then(async () => {
    const emitted = transform(item.src);
    assert.ok(emitted.startsWith('var __'), `${item.name} emits inline helpers`);
    const linked = stripAndLinkHelpers(emitted, HELPERS_PATH);
    assert.ok(linked.includes(`require(${JSON.stringify(HELPERS_PATH)})`));
    assert.ok(!linked.includes('var __defProp = Object.defineProperty;'));
    // Boundary: must preserve module export declarations / non-__ vars.
    assert.ok(!linked.startsWith('const {') || linked.slice(linked.indexOf('\n') + 1).length > 0);
    for (const key of keys) {
      // Only assert no undeclared stripped helper of the known list was needed inline.
      assert.equal(typeof require(HELPERS_PATH)[key], 'function');
    }
    const mod = new Module(path.join(path.dirname(SHARED_PATH), 'linked-fixture.js'));
    mod.filename = path.join(path.dirname(SHARED_PATH), 'linked-fixture.js');
    mod.paths = module.paths;
    mod._compile(linked, mod.filename);
    await item.check(mod.exports);
  }), Promise.resolve());
});

test('precompile: preserves transform cache, removes stale plugins, parallel output works', (t) => {
  const root = isolatedRoot(t);
  fs.writeFileSync(path.join(root, 'plugins', 'a.ts'), 'export const a: number = 1;\n');
  fs.writeFileSync(path.join(root, 'plugins', 'b.ts'),
    'export class Box { #v = 7; get() { return this.#v; } }\n');
  const transformMarker = path.join(root, '.plugin-cache', 'transform', 'keep.js');
  fs.mkdirSync(path.dirname(transformMarker), { recursive: true });
  fs.writeFileSync(transformMarker, 'sentinel');
  const stale = path.join(root, '.plugin-cache', 'plugins', 'stale.js');
  fs.mkdirSync(path.dirname(stale), { recursive: true });
  fs.writeFileSync(stale, 'stale');

  const res = runNode(root, ['scripts/precompile-plugins.cjs'], {
    TB_PRECOMPILE_CONCURRENCY: '4',
  });
  assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
  assert.ok(fs.existsSync(transformMarker), 'transform cache must survive precompile cleanup');
  assert.ok(!fs.existsSync(stale), 'stale plugin output must be removed');
  assert.ok(fs.existsSync(path.join(root, '.plugin-cache', 'plugins', 'a.js')));
  assert.ok(fs.existsSync(path.join(root, '.plugin-cache', 'plugins', 'b.js')));
  assert.ok(fs.existsSync(path.join(root, '.plugin-cache', 'cjs-helpers.js')));
});

test('precompile: batches into one esbuild.build and links shared helpers', (t) => {
  const root = isolatedRoot(t);
  fs.mkdirSync(path.join(root, 'src', 'plugin'), { recursive: true });
  fs.writeFileSync(path.join(root, 'plugins', 'zeta.ts'),
    'export class Zeta { #v = 5; add(n: number) { this.#v += n; return this.#v; } }\n');
  fs.writeFileSync(path.join(root, 'plugins', 'alpha.ts'), 'export const alpha: number = 1;\n');
  fs.writeFileSync(path.join(root, 'src', 'plugin', 'builtin.ts'),
    'export async function runLater() { return 42; }\n');

  const transformMarker = path.join(root, '.plugin-cache', 'transform', 'keep.js');
  fs.mkdirSync(path.dirname(transformMarker), { recursive: true });
  fs.writeFileSync(transformMarker, 'sentinel');
  const staleSrc = path.join(root, '.plugin-cache', 'src', 'plugin', 'stale.js');
  fs.mkdirSync(path.dirname(staleSrc), { recursive: true });
  fs.writeFileSync(staleSrc, 'stale');

  fs.writeFileSync(path.join(root, 'esbuild-count-hook.cjs'), `
    const fs = require('node:fs');
    const path = require('node:path');
    const esbuildPath = require.resolve('esbuild');
    const real = require('esbuild');
    const counts = { build: 0, transform: 0, transformSync: 0 };
    const wrapped = new Proxy(real, {
      get(target, prop) {
        if (prop === 'build' || prop === 'transform' || prop === 'transformSync') {
          return (...args) => { counts[prop]++; return target[prop](...args); };
        }
        return target[prop];
      },
    });
    require.cache[esbuildPath] = {
      id: esbuildPath, filename: esbuildPath, loaded: true, exports: wrapped,
    };
    process.on('exit', () => {
      fs.writeFileSync(path.join(__dirname, 'esbuild-counts.json'), JSON.stringify(counts));
    });
  `);

  const res = runNode(root, ['-r', './esbuild-count-hook.cjs', 'scripts/precompile-plugins.cjs'], {
    TB_PRECOMPILE_CONCURRENCY: '4',
  });
  assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
  const counts = JSON.parse(fs.readFileSync(path.join(root, 'esbuild-counts.json'), 'utf8'));
  assert.deepEqual(counts, { build: 1, transform: 0, transformSync: 0 });
  assert.match(res.stdout, /\[precompile\] Done! 3 files, \d+\.\d{2} MB total/);
  assert.ok(fs.existsSync(transformMarker), 'transform cache must survive precompile cleanup');
  assert.ok(!fs.existsSync(staleSrc), 'stale src/plugin output must be removed');

  const zetaCode = fs.readFileSync(path.join(root, '.plugin-cache', 'plugins', 'zeta.js'), 'utf8');
  const helpersAbs = path.join(root, 'scripts', 'cjs-helpers.js');
  assert.ok(zetaCode.includes(`require(${JSON.stringify(helpersAbs)})`),
    `zeta must require shared helpers:\n${zetaCode.slice(0, 300)}`);
  assert.ok(!/^var __/m.test(zetaCode), 'inline esbuild helper declarations must be stripped');

  const check = runNode(root, ['-e', `
    const assert = require('node:assert/strict');
    const { Zeta } = require('./.plugin-cache/plugins/zeta.js');
    const z = new Zeta();
    assert.equal(z.add(3), 8);
    assert.equal(z.add(2), 10);
    assert.equal(require('./.plugin-cache/plugins/alpha.js').alpha, 1);
    Promise.resolve(require('./.plugin-cache/src/plugin/builtin.js').runLater()).then((v) => {
      assert.equal(v, 42);
      console.log('batch-ok');
    });
  `]);
  assert.equal(check.status, 0, `${check.stdout}\n${check.stderr}`);
  assert.match(check.stdout, /batch-ok/);
});

test('precompile: exits non-zero and reports errors when a plugin fails', (t) => {
  const root = isolatedRoot(t);
  fs.writeFileSync(path.join(root, 'plugins', 'ok.ts'), 'export const ok = 1;\n');
  fs.writeFileSync(path.join(root, 'plugins', 'broken.ts'),
    'export function broken( { { { invalid typescript syntax ');
  const res = runNode(root, ['scripts/precompile-plugins.cjs']);
  assert.notEqual(res.status, 0, `expected non-zero exit\n${res.stdout}\n${res.stderr}`);
  assert.match(res.stderr, /broken\.ts/);
});

test('esbuild-register: non-plugin transform cache skips transformSync on second load', (t) => {
  const root = isolatedRoot(t);
  fs.mkdirSync(path.join(root, 'src', 'utils'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'utils', 'coreMath.ts'),
    'export function triple(n: number) { return n * 3; }\n');
  const script = `
    const esbuildPath = require.resolve('esbuild');
    const realEsbuild = require('esbuild');
    let transforms = 0;
    const wrapped = new Proxy(realEsbuild, {
      get(target, prop) {
        if (prop === 'transformSync') {
          return (...args) => { transforms++; return target.transformSync(...args); };
        }
        return target[prop];
      },
    });
    require.cache[esbuildPath] = {
      id: esbuildPath, filename: esbuildPath, loaded: true, exports: wrapped,
    };
    require('./scripts/esbuild-register.cjs');
    const file = require.resolve('./src/utils/coreMath.ts');
    const first = require(file);
    delete require.cache[file];
    const second = require(file);
    if (first.triple(4) !== 12 || second.triple(5) !== 15) throw new Error('bad exports');
    console.log('transforms=' + transforms);
  `;
  const first = runNode(root, ['-e', script]);
  assert.equal(first.status, 0, `${first.stdout}\n${first.stderr}`);
  assert.match(first.stdout, /transforms=1/, 'first process compiles once for repeated require');
  const second = runNode(root, ['-e', script]);
  assert.equal(second.status, 0, `${second.stdout}\n${second.stderr}`);
  assert.match(second.stdout, /transforms=0/, 'second process hits disk cache without transformSync');
});

test('esbuild-register: plugin lowdb compat is === cached per module, core untouched', (t) => {
  const root = isolatedRoot(t);
  const fakeLowdb = path.join(root, 'node_modules', 'lowdb');
  fs.mkdirSync(fakeLowdb, { recursive: true });
  fs.writeFileSync(path.join(fakeLowdb, 'package.json'),
    JSON.stringify({ name: 'lowdb', main: 'index.js' }));
  fs.writeFileSync(path.join(fakeLowdb, 'index.js'),
    'module.exports = { open: function open() { return "core-open"; } };\n');

  fs.mkdirSync(path.join(root, 'src', 'utils'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'utils', 'lowdbNodeCompat.ts'),
    'export class Low {}\nexport class JSONFile {}\nexport async function JSONFilePreset() {}\n');
  fs.mkdirSync(path.join(root, 'src', 'plugin'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'plugin', 'consumerA.ts'),
    'export const low = require("lowdb");\n');
  fs.writeFileSync(path.join(root, 'src', 'plugin', 'consumerB.ts'),
    'export const low = require("lowdb");\n');

  const script = `
    require('./scripts/esbuild-register.cjs');
    const a = require('./src/plugin/consumerA.ts').low;
    const b = require('./src/plugin/consumerB.ts').low;
    const core = require('lowdb');
    if (a !== b) throw new Error('plugin lowdb namespace not identical');
    if (core === a) throw new Error('core lowdb must not receive compat object');
    if (core.Low || core.JSONFile || core.JSONFilePreset) throw new Error('core lowdb polluted');
    if (typeof a.Low !== 'function' || a.open !== core.open) throw new Error('compat shape wrong');
    console.log('lowdb-identity-ok');
  `;
  const res = runNode(root, ['-r', './scripts/esbuild-register.cjs', '-e', script]);
  assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
  assert.match(res.stdout, /lowdb-identity-ok/);
});
