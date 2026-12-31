'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');

const { getCommandFromMessage, getPrefixes, setPrefixes } = require('../src/utils/pluginManager.ts');

test('getCommandFromMessage parses commands with current prefixes and restores state', () => {
  const original = getPrefixes();
  try {
    setPrefixes(['.']);
    assert.equal(getCommandFromMessage('.help me'), 'help');
    assert.equal(getCommandFromMessage(' .help'), null, 'leading space before prefix does not match');
    assert.equal(getCommandFromMessage('hello world'), null);
    assert.equal(getCommandFromMessage('.'), null);
    assert.equal(getCommandFromMessage('.   '), null);
    assert.equal(getCommandFromMessage('!help me', ['!']), 'help');
    assert.equal(getCommandFromMessage('.help me', ['!']), null);

    setPrefixes(['.']);
    assert.equal(getCommandFromMessage('.help me', []), 'help', 'empty diyPrefixes falls back to global prefixes');
  } finally {
    setPrefixes(original);
  }
});
