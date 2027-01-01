'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '..');
const TSCONFIG_REGISTER = require.resolve('tsconfig-paths/register');
const ESBUILD_REGISTER = path.join(REPO_ROOT, 'scripts', 'esbuild-register.cjs');
const CONTROLLER_MOD = path.join(REPO_ROOT, 'src', 'utils', 'versionSwitchController.ts');

const installMod = require('../src/utils/versionSwitch/install.ts');
const controllerMod = require('../src/utils/versionSwitchController.ts');

const {
  collectBetterSqlite3Dirs,
  ensureNativeModulesCompatible,
  ensureNpmInstall,
} = installMod;
const { formatSessionConvertError } = controllerMod;

function withTempDir(prefix, fn) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return fn(tmp);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

test('formatSessionConvertError surfaces Fatal ABI mismatch inside first 199 chars and full detail < 1800', () => {
  const abiError = [
    '[session-convert] Fatal: Error: The module \'/root/telebox-next/node_modules/@mtcute/node/node_modules/better-sqlite3/build/Release/better_sqlite3.node\' was compiled against a different Node.js version using',
    'NODE_MODULE_VERSION 127. This version of Node.js requires',
    'NODE_MODULE_VERSION 137. Please try re-compiling or re-installing the module',
  ].join('\n');
  const stderr = [
    '\x1b[33m@mtcute/convert CommonJS bundles are deprecated\x1b[0m',
    'Learn more about switching to ESM: https://example.invalid/esm',
    '(node:4242) ExperimentalWarning: The ESM loader is experimental',
    '(node:4242) Warning: Some other warning',
    '',
    abiError,
  ].join('\n');

  const msg = formatSessionConvertError('teleproto', 'mtcute', {
    status: 1,
    signal: null,
    stderr,
    stdout: 'progress chatter\n',
  });

  const firstLine = msg.split('\n')[0];
  const first199 = msg.slice(0, 199);
  assert.ok(firstLine.startsWith('会话转换 teleproto→mtcute 失败: '), firstLine);
  assert.equal(firstLine.includes('\n'), false);
  assert.ok(first199.includes('NODE_MODULE_VERSION 127'), `127 missing in first 199 chars: ${first199}`);
  assert.ok(first199.includes('NODE_MODULE_VERSION 137'), `137 missing in first 199 chars: ${first199}`);
  assert.equal(firstLine.includes('CommonJS bundles are deprecated'), false);
  assert.equal(firstLine.includes('ExperimentalWarning'), false);
  assert.ok(msg.includes('\n原因: '), msg);
  assert.ok(msg.includes('controller.log'), msg);
  assert.ok(msg.length < 1800, `message too long: ${msg.length}`);
});

test('formatSessionConvertError handles signal, spawn error, stderr/stdout tail and bare status fallbacks', () => {
  const killed = formatSessionConvertError('mtcute', 'teleproto', {
    status: null,
    signal: 'SIGKILL',
    stderr: '@mtcute/x CommonJS bundles are deprecated\nconverting rows...\n',
  });
  assert.ok(killed.slice(0, 199).includes('signal SIGKILL'), killed);
  assert.ok(killed.includes('120s'), killed);
  assert.ok(killed.includes('converting rows...'), killed);
  assert.ok(killed.length < 1800);

  const otherSig = formatSessionConvertError('teleproto', 'mtcute', {
    status: null,
    signal: 'SIGTERM',
    stderr: '',
  });
  assert.ok(otherSig.includes('signal SIGTERM'), otherSig);

  const spawnErr = formatSessionConvertError('teleproto', 'mtcute', {
    status: null,
    signal: null,
    error: new Error('spawn ETIMEDOUT native convert timeout'),
    stderr: '',
  });
  assert.ok(spawnErr.slice(0, 199).includes('spawn ETIMEDOUT native convert timeout'), spawnErr);

  const stderrTail = formatSessionConvertError('teleproto', 'mtcute', {
    status: 1,
    signal: null,
    stderr: 'line one\nline two: specific converter failure\n',
    stdout: 'ignored because stderr exists',
  });
  assert.ok(stderrTail.slice(0, 199).includes('specific converter failure'), stderrTail);

  const stdoutTail = formatSessionConvertError('teleproto', 'mtcute', {
    status: 1,
    signal: null,
    stderr: '',
    stdout: 'converter failed on stdout marker\n',
  });
  assert.ok(stdoutTail.slice(0, 199).includes('converter failed on stdout marker'), stdoutTail);

  const bare = formatSessionConvertError('teleproto', 'mtcute', {
    status: 7,
    signal: null,
    stderr: '',
    stdout: '',
  });
  assert.ok(bare.includes('status 7'), bare);
});

