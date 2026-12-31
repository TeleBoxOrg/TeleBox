import {
  spawn,
  spawnSync,
  type ChildProcess,
  type SpawnSyncReturns,
  type StdioOptions,
} from "child_process";
import fs from "fs";
import path from "path";
import type { TeleBoxVersion } from "../versionSwitchCore";
import { isRunnableRepo } from "./paths";

function runTsxCli(repoRoot: string): string {
  const cli = path.join(repoRoot, "scripts", "run-tsx.cjs");
  if (!fs.existsSync(cli)) {
    throw new Error(`缺少 ${cli}（不要依赖 PATH 中的 npx）`);
  }
  return cli;
}

function resolveScriptPath(repoRoot: string, script: string): string {
  return path.isAbsolute(script) ? script : path.join(repoRoot, script);
}

export interface SpawnTsxOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  stdio?: StdioOptions;
  timeout?: number;
  detached?: boolean;
}

export function spawnTsxSync(
  repoRoot: string,
  script: string,
  options: SpawnTsxOptions = {},
): SpawnSyncReturns<Buffer | string> {
  const cli = runTsxCli(repoRoot);
  const scriptPath = resolveScriptPath(repoRoot, script);
  if (!fs.existsSync(scriptPath)) {
    throw new Error(`脚本不存在: ${scriptPath}`);
  }
  return spawnSync(process.execPath, [cli, scriptPath], {
    cwd: options.cwd ?? repoRoot,
    env: options.env ?? process.env,
    stdio: options.stdio ?? "inherit",
    timeout: options.timeout,
  });
}

/**
 * Spawn a long-running switch controller that MUST survive PM2 stop of the bot.
 *
 * Root cause of mid-switch freezes: Node `detached:true` alone does NOT remove
 * the child from PM2's kill tree. When controller runs `pm2 stop telebox`, PM2
 * kills the bot AND every descendant — including the controller. Progress then
 * freezes around "合并插件配置" / "停止当前版本" with no further log lines.
 *
 * Fix: launch via `setsid` so the controller is a new session leader outside
 * the bot process tree; unref the launcher handle.
 */
export function spawnTsxDetached(
  repoRoot: string,
  script: string,
  options: SpawnTsxOptions = {},
): ChildProcess {
  const cli = runTsxCli(repoRoot);
  const scriptPath = resolveScriptPath(repoRoot, script);
  if (!fs.existsSync(scriptPath)) {
    throw new Error(`脚本不存在: ${scriptPath}`);
  }
  const node = process.execPath;
  const cwd = options.cwd ?? repoRoot;
  const env = options.env ?? process.env;
  const stdio = options.stdio ?? "ignore";
  const args = [cli, scriptPath];

  const spawnNode = (): ChildProcess =>
    spawn(node, args, {
      cwd,
      env,
      stdio,
      detached: true,
    });

  // setsid: new session → not in PM2 kill tree of the source bot
  let child: ChildProcess;
  if (fs.existsSync("/usr/bin/setsid") || fs.existsSync("/bin/setsid")) {
    const setsidBin = fs.existsSync("/usr/bin/setsid") ? "/usr/bin/setsid" : "/bin/setsid";
    child = spawn(setsidBin, [node, ...args], {
      cwd,
      env,
      stdio,
      detached: true,
    });
  } else {
    child = spawnNode();
  }

  child.on("error", (err: Error) => {
    console.error(
      `[versionSwitch] failed to spawn ${scriptPath}:`,
      err.message,
    );
  });
  return child;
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
  const command = "exec node scripts/run-tsx.cjs ./src/index.ts";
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
