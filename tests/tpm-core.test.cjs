'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const { convertGithubToRawPluginUrl, normalizeGithubUrl } = require('../src/utils/tpm/urls.ts');
const {
  PLUGINS_INDEX_URL,
  CLI_PLUGINS_INDEX_URL,
  getCustomSourceConfigPath,
  getCustomSourceConfig,
  setCustomSourceConfig,
  clearCustomSourceConfig,
} = require('../src/utils/tpm/sourceConfig.ts');
const {
  MAX_RETRIES,
  DEFAULT_USER_AGENT,
  PANEL_USER_AGENT,
  fetchWithRetry,
  getMergedRemotePluginsIndex,
} = require('../src/utils/tpm/remoteIndex.ts');
const {
  hashPluginContent,
  isLocallyModifiedPlugin,
  listLocalPluginFiles,
  rebuildPluginDb,
} = require('../src/utils/tpm/localDb.ts');

// ---------- URLs ----------

test('convertGithubToRawPluginUrl converts repo and branch roots to plugins.json', () => {
  assert.equal(
    convertGithubToRawPluginUrl('https://github.com/owner/repo'),
    'https://raw.githubusercontent.com/owner/repo/main/plugins.json',
  );
  assert.equal(
    convertGithubToRawPluginUrl('https://github.com/owner/repo/'),
    'https://raw.githubusercontent.com/owner/repo/main/plugins.json',
  );
  assert.equal(
    convertGithubToRawPluginUrl('https://github.com/owner/repo/dev'),
    'https://raw.githubusercontent.com/owner/repo/dev/plugins.json',
  );
  assert.equal(
    convertGithubToRawPluginUrl('https://github.com/owner/repo/tree/main/sub'),
    'https://raw.githubusercontent.com/owner/repo/main/plugins.json',
  );
  assert.equal(
    convertGithubToRawPluginUrl('https://github.com/owner/repo/tree/dev/sub'),
    'https://raw.githubusercontent.com/owner/repo/main/plugins.json',
  );
  assert.equal(
    convertGithubToRawPluginUrl('https://github.com/owner/repo/blob/main/foo/bar.ts'),
    'https://raw.githubusercontent.com/owner/repo/main/plugins.json',
  );
});

test('convertGithubToRawPluginUrl leaves non-github, short and malformed URLs unchanged', () => {
  assert.equal(convertGithubToRawPluginUrl('https://example.com/abc'), 'https://example.com/abc');
  assert.equal(convertGithubToRawPluginUrl('https://github.com/owner'), 'https://github.com/owner');
  assert.equal(convertGithubToRawPluginUrl('not a url'), 'not a url');
  assert.equal(
    convertGithubToRawPluginUrl('https://raw.githubusercontent.com/o/r/main/plugins.json'),
    'https://raw.githubusercontent.com/o/r/main/plugins.json',
  );
});

test('normalizeGithubUrl converts github blob URLs to raw and strips raw query params', () => {
  assert.equal(
    normalizeGithubUrl('https://github.com/owner/repo/blob/main/path/to/file.ts'),
    'https://raw.githubusercontent.com/owner/repo/main/path/to/file.ts',
  );
  assert.equal(
    normalizeGithubUrl('https://github.com/owner/repo/blob/dev/sub/dir/plugin.ts'),
    'https://raw.githubusercontent.com/owner/repo/dev/sub/dir/plugin.ts',
  );
  assert.equal(
    normalizeGithubUrl('https://github.com/owner/repo/tree/main/sub'),
    'https://github.com/owner/repo/tree/main/sub',
  );
  assert.equal(
    normalizeGithubUrl('https://github.com/owner/repo'),
    'https://github.com/owner/repo',
  );
  // Unified behaviour (was tpm.ts-only): raw.githubusercontent.com query stripped.
  assert.equal(
    normalizeGithubUrl('https://raw.githubusercontent.com/owner/repo/main/plugin.ts?foo=1'),
    'https://raw.githubusercontent.com/owner/repo/main/plugin.ts',
  );
  assert.equal(
    normalizeGithubUrl('https://raw.githubusercontent.com/owner/repo/main/plugin.ts'),
    'https://raw.githubusercontent.com/owner/repo/main/plugin.ts',
  );
  assert.equal(
    normalizeGithubUrl('https://example.com/foo.ts?x=1'),
    'https://example.com/foo.ts?x=1',
  );
  assert.equal(normalizeGithubUrl('not a url'), 'not a url');
});