test('formatSessionConvertError excludes stack frame lines from Fatal and fallback causes', () => {
  const msg = formatSessionConvertError('teleproto', 'mtcute', {
    status: 1,
    signal: null,
    stderr: [
      '[session-convert] Fatal: session database is locked',
      '    at parseTeleprotoSession (/x/y.ts:12:3)',
      '    at async runConvert (/x/z.ts:40:5)',
      '    at /x/main.ts:88:1',
    ].join('\n'),
  });
  const lines = msg.split('\n');
  const reasonLine = lines.find((l) => l.startsWith('原因: '));
  assert.ok(lines[0].includes('session database is locked'), lines[0]);
  assert.ok(reasonLine && reasonLine.includes('session database is locked'), String(reasonLine));
  assert.equal(lines[0].includes('at parseTeleprotoSession'), false, lines[0]);
  assert.equal(reasonLine.includes('at parseTeleprotoSession'), false, reasonLine);
  assert.equal(reasonLine.includes('/x/y.ts:12:3'), false, reasonLine);

  // Non-Fatal stderr containing only stack frames is filtered to empty,
  // so fallback uses stdout tail or bare status cleanly without stack noise.
  const fallbackStdout = formatSessionConvertError('teleproto', 'mtcute', {
    status: 2,
    signal: null,
    stderr: '  at foo (/a.ts:1:2)\n    at bar (/b.ts:3:4)\n',
    stdout: 'stdout diagnostic tail\n',
  });
  assert.ok(fallbackStdout.includes('stdout diagnostic tail'), fallbackStdout);
  assert.equal(fallbackStdout.includes('at foo'), false, fallbackStdout);

  const bareStatus = formatSessionConvertError('teleproto', 'mtcute', {
    status: 9,
    signal: null,
    stderr: '    at onlyStack (/c.ts:5:6)\n',
  });
  assert.ok(bareStatus.includes('status 9'), bareStatus);
  assert.equal(bareStatus.includes('onlyStack'), false, bareStatus);
});

test('ensureNativeModulesCompatible / ensureNpmInstall skip cleanly on dummy node_modules without better-sqlite3', (t) => {
  withTempDir('tb-native-noop-', (tmp) => {
    const repo = path.join(tmp, 'fake-repo');
    fs.mkdirSync(path.join(repo, 'node_modules', 'some-dep'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'package.json'), '{"name":"fake"}\n');

    const cp = require('node:child_process');
    const origSpawnSync = cp.spawnSync;
    const spawnMock = t.mock.method(cp, 'spawnSync', (...args) => {
      const cmd = String(args[0] || '');
      if (/\b(npm|git)\b/.test(cmd) || (Array.isArray(args[1]) && args[1].includes('rebuild'))) {
        throw new Error(`unexpected npm/git spawn: ${cmd} ${JSON.stringify(args[1])}`);
      }
      return origSpawnSync(...args);
    });

    assert.doesNotThrow(() => ensureNativeModulesCompatible(repo, 'fake'));
    assert.doesNotThrow(() => ensureNativeModulesCompatible(repo));
    assert.doesNotThrow(() => ensureNpmInstall(repo, 'fake'));
    assert.equal(spawnMock.mock.callCount(), 0, 'no probe or npm/git child spawned when better-sqlite3 is absent');
  });
});

test('collectBetterSqlite3Dirs finds root, @mtcute/node nested and other nested layouts deduplicated', () => {
  withTempDir('tb-native-dirs-', (tmp) => {
    const repo = path.join(tmp, 'repo');
    const rels = [
      'node_modules/better-sqlite3',
      'node_modules/@mtcute/node/node_modules/better-sqlite3',
      'node_modules/some-pkg/node_modules/better-sqlite3',
      'node_modules/@scope/pkg/node_modules/better-sqlite3',
    ];
    for (const rel of rels) {
      const dir = path.join(repo, rel);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"better-sqlite3","main":"index.js"}\n');
    }
    fs.mkdirSync(path.join(repo, 'node_modules', 'not-better'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'node_modules', 'not-better', 'package.json'), '{"name":"not-better"}\n');

    const found = collectBetterSqlite3Dirs(repo).map((d) => path.relative(repo, d)).sort();
    assert.deepEqual(found, [...rels].sort());
  });
});

