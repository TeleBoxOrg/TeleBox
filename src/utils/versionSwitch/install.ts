import { spawnSync, type SpawnSyncReturns } from "child_process";
import fs from "fs";
import path from "path";
import type { TeleBoxVersion } from "../versionSwitchCore";
import { hasUsableNodeModules } from "./paths";

const TELEPROTO_CLONE_URL = "https://github.com/TeleBoxOrg/TeleBox.git";
const MTCUTE_CLONE_URL = "https://github.com/TeleBoxOrg/TeleBox-Next.git";

export function cloneEdition(version: TeleBoxVersion, targetDir: string): void {
  const url = version === "teleproto" ? TELEPROTO_CLONE_URL : MTCUTE_CLONE_URL;
  if (fs.existsSync(targetDir)) {
    const entries = fs.readdirSync(targetDir);
    if (entries.length === 0) fs.rmdirSync(targetDir);
    else if (!fs.existsSync(path.join(targetDir, "package.json"))) {
      throw new Error(
        `目录已存在但不是有效仓库: ${targetDir}\n请删除后重试 .switch go`,
      );
    } else {
      return; // already has package.json — install deps below
    }
  }
  console.log(`[versionSwitch] 克隆 ${version} → ${targetDir}`);
  const clone = spawnSync(
    "git",
    ["clone", "--depth", "1", url, targetDir],
    { stdio: "inherit", timeout: 300_000 },
  );
  if (clone.status !== 0) {
    throw new Error(
      `git clone ${version} 失败。请确认可访问 GitHub 后重试。\n${targetDir}`,
    );
  }
}

interface NpmInvocation {
  command: string;
  argsPrefix: string[];
  env: NodeJS.ProcessEnv;
}