test('normalizeGithubUrl is idempotent for blob and raw query URLs', () => {
  const blob = normalizeGithubUrl('https://github.com/owner/repo/blob/main/a/b.ts');
  assert.equal(normalizeGithubUrl(blob), blob);
  const raw = normalizeGithubUrl('https://raw.githubusercontent.com/owner/repo/main/p.ts?foo=1&raw=1');
  assert.equal(raw, 'https://raw.githubusercontent.com/owner/repo/main/p.ts');
  assert.equal(normalizeGithubUrl(raw), raw);
});

// ---------- sourceConfig ----------

test('index URL constants both resolve to the canonical hyphenated URL', () => {
  assert.equal(
    PLUGINS_INDEX_URL,
    'https://raw.githubusercontent.com/TeleBoxOrg/TeleBox-Plugins/main/plugins.json',
  );
  assert.equal(
    CLI_PLUGINS_INDEX_URL,
    'https://raw.githubusercontent.com/TeleBoxOrg/TeleBox-Plugins/main/plugins.json',
  );
});

test('custom source config path, set/get/clear round-trip and malformed file fallback', async () => {
  const cfgPath = getCustomSourceConfigPath();
  assert.equal(cfgPath, path.join(process.cwd(), 'assets', 'tpm', 'source.json'));

  const hadOriginal = fs.existsSync(cfgPath);
  const original = hadOriginal ? fs.readFileSync(cfgPath, 'utf-8') : null;
  try {
    await clearCustomSourceConfig();
    await clearCustomSourceConfig(); // clearing when absent is a no-op
    assert.equal(fs.existsSync(cfgPath), false);
    assert.equal(await getCustomSourceConfig(), null);

    await setCustomSourceConfig('https://github.com/owner/repo');
    assert.equal(fs.existsSync(cfgPath), true);
    assert.deepEqual(JSON.parse(fs.readFileSync(cfgPath, 'utf-8')), {
      url: 'https://github.com/owner/repo',
    });
    assert.deepEqual(await getCustomSourceConfig(), { url: 'https://github.com/owner/repo' });

    await setCustomSourceConfig('https://github.com/other/repo2');
    assert.deepEqual(await getCustomSourceConfig(), { url: 'https://github.com/other/repo2' });

    fs.writeFileSync(cfgPath, '{not-json', 'utf-8');
    assert.equal(await getCustomSourceConfig(), null);

    await clearCustomSourceConfig();
    assert.equal(fs.existsSync(cfgPath), false);
    assert.equal(await getCustomSourceConfig(), null);
  } finally {
    if (hadOriginal) {
      fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
      fs.writeFileSync(cfgPath, original, 'utf-8');
    } else if (fs.existsSync(cfgPath)) {
      fs.unlinkSync(cfgPath);
    }
  }
});

// ---------- localDb: hash + modified detection ----------

test('hashPluginContent matches sha256 of utf8 content', () => {
  assert.equal(
    hashPluginContent('abc'),
    crypto.createHash('sha256').update('abc', 'utf8').digest('hex'),
  );
  assert.equal(
    hashPluginContent('abc'),
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
  );
  const unicode = '插件 🚀 café';
  assert.equal(
    hashPluginContent(unicode),
    crypto.createHash('sha256').update(unicode, 'utf8').digest('hex'),
  );
  assert.equal(hashPluginContent(''), crypto.createHash('sha256').update('', 'utf8').digest('hex'));
});

test('isLocallyModifiedPlugin compares _contentHash when present', () => {
  const content = 'export default {}';
  const record = {
    url: 'https://example.com/p.ts',
    _updatedAt: Date.now(),
    _contentHash: hashPluginContent(content),
  };
  assert.equal(isLocallyModifiedPlugin('/nonexistent/file.ts', content, record), false);
  assert.equal(isLocallyModifiedPlugin('/nonexistent/file.ts', content + ' // edit', record), true);
});

