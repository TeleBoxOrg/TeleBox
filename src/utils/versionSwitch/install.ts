import { spawnSync } from "child_process";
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

export function ensureNpmInstall(repo: string, label: string): void {
  const pkg = path.join(repo, "package.json");
  if (!fs.existsSync(pkg)) {
    throw new Error(`缺少 package.json: ${repo}`);
  }
  const nodeModules = path.join(repo, "node_modules");
  // Placeholder node_modules (e.g. only .gitkeep) blocks install — remove it
  if (fs.existsSync(nodeModules) && !hasUsableNodeModules(repo)) {
    console.log(`[versionSwitch] 清理无效 node_modules (${label})`);
    fs.rmSync(nodeModules, { recursive: true, force: true });
  }
  if (hasUsableNodeModules(repo)) return;
  console.log(`[versionSwitch] npm install (${label})…`);
  
  // Respect mise/node version manager by using project's node via npm exec / npx from repo
  const nodeBin = process.execPath;
  const npmCli = path.join(path.dirname(nodeBin), "npm");
  const install = spawnSync(npmCli, ["install"], {
    cwd: repo,
    stdio: "inherit",
    timeout: 600_000,
    env: {
      ...process.env,
      // Ensure npm uses the same node version as the controller
      NODE: nodeBin,
    },
  });
  if (install.status !== 0) {
    throw new Error(`npm install 失败: ${repo}`);
  }
  
  // npm 11+ require approve-scripts for native build packages
  console.log(`[versionSwitch] npm approve-scripts (${label})…`);
  const approve = spawnSync(npmCli, ["approve-scripts", "--allow-scripts-pending"], {
    cwd: repo,
    stdio: "inherit",
    timeout: 60_000,
    env: {
      ...process.env,
      NODE: nodeBin,
    },
  });
  if (approve.status !== 0) {
    console.warn(`[versionSwitch] npm approve-scripts 返回非零码 (${approve.status}): ${repo} — 继续尝试`);
  }
  
  if (!hasUsableNodeModules(repo)) {
    throw new Error(`npm install 后仍无可用依赖: ${repo}`);
  }
}