function getNpmInvocation(): NpmInvocation {
  const nodeBin = process.execPath;
  const nodeDir = path.dirname(nodeBin);
  const candidates = [
    path.resolve(nodeDir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
    path.join(nodeDir, "node_modules", "npm", "bin", "npm-cli.js"),
    "/usr/lib/node_modules/npm/bin/npm-cli.js",
    "/usr/local/lib/node_modules/npm/bin/npm-cli.js",
  ];
  const npmCli = candidates.find((p) => {
    try {
      return fs.statSync(p).isFile();
    } catch {
      return false;
    }
  });
  return {
    command: npmCli ? nodeBin : path.join(nodeDir, "npm"),
    argsPrefix: npmCli ? [npmCli] : [],
    env: {
      ...process.env,
      // Prepend nodeBin dir so npm lifecycle scripts and `#!/usr/bin/env node`
      // shebangs resolve the exact same Node ABI as the controller.
      PATH: `${nodeDir}${path.delimiter}${process.env.PATH || "/usr/bin:/bin"}`,
      NODE: nodeBin,
    },
  };
}

function runNpm(
  args: string[],
  repo: string,
  timeout: number,
  stdio: "inherit" | "pipe",
): SpawnSyncReturns<string> {
  const { command, argsPrefix, env } = getNpmInvocation();
  return spawnSync(command, [...argsPrefix, ...args], {
    cwd: repo,
    stdio,
    timeout,
    killSignal: "SIGKILL",
    env,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  }) as SpawnSyncReturns<string>;
}

export function collectBetterSqlite3Dirs(repo: string): string[] {
  const nmDir = path.join(repo, "node_modules");
  const out = new Set<string>();
  const addIfPresent = (pkgDir: string): void => {
    try {
      if (fs.statSync(path.join(pkgDir, "package.json")).isFile()) {
        out.add(pkgDir);
      }
    } catch { /* ignore */ }
  };

  addIfPresent(path.join(nmDir, "better-sqlite3"));
  addIfPresent(
    path.join(nmDir, "@mtcute", "node", "node_modules", "better-sqlite3"),
  );

  let topEntries: fs.Dirent[] = [];
  try {
    topEntries = fs.readdirSync(nmDir, { withFileTypes: true });
  } catch {
    return [...out];
  }
  for (const entry of topEntries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    if (entry.name.startsWith(".")) continue;
    const sub = path.join(nmDir, entry.name);
    if (entry.name.startsWith("@")) {
      let scoped: fs.Dirent[] = [];
      try {
        scoped = fs.readdirSync(sub, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const pkg of scoped) {
        if (!pkg.isDirectory() && !pkg.isSymbolicLink()) continue;
        addIfPresent(path.join(sub, pkg.name, "node_modules", "better-sqlite3"));
      }
    } else {
      addIfPresent(path.join(sub, "node_modules", "better-sqlite3"));
    }
  }
  return [...out];
}

function formatNativeOutput(
  ...parts: Array<string | Buffer | Error | undefined | null>
): string {
  const raw = parts
    .map((p) => (p instanceof Error ? p.message : p ? String(p) : ""))
    .filter(Boolean)
    .join("\n")
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return raw.length > 600 ? raw.slice(-600) : raw;
}

export function ensureNativeModulesCompatible(
  repo: string,
  label?: string,
): void {
  const dirs = collectBetterSqlite3Dirs(repo);
  if (dirs.length === 0) return;

  let lastProbeError = "";
  const probe = (): boolean => {
    const script = [
      `const dirs = ${JSON.stringify(dirs)};`,
      "for (const dir of dirs) {",
      "  const m = require(dir);",
      "  const C = m.default || m;",
      '  const db = new C(":memory:");',
      '  db.exec("CREATE TABLE t(x)");',
      "  db.close();",
      "}",
    ].join("\n");
    const r = spawnSync(process.execPath, ["-e", script], {
      cwd: repo,
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
      timeout: 20_000,
      killSignal: "SIGKILL",
    });
    if (!r.error && !r.signal && r.status === 0) return true;
    lastProbeError = formatNativeOutput(r.stderr, r.stdout, r.error);
    return false;
  };

  if (probe()) return;
  const tag = label || path.basename(repo);
  console.log(`[versionSwitch] better-sqlite3 原生模块校验失败 (${tag})，执行 npm rebuild better-sqlite3…`);

  const rebuild1 = runNpm(["rebuild", "better-sqlite3"], repo, 300_000, "pipe");
  const rebuildErr1 = formatNativeOutput(rebuild1.stderr, rebuild1.error);
  if (probe()) return;

  console.log(`[versionSwitch] 定向重编译未通过 (${tag})，执行完整 npm rebuild…`);
  const rebuild2 = runNpm(["rebuild"], repo, 300_000, "pipe");
  const rebuildErr2 = formatNativeOutput(rebuild2.stderr, rebuild2.error);
  if (probe()) return;

  const detail = [lastProbeError, rebuildErr1, rebuildErr2]
    .filter(Boolean)
    .join(" | ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(-400);
  throw new Error(
    `原生依赖 better-sqlite3 与当前 Node ABI 不兼容且自动重编译失败 (${tag})\n` +
      `仓库路径: ${repo}\n` +
      `Node 版本: v${process.versions.node}，ABI (NODE_MODULE_VERSION): ${process.versions.modules}\n` +
      `错误详情: ${detail || "未知错误"}`,
  );
}

export function ensureNpmInstall(repo: string, label: string): void {
  const pkg = path.join(repo, "package.json");
  if (!fs.existsSync(pkg)) {
    throw new Error(`缺少 package.json: ${repo}`);
  }
  if (hasUsableNodeModules(repo)) {
    ensureNativeModulesCompatible(repo, label);
    return;
  }
  const nodeModules = path.join(repo, "node_modules");
  // Placeholder node_modules (e.g. only .gitkeep) blocks install — remove it
  if (fs.existsSync(nodeModules)) {
    console.log(`[versionSwitch] 清理无效 node_modules (${label})`);
    fs.rmSync(nodeModules, { recursive: true, force: true });
  }
  console.log(`[versionSwitch] npm install (${label})…`);

  const install = runNpm(["install"], repo, 600_000, "inherit");
  if (install.error || install.status !== 0) {
    throw new Error(`npm install 失败: ${repo}`);
  }

  // npm 11+ require approve-scripts for native build packages
  console.log(`[versionSwitch] npm approve-scripts (${label})…`);
  const approve = runNpm(
    ["approve-scripts", "--allow-scripts-pending"],
    repo,
    60_000,
    "inherit",
  );
  if (approve.error || approve.status !== 0) {
    console.warn(`[versionSwitch] npm approve-scripts 返回非零码 (${approve.status ?? approve.error?.message}): ${repo} — 继续尝试`);
  }

  if (!hasUsableNodeModules(repo)) {
    throw new Error(`npm install 后仍无可用依赖: ${repo}`);
  }
  ensureNativeModulesCompatible(repo, label);
}
