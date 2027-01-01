import {
  spawn,
  spawnSync,
  type ChildProcess,
  type SpawnSyncReturns,
  type StdioOptions,
} from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import type { TeleBoxVersion } from "../versionSwitchCore";
import { isRunnableRepo } from "./paths";

function resolveScriptPath(repoRoot: string, script: string): string {
  return path.isAbsolute(script) ? script : path.join(repoRoot, script);
}

function esbuildRunner(repoRoot: string): string {
  const runner = path.join(repoRoot, "scripts", "esbuild-register.cjs");
  if (!fs.existsSync(runner)) {
    throw new Error(`缺少 ${runner}（不要依赖 PATH 中的 npx）`);
  }
  return runner;
}

function cleanNodeOptions(baseEnv: NodeJS.ProcessEnv): string {
  const base = (baseEnv.NODE_OPTIONS ?? "")
    .replace(/--max-old-space-size=\d+/g, "")
    .replace(/--max-semi-space-size=\d+/g, "")
    .replace(/--localstorage-file=\S+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const parts = base ? [base] : [];
  parts.push("--max-old-space-size=512", "--expose-gc");
  const major = Number(process.versions.node.split(".")[0]);
  if (Number.isFinite(major) && major >= 22) {
    const homeDir = baseEnv.HOME || os.homedir();
    const lsFile =
      baseEnv.TB_LOCALSTORAGE_FILE ||
      path.join(
        baseEnv.XDG_CACHE_HOME || path.join(homeDir, ".cache"),
        "telebox",
        "node-localstorage",
      );
    try {
      fs.mkdirSync(path.dirname(lsFile), { recursive: true });
    } catch { /* ignore */ }
    parts.push(`--localstorage-file=${lsFile}`);
  }
  return parts.join(" ");
}

/**
 * Build direct `node -r ... script` arguments without run-tsx.cjs wrapper
 * (avoids plugin precompile side effect and orphan wrapper/grandchild processes).
 * Exported from this file only — intentionally not part of the barrel.
 */
export function buildDirectNodeArgs(
  repoRoot: string,
  scriptPath: string,
): string[] {
  const esmResolve = path.join(repoRoot, "scripts", "mtcute-esm-resolve.cjs");
  const esbuildReg = esbuildRunner(repoRoot);
  let tsconfigPaths: string;
  try {
    tsconfigPaths = require.resolve("tsconfig-paths/register", {
      paths: [repoRoot],
    });
  } catch {
    tsconfigPaths = require.resolve("tsconfig-paths/register");
  }
  const args: string[] = [];
  if (fs.existsSync(esmResolve)) args.push("-r", esmResolve);
  args.push("-r", tsconfigPaths, "-r", esbuildReg, scriptPath);
  return args;
}

export interface SpawnTsxOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  stdio?: StdioOptions;
  timeout?: number;
  killSignal?: NodeJS.Signals;
  detached?: boolean;
  maxBuffer?: number;
  encoding?: BufferEncoding;
}

export function spawnTsxSync(
  repoRoot: string,
  script: string,
  options: SpawnTsxOptions = {},
): SpawnSyncReturns<Buffer | string> {
  const scriptPath = resolveScriptPath(repoRoot, script);
  const args = buildDirectNodeArgs(repoRoot, scriptPath);
  if (!fs.existsSync(scriptPath)) {
    throw new Error(`脚本不存在: ${scriptPath}`);
  }
  const env = { ...(options.env ?? process.env) };
  env.NODE_OPTIONS = cleanNodeOptions(env);
  return spawnSync(process.execPath, args, {
    cwd: options.cwd ?? repoRoot,
    env,
    stdio: options.stdio ?? "inherit",
    timeout: options.timeout,
    killSignal: options.killSignal ?? "SIGKILL",
    maxBuffer: options.maxBuffer,
    encoding: options.encoding,
  }) as SpawnSyncReturns<Buffer | string>;
}

const DETACH_BOOTSTRAP = `
'use strict';
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
let child;
try {
  const args = JSON.parse(process.env.__SWITCH_NODE_ARGS || '[]');
  const env = { ...process.env };
  delete env.__SWITCH_NODE_ARGS;
  delete env.__SWITCH_CWD;
  delete env.__SWITCH_PID_FILE;
  child = spawn(process.execPath, args, {
    cwd: process.env.__SWITCH_CWD,
    env,
    detached: true,
    stdio: 'inherit',
  });
} catch (err) {
  console.error('[versionSwitch] detach spawn error:', err && err.message ? err.message : err);
  process.exit(1);
}
child.once('error', (err) => {
  console.error('[versionSwitch] detach child error:', err.message);
  process.exit(1);
});
child.once('spawn', () => {
  try {
    const pidFile = process.env.__SWITCH_PID_FILE;
    if (pidFile) {
      fs.mkdirSync(path.dirname(pidFile), { recursive: true, mode: 0o700 });
      const tmp = pidFile + '.' + process.pid + '.tmp';
      fs.writeFileSync(tmp, String(child.pid), { mode: 0o600 });
      fs.renameSync(tmp, pidFile);
    }
    child.unref();
    process.exit(0);
  } catch (err) {
    console.error('[versionSwitch] detach pid write error:', err && err.message ? err.message : err);
    process.exit(1);
  }
});
`;

