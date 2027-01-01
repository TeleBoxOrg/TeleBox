/**
 * 版本切换插件 (teleproto/gramjs)
 *
 * 命令：
 *   .switch go       — 切到另一个版本（session 直转，不重新登录）
 *   .switch status   — 查看状态
 *
 * 两边互切都用 go；不需要 revert。
 * Session：@mtcute/convert 离线互转。
 * 插件：目标版本有的会安装并合并配置；没有的会归档保存。
 */
import { Plugin } from "@utils/pluginBase";
import { Api } from "teleproto";
import { getPrefixes } from "@utils/prefixes";
import {
  loadSwitchState,
  saveSwitchState,
  DEFAULT_SWITCH_HOME,
} from "@utils/versionSwitchState";
import type { TeleBoxVersion } from "@utils/versionSwitchState";
import fs from "fs";
import path from "path";
import {
  resolveRepoRoot,
  spawnTsxDetached,
} from "@utils/versionSwitchPaths";
import { markSwitchInProgress, clearSwitchInProgress, 
  resolveTeleprotoChatId,
  readProgressSnapshot,
  clearProgressSnapshot,
  isSwitchInProgress,
} from "@utils/versionSwitchProgress";
import { htmlEscape } from "@utils/htmlEscape";

const prefixes = getPrefixes();
const mainPrefix = prefixes[0];

const EMOJI: Record<string, string> = {
  teleproto: "🟦",
  mtcute: "🟧",
};

function label(v: TeleBoxVersion): string {
  return v === "teleproto" ? "TeleBox" : "TeleBox-Next";
}

function detectCurrentVersion(): TeleBoxVersion {
  return "teleproto";
}

function hasTeleprotoNativeSession(): boolean {
  try {
    const configPath = path.join(resolveRepoRoot("teleproto"), "config.json");
    const config = JSON.parse(fs.readFileSync(configPath, "utf8")) as {
      session?: string;
    };
    return Boolean(config.session && String(config.session).trim().length > 10);
  } catch {
    return false;
  }
}

const T = {
  help: () =>
    [
      `🔄 版本切换`,
      ``,
      `在 TeleBox 和 TeleBox-Next 之间切换。`,
      `session 直接转换，不用重新登录。`,
      `两版默认放在同级目录：telebox 与 telebox-next（或 telebox-classic）。`,
      `直接使用现有安装目录（扁平或嵌套均可），不移动仓库目录。`,
      ``,
      `两个子命令：`,
      ``,
      `1. <code>${mainPrefix}switch go</code>`,
      `• 立刻切到另一个版本`,
      `• 自动：转换 session → 同步插件/配置 → 重启目标版本`,
      `• 另一边没有的插件会归档到本机，不会丢`,
      `• bot 会短暂离线几秒，完成后本条消息会更新`,
      ``,
      `2. <code>${mainPrefix}switch status</code>`,
      `• 查看当前运行的是哪个版本`,
      `• 显示另一边版本名称`,
      `• 不切换，只看状态`,
      ``,
      `再切回去：再发一次 <code>${mainPrefix}switch go</code> 即可。`,
    ].join("\n"),

  status: (state: ReturnType<typeof loadSwitchState>) => {
    const current = detectCurrentVersion();
    const other: TeleBoxVersion = current === "teleproto" ? "mtcute" : "teleproto";
    const lines = [
      `📊 版本状态`,
      ``,
      `当前运行： ${EMOJI[current]} ${label(current)}`,
      `另一边： ${EMOJI[other]} ${label(other)}`,
      ``,
      `切过去：<code>${mainPrefix}switch go</code>`,
      `再看状态：<code>${mainPrefix}switch status</code>`,
    ];
    if (state.activeVersion) {
      lines.push(
        ``,
        `上次切换到：${EMOJI[state.activeVersion]} ${label(state.activeVersion)}`,
      );
    }
    return lines.join("\n");
  },

  goSwitching: (target: TeleBoxVersion) =>
    [
      `🚀 正在切换到 ${EMOJI[target]} ${label(target)}`,
      ``,
      `本条消息会实时更新每一步进度：`,
      `• 准备目标版本（首次会下载依赖，可能较久）`,
      `• 转换 session / 同步插件 / 合并配置`,
      `• 停止当前版本 → 启动目标版本`,
      ``,
      `切换过程中 bot 会短暂离线，进度会尽量实时更新。`,
    ].join("\n"),

  goNoSourceSession: () =>
    [
      `❌ 当前没有可用的 session`,
      ``,
      `请先正常登录当前版本，再发 <code>${mainPrefix}switch go</code>。`,
    ].join("\n"),

  legacyRemoved: () =>
    [
      `ℹ️ 现在只有两个命令：`,
      ``,
      `<code>${mainPrefix}switch go</code> — 切到另一个版本`,
      `<code>${mainPrefix}switch status</code> — 查看状态`,
      ``,
      `不用 login / code / pwd / revert。`,
    ].join("\n"),

  unknownSub: (sub: string) =>
    `不知道 <code>${htmlEscape(sub)}</code> 是什么命令。\n\n` + T.help(),
};