test('runSessionConvert passes repo roots to child, forwards output and throws detailed error on failure', () => {
  withTempDir('tb-convert-e2e-', (tmp) => {
    const fakeTeleRoot = path.join(tmp, 'custom-teleproto');
    const mtcuteRoot = path.join(tmp, 'custom-mtcute');
    const fakeBin = path.join(tmp, 'fake-bin');
    const toolLog = path.join(tmp, 'tool-calls.log');
    fs.mkdirSync(fakeTeleRoot, { recursive: true });
    fs.mkdirSync(fakeBin, { recursive: true });

    for (const tool of ['git', 'npm', 'pm2']) {
      const p = path.join(fakeBin, tool);
      fs.writeFileSync(p, `#!/bin/sh\necho "${tool} $@" >> ${JSON.stringify(toolLog)}\nexit 1\n`);
      fs.chmodSync(p, 0o755);
    }

    fs.mkdirSync(path.join(mtcuteRoot, 'scripts'), { recursive: true });
    fs.symlinkSync(ESBUILD_REGISTER, path.join(mtcuteRoot, 'scripts', 'esbuild-register.cjs'));
    const scriptPath = path.join(mtcuteRoot, 'src', 'utils', 'versionSwitchSessionConvert.ts');
    fs.mkdirSync(path.dirname(scriptPath), { recursive: true });
    fs.writeFileSync(
      scriptPath,
      [
        "const fs = require('node:fs');",
        "console.error('CHILD_ERR_TELEPROTO=' + process.env.TELEBOX_TELEPROTO_ROOT);",
        "console.error('CHILD_ERR_MTCUTE=' + process.env.TELEBOX_MTCUTE_ROOT);",
        "console.log('CHILD_OUT_MARKER_OK');",
        "console.error('[session-convert] Fatal: fake native failure NODE_MODULE_VERSION 127');",
        "process.exit(1);",
        '',
      ].join('\n'),
    );

    const resultFile = path.join(tmp, 'harness-result.json');
    const harnessPath = path.join(tmp, 'harness.cjs');
    fs.writeFileSync(
      harnessPath,
      [
        "const fs = require('node:fs');",
        `const controller = require(${JSON.stringify(CONTROLLER_MOD)});`,
        'const repoRoots = { teleproto: process.env.FAKE_TELE_ROOT, mtcute: process.env.FAKE_MTCUTE_ROOT };',
        'let errMsg = null;',
        'try { controller.runSessionConvert(repoRoots, "teleproto", "mtcute"); }',
        'catch (err) { errMsg = err && err.message ? err.message : String(err); }',
        `fs.writeFileSync(${JSON.stringify(resultFile)}, JSON.stringify({ errMsg }));`,
        '',
      ].join('\n'),
    );

    const r = spawnSync(
      process.execPath,
      ['-r', TSCONFIG_REGISTER, '-r', ESBUILD_REGISTER, harnessPath],
      {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        timeout: 60_000,
        env: {
          ...process.env,
          HOME: path.join(tmp, 'home'),
          XDG_CACHE_HOME: path.join(tmp, 'xdg'),
          TMPDIR: tmp,
          PATH: `${fakeBin}${path.delimiter}${process.env.PATH || '/usr/bin:/bin'}`,
          NODE_OPTIONS: '',
          FAKE_TELE_ROOT: fakeTeleRoot,
          FAKE_MTCUTE_ROOT: mtcuteRoot,
        },
      },
    );

    assert.equal(r.status, 0, `harness failed: ${r.stderr}`);
    const parsed = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
    assert.ok(parsed.errMsg, 'runSessionConvert must throw on converter exit 1');
    assert.ok(parsed.errMsg.includes('fake native failure'), parsed.errMsg);
    assert.ok(!parsed.errMsg.startsWith('Session convert teleproto→mtcute failed: status 1'), parsed.errMsg);

    assert.ok(r.stderr.includes(`CHILD_ERR_TELEPROTO=${fakeTeleRoot}`), `missing teleproto root in forwarded stderr: ${r.stderr}`);
    assert.ok(r.stderr.includes(`CHILD_ERR_MTCUTE=${mtcuteRoot}`), `missing mtcute root in forwarded stderr: ${r.stderr}`);
    assert.ok(r.stderr.includes('fake native failure'), 'converter stderr forwarded to controller stderr');
    assert.ok(r.stdout.includes('CHILD_OUT_MARKER_OK'), `converter stdout forwarded to controller stdout: ${r.stdout}`);
    assert.equal(fs.existsSync(toolLog) ? fs.readFileSync(toolLog, 'utf8') : '', '', 'no git/npm/pm2 tools invoked');

    // Success path: converter exits 0 -> runSessionConvert returns without throwing.
    fs.writeFileSync(scriptPath, "console.log('CONVERT_OK');\n");
    fs.writeFileSync(
      harnessPath,
      [
        `const controller = require(${JSON.stringify(CONTROLLER_MOD)});`,
        'const repoRoots = { teleproto: process.env.FAKE_TELE_ROOT, mtcute: process.env.FAKE_MTCUTE_ROOT };',
        'controller.runSessionConvert(repoRoots, "teleproto", "mtcute");',
        '',
      ].join('\n'),
    );
    const r2 = spawnSync(
      process.execPath,
      ['-r', TSCONFIG_REGISTER, '-r', ESBUILD_REGISTER, harnessPath],
      {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        timeout: 60_000,
        env: {
          ...process.env,
          HOME: path.join(tmp, 'home'),
          XDG_CACHE_HOME: path.join(tmp, 'xdg'),
          TMPDIR: tmp,
          NODE_OPTIONS: '',
          FAKE_TELE_ROOT: fakeTeleRoot,
          FAKE_MTCUTE_ROOT: mtcuteRoot,
        },
      },
    );
    assert.equal(r2.status, 0, `success path harness failed: ${r2.stderr}`);
    assert.ok(r2.stdout.includes('CONVERT_OK'), r2.stdout);
  });
});
