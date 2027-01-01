import fs from "fs";
import os from "os";
import path from "path";
import type { TeleBoxVersion } from "../versionSwitchCore";
import { DEFAULT_SWITCH_HOME } from "../versionSwitchState";
import {
  FLAT_DIR_NAMES,
  PEER_DIR_NAME,
  isRunnableRepo,
  isValidRepo,
  loadPathCache,
  readJsonSafe,
  resolveRuntimeHome,
  savePathCache,
} from "./paths";
import {
  cloneEdition,
  ensureNativeModulesCompatible,
  ensureNpmInstall,
} from "./install";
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
    if (options.prepare && !isRunnableRepo(resolved, version)) {
      ensureNpmInstall(resolved, path.basename(resolved));
    }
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
  const envKey =
    version === "teleproto" ? "TELEBOX_TELEPROTO_ROOT" : "TELEBOX_MTCUTE_ROOT";
  const fromEnv = process.env[envKey]?.trim();
  if (fromEnv) {
    const resolved = path.resolve(fromEnv);
    if (!isValidRepo(resolved, version)) {
      throw new Error(`${envKey}=${fromEnv} 不是有效的 ${version} 仓库`);
    }
    if (!isRunnableRepo(resolved, version)) {
      ensureNpmInstall(resolved, path.basename(resolved));
    } else {
      ensureNativeModulesCompatible(resolved, path.basename(resolved));
    }
    savePathCache({ [version]: resolved });
    return resolved;
  }

  const layout = ensureNestedLayout({ prepareMissing: false });
  const home = layout.home;
  const cache = loadPathCache();
  const other: TeleBoxVersion = version === "teleproto" ? "mtcute" : "teleproto";
  const otherRoot = layout.roots[other];

  // Prefer the resolved layout root and cached checkout before any directory guess.
  const candidates: string[] = [
    layout.roots[version],
    cache[version] ?? "",
  ];
  for (const base of new Set([
    home,
    ...(otherRoot ? [path.dirname(otherRoot)] : []),
  ])) {
    for (const name of FLAT_DIR_NAMES[version]) {
      candidates.push(path.join(base, name));
    }
  }
  candidates.push(path.join(home, PEER_DIR_NAME[version]));

  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (!candidate || seen.has(candidate)) continue;
    seen.add(candidate);
    if (!isValidRepo(candidate, version)) continue;
    if (!isRunnableRepo(candidate, version)) {
      ensureNpmInstall(candidate, path.basename(candidate));
    } else {
      ensureNativeModulesCompatible(candidate, path.basename(candidate));
    }
    savePathCache({ [version]: candidate, runtimeHome: home });
    return candidate;
  }

  // No existing checkout anywhere: choose a fresh destination without deleting anything.
  const isPendingFlat =
    layout.pendingNest?.version === version &&
    path.resolve(layout.pendingNest.from) === path.resolve(home);
  if (isPendingFlat && isValidRepo(home, version)) {
    if (!isRunnableRepo(home, version)) {
      ensureNpmInstall(home, path.basename(home));
    } else {
      ensureNativeModulesCompatible(home, path.basename(home));
    }
    savePathCache({ [version]: home, runtimeHome: home });
    return home;
  }

  const dest = layout.flat
    ? path.join(
        otherRoot && path.dirname(otherRoot) !== home ? path.dirname(otherRoot) : home,
        FLAT_DIR_NAMES[version][0],
      )
    : path.join(home, PEER_DIR_NAME[version]);
  const destLabel = layout.flat ? FLAT_DIR_NAMES[version][0] : PEER_DIR_NAME[version];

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
