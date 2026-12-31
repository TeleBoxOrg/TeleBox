'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const WEBAPP_DIR = path.join(__dirname, '..', 'src', 'utils', 'panel', 'webapp');
const FONT_SHA256 = 'c948f1263341699b3c1e9c55d8d0f3e446669d0f2b9d55494c6169222c0243a6';

function sliceBalanced(src, openIndex) {
  let depth = 0;
  for (let i = openIndex; i < src.length; i++) {
    const ch = src[i];
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return src.slice(openIndex, i + 1);
    }
  }
  throw new Error('unbalanced braces in source');
}

function extractEscapeFn(src) {
  const fnIdx = src.indexOf('function escape(');
  assert.ok(fnIdx >= 0, 'function escape must exist');
  const openBrace = src.indexOf('{', fnIdx);
  const fnSrc = src.slice(fnIdx, openBrace) + sliceBalanced(src, openBrace);
  const mapIdx = src.indexOf('const ESC_MAP');
  if (mapIdx >= 0 && mapIdx < fnIdx) {
    const mapMatch = src.slice(mapIdx).match(/^const ESC_MAP = \{[^}]*\};/);
    assert.ok(mapMatch, 'ESC_MAP declaration must be a simple object literal');
    return mapMatch[0] + '\n' + fnSrc;
  }
  return fnSrc;
}

test('frontend escape is pure string replacement escaping & < > " \' without DOM', (t) => {
  const src = fs.readFileSync(path.join(WEBAPP_DIR, 'app.js'), 'utf8');
  const code = extractEscapeFn(src);
  const fnPart = code.slice(code.indexOf('function escape('));
  assert.ok(!fnPart.includes('createElement'), 'escape must not allocate DOM elements');

  const escape = new Function(`${code}\nreturn escape;`)();
  assert.equal(escape('<a href="x">&\''), '&lt;a href=&quot;x&quot;&gt;&amp;&#39;');
  assert.equal(escape('&'), '&amp;');
  assert.equal(escape('&&<>"\''), '&amp;&amp;&lt;&gt;&quot;&#39;');
  assert.equal(escape(null), '');
  assert.equal(escape(undefined), '');
  assert.equal(escape(''), '');
  assert.equal(escape(12345), '12345');

  const N = 50000;
  const input = '<div class="card" data-x="a\'b&c">hello 世界</div>';
  const t0 = performance.now();
  for (let i = 0; i < N; i++) escape(input);
  const dt = performance.now() - t0;
  t.diagnostic(`escape benchmark: ${N} calls in ${dt.toFixed(2)}ms (~${Math.round((N / dt) * 1000).toLocaleString()} ops/sec)`);
});

test('helptext lookup uses raw pluginName and no querySelector with escape()', () => {
  const src = fs.readFileSync(path.join(WEBAPP_DIR, 'app.js'), 'utf8');
  assert.ok(src.includes('document.getElementById("helptext-" + pluginName)'), 'must look up helptext with raw pluginName');
  assert.ok(!src.includes('getElementById("helptext-" + escape('), 'must not HTML-escape DOM id lookup');
  assert.ok(!/querySelector(All)?\([^)]*escape\(/.test(src), 'must not pass escaped HTML into querySelector');
  assert.ok(src.includes('WeakMap'), 'search filter should cache lowercase fields in a WeakMap');
});

test('index.html removes icon font CDN and loads text fonts non-blockingly', () => {
  const html = fs.readFileSync(path.join(WEBAPP_DIR, 'index.html'), 'utf8');
  assert.ok(!html.includes('fonts.googleapis.com/icon?family=Material+Icons+Round'), 'Google Material Icons stylesheet must be removed');
  assert.ok(!/rel="preconnect"[^>]*fonts\.(googleapis|gstatic)\.com/.test(html), 'Google Fonts preconnect links must be removed');

  const fontHref = 'https://fonts.googleapis.com/css2?family=Roboto:wght@400;500;700&family=Noto+Sans+SC:wght@400;500;700&display=swap';
  assert.ok(html.includes(fontHref), 'text font URL must remain unchanged');
  assert.ok(html.includes(`<link href="${fontHref}" rel="stylesheet" media="print" onload="this.media='all'" />`), 'text font link must use media="print" onload swap');
  assert.ok(html.includes(`<noscript><link href="${fontHref}" rel="stylesheet" /></noscript>`), 'noscript fallback link must be present');
});

test('local material-icons-round.woff2 font and @font-face / ligature CSS exist', () => {
  const fontPath = path.join(WEBAPP_DIR, 'fonts', 'material-icons-round.woff2');
  assert.ok(fs.existsSync(fontPath), 'local icon font file must exist');
  const buf = fs.readFileSync(fontPath);
  assert.equal(buf.subarray(0, 4).toString('hex'), '774f4632');
  assert.equal(crypto.createHash('sha256').update(buf).digest('hex'), FONT_SHA256);

  const css = fs.readFileSync(path.join(WEBAPP_DIR, 'styles.css'), 'utf8');
  const faceMatch = css.match(/@font-face\s*\{[^}]*\}/);
  assert.ok(faceMatch, '@font-face rule must exist');
  assert.ok(faceMatch[0].includes("font-family: 'Material Icons Round'"), '@font-face must declare Material Icons Round family');
  assert.ok(faceMatch[0].includes("url('/fonts/material-icons-round.woff2') format('woff2')"), '@font-face must reference local woff2');

  const baseIdx = css.indexOf('.material-icons-round {');
  assert.ok(baseIdx >= 0, 'base .material-icons-round rule must exist in styles.css');
  const baseRule = css.slice(baseIdx, css.indexOf('}', baseIdx));
  assert.ok(baseRule.includes("font-family: 'Material Icons Round'"), 'base rule must use Material Icons Round family');
  assert.ok(baseRule.includes('font-feature-settings: "liga"'), 'base rule must enable liga ligatures');
});
