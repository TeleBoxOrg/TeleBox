'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  getErrorMessage,
  isMessageNotModifiedError,
  getErrorCode,
  toError,
  getExecErrorOutput,
} = require('../src/utils/errors.ts');

test('getErrorMessage extracts stderr, message, stringifies primitives and uses fallback', () => {
  assert.equal(getErrorMessage(new Error('boom')), 'boom');
  assert.equal(getErrorMessage({ stderr: 'stderr out', message: 'msg' }), 'stderr out');
  assert.equal(getErrorMessage({ message: 'msg' }), 'msg');
  assert.equal(getErrorMessage('plain string'), 'plain string');
  assert.equal(getErrorMessage(null), '未知错误');
  assert.equal(getErrorMessage(undefined), '未知错误');
  assert.equal(getErrorMessage(0), '未知错误');
  assert.equal(getErrorMessage(42), '42');
  assert.equal(getErrorMessage(null, 'custom'), 'custom');
});

test('isMessageNotModifiedError matches known shapes and rejects others', () => {
  assert.equal(isMessageNotModifiedError({ errorMessage: 'MESSAGE_NOT_MODIFIED' }), true);
  assert.equal(isMessageNotModifiedError({ name: 'MessageNotModifiedError' }), true);
  assert.equal(isMessageNotModifiedError(new Error('400: Message is not modified')), true);
  assert.equal(isMessageNotModifiedError(new Error('Message not modified')), true);
  assert.equal(isMessageNotModifiedError({ message: 'Message data is identical' }), true);
  assert.equal(isMessageNotModifiedError({ errorMessage: 'rpc error: MESSAGE_NOT_MODIFIED' }), true);
  assert.equal(isMessageNotModifiedError(null), false);
  assert.equal(isMessageNotModifiedError(undefined), false);
  assert.equal(isMessageNotModifiedError(new Error('network timeout')), false);
  assert.equal(isMessageNotModifiedError({ message: 123 }), false);
});

test('getErrorCode returns string code and undefined for missing or non-string codes', () => {
  assert.equal(getErrorCode({ code: 'ENOENT' }), 'ENOENT');
  assert.equal(getErrorCode(new Error('boom')), undefined);
  assert.equal(getErrorCode({}), undefined);
  assert.equal(getErrorCode(null), undefined);
  assert.equal(getErrorCode({ code: 500 }), undefined);
});

test('toError passes Error instances through and wraps strings/objects', () => {
  const original = new Error('original');
  assert.equal(toError(original), original);

  const fromString = toError('bad input');
  assert.ok(fromString instanceof Error);
  assert.equal(fromString.message, 'bad input');

  const fromObject = toError({ message: 'object failure' });
  assert.ok(fromObject instanceof Error);
  assert.equal(fromObject.message, 'object failure');
});

test('getExecErrorOutput returns stdout/stderr/message and defaults missing fields', () => {
  assert.deepEqual(
    getExecErrorOutput({ stdout: 'out', stderr: 'err', message: 'cmd failed' }),
    { stdout: 'out', stderr: 'err', message: 'err' }
  );
  // Non-string fields are stringified and trimmed; string fields pass through unchanged.
  assert.deepEqual(
    getExecErrorOutput({
      stdout: { toString: () => '  out\n' },
      stderr: undefined,
      message: 'cmd failed',
    }),
    { stdout: 'out', stderr: '', message: 'cmd failed' }
  );
  assert.deepEqual(getExecErrorOutput({ stdout: null, stderr: null, message: 'm' }), {
    stdout: '',
    stderr: '',
    message: 'm',
  });
  assert.deepEqual(getExecErrorOutput('plain failure'), {
    stdout: '',
    stderr: '',
    message: 'plain failure',
  });
});
