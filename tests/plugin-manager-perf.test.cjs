'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');

const REPO_ROOT = path.resolve(__dirname, '..');
const pm = require('../src/utils/pluginManager.ts');

let parseMod = null;
try {
  parseMod = require('../src/utils/commandParse.ts');
} catch {
  // Pre-change baseline has no commandParse.ts — tests assert its presence.
}

function requireParser() {
  assert.ok(parseMod, 'src/utils/commandParse.ts must exist and export pure parser functions');
  return parseMod;
}

test('parseCommandText matches getCommandFromMessage contract matrix', () => {
  const { parseCommandText } = requireParser();
  assert.equal(typeof parseCommandText, 'function');

  const empty = new Map();
  assert.equal(parseCommandText(' .help', ['.'], () => empty), null, 'leading space does not match');
  assert.equal(parseCommandText('.', ['.'], () => empty), null, 'bare prefix returns null');
  assert.equal(parseCommandText('.   ', ['.'], () => empty), null, 'prefix + spaces returns null');
  assert.equal(parseCommandText('hello', ['.'], () => empty), null);
  assert.equal(parseCommandText('.help me', [], () => empty), null);

  // Prefix order preserved (.find semantics): '.' shadows '..'
  assert.equal(parseCommandText('..foo', ['.', '..'], () => empty), null);
  assert.equal(parseCommandText('..foo', ['..', '.'], () => empty), 'foo');

  assert.equal(parseCommandText('.中文 cmd', ['.'], () => empty), null, 'non-ascii cmd rejected');
  assert.equal(parseCommandText('.cmd_name1 a b', ['.'], () => empty), 'cmd_name1');
  assert.equal(parseCommandText('.\tcmd_name1\nb', ['.'], () => empty), 'cmd_name1');

  const aliases = new Map([
    ['alias', 'target_a'],
    ['alias word', 'target_b'],
    ['alias word three', 'target_c'],
    ['h', 'help'],
    ['falsy', ''],
  ]);
  assert.equal(parseCommandText('.alias', ['.'], () => aliases), 'alias');
  assert.equal(parseCommandText('.alias other', ['.'], () => aliases), 'alias');
  assert.equal(parseCommandText('.alias word', ['.'], () => aliases), 'alias word');
  assert.equal(parseCommandText('.alias word extra', ['.'], () => aliases), 'alias word', '2-word alias shadows 1-word on longer message');
  assert.equal(parseCommandText('.alias word three more', ['.'], () => aliases), 'alias word three');
  assert.equal(parseCommandText('.h', ['.'], () => aliases), 'h');
  assert.equal(parseCommandText('.falsy', ['.'], () => aliases), 'falsy', 'falsy alias value falls back to plain cmd');

  // Whitespace-only alias key (0 words) never matches a candidate
  assert.equal(parseCommandText('.foo', ['.'], () => new Map([['   ', 'bar']])), 'foo');
  assert.equal(parseCommandText('.foo', ['.'], () => new Map()), 'foo');
  assert.equal(parseCommandText('.中文', ['.'], () => new Map()), null);
});

test('parseCommandText invokes getAliasMap lazily and preserves empty-prefix semantics', () => {
  const { parseCommandText } = requireParser();
  let getterCalls = 0;
  const throwingGetter = () => {
    getterCalls++;
    throw new Error('getAliasMap must not be called for plain chat');
  };

  assert.equal(parseCommandText('hello world', ['.', '。'], throwingGetter), null);
  assert.equal(parseCommandText('', ['.', ''], throwingGetter), null);
  assert.equal(parseCommandText('.', ['.'], throwingGetter), null);
  assert.equal(parseCommandText('.   ', ['.'], throwingGetter), null);
  assert.equal(parseCommandText('.help', [], throwingGetter), null);
  assert.equal(parseCommandText('foo', [''], throwingGetter), null);
  assert.equal(getterCalls, 0, 'getAliasMap never invoked when text/prefix/rest guards reject');

  const aliases = new Map([['h', 'help']]);
  assert.equal(
    parseCommandText('.h extra', ['.'], () => { getterCalls++; return aliases; }),
    'h'
  );
  assert.equal(getterCalls, 1, 'getAliasMap called exactly once for a candidate command');

  // Empty-string prefix matches first but is falsy -> null (baseline .find semantics).
  assert.equal(parseCommandText('.foo', ['', '.'], () => new Map()), null);
});