/**
 * Spawn a long-running switch controller outside the bot's PM2 process tree.
 *
 * Deterministic double-fork: a short-lived Node bootstrap spawns the real target
 * with `detached: true` (new session leader), records its real PID atomically,
 * unrefs it and exits immediately. The target is then re-parented to init /
 * subreaper BEFORE doing work — independent of util-linux `setsid` double-fork
 * quirks and never reported to callers as an intermediate bootstrap PID.
 */
export function spawnTsxDetached(
  repoRoot: string,
  script: string,
  options: SpawnTsxOptions = {},
): ChildProcess {
  const scriptPath = resolveScriptPath(repoRoot, script);
  const nodeArgs = buildDirectNodeArgs(repoRoot, scriptPath);
  if (!fs.existsSync(scriptPath)) {
    throw new Error(`脚本不存在: ${scriptPath}`);
  }
  const cwd = options.cwd ?? repoRoot;
  const baseEnv = { ...(options.env ?? process.env) };
  const nodeOptions = cleanNodeOptions(baseEnv);
  baseEnv.NODE_OPTIONS = nodeOptions;

  const pidFile = baseEnv.SWITCH_CONTROLLER_PID_FILE?.trim() ?? "";
  const env: NodeJS.ProcessEnv = {
    ...baseEnv,
    NODE_OPTIONS: nodeOptions,
    __SWITCH_NODE_ARGS: JSON.stringify(nodeArgs),
    __SWITCH_CWD: cwd,
    __SWITCH_PID_FILE: pidFile,
  };

  const bootstrap = spawn(process.execPath, ["-e", DETACH_BOOTSTRAP], {
    cwd,
    env,
    stdio: options.stdio ?? "ignore",
    detached: false,
  });

  bootstrap.on("error", (err: Error) => {
    console.error(
      `[versionSwitch] failed to spawn ${scriptPath}:`,
      err.message,
    );
  });
  return bootstrap;
}

export const PM2_PROCESS_NAMES: Record<TeleBoxVersion, string> = {
  teleproto: "telebox",
  mtcute: "telebox-next",
};

/**
 * Start (or recreate) PM2 process for an edition with --cwd = edition root.
 */
export function pm2StartEdition(
  version: TeleBoxVersion,
  repoRoot: string,
  runPm2: (args: string[], label: string) => void,
  getPm2Process: (name: string) => unknown,
): void {
  const name = PM2_PROCESS_NAMES[version];
  if (!isRunnableRepo(repoRoot, version)) {
    throw new Error(`PM2 start: 仓库未就绪（缺依赖） ${repoRoot} (${version})`);
  }
  if (getPm2Process(name)) {
    runPm2(["delete", name], `delete stale ${name}`);
  }
  // Also drop mis-pointed "telebox" if starting mtcute from old flat cwd, etc.
  const nodeBinQuoted = `'${process.execPath.replace(/'/g, "'\\''")}'`;
  const command = `exec ${nodeBinQuoted} scripts/run-tsx.cjs ./src/index.ts`;
  // mtcute: heap=512MB + RSS threshold=768MB → PM2 restart at 768M
  // teleproto: heap=512MB + RSS threshold=512MB → PM2 restart at 512M
  const maxMemRestart = version === "mtcute" ? "768M" : "512M";
  // Sanitize NODE_OPTIONS: the controller may be spawned from the peer
  // edition's PM2 process tree (setsid detach) and inherit its V8 tuning
  // (e.g. mtcute's --max-semi-space-size=128). PM2 bakes the inherited
  // env into the new process, where it combines with run-tsx's own flags
  // into duplicate/contradictory heap limits → FATAL OOM loop at startup.
  // Strip peer-edition V8 tuning here so the child starts from a clean
  // slate; run-tsx.cjs re-adds its own correct flags.
  const savedNodeOptions = process.env.NODE_OPTIONS;
  if (savedNodeOptions) {
    process.env.NODE_OPTIONS = savedNodeOptions
      .replace(/--max-old-space-size=\d+/g, "")
      .replace(/--max-semi-space-size=\d+/g, "")
      .replace(/--localstorage-file=\S+/g, "")
      .trim();
    if (!process.env.NODE_OPTIONS) delete process.env.NODE_OPTIONS;
  }
  try {
    runPm2(
      [
        "start",
        "bash",
        "--name",
        name,
        "--cwd",
        repoRoot,
        "--time",
        "--max-memory-restart",
        maxMemRestart,
        "--restart-delay",
        "5000",
        "--",
        "-lc",
        command,
      ],
      `start ${name} cwd=${repoRoot}`,
    );
  } finally {
    if (savedNodeOptions !== undefined) {
      process.env.NODE_OPTIONS = savedNodeOptions;
    } else {
      delete process.env.NODE_OPTIONS;
    }
  }
}
