'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');

const {
  AGENT_MESSAGE_LIMIT,
  stripTelegramHtml,
  truncateAgentText,
  toBuffer,
  detectImageMime,
  documentName,
  safeFileName,
} = require('../src/utils/agentFormat.ts');

test('stripTelegramHtml converts line-break tags, strips tags, unescapes entities, collapses blank lines', () => {
  assert.equal(stripTelegramHtml('<b>hi</b><br/>there<p>x</p>'), 'hi\ntherex');
  assert.equal(stripTelegramHtml('  a &lt;b&gt; &amp; &quot;q&quot;  '), 'a <b> & "q"');
  assert.equal(stripTelegramHtml('one\n\n\n\n\ntwo'), 'one\n\ntwo');
  assert.equal(stripTelegramHtml(''), '');
});

test('truncateAgentText keeps boundary length and truncates longer text with exact suffix', () => {
  assert.equal(AGENT_MESSAGE_LIMIT, 3900);
  const exact = 'x'.repeat(100);
  assert.equal(truncateAgentText(exact, 100), exact);
  assert.equal(truncateAgentText('', 100), '');

  const long = 'a'.repeat(50) + 'b'.repeat(50);
  const out = truncateAgentText(long, 30);
  assert.equal(out, long.slice(0, 12) + '\n…（已截断）');
  assert.equal(truncateAgentText(long).length, 100);
  const veryLong = 'a'.repeat(5000);
  assert.equal(truncateAgentText(veryLong).length, 3900 - 18 + '\n…（已截断）'.length);
});

test('toBuffer converts Buffer, Uint8Array, and string; returns null for others', () => {
  const buf = Buffer.from([1, 2, 3]);
  assert.equal(toBuffer(buf), buf);
  assert.deepEqual(toBuffer(new Uint8Array([4, 5])), Buffer.from([4, 5]));
  assert.deepEqual(toBuffer('hi'), Buffer.from('hi', 'binary'));
  assert.equal(toBuffer(123), null);
  assert.equal(toBuffer(null), null);
  assert.equal(toBuffer(undefined), null);
  assert.equal(toBuffer({}), null);
});

test('detectImageMime recognises JPEG, PNG, GIF, WEBP and rejects short/unknown buffers', () => {
  assert.equal(detectImageMime(Buffer.from([0xff, 0xd8, 0xff, 0, 0, 0, 0, 0, 0, 0, 0, 0])), 'image/jpeg');
  assert.equal(detectImageMime(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0, 0, 0, 0, 0])), 'image/png');
  assert.equal(detectImageMime(Buffer.from('GIF89a000000')), 'image/gif');
  assert.equal(detectImageMime(Buffer.from('RIFF0000WEBP')), 'image/webp');
  assert.equal(detectImageMime(Buffer.from('RIFF0000AVI ')), null);
  assert.equal(detectImageMime(Buffer.from('012345678901')), null);
  assert.equal(detectImageMime(Buffer.from('GIF8')), null);
});

test('documentName extracts first truthy fileName from media.document.attributes', () => {
  assert.equal(documentName({ media: { document: { attributes: [{ fileName: 'report.pdf' }, { fileName: 'second.pdf' }] } } }), 'report.pdf');
  assert.equal(documentName({ media: { document: { attributes: [{}, { fileName: 'a.txt' }] } } }), 'a.txt');
  assert.equal(documentName({ media: { document: { attributes: [] } } }), '');
  assert.equal(documentName({}), '');
  assert.equal(documentName(null), '');
});

test('safeFileName strips directories, replaces illegal characters, truncates to 120 chars, and falls back', () => {
  assert.equal(safeFileName('a/b/c.txt'), 'c.txt');
  assert.equal(safeFileName('dir/a<b>:c'), 'a_b__c');
  assert.equal(safeFileName('a/b/c.txt'), 'c.txt');
  assert.equal(safeFileName('x<y>:"\\|?*'), 'x_y_______');
  assert.equal(safeFileName(''), 'attachment');
  assert.equal(safeFileName('/'), 'attachment');
  const long = 'x'.repeat(200);
  assert.equal(safeFileName(long), 'x'.repeat(120));
  assert.equal(safeFileName(long).length, 120);
});
