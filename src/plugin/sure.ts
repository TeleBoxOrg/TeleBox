import { Plugin } from "@utils/pluginBase";
import { getPrefixes } from "@utils/pluginManager";
import { Api } from "teleproto";
import { SureDB } from "@utils/sureDB";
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
import { htmlEscape } from "@utils/htmlEscape";

const prefixes = getPrefixes();
const mainPrefix = prefixes[0];
let sureCache = {
  ids: [] as number[],
  cids: [] as number[],
  msgs: [] as any[],
  ts: 0,
};
const SURE_CACHE_TTL = 10_000; // 10s

function withSureDB<T>(fn: (db: SureDB) => T): T {
  const db = new SureDB();
  try {
    return fn(db);
  } finally {
    db.close();
  }
}
function refreshSureCache() {
  sureCache.ids = withSureDB((db) => db.ls().map((u) => u.uid));
  sureCache.cids = withSureDB((db) => db.lsChats().map((u) => u.id));
  sureCache.msgs = withSureDB((db) => db.lsMsgs());
  sureCache.ts = Date.now();
}
function getSureIds() {
  if (Date.now() - sureCache.ts > SURE_CACHE_TTL) refreshSureCache();
  return sureCache.ids;
}
function getSureCids() {
  if (Date.now() - sureCache.ts > SURE_CACHE_TTL) refreshSureCache();
  return sureCache.cids;
}
function getSureMsgs() {
  if (Date.now() - sureCache.ts > SURE_CACHE_TTL) refreshSureCache();
  return sureCache.msgs;
}

