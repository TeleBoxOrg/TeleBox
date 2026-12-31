'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { test } = require('node:test');

const WORKTREE = path.resolve(__dirname, '..');
const BOT_SERVICE_PATH = path.join(WORKTREE, 'src', 'utils', 'panel', 'botService.ts');

function makeTmpProject() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-bot-lazy-'));
  fs.symlinkSync(path.join(WORKTREE, 'node_modules'), path.join(tmpDir, 'node_modules'), 'dir');
  fs.writeFileSync(
    path.join(tmpDir, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        target: 'es2022',
        module: 'commonjs',
        moduleResolution: 'bundler',
        esModuleInterop: true,
        baseUrl: '.',
        paths: {
          '@utils/*': [path.join(WORKTREE, 'src', 'utils', '*')],
          'lowdb/node': [path.join(WORKTREE, 'src', 'utils', 'lowdbNodeCompat.ts')],
          '*': [path.join(WORKTREE, '*')],
        },
      },
    }),
  );
  return tmpDir;
}

function runBotChild(code, cwd) {
  return execFileSync(
    process.execPath,
    ['-r', 'tsconfig-paths/register', '-r', path.join(WORKTREE, 'scripts/esbuild-register.cjs'), '-e', code],
    {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, TMPDIR: os.tmpdir() },
      timeout: 30_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
}

test('botService does not load telegraf at import time and buildOpenKeyboard matches Markup', () => {
  const tmpDir = makeTmpProject();
  try {
    const out = runBotChild(`
      const mod = require(${JSON.stringify(BOT_SERVICE_PATH)});
      const telegrafLoaded = Object.keys(require.cache).some((k) =>
        k.includes('node_modules/telegraf') || k.includes('/telegraf/lib/') || k.includes('\\\\telegraf\\\\')
      );
      const keyboard = typeof mod.buildOpenKeyboard === 'function'
        ? mod.buildOpenKeyboard('https://panel.example.com/app')
        : null;
      const result = {
        telegrafLoaded,
        hasBuildOpenKeyboard: typeof mod.buildOpenKeyboard === 'function',
        exportsList: Object.keys(mod).sort(),
        isBotRunning: mod.isBotRunning(),
        instance: mod.getTelegrafInstance(),
        keyboard,
      };
      process.stdout.write('\\nRESULT_JSON:' + JSON.stringify(result) + '\\n');
    `, tmpDir);
    const line = out.split('\n').find((l) => l.startsWith('RESULT_JSON:'));
    assert.ok(line, 'missing RESULT_JSON from child output:\n' + out);
    const parsed = JSON.parse(line.slice('RESULT_JSON:'.length));

    assert.equal(parsed.telegrafLoaded, false, 'telegraf must NOT be in require.cache after requiring botService');
    assert.equal(parsed.hasBuildOpenKeyboard, true, 'buildOpenKeyboard must be exported');
    assert.equal(parsed.isBotRunning, false);
    assert.equal(parsed.instance, null);
    for (const name of ['getTelegrafInstance', 'startPanelBot', 'stopPanelBot', 'isBotRunning']) {
      assert.ok(parsed.exportsList.includes(name), `missing export ${name}`);
    }

    const expectedUrl = 'https://panel.example.com/app/';
    assert.equal(
      parsed.keyboard.reply_markup.inline_keyboard[0][0].web_app.url,
      expectedUrl,
      'web_app url must match webAppUrl() normalization',
    );
    const markupOut = execFileSync(
      process.execPath,
      ['-e', `const { Markup } = require('telegraf'); process.stdout.write(JSON.stringify(Markup.inlineKeyboard([[Markup.button.webApp('打开管理面板', ${JSON.stringify(expectedUrl)})]])));`],
      { cwd: WORKTREE, encoding: 'utf8', timeout: 15_000 },
    );
    const realMarkup = JSON.parse(markupOut);

    assert.deepStrictEqual(parsed.keyboard, realMarkup, 'keyboard JSON must equal Markup.inlineKeyboard output');
    assert.deepStrictEqual(parsed.keyboard, { ...realMarkup });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
