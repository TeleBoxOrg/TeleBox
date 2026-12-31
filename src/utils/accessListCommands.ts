import { Api } from "teleproto";
import { safeGetReplyMessage } from "./safeGetMessages";
import type { AccessListDB } from "./accessListDb";

export interface AccessListHooks {
  withDb<T>(fn: (db: AccessListDB) => T): T;
  invalidateCache(): void;
  afterEdit(msg: Api.Message): Promise<void>;
}

export function extractId(from: any): number | null {
  const raw = from?.chatId || from?.channelId || from?.userId;
  if (!raw) return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

export function buildDisplay(
  id: number,
  entity: any,
  isUser: boolean,
  mention?: boolean,
) {
  const parts: string[] = [];
  if (entity?.title) parts.push(entity.title);
  if (entity?.firstName) parts.push(entity.firstName);
  if (entity?.lastName) parts.push(entity.lastName);
  if (entity?.username)
    parts.push(
      mention ? `@${entity.username}` : `<code>@${entity.username}</code>`,
    );
  parts.push(
    isUser
      ? `<a href="tg://user?id=${id}">${id}</a>`
      : `<a href="https://t.me/c/${id}">${id}</a>`,
  );
  return parts.join(" ").trim();
}

export async function handleAddDel(
  msg: Api.Message,
  target: string | undefined,
  action: "add" | "del",
  hooks: AccessListHooks,
): Promise<void> {
  let entity: any;
  let uid: any;
  let display: any;
  if (target) {
    try {
      entity = await msg.client?.getEntity(target);
      uid = entity?.id;
      if (!uid) {
        await msg.edit({ text: "无法获取用户 ID" });
        return;
      }
      uid = Number(uid);
      display = buildDisplay(uid, entity, entity instanceof Api.User);
    } catch {
      await msg.edit({ text: "无法获取用户信息" });
      return;
    }
  } else {
    if (!msg.isReply) {
      await msg.edit({ text: "请回复目标用户的消息或带上 uid/@username" });
      return;
    }
    const reply = await safeGetReplyMessage(msg);
    if (!reply) {
      await msg.edit({ text: "无法获取回复消息" });
      return;
    }
    uid = extractId(reply.fromId as any);
    if (!uid) {
      await msg.edit({ text: "无法获取用户 ID" });
      return;
    }
    try {
      entity = await msg.client?.getEntity(uid);
    } catch {
      /* ignore */
    }
    display = buildDisplay(uid, entity, !!(reply.fromId as any)?.userId);
  }

  hooks.withDb((db) => {
    if (action === "add") db.add(uid, display);
    else db.del(uid);
  });
  hooks.invalidateCache(); // 失效缓存

  await msg.edit({
    text: `已${action === "add" ? "添加" : "删除"}: ${display}`,
    parseMode: "html",
  });
  await hooks.afterEdit(msg);
}

export async function handleList(
  msg: Api.Message,
  hooks: AccessListHooks,
): Promise<void> {
  const users = hooks.withDb((db) => db.ls());
  if (users.length === 0) {
    await msg.edit({ text: "当前没有任何用户" });
    return;
  }
  await msg.edit({
    text: `当前用户列表：\n${users.map((u) => "- " + u.username).join("\n")}`,
    parseMode: "html",
  });
}

export async function handleChatAddDel(
  msg: Api.Message,
  target: string | undefined,
  action: "add" | "del",
  hooks: AccessListHooks,
): Promise<void> {
  let entity: any;
  let cid: any;
  let display: any;
  if (target) {
    try {
      entity = await msg.client?.getEntity(target);
      cid = entity?.id;
      if (!cid) {
        await msg.edit({ text: "无法获取对话 ID" });
        return;
      }
      cid = Number(cid);
      display = buildDisplay(cid, entity, entity instanceof Api.User);
    } catch {
      await msg.edit({ text: "无法获取对话信息" });
      return;
    }
  } else {
    cid = extractId(msg.peerId as any);
    if (!cid) {
      await msg.edit({ text: "无法获取对话 ID" });
      return;
    }
    try {
      entity = await msg.client?.getEntity(cid);
    } catch {
      /* ignore */
    }
    display = buildDisplay(cid, entity, !!(msg.peerId as any)?.userId);
  }

  hooks.withDb((db) => {
    if (action === "add") db.addChat(cid, display);
    else db.delChat(cid);
  });
  hooks.invalidateCache(); // 失效缓存

  await msg.edit({
    text: `已${action === "add" ? "添加" : "删除"}: ${display}`,
    parseMode: "html",
  });
  await hooks.afterEdit(msg);
}

export async function handleChatList(
  msg: Api.Message,
  hooks: AccessListHooks,
): Promise<void> {
  const chats = hooks.withDb((db) => db.lsChats());
  if (chats.length === 0) {
    await msg.edit({ text: "⚠️ 未设置对话白名单, 所有对话中均可使用" });
    return;
  }
  await msg.edit({
    text: `对话白名单列表：\n${chats.map((c) => "- " + c.name).join("\n")}`,
    parseMode: "html",
  });
}
