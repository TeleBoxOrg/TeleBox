import { spawnSync } from "child_process";
import fs from "fs";
import path from "path";
import type { TeleBoxVersion } from "../versionSwitchCore";
import { DEFAULT_SWITCH_HOME } from "../versionSwitchState";

/** Canonical edition folder names under runtime home. */
export const PEER_DIR_NAME: Record<TeleBoxVersion, string> = {
  teleproto: "telebox-classic",
  mtcute: "telebox-next",
};

/** Legacy folder names still accepted when resolving existing installs. */
const LEGACY_PEER_DIR_NAMES: Record<TeleBoxVersion, string[]> = {
  teleproto: ["telebox-teleproto", "telebox-classic"],
  mtcute: ["telebox-mtcute", "telebox_mtcute", "TeleBox_M", "telebox-next"],
};

/** Canonical flat directory names for each edition (sibling dirs, not under a runtime home). */
export const FLAT_DIR_NAMES: Record<TeleBoxVersion, string[]> = {
  teleproto: ["telebox", "telebox-classic"],
  mtcute: ["telebox-next", "telebox_mtcute"],
};

/** Check if a directory name is a flat install name for an edition. */
function isFlatDirName(base: string, version: TeleBoxVersion): boolean {
  return FLAT_DIR_NAMES[version].includes(base);
}

/** Find a flat (sibling) peer edition by scanning parent directory. */
export function findFlatPeerEdition(currentRepo: string, peerVersion: TeleBoxVersion): string | null {
  const parent = path.dirname(currentRepo);
  const currentBase = path.basename(currentRepo);
  for (const name of FLAT_DIR_NAMES[peerVersion]) {
    if (name === currentBase) continue; // can't be own peer
    const candidate = path.join(parent, name);
    if (isValidRepo(candidate, peerVersion)) return candidate;
  }
  return null;
}

function isEditionSubdirName(base: string): boolean {
  return (
    base === PEER_DIR_NAME.teleproto ||
    base === PEER_DIR_NAME.mtcute ||
    LEGACY_PEER_DIR_NAMES.teleproto.includes(base) ||
    LEGACY_PEER_DIR_NAMES.mtcute.includes(base)
  );
}

export function nestedCandidates(home: string, version: TeleBoxVersion): string[] {
  const names = [
    PEER_DIR_NAME[version],
    ...LEGACY_PEER_DIR_NAMES[version],
  ];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const name of names) {
    if (seen.has(name)) continue;
    seen.add(name);
    out.push(path.join(home, name));
  }
  return out;
}

export function findNestedEdition(home: string, version: TeleBoxVersion): string | null {
  for (const candidate of nestedCandidates(home, version)) {
    if (isValidRepo(candidate, version)) return candidate;
  }
  return null;
}

const PATH_CACHE_FILE = path.join(DEFAULT_SWITCH_HOME, "paths.json");

export interface PathCache {
  runtimeHome?: string;
  teleproto?: string;
  mtcute?: string;
  teleprotoPlugins?: string;
  mtcutePlugins?: string;
  /** Nested layout: flat install still needs move into PEER_DIR_NAME after PM2 stop. */
  pendingNest?: {
    version: TeleBoxVersion;
    from: string;
  } | null;
}

export interface EditionLayout {
  home: string;
  roots: Record<TeleBoxVersion, string>;
  /** Call after source PM2 is stopped if set (nested layout only). */
  pendingNest: PathCache["pendingNest"] | null;
  /** true = sibling dirs (flat), false = nested under home. */
  flat: boolean;
}

/** Backward-compat alias. */
export type NestedLayout = EditionLayout;