test('computeMaxAliasWords and alias lookup cap bound aliasMap.get calls', () => {
  const { parseCommandText, computeMaxAliasWords } = requireParser();
  assert.equal(typeof computeMaxAliasWords, 'function');
  assert.equal(computeMaxAliasWords(new Map()), 0);
  assert.equal(computeMaxAliasWords(new Map([['a b c', 'x'], ['d e', 'y']])), 3);
  assert.equal(computeMaxAliasWords(new Map([['   ', 'x']])), 0);

  class CountingMap extends Map {
    constructor(entries) {
      super(entries);
      this.getCalls = 0;
    }
    get(key) {
      this.getCalls++;
      return super.get(key);
    }
  }

  const words = Array.from({ length: 200 }, (_, i) => `word${i}`);
  const target = [...words.slice(0, 3)].join(' ');
  const map = new CountingMap([[target, 'target']]);
  const text = '.' + words.join(' ');

  assert.equal(parseCommandText(text, ['.'], () => map), target);
  assert.ok(
    map.getCalls <= 3,
    `expected at most maxAliasWords (3) .get calls on 200-word text, got ${map.getCalls}`
  );

  const noAliasMap = new CountingMap();
  assert.equal(parseCommandText(text, ['.'], () => noAliasMap), 'word0');
  assert.equal(noAliasMap.getCalls, 0, 'maxAliasWords=0 skips alias loop entirely');

  // WeakMap cache: repeated calls on the same Map instance keep result stable
  assert.equal(parseCommandText(text, ['.'], () => map), target);
  assert.ok(map.getCalls <= 6);
});

test('getCommandFromMessage integration with prefixes and diyPrefixes fallback', () => {
  const original = pm.getPrefixes();
  try {
    pm.setPrefixes(['.']);
    assert.equal(pm.getCommandFromMessage(' .help'), null);
    assert.equal(pm.getCommandFromMessage('.'), null);
    assert.equal(pm.getCommandFromMessage('.   '), null);
    assert.equal(pm.getCommandFromMessage('.cmd_name1 a'), 'cmd_name1');
    assert.equal(pm.getCommandFromMessage('.中文 cmd'), null);
    assert.equal(pm.getCommandFromMessage('..foo', ['.', '..']), null);
    assert.equal(pm.getCommandFromMessage('..foo', ['..', '.']), 'foo');
    assert.equal(pm.getCommandFromMessage('.help me', []), 'help', 'empty diyPrefixes uses global prefixes');
  } finally {
    pm.setPrefixes(original);
  }
});

test('shouldPurgeCache only matches plugin directories and skips shared modules', () => {
  assert.equal(typeof pm.shouldPurgeCache, 'function', 'shouldPurgeCache must be exported');
  const cwd = process.cwd();
  assert.equal(pm.shouldPurgeCache(path.join(cwd, 'plugins', 'foo.ts')), true);
  assert.equal(pm.shouldPurgeCache(path.join(cwd, 'src', 'plugin', 'help.ts')), true);
  assert.equal(pm.shouldPurgeCache(path.join(cwd, 'src', 'utils', 'httpServer.ts')), false);
  assert.equal(pm.shouldPurgeCache(path.join(cwd, 'src', 'utils', 'panel', 'settingsRegistry.ts')), false);
  assert.equal(pm.shouldPurgeCache(path.join(cwd, 'scripts', 'run-tsx.cjs')), false);
  assert.equal(pm.shouldPurgeCache(path.join(cwd, 'plugins-other', 'foo.ts')), false);
  assert.equal(pm.shouldPurgeCache(path.join(cwd, 'src', 'pluginfoo', 'bar.ts')), false);
  assert.equal(pm.shouldPurgeCache(path.join(cwd, 'plugins', 'data.json')), false);
  assert.equal(pm.shouldPurgeCache(path.join(cwd, 'plugins', 'mod.cjs')), true);
  assert.equal(pm.shouldPurgeCache(''), false);
});