function spawnController(source: TeleBoxVersion, target: TeleBoxVersion): void {
  // Run controller from SOURCE edition (always installed + deps ready).
  // Target may not exist yet — controller prepares it with live progress.
  // Never spawn bare "npx" (ENOENT under PM2).
  const repoRoot = resolveRepoRoot(source);
  const logDir = DEFAULT_SWITCH_HOME;
  fs.mkdirSync(logDir, { recursive: true, mode: 0o700 });
  const logPath = path.join(logDir, "controller.log");
  const logFd = fs.openSync(logPath, "a");
  fs.writeSync(
    logFd,
    `\n==== switch ${source} → ${target} @ ${new Date().toISOString()} ====\n`,
  );
  const pidFile = path.join(logDir, "controller.pid");
  const child = spawnTsxDetached(
    repoRoot,
    path.join(repoRoot, "src", "utils", "versionSwitchController.ts"),
    {
      cwd: repoRoot,
      detached: true,
      stdio: ["ignore", logFd, logFd],
      env: {
        ...process.env,
        SWITCH_SKIP_LOGIN: "0",
        SWITCH_SOURCE: source,
        SWITCH_TARGET: target,
        TELEBOX_NON_INTERACTIVE: "1",
        SWITCH_CONTROLLER_PID_FILE: pidFile,
      },
    },
  );
  let logFdClosed = false;
  const closeLogFd = () => {
    if (logFdClosed) return;
    logFdClosed = true;
    try {
      fs.closeSync(logFd);
    } catch {
      /* ignore */
    }
  };
  child.once("exit", closeLogFd);
  child.once("error", closeLogFd);
  // Bootstrap exits immediately after spawning the double-forked controller;
  // it writes the real controller PID to SWITCH_CONTROLLER_PID_FILE itself.
  child.unref();
  console.log(`[switch] controller bootstrap spawned pid=${child.pid} log=${logPath}`);
}

