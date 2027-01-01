'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '..');
const BARREL_TS = path.join(REPO_ROOT, 'src', 'utils', 'versionSwitchPaths.ts');
const PATHS_TS = path.join(REPO_ROOT, 'src', 'utils', 'versionSwitch', 'paths.ts');
const LAYOUT_TS = path.join(REPO_ROOT, 'src', 'utils', 'versionSwitch', 'layout.ts');
const REPO_TS = path.join(REPO_ROOT, 'src', 'utils', 'versionSwitch', 'repo.ts');
const PROCESS_TS = path.join(REPO_ROOT, 'src', 'utils', 'versionSwitch', 'process.ts');

const barrel = require('../src/utils/versionSwitchPaths.ts');
const pathsMod = require('../src/utils/versionSwitch/paths.ts');
const layoutMod = require('../src/utils/versionSwitch/layout.ts');
const repoMod = require('../src/utils/versionSwitch/repo.ts');
const processMod = require('../src/utils/versionSwitch/process.ts');

const {
  PEER_DIR_NAME,
  PM2_PROCESS_NAMES,
  detectEdition,
  hasUsableNodeModules,
  isRunnableRepo,
  pm2StartEdition,
  spawnTsxSync,
  spawnTsxDetached,
} = barrel;

function withTempDir(prefix, fn) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return fn(tmpRoot);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

/**
 * Build a minimal fake TeleBox checkout for edition/path detection.
 * nodeModules: 'none' | 'gitkeep' | 'dotfiles' | 'file' | 'broken-symlink' | 'pkg' | 'file-nm'
 */
function makeRepo(dir, { deps, devDeps, runTsx = true, nodeModules = 'none' } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  if (deps !== null) {
    const pkg = { name: path.basename(dir), version: '1.0.0' };
    if (deps) pkg.dependencies = deps;
    if (devDeps) pkg.devDependencies = devDeps;
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(pkg, null, 2));
  }
  if (runTsx) {
    fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'scripts', 'run-tsx.cjs'), "'use strict';\n");
  }
  if (nodeModules === 'gitkeep') {
    fs.mkdirSync(path.join(dir, 'node_modules'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'node_modules', '.gitkeep'), '');
  } else if (nodeModules === 'dotfiles') {
    fs.mkdirSync(path.join(dir, 'node_modules', '.hidden-dir'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'node_modules', '.package-lock.json'), '{}');
  } else if (nodeModules === 'file') {
    fs.mkdirSync(path.join(dir, 'node_modules'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'node_modules', 'not-a-dir'), '');
  } else if (nodeModules === 'file-nm') {
    fs.writeFileSync(path.join(dir, 'node_modules'), 'plain file');
  } else if (nodeModules === 'broken-symlink') {
    fs.mkdirSync(path.join(dir, 'node_modules'), { recursive: true });
    fs.symlinkSync(path.join(dir, 'does-not-exist'), path.join(dir, 'node_modules', 'dangling'));
  } else if (nodeModules === 'pkg') {
    fs.mkdirSync(path.join(dir, 'node_modules', 'some-dep'), { recursive: true });
  }
  return dir;
}

function makeTeleprotoRepo(dir, opts = {}) {
  return makeRepo(dir, { deps: { teleproto: '^1.0.0' }, ...opts });
}

function makeMtcuteRepo(dir, opts = {}) {
  return makeRepo(dir, { deps: { '@mtcute/core': '^1.0.0' }, ...opts });
}

/**
 * Run a snippet in a fresh Node process with HOME, cwd and PATH isolated to tmpRoot.
 * A fake `pm2` exiting 1 and the absence of `git`/`npm` on PATH guarantee no real PM2,
 * clone or install is ever invoked. Results are passed back via a JSON result file.
 */