function makeTmpDir(t, prefix) {
  const base = process.env.TMPDIR || '/tmp';
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(path.join(base, prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeMinimalTsconfig(dir) {
  fs.writeFileSync(
    path.join(dir, 'tsconfig.json'),
    JSON.stringify(
      {
        compilerOptions: {
          module: 'commonjs',
          target: 'es2022',
          moduleResolution: 'node',
          esModuleInterop: true,
          baseUrl: '.',
          paths: {
            '@utils/*': [path.join(REPO_ROOT, 'src', 'utils', '*')],
          },
        },
      },
      null,
      2
    )
  );
}

function runChildProbe(cwd, script) {
  const tsconfigPathsReg = require.resolve('tsconfig-paths/register', { paths: [REPO_ROOT] });
  const esbuildReg = path.join(REPO_ROOT, 'scripts', 'esbuild-register.cjs');
  const res = spawnSync(
    process.execPath,
    ['-r', tsconfigPathsReg, '-r', esbuildReg, '-e', script],
    {
      cwd,
      encoding: 'utf8',
      timeout: 60_000,
      env: { ...process.env, TS_NODE_PROJECT: path.join(cwd, 'tsconfig.json') },
    }
  );
  assert.equal(
    res.status,
    0,
    `child probe failed (status=${res.status}, signal=${res.signal}):\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`
  );
  return JSON.parse(res.stdout.trim().split('\n').pop());
}

test('reload cycles purge only plugin modules and keep shared utils singleton intact', (t) => {
  const tmpDir = makeTmpDir(t, 'pm-leak-');
  fs.mkdirSync(path.join(tmpDir, 'plugins'), { recursive: true });
  fs.mkdirSync(path.join(tmpDir, 'src', 'plugin'), { recursive: true });
  fs.mkdirSync(path.join(tmpDir, 'shared'), { recursive: true });
  writeMinimalTsconfig(tmpDir);

  fs.writeFileSync(
    path.join(tmpDir, 'shared', 'counter.ts'),
    [
      'let count = 0;',
      'export function bump(): number { count += 1; return count; }',
      'export function current(): number { return count; }',
      '',
    ].join('\n')
  );

  fs.writeFileSync(
    path.join(tmpDir, 'plugins', 'leakfix.ts'),
    [
      'import { isMessageNotModifiedError } from "@utils/errors";',
      'import { bump } from "../shared/counter";',
      'const plugin = {',
      '  name: "leakfix",',
      '  description: "leak fixture",',
      '  cmdHandlers: {',
      '    leakfix: async () => { isMessageNotModifiedError(new Error("x")); },',
      '  },',
      '  setup: async () => {',
      '    bump();',
      '    (globalThis as any).__perfSetup = ((globalThis as any).__perfSetup || 0) + 1;',
      '  },',
      '};',
      'export default plugin;',
      '',
    ].join('\n')
  );

  const script = `
(async () => {
  const path = require('node:path');
  const errorsPath = ${JSON.stringify(path.join(REPO_ROOT, 'src', 'utils', 'errors.ts'))};
  const pm = require(${JSON.stringify(path.join(REPO_ROOT, 'src', 'utils', 'pluginManager.ts'))});
  const { createGenerationContext } = require(${JSON.stringify(path.join(REPO_ROOT, 'src', 'utils', 'generationContext.ts'))});
  const errorsBefore = require(errorsPath);
  const errorsCacheEntry = require.cache[require.resolve(errorsPath)];
  const counterPath = path.resolve(process.cwd(), 'shared', 'counter.ts');
  const counterBefore = require(counterPath);
  const counterCacheEntry = require.cache[require.resolve(counterPath)];

  const mockClient = {
    handlers: new Set(),
    addEventHandler(h) { this.handlers.add(h); },
    removeEventHandler(h) { this.handlers.delete(h); },
  };

  for (let gen = 1; gen <= 5; gen++) {
    const context = createGenerationContext(gen);
    const rt = {
      generation: gen,
      signal: context.signal,
      context,
      client: mockClient,
    };
    await pm.loadPluginsForRuntime(rt);
    if (globalThis.__perfSetup !== gen) throw new Error('setup count mismatch at gen ' + gen + ': ' + globalThis.__perfSetup);
    if (!pm.listCommands().includes('leakfix')) throw new Error('leakfix not registered at gen ' + gen);
    await pm.unloadPluginsForRuntime(rt);
    if (pm.listCommands().length !== 0) throw new Error('commands remain after unload: ' + pm.listCommands());
    await context.dispose(5000);
    if (mockClient.handlers.size !== 0) throw new Error('client listeners leaked: ' + mockClient.handlers.size);
    if (require(errorsPath) !== errorsBefore) throw new Error('shared errors module reference changed at gen ' + gen);
    if (require.cache[require.resolve(errorsPath)] !== errorsCacheEntry) throw new Error('shared errors module cache entry replaced at gen ' + gen);
    if (require(counterPath) !== counterBefore) throw new Error('shared helper module reference changed at gen ' + gen);
    if (require.cache[require.resolve(counterPath)] !== counterCacheEntry) throw new Error('shared helper cache entry replaced at gen ' + gen);
    if (counterBefore.current() !== gen) throw new Error('shared counter state lost: expected ' + gen + ' got ' + counterBefore.current());
  }
  process.stdout.write(JSON.stringify({ ok: true, setupCount: globalThis.__perfSetup }));
})().catch((err) => { console.error(err); process.exit(1); });
`;

  const out = runChildProbe(tmpDir, script);
  assert.deepEqual(out, { ok: true, setupCount: 5 });
});

test('multi-word cmdHandlers, alias bucketing and user/default override order match contract', (t) => {
  const tmpDir = makeTmpDir(t, 'pm-alias-');
  fs.mkdirSync(path.join(tmpDir, 'plugins'), { recursive: true });
  fs.mkdirSync(path.join(tmpDir, 'src', 'plugin'), { recursive: true });
  writeMinimalTsconfig(tmpDir);

  fs.writeFileSync(
    path.join(tmpDir, 'plugins', 'multi.ts'),
    [
      'const plugin = {',
      '  name: "multi",',
      '  description: "user multi",',
      '  cmdHandlers: {',
      '    "sub cmd": async () => "user-sub",',
      '    foo: async () => "user-foo",',
      '    shared: async () => "user-shared",',
      '  },',
      '};',
      'export default plugin;',
      '',
    ].join('\n')
  );
  fs.writeFileSync(
    path.join(tmpDir, 'src', 'plugin', 'builtin.ts'),
    [
      'const plugin = {',
      '  name: "builtin",',
      '  description: "builtin",',
      '  cmdHandlers: {',
      '    "sub cmd": async () => "builtin-sub",',
      '    shared: async () => "builtin-shared",',
      '  },',
      '};',
      'export default plugin;',
      '',
    ].join('\n')
  );

  const script = `
(async () => {
  const path = require('node:path');
  const { AliasDB } = require(${JSON.stringify(path.join(REPO_ROOT, 'src', 'utils', 'aliasDB.ts'))});
  const dbPath = path.join(process.cwd(), 'assets', 'alias', 'alias.db');
  fs = require('node:fs');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new AliasDB(dbPath);
  db.set('aliasA', 'sub cmd extra');
  db.set('aliasB', 'sub cmd');
  db.set('aliasFoo', 'foo bar baz');
  db.set('sharedAlias', 'shared sub');
  db.close();

  const pm = require(${JSON.stringify(path.join(REPO_ROOT, 'src', 'utils', 'pluginManager.ts'))});
  const context = { signal: new AbortController().signal };
  const rt = {
    generation: 1,
    signal: context.signal,
    context: {
      signal: context.signal,
      abort() {},
      runTask: async (fn) => fn(),
      trackListener: (add, remove, h) => { add(h); context.disposers = context.disposers || []; context.disposers.push(() => remove(h)); },
      trackDisposable: () => {},
    },
    client: { addEventHandler() {}, removeEventHandler() {} },
  };
  await pm.loadPluginsForRuntime(rt);

  const subEntry = pm.getPluginEntry('sub cmd');
  const subAliasA = pm.getPluginEntry('aliasA');
  const subAliasB = pm.getPluginEntry('aliasB');
  const fooAlias = pm.getPluginEntry('aliasFoo');
  const sharedEntry = pm.getPluginEntry('shared');
  const sharedAlias = pm.getPluginEntry('sharedAlias');

  const results = {
    commands: pm.listCommands(),
    subEntry: { original: (subEntry && subEntry.original) ?? null, pluginName: subEntry && subEntry.plugin.name },
    subAliasA: { original: (subAliasA && subAliasA.original) ?? null, aliasFinal: subAliasA && subAliasA.aliasFinal, pluginName: subAliasA && subAliasA.plugin.name },
    subAliasB: { original: (subAliasB && subAliasB.original) ?? null, aliasFinal: subAliasB && subAliasB.aliasFinal, pluginName: subAliasB && subAliasB.plugin.name },
    fooAlias: { original: (fooAlias && fooAlias.original) ?? null, aliasFinal: fooAlias && fooAlias.aliasFinal, pluginName: fooAlias && fooAlias.plugin.name },
    sharedEntry: { pluginName: sharedEntry && sharedEntry.plugin.name },
    sharedAlias: { original: (sharedAlias && sharedAlias.original) ?? null, aliasFinal: sharedAlias && sharedAlias.aliasFinal, pluginName: sharedAlias && sharedAlias.plugin.name },
  };
  process.stdout.write(JSON.stringify(results));
})().catch((err) => { console.error(err); process.exit(1); });
`;

  const out = runChildProbe(tmpDir, script);
  assert.deepEqual(out, {
    commands: [
      'aliasA',
      'aliasB',
      'aliasFoo',
      'foo',
      'shared',
      'sharedAlias',
      'sub cmd',
    ].sort((a, b) => a.localeCompare(b)),
    subEntry: { original: null, pluginName: 'builtin' },
    subAliasA: { original: 'sub cmd', aliasFinal: 'sub cmd extra', pluginName: 'builtin' },
    subAliasB: { original: 'sub cmd', aliasFinal: 'sub cmd', pluginName: 'builtin' },
    fooAlias: { original: 'foo', aliasFinal: 'foo bar baz', pluginName: 'multi' },
    sharedEntry: { pluginName: 'builtin' },
    sharedAlias: { original: 'shared', aliasFinal: 'shared sub', pluginName: 'builtin' },
  });
});

test('plain non-prefix chat never touches alias.db stat and returns null', (t) => {
  const tmpDir = makeTmpDir(t, 'pm-plain-alias-');
  fs.mkdirSync(path.join(tmpDir, 'plugins'), { recursive: true });
  fs.mkdirSync(path.join(tmpDir, 'src', 'plugin'), { recursive: true });
  writeMinimalTsconfig(tmpDir);

  const script = `
  const path = require('node:path');
  const fs = require('node:fs');
  const { AliasDB } = require(${JSON.stringify(path.join(REPO_ROOT, 'src', 'utils', 'aliasDB.ts'))});
  const dbPath = path.join(process.cwd(), 'assets', 'alias', 'alias.db');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new AliasDB(dbPath);
  db.set('h', 'help');
  db.close();

  const pm = require(${JSON.stringify(path.join(REPO_ROOT, 'src', 'utils', 'pluginManager.ts'))});
  pm.setPrefixes(['.', '。', '$']);

  let statSyncCalls = 0;
  let promiseStatCalls = 0;
  const mentionsAliasDb = (p) => {
    if (typeof p === 'string') return p.includes('alias.db');
    if (p && typeof p.toString === 'function') return p.toString().includes('alias.db');
    return false;
  };
  const origStatSync = fs.statSync;
  const fsp = fs.promises;
  const origStat = fsp.stat;
  fs.statSync = function (p, ...rest) {
    if (mentionsAliasDb(p)) statSyncCalls++;
    return origStatSync.call(this, p, ...rest);
  };
  fsp.stat = function (p, ...rest) {
    if (mentionsAliasDb(p)) promiseStatCalls++;
    return origStat.call(this, p, ...rest);
  };

  try {
    const plain = ['hello world', '晚上好', '今天天气不错适合出门散步', 'hello world this is plain chat', '哈哈哈'];
    let nonNull = 0;
    for (let i = 0; i < 5000; i++) {
      if (pm.getCommandFromMessage(plain[i % plain.length] + ' ' + i) !== null) nonNull++;
    }
    const sample = pm.getCommandFromMessage('hello world');
    process.stdout.write(JSON.stringify({ statSyncCalls, promiseStatCalls, sample, nonNull }));
  } finally {
    fs.statSync = origStatSync;
    fsp.stat = origStat;
  }
  `;

  const out = runChildProbe(tmpDir, script);
  assert.equal(out.sample, null);
  assert.equal(out.nonNull, 0);
  assert.equal(out.statSyncCalls, 0, 'plain chat must not statSync alias.db');
  assert.equal(out.promiseStatCalls, 0, 'plain chat must not call fs.promises.stat on alias.db');
});