const accessListHooks: AccessListHooks = {
  withDb: (fn) => withSureDB(fn),
  invalidateCache: () => {
    sureCache.ts = 0;
  },
  afterEdit: async (msg) => {
    await msg.deleteWithDelay(5000);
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
async function handleMsgAddDel(
  msg: Api.Message,
  input: any,
  action: "add" | "del",
  id?: string,
) {
  let raw;
  withSureDB((db) => {
    if (action === "add") {
      if (id) {
        raw = db.lsMsgs().find((m) => m.id === Number(id))?.msg;
        if (!raw) throw new Error(`找不到 ID 为 ${id} 的消息`);
        db.addMsg(raw, input);
      } else {
        db.addMsg(input);
      }
    } else {
      db.delMsg(input);
    }
  });
  sureCache.ts = 0; // 失效缓存

  await msg.edit({
    text:
      raw && !input
        ? ` 已清除 ${raw} 的重定向`
        : `已${action === "add" ? "添加" : "删除"}: <code>${
            raw ? `${raw} -> ${input}` : input
          }</code>`,
    parseMode: "html",
  });
  await msg.deleteWithDelay(5000);
}
async function handleMsgList(msg: Api.Message) {
  const msgs = withSureDB((db) => db.lsMsgs());
  if (msgs.length === 0) {
    await msg.edit({ text: "⚠️ 未设置消息白名单 需设置消息白名单方可使用" });
    return;
  }
  await msg.edit({
    text: `消息白名单列表：\n${msgs
      .map(
        (m) =>
          `<code>${m.id}</code>: <code>${m.msg}</code>${
            m.redirect ? ` -> <code>${m.redirect}</code>` : ""
          }`,
      )
      .join("\n")}`,
    parseMode: "html",
  });
}

class surePlugin extends Plugin {
  cleanup(): void {
    // 真实资源清理：清空模块级 sure 运行时缓存。
    sureCache.ids = [];
    sureCache.cids = [];
    sureCache.msgs = [];
    sureCache.ts = 0;
  }

  description: string = `赋予其他用户使用 bot 身份发送消息(支持重定向)的权限\n<code>${mainPrefix}sure add (回复目标用户的消息或带上 uid/@username)</code> - 添加用户\n<code>${mainPrefix}sure del (回复目标用户的消息或带上 uid/@username)</code> - 删除用户\n<code>${mainPrefix}sure ls</code> - 列出所有用户\n\n⚠️ 若未设置对话白名单, 所有对话中均可使用\n<code>${mainPrefix}sure chat add (在当前对话中使用 或带上 id/@name)</code> - 添加对话到白名单\n<code>${mainPrefix}sure chat del (在当前对话中使用 或带上 id/@name)</code> - 从白名单删除对话\n<code>${mainPrefix}sure chat ls/list</code> - 列出对话白名单\n\n⚠️ 需设置消息白名单方可使用\n<code>${mainPrefix}sure msg add 消息(使用原始字符串, 即可包含空格)</code> - 添加消息白名单\n⚠️ 若以 <code>_command:</code> 开头, 认为此消息是命令, 即 <code>_command:/sb</code> 可匹配 <code>/sb</code> 和 <code>/sb uid</code>. 若设置了重定向为 <code>/spam</code>, 则会自动变成 <code>/spam</code> 和 <code>/spam uid</code>\n<code>${mainPrefix}sure msg redirect ID 重定向消息(使用原始字符串, 即可包含空格)</code> - 使用消息的 ID 为消息设置重定向(设置空即为清除重定向)\n<code>${mainPrefix}sure msg del ID</code> - 使用消息的 ID 从白名单删除消息\n<code>${mainPrefix}sure msg ls/list</code> - 列出消息白名单\n\n一个典型的使用场景:\n设置 <code>_command:/sb</code> 重定向到 <code>${mainPrefix}ban</code>, 然后给普通群成员权限, 他们发送 /sb 时, 会自动调用 <code>${mainPrefix}ban</code> 命令`;
  cmdHandlers: Record<string, (msg: Api.Message) => Promise<void>> = {
    sure: async (msg) => {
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
      if (command === "msg") {
        let subCommand = parts[2];
        if ((subCommand === "add" || subCommand === "del") && parts[3]) {
          if (subCommand === "del" && (!parts[3] || isNaN(Number(parts[3])))) {
            await msg.edit({ text: "请提供正确的消息 ID" });
            return;
          }
          const subCommandTxt = ` ${subCommand} `;
          const input = msg.message.substring(
            msg.message.indexOf(subCommandTxt) + subCommandTxt.length,
          );
          if (input) {
            await handleMsgAddDel(msg, input, subCommand);
          }
          return;
        }
        if (subCommand === "redirect") {
          const id = parts[3];
          if (!id || isNaN(Number(id))) {
            await msg.edit({ text: "请提供正确的消息 ID" });
            return;
          }
          const subCommandTxt = ` ${id} `;
          const input = parts[4]
            ? msg.message.substring(
                msg.message.indexOf(subCommandTxt) + subCommandTxt.length,
              )
            : "";
          if (id) {
            await handleMsgAddDel(msg, input, "add", id);
          }
          return;
        }
        if (subCommand === "ls" || subCommand === "list") {
          await handleMsgList(msg);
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
      if (!getSureIds().includes(uid)) return;
      const cids = getSureCids();
      if (cids.length > 0 && !cids.includes(cid)) return;
      const msgs = getSureMsgs();
      let replacedMsg = null;
      const matchedMsg = msgs.find((m) => {
        if (m.msg.startsWith("_command:")) {
          const prefix = m.msg.replace("_command:", "");
          const isStartsWith = msg.message.startsWith(prefix);
          const suffix = msg.message.replace(prefix, "");
          const matched = isStartsWith && (!suffix || suffix.startsWith(" "));
          if (matched && m.redirect) {
            replacedMsg = msg.message.replace(prefix, m.redirect);
          }
          return matched;
        }
        return m.msg === msg.message;
      });
      if (!matchedMsg) return;

      const message = replacedMsg || matchedMsg.redirect || msg.message;
      const cmd = await getCommandFromMessage(message);

      const sudoMsg = await msg.client?.sendMessage(msg.peerId, {
        message,
        replyTo:
          (msg.replyTo?.forumTopic ? msg.replyTo?.replyToTopId : undefined) ||
          msg.replyToMsgId,
        formattingEntities: message.entities,
      });
      if (cmd && sudoMsg)
        await dealCommandPluginWithMessage({
          cmd,
          msg: sudoMsg,
          trigger: msg,
          isEdited: false,
        });
      // if (cmd) {
      //   await dealCommandPluginWithMessage({ cmd, msg });
      // } else {
      //   await msg.client?.sendMessage(msg.peerId, {
      //     message,
      //     replyTo: msg.replyToMsgId,
      //   });
      // }
      await msg.deleteWithDelay(5000);
    };
}
const plugin = new surePlugin();

export default plugin;
