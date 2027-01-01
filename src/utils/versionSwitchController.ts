#!/usr/bin/env node
/**
 * Standalone version-switch controller.
 *
 * Orchestrates a TeleBox version switch (teleproto ↔ mtcute). It is spawned
 * double-forked by the versionSwitch plugin so that the switch survives a PM2
 * restart/stop of the source bot.
 *
 * Never performs filesystem/git/PM2 side effects at module top level: pure
 * helpers are exported for tests and main() runs only when invoked directly.
 */

import {
  loadSwitchState,
  saveSwitchState,
  DEFAULT_SWITCH_HOME,
  type SwitchNotification,
  resolveExternalSessionPath,
  type TeleBoxVersion,
  type VersionSwitchState,
} from "./versionSwitchState";
import {
  matchPlugins,
  type MatchedPlugin,
  type PluginIndexEntry,
} from "./versionSwitchCore";
import {
  installMatchedPlugins,
  restoreInstalledPlugins,
  executePluginDataMigration,
  restorePluginDataMigration,
  archiveUnmatchedPlugins,
  type InstalledPluginJournal,
  type PluginDataJournal,
} from "./versionSwitchFs";
import { execSync, spawnSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import {
  resolveRepoRoots,
  resolvePluginIndexPath,
  resolveRepoRoot,
  spawnTsxSync,
  pm2StartEdition,
  prepareEdition,
  PEER_DIR_NAME,
  isRunnableRepo,
} from "./versionSwitchPaths";
import { isValidRepo } from "./versionSwitch/paths";
import {
  SwitchProgressReporter,
  markSwitchInProgress,
  clearSwitchInProgress,
  clearRuntimeReadyMarker,
  readRuntimeReadyMarker,
  isPidAlive,
  type RuntimeReadyMarker,
} from "./versionSwitchProgress";

const PM2_NAMES: Record<TeleBoxVersion, string> = {
  teleproto: "telebox",
  mtcute: "telebox-next",
};

export const READY_TIMEOUT_MS = 180_000;
const READY_POLL_MS = 2_000;

/** Built into src/plugin — never install from plugin repo or migrate user copy. */
const SYSTEM_PROVIDED_PLUGINS = new Set(["kitt"]);

// Runtime-only backstop context (assigned inside main; no side effects at load).
let backstopContext: {
  progress: SwitchProgressReporter | null;
  source: TeleBoxVersion | null;
  sourceRoot: string | null;
} = { progress: null, source: null, sourceRoot: null };

// ─── Pure / testable helpers ───────────────────────────────────────────────

/**
 * Plan plugin install/archive. Never clones plugin repos and never calls
 * `.replace` on a null plugins.json path. When either plugin index (or the
 * target plugin repo path) is missing, plugins are TPM-managed: skip cleanly.
 */
export function resolvePluginPlan(opts: {
  sourceIndex: Record<string, PluginIndexEntry> | null;
  targetIndex: Record<string, PluginIndexEntry> | null;
  targetIdxPath: string | null;
  sourceInstalled?: string[];
  targetAvailable?: string[];
}): { install: MatchedPlugin[]; unavailable: string[] } {
  const { sourceIndex, targetIndex, targetIdxPath } = opts;
  if (!sourceIndex || !targetIndex || !targetIdxPath) {
    return { install: [], unavailable: [] };
  }
  const matched = matchPlugins(
    opts.sourceInstalled ?? [],
    sourceIndex,
    targetIndex,
    opts.targetAvailable ?? [],
  );
  return {
    install: matched.install.filter((m) => !SYSTEM_PROVIDED_PLUGINS.has(m.name)),
    unavailable: matched.unavailable.filter(
      (n) => !SYSTEM_PROVIDED_PLUGINS.has(n),
    ),
  };
}

export function targetPluginRepoFromIndex(
  targetIdxPath: string | null,
): string {
  return targetIdxPath ? targetIdxPath.replace(/[\\/]plugins\.json$/, "") : "";
}

export function isTargetReady(
  marker: RuntimeReadyMarker | null,
  opts: {
    version: TeleBoxVersion;
    runId: string;
    notBeforeMs: number;
    isPidAlive: (pid: number) => boolean;
  },
): boolean {
  if (!marker) return false;
  if (marker.version !== opts.version) return false;
  if (!opts.runId || marker.runId !== opts.runId) return false;
  if (typeof marker.writtenAt !== "number" || marker.writtenAt < opts.notBeforeMs) {
    return false;
  }
  if (typeof marker.pid !== "number" || marker.pid <= 0) return false;
  try {
    return opts.isPidAlive(marker.pid);
  } catch {
    return false;
  }
}

export function buildFailureNotification(opts: {
  source: TeleBoxVersion;
  reason: string;
  restartSource: boolean;
  originalNotification: { chatId: number; msgId: number } | null;
}): SwitchNotification | null {
  if (!opts.restartSource || !opts.originalNotification) return null;
  return {
    chatId: opts.originalNotification.chatId,
    msgId: opts.originalNotification.msgId,
    target: opts.source,
    failureReason: opts.reason,
  };
}

export function buildSwitchSummary(opts: {
  source: TeleBoxVersion;
  target: TeleBoxVersion;
  installCount: number;
  unavailable: string[];
  archivedCount: number;
  archiveRoot: string;
  sourceRoot: string;
  targetRoot: string;
}): string {
  const sourceLabel = opts.source === "teleproto" ? "TeleBox" : "TeleBox-Next";
  const targetLabel = opts.target === "teleproto" ? "TeleBox" : "TeleBox-Next";
  const maxList = 40;
  let unmatchedBlock: string;
  if (opts.unavailable.length === 0) {
    unmatchedBlock = "无（全部已匹配迁移）";
  } else {
    const shown = opts.unavailable.slice(0, maxList);
    const more =
      opts.unavailable.length > maxList
        ? `\n…另有 ${opts.unavailable.length - maxList} 个`
        : "";
    unmatchedBlock = shown.map((n) => `• ${n}`).join("\n") + more;
  }
  return [
    "—— 切换结果 ——",
    "",
    "1) 未迁移成功的插件（目标版无对应项，已归档）：",
    unmatchedBlock,
    `归档目录：${opts.archiveRoot}`,
    "",
    `2) 原版本（${sourceLabel}）目录：`,
    opts.sourceRoot,
    "",
    `3) 现在运行（${targetLabel}）目录：`,
    opts.targetRoot,
    "",
    `插件已同步：${opts.installCount} 个`,
  ].join("\n");
}

// ─── PM2 / FS helpers (called only from main) ─────────────────────────────

function getPm2Process(
  name: string,
): { name: string; pid: number; pm2_env?: { status: string } } | undefined {
  try {
    const out = execSync("pm2 jlist", { encoding: "utf8", timeout: 10_000 });
    const list: Array<{ name: string; pid: number; pm2_env?: { status: string } }> =
      JSON.parse(out);
    return list.find((p) => p.name === name);
  } catch {
    return undefined;
  }
}

function runPm2(args: string[], label: string, allowMissing = false): void {
  const result = spawnSync("pm2", args, {
    stdio: "pipe",
    timeout: 30_000,
  });
  const output = `${result.stdout?.toString() ?? ""}${result.stderr?.toString() ?? ""}`;
  if (result.status !== 0) {
    if (
      allowMissing &&
      /not found|doesn't exist|process or namespace not found/i.test(output)
    ) {
      console.log(`[controller] pm2 ${label}: process missing, treated as OK`);
      return;
    }
    throw new Error(`pm2 ${label} failed: ${output || result.error?.message || `status ${result.status}`}`);
  }
  console.log(`[controller] pm2 ${label} OK`);
}

function pm2Stop(name: string): void {
  if (!getPm2Process(name)) {
    console.log(`[controller] pm2 stop ${name}: process missing, treated as OK`);
    return;
  }
  runPm2(["stop", name], `stop ${name}`, true);
}

function isPm2Online(name: string): boolean {
  const proc = getPm2Process(name);
  return proc?.pm2_env?.status === "online" && proc.pid > 0;
}

function loadPluginIndex(
  idxPath: string | null,
): Record<string, PluginIndexEntry> | null {
  if (!idxPath) return null;
  try {
    const raw = fs.readFileSync(idxPath, "utf8");
    return JSON.parse(raw) as Record<string, PluginIndexEntry>;
  } catch {
    return null;
  }
}

function listInstalledPlugins(repoRoot: string): string[] {
  const dir = path.join(repoRoot, "plugins");
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith(".ts"));
}

