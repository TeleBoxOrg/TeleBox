'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { atomicWriteFile } = require('../src/utils/atomicWrite.ts');

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'atomic-write-test-'));
}

test('atomicWriteFile writes, creates parent dirs and replaces content without temp leftovers', () => {
  const dir = makeTmpDir();
  try {
    const file = path.join(dir, 'a', 'b', 'out.txt');
    atomicWriteFile(file, 'first');
    assert.equal(fs.readFileSync(file, 'utf8'), 'first');
    atomicWriteFile(file, 'second-longer');
    atomicWriteFile(file, 'x');
    assert.equal(fs.readFileSync(file, 'utf8'), 'x');
    assert.deepEqual(fs.readdirSync(path.dirname(file)), ['out.txt']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('atomicWriteFile honours mode and dirMode and accepts Buffer', () => {
  const dir = makeTmpDir();
  try {
    const sub = path.join(dir, 'secret-dir');
    const file = path.join(sub, 'secret.txt');
    atomicWriteFile(file, Buffer.from('机密\n', 'utf8'), { mode: 0o600, dirMode: 0o700 });
    assert.equal(fs.readFileSync(file, 'utf8'), '机密\n');
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.statSync(sub).mode & 0o777, 0o700);

    // Replacing an existing file with looser permissions must tighten mode again.
    fs.chmodSync(file, 0o644);
    atomicWriteFile(file, 'tightened', { mode: 0o600 });
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