export function readJsonSafe(file: string): Record<string, unknown> | null {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function loadPathCache(): PathCache {
  const raw = readJsonSafe(PATH_CACHE_FILE);
  if (!raw) return {};
  const out: PathCache = {};
  for (const key of [
    "runtimeHome",
    "teleproto",
    "mtcute",
    "teleprotoPlugins",
    "mtcutePlugins",
  ] as const) {
    const value = raw[key];
    if (typeof value === "string" && value.trim()) {
      out[key] = path.resolve(value);
    }
  }
  const pending = raw.pendingNest;
  if (pending && typeof pending === "object" && !Array.isArray(pending)) {
    const p = pending as Record<string, unknown>;
    if (
      (p.version === "teleproto" || p.version === "mtcute") &&
      typeof p.from === "string"
    ) {
      out.pendingNest = {
        version: p.version,
        from: path.resolve(p.from),
      };
    }
  }
  return out;
}

export function savePathCache(patch: Partial<PathCache> & { pendingNest?: PathCache["pendingNest"] | null }): void {
  try {
    const prev = loadPathCache();
    const next: PathCache = { ...prev };
    for (const [k, v] of Object.entries(patch)) {
      if (k === "pendingNest" && v === null) {
        delete next.pendingNest;
      } else if (v !== undefined && v !== null) {
        (next as Record<string, unknown>)[k] = v;
      }
    }
    fs.mkdirSync(path.dirname(PATH_CACHE_FILE), { recursive: true, mode: 0o700 });
    const tmp = `${PATH_CACHE_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, PATH_CACHE_FILE);
  } catch (err) {
    console.warn(
      "[versionSwitch] failed to write path cache:",
      err instanceof Error ? err.message : err,
    );
  }
}

function packageDeps(repo: string): Record<string, string> {
  const pkg = readJsonSafe(path.join(repo, "package.json"));
  if (!pkg) return {};
  const deps = (pkg.dependencies as Record<string, string> | undefined) ?? {};
  const dev = (pkg.devDependencies as Record<string, string> | undefined) ?? {};
  return { ...dev, ...deps };
}

/** Detect edition by package.json deps + run-tsx. */
export function detectEdition(repo: string): TeleBoxVersion | null {
  if (!fs.existsSync(path.join(repo, "package.json"))) return null;
  if (!fs.existsSync(path.join(repo, "scripts", "run-tsx.cjs"))) return null;
  const deps = packageDeps(repo);
  const hasTeleproto = "teleproto" in deps;
  const hasMtcute = "@mtcute/node" in deps || "@mtcute/core" in deps;
  if (hasTeleproto && !hasMtcute) return "teleproto";
  if (hasMtcute && !hasTeleproto) return "mtcute";
  if (hasMtcute) return "mtcute";
  if (hasTeleproto) return "teleproto";
  return null;
}

export function isValidRepo(repo: string, version: TeleBoxVersion): boolean {
  try {
    if (!fs.existsSync(repo) || !fs.statSync(repo).isDirectory()) return false;
  } catch {
    return false;
  }
  return detectEdition(repo) === version;
}

/** True when node_modules has real packages (not a placeholder .gitkeep). */
export function hasUsableNodeModules(repo: string): boolean {
  const nm = path.join(repo, "node_modules");
  if (!fs.existsSync(nm)) return false;
  try {
    const entries = fs.readdirSync(nm).filter(
      (e) => e !== ".gitkeep" && e !== ".package-lock.json" && !e.startsWith("."),
    );
    // Need at least one real package dir
    return entries.some((e) => {
      try {
        return fs.statSync(path.join(nm, e)).isDirectory();
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
}

/** Repo is cloned AND dependencies installed — safe to run. */
export function isRunnableRepo(repo: string, version: TeleBoxVersion): boolean {
  return isValidRepo(repo, version) && hasUsableNodeModules(repo);
}

/** Current process install root (PM2 --cwd, npm start, etc.). */
export function findCurrentInstallRoot(): string | null {
  const candidates = [
    process.cwd(),
    path.resolve(__dirname, "..", "..", ".."),
    path.resolve(__dirname, "..", "..", "..", ".."),
  ];
  for (const candidate of candidates) {
    if (detectEdition(candidate)) return path.resolve(candidate);
  }
  return null;
}

function listPm2Cwds(): string[] {
  try {
    const out = spawnSync("pm2", ["jlist"], {
      encoding: "utf8",
      timeout: 10_000,
    });
    if (out.status !== 0 || !out.stdout) return [];
    const list = JSON.parse(out.stdout) as Array<{
      pm2_env?: { pm_cwd?: string };
    }>;
    return list
      .map((p) => p.pm2_env?.pm_cwd)
      .filter((d): d is string => Boolean(d));
  } catch {
    return [];
  }
}

/**
 * Runtime home = directory that owns both editions.
 * - Nested: ~/telebox containing telebox-classic + telebox-next
 * - Flat:   /root containing telebox + telebox-next (home = parent)
 */
export function resolveRuntimeHome(): string {
  const cache = loadPathCache();
  if (cache.runtimeHome && fs.existsSync(cache.runtimeHome)) {
    // Validate cached home: check if it has nested edition subdirs or flat siblings
    const nestedTele = findNestedEdition(cache.runtimeHome, "teleproto");
    const nestedMtcute = findNestedEdition(cache.runtimeHome, "mtcute");
    if (nestedTele || nestedMtcute) {
      // Nested layout confirmed — cached home is correct
      return cache.runtimeHome;
    }
    // Check if home itself is a flat edition (old cache pointed at flat root)
    const homeEdition = detectEdition(cache.runtimeHome);
    if (homeEdition) {
      const base = path.basename(cache.runtimeHome);
      if (isFlatDirName(base, homeEdition)) {
        // Flat install — home should be parent, not the repo itself
        const parent = path.dirname(cache.runtimeHome);
        savePathCache({ runtimeHome: parent });
        return parent;
      }
      // Not a recognized flat name — keep as-is (could be a custom dir)
      return cache.runtimeHome;
    }
    // Cached home has no editions — check if cached edition paths are valid flat siblings
    if (cache.teleproto && isValidRepo(cache.teleproto, "teleproto") &&
        cache.mtcute && isValidRepo(cache.mtcute, "mtcute")) {
      // Both cached paths are valid — keep cached home if both paths are under it
      // or if they're siblings under the parent
      return cache.runtimeHome;
    }
    // Cache is stale — fall through to detection
  }

  const current = findCurrentInstallRoot();
  if (current) {
    const base = path.basename(current);
    if (isEditionSubdirName(base)) {
      // Nested layout: home is parent
      const home = path.dirname(current);
      savePathCache({ runtimeHome: home });
      return home;
    }
    // Flat install: home is parent (so both siblings are under it)
    const home = path.dirname(current);
    savePathCache({ runtimeHome: home });
    return home;
  }

  for (const cwd of listPm2Cwds()) {
    const edition = detectEdition(cwd);
    if (!edition) continue;
    const base = path.basename(cwd);
    if (isEditionSubdirName(base)) {
      const home = path.dirname(cwd);
      savePathCache({ runtimeHome: home });
      return home;
    }
    // Flat install: home is parent
    const home = path.dirname(cwd);
    savePathCache({ runtimeHome: home });
    return home;
  }

  throw new Error("无法定位 TeleBox 运行时目录（runtime home）");
}
