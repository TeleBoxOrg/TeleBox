import fs from "fs";
import path from "path";
import type { TeleBoxVersion } from "../versionSwitchCore";
import {
  FLAT_DIR_NAMES,
  PEER_DIR_NAME,
  type EditionLayout,
  type PathCache,
  detectEdition,
  findFlatPeerEdition,
  findNestedEdition,
  findCurrentInstallRoot,
  isValidRepo,
  loadPathCache,
  nestedCandidates,
  resolveRuntimeHome,
  savePathCache,
} from "./paths";
import { spawnSync } from "child_process";

/** Names that must stay at runtime home during flat→nested move. */
const HOME_RESERVED = new Set([
  PEER_DIR_NAME.teleproto,
  PEER_DIR_NAME.mtcute,
]);

/**
 * Move flat runtime home contents into home/telebox-xx (nested layout only).
 * Must run only when no process is using the flat root as cwd (after pm2 stop).
 * For flat layout, this is never called (pendingNest is null).
 */
export function completePendingNest(
  pending: NonNullable<PathCache["pendingNest"]>,
  home: string,
): string {
  const dest = path.join(home, PEER_DIR_NAME[pending.version]);
  if (isValidRepo(dest, pending.version)) {
    savePathCache({
      [pending.version]: dest,
      pendingNest: null,
    });
    return dest;
  }

  console.log(
    `[versionSwitch] 整理目录：把当前 ${pending.version} 移入 ${PEER_DIR_NAME[pending.version]}`,
  );
  fs.mkdirSync(dest, { recursive: true });

  const from = path.resolve(pending.from);
  if (path.resolve(from) !== path.resolve(home)) {
    // Unexpected — copy/move from explicit path if different
    if (isValidRepo(from, pending.version) && from !== dest) {
      // rare: already elsewhere
      savePathCache({ [pending.version]: from, pendingNest: null });
      return from;
    }
  }

  const entries = fs.readdirSync(home);
  for (const name of entries) {
    if (HOME_RESERVED.has(name)) continue;
    if (name === PEER_DIR_NAME[pending.version]) continue;
    const srcPath = path.join(home, name);
    const destPath = path.join(dest, name);
    if (fs.existsSync(destPath)) {
      // already moved partially
      continue;
    }
    fs.renameSync(srcPath, destPath);
  }

  if (!isValidRepo(dest, pending.version)) {
    throw new Error(
      `整理目录失败，${dest} 不是有效的 ${pending.version} 仓库`,
    );
  }

  savePathCache({
    runtimeHome: home,
    [pending.version]: dest,
    pendingNest: null,
  });
  console.log(`[versionSwitch] ${pending.version} → ${dest}`);
  return dest;
}

/**
 * Convert nested layout to flat layout.
 * Moves edition subdirs (home/telebox-classic, home/telebox-next) up one level
 * to become sibling dirs under home's parent.
 * e.g. ~/telebox/telebox-classic + ~/telebox/telebox-next
 *      → ~/telebox-classic + ~/telebox-next (or ~/telebox + ~/telebox-next)
 * Must run when no process is using the nested dirs as cwd (after pm2 stop).
 */
