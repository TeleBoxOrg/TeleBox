'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');

const {
  extractTelegramLoginCode,
  chooseSessionSource,
  verifyTargetIdentity,
  buildCompatibilityReport,
  matchPlugins,
  mergeJsonConfig,
  planPluginDataMigration,
  planSwitch,
} = require('../src/utils/versionSwitchCore.ts');

test('extractTelegramLoginCode extracts 5-6 digit codes from login messages and rejects non-codes', () => {
  assert.equal(extractTelegramLoginCode('Your Telegram login code is 12345'), '12345');
  assert.equal(extractTelegramLoginCode('Login code: 123-456. Do not share it.'), '123456');
  assert.equal(extractTelegramLoginCode('登录验证码：98765'), '98765');
  assert.equal(extractTelegramLoginCode('confirmation code 12345'), '12345');
  assert.equal(extractTelegramLoginCode('Hello, your order 12345 shipped'), null, 'no login keyword');
  assert.equal(extractTelegramLoginCode('login code: 123'), null, 'too few digits');
  assert.equal(extractTelegramLoginCode('login code: 1234567'), '123456', 'regex has no trailing boundary and grabs the first 6 digits');
  assert.equal(extractTelegramLoginCode('hello world'), null);
});

test('chooseSessionSource prefers non-blank external path and falls back to native', () => {
  assert.deepEqual(chooseSessionSource('/tmp/ext.session', '/tmp/native.session'), {
    kind: 'external',
    path: '/tmp/ext.session',
  });
  assert.deepEqual(chooseSessionSource(undefined, '/tmp/native.session'), {
    kind: 'native',
    path: '/tmp/native.session',
  });
  assert.deepEqual(chooseSessionSource('   ', '/tmp/native.session'), {
    kind: 'native',
    path: '/tmp/native.session',
  });
});

test('verifyTargetIdentity passes on equal ids and throws with details on mismatch', () => {
  assert.doesNotThrow(() => verifyTargetIdentity('123456', '123456'));
  assert.throws(
    () => verifyTargetIdentity('111', '222'),
    (err) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /111/);
      assert.match(err.message, /222/);
      assert.match(err.message, /mismatch/i);
      return true;
    }
  );
});

test('buildCompatibilityReport computes sorted intersection and only-sets of .ts plugins', () => {
  const report = buildCompatibilityReport(
    ['dir/b.ts', 'a.ts', 'a.ts', 'notes.txt', 'only-tp.ts'],
    ['/other/a.ts', 'c.ts', 'only-mtcute.ts']
  );
  assert.deepEqual(report, {
    common: ['a.ts'],
    teleprotoOnly: ['b.ts', 'only-tp.ts'],
    mtcuteOnly: ['c.ts', 'only-mtcute.ts'],
  });
});

test('matchPlugins matches installed plugins against target index / available names and keeps urls', () => {
  const sourceIndex = {
    alpha: { url: 'https://github.com/org/alpha' },
    beta: { url: 'https://github.com/org/beta-source' },
    gamma: { url: 'https://github.com/org/gamma' },
    delta: { url: 'https://github.com/org/delta' },
  };
  const targetIndex = {
    alpha: { url: 'https://github.com/org/alpha-next' },
    beta: { url: '' },
    delta: { url: 'https://github.com/org/delta' },
  };
  const res = matchPlugins(['alpha.ts', 'beta.ts', 'gamma.ts', 'delta.ts', 'localonly.ts'], sourceIndex, targetIndex, ['beta']);
  assert.deepEqual(res.install, [
    { name: 'alpha', url: 'https://github.com/org/alpha-next' },
    { name: 'beta', url: 'https://github.com/org/beta-source' },
    { name: 'delta', url: 'https://github.com/org/delta' },
  ]);
  assert.deepEqual(res.unavailable, ['gamma', 'localonly']);

  // Without source index or target url, targetAvailableNames falls back to local:<name>
  assert.deepEqual(matchPlugins(['beta.ts'], {}, {}, ['beta']), {
    install: [{ name: 'beta', url: 'local:beta' }],
    unavailable: [],
  });
});

test('mergeJsonConfig deep-merges plain objects, source wins scalar conflicts, arrays replace', () => {
  const source = { a: 1, nested: { x: 'src', onlySrc: true }, arr: [1, 2] };
  const target = { b: 2, nested: { x: 'tgt', y: 'keep', deep: { k: 1, t: 1 } }, arr: [9] };
  const merged = mergeJsonConfig(source, target);
  assert.deepEqual(merged, {
    a: 1,
    b: 2,
    nested: { x: 'src', y: 'keep', onlySrc: true, deep: { k: 1, t: 1 } },
    arr: [1, 2],
  });
  // Nested source object wins even if target deep is missing
  const merged2 = mergeJsonConfig({ n: { k: { deep: 1 } } }, { n: {} });
  assert.deepEqual(merged2, { n: { k: { deep: 1 } } });
  // Non-plain-object source returned directly (arrays cloned)
  const arrSrc = [1, { x: 2 }];
  const outArr = mergeJsonConfig(arrSrc, [3]);
  assert.deepEqual(outArr, arrSrc);
  assert.notEqual(outArr, arrSrc);
  assert.equal(mergeJsonConfig(null, { a: 1 }), null);
  assert.equal(mergeJsonConfig('str', 'tgt'), 'str');
});

test('planPluginDataMigration deduplicates/sorts plugins and orders backup before merge-tree per plugin', () => {
  const steps = planPluginDataMigration({
    plugins: ['beta', 'alpha', 'beta'],
    sourceAssetsRoot: '/src/assets',
    targetAssetsRoot: '/dst/assets',
    backupRoot: '/bak',
  });
  assert.deepEqual(steps, [
    { kind: 'backup', plugin: 'alpha', from: '/dst/assets/alpha', to: '/bak/alpha' },
    { kind: 'merge-tree', plugin: 'alpha', from: '/src/assets/alpha', to: '/dst/assets/alpha' },
    { kind: 'backup', plugin: 'beta', from: '/dst/assets/beta', to: '/bak/beta' },
    { kind: 'merge-tree', plugin: 'beta', from: '/src/assets/beta', to: '/dst/assets/beta' },
  ]);
});

test('planSwitch returns stop/start/wait-ready/rollback sequence and validates inputs', () => {
  assert.deepEqual(
    planSwitch({ source: 'mtcute', target: 'teleproto', targetSessionReady: true, timeoutMs: 60000 }),
    [
      { kind: 'stop', version: 'mtcute' },
      { kind: 'start', version: 'teleproto' },
      { kind: 'wait-ready', version: 'teleproto', timeoutMs: 60000 },
      { kind: 'rollback-on-failure', version: 'mtcute' },
    ]
  );
  assert.throws(
    () => planSwitch({ source: 'mtcute', target: 'teleproto', targetSessionReady: false, timeoutMs: 1000 }),
    /not ready/
  );
  assert.throws(
    () => planSwitch({ source: 'mtcute', target: 'mtcute', targetSessionReady: true, timeoutMs: 1000 }),
    /must differ/
  );
});
