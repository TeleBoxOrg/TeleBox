'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  DEFAULT_PREFIXES,
  DEV_PREFIXES,
  parsePrefixEnv,
  resolveInitialPrefixes,
  formatPrefixesBanner,
  getPrefixes,
  setPrefixes,
} = require('../src/utils/prefixes.ts');

test('parsePrefixEnv splits on whitespace and drops empty entries', () => {
  assert.deepEqual(parsePrefixEnv('. !'), ['.', '!']);
  assert.deepEqual(parsePrefixEnv('  . \t 。\n$\r\n '), ['.', '。', '$']);
  assert.deepEqual(parsePrefixEnv(''), []);
  assert.deepEqual(parsePrefixEnv('   \t\n  '), []);
  assert.deepEqual(parsePrefixEnv(undefined), []);
});

test('resolveInitialPrefixes prefers env, then development defaults, then defaults', () => {
  assert.deepEqual(resolveInitialPrefixes('! ?', 'production'), {
    prefixes: ['!', '?'],
    envOverridden: true,
  });
  assert.deepEqual(resolveInitialPrefixes('  \t\n ', 'development'), {
    prefixes: DEV_PREFIXES,
    envOverridden: false,
  });
  assert.deepEqual(resolveInitialPrefixes(undefined, 'development'), {
    prefixes: DEV_PREFIXES,
    envOverridden: false,
  });
  assert.deepEqual(resolveInitialPrefixes(undefined, 'production'), {
    prefixes: DEFAULT_PREFIXES,
    envOverridden: false,
  });
  assert.deepEqual(resolveInitialPrefixes('', undefined), {
    prefixes: DEFAULT_PREFIXES,
    envOverridden: false,
  });
});

test('formatPrefixesBanner matches exact banner text', () => {
  assert.equal(
    formatPrefixesBanner(['.', '!'], true),
    '[PREFIXES] . ! (使用环境变量 TB_PREFIX 覆盖, 多个前缀用空格分隔)'
  );
  assert.equal(
    formatPrefixesBanner(['.', '。', '$'], false),
    '[PREFIXES] . 。 $ (可使用环境变量 TB_PREFIX 覆盖, 多个前缀用空格分隔)'
  );
});

test('live getPrefixes/setPrefixes share state and restore original value', () => {
  const original = getPrefixes();
  const expectedInitial = resolveInitialPrefixes(
    process.env.TB_PREFIX,
    process.env.NODE_ENV
  ).prefixes;
  try {
    assert.deepEqual(original, expectedInitial);
    setPrefixes(['!', '?']);
    assert.deepEqual(getPrefixes(), ['!', '?']);
  } finally {
    setPrefixes(original);
  }
  assert.equal(getPrefixes(), original);
});

test('pluginManager re-exports the same getPrefixes/setPrefixes functions', () => {
  const pluginManager = require('../src/utils/pluginManager.ts');
  assert.equal(pluginManager.getPrefixes, getPrefixes);
  assert.equal(pluginManager.setPrefixes, setPrefixes);
});