export function convertNestedToFlat(home: string): EditionLayout {
  const cache = loadPathCache();
  const parent = path.dirname(home);
  
  // Find nested editions
  const nestedTele = findNestedEdition(home, "teleproto");
  const nestedMtcute = findNestedEdition(home, "mtcute");
  
  if (!nestedTele && !nestedMtcute) {
    // Not a nested layout, nothing to convert
    return ensureNestedLayout({ prepareMissing: false });
  }

  console.log(`[versionSwitch] 检测到嵌套布局，转换为扁平布局: ${home}`);

  const newRoots: Record<TeleBoxVersion, string> = {
    teleproto: "",
    mtcute: "",
  };

  // Move teleproto edition up
  if (nestedTele && isValidRepo(nestedTele, "teleproto")) {
    // Pick a flat dest that doesn't conflict with the home directory itself
    let flatDest = path.join(parent, FLAT_DIR_NAMES.teleproto[0]); // "telebox"
    if (flatDest === home && FLAT_DIR_NAMES.teleproto.length > 1) {
      flatDest = path.join(parent, FLAT_DIR_NAMES.teleproto[1]); // "telebox-classic"
    }
    if (nestedTele !== flatDest) {
      console.log(`[versionSwitch] 移动 teleproto: ${nestedTele} → ${flatDest}`);
      if (fs.existsSync(flatDest)) {
        // Flat target already exists — use it, remove stale nested copy
        console.log(`[versionSwitch] 扁平目标已存在，使用它并清理嵌套副本: ${flatDest}`);
        newRoots.teleproto = flatDest;
        // Remove stale nested directory to avoid future confusion
        try {
          fs.rmSync(nestedTele, { recursive: true, force: true });
          console.log(`[versionSwitch] 已清理嵌套副本: ${nestedTele}`);
        } catch (e) {
          console.log(`[versionSwitch] 清理嵌套副本失败 (非致命): ${nestedTele}`);
        }
      } else {
        fs.renameSync(nestedTele, flatDest);
        newRoots.teleproto = flatDest;
      }
    } else {
      newRoots.teleproto = nestedTele;
    }
  }

  // Move mtcute edition up
  if (nestedMtcute && isValidRepo(nestedMtcute, "mtcute")) {
    let flatDest = path.join(parent, FLAT_DIR_NAMES.mtcute[0]); // "telebox-next"
    if (flatDest === home && FLAT_DIR_NAMES.mtcute.length > 1) {
      flatDest = path.join(parent, FLAT_DIR_NAMES.mtcute[1]); // "telebox_mtcute"
    }
    if (nestedMtcute !== flatDest) {
      console.log(`[versionSwitch] 移动 mtcute: ${nestedMtcute} → ${flatDest}`);
      if (fs.existsSync(flatDest)) {
        console.log(`[versionSwitch] 扁平目标已存在，使用它并清理嵌套副本: ${flatDest}`);
        newRoots.mtcute = flatDest;
        try {
          fs.rmSync(nestedMtcute, { recursive: true, force: true });
          console.log(`[versionSwitch] 已清理嵌套副本: ${nestedMtcute}`);
        } catch (e) {
          console.log(`[versionSwitch] 清理嵌套副本失败 (非致命): ${nestedMtcute}`);
        }
      } else {
        fs.renameSync(nestedMtcute, flatDest);
        newRoots.mtcute = flatDest;
      }
    } else {
      newRoots.mtcute = nestedMtcute;
    }
  }

  // If home directory is now empty (except maybe plugin-repos), we could remove it
  // but better to leave it to avoid breaking anything

  // Update cache with new flat paths
  savePathCache({
    runtimeHome: parent,
    teleproto: newRoots.teleproto || path.join(parent, FLAT_DIR_NAMES.teleproto[0]),
    mtcute: newRoots.mtcute || path.join(parent, FLAT_DIR_NAMES.mtcute[0]),
    pendingNest: null,
  });

  // Clear any stale pendingNest
  if (cache.pendingNest) {
    savePathCache({ pendingNest: null });
  }

  console.log(`[versionSwitch] 嵌套→扁平转换完成: teleproto=${newRoots.teleproto}, mtcute=${newRoots.mtcute}`);

  return {
    home: parent,
    roots: {
      teleproto: newRoots.teleproto || path.join(parent, FLAT_DIR_NAMES.teleproto[0]),
      mtcute: newRoots.mtcute || path.join(parent, FLAT_DIR_NAMES.mtcute[0]),
    },
    pendingNest: null,
    flat: true,
  };
}

/**
 * Ensure dual-edition layout (flat or nested) under runtime home.
 *
 * Flat layout (default): editions are sibling directories under home.
 *   e.g. /root/telebox + /root/telebox-next (home = /root)
 * No pendingNest is set for flat — no restructuring needed.
 *
 * Nested layout (legacy): editions are subdirs under home.
 *   e.g. ~/telebox/telebox-classic + ~/telebox/telebox-next
 * If the current install is still flat at home root, pendingNest is set
 * and completePendingNest() moves it into a subdir after PM2 stop.
 */
function listPm2CwdsSafe(): string[] {
  try {
    const out = spawnSync("pm2", ["jlist"], {
      encoding: "utf8",
      timeout: 3_000,
    });
    if (out.status !== 0 || !out.stdout) return [];
    const list = JSON.parse(out.stdout) as Array<{ pm2_env?: { pm_cwd?: string } }>;
    return list
      .map((p) => p.pm2_env?.pm_cwd)
      .filter((d): d is string => Boolean(d));
  } catch {
    return [];
  }
}

/**
 * Inspect the current flat or nested layout WITHOUT cloning, installing deps or
 * moving/deleting any user directories. Safe to call on the bot hot path.
 */
