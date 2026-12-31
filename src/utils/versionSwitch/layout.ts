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
  isValidRepo,
  loadPathCache,
  resolveRuntimeHome,
  savePathCache,
} from "./paths";
import { cloneEdition, ensureNpmInstall } from "./install";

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
export function ensureNestedLayout(
  options: { prepareMissing?: boolean } = {},
): EditionLayout {
  const prepareMissing = options.prepareMissing === true;
  const home = resolveRuntimeHome();
  const cache = loadPathCache();
  let pendingNest: PathCache["pendingNest"] | null = cache.pendingNest ?? null;

  // ── Detect layout: flat (sibling dirs) vs nested (subdirs under home) ──

  // Check for nested editions under home
  const nestedTele =
    findNestedEdition(home, "teleproto") ??
    path.join(home, PEER_DIR_NAME.teleproto);
  const nestedMtcute =
    findNestedEdition(home, "mtcute") ?? path.join(home, PEER_DIR_NAME.mtcute);

  const teleReady = isValidRepo(nestedTele, "teleproto");
  const mtcuteReady = isValidRepo(nestedMtcute, "mtcute");

  // Check for flat editions: home itself could be a flat edition root,
  // or editions could be sibling dirs under home.
  const homeEdition = detectEdition(home);

  // Find flat peer editions by scanning home dir for sibling repos
  const flatTele = findFlatPeerEdition(path.join(home, "__probe__"), "teleproto");
  const flatMtcute = findFlatPeerEdition(path.join(home, "__probe__"), "mtcute");
  // Also check if home itself is a flat edition
  const flatHomeTele = homeEdition === "teleproto" ? home : null;
  const flatHomeMtcute = homeEdition === "mtcute" ? home : null;

  // Determine the actual flat paths for each edition
  const flatTeleRoot = flatTele ?? flatHomeTele;
  const flatMtcuteRoot = flatMtcute ?? flatHomeMtcute;

  // Is this a flat layout? (at least one edition found as a flat sibling/home)
  // If flat path equals nested path for a version, it's not a nested edition.
  // If BOTH flat and nested exist for a version, prefer flat (flat is the default).
  const flatTeleEqualsNested = flatTeleRoot === nestedTele;
  const flatMtcuteEqualsNested = flatMtcuteRoot === nestedMtcute;
  const hasFlatTele = Boolean(flatTeleRoot);
  const hasFlatMtcute = Boolean(flatMtcuteRoot);
  const teleReadyEffective = teleReady && !flatTeleEqualsNested && !hasFlatTele;
  const mtcuteReadyEffective = mtcuteReady && !flatMtcuteEqualsNested && !hasFlatMtcute;
  const isFlat =
    Boolean(flatTeleRoot || flatMtcuteRoot) &&
    !(teleReadyEffective || mtcuteReadyEffective); // not nested

  // ── Flat layout: no nesting needed ──
  if (isFlat) {
    // Determine roots: flat paths for found editions, sibling paths for missing
    const roots: Record<TeleBoxVersion, string> = {
      teleproto: flatTeleRoot ?? path.join(home, FLAT_DIR_NAMES.teleproto[0]),
      mtcute: flatMtcuteRoot ?? path.join(home, FLAT_DIR_NAMES.mtcute[0]),
    };

    // Prefer flat paths over cached paths: if a flat edition was found,
    // use it. Only fall back to cache if no flat edition exists.
    const latest = loadPathCache();
    if (flatTeleRoot && isValidRepo(flatTeleRoot, "teleproto")) {
      roots.teleproto = flatTeleRoot;
    } else if (latest.teleproto && isValidRepo(latest.teleproto, "teleproto")) {
      roots.teleproto = latest.teleproto;
    }
    if (flatMtcuteRoot && isValidRepo(flatMtcuteRoot, "mtcute")) {
      roots.mtcute = flatMtcuteRoot;
    } else if (latest.mtcute && isValidRepo(latest.mtcute, "mtcute")) {
      roots.mtcute = latest.mtcute;
    }

    // Clear any stale pendingNest from a previous nested attempt
    if (pendingNest) {
      pendingNest = null;
      savePathCache({ pendingNest: null });
    }

    savePathCache({
      runtimeHome: home,
      teleproto: roots.teleproto,
      mtcute: roots.mtcute,
    });

    // Clean up stale nested directories when flat layout is active
    // e.g. if /root/telebox (flat) is used, remove stale /root/telebox-classic (nested)
    for (const version of ["teleproto", "mtcute"] as const) {
      const nestedPath = path.join(home, PEER_DIR_NAME[version]);
      const flatPath = roots[version];
      if (
        nestedPath !== flatPath &&
        fs.existsSync(nestedPath) &&
        isValidRepo(nestedPath, version)
      ) {
        console.log(
          `[versionSwitch] 清理过时的嵌套目录: ${nestedPath} (扁平版已用 ${flatPath})`,
        );
        try {
          fs.rmSync(nestedPath, { recursive: true, force: true });
        } catch (e) {
          console.log(`[versionSwitch] 清理失败 (非致命): ${nestedPath}`);
        }
      }
    }

    // Prepare missing editions as flat siblings if requested
    if (prepareMissing) {
      for (const version of ["teleproto", "mtcute"] as const) {
        if (isValidRepo(roots[version], version)) continue;
        const flatDest = path.join(home, FLAT_DIR_NAMES[version][0]);
        if (isValidRepo(flatDest, version)) {
          roots[version] = flatDest;
          savePathCache({ [version]: flatDest, runtimeHome: home });
          continue;
        }
        if (!fs.existsSync(flatDest) || fs.readdirSync(flatDest).length === 0) {
          console.log(
            `[versionSwitch] 准备 ${FLAT_DIR_NAMES[version][0]} → ${flatDest}`,
          );
          cloneEdition(version, flatDest);
          ensureNpmInstall(flatDest, FLAT_DIR_NAMES[version][0]);
        } else if (fs.existsSync(path.join(flatDest, "package.json"))) {
          ensureNpmInstall(flatDest, FLAT_DIR_NAMES[version][0]);
        }
        if (isValidRepo(flatDest, version)) {
          roots[version] = flatDest;
          savePathCache({ [version]: flatDest, runtimeHome: home });
        }
      }
    }

    return { home, roots, pendingNest: null, flat: true };
  }

  // ── Nested layout (legacy) ──
  // Flat install still at home root — needs nesting after PM2 stop
  if (homeEdition && !teleReady && !mtcuteReady) {
    pendingNest = { version: homeEdition, from: home };
    savePathCache({
      runtimeHome: home,
      pendingNest,
      // temporary: use flat home as this edition until nest completes
      [homeEdition]: home,
    });
  } else if (homeEdition && homeEdition === "teleproto" && !teleReady) {
    pendingNest = { version: "teleproto", from: home };
    savePathCache({ runtimeHome: home, pendingNest, teleproto: home });
  } else if (homeEdition && homeEdition === "mtcute" && !mtcuteReady) {
    pendingNest = { version: "mtcute", from: home };
    savePathCache({ runtimeHome: home, pendingNest, mtcute: home });
  }

  // Ensure both edition dirs exist (peer clone into home/telebox-xx)
  for (const version of ["teleproto", "mtcute"] as const) {
    const dest = path.join(home, PEER_DIR_NAME[version]);
    const isPendingFlat =
      pendingNest?.version === version &&
      path.resolve(pendingNest.from) === path.resolve(home);

    if (isPendingFlat) {
      // still flat at home — don't clone over it
      continue;
    }

    if (isValidRepo(dest, version)) {
      savePathCache({ [version]: dest, runtimeHome: home });
      continue;
    }

    // Cached path elsewhere?
    const cached = loadPathCache()[version];
    if (cached && isValidRepo(cached, version) && cached !== dest) {
      // Prefer nested under home: if dest empty/missing, we could leave external
      // but user asked for everything under runtime home — clone into dest
    }

    if (!prepareMissing) {
      // Plugin path: never block the bot on git clone / npm install
      if (isValidRepo(dest, version)) {
        savePathCache({ [version]: dest, runtimeHome: home });
      }
      continue;
    }

    if (!fs.existsSync(dest) || fs.readdirSync(dest).length === 0) {
      console.log(
        `[versionSwitch] 在运行时目录下准备 ${PEER_DIR_NAME[version]}`,
      );
      cloneEdition(version, dest);
      ensureNpmInstall(dest, PEER_DIR_NAME[version]);
    } else if (fs.existsSync(path.join(dest, "package.json"))) {
      ensureNpmInstall(dest, PEER_DIR_NAME[version]);
    }

    if (isValidRepo(dest, version)) {
      savePathCache({ [version]: dest, runtimeHome: home });
    }
  }

  // Resolve roots for this moment (flat source may still be `home`)
  const roots: Record<TeleBoxVersion, string> = {
    teleproto: isValidRepo(nestedTele, "teleproto")
      ? nestedTele
      : homeEdition === "teleproto"
        ? home
        : nestedTele,
    mtcute: isValidRepo(nestedMtcute, "mtcute")
      ? nestedMtcute
      : homeEdition === "mtcute"
        ? home
        : nestedMtcute,
  };

  // Fix roots from cache if valid
  const latest = loadPathCache();
  if (latest.teleproto && isValidRepo(latest.teleproto, "teleproto")) {
    roots.teleproto = latest.teleproto;
  }
  if (latest.mtcute && isValidRepo(latest.mtcute, "mtcute")) {
    roots.mtcute = latest.mtcute;
  }

  // Validate peer exists for switch target
  for (const version of ["teleproto", "mtcute"] as const) {
    if (!isValidRepo(roots[version], version)) {
      // try force prepare nested (non-pending)
      if (!(pendingNest?.version === version && roots[version] === home)) {
        const dest = path.join(home, PEER_DIR_NAME[version]);
        cloneEdition(version, dest);
        ensureNpmInstall(dest, PEER_DIR_NAME[version]);
        if (isValidRepo(dest, version)) {
          roots[version] = dest;
          savePathCache({ [version]: dest, runtimeHome: home });
        }
      }
    }
  }

  savePathCache({
    runtimeHome: home,
    teleproto: roots.teleproto,
    mtcute: roots.mtcute,
    ...(pendingNest ? { pendingNest } : {}),
  });

  return { home, roots, pendingNest, flat: false };
}
