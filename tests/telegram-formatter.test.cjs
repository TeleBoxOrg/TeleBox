'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');

const { TelegramFormatter } = require('../src/utils/telegramFormatter.ts');

function toHtml(md, options) {
  return TelegramFormatter.markdownToHtml(md, options);
}

test('markdownToHtml escapes HTML special characters in plain text', () => {
  assert.equal(toHtml('plain <tag> & "quotes" >'), 'plain &lt;tag&gt; &amp; &quot;quotes&quot; &gt;');
  assert.equal(toHtml(''), '');
});

test('markdownToHtml renders bold, italic, inline code, spoiler, strike, underline', () => {
  assert.equal(toHtml('**bold** and *italic* and `code <b>`'), '<b>bold</b> and <i>italic</i> and <code>code &lt;b&gt;</code>');
  assert.equal(toHtml('||secret|| ~~gone~~ __under__'), '<span class="tg-spoiler">secret</span> <s>gone</s> <u>under</u>');
});

test('markdownToHtml renders fenced code blocks with language class and escaped code', () => {
  assert.equal(toHtml('```ts\nconst a = 1 < 2;\n```'), '<pre><code class="language-ts">const a = 1 &lt; 2;</code></pre>');
  assert.equal(toHtml('```\nplain\n```'), '<pre><code>plain</code></pre>');
});

test('markdownToHtml renders ATX headings as bold levels and joins blocks with blank lines', () => {
  assert.equal(toHtml('# Title\n## Sub\n### Third'), '<b>Title</b>\n\n<b>▌Sub</b>\n\n<b>• Third</b>');
  assert.equal(toHtml('para1\n\npara2'), 'para1\n\npara2');
});

test('markdownToHtml renders blockquotes, nested depth markers, and collapseSafe option', () => {
  assert.equal(toHtml('> quote one\n> > nested'), '<blockquote>quote one\n┃ nested</blockquote>');
  assert.equal(toHtml('> quote', { collapseSafe: true }), 'quote');
});

test('markdownToHtml simulates bullet and ordered lists with text markers', () => {
  assert.equal(toHtml('- item1\n- item2'), '• item1\n• item2');
  assert.equal(toHtml('1. first\n2. second'), '1. first\n2. second');
  assert.equal(toHtml('---'), '────────────────');
});

test('markdownToHtml renders safe http(s) links and strips unsafe javascript: links', () => {
  assert.equal(toHtml('[site](https://example.com)'), '<a href="https://example.com/">site</a>');
  assert.equal(toHtml('visit https://example.com/page'), 'visit <a href="https://example.com/page">https://example.com/page</a>');

  // safeUrl rejects non-http(s) protocols: label is kept as plain text, no href emitted.
  const jsLink = toHtml('[bad](javascript:alert(1))');
  assert.ok(!jsLink.includes('href='), `unsafe href must not be emitted: ${jsLink}`);
  assert.ok(!jsLink.includes('javascript:'), `javascript scheme must not survive: ${jsLink}`);
  const jsBare = toHtml('javascript:alert(1)');
  assert.ok(!jsBare.includes('href='), 'bare javascript: must not become a link');
});