export function ensureNestedLayout(
  _options: { prepareMissing?: boolean } = {},
): EditionLayout {
  const home = resolveRuntimeHome();
  const cache = loadPathCache();
  const homeEdition = detectEdition(home);

  const findFlatUnderHome = (version: TeleBoxVersion): string | null => {
    const peer = findFlatPeerEdition(path.join(home, "__probe__"), version);
    if (peer) return peer;
    return homeEdition === version ? home : null;
  };

  const flatTeleFound = findFlatUnderHome("teleproto");
  const flatMtcuteFound = findFlatUnderHome("mtcute");
  const nestedTele = findNestedEdition(home, "teleproto");
  const nestedMtcute = findNestedEdition(home, "mtcute");

  const cwdEdition = (() => {
    try {
      return detectEdition(process.cwd()) ? process.cwd() : null;
    } catch {
      return null;
    }
  })();

  // PM2 cwd fallback is only consulted when cwd is not already a TeleBox repo.
  const pm2Candidates: Partial<Record<TeleBoxVersion, string>> = {};
  if (!findCurrentInstallRoot()) {
    for (const cwd of listPm2CwdsSafe()) {
      const ed = detectEdition(cwd);
      if (ed && !pm2Candidates[ed]) pm2Candidates[ed] = cwd;
    }
  }

  const pickRoot = (version: TeleBoxVersion): string => {
    const cached = cache[version];
    if (cached && isValidRepo(cached, version)) return cached;
    const flatFound = version === "teleproto" ? flatTeleFound : flatMtcuteFound;
    if (flatFound && isValidRepo(flatFound, version)) return flatFound;
    if (cwdEdition && isValidRepo(cwdEdition, version)) return cwdEdition;
    const nested = version === "teleproto" ? nestedTele : nestedMtcute;
    if (nested && isValidRepo(nested, version)) return nested;
    if (pm2Candidates[version] && isValidRepo(pm2Candidates[version]!, version)) {
      return pm2Candidates[version]!;
    }
    return "";
  };

  const teleResolved = pickRoot("teleproto");
  const mtcuteResolved = pickRoot("mtcute");
  const isNestedSubdir = (version: TeleBoxVersion, candidate: string): boolean =>
    Boolean(candidate) &&
    nestedCandidates(home, version).some(
      (n) => path.resolve(n) === path.resolve(candidate),
    );

  const hasNonNestedRoot =
    (teleResolved && !isNestedSubdir("teleproto", teleResolved)) ||
    (mtcuteResolved && !isNestedSubdir("mtcute", mtcuteResolved));
  const flat = Boolean(hasNonNestedRoot || flatTeleFound || flatMtcuteFound);

  // Legacy flat install sitting directly at runtime home root (not nested yet).
  // Keep reporting pendingNest for callers that manage that layout manually, but
  // never move directories here and never let the switch controller move them.
  if (
    homeEdition &&
    (home === path.resolve(teleResolved || home) ||
      home === path.resolve(mtcuteResolved || home))
  ) {
    const isPending =
      (teleResolved && path.resolve(teleResolved) === path.resolve(home)) ||
      (mtcuteResolved && path.resolve(mtcuteResolved) === path.resolve(home));
    if (isPending && !flatTeleFound && !flatMtcuteFound) {
      const pendingNest = { version: homeEdition, from: home };
      const roots: Record<TeleBoxVersion, string> = {
        teleproto: teleResolved || (homeEdition === "teleproto" ? home : path.join(home, FLAT_DIR_NAMES.teleproto[0])),
        mtcute: mtcuteResolved || (homeEdition === "mtcute" ? home : path.join(home, FLAT_DIR_NAMES.mtcute[0])),
      };
      savePathCache({ runtimeHome: home, pendingNest, [homeEdition]: home });
      return { home, roots, pendingNest, flat: false };
    }
  }

  const roots: Record<TeleBoxVersion, string> = {
    teleproto:
      teleResolved ||
      path.join(home, flat ? FLAT_DIR_NAMES.teleproto[0] : PEER_DIR_NAME.teleproto),
    mtcute:
      mtcuteResolved ||
      path.join(home, flat ? FLAT_DIR_NAMES.mtcute[0] : PEER_DIR_NAME.mtcute),
  };

  const pendingNest: PathCache["pendingNest"] | null = null;
  savePathCache({
    runtimeHome: home,
    teleproto: roots.teleproto,
    mtcute: roots.mtcute,
    ...(cache.pendingNest ? { pendingNest: null } : {}),
  });

  return { home, roots, pendingNest, flat };
}
