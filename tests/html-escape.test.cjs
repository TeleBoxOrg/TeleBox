'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { htmlEscape, codeTag } = require('../src/utils/htmlEscape.ts');

test('htmlEscape escapes <>&"\' and handles null/undefined/numbers', () => {
  assert.equal(htmlEscape(`<>&"'`), '&lt;&gt;&amp;&quot;&#x27;');
  assert.equal(htmlEscape(null), '');
  assert.equal(htmlEscape(undefined), '');
  assert.equal(htmlEscape(123), '123');
  assert.equal(htmlEscape('普通 😀'), '普通 😀');
});

test('codeTag wraps escaped value in <code> tags', () => {
  assert.equal(codeTag('<b>x</b>'), '<code>&lt;b&gt;x&lt;/b&gt;</code>');
  assert.equal(codeTag(null), '<code></code>');
  assert.equal(codeTag(42), '<code>42</code>');
});
