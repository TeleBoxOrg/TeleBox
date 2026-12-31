import fs from "fs";
import os from "os";
import path from "path";
import type { TeleBoxVersion } from "../versionSwitchCore";
import { DEFAULT_SWITCH_HOME } from "../versionSwitchState";
import {
  FLAT_DIR_NAMES,
  PEER_DIR_NAME,
  hasUsableNodeModules,
  isRunnableRepo,
  isValidRepo,
  loadPathCache,
  readJsonSafe,
  resolveRuntimeHome,
  savePathCache,
} from "./paths";
import { cloneEdition, ensureNpmInstall } from "./install";
import { ensureNestedLayout } from "./layout";

const PLUGIN_REPOS_DIR = path.join(DEFAULT_SWITCH_HOME, "plugin-repos");

/**
 * Resolve absolute path to a TeleBox edition checkout under runtime home.
 */
export function resolveRepoRoot(
  version: TeleBoxVersion,
  options: { prepare?: boolean } = {},
): string {
  const envKey =
    version === "teleproto" ? "TELEBOX_TELEPROTO_ROOT" : "TELEBOX_MTCUTE_ROOT";
  const fromEnv = process.env[envKey]?.trim();
  if (fromEnv) {
    const resolved = path.resolve(fromEnv);
    if (!isValidRepo(resolved, version)) {
      throw new Error(`${envKey}=${fromEnv} 不是有效的 ${version} 仓库`);
    }
    if (options.prepare) ensureNpmInstall(resolved, path.basename(resolved));
    savePathCache({ [version]: resolved });
    return resolved;
  }

  if (options.prepare) {
    return prepareEdition(version);
  }

  const layout = ensureNestedLayout({ prepareMissing: false });
  const root = layout.roots[version];
  // Source edition is usually the flat sibling or nested — must already exist
  if (isValidRepo(root, version)) return root;
  // Target may not exist yet — return expected path (controller prepares)
  if (layout.flat) {
    return path.join(layout.home, FLAT_DIR_NAMES[version][0]);
  }
  return path.join(layout.home, PEER_DIR_NAME[version]);
}

/**
 * Clone (if needed) + npm install edition.
 * For flat layout: clones as sibling directory (e.g. /root/telebox-next).
 * For nested layout: clones under home/telebox-xx.
 * Safe to call from controller with progress; never from the live bot hot path.
 */
export function prepareEdition(version: TeleBoxVersion): string {
  const home = resolveRuntimeHome();
  const cache = loadPathCache();
  const pending = cache.pendingNest;

  // Determine layout to choose clone target
  const layout = ensureNestedLayout({ prepareMissing: false });
  const isFlat = layout.flat;

  // For flat layout, dest is a sibling directory
  const dest = isFlat
    ? path.join(home, FLAT_DIR_NAMES[version][0])
    : path.join(home, PEER_DIR_NAME[version]);
  const destLabel = isFlat ? FLAT_DIR_NAMES[version][0] : PEER_DIR_NAME[version];

  const isPendingFlat =
    !isFlat &&
    pending?.version === version &&
    path.resolve(pending.from) === path.resolve(home);

  if (isPendingFlat) {
    // Still flat at home until nest after pm2 stop (nested layout only)
    if (isValidRepo(home, version)) {
      ensureNpmInstall(home, PEER_DIR_NAME[version]);
      savePathCache({ [version]: home, runtimeHome: home });
      return home;
    }
  }

  // For flat layout, check if the flat dest is already valid
  if (isFlat && isRunnableRepo(dest, version)) {
    savePathCache({ [version]: dest, runtimeHome: home });
    return dest;
  }

  if (isRunnableRepo(dest, version)) {
    savePathCache({ [version]: dest, runtimeHome: home });
    return dest;
  }

  if (isValidRepo(dest, version)) {
    ensureNpmInstall(dest, destLabel);
    savePathCache({ [version]: dest, runtimeHome: home });
    return dest;
  }

  // Incomplete / empty dir from a previous failed clone
  if (fs.existsSync(dest)) {
    const hasPkg = fs.existsSync(path.join(dest, "package.json"));
    const hasGit = fs.existsSync(path.join(dest, ".git"));
    if (!hasPkg) {
      console.log(`[versionSwitch] 删除不完整目录 ${dest}`);
      fs.rmSync(dest, { recursive: true, force: true });
    } else if (hasGit && !hasUsableNodeModules(dest)) {
      ensureNpmInstall(dest, destLabel);
      if (isRunnableRepo(dest, version)) {
        savePathCache({ [version]: dest, runtimeHome: home });
        return dest;
      }
    }
  }

  console.log(`[versionSwitch] 准备 ${destLabel} → ${dest}`);
  cloneEdition(version, dest);
  ensureNpmInstall(dest, destLabel);
  if (!isRunnableRepo(dest, version)) {
    throw new Error(`准备 ${version} 失败: ${dest}`);
  }
  savePathCache({ [version]: dest, runtimeHome: home });
  return dest;
}

export function resolveRepoRoots(
  options: { prepareMissing?: boolean } = {},
): Record<TeleBoxVersion, string> {
  return ensureNestedLayout({
    prepareMissing: options.prepareMissing === true,
  }).roots;
}

function isPluginIndex(file: string): boolean {
  if (!file.endsWith("plugins.json") || !fs.existsSync(file)) return false;
  const raw = readJsonSafe(file);
  return Boolean(raw && typeof raw === "object" && !Array.isArray(raw));
}

export function resolvePluginIndexPath(version: TeleBoxVersion): string | null {
  const envKey =
    version === "teleproto"
      ? "TELEBOX_TELEPROTO_PLUGINS"
      : "TELEBOX_MTCUTE_PLUGINS";
  const fromEnv = process.env[envKey]?.trim();
  if (fromEnv) {
    const resolved = path.resolve(fromEnv);
    if (!isPluginIndex(resolved)) {
      throw new Error(`${envKey}=${fromEnv} 不是有效的 plugins.json`);
    }
    const cacheKey =
      version === "teleproto" ? "teleprotoPlugins" : "mtcutePlugins";
    savePathCache({ [cacheKey]: resolved });
    return resolved;
  }

  const cache = loadPathCache();
  const cacheKey =
    version === "teleproto" ? "teleprotoPlugins" : "mtcutePlugins";
  if (cache[cacheKey] && isPluginIndex(cache[cacheKey]!)) {
    return cache[cacheKey]!;
  }

  let home: string;
  try {
    home = resolveRuntimeHome();
  } catch {
    home = os.homedir();
  }

  const names =
    version === "teleproto"
      ? ["TeleBox-Plugins", "TeleBox_Plugins", "telebox_plugins", "telebox-plugins"]
      : [
          "TeleBox-Next-Plugins",
          "TeleBox-Next_Plugins", // legacy
          "TeleBox_M_Plugins",
          "telebox_m_plugins",
          "telebox-next_plugins",
          "telebox-next-plugins",
        ];

  const candidates = [
    ...names.map((n) => path.join(PLUGIN_REPOS_DIR, n, "plugins.json")),
    ...names.map((n) => path.join(home, n, "plugins.json")),
    ...names.map((n) => path.join(path.dirname(home), n, "plugins.json")),
  ];
  for (const candidate of candidates) {
    if (isPluginIndex(candidate)) {
      savePathCache({ [cacheKey]: candidate });
      return candidate;
    }
  }

  // No plugin index found — that's fine, plugins are managed by TPM, not switch.
  return null;
}