function runIsolated(tmpRoot, { cwd, home, env = {}, code }) {
  const fakeBin = path.join(tmpRoot, 'fake-bin');
  fs.mkdirSync(fakeBin, { recursive: true });
  const fakePm2 = path.join(fakeBin, 'pm2');
  fs.writeFileSync(fakePm2, '#!/bin/sh\nexit 1\n');
  fs.chmodSync(fakePm2, 0o755);

  const resultFile = path.join(tmpRoot, `result-${process.pid}-${Math.random().toString(36).slice(2)}.json`);
  const childFile = path.join(tmpRoot, `child-${path.basename(resultFile)}.cjs`);

  const prelude = `
    'use strict';
    const fs = require('node:fs');
    const path = require('node:path');
    const assert = require('node:assert/strict');
    const barrel = require(${JSON.stringify(BARREL_TS)});
    const pathsMod = require(${JSON.stringify(PATHS_TS)});
    const layoutMod = require(${JSON.stringify(LAYOUT_TS)});
    const repoMod = require(${JSON.stringify(REPO_TS)});
    const processMod = require(${JSON.stringify(PROCESS_TS)});
    const writeResult = (value) => fs.writeFileSync(process.env.RESULT_FILE, JSON.stringify(value));
  `;
  fs.writeFileSync(childFile, prelude + '\n' + code + '\n');

  const childEnv = {
    ...process.env,
    HOME: home,
    XDG_CACHE_HOME: path.join(tmpRoot, 'xdg-cache'),
    TS_NODE_PROJECT: path.join(REPO_ROOT, 'tsconfig.json'),
    NODE_OPTIONS: '',
    PATH: fakeBin,
    RESULT_FILE: resultFile,
  };
  for (const key of [
    'TELEBOX_TELEPROTO_ROOT',
    'TELEBOX_MTCUTE_ROOT',
    'TELEBOX_TELEPROTO_PLUGINS',
    'TELEBOX_MTCUTE_PLUGINS',
  ]) {
    delete childEnv[key];
  }
  Object.assign(childEnv, env);

  try {
    const r = spawnSync(
      process.execPath,
      [
        '-r',
        require.resolve('tsconfig-paths/register', { paths: [REPO_ROOT] }),
        '-r',
        path.join(REPO_ROOT, 'scripts', 'esbuild-register.cjs'),
        childFile,
      ],
      { cwd, env: childEnv, encoding: 'utf8', timeout: 60_000 },
    );
    assert.equal(
      r.status,
      0,
      `isolated child failed (status=${r.status}, signal=${r.signal}):\nstderr:\n${r.stderr}\nstdout:\n${r.stdout}`,
    );
    assert.ok(fs.existsSync(resultFile), 'child must write result JSON');
    return JSON.parse(fs.readFileSync(resultFile, 'utf8'));
  } finally {
    fs.rmSync(childFile, { force: true });
    fs.rmSync(resultFile, { force: true });
  }
}

// ---------------------------------------------------------------------------
// Barrel identity + constants
// ---------------------------------------------------------------------------

test('barrel re-exports the exact same function/constant references from the new modules', () => {
  assert.equal(barrel.PEER_DIR_NAME, pathsMod.PEER_DIR_NAME);
  assert.equal(barrel.detectEdition, pathsMod.detectEdition);
  assert.equal(barrel.hasUsableNodeModules, pathsMod.hasUsableNodeModules);
  assert.equal(barrel.isRunnableRepo, pathsMod.isRunnableRepo);
  assert.equal(barrel.findCurrentInstallRoot, pathsMod.findCurrentInstallRoot);
  assert.equal(barrel.resolveRuntimeHome, pathsMod.resolveRuntimeHome);

  assert.equal(barrel.completePendingNest, layoutMod.completePendingNest);
  assert.equal(barrel.convertNestedToFlat, layoutMod.convertNestedToFlat);
  assert.equal(barrel.ensureNestedLayout, layoutMod.ensureNestedLayout);

  assert.equal(barrel.resolveRepoRoot, repoMod.resolveRepoRoot);
  assert.equal(barrel.prepareEdition, repoMod.prepareEdition);
  assert.equal(barrel.resolveRepoRoots, repoMod.resolveRepoRoots);
  assert.equal(barrel.resolvePluginIndexPath, repoMod.resolvePluginIndexPath);

  assert.equal(barrel.spawnTsxSync, processMod.spawnTsxSync);
  assert.equal(barrel.spawnTsxDetached, processMod.spawnTsxDetached);
  assert.equal(barrel.pm2StartEdition, processMod.pm2StartEdition);
  assert.equal(barrel.PM2_PROCESS_NAMES, processMod.PM2_PROCESS_NAMES);

  assert.equal('nestedCandidates' in barrel, false, 'internal helper not exposed on public barrel');
  assert.equal('isValidRepo' in barrel, false, 'internal helper not exposed on public barrel');
  assert.equal('loadPathCache' in barrel, false, 'internal helper not exposed on public barrel');
});

test('PEER_DIR_NAME and PM2_PROCESS_NAMES keep canonical mapping values', () => {
  assert.deepEqual({ ...PEER_DIR_NAME }, { teleproto: 'telebox-classic', mtcute: 'telebox-next' });
  assert.deepEqual({ ...PM2_PROCESS_NAMES }, { teleproto: 'telebox', mtcute: 'telebox-next' });
});

// ---------------------------------------------------------------------------
// Edition detection & node_modules checks
// ---------------------------------------------------------------------------

