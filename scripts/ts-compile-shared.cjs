'use strict';
/**
 * Shared TypeScript → CJS compilation helpers used by esbuild-register.cjs
 * and precompile-plugins.cjs.
 *
 * Pure CommonJS module: does NOT load esbuild at top level so callers can
 * import helper-linking logic without initializing esbuild side effects.
 */

const path = require('node:path');

const helperKeysCache = new Map();

function getAllowedHelpers(helpersPath) {
  const resolved = path.resolve(helpersPath);
  let keys = helperKeysCache.get(resolved);
  if (!keys) {
    keys = Object.keys(require(resolved));
    helperKeysCache.set(resolved, keys);
  }
  return { keys, resolved };
}

/**
 * Find the end (exclusive) of a JS statement starting at `start`, tracking
 * strings, comments, and bracket nesting so multi-line helper functions are
 * kept whole. Returns `code.length` if no terminator is found.
 */
function findStatementEnd(code, start) {
  let depth = 0;
  let quote = null;
  let lineComment = false;
  let blockComment = false;
  for (let i = start; i < code.length; i++) {
    const ch = code[i];
    const next = code[i + 1];
    if (lineComment) {
      if (ch === '\n') lineComment = false;
      continue;
    }
    if (blockComment) {
      if (ch === '*' && next === '/') {
        blockComment = false;
        i++;
      }
      continue;
    }
    if (quote) {
      if (ch === '\\') {
        i++;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '/' && next === '/') {
      lineComment = true;
      i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      blockComment = true;
      i++;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') depth--;
    else if (ch === ';' && depth === 0) return i + 1;
  }
  return code.length;
}

function skipWhitespace(code, index) {
  while (index < code.length && /\s/.test(code[index])) index++;
  return index;
}

/**
 * Strip leading esbuild `var __foo = ...;` helper declarations and replace
 * them with a destructured require of the shared helpers module.
 *
 * Safety rules:
 * - Every declared `var __name` in the leading preamble must exist in
 *   Object.keys(require(helpersPath)); otherwise return `code` untouched.
 * - Stops at the first non-`var __...` statement (`"use strict"`, `var foo_exports`,
 *   `Object.defineProperty(exports, ...)`, etc.), preserving it in output.
 * - If there is no leading inline helper block, returns `code` unchanged.
 */
function stripAndLinkHelpers(code, helpersPath) {
  if (typeof code !== 'string' || !code.startsWith('var __')) {
    return code;
  }

  const { keys, resolved } = getAllowedHelpers(helpersPath);
  const allowed = new Set(keys);
  const declared = [];
  let cursor = 0;

  while (true) {
    cursor = skipWhitespace(code, cursor);
    const rest = code.slice(cursor);
    const match = rest.match(/^var\s+(__[A-Za-z0-9_$]+)\s*=/);
    if (!match) break;
    cursor = findStatementEnd(code, cursor);
    declared.push(match[1]);
  }

  if (declared.length === 0) return code;
  for (const name of declared) {
    if (!allowed.has(name)) return code;
  }

  const helpersRequire = `const { ${keys.join(', ')} } = require(${JSON.stringify(resolved)});\n`;
  return helpersRequire + code.slice(skipWhitespace(code, cursor));
}

function getTransformOptions(filename, target) {
  return {
    loader: path.extname(filename) === '.tsx' ? 'tsx' : 'ts',
    target,
    format: 'cjs',
    sourcemap: false,
    sourcefile: filename,
  };
}

function transformCjsSync(esbuild, source, { filename, target, helpersPath }) {
  const result = esbuild.transformSync(source, getTransformOptions(filename, target));
  return stripAndLinkHelpers(result.code, helpersPath);
}

module.exports = { stripAndLinkHelpers, getTransformOptions, transformCjsSync };
