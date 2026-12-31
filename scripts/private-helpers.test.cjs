'use strict';

// Run with Node 24: node --test scripts/private-helpers.test.cjs
// Only isolated fixtures are compiled; the real plugins are never loaded.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');

const fixtureSource = `
export class Counter {
  #x = 3;
  #m(n: number) { return this.#x + n; }
  read() { return this.#x; }
  write(n: number) { this.#x = n; return this.#x; }
  method(n: number) { return this.#m(n); }
}
export function run() {
  const first = new Counter();
  const second = new Counter();
  first.write(9);
  return [first.read(), second.read(), first.method(4), second.method(4)];
}
`;

function execute(root, args) {
  const result = spawnSync(process.execPath, args, {
    cwd: root,
    env: { ...process.env, NODE_OPTIONS: '' },
    encoding: 'utf8',
    timeout: 30000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0,
    `Child failed (${result.status})\n${result.stdout}\n${result.stderr}`);
  return result.stdout;
}

function isolated(t) {
  assert.equal(Number(process.versions.node.split('.')[0]), 24, 'Node 24 is required');
  assert.ok(process.env.TMPDIR && path.isAbsolute(process.env.TMPDIR),
    'Set TMPDIR to an explicit absolute scratch directory');
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR, 'telebox-private-helpers-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'scripts'));
  fs.mkdirSync(path.join(root, 'plugins'));
  for (const name of ['cjs-helpers.js', 'esbuild-register.cjs',
    'precompile-plugins.cjs', 'esbuild-esm-loader.mjs', 'ts-compile-shared.cjs']) {
    fs.copyFileSync(path.join(__dirname, name), path.join(root, 'scripts', name));
  }
  // ESM imports do not use NODE_PATH. Resolve the installed esbuild once and
  // expose that same package to the unmodified real ESM hook in this fixture.
  fs.mkdirSync(path.join(root, 'node_modules'));
  fs.symlinkSync(path.dirname(require.resolve('esbuild/package.json')),
    path.join(root, 'node_modules', 'esbuild'), 'dir');
  fs.writeFileSync(path.join(root, 'tsconfig.json'),
    JSON.stringify({ compilerOptions: { target: 'es2020' } }));
  fs.writeFileSync(path.join(root, 'plugins', 'counter.ts'), fixtureSource);
  return root;
}

for (const chain of ['precompile', 'runtime']) {
  for (const operation of ['read', 'write', 'method']) {
    test(`${chain}: private ${operation}, run(), instance isolation and illegal receiver`, (t) => {
      const root = isolated(t);
      if (chain === 'precompile') {
        execute(root, ['scripts/precompile-plugins.cjs']);
        assert.ok(fs.existsSync(path.join(root, '.plugin-cache/plugins/counter.js')));
      }
      const filename = chain === 'precompile'
        ? './.plugin-cache/plugins/counter.js' : './plugins/counter.ts';
      const args = chain === 'runtime' ? ['-r', './scripts/esbuild-register.cjs'] : [];
      execute(root, [...args, '-e', `
        const assert = require('node:assert/strict');
        const { Counter, run } = require(${JSON.stringify(filename)});
        assert.deepEqual(run(), [9, 3, 13, 7]);
        const first = new Counter();
        const second = new Counter();
        const operation = ${JSON.stringify(operation)};
        const expected = { read: 3, write: 17, method: 20 };
        assert.equal(first[operation](17), expected[operation]);
        assert.equal(second.read(), 3);
        assert.equal(first.read(), operation === 'write' ? 17 : 3);
        assert.throws(() => Counter.prototype[operation].call({}, 17), TypeError);
        console.log('verified ' + operation);
      `]);
    });
  }
}

for (const stale of [false, true]) {
  test(`runtime cache mtime: ${stale ? 'newer source invalidates cache' : 'fresh cache is used'}`, (t) => {
    const root = isolated(t);
    const source = path.join(root, 'plugins/counter.ts');
    const cache = path.join(root, '.plugin-cache/plugins/counter.js');
    fs.mkdirSync(path.dirname(cache), { recursive: true });
    fs.writeFileSync(source, 'export function run() { return "source"; }');
    fs.writeFileSync(cache, 'exports.run = () => "cache";');
    // Deterministic timestamps, not sleeps or filesystem clock resolution.
    fs.utimesSync(source, 1000, stale ? 3000 : 1000);
    fs.utimesSync(cache, 2000, 2000);
    execute(root, ['-r', './scripts/esbuild-register.cjs', '-e', `
      require('node:assert/strict').equal(
        require('./plugins/counter.ts').run(), ${JSON.stringify(stale ? 'source' : 'cache')});
    `]);
  });
}