test('detectEdition checks package.json deps, run-tsx.cjs and mtcute precedence', () => {
  withTempDir('tb-vsp-detect-', (tmp) => {
    assert.equal(detectEdition(path.join(tmp, 'missing')), null);

    const noPkg = path.join(tmp, 'no-pkg');
    fs.mkdirSync(path.join(noPkg, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(noPkg, 'scripts', 'run-tsx.cjs'), '');
    assert.equal(detectEdition(noPkg), null, 'package.json missing -> null');

    const noCli = makeTeleprotoRepo(path.join(tmp, 'no-cli'), { runTsx: false });
    assert.equal(detectEdition(noCli), null, 'scripts/run-tsx.cjs missing -> null');

    assert.equal(detectEdition(makeTeleprotoRepo(path.join(tmp, 'tele'))), 'teleproto');
    assert.equal(
      detectEdition(makeRepo(path.join(tmp, 'tele-dev'), { devDeps: { teleproto: '1.0.0' } })),
      'teleproto',
      'devDependencies are merged by packageDeps',
    );
    assert.equal(
      detectEdition(makeRepo(path.join(tmp, 'mtc-core'), { deps: { '@mtcute/core': '1.0.0' } })),
      'mtcute',
    );
    assert.equal(
      detectEdition(makeRepo(path.join(tmp, 'mtc-node'), { deps: { '@mtcute/node': '1.0.0' } })),
      'mtcute',
    );
    assert.equal(
      detectEdition(
        makeRepo(path.join(tmp, 'both'), { deps: { teleproto: '1.0.0', '@mtcute/core': '1.0.0' } }),
      ),
      'mtcute',
      'existing precedence rule: mtcute wins when both are present',
    );
    assert.equal(
      detectEdition(makeRepo(path.join(tmp, 'other'), { deps: { lowdb: '^8.0.0' } })),
      null,
    );

    const malformed = makeRepo(path.join(tmp, 'malformed'), { deps: null });
    fs.writeFileSync(path.join(malformed, 'package.json'), '{ broken json');
    assert.equal(detectEdition(malformed), null, 'invalid JSON is caught and treated as no deps');

    // Plain regular file where a directory is expected -> null (existsSync passes on file/package.json only if dir)
    const plainFile = path.join(tmp, 'plain-file');
    fs.writeFileSync(plainFile, 'not a dir');
    assert.equal(detectEdition(plainFile), null);
  });
});

test('hasUsableNodeModules ignores placeholders, dotfiles, files and dangling symlinks', () => {
  withTempDir('tb-vsp-nm-', (tmp) => {
    assert.equal(hasUsableNodeModules(path.join(tmp, 'absent')), false);
    assert.equal(hasUsableNodeModules(makeTeleprotoRepo(path.join(tmp, 'nm-none'), { nodeModules: 'none' })), false);
    assert.equal(hasUsableNodeModules(makeTeleprotoRepo(path.join(tmp, 'nm-gitkeep'), { nodeModules: 'gitkeep' })), false);
    assert.equal(hasUsableNodeModules(makeTeleprotoRepo(path.join(tmp, 'nm-dot'), { nodeModules: 'dotfiles' })), false);
    assert.equal(hasUsableNodeModules(makeTeleprotoRepo(path.join(tmp, 'nm-file'), { nodeModules: 'file' })), false);
    assert.equal(hasUsableNodeModules(makeTeleprotoRepo(path.join(tmp, 'nm-filenm'), { nodeModules: 'file-nm' })), false);
    assert.equal(
      hasUsableNodeModules(makeTeleprotoRepo(path.join(tmp, 'nm-link'), { nodeModules: 'broken-symlink' })),
      false,
      'statSync on dangling symlink throws inside try/catch and is filtered out',
    );
    assert.equal(hasUsableNodeModules(makeTeleprotoRepo(path.join(tmp, 'nm-pkg'), { nodeModules: 'pkg' })), true);
  });
});

test('isRunnableRepo requires both matching edition repo and usable node_modules', () => {
  withTempDir('tb-vsp-runnable-', (tmp) => {
    const repo = makeTeleprotoRepo(path.join(tmp, 'telebox'), { nodeModules: 'pkg' });
    assert.equal(isRunnableRepo(repo, 'teleproto'), true);
    assert.equal(isRunnableRepo(repo, 'mtcute'), false, 'wrong edition');

    const depsMissing = makeTeleprotoRepo(path.join(tmp, 'telebox-no-nm'), { nodeModules: 'gitkeep' });
    assert.equal(isRunnableRepo(depsMissing, 'teleproto'), false);
    assert.equal(isRunnableRepo(path.join(tmp, 'nonexistent'), 'teleproto'), false);
  });
});

// ---------------------------------------------------------------------------
// Internal nested path helpers (module-internal API, not on barrel)
// ---------------------------------------------------------------------------

test('nestedCandidates deduplicates legacy names and findNestedEdition prefers canonical order', () => {
  withTempDir('tb-vsp-nested-', (tmp) => {
    const home = path.join(tmp, 'home');
    assert.deepEqual(pathsMod.nestedCandidates(home, 'teleproto'), [
      path.join(home, 'telebox-classic'),
      path.join(home, 'telebox-teleproto'),
    ]);
    assert.deepEqual(pathsMod.nestedCandidates(home, 'mtcute'), [
      path.join(home, 'telebox-next'),
      path.join(home, 'telebox-mtcute'),
      path.join(home, 'telebox_mtcute'),
      path.join(home, 'TeleBox_M'),
    ]);

    assert.equal(pathsMod.findNestedEdition(home, 'teleproto'), null);

    const legacy = makeTeleprotoRepo(path.join(home, 'telebox-teleproto'));
    assert.equal(pathsMod.findNestedEdition(home, 'teleproto'), legacy, 'legacy folder name accepted');
    assert.equal(pathsMod.findNestedEdition(home, 'mtcute'), null, 'wrong edition in legacy dir ignored');

    const canonical = makeTeleprotoRepo(path.join(home, 'telebox-classic'));
    assert.equal(
      pathsMod.findNestedEdition(home, 'teleproto'),
      canonical,
      'canonical PEER_DIR_NAME candidate is checked before legacy names',
    );

    const legacyMtcute = makeMtcuteRepo(path.join(home, 'TeleBox_M'));
    assert.equal(pathsMod.findNestedEdition(home, 'mtcute'), legacyMtcute);
  });
});

// ---------------------------------------------------------------------------
// PM2 start options & NODE_OPTIONS sanitization (mocked callbacks, no real PM2)
// ---------------------------------------------------------------------------

test('pm2StartEdition builds start args, sanitizes NODE_OPTIONS and restores env in finally', () => {
  withTempDir('tb-vsp-pm2-', (tmp) => {
    const teleRepo = makeTeleprotoRepo(path.join(tmp, 'telebox'), { nodeModules: 'pkg' });
    const mtcuteRepo = makeMtcuteRepo(path.join(tmp, 'telebox-next'), { nodeModules: 'pkg' });

    const savedNodeOptions = process.env.NODE_OPTIONS;
    try {
      process.env.NODE_OPTIONS = '--max-old-space-size=1024 --max-semi-space-size=128 --localstorage-file=/tmp/x --trace-warnings';
      const calls = [];
      let nodeOptionsDuringStart;
      pm2StartEdition(
        'teleproto',
        teleRepo,
        (args, label) => {
          calls.push({ args, label, nodeOptions: process.env.NODE_OPTIONS });
          if (args[0] === 'start') nodeOptionsDuringStart = process.env.NODE_OPTIONS;
        },
        (name) => (name === 'telebox' ? { pid: 4242 } : null),
      );

      assert.equal(calls.length, 2);
      assert.deepEqual(calls[0].args, ['delete', 'telebox']);
      assert.equal(calls[0].label, 'delete stale telebox');

      const startArgs = calls[1].args;
      assert.deepEqual(startArgs.slice(0, 7), ['start', 'bash', '--name', 'telebox', '--cwd', teleRepo, '--time']);
      const memIdx = startArgs.indexOf('--max-memory-restart');
      assert.ok(memIdx > 0);
      assert.equal(startArgs[memIdx + 1], '512M');
      const expectedCmd = 'exec \'' + process.execPath.replace(/'/g, "'\\''") + '\' scripts/run-tsx.cjs ./src/index.ts';
      assert.deepEqual(startArgs.slice(-5), ['--restart-delay', '5000', '--', '-lc', expectedCmd]);
      assert.equal(expectedCmd.includes('exec node '), false);
      assert.equal(nodeOptionsDuringStart, '--trace-warnings', 'V8 heap and localstorage flags stripped for PM2');
      assert.equal(
        process.env.NODE_OPTIONS,
        '--max-old-space-size=1024 --max-semi-space-size=128 --localstorage-file=/tmp/x --trace-warnings',
        'original NODE_OPTIONS restored',
      );

      // mtcute: no stale process, fresh NODE_OPTIONS -> deleted during call, stays undefined after
      delete process.env.NODE_OPTIONS;
      const mtcCalls = [];
      pm2StartEdition(
        'mtcute',
        mtcuteRepo,
        (args) => mtcCalls.push({ args, nodeOptions: process.env.NODE_OPTIONS }),
        () => null,
      );
      assert.equal(mtcCalls.length, 1);
      assert.equal(mtcCalls[0].args[3], 'telebox-next');
      assert.equal(mtcCalls[0].args[mtcCalls[0].args.indexOf('--max-memory-restart') + 1], '768M');
      assert.equal(mtcCalls[0].nodeOptions, undefined);
      assert.equal(process.env.NODE_OPTIONS, undefined);

      // Only heap flags present -> removed completely during call, restored afterwards
      process.env.NODE_OPTIONS = '--max-old-space-size=512 --max-semi-space-size=32';
      let seenInCall = 'unset';
      pm2StartEdition(
        'teleproto',
        teleRepo,
        (_args, label) => {
          seenInCall = label.startsWith('start') ? process.env.NODE_OPTIONS : seenInCall;
        },
        () => null,
      );
      assert.equal(seenInCall, undefined);
      assert.equal(process.env.NODE_OPTIONS, '--max-old-space-size=512 --max-semi-space-size=32');

      // Unready repo throws before any PM2 call
      const unready = makeTeleprotoRepo(path.join(tmp, 'unready'), { nodeModules: 'gitkeep' });
      const beforeCalls = mtcCalls.length;
      assert.throws(
        () => pm2StartEdition('teleproto', unready, (...a) => mtcCalls.push(a), () => null),
        (err) => err instanceof Error && err.message === `PM2 start: 仓库未就绪（缺依赖） ${unready} (teleproto)`,
      );
      assert.equal(mtcCalls.length, beforeCalls, 'runPm2 never invoked for unready repo');
      assert.equal(process.env.NODE_OPTIONS, '--max-old-space-size=512 --max-semi-space-size=32');
    } finally {
      if (savedNodeOptions === undefined) delete process.env.NODE_OPTIONS;
      else process.env.NODE_OPTIONS = savedNodeOptions;
    }
  });
});

// ---------------------------------------------------------------------------
// spawnTsxSync / spawnTsxDetached validation and spawn command construction
// ---------------------------------------------------------------------------

test('spawnTsxSync runs scripts directly via node esbuild-register with resolved script path and cwd', () => {
  withTempDir('tb-vsp-spawn-', (tmp) => {
    const repo = makeTeleprotoRepo(path.join(tmp, 'repo'));
    const esbuildReg = path.join(repo, 'scripts', 'esbuild-register.cjs');
    fs.writeFileSync(esbuildReg, "'use strict';\n");
    const scriptRel = path.join('scripts', 'task.cjs');
    const scriptAbs = path.join(repo, scriptRel);
    fs.writeFileSync(
      scriptAbs,
      "require('node:fs').writeFileSync(__filename + '.executed', JSON.stringify({ argv: process.argv, cwd: process.cwd() }));\n",
    );

    const directArgs = processMod.buildDirectNodeArgs(repo, scriptAbs);
    assert.equal(directArgs.includes(esbuildReg), true);
    assert.equal(directArgs[directArgs.length - 1], scriptAbs);
    assert.ok(!directArgs.includes(path.join(repo, 'scripts', 'run-tsx.cjs')));
    assert.equal('buildDirectNodeArgs' in barrel, false, 'helper not exported on public barrel');

    const childEnv = { ...process.env, NODE_OPTIONS: '' };
    const r1 = spawnTsxSync(repo, scriptRel, { stdio: 'pipe', env: childEnv });
    assert.equal(r1.status, 0, r1.stderr && r1.stderr.toString());
    const rec1 = JSON.parse(fs.readFileSync(scriptAbs + '.executed', 'utf8'));
    assert.equal(rec1.argv[1], scriptAbs);
    assert.equal(fs.realpathSync(rec1.cwd), fs.realpathSync(repo), 'cwd defaults to repoRoot');

    const absOutside = path.join(tmp, 'outside.cjs');
    fs.writeFileSync(
      absOutside,
      "require('node:fs').writeFileSync(__filename + '.executed', JSON.stringify({ argv: process.argv, cwd: process.cwd() }));\n",
    );
    const workCwd = path.join(tmp, 'cwd-override');
    fs.mkdirSync(workCwd);
    const r2 = spawnTsxSync(repo, absOutside, { cwd: workCwd, stdio: 'pipe', env: childEnv });
    assert.equal(r2.status, 0);
    const rec2 = JSON.parse(fs.readFileSync(absOutside + '.executed', 'utf8'));
    assert.equal(rec2.argv[1], absOutside, 'absolute script path is not re-joined to repoRoot');
    assert.equal(fs.realpathSync(rec2.cwd), fs.realpathSync(workCwd), 'explicit options.cwd honoured');

    assert.throws(
      () => spawnTsxSync(repo, 'scripts/missing.cjs', { stdio: 'pipe' }),
      (err) => err.message === `脚本不存在: ${path.join(repo, 'scripts/missing.cjs')}`,
    );

    const emptyDir = path.join(tmp, 'no-cli');
    fs.mkdirSync(emptyDir);
    assert.throws(
      () => spawnTsxSync(emptyDir, 'anything.cjs', { stdio: 'pipe' }),
      (err) =>
        err.message ===
        `缺少 ${path.join(emptyDir, 'scripts', 'esbuild-register.cjs')}（不要依赖 PATH 中的 npx）`,
    );

    // spawnTsxDetached validates synchronously before spawning — safe to assert without launching anything.
    assert.throws(() => spawnTsxDetached(emptyDir, 'anything.cjs'), /esbuild-register\.cjs/);
    assert.throws(() => spawnTsxDetached(emptyDir, 'anything.cjs'), /不要依赖 PATH 中的 npx/);
    assert.throws(() => spawnTsxDetached(repo, 'scripts/missing.cjs'), /脚本不存在:/);
  });
});

// ---------------------------------------------------------------------------
// Cache / HOME / cwd dependent functions — always in isolated child processes
// ---------------------------------------------------------------------------

test('resolvePluginIndexPath honours env overrides, validates plugins.json, caches and scans plugin-repos', () => {
  withTempDir('tb-vsp-plugins-', (tmp) => {
    const homeDir = path.join(tmp, 'home');
    fs.mkdirSync(homeDir);
    const workDir = makeTeleprotoRepo(path.join(tmp, 'work', 'telebox'));
    const idxDir = path.join(tmp, 'index');
    fs.mkdirSync(idxDir);

    const tpJson = path.join(idxDir, 'plugins.json');
    fs.writeFileSync(tpJson, JSON.stringify({ entries: [{ name: 'demo' }] }));

    const badName = path.join(idxDir, 'other.json');
    fs.writeFileSync(badName, '{}');

    const arrDir = path.join(tmp, 'arr');
    fs.mkdirSync(arrDir);
    const arrJson = path.join(arrDir, 'plugins.json');
    fs.writeFileSync(arrJson, '[]');

    const out = runIsolated(tmp, {
      cwd: workDir,
      home: homeDir,
      code: `
        const errMsg = (fn) => { try { fn(); return null; } catch (e) { return e.message; } };
        process.env.TELEBOX_TELEPROTO_PLUGINS = ${JSON.stringify(tpJson)};
        const fromEnv = barrel.resolvePluginIndexPath('teleproto');
        delete process.env.TELEBOX_TELEPROTO_PLUGINS;
        const fromCache = repoMod.resolvePluginIndexPath('teleproto');

        process.env.TELEBOX_MTCUTE_PLUGINS = ${JSON.stringify(badName)};
        const wrongNameErr = errMsg(() => barrel.resolvePluginIndexPath('mtcute'));
        process.env.TELEBOX_MTCUTE_PLUGINS = ${JSON.stringify(arrJson)};
        const arrayErr = errMsg(() => barrel.resolvePluginIndexPath('mtcute'));
        delete process.env.TELEBOX_MTCUTE_PLUGINS;

        // Nothing cached or on disk yet for mtcute -> returns null without throwing.
        const mtcuteMissing = barrel.resolvePluginIndexPath('mtcute');

        // PLUGIN_REPOS_DIR = <DEFAULT_SWITCH_HOME>/plugin-repos (derived from HOME at module load).
        const repoIdx = path.join(${JSON.stringify(homeDir)}, '.telebox-switch', 'plugin-repos', 'TeleBox-Next-Plugins', 'plugins.json');
        fs.mkdirSync(path.dirname(repoIdx), { recursive: true });
        fs.writeFileSync(repoIdx, '{}');
        const fromPluginReposDir = barrel.resolvePluginIndexPath('mtcute');

        const cacheFile = path.join(${JSON.stringify(homeDir)}, '.telebox-switch', 'paths.json');
        const cacheOnDisk = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
        writeResult({ fromEnv, fromCache, wrongNameErr, arrayErr, mtcuteMissing, fromPluginReposDir, cacheOnDisk });
      `,
    });

    assert.equal(out.fromEnv, tpJson);
    assert.equal(out.fromCache, tpJson, 'cached teleprotoPlugins path is reused after env removed');
    assert.equal(
      out.wrongNameErr,
      `TELEBOX_MTCUTE_PLUGINS=${badName} 不是有效的 plugins.json`,
    );
    assert.equal(out.arrayErr, `TELEBOX_MTCUTE_PLUGINS=${arrJson} 不是有效的 plugins.json`);
    assert.equal(out.mtcuteMissing, null, 'missing plugin index returns null (TPM manages plugins)');
    assert.equal(
      out.fromPluginReposDir,
      path.join(homeDir, '.telebox-switch', 'plugin-repos', 'TeleBox-Next-Plugins', 'plugins.json'),
    );
    assert.equal(out.cacheOnDisk.teleprotoPlugins, tpJson);
    assert.equal(out.cacheOnDisk.mtcutePlugins, out.fromPluginReposDir);
    assert.equal(out.cacheOnDisk.runtimeHome, path.dirname(workDir));
    assert.ok(!out.cacheOnDisk.pendingNest, 'no pendingNest leaked into cache');
  });
});

test('resolveRepoRoot/resolveRepoRoots/resolveRuntimeHome/prepareEdition work on flat tmp layout and env roots', () => {
  withTempDir('tb-vsp-flat-', (tmp) => {
    const homeDir = path.join(tmp, 'home');
    fs.mkdirSync(homeDir);
    const flatParent = path.join(tmp, 'flat');
    const teleRoot = makeTeleprotoRepo(path.join(flatParent, 'telebox'), { nodeModules: 'pkg' });
    const mtcuteRoot = makeMtcuteRepo(path.join(flatParent, 'telebox-next'), { nodeModules: 'pkg' });

    const out = runIsolated(tmp, {
      cwd: teleRoot,
      home: homeDir,
      code: `
        const errMsg = (fn) => { try { fn(); return null; } catch (e) { return e.message; } };
        const home1 = barrel.resolveRuntimeHome();
        const roots = barrel.resolveRepoRoots({ prepareMissing: false });
        const tpRoot = repoMod.resolveRepoRoot('teleproto');
        const mtRoot = barrel.resolveRepoRoot('mtcute');
        const preparedMt = barrel.prepareEdition('mtcute'); // runnable -> no npm install

        const wrongEditionEnv = ${JSON.stringify(teleRoot)};
        process.env.TELEBOX_MTCUTE_ROOT = wrongEditionEnv;
        const wrongEditionErr = errMsg(() => repoMod.resolveRepoRoot('mtcute'));

        process.env.TELEBOX_MTCUTE_ROOT = ${JSON.stringify(mtcuteRoot)};
        const fromEnvPrepared = barrel.resolveRepoRoot('mtcute', { prepare: true }); // node_modules usable -> no npm spawn
        delete process.env.TELEBOX_MTCUTE_ROOT;

        const cacheOnDisk = JSON.parse(
          fs.readFileSync(path.join(${JSON.stringify(homeDir)}, '.telebox-switch', 'paths.json'), 'utf8'),
        );
        writeResult({ home1, roots, tpRoot, mtRoot, preparedMt, wrongEditionErr, fromEnvPrepared, cacheOnDisk });
      `,
    });

    assert.equal(out.home1, flatParent);
    assert.deepEqual(out.roots, { teleproto: teleRoot, mtcute: mtcuteRoot });
    assert.equal(out.tpRoot, teleRoot);
    assert.equal(out.mtRoot, mtcuteRoot);
    assert.equal(out.preparedMt, mtcuteRoot);
    assert.equal(
      out.wrongEditionErr,
      `TELEBOX_MTCUTE_ROOT=${teleRoot} 不是有效的 mtcute 仓库`,
    );
    assert.equal(out.fromEnvPrepared, mtcuteRoot);
    assert.equal(out.cacheOnDisk.runtimeHome, flatParent);
    assert.equal(out.cacheOnDisk.teleproto, teleRoot);
    assert.equal(out.cacheOnDisk.mtcute, mtcuteRoot);
  });
});

test('resolveRuntimeHome and findCurrentInstallRoot handle nested cwd and fallback install root', () => {
  withTempDir('tb-vsp-home-', (tmp) => {
    const homeDir = path.join(tmp, 'home');
    const emptyCwd = path.join(tmp, 'empty-cwd');
    fs.mkdirSync(homeDir);
    fs.mkdirSync(emptyCwd);

    const nestedRoot = path.join(tmp, 'nest-root');
    const nestedTele = makeTeleprotoRepo(path.join(nestedRoot, 'telebox-classic'));

    const out = runIsolated(tmp, {
      cwd: emptyCwd,
      home: homeDir,
      code: `
        const fromFallback = barrel.findCurrentInstallRoot();
        process.chdir(${JSON.stringify(nestedTele)});
        const fromCwd = barrel.findCurrentInstallRoot();
        const home = barrel.resolveRuntimeHome();
        const cacheOnDisk = JSON.parse(
          fs.readFileSync(path.join(${JSON.stringify(homeDir)}, '.telebox-switch', 'paths.json'), 'utf8'),
        );
        writeResult({ fromFallback, fromCwd, home, cacheRuntimeHome: cacheOnDisk.runtimeHome });
      `,
    });

    assert.equal(out.fromFallback, REPO_ROOT, '__dirname fallback finds real repo root from src/utils/versionSwitch');
    assert.equal(out.fromCwd, nestedTele);
    assert.equal(out.home, nestedRoot, 'nested install subdir resolves to its parent runtime home');
    assert.equal(out.cacheRuntimeHome, nestedRoot);
  });
});

test('convertNestedToFlat moves nested editions to sibling flat dirs and updates path cache', () => {
  withTempDir('tb-vsp-conv-', (tmp) => {
    const homeDir = path.join(tmp, 'home');
    fs.mkdirSync(homeDir);
    const base = path.join(tmp, 'conv');
    const nestedHome = path.join(base, 'nested-home');
    const nestedTele = makeTeleprotoRepo(path.join(nestedHome, 'telebox-classic'));
    const nestedMtcute = makeMtcuteRepo(path.join(nestedHome, 'telebox-next'));

    const out = runIsolated(tmp, {
      cwd: tmp,
      home: homeDir,
      code: `
        const layout = barrel.convertNestedToFlat(${JSON.stringify(nestedHome)});
        const flatTele = path.join(${JSON.stringify(base)}, 'telebox');
        const flatMtcute = path.join(${JSON.stringify(base)}, 'telebox-next');
        const cacheOnDisk = JSON.parse(
          fs.readFileSync(path.join(${JSON.stringify(homeDir)}, '.telebox-switch', 'paths.json'), 'utf8'),
        );
        writeResult({
          layout,
          flatTeleExists: fs.existsSync(path.join(flatTele, 'package.json')),
          flatMtcuteExists: fs.existsSync(path.join(flatMtcute, 'package.json')),
          oldTeleExists: fs.existsSync(${JSON.stringify(nestedTele)}),
          oldMtcuteExists: fs.existsSync(${JSON.stringify(nestedMtcute)}),
          cacheOnDisk,
        });
      `,
    });

    const flatTele = path.join(base, 'telebox');
    const flatMtcute = path.join(base, 'telebox-next');
    assert.deepEqual(out.layout, {
      home: base,
      roots: { teleproto: flatTele, mtcute: flatMtcute },
      pendingNest: null,
      flat: true,
    });
    assert.equal(out.flatTeleExists, true);
    assert.equal(out.flatMtcuteExists, true);
    assert.equal(out.oldTeleExists, false);
    assert.equal(out.oldMtcuteExists, false);
    assert.equal(out.cacheOnDisk.runtimeHome, base);
    assert.equal(out.cacheOnDisk.teleproto, flatTele);
    assert.equal(out.cacheOnDisk.mtcute, flatMtcute);
    assert.equal('pendingNest' in out.cacheOnDisk, false);
  });
});

test('completePendingNest moves flat runtime home contents into edition subdir and clears pendingNest', () => {
  withTempDir('tb-vsp-pend-', (tmp) => {
    const homeDir = path.join(tmp, 'home');
    fs.mkdirSync(homeDir);
    const home = makeTeleprotoRepo(path.join(tmp, 'pend-home'));
    fs.mkdirSync(path.join(home, 'assets'));
    fs.writeFileSync(path.join(home, 'assets', 'marker.txt'), 'keep-me');
    fs.writeFileSync(path.join(home, 'config.json'), '{"ok":true}');

    const out = runIsolated(tmp, {
      cwd: tmp,
      home: homeDir,
      code: `
        const dest = layoutMod.completePendingNest(
          { version: 'teleproto', from: ${JSON.stringify(home)} },
          ${JSON.stringify(home)},
        );
        const cacheOnDisk = JSON.parse(
          fs.readFileSync(path.join(${JSON.stringify(homeDir)}, '.telebox-switch', 'paths.json'), 'utf8'),
        );
        writeResult({
          dest,
          expectedDest: path.join(${JSON.stringify(home)}, barrel.PEER_DIR_NAME.teleproto),
          destPkg: fs.existsSync(path.join(dest, 'package.json')),
          destMarker: fs.readFileSync(path.join(dest, 'assets', 'marker.txt'), 'utf8'),
          destConfig: fs.existsSync(path.join(dest, 'config.json')),
          homePkgGone: !fs.existsSync(path.join(${JSON.stringify(home)}, 'package.json')),
          cacheOnDisk,
        });
      `,
    });

    assert.equal(out.dest, path.join(home, PEER_DIR_NAME.teleproto));
    assert.equal(out.expectedDest, out.dest);
    assert.equal(out.destPkg, true);
    assert.equal(out.destMarker, 'keep-me');
    assert.equal(out.destConfig, true);
    assert.equal(out.homePkgGone, true);
    assert.equal(out.cacheOnDisk.teleproto, out.dest);
    assert.equal(out.cacheOnDisk.runtimeHome, home);
    assert.equal('pendingNest' in out.cacheOnDisk, false);
  });
});
