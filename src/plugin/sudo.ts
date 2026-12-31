import { Plugin } from "@utils/pluginBase";
import { getPrefixes } from "@utils/pluginManager";
import { Api } from "teleproto";
import { SudoDB } from "@utils/sudoDB";
import { sleep } from "teleproto/Helpers";
import {
  extractId,
  handleAddDel as handleAccessAddDel,
  handleList as handleAccessList,
  handleChatAddDel as handleAccessChatAddDel,
  handleChatList as handleAccessChatList,
  type AccessListHooks,
} from "@utils/accessListCommands";
import {
  dealCommandPluginWithMessage,
  getCommandFromMessage,
} from "@utils/pluginManager";

const prefixes = getPrefixes();
const mainPrefix = prefixes[0];

// 缓存下用户设置的 sudo 前缀，减少频繁 IO
const envPrefixes =
  process.env.TB_SUDO_PREFIX?.split(/\s+/g).filter((p) => p.length > 0) || [];

// 简单缓存 sudo 用户 ID，减少频繁 IO
let sudoCache = { ids: [] as number[], cids: [] as number[], ts: 0 };
const SUDO_CACHE_TTL = 10_000; // 10s

function withSudoDB<T>(fn: (db: SudoDB) => T): T {
  const db = new SudoDB();
  try {
    return fn(db);
  } finally {
    db.close();
  }
}
function refreshSudoCache() {
  sudoCache.ids = withSudoDB((db) => db.ls().map((u) => u.uid));
  sudoCache.cids = withSudoDB((db) => db.lsChats().map((u) => u.id));
  sudoCache.ts = Date.now();
}
function getSudoIds() {
  if (Date.now() - sudoCache.ts > SUDO_CACHE_TTL) refreshSudoCache();
  return sudoCache.ids;
}
function getSudoCids() {
  if (Date.now() - sudoCache.ts > SUDO_CACHE_TTL) refreshSudoCache();
  return sudoCache.cids;
}

const accessListHooks: AccessListHooks = {
  withDb: (fn) => withSudoDB(fn),
  invalidateCache: () => {
    sudoCache.ts = 0;
  },
  afterEdit: async (msg) => {
    await sleep(2000);
    await msg.delete({ revoke: false });
  },
};

async function handleAddDel(
  msg: Api.Message,
  target: string,
  action: "add" | "del",
) {
  await handleAccessAddDel(msg, target, action, accessListHooks);
}

async function handleList(msg: Api.Message) {
  await handleAccessList(msg, accessListHooks);
}

async function handleChatAddDel(
  msg: Api.Message,
  target: any,
  action: "add" | "del",
) {
  await handleAccessChatAddDel(msg, target, action, accessListHooks);
}

async function handleChatList(msg: Api.Message) {
  await handleAccessChatList(msg, accessListHooks);
}
class sudoPlugin extends Plugin {
  cleanup(): void {
    // 真实资源清理：清空模块级 sudo 运行时缓存。
    sudoCache.ids = [];
    sudoCache.cids = [];
    sudoCache.ts = 0;
  }

  description: () => string = () => {
    let text = `赋予其他用户使用 bot 权限\n<code>${mainPrefix}sudo add (回复目标用户的消息或带上 uid/@username)</code> - 添加用户\n<code>${mainPrefix}sudo del (回复目标用户的消息或带上 uid/@username)</code> - 删除用户\n<code>${mainPrefix}sudo ls</code> - 列出所有用户\n\n⚠️ 若未设置对话白名单, 所有对话中均可使用\n<code>${mainPrefix}sudo chat add (在当前对话中使用 或带上 id/@name)</code> - 添加对话到白名单\n<code>${mainPrefix}sudo chat del (在当前对话中使用 或带上 id/@name)</code> - 从白名单删除对话\n<code>${mainPrefix}sudo chat ls/list</code> - 列出对话白名单`;
    if (envPrefixes.length > 0) {
      text += `\n\n‼️当前 sudo 前缀：${envPrefixes
        .map((p) => `<code>${p}</code>`)
        .join(" ")}`;
    }
    return text;
  };
  cmdHandlers: Record<string, (msg: Api.Message) => Promise<void>> = {
    sudo: async (msg) => {
      const parts = msg.message.trim().split(/\s+/);
      let command = parts[1];
      if (command === "chat") {
        let subCommand = parts[2];
        if (subCommand === "add" || subCommand === "del") {
          await handleChatAddDel(msg, parts[3], subCommand);
          return;
        }
        if (subCommand === "ls" || subCommand === "list") {
          await handleChatList(msg);
          return;
        }
      }
      let target = parts[2];
      if (command === "add" || command === "del") {
        await handleAddDel(msg, target, command);
        return;
      }
      if (command === "ls" || command === "list") {
        await handleList(msg);
        return;
      }
      await msg.edit({
        text: "未知命令, ",
        parseMode: "html",
      });
    },
  };

  listenMessageHandler?: ((msg: Api.Message) => Promise<void>) | undefined =
    async (msg) => {
      if (msg.fwdFrom) return;
      const uid = extractId(msg.fromId as any);
      const cid = extractId(msg.peerId as any);
      if (!uid || !cid) return;
      if (!getSudoIds().includes(uid)) return;
      const cids = getSudoCids();
      if (cids.length > 0 && !cids.includes(cid)) return;
      const cmd = getCommandFromMessage(msg, envPrefixes);
      if (!cmd) return;
      // await dealCommandPluginWithMessage({ cmd, msg });
      const sudoMsg = await msg.client?.sendMessage(msg.peerId, {
        message: msg.message,
        replyTo:
          (msg.replyTo?.forumTopic ? msg.replyTo?.replyToTopId : undefined) ||
          msg.replyToMsgId,
        formattingEntities: msg.entities,
      });
      if (sudoMsg)
        await dealCommandPluginWithMessage({
          cmd,
          msg: sudoMsg,
          trigger: msg,
          isEdited: false,
        });
    };
}
const plugin = new sudoPlugin();

export default plugin;