test('isLocallyModifiedPlugin falls back to mtime for legacy records', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-tpm-legacy-'));
  const file = path.join(tmpDir, 'plugin.ts');
  fs.writeFileSync(file, 'content', 'utf-8');
  try {
    const updatedAt = Date.now();
    // mtime older than _updatedAt -> not modified
    const oldTime = new Date(updatedAt - 10_000);
    fs.utimesSync(file, oldTime, oldTime);
    assert.equal(
      isLocallyModifiedPlugin(file, 'content', { url: 'u', _updatedAt: updatedAt }),
      false,
    );
    // mtime newer than _updatedAt + 2000ms -> modified
    const newTime = new Date(updatedAt + 5_000);
    fs.utimesSync(file, newTime, newTime);
    assert.equal(
      isLocallyModifiedPlugin(file, 'content', { url: 'u', _updatedAt: updatedAt }),
      true,
    );
    // boundary: exactly _updatedAt + 2000 is not strictly newer
    const boundary = new Date(updatedAt + 2_000);
    fs.utimesSync(file, boundary, boundary);
    assert.equal(
      isLocallyModifiedPlugin(file, 'content', { url: 'u', _updatedAt: updatedAt }),
      false,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
  // Missing file on legacy record -> false (stat failure)
  assert.equal(
    isLocallyModifiedPlugin(path.join(tmpDir, 'missing.ts'), 'x', { url: 'u', _updatedAt: 0 }),
    false,
  );
});

test('listLocalPluginFiles filters backups/types and optional underscore/onError', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-tpm-list-'));
  try {
    for (const name of [
      'foo.ts',
      '_private.ts',
      'foo.ts.backup',
      'bar.d.ts',
      'baz.ts.deployed',
      'readme.md',
    ]) {
      fs.writeFileSync(path.join(tmpDir, name), '', 'utf-8');
    }
    fs.mkdirSync(path.join(tmpDir, 'nested'));

    // Panel default: keeps -prefixed files, excludes backups / .d.ts / .deployed / non-.ts.
    assert.deepEqual(listLocalPluginFiles({ pluginPath: tmpDir }).sort(), ['_private', 'foo']);
    // CLI mode: also excludes underscore-prefixed files.
    assert.deepEqual(
      listLocalPluginFiles({ pluginPath: tmpDir, excludeUnderscore: true }).sort(),
      ['foo'],
    );
    // Missing directory -> empty list.
    assert.deepEqual(listLocalPluginFiles({ pluginPath: path.join(tmpDir, 'nope') }), []);

    // readdir failure (path is a file) invokes onError and returns [].
    const errs = [];
    assert.deepEqual(
      listLocalPluginFiles({ pluginPath: path.join(tmpDir, 'foo.ts'), onError: (e) => errs.push(e) }),
      [],
    );
    assert.equal(errs.length, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------- localDb: rebuildPluginDb ----------

function fakeStore(data) {
  const store = {
    data,
    writes: 0,
    write: async () => {
      store.writes++;
    },
  };
  return store;
}

test('rebuildPluginDb (cli default) preserves _contentHash, desc fallback and logs', async () => {
  const logs = [];
  const errors = [];
  const store = fakeStore({
    foo: { url: 'old-foo', desc: 'old desc', _updatedAt: 111, _contentHash: 'hash-foo' },
    bar: { url: 'old-bar', desc: 'keep me', _updatedAt: 222, _contentHash: 'hash-bar' },
    gone: { url: 'gone-url', desc: 'gone', _updatedAt: 333 },
  });
  const count = await rebuildPluginDb(store, {
    listLocal: () => ['foo', 'bar', 'newone', 'noremote'],
    getCatalog: async () => ({
      foo: { url: 'new-foo', desc: 'new desc' },
      newone: { url: 'new-url' },
      gone: { url: 'gone-url-remote', desc: 'gone' },
    }),
    log: (m) => logs.push(m),
    errorLog: (...a) => errors.push(a),
  });
  assert.equal(count, 3);
  assert.equal(store.writes, 1);
  assert.deepEqual(Object.keys(store.data).sort(), ['bar', 'foo', 'newone']);
  assert.deepEqual(store.data.foo, {
    url: 'new-foo',
    desc: 'new desc',
    _updatedAt: 111,
    _contentHash: 'hash-foo',
  });
  assert.deepEqual(store.data.bar, {
    url: 'old-bar',
    desc: 'keep me',
    _updatedAt: 222,
    _contentHash: 'hash-bar',
  });
  assert.equal(store.data.newone.url, 'new-url');
  assert.equal(store.data.newone.desc, '暂无描述');
  assert.equal(typeof store.data.newone._updatedAt, 'number');
  assert.equal('_contentHash' in store.data.newone, false);
  assert.equal('noremote' in store.data, false);
  assert.equal('gone' in store.data, false);
  assert.equal(errors.length, 0);
  assert.ok(logs.some((m) => m.includes('[TPM] 本地插件 bar 无远程记录，保留旧记录')));
  assert.ok(logs.some((m) => m.includes('[TPM] 本地插件 noremote 无远程记录且无旧记录，跳过')));
  assert.ok(logs.some((m) => m.includes('[TPM] 插件数据库已重建: 3 条记录 (4 个本地文件)')));
});

test('rebuildPluginDb (cli) keeps existing db and returns 0 when catalog fetch throws', async () => {
  const original = { foo: { url: 'u', desc: 'd', _updatedAt: 1, _contentHash: 'h' } };
  const store = fakeStore(structuredClone(original));
  const errors = [];
  const count = await rebuildPluginDb(store, {
    listLocal: () => ['foo'],
    getCatalog: async () => {
      throw new Error('catalog-down');
    },
    log: () => {},
    errorLog: (...a) => errors.push(a),
  });
  assert.equal(count, 0);
  assert.equal(store.writes, 0);
  assert.deepEqual(store.data, original);
  assert.equal(errors.length, 1);
  assert.equal(errors[0][0], '[TPM] 获取远程插件目录失败，重建使用旧记录:');
  assert.equal(errors[0][1].message, 'catalog-down');
});

test('rebuildPluginDb (cli) uses injected fetchIndex and CLI official URL', async () => {
  const seenUrls = [];
  const store = fakeStore({});
  const count = await rebuildPluginDb(store, {
    listLocal: () => ['foo'],
    fetchIndex: async (url) => {
      seenUrls.push(url);
      return { status: 200, data: { foo: { url: 'u-foo', desc: 'd' } } };
    },
    getCustomSourceConfig: async () => null,
    log: () => {},
    errorLog: () => {},
  });
  assert.equal(count, 1);
  assert.equal(store.data.foo.url, 'u-foo');
  assert.deepEqual(seenUrls, [CLI_PLUGINS_INDEX_URL]);
});

test('rebuildPluginDb (panel) rewrites records, drops _contentHash/local-only-missing-old', async () => {
  const store = fakeStore({
    foo: { url: 'old-foo', desc: 'old desc', _updatedAt: 111, _contentHash: 'hash-foo' },
    onlyold: { url: 'only-old-url', desc: 'old', _updatedAt: 5 },
  });
  const count = await rebuildPluginDb(store, {
    mode: 'panel',
    listLocal: () => ['foo', 'bar', 'baz'],
    getCatalog: async () => ({
      foo: { url: 'panel-foo', desc: 'panel desc' },
      bar: { url: 'bar-url', desc: 'bar desc' },
    }),
  });
  assert.equal(count, 2);
  assert.equal(store.writes, 1);
  assert.deepEqual(Object.keys(store.data).sort(), ['bar', 'foo']);
  assert.deepEqual(store.data.foo, {
    url: 'panel-foo',
    desc: 'panel desc',
    _updatedAt: 111,
  });
  assert.equal('_contentHash' in store.data.foo, false);
  assert.equal(store.data.bar.url, 'bar-url');
  assert.equal(store.data.bar.desc, 'bar desc');
  assert.equal(typeof store.data.bar._updatedAt, 'number');
  assert.equal('baz' in store.data, false);
  assert.equal('onlyold' in store.data, false);
});

test('rebuildPluginDb (panel) on catalog failure writes only local names with old records', async () => {
  const oldFoo = { url: 'old-foo', desc: 'old', _updatedAt: 111, _contentHash: 'h' };
  const store = fakeStore({ foo: { ...oldFoo } });
  const count = await rebuildPluginDb(store, {
    mode: 'panel',
    listLocal: () => ['foo', 'newfile'],
    getCatalog: async () => {
      throw new Error('catalog-down');
    },
  });
  assert.equal(count, 1);
  assert.equal(store.writes, 1);
  assert.deepEqual(store.data, { foo: oldFoo });
});

test('rebuildPluginDb (panel) uses panel official URL and exact panel log messages', async () => {
  const logs = [];
  const seenUrls = [];
  const store = fakeStore({});
  await rebuildPluginDb(store, {
    mode: 'panel',
    listLocal: () => [],
    fetchIndex: async (url) => {
      seenUrls.push(url);
      throw new Error('source-down');
    },
    getCustomSourceConfig: async () => ({ url: 'https://github.com/owner/repo' }),
    log: (m) => logs.push(m),
  });
  assert.equal(seenUrls[0], PLUGINS_INDEX_URL);
  assert.equal(seenUrls[1], 'https://raw.githubusercontent.com/owner/repo/main/plugins.json');
  assert.deepEqual(logs, [
    '[panel-tpm] 官方源失败: source-down',
    '[panel-tpm] 自定义源失败: source-down',
  ]);
});

// ---------- getMergedRemotePluginsIndex ----------

test('getMergedRemotePluginsIndex merges custom over official via injected fetchIndex', async () => {
  const calls = [];
  const merged = await getMergedRemotePluginsIndex({
    fetchIndex: async (url, options, opts) => {
      calls.push({ url, options, opts });
      if (calls.length === 1) {
        return {
          status: 200,
          data: {
            a: { url: 'u-a', desc: 'A' },
            b: { url: 'u-b', desc: 'B' },
          },
        };
      }
      return {
        status: 200,
        data: {
          b: { url: 'u-b-override', desc: 'B2' },
          c: { url: 'u-c', desc: 'C' },
        },
      };
    },
    getCustomSourceConfig: async () => ({ url: 'https://github.com/org/repo' }),
  });
  assert.deepEqual(merged, {
    a: { url: 'u-a', desc: 'A' },
    b: { url: 'u-b-override', desc: 'B2' },
    c: { url: 'u-c', desc: 'C' },
  });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, CLI_PLUGINS_INDEX_URL);
  assert.equal(calls[1].url, 'https://raw.githubusercontent.com/org/repo/main/plugins.json');
  assert.equal(calls[0].opts.mode, 'cli');
  assert.equal(calls[0].opts.userAgent, DEFAULT_USER_AGENT);
  assert.equal(calls[0].opts.normalizeUrl, true);
});

test('getMergedRemotePluginsIndex returns custom entries when official fetch throws (exact CLI logs)', async () => {
  const logs = [];
  let call = 0;
  const merged = await getMergedRemotePluginsIndex({
    log: (m) => logs.push(m),
    fetchIndex: async () => {
      call++;
      if (call === 1) throw new Error('official-down');
      return { status: 200, data: { c: { url: 'u-c', desc: 'C' } } };
    },
    getCustomSourceConfig: async () => ({ url: 'https://github.com/org/repo' }),
  });
  assert.deepEqual(merged, { c: { url: 'u-c', desc: 'C' } });
  assert.deepEqual(logs, ['[TPM] 获取官方插件源失败: official-down']);
});

test('getMergedRemotePluginsIndex logs custom failure and keeps official entries', async () => {
  const logs = [];
  let call = 0;
  const merged = await getMergedRemotePluginsIndex({
    log: (m) => logs.push(m),
    fetchIndex: async () => {
      call++;
      if (call === 1) return { status: 200, data: { a: { url: 'u-a', desc: 'A' } } };
      throw new Error('custom-down');
    },
    getCustomSourceConfig: async () => ({ url: 'https://github.com/org/repo' }),
  });
  assert.deepEqual(merged, { a: { url: 'u-a', desc: 'A' } });
  assert.deepEqual(logs, ['[TPM] 自定义插件源获取失败: custom-down']);
});

test('getMergedRemotePluginsIndex panel label uses panel URL/UA/mode and exact log strings', async () => {
  const logs = [];
  const calls = [];
  const merged = await getMergedRemotePluginsIndex({
    label: 'panel',
    userAgent: PANEL_USER_AGENT,
    log: (m) => logs.push(m),
    fetchIndex: async (url, options, opts) => {
      calls.push({ url, opts });
      throw new Error('panel-down');
    },
    getCustomSourceConfig: async () => ({ url: 'https://github.com/org/repo' }),
  });
  assert.deepEqual(merged, {});
  assert.equal(calls[0].url, PLUGINS_INDEX_URL);
  assert.equal(calls[0].opts.mode, 'panel');
  assert.equal(calls[0].opts.userAgent, PANEL_USER_AGENT);
  assert.equal(calls[0].opts.normalizeUrl, false);
  assert.deepEqual(logs, [
    '[panel-tpm] 官方源失败: panel-down',
    '[panel-tpm] 自定义源失败: panel-down',
  ]);
});

test('getMergedRemotePluginsIndex ignores non-200/non-object responses and skips custom fetch when unset', async () => {
  let calls = 0;
  const merged = await getMergedRemotePluginsIndex({
    fetchIndex: async () => {
      calls++;
      return { status: 500, data: { a: { url: 'u-a' } } };
    },
    getCustomSourceConfig: async () => null,
  });
  assert.deepEqual(merged, {});
  assert.equal(calls, 1);

  const merged2 = await getMergedRemotePluginsIndex({
    fetchIndex: async () => ({ status: 200, data: null }),
    getCustomSourceConfig: async () => null,
  });
  assert.deepEqual(merged2, {});
});

// ---------- fetchWithRetry ----------

function fakeResponse(status, data = null) {
  return { status, data };
}

test('fetchWithRetry (default panel mode) retries 503 twice then succeeds', async () => {
  const sleeps = [];
  const calls = [];
  const result = await fetchWithRetry(
    'https://example.com/plugin.ts',
    undefined,
    undefined,
    {
      request: async (url, config) => {
        calls.push({ url, config });
        const n = calls.length;
        if (n <= 2) return fakeResponse(503, 'unavailable');
        return fakeResponse(200, { ok: true });
      },
      sleep: async (ms) => sleeps.push(ms),
    },
  );
  assert.deepEqual(result, { status: 200, data: { ok: true } });
  assert.equal(calls.length, 3);
  assert.deepEqual(sleeps, [400, 800]);
  assert.equal(calls[0].config.timeout, 20000);
  assert.equal(calls[0].config.responseType, 'json');
  assert.equal(calls[0].config.headers['User-Agent'], DEFAULT_USER_AGENT);
  assert.equal(calls[0].config.headers.Accept, 'application/json, text/plain, */*');
  assert.equal(calls[0].config.validateStatus(404), true);
  assert.equal(calls[0].config.validateStatus(200), true);
});

test('fetchWithRetry (panel mode) retries all retryable statuses and returns non-retryable immediately', async () => {
  for (const status of [429, 502, 503, 504]) {
    let call = 0;
    const sleeps = [];
    const result = await fetchWithRetry(
      'https://example.com/p.ts',
      { responseType: 'text' },
      { mode: 'panel' },
      {
        request: async () => {
          call++;
          return call === 1 ? fakeResponse(status, 'retry') : fakeResponse(200, 'ok');
        },
        sleep: async (ms) => sleeps.push(ms),
      },
    );
    assert.deepEqual(result, { status: 200, data: 'ok' }, `status ${status}`);
    assert.equal(call, 2);
    assert.deepEqual(sleeps, [400]);
  }

  for (const status of [400, 404, 500]) {
    let call = 0;
    const sleeps = [];
    const result = await fetchWithRetry(
      'https://example.com/p.ts',
      undefined,
      undefined,
      {
        request: async () => {
          call++;
          return fakeResponse(status, 'nope');
        },
        sleep: async (ms) => sleeps.push(ms),
      },
    );
    assert.deepEqual(result, { status, data: 'nope' });
    assert.equal(call, 1);
    assert.deepEqual(sleeps, []);
  }
});

test('fetchWithRetry (panel mode) returns last retryable response after MAX_RETRIES+1 attempts', async () => {
  let call = 0;
  const sleeps = [];
  const result = await fetchWithRetry(
    'https://example.com/p.ts',
    undefined,
    undefined,
    {
      request: async () => {
        call++;
        return fakeResponse(503, `attempt-${call}`);
      },
      sleep: async (ms) => sleeps.push(ms),
    },
  );
  assert.equal(call, MAX_RETRIES + 1);
  assert.equal(result.status, 503);
  assert.equal(result.data, `attempt-${MAX_RETRIES + 1}`);
  assert.deepEqual(sleeps, [400, 800, 1200, 1600]);
});

test('fetchWithRetry (panel mode) retries network errors and rethrows the last error', async () => {
  const errors = [new Error('e1'), new Error('e2'), new Error('e3'), new Error('e4'), new Error('e5')];
  let call = 0;
  const sleeps = [];
  await assert.rejects(
    () =>
      fetchWithRetry('https://example.com/p.ts', undefined, undefined, {
        request: async () => {
          throw errors[call++];
        },
        sleep: async (ms) => sleeps.push(ms),
      }),
    (err) => err === errors[4],
  );
  assert.equal(call, MAX_RETRIES + 1);
  assert.deepEqual(sleeps, [400, 800, 1200, 1600]);

  // error then success resolves
  let call2 = 0;
  const result = await fetchWithRetry('https://example.com/p.ts', undefined, undefined, {
    request: async () => {
      call2++;
      if (call2 === 1) throw new Error('transient');
      return fakeResponse(200, 'recovered');
    },
    sleep: async () => {},
  });
  assert.deepEqual(result, { status: 200, data: 'recovered' });
});

test('fetchWithRetry (panel mode) normalizes URLs by default and honours normalizeUrl/validateUrl/userAgent/options', async () => {
  const seen = [];
  const request = async (url, config) => {
    seen.push({ url, config });
    return fakeResponse(200, 'ok');
  };
  await fetchWithRetry('https://github.com/o/r/blob/main/p.ts', undefined, undefined, {
    request,
    sleep: async () => {},
  });
  await fetchWithRetry('https://raw.githubusercontent.com/o/r/main/p.ts?foo=1', undefined, undefined, {
    request,
    sleep: async () => {},
  });
  await fetchWithRetry(
    'https://raw.githubusercontent.com/o/r/main/p.ts?foo=1',
    undefined,
    { normalizeUrl: false },
    { request, sleep: async () => {} },
  );
  await fetchWithRetry(
    'https://github.com/o/r/blob/main/p.ts',
    { timeout: 10000, responseType: 'text', headers: { 'X-Test': '1' } },
    { userAgent: PANEL_USER_AGENT, validateUrl: false },
    { request, sleep: async () => {} },
  );
  assert.equal(seen[0].url, 'https://raw.githubusercontent.com/o/r/main/p.ts');
  assert.equal(seen[1].url, 'https://raw.githubusercontent.com/o/r/main/p.ts');
  assert.equal(seen[2].url, 'https://raw.githubusercontent.com/o/r/main/p.ts?foo=1');
  assert.equal(seen[3].url, 'https://github.com/o/r/blob/main/p.ts');
  assert.equal(seen[3].config.timeout, 10000);
  assert.equal(seen[3].config.responseType, 'text');
  assert.equal(seen[3].config.headers['User-Agent'], PANEL_USER_AGENT);
  assert.equal(seen[3].config.headers['X-Test'], '1');
});

test('fetchWithRetry accepts sleepFn in opts as sleep override', async () => {
  const sleeps = [];
  let call = 0;
  const result = await fetchWithRetry(
    'https://example.com/p.ts',
    undefined,
    { sleepFn: async (ms) => sleeps.push(ms) },
    {
      request: async () => {
        call++;
        return call === 1 ? fakeResponse(503, 'x') : fakeResponse(200, 'ok');
      },
    },
  );
  assert.deepEqual(result, { status: 200, data: 'ok' });
  assert.deepEqual(sleeps, [400]);
});

test('fetchWithRetry (cli mode) retries retryable errors with exponential/retry-after delay', async () => {
  const sleeps = [];
  let call = 0;
  const result = await fetchWithRetry(
    'https://github.com/o/r/blob/main/p.ts',
    { timeout: 10000, responseType: 'text' },
    { mode: 'cli' },
    {
      request: async (url, config) => {
        call++;
        assert.equal(url, 'https://raw.githubusercontent.com/o/r/main/p.ts');
        assert.equal(config.timeout, 10000);
        assert.equal(config.responseType, 'text');
        assert.equal(config.headers['User-Agent'], DEFAULT_USER_AGENT);
        assert.equal('validateStatus' in config, false);
        if (call <= 2) {
          throw { response: { status: 503, headers: {} } };
        }
        return fakeResponse(200, 'cli-ok');
      },
      sleep: async (ms) => sleeps.push(ms),
    },
  );
  assert.deepEqual(result, { status: 200, data: 'cli-ok' });
  assert.equal(call, 3);
  assert.equal(sleeps.length, 2);
  // getRetryDelayMs: 600 * 2^attempt + jitter in [0, 250)
  assert.ok(sleeps[0] >= 600 && sleeps[0] < 850, `sleep0=${sleeps[0]}`);
  assert.ok(sleeps[1] >= 1200 && sleeps[1] < 1450, `sleep1=${sleeps[1]}`);
});

test('fetchWithRetry (cli mode) honours Retry-After on 429 and throws non-retryable/network errors immediately', async () => {
  const sleeps = [];
  let call = 0;
  const result = await fetchWithRetry(
    'https://example.com/p.ts',
    undefined,
    { mode: 'cli' },
    {
      request: async () => {
        call++;
        if (call === 1) {
          throw { response: { status: 429, headers: { 'retry-after': '3' } } };
        }
        return fakeResponse(200, 'ok');
      },
      sleep: async (ms) => sleeps.push(ms),
    },
  );
  assert.deepEqual(result, { status: 200, data: 'ok' });
  assert.deepEqual(sleeps, [3000]);

  for (const error of [
    { response: { status: 404, headers: {} } },
    new Error('socket hang up'),
  ]) {
    let attempts = 0;
    const sleeps2 = [];
    await assert.rejects(
      () =>
        fetchWithRetry('https://example.com/p.ts', undefined, { mode: 'cli' }, {
          request: async () => {
            attempts++;
            throw error;
          },
          sleep: async (ms) => sleeps2.push(ms),
        }),
      (err) => err === error,
    );
    assert.equal(attempts, 1);
    assert.deepEqual(sleeps2, []);
  }
});

test('fetchWithRetry (cli mode) rethrows after MAX_RETRIES+1 retryable attempts', async () => {
  const errs = [];
  let call = 0;
  const sleeps = [];
  await assert.rejects(
    () =>
      fetchWithRetry('https://example.com/p.ts', undefined, { mode: 'cli' }, {
        request: async () => {
          const err = { response: { status: 502, headers: {} } };
          errs.push(err);
          call++;
          throw err;
        },
        sleep: async (ms) => sleeps.push(ms),
      }),
    (err) => err === errs[4],
  );
  assert.equal(call, MAX_RETRIES + 1);
  assert.equal(sleeps.length, MAX_RETRIES);
});

// ---------- pluginFiles: writePluginFile ----------

const { writePluginFile } = require('../src/utils/tpm/pluginFiles.ts');

function assertNoTmpFiles(dir) {
  const entries = fs.readdirSync(dir, { recursive: true });
  assert.deepEqual(entries.filter((name) => String(name).endsWith('.tmp')), []);
}

test('writePluginFile writes a new file when none exists without backups', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-tpm-write-new-'));
  try {
    const pluginsDir = path.join(tmpDir, 'plugins');
    const backupDir = path.join(tmpDir, 'plugin_backups');
    const content = 'export default { name: "fresh" };\n';

    const result = writePluginFile({
      pluginName: 'freshPlugin',
      pluginsDir,
      content,
      backupDir,
    });

    const expectedPath = path.join(pluginsDir, 'freshPlugin.ts');
    assert.equal(result.filePath, expectedPath);
    assert.equal(result.backupPath, undefined);
    assert.equal(result.removedLegacyBackupPath, undefined);
    assert.equal(fs.readFileSync(expectedPath, 'utf-8'), content);
    // Backup directory is only created when a backup is actually needed.
    assert.equal(fs.existsSync(backupDir), false);
    assertNoTmpFiles(tmpDir);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('writePluginFile backs up existing file to explicit backupDir (.ts.bak) and removes legacy backup', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-tpm-write-bak-'));
  try {
    const pluginsDir = path.join(tmpDir, 'plugins');
    const backupDir = path.join(tmpDir, 'explicit_backups');
    fs.mkdirSync(pluginsDir, { recursive: true });

    const filePath = path.join(pluginsDir, 'demo.ts');
    const legacyPath = path.join(pluginsDir, 'demo.ts.backup');
    fs.writeFileSync(filePath, 'old plugin source', 'utf-8');
    fs.writeFileSync(legacyPath, 'legacy backup source', 'utf-8');

    const result = writePluginFile({
      pluginName: 'demo',
      pluginsDir,
      content: 'new plugin source',
      backupDir,
      cleanupLegacyBackup: true,
    });

    assert.equal(result.filePath, filePath);
    assert.equal(typeof result.backupPath, 'string');
    assert.equal(path.dirname(result.backupPath), backupDir);
    assert.match(
      path.basename(result.backupPath),
      /^demo_\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.ts\.bak$/,
    );
    assert.equal(fs.readFileSync(result.backupPath, 'utf-8'), 'old plugin source');
    assert.equal(fs.readFileSync(filePath, 'utf-8'), 'new plugin source');

    assert.equal(result.removedLegacyBackupPath, legacyPath);
    assert.equal(fs.existsSync(legacyPath), false);
    assertNoTmpFiles(tmpDir);

    // cleanupLegacyBackup when no legacy backup exists is a no-op.
    const second = writePluginFile({
      pluginName: 'demo',
      pluginsDir,
      content: 'third source',
      backupDir,
      cleanupLegacyBackup: true,
    });
    assert.equal(second.removedLegacyBackupPath, undefined);
    assert.equal(fs.readFileSync(filePath, 'utf-8'), 'third source');
    assertNoTmpFiles(tmpDir);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('writePluginFile with backupSuffix ".ts" and default cleanup keeps legacy backup intact', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-tpm-write-ts-'));
  try {
    const pluginsDir = path.join(tmpDir, 'plugins');
    const backupDir = path.join(tmpDir, 'backups');
    fs.mkdirSync(pluginsDir, { recursive: true });
    fs.mkdirSync(backupDir, { recursive: true });

    const filePath = path.join(pluginsDir, 'upd.ts');
    const legacyPath = path.join(pluginsDir, 'upd.ts.backup');
    fs.writeFileSync(filePath, 'version 1', 'utf-8');
    fs.writeFileSync(legacyPath, 'legacy copy', 'utf-8');

    const result = writePluginFile({
      pluginName: 'upd',
      pluginsDir,
      content: 'version 2',
      backupSuffix: '.ts',
      backupDir,
    });

    assert.equal(result.filePath, filePath);
    assert.equal(typeof result.backupPath, 'string');
    assert.equal(path.dirname(result.backupPath), backupDir);
    assert.equal(result.backupPath.endsWith('.ts'), true);
    assert.equal(result.backupPath.endsWith('.ts.bak'), false);
    assert.match(
      path.basename(result.backupPath),
      /^upd_\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.ts$/,
    );
    assert.equal(fs.readFileSync(result.backupPath, 'utf-8'), 'version 1');
    assert.equal(fs.readFileSync(filePath, 'utf-8'), 'version 2');

    assert.equal(result.removedLegacyBackupPath, undefined);
    assert.equal(fs.readFileSync(legacyPath, 'utf-8'), 'legacy copy');
    assertNoTmpFiles(tmpDir);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
