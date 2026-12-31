import { execFileSync } from "child_process";
import path from "path";

function buildCleanNpmEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };

  // 当前进程若由 npm 启动，会携带大量 npm_* 环境变量。
  // 其中 workspace / argv 等参数在子 npm 进程里可能被错误继承，
  // 造成类似 “No workspaces found: --workspace=--loglevel” 的噪音报错。
  for (const key of Object.keys(env)) {
    if (/^npm_(config_|package_|lifecycle_|command)/i.test(key)) {
      delete env[key];
    }
  }

  return env;
}

function runNpm(args: string[]): void {
  execFileSync(
    "npm",
    [...args, "--no-fund", "--no-audit", "--loglevel=error"],
    {
      cwd: path.resolve(process.cwd()),
      env: buildCleanNpmEnv(),
      stdio: "pipe",
      encoding: "utf-8",
    }
  );
}

/**
 * npm_install - 安装指定的 npm 包
 * @param pkg 包名
 * @param version 版本号（可选）
 */
// 进程内已确认安装成功的缓存（按 fullName 区分版本），避免重复 require.resolve / npm install
const verifiedPackagesKey = Symbol.for("telebox.npmInstall.verifiedPackages");
const globalScope = globalThis as typeof globalThis & { [verifiedPackagesKey]?: Set<string> };
const verifiedPackages = (globalScope[verifiedPackagesKey] ??= new Set<string>());

export function npm_install(pkg: string, version?: string) {
  const fullName = version ? `${pkg}@${version}` : pkg;

  if (verifiedPackages.has(fullName)) {
    return;
  }

  try {
    require.resolve(pkg);
    verifiedPackages.add(fullName);
    console.log(`Package "${pkg}" is already installed.`);
  } catch {
    console.log(`Installing ${fullName}...`);
    try {
      runNpm(["install", fullName]);
      verifiedPackages.add(fullName);
      console.log(`Package "${fullName}" installed successfully.`);
    } catch (error: any) {
      const stderr = error?.stderr?.toString?.() || error?.message || String(error);
      console.error(`Failed to install ${fullName}: ${stderr}`);
      throw error;
    }
  }
}

export function npm_install_project_dependencies() {
  console.log("Installing project dependencies...");
  try {
    runNpm(["install"]);
    console.log("Project dependencies installed successfully.");
  } catch (error: any) {
    const stderr = error?.stderr?.toString?.() || error?.message || String(error);
    console.error(`Failed to install project dependencies: ${stderr}`);
    throw error;
  }
}
