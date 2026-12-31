'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');

const { npm_install, npm_install_project_dependencies } = require('../src/utils/npm_install.ts');

function silenceLogs(t) {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'error', () => {});
}

test('npm_install caches successful npm install per pkg@version key', (t) => {
  silenceLogs(t);
  const cpMock = t.mock.method(require('node:child_process'), 'execFileSync', () => '');

  npm_install('tb-fake-uninstalled-package-xyz');
  npm_install('tb-fake-uninstalled-package-xyz');
  assert.equal(cpMock.mock.callCount(), 1, 'second call for same spec must hit cache');

  npm_install('tb-fake-uninstalled-package-xyz', '2.0.0');
  assert.equal(cpMock.mock.callCount(), 2, 'different version is a distinct cache key');

  npm_install('tb-fake-uninstalled-package-xyz', '2.0.0');
  assert.equal(cpMock.mock.callCount(), 2, 'repeat of versioned spec hits cache');
});

test('npm_install does not cache failed installs and retries on next call', (t) => {
  silenceLogs(t);
  let calls = 0;
  const cpMock = t.mock.method(require('node:child_process'), 'execFileSync', () => {
    calls += 1;
    if (calls === 1) {
      const err = new Error('npm failed');
      err.stderr = Buffer.from('boom');
      throw err;
    }
    return '';
  });

  assert.throws(() => npm_install('tb-fake-retry-package-abc'), /npm failed/);
  assert.doesNotThrow(() => npm_install('tb-fake-retry-package-abc'));
  assert.doesNotThrow(() => npm_install('tb-fake-retry-package-abc'));
  assert.equal(cpMock.mock.callCount(), 2, 'failed attempt not cached; retry success cached');
});

test('npm_install resolves locally installed esbuild without running npm', (t) => {
  silenceLogs(t);
  const cpMock = t.mock.method(require('node:child_process'), 'execFileSync', () => {
    throw new Error('execFileSync must not be called for locally resolved esbuild');
  });

  assert.doesNotThrow(() => npm_install('esbuild'));
  assert.equal(cpMock.mock.callCount(), 0);
});

test('npm_install_project_dependencies never populates package cache', (t) => {
  silenceLogs(t);
  const cpMock = t.mock.method(require('node:child_process'), 'execFileSync', () => '');
  npm_install_project_dependencies();
  assert.equal(cpMock.mock.callCount(), 1);
  // Cache state from project deps run should not affect packages; esbuild resolves locally.
  npm_install('esbuild');
  assert.equal(cpMock.mock.callCount(), 1);
});