const plugin = new (class extends Plugin {
  name = "switch";
  description = "版本切换：.switch go 直切另一版本（session 转换，插件配置迁移）";

  cmdHandlers: Record<string, (msg: Api.Message) => Promise<void>> = {
    switch: async (msg) => {
      const text = msg.message || "";
      const parts = text.split(/\s+/);
      const sub = (parts[1] || "").toLowerCase();

      if (!sub || sub === "help") {
        await msg.edit({ text: T.help(), parseMode: "html" });
        return;
      }
      if (sub === "status") {
        await msg.edit({ text: T.status(loadSwitchState(DEFAULT_SWITCH_HOME)), parseMode: "html" });
        return;
      }
      if (
        sub === "login" ||
        sub === "code" ||
        sub === "pwd" ||
        sub === "password" ||
        sub === "revert"
      ) {
        await msg.edit({ text: T.legacyRemoved(), parseMode: "html" });
        return;
      }
      if (sub === "go") {
        await this.handleGo(msg);
        return;
      }
      await msg.edit({ text: T.unknownSub(sub), parseMode: "html" });
    },
  };

  private async handleGo(msg: Api.Message): Promise<void> {
    // Prevent multiple simultaneous switches
    if (isSwitchInProgress(DEFAULT_SWITCH_HOME)) {
      await msg.edit({ text: "⚠️ 版本切换已在进行中，请等待完成后再试。" });
      return;
    }

    const current = detectCurrentVersion();
    const target: TeleBoxVersion = current === "teleproto" ? "mtcute" : "teleproto";
    const state = loadSwitchState(DEFAULT_SWITCH_HOME);

    if (!hasTeleprotoNativeSession()) {
      await msg.edit({ text: T.goNoSourceSession(), parseMode: "html" });
      return;
    }

    await msg.edit({ text: T.goSwitching(target), parseMode: "html" });
    // msg.peerId is an Api.TypePeer object — never Number(peerId).
    const chatId = resolveTeleprotoChatId(msg);
    if (chatId == null || Math.abs(chatId) === 777000) {
      await msg.edit({
        text: "❌ 无法识别当前对话，请在私聊中对账号发 <code>.switch go</code> 重试。",
        parseMode: "html",
      });
      return;
    }
    clearProgressSnapshot(DEFAULT_SWITCH_HOME);
    try {
      markSwitchInProgress({ source: current, target, reason: "plugin-go" });
      state.pendingNotification = {
        chatId,
        msgId: msg.id,
        target,
      };
      state.pendingLogin = null;
      state.stagedSecrets = {};
      saveSwitchState(state, DEFAULT_SWITCH_HOME);
      spawnController(current, target);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      clearSwitchInProgress(DEFAULT_SWITCH_HOME);
      try {
        await msg.edit({
          text: [
            `❌ 无法启动切换`,
            ``,
            message,
            ``,
            `会在同级目录或原运行时目录下使用 telebox / telebox-next 子目录；`,
            `没有的那一版会自动创建并下载。`,
          ].join("\n"),
        });
      } catch { /* ignore edit failure */ }
      return;
    }
    // Live progress: poll controller's progress.json and edit this message
    void pollSwitchProgress(msg, chatId, msg.id);
  }

  /**
   * Poll ~/.telebox-switch/progress.json until done/fail or source process stops.
   * Controller never opens a second MTProto session — avoids AUTH_KEY conflict.
   */
})();


async function pollSwitchProgress(
  msg: Api.Message,
  chatId: number,
  msgId: number,
): Promise<void> {
  const started = Date.now();
  const MAX_MS = 25 * 60 * 1000; // 25 min (clone+npm can be slow)
  const INTERVAL_MS = 1500;
  let lastText = "";
  let missingTicks = 0;
  let deadPidTicks = 0;
  let consecutiveEditErrors = 0;

  const notifyAborted = async (reason: string) => {
    clearSwitchInProgress(DEFAULT_SWITCH_HOME);
    try {
      await msg.edit({
        text: `❌ 切换未正常完成\n\n${reason}\n\n锁已清理，可检查目标版本状态后重新发送 .switch go。`,
      });
    } catch { /* ignore */ }
  };

  while (Date.now() - started < MAX_MS) {
    await new Promise((r) => setTimeout(r, INTERVAL_MS));
    const snap = readProgressSnapshot(DEFAULT_SWITCH_HOME);
    if (!snap) {
      missingTicks += 1;
      if (missingTicks > 40) {
        await notifyAborted("超过 60 秒未收到控制器进度，切换进程可能已退出。");
        break;
      }
      continue;
    }
    missingTicks = 0;
    if (snap.text && (snap.text !== lastText || snap.failed || snap.done)) {
      try {
        await msg.edit({ text: snap.text });
        lastText = snap.text;
        consecutiveEditErrors = 0;
      } catch (err) {
        consecutiveEditErrors += 1;
        console.warn("[switch] progress edit failed:", err);
        if (consecutiveEditErrors >= 5) break;
      }
    }
    if (snap.failed || snap.done) break;

    if (Date.now() - started > 60_000) {
      let lockPid: number | null = null;
      try {
        const raw = JSON.parse(
          fs.readFileSync(path.join(DEFAULT_SWITCH_HOME, "in-progress.lock"), "utf8"),
        ) as { pid?: unknown };
        if (typeof raw.pid === "number") lockPid = raw.pid;
      } catch { /* missing or unreadable lock */ }
      if (lockPid !== null && lockPid !== process.pid) {
        let alive = true;
        try { process.kill(lockPid, 0); } catch (e) {
          alive = (e as NodeJS.ErrnoException)?.code !== "ESRCH";
        }
        deadPidTicks = alive ? 0 : deadPidTicks + 1;
      } else {
        deadPidTicks = 0;
      }
      if (deadPidTicks >= 3) {
        await notifyAborted(`控制器进程（PID ${lockPid}）已退出且未完成切换。`);
        break;
      }
    }
  }
}

export default plugin;
