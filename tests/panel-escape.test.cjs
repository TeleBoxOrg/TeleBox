'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const botServicePath = path.join(__dirname, '..', 'src', 'utils', 'panel', 'botService.ts');

test('panel botService uses shared htmlEscape instead of a broken local copy', () => {
  const source = fs.readFileSync(botServicePath, 'utf8');
  assert.ok(!source.includes('function escapeHtml'), 'local escapeHtml must not exist');
  assert.ok(
    source.includes('import { htmlEscape } from "@utils/htmlEscape";'),
    'must import shared htmlEscape from @utils/htmlEscape',
  );
  assert.ok(!source.includes('.replace(/&/g, "&")'), 'broken no-op escape pattern must not exist');
  assert.ok(source.includes('escapeHtml(') === false, 'call sites must use htmlEscape');
});
