'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

/**
 * Step-0 snapshot of `rg -n '^export ' src/utils/versionSwitchPaths.ts` before the split:
 *
 * 33:export const PEER_DIR_NAME: Record<TeleBoxVersion, string> = {
 * 123:export interface EditionLayout {
 * 133:export type NestedLayout = EditionLayout;
 * 207:export function detectEdition(repo: string): TeleBoxVersion | null {
 * 230:export function hasUsableNodeModules(repo: string): boolean {
 * 251:export function isRunnableRepo(repo: string, version: TeleBoxVersion): boolean {
 * 256:export function findCurrentInstallRoot(): string | null {
 * 291:export function resolveRuntimeHome(): string {
 * 439:export function completePendingNest(
 * 503:export function convertNestedToFlat(home: string): EditionLayout {
 * 619:export function ensureNestedLayout(
 * 868:export function resolveRepoRoot(
 * 906:export function prepareEdition(version: TeleBoxVersion): string {
 * 978:export function resolveRepoRoots(
 * 992:export function resolvePluginIndexPath(version: TeleBoxVersion): string | null {
 * 1063:export interface SpawnTsxOptions {
 * 1071:export function spawnTsxSync(
 * 1100:export function spawnTsxDetached(
 * 1147:export const PM2_PROCESS_NAMES: Record<TeleBoxVersion, string> = {
 * 1155:export function pm2StartEdition(
 *
 * Exported type-only identifiers (erased at runtime, asserted via `export type` below):
 *   EditionLayout (interface), NestedLayout (type alias), SpawnTsxOptions (interface).
 */

const REPO_ROOT = path.resolve(__dirname, '..');
const BARREL_PATH = path.join(REPO_ROOT, 'src', 'utils', 'versionSwitchPaths.ts');

const EXPECTED_RUNTIME_EXPORTS = [
  'PEER_DIR_NAME',
  'PM2_PROCESS_NAMES',
  'completePendingNest',
  'convertNestedToFlat',
  'detectEdition',
  'ensureNestedLayout',
  'findCurrentInstallRoot',
  'hasUsableNodeModules',
  'isRunnableRepo',
  'pm2StartEdition',
  'prepareEdition',
  'resolvePluginIndexPath',
  'resolveRepoRoot',
  'resolveRepoRoots',
  'resolveRuntimeHome',
  'spawnTsxDetached',
  'spawnTsxSync',
];

const OBJECT_EXPORTS = new Set(['PEER_DIR_NAME', 'PM2_PROCESS_NAMES']);

const mod = require('../src/utils/versionSwitchPaths.ts');

test('barrel exports exactly the Step-0 runtime names with expected typeof and no default', () => {
  assert.deepEqual(EXPECTED_RUNTIME_EXPORTS, [...EXPECTED_RUNTIME_EXPORTS].sort(), 'snapshot list is sorted');

  assert.equal('default' in mod, false, 'barrel must not expose a default export');
  assert.equal(Object.prototype.hasOwnProperty.call(mod, 'default'), false);

  assert.deepEqual(
    Object.keys(mod).sort(),
    EXPECTED_RUNTIME_EXPORTS,
    'barrel runtime keys must match Step-0 snapshot exactly (no leaked internal helpers)',
  );

  for (const name of EXPECTED_RUNTIME_EXPORTS) {
    const expectedTypeof = OBJECT_EXPORTS.has(name) ? 'object' : 'function';
    assert.equal(typeof mod[name], expectedTypeof, `${name} must have typeof ${expectedTypeof}`);
    if (expectedTypeof === 'object') assert.notEqual(mod[name], null);
  }
});

test('barrel re-exports only the original type-only names via export type', () => {
  const src = fs.readFileSync(BARREL_PATH, 'utf-8');
  const exportedTypes = [];
  const re = /export\s+type\s*\{([^}]*)\}\s*from\s*["'][^"']+["']/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    for (const part of m[1].split(',')) {
      const name = part.trim();
      if (name) exportedTypes.push(name);
    }
  }
  assert.deepEqual(exportedTypes.sort(), ['EditionLayout', 'NestedLayout', 'SpawnTsxOptions']);
});

test('loading the barrel in a fresh cwd/HOME child process exits 0 and touches no files', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-vsp-load-'));
  try {
    const cwdDir = path.join(tmpRoot, 'cwd');
    const homeDir = path.join(tmpRoot, 'home');
    fs.mkdirSync(cwdDir);
    fs.mkdirSync(homeDir);

    const childCode = `
      'use strict';
      const assert = require('node:assert/strict');
      const mod = require(${JSON.stringify(BARREL_PATH)});
      assert.equal('default' in mod, false);
      assert.deepEqual(Object.keys(mod).sort(), ${JSON.stringify(EXPECTED_RUNTIME_EXPORTS)});
    `;

    const r = spawnSync(
      process.execPath,
      [
        '-r',
        require.resolve('tsconfig-paths/register', { paths: [REPO_ROOT] }),
        '-r',
        path.join(REPO_ROOT, 'scripts', 'esbuild-register.cjs'),
        '-e',
        childCode,
      ],
      {
        cwd: cwdDir,
        env: {
          ...process.env,
          HOME: homeDir,
          XDG_CACHE_HOME: path.join(tmpRoot, 'xdg-cache'),
          TS_NODE_PROJECT: path.join(REPO_ROOT, 'tsconfig.json'),
          NODE_OPTIONS: '',
        },
        encoding: 'utf8',
        timeout: 60_000,
      },
    );

    assert.equal(r.status, 0, `barrel load child failed:\nstdout=${r.stdout}\nstderr=${r.stderr}`);
    assert.deepEqual(fs.readdirSync(cwdDir), [], 'module load must not write into cwd');
    assert.deepEqual(fs.readdirSync(homeDir), [], 'module load must not write into HOME (e.g. .telebox-switch)');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
