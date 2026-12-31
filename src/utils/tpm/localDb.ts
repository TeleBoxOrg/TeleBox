import fs from "fs";
import path from "path";
import { createHash } from "crypto";
import { createDirectoryInAssets } from "@utils/pathHelpers";
import { openStore, type Store } from "@utils/lowdbStore";
import type {
  CustomSourceConfig,
  Database,
  PluginRecord,
  RemotePluginsIndex,
} from "./types";
import {
  DEFAULT_USER_AGENT,
  PANEL_USER_AGENT,
  getMergedRemotePluginsIndex,
  type FetchWithRetry,
  type FetchWithRetryOpts,
} from "./remoteIndex";

const PLUGIN_PATH = path.join(process.cwd(), "plugins");

export async function getDatabase(): Promise<Store<Database>> {
  const filePath = path.join(createDirectoryInAssets("tpm"), "plugins.json");
  const db = await openStore<Database>(filePath, {});
  return db;
}

export interface ListLocalPluginFilesOpts {
  pluginPath?: string;
  /** Exclude names starting with "_" (CLI tpm.ts behaviour). */
  excludeUnderscore?: boolean;
  onError?: (err: unknown) => void;
}

/** Local plugin .ts basenames under plugins/ (exclude backups / types). */
export function listLocalPluginFiles(opts?: ListLocalPluginFilesOpts): string[] {
  try {
    const pluginPath = opts?.pluginPath ?? PLUGIN_PATH;
    if (!fs.existsSync(pluginPath)) return [];
    return fs
      .readdirSync(pluginPath)
      .filter(
        (f) =>
          f.endsWith(".ts") &&
          !f.includes("backup") &&
          !f.endsWith(".d.ts") &&
          !f.endsWith(".deployed") &&
          (!opts?.excludeUnderscore || !f.startsWith("_")),
      )
      .map((f) => f.replace(/\.ts$/, ""));
  } catch (err: unknown) {
    opts?.onError?.(err);
    return [];
  }
}

export function hashPluginContent(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

export function isLocallyModifiedPlugin(
  filePath: string,
  currentContent: string,
  record: PluginRecord,
): boolean {
  const localHash = hashPluginContent(currentContent);
  if (record._contentHash) {
    return localHash !== record._contentHash;
  }
  // Legacy records without hash: treat mtime newer than last TPM write as local edit
  try {
    const mtimeMs = fs.statSync(filePath).mtimeMs;
    const updatedAt = record._updatedAt || 0;
    return mtimeMs > updatedAt + 2000;
  } catch {
    return false;
  }
}

export interface RebuildPluginDbDeps {
  /**
   * "cli" (default): tpm.ts behaviour — preserves _contentHash, logs to
   * console, returns 0 without touching db when the catalog fetch throws.
   * "panel": tpmService.ts behaviour — silent, rewrites url/desc/_updatedAt,
   * drops local files with no catalog/old entry.
   */
  mode?: "cli" | "panel";
  /** Inject local plugin basenames (tests). Defaults to listLocalPluginFiles. */
  listLocal?: () => string[];
  /** Inject the merged catalog fetch (tests). */
  getCatalog?: () => Promise<RemotePluginsIndex>;
  fetchIndex?: FetchWithRetry;
  getCustomSourceConfig?: () => Promise<CustomSourceConfig | null>;
  officialUrl?: string;
  userAgent?: string;
  fetchOpts?: FetchWithRetryOpts;
  log?: (msg: string) => void;
  errorLog?: (...args: any[]) => void;
}

/**
 * Always rebuild the installed-plugin DB from disk + remote catalog.
 * Scans plugins/*.ts, fetches remote plugins.json, and writes a fresh
 * record set so tpm ls / update always reflect reality.
 */
export async function rebuildPluginDb(
  db: Store<Database>,
  deps?: RebuildPluginDbDeps,
): Promise<number> {
  const mode = deps?.mode ?? "cli";
  const log: (msg: string) => void =
    deps?.log ?? (mode === "cli" ? (msg: string) => console.log(msg) : () => {});
  const errorLog: (...args: any[]) => void =
    deps?.errorLog ??
    (mode === "cli" ? (...args: any[]) => console.error(...args) : () => {});

  const loadCatalog = async (): Promise<RemotePluginsIndex> => {
    if (deps?.getCatalog) return deps.getCatalog();
    return getMergedRemotePluginsIndex({
      label: mode,
      userAgent:
        deps?.userAgent ??
        (mode === "panel" ? PANEL_USER_AGENT : DEFAULT_USER_AGENT),
      officialUrl: deps?.officialUrl,
      log: deps?.log,
      fetchIndex: deps?.fetchIndex,
      getCustomSourceConfig: deps?.getCustomSourceConfig,
      fetchOpts: deps?.fetchOpts,
    });
  };

  if (mode === "panel") {
    const local = new Set(
      deps?.listLocal ? deps.listLocal() : listLocalPluginFiles(),
    );
    let catalog: RemotePluginsIndex = {};
    try {
      catalog = await loadCatalog();
    } catch {
      /* keep old */
    }
    const next: Database = {};
    for (const name of local) {
      const remote = catalog[name];
      const old = db.data[name];
      if (remote) {
        next[name] = {
          url: remote.url,
          desc: remote.desc,
          _updatedAt: old?._updatedAt || Date.now(),
        };
      } else if (old) {
        next[name] = old;
      }
    }
    db.data = next;
    await db.write();
    return Object.keys(next).length;
  }

  const localNames = deps?.listLocal
    ? deps.listLocal()
    : listLocalPluginFiles({
        excludeUnderscore: true,
        onError: (err) => console.error("[TPM] 读取本地插件目录失败:", err),
      });
  let catalog: RemotePluginsIndex;
  try {
    catalog = await loadCatalog();
  } catch (error: unknown) {
    errorLog("[TPM] 获取远程插件目录失败，重建使用旧记录:", error);
    // keep existing data on network failure
    return 0;
  }

  const now = Date.now();
  const oldData = JSON.parse(JSON.stringify(db.data));
  db.data = {};

  for (const name of localNames) {
    const entry = catalog[name];
    if (entry?.url) {
      db.data[name] = {
        url: entry.url,
        desc: entry.desc || oldData[name]?.desc || "暂无描述",
        _updatedAt: oldData[name]?._updatedAt || now,
        ...(oldData[name]?._contentHash
          ? { _contentHash: oldData[name]._contentHash }
          : {}),
      };
    } else if (oldData[name]) {
      // local plugin has no remote match — keep old record
      db.data[name] = { ...oldData[name] };
      log(`[TPM] 本地插件 ${name} 无远程记录，保留旧记录`);
    } else {
      log(`[TPM] 本地插件 ${name} 无远程记录且无旧记录，跳过`);
    }
  }

  await db.write();
  log(
    `[TPM] 插件数据库已重建: ${Object.keys(db.data).length} 条记录 (${localNames.length} 个本地文件)`,
  );
  return Object.keys(db.data).length;
}
