'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { getErrorMessage, isMessageNotModifiedError } = require('../src/utils/errors.ts');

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