function listTargetNativePluginNames(pluginRepo: string): string[] {
  if (!pluginRepo || !fs.existsSync(pluginRepo)) return [];
  const names: string[] = [];
  for (const entry of fs.readdirSync(pluginRepo, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (
      entry.name === "outdated" ||
      entry.name === "scripts" ||
      entry.name.startsWith(".")
    ) {
      continue;
    }
    const dir = path.join(pluginRepo, entry.name);
    const impl = path.join(dir, `${entry.name}.ts`);
    if (fs.existsSync(impl)) {
      names.push(entry.name);
      continue;
    }
    try {
      const hasTs = fs
        .readdirSync(dir)
        .some((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"));
      if (hasTs) names.push(entry.name);
    } catch { /* ignore */ }
  }
  return names;
}

function dropUserSpaceSystemPlugins(repoRoot: string): void {
  for (const name of SYSTEM_PROVIDED_PLUGINS) {
    const userFile = path.join(repoRoot, "plugins", `${name}.ts`);
    if (fs.existsSync(userFile)) {
      fs.rmSync(userFile, { force: true });
      console.log(
        `[controller] removed user-space ${name}.ts (now a system plugin)`,
      );
    }
  }
}

const CONVERT_ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

function isConvertNoiseLine(line: string): boolean {
  return (
    line.length === 0 ||
    /^at\s+/.test(line) ||
    line.includes("CommonJS bundles are deprecated") ||
    line.includes("Learn more about switching to ESM") ||
    line.includes("ExperimentalWarning") ||
    /\(node:\d+\)[^\n]*Warning:/.test(line)
  );
}

export function formatSessionConvertError(
  source: string,
  target: string,
  result: {
    status: number | null;
    signal: NodeJS.Signals | string | null;
    error?: Error;
    stdout?: unknown;
    stderr?: unknown;
  },
): string {
  const filterLines = (raw: unknown): string[] =>
    (raw == null ? "" : String(raw))
      .replace(CONVERT_ANSI_RE, "")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => !isConvertNoiseLine(l));

  const stderrLines = filterLines(result.stderr);
  const stdoutLines = filterLines(result.stdout);

  let cause = "";
  const fatalIdx = stderrLines.findIndex((l) =>
    l.includes("[session-convert] Fatal:"),
  );
  if (fatalIdx !== -1) {
    const fatalLines = stderrLines.slice(fatalIdx);
    const marker = "[session-convert] Fatal:";
    fatalLines[0] = fatalLines[0]
      .slice(fatalLines[0].indexOf(marker) + marker.length)
      .trim();
    cause = fatalLines.join(" ");
  } else if (result.error?.message) {
    cause = result.error.message;
  } else if (result.signal) {
    const sigBase =
      result.signal === "SIGKILL"
        ? "signal SIGKILL（可能超过 120s 超时或被系统终止）"
        : `signal ${result.signal}`;
    const tail = stderrLines.slice(-8).join(" ");
    cause = tail ? `${sigBase}: ${tail}` : sigBase;
  } else {
    const tail = stderrLines.slice(-8).join(" ");
    const outTail = stdoutLines.slice(-5).join(" ");
    cause = tail || outTail || `status ${result.status}`;
  }

  const fullCause = cause.replace(/\s+/g, " ").trim() || `status ${result.status}`;
  // Compact long absolute paths in the step-detail window so error codes
  // (e.g. NODE_MODULE_VERSION) remain visible within Telegram's 199-char slice.
  const compactCause = fullCause
    .replace(/'(\/[^'\n]*\/([^'/]+))'/g, (_m, _full: string, base: string) => `'…/${base}'`)
    .replace(/^Error:\s*/, "")
    .replace(/\bThis version of Node\.js requires\b/g, "needs");
  const shortCause =
    compactCause.length > 160 ? compactCause.slice(0, 160) : compactCause;
  const fullPart =
    fullCause.length > 1200 ? `${fullCause.slice(0, 1200)}…` : fullCause;
  return (
    `会话转换 ${source}→${target} 失败: ${shortCause}\n` +
    `原因: ${fullPart}\n` +
    `日志: ${path.join(DEFAULT_SWITCH_HOME, "controller.log")}`
  );
}

export function runSessionConvert(
  repoRoots: Record<TeleBoxVersion, string>,
  source: TeleBoxVersion,
  target: TeleBoxVersion,
): void {
  // Always run conversion under mtcute repo (has @mtcute/convert).
  // Direct node runner avoids run-tsx wrapper precompile + orphan grandchildren.
  const mtcuteRoot = repoRoots.mtcute;
  const script = path.join(
    mtcuteRoot,
    "src",
    "utils",
    "versionSwitchSessionConvert.ts",
  );
  const tmpDir = process.env.TMPDIR || os.tmpdir();
  try {
    fs.mkdirSync(tmpDir, { recursive: true });
  } catch { /* ignore */ }
  console.log(`[controller] Converting session ${source} → ${target} via ${script}`);
  const result = spawnTsxSync(mtcuteRoot, script, {
    cwd: mtcuteRoot,
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    timeout: 120_000,
    killSignal: "SIGKILL",
    env: {
      ...process.env,
      SWITCH_SOURCE: source,
      SWITCH_TARGET: target,
      SWITCH_HOME: DEFAULT_SWITCH_HOME,
      TELEBOX_NON_INTERACTIVE: "1",
      TMPDIR: tmpDir,
      TELEBOX_TELEPROTO_ROOT: repoRoots.teleproto,
      TELEBOX_MTCUTE_ROOT: repoRoots.mtcute,
    },
  });
  try {
    if (result.stdout) process.stdout.write(String(result.stdout));
  } catch { /* ignore */ }
  try {
    if (result.stderr) process.stderr.write(String(result.stderr));
  } catch { /* ignore */ }
  if (result.error || result.signal || result.status !== 0) {
    throw new Error(formatSessionConvertError(source, target, result));
  }
}

// ─── Config helpers ────────────────────────────────────────────────────────

function readJsonConfig(file: string): Record<string, unknown> | null {
  try {
    if (!fs.existsSync(file)) return null;
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    return raw as Record<string, unknown>;
  } catch {
    return null;
  }
}

function findSeedConfig(
  repoRoots: Record<TeleBoxVersion, string>,
  preferVersion?: TeleBoxVersion,
): Record<string, unknown> | null {
  const candidates: string[] = [];
  if (preferVersion) {
    candidates.push(path.join(repoRoots[preferVersion], "config.json"));
  }
  for (const root of Object.values(repoRoots)) {
    candidates.push(path.join(root, "config.json"));
  }
  const home =
    path.dirname(repoRoots.teleproto) === path.dirname(repoRoots.mtcute)
      ? path.dirname(repoRoots.teleproto)
      : process.env.HOME || "/root";
  candidates.push(
    path.join(home, "telebox", "config.json"),
    path.join(home, "telebox-next", "config.json"),
    path.join(home, "telebox-classic", "config.json"),
    path.join(home, "telebox_mtcute", "config.json"),
  );
  const cwdParent = path.dirname(process.cwd());
  for (const name of ["telebox", "telebox-next", "telebox-classic", "telebox_mtcute"]) {
    candidates.push(path.join(cwdParent, name, "config.json"));
  }

  const seen = new Set<string>();
  for (const file of candidates) {
    const resolved = path.resolve(file);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    const cfg = readJsonConfig(resolved);
    if (!cfg) continue;
    const apiId = cfg.api_id ?? cfg.apiId;
    const apiHash = cfg.api_hash ?? cfg.apiHash;
    if (apiId != null && apiHash) {
      console.log(`[controller] Seed config from ${resolved}`);
      return cfg;
    }
  }
  return null;
}

function ensureEditionConfig(
  repoRoots: Record<TeleBoxVersion, string>,
  version: TeleBoxVersion,
  seedFrom?: TeleBoxVersion,
): string {
  const repo = repoRoots[version];
  if (!repo || !fs.existsSync(repo)) {
    throw new Error(`目标版本目录不存在: ${repo || version}`);
  }
  const configPath = path.join(repo, "config.json");
  const existing = readJsonConfig(configPath);
  if (
    existing &&
    (existing.api_id != null || existing.apiId != null) &&
    (existing.api_hash || existing.apiHash)
  ) {
    return configPath;
  }

  const seed = findSeedConfig(
    repoRoots,
    seedFrom ?? (version === "mtcute" ? "teleproto" : "mtcute"),
  );
  if (!seed) {
    throw new Error(
      `目标版本缺少 config.json，且无法从当前版本自动生成凭证。\n` +
        `请确认当前运行中的 TeleBox 目录里有 config.json（含 api_id / api_hash）。\n` +
        `目标路径: ${configPath}`,
    );
  }

  const next: Record<string, unknown> = {
    api_id: seed.api_id ?? seed.apiId,
    api_hash: seed.api_hash ?? seed.apiHash,
  };
  for (const key of [
    "proxy",
    "device_model",
    "system_version",
    "app_version",
    "lang_code",
    "system_lang_code",
  ]) {
    if (seed[key] != null) next[key] = seed[key];
  }
  if (existing?.session) next.session = existing.session;
  if (existing?._switchSessionPath) next._switchSessionPath = existing._switchSessionPath;

  fs.mkdirSync(repo, { recursive: true });
  fs.writeFileSync(configPath, `${JSON.stringify(next, null, 2)}\n`);
  console.log(`[controller] Wrote ${configPath} (auto-seeded api credentials)`);
  return configPath;
}

function clearSwitchSessionMarker(
  repoRoots: Record<TeleBoxVersion, string>,
  version: TeleBoxVersion,
): void {
  const configPath = path.join(repoRoots[version], "config.json");
  if (!fs.existsSync(configPath)) return;
  try {
    const config = JSON.parse(
      fs.readFileSync(configPath, "utf8"),
    ) as Record<string, unknown>;
    if ("_switchSessionPath" in config) {
      delete config._switchSessionPath;
      fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
    }
  } catch { /* ignore */ }
}

function injectSessionConfig(
  repoRoots: Record<TeleBoxVersion, string>,
  version: TeleBoxVersion,
  extPath: string,
): void {
  const configPath = ensureEditionConfig(
    repoRoots,
    version,
    version === "mtcute" ? "teleproto" : "mtcute",
  );
  const config = JSON.parse(
    fs.readFileSync(configPath, "utf8"),
  ) as Record<string, unknown>;

  if (version === "teleproto") {
    config.session = fs.readFileSync(extPath, "utf8").trim();
    fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
    console.log(`[controller] Injected teleproto session into ${configPath}`);
  } else {
    if (!fs.existsSync(extPath)) {
      throw new Error(`外部 session 文件不存在: ${extPath}`);
    }
    config._switchSessionPath = extPath;
    fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
    console.log(`[controller] Injected mtcute session marker → ${extPath}`);
  }
}

// ─── Main orchestration ────────────────────────────────────────────────────

async function main(): Promise<void> {
  // Controller records its own real PID (plugin never writes bootstrap PID).
  try {
    fs.mkdirSync(DEFAULT_SWITCH_HOME, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(DEFAULT_SWITCH_HOME, "controller.pid"),
      String(process.pid),
      { mode: 0o600 },
    );
  } catch (err) {
    console.warn("[controller] failed to write controller.pid:", err);
  }

  const state = loadSwitchState(DEFAULT_SWITCH_HOME);
  const originalNotification = state.pendingNotification
    ? {
        chatId: state.pendingNotification.chatId,
        msgId: state.pendingNotification.msgId,
      }
    : null;

  const skipLogin = process.env.SWITCH_SKIP_LOGIN === "1";
  const envSource = process.env.SWITCH_SOURCE as TeleBoxVersion | undefined;
  const envTarget = process.env.SWITCH_TARGET as TeleBoxVersion | undefined;
  if (
    !envSource ||
    !envTarget ||
    (envSource !== "teleproto" && envSource !== "mtcute") ||
    (envTarget !== "teleproto" && envTarget !== "mtcute")
  ) {
    throw new Error(
      "Controller requires SWITCH_SOURCE + SWITCH_TARGET (session convert).",
    );
  }

  const source = envSource;
  const target = envTarget;
  let extPath = "";
  if (skipLogin) {
    const targetSession = state.sessions[target];
    extPath = resolveExternalSessionPath(target, DEFAULT_SWITCH_HOME) ?? "";
    if (targetSession.kind === "native") {
      extPath = "";
    } else if (!extPath) {
      throw new Error("SWITCH_SKIP_LOGIN set but no session registered for " + target);
    }
  }

  // All path discovery happens inside main() rollback try, never at module load.
  const REPO_ROOTS: Record<TeleBoxVersion, string> = {
    teleproto: "",
    mtcute: "",
  };
  const PLUGIN_INDEX_PATHS: Record<TeleBoxVersion, string | null> = {
    teleproto: null,
    mtcute: null,
  };

  const runId = `${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2, 10)}`;
  const progress = new SwitchProgressReporter(source, target);
  backstopContext = { progress, source, sourceRoot: REPO_ROOTS[source] || null };

  let sourceStopped = false;
  let targetStarted = false;
  let targetConfigPath: string | null = null;
  let targetConfigExisted = false;
  let targetConfigBackup: Buffer | null = null;
  let targetConfigTouched = false;
  let pluginJournal: InstalledPluginJournal | null = null;
  let dataJournal: PluginDataJournal | null = null;

  const backupTargetConfigOnce = (): void => {
    if (targetConfigTouched || !targetConfigPath) return;
    targetConfigTouched = true;
    targetConfigExisted = fs.existsSync(targetConfigPath);
    targetConfigBackup = targetConfigExisted
      ? fs.readFileSync(targetConfigPath)
      : null;
  };

  try {
    Object.assign(REPO_ROOTS, resolveRepoRoots({ prepareMissing: false }));
    backstopContext.sourceRoot = REPO_ROOTS[source] || null;
    await progress.init();
    markSwitchInProgress({ source, target, reason: "controller", pid: process.pid });
    PLUGIN_INDEX_PATHS.teleproto = resolvePluginIndexPath("teleproto");
    PLUGIN_INDEX_PATHS.mtcute = resolvePluginIndexPath("mtcute");

    // ── Step 0: Prepare target (never clone/prepare source) ──
    await progress.set("layout", "running", `准备 ${target}…`);
    const srcRoot =
      (isValidRepo(REPO_ROOTS[source], source) ? REPO_ROOTS[source] : null) ??
      resolveRepoRoot(source);
    if (!isValidRepo(srcRoot, source)) {
      throw new Error(`源版本仓库无效: ${srcRoot} (${source})`);
    }
    REPO_ROOTS[source] = srcRoot;
    backstopContext.sourceRoot = srcRoot;

    const targetRoot = prepareEdition(target);
    REPO_ROOTS[target] = targetRoot;
    if (!isRunnableRepo(targetRoot, target)) {
      throw new Error(`目标版本未就绪: ${targetRoot}`);
    }
    targetConfigPath = path.join(targetRoot, "config.json");
    await progress.set("layout", "done", target);

    // Stop any stale target process BEFORE convert/inject so it cannot hold
    // session SQLite open or overwrite config.json concurrently.
    if (target !== source) pm2Stop(PM2_NAMES[target]);

    // ── Step 1: Session convert (unless skip) ──
    if (skipLogin) {
      await progress.set("convert", "skip", "已有 session");
    } else {
      await progress.set("convert", "running");
      runSessionConvert(REPO_ROOTS, source, target);
      extPath = resolveExternalSessionPath(target, DEFAULT_SWITCH_HOME) ?? "";
      if (!extPath) {
        throw new Error("Session convert succeeded but external session path is missing");
      }
      console.log(`[controller] Converted session ready: ${extPath}`);
      await progress.set("convert", "done");
    }

    // ── Step 2: Match plugins (indices optional; TPM manages plugins) ──
    console.log("[controller] Step 2: Matching plugins...");
    await progress.set("plugins", "running");
    const sourceIndex = loadPluginIndex(PLUGIN_INDEX_PATHS[source]);
    const targetIndex = loadPluginIndex(PLUGIN_INDEX_PATHS[target]);
    const targetIdxPath = PLUGIN_INDEX_PATHS[target];
    const targetPluginRepo = targetPluginRepoFromIndex(targetIdxPath);
    const targetAvailable = targetPluginRepo
      ? listTargetNativePluginNames(targetPluginRepo)
      : [];

    const plan = resolvePluginPlan({
      sourceIndex,
      targetIndex,
      targetIdxPath,
      sourceInstalled: listInstalledPlugins(REPO_ROOTS[source]),
      targetAvailable,
    });
    const install = plan.install;
    const unavailable = plan.unavailable;
    let archivedCount = 0;

    const txId = state.pendingTransaction ?? String(Date.now());
    const backupRoot = path.join(DEFAULT_SWITCH_HOME, "backups", txId);
    const archiveRoot = path.join(
      DEFAULT_SWITCH_HOME,
      "archives",
      `${source}-to-${target}`,
      txId,
    );

    if (!sourceIndex || !targetIndex || !targetIdxPath) {
      console.log(
        "[controller] 插件索引或目标插件仓库路径不可用，跳过插件安装/归档/配置合并（插件由 TPM 管理）",
      );
      await progress.set("plugins", "skip", "插件由 TPM 管理，跳过同步");
      await progress.set("archive", "skip", "跳过");
      await progress.set("configs", "skip", "跳过");
    } else {
      console.log(
        `[controller] Plugins: ${install.length} install, ${unavailable.length} unavailable (archive)`,
      );
      dropUserSpaceSystemPlugins(REPO_ROOTS[source]);
      dropUserSpaceSystemPlugins(REPO_ROOTS[target]);

      if (unavailable.length > 0) {
        await progress.set("archive", "running", `${unavailable.length} 个`);
        const report = archiveUnmatchedPlugins({
          names: unavailable,
          sourceVersion: source,
          targetVersion: target,
          sourcePluginsDir: path.join(REPO_ROOTS[source], "plugins"),
          sourceAssetsRoot: path.join(REPO_ROOTS[source], "assets"),
          archiveRoot,
        });
        archivedCount = report.entries.length;
        await progress.set("archive", "done", `已保存 ${archivedCount} 个`);
      } else {
        await progress.set("archive", "skip", "无");
      }

      if (install.length > 0) {
        pluginJournal = await installMatchedPlugins({
          matches: install,
          targetPluginRepo,
          targetPluginsDir: path.join(REPO_ROOTS[target], "plugins"),
          backupRoot: path.join(backupRoot, "plugins"),
        });
      }
      await progress.set(
        "plugins",
        "done",
        install.length > 0 ? `已同步 ${install.length} 个` : "无需安装",
      );

      // ── Step 3: Migrate plugin data / configs for installed matches ──
      await progress.set("configs", "running");
      const migrateNames = install.map((m) => m.name);
      if (migrateNames.length > 0) {
        dataJournal = executePluginDataMigration({
          plugins: migrateNames,
          sourceAssetsRoot: path.join(REPO_ROOTS[source], "assets"),
          targetAssetsRoot: path.join(REPO_ROOTS[target], "assets"),
          backupRoot: path.join(backupRoot, "assets"),
        });
        await progress.set("configs", "done", `${dataJournal.entries.length} 项`);
      } else {
        await progress.set("configs", "skip", "无配置可合并");
      }
    }

    // ── Step 4: Build FULL summary + state before stopping source ──
    console.log("[controller] Step 4: Marking state and stopping source...");
    await progress.set("stop", "running", "即将离线…");
    const finalSummary = buildSwitchSummary({
      source,
      target,
      installCount: install.length,
      unavailable,
      archivedCount,
      archiveRoot,
      sourceRoot: REPO_ROOTS[source],
      targetRoot: REPO_ROOTS[target],
    });

    const preSwitchState = loadSwitchState(DEFAULT_SWITCH_HOME);
    preSwitchState.activeVersion = target;
    preSwitchState.pendingTransaction = null;
    if (preSwitchState.pendingNotification) {
      const { failureReason: _ignored, ...rest } = preSwitchState.pendingNotification;
      preSwitchState.pendingNotification = { ...rest, summary: finalSummary };
    }
    saveSwitchState(preSwitchState, DEFAULT_SWITCH_HOME);

    // Back up target config bytes BEFORE any injection/seed mutation.
    backupTargetConfigOnce();
    const latestState = loadSwitchState(DEFAULT_SWITCH_HOME);
    const targetSession = latestState.sessions[target];
    if (targetSession.kind === "external" && (extPath || targetSession.path)) {
      injectSessionConfig(REPO_ROOTS, target, extPath || targetSession.path);
    } else {
      console.log(`[controller] Target ${target} uses native session — skipping injection`);
      ensureEditionConfig(REPO_ROOTS, target, source);
      if (target === "mtcute") clearSwitchSessionMarker(REPO_ROOTS, target);
    }

    console.log(
      `[controller] Pre-stop checkpoint: source=${PM2_NAMES[source]} target=${PM2_NAMES[target]} pid=${process.pid}`,
    );
    try {
      fs.writeFileSync(
        path.join(DEFAULT_SWITCH_HOME, "controller.alive"),
        JSON.stringify({ pid: process.pid, at: Date.now(), phase: "pre-stop" }),
        { mode: 0o600 },
      );
    } catch { /* ignore */ }

    // Directories are NEVER moved/flattened/nested during a switch: PM2 --cwd
    // works at the existing flat or nested roots.
    await progress.set("nest", "skip", "保留现有目录布局");

    // Stop source (flag set before call so partial stop failures also restart source).
    sourceStopped = true;
    pm2Stop(PM2_NAMES[source]);
    await progress.set("stop", "done", "源 bot 已离线");

    // ── Step 5: Start target with fresh SWITCH_RUN_ID + cleared marker ──
    console.log("[controller] Step 5: Starting target...");
    await progress.set("start", "running", PM2_NAMES[target]);
    clearRuntimeReadyMarker(DEFAULT_SWITCH_HOME);
    const notBeforeMs = Date.now() - 1_000;
    const savedRunId = process.env.SWITCH_RUN_ID;
    process.env.SWITCH_RUN_ID = runId;
    targetStarted = true;
    try {
      pm2StartEdition(target, REPO_ROOTS[target], runPm2, getPm2Process);
    } finally {
      if (savedRunId !== undefined) process.env.SWITCH_RUN_ID = savedRunId;
      else delete process.env.SWITCH_RUN_ID;
    }
    await progress.set("start", "done");

    // ── Step 6: Wait for real runtime ready marker (not just PM2 status) ──
    console.log("[controller] Step 6: Waiting for target to come online...");
    await progress.set("ready", "running", "等待上线…");
    const deadline = Date.now() + READY_TIMEOUT_MS;
    let ready = false;
    while (Date.now() < deadline) {
      const marker = readRuntimeReadyMarker(DEFAULT_SWITCH_HOME);
      if (
        isPm2Online(PM2_NAMES[target]) &&
        isTargetReady(marker, {
          version: target,
          runId,
          notBeforeMs,
          isPidAlive,
        })
      ) {
        ready = true;
        break;
      }
      await new Promise((r) => setTimeout(r, READY_POLL_MS));
    }
    if (!ready) {
      throw new Error(
        `目标版本 ${target} 在 ${Math.round(READY_TIMEOUT_MS / 1000)} 秒内未完成运行时就绪（session 登录或插件加载可能失败）`,
      );
    }

    console.log(`[controller] ✅ Switch complete: ${source} → ${target}`);
    await progress.set("ready", "done", "已上线");
    await progress.done("目标版本已上线，已完成切换。");
    clearSwitchInProgress(DEFAULT_SWITCH_HOME);
    await progress.close();
  } catch (err) {
    console.error("[controller] Switch failed, rolling back...", err);
    const msg = err instanceof Error ? err.message : String(err);
    try {
      await progress.fail(msg);
    } catch { /* ignore */ }

    // Best-effort plugin/data rollback.
    try {
      if (dataJournal) restorePluginDataMigration(dataJournal);
      if (pluginJournal) restoreInstalledPlugins(pluginJournal);
    } catch (rollbackErr) {
      console.error("[controller] Rollback (plugins/data) failed:", rollbackErr);
    }

    // Restore target config bytes if injection/seed touched it.
    if (targetConfigTouched && targetConfigPath) {
      try {
        if (targetConfigExisted && targetConfigBackup) {
          fs.writeFileSync(targetConfigPath, targetConfigBackup);
        } else if (!targetConfigExisted && fs.existsSync(targetConfigPath)) {
          fs.unlinkSync(targetConfigPath);
        }
        console.log("[controller] Restored target config.json from pre-switch backup");
      } catch (configErr) {
        console.error("[controller] Rollback (target config) failed:", configErr);
      }
    }

    const restartSource = targetStarted || sourceStopped;
    if (restartSource) {
      try {
        pm2Stop(PM2_NAMES[target]);
      } catch (rollbackErr) {
        console.error("[controller] Rollback stop target failed:", rollbackErr);
      }
      try {
        if (isRunnableRepo(REPO_ROOTS[source], source)) {
          pm2StartEdition(source, REPO_ROOTS[source], runPm2, getPm2Process);
        } else {
          console.error("[controller] Source repo not runnable for restart:", REPO_ROOTS[source]);
        }
        const sourceDeadline = Date.now() + 30_000;
        while (Date.now() < sourceDeadline && !isPm2Online(PM2_NAMES[source])) {
          await new Promise((r) => setTimeout(r, 1_000));
        }
        if (isPm2Online(PM2_NAMES[source])) {
          console.log("[controller] ✅ Rollback complete, source restarted and online.");
        } else {
          console.error("[controller] Source restart attempted but PM2 not online yet");
        }
      } catch (rollbackErr) {
        console.error("[controller] Rollback (restart source) failed:", rollbackErr);
      }
    }

    try {
      const failState: VersionSwitchState = loadSwitchState(DEFAULT_SWITCH_HOME);
      failState.activeVersion = source;
      failState.pendingTransaction = null;
      failState.pendingLogin = null;
      failState.stagedSecrets = {};
      failState.pendingNotification = buildFailureNotification({
        source,
        reason: msg,
        restartSource,
        originalNotification: originalNotification ?? (
          failState.pendingNotification
            ? { chatId: failState.pendingNotification.chatId, msgId: failState.pendingNotification.msgId }
            : null
        ),
      });
      saveSwitchState(failState, DEFAULT_SWITCH_HOME);
    } catch (stateErr) {
      console.error("[controller] Failed to save failure state:", stateErr);
    }

    clearSwitchInProgress(DEFAULT_SWITCH_HOME);
    try {
      await progress.close();
    } catch { /* ignore */ }
    process.exit(1);
  }
}

if (require.main === module) {
  main().catch(async (err) => {
    const msg = err instanceof Error ? err.message : String(err);
    console.error("[controller] Fatal:", err);
    try {
      if (backstopContext.progress) await backstopContext.progress.fail(msg);
    } catch { /* ignore */ }
    try {
      const { source, sourceRoot } = backstopContext;
      if (
        source &&
        sourceRoot &&
        isRunnableRepo(sourceRoot, source) &&
        !isPm2Online(PM2_NAMES[source])
      ) {
        pm2StartEdition(source, sourceRoot, runPm2, getPm2Process);
      }
    } catch (restartErr) {
      console.error("[controller] Backstop source restart failed:", restartErr);
    }
    try { clearSwitchInProgress(DEFAULT_SWITCH_HOME); } catch { /* ignore */ }
    process.exit(1);
  });
}
