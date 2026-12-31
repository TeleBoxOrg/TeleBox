'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { Api } = require('teleproto');

const {
  AccessListDB,
  AccessListMessagesDB,
} = require('../src/utils/accessListDb.ts');
const { SudoDB } = require('../src/utils/sudoDB.ts');
const { SureDB } = require('../src/utils/sureDB.ts');
const {
  extractId,
  buildDisplay,
  handleAddDel,
  handleList,
  handleChatAddDel,
  handleChatList,
} = require('../src/utils/accessListCommands.ts');

const OLD_USERS_SQL = `
      CREATE TABLE IF NOT EXISTS users (
        uid INTEGER PRIMARY KEY,
        username TEXT NOT NULL
      )
    `;
const OLD_CHATS_SQL = `
      CREATE TABLE IF NOT EXISTS chats (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL
      )
    `;
const OLD_MSGS_SQL = `
      CREATE TABLE IF NOT EXISTS msgs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        msg TEXT NOT NULL UNIQUE,
        redirect TEXT
      )
    `;

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-access-list-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });
}

function tableSchemas(dbFile, names) {
  const raw = new Database(dbFile, { readonly: true });
  try {
    return raw
      .prepare(
        `SELECT name, sql FROM sqlite_master WHERE name IN (${names.map(() => '?').join(',')}) ORDER BY name`,
      )
      .all(...names);
  } finally {
    raw.close();
  }
}

test('AccessListDB hierarchy: has/addMsg method sets stay on their original classes', () => {
  assert.equal(Object.getPrototypeOf(SudoDB.prototype), AccessListDB.prototype);
  assert.equal(Object.getPrototypeOf(SureDB.prototype), AccessListMessagesDB.prototype);
  assert.equal(Object.getPrototypeOf(AccessListMessagesDB.prototype), AccessListDB.prototype);
  assert.equal(typeof AccessListDB.prototype.has, 'undefined');
  assert.equal(typeof AccessListDB.prototype.addMsg, 'undefined');
  assert.equal(typeof SudoDB.prototype.has, 'function');
  assert.equal(typeof SureDB.prototype.has, 'undefined');
  assert.equal(typeof AccessListMessagesDB.prototype.addMsg, 'function');
});

test('SudoDB add/del/has/ls and chat round-trip + SQL schema identical to legacy', async () => {
  await withTempDir(async (dir) => {
    const refFile = path.join(dir, 'ref.db');
    const ref = new Database(refFile);
    ref.prepare(OLD_USERS_SQL).run();
    ref.prepare(OLD_CHATS_SQL).run();
    ref.close();

    const file = path.join(dir, 'sudo.db');
    const db = new SudoDB(file);
    try {
      assert.ok(db instanceof AccessListDB);
      assert.deepEqual(db.ls(), []);
      assert.deepEqual(db.lsChats(), []);

      db.add(20, 'bob');
      db.add(10, 'alice');
      assert.equal(db.has(10), true);
      assert.equal(db.has(99), false);
      db.add(10, 'alice-renamed');
      assert.deepEqual(db.ls(), [
        { uid: 10, username: 'alice-renamed' },
        { uid: 20, username: 'bob' },
      ]);

      assert.equal(db.del(10), true);
      assert.equal(db.del(10), false);
      assert.equal(db.has(10), false);
      assert.deepEqual(db.ls(), [{ uid: 20, username: 'bob' }]);

      db.addChat(-100200, 'grp-b');
      db.addChat(-100100, 'grp-a');
      db.addChat(-100200, 'grp-b2');
      assert.deepEqual(db.lsChats(), [
        { id: -100200, name: 'grp-b2' },
        { id: -100100, name: 'grp-a' },
      ]);
      assert.equal(db.delChat(-100100), true);
      assert.equal(db.delChat(-100100), false);
      assert.deepEqual(db.lsChats(), [{ id: -100200, name: 'grp-b2' }]);
    } finally {
      db.close();
    }

    assert.deepEqual(tableSchemas(file, ['users', 'chats']), tableSchemas(refFile, ['users', 'chats']));
  });
});

test('SureDB round-trip, addMsg upsert/lsMsgs ordering/delMsg + SQL schema identical to legacy', async () => {
  await withTempDir(async (dir) => {
    const refFile = path.join(dir, 'ref-sure.db');
    const ref = new Database(refFile);
    ref.prepare(OLD_USERS_SQL).run();
    ref.prepare(OLD_CHATS_SQL).run();
    ref.prepare(OLD_MSGS_SQL).run();
    ref.close();

    const file = path.join(dir, 'sure.db');
    const db = new SureDB(file);
    try {
      assert.ok(db instanceof AccessListDB);
      assert.equal(db.has, undefined);

      db.add(2, 'b');
      db.add(1, 'a');
      assert.deepEqual(db.ls(), [{ uid: 1, username: 'a' }, { uid: 2, username: 'b' }]);
      assert.equal(db.del(1), true);
      assert.deepEqual(db.ls(), [{ uid: 2, username: 'b' }]);

      db.addChat(9, 'c9');
      assert.deepEqual(db.lsChats(), [{ id: 9, name: 'c9' }]);
      assert.equal(db.delChat(9), true);
      assert.deepEqual(db.lsChats(), []);

      db.addMsg('hello');
      db.addMsg('world', '/ping');
      db.addMsg('第三条 😀', '/three');
      assert.deepEqual(db.lsMsgs(), [
        { id: 1, msg: 'hello', redirect: null },
        { id: 2, msg: 'world', redirect: '/ping' },
        { id: 3, msg: '第三条 😀', redirect: '/three' },
      ]);

      // ON CONFLICT(msg) DO UPDATE keeps id and position, replaces redirect.
      db.addMsg('world', '/pong');
      db.addMsg('hello', '/hi');
      assert.deepEqual(db.lsMsgs(), [
        { id: 1, msg: 'hello', redirect: '/hi' },
        { id: 2, msg: 'world', redirect: '/pong' },
        { id: 3, msg: '第三条 😀', redirect: '/three' },
      ]);

      // Clearing redirect back to undefined stores NULL.
      db.addMsg('world');
      assert.deepEqual(db.lsMsgs()[1], { id: 2, msg: 'world', redirect: null });

      assert.equal(db.delMsg(2), true);
      assert.equal(db.delMsg(2), false);
      assert.deepEqual(db.lsMsgs().map((m) => m.id), [1, 3]);
    } finally {
      db.close();
    }

    assert.deepEqual(
      tableSchemas(file, ['users', 'chats', 'msgs']),
      tableSchemas(refFile, ['users', 'chats', 'msgs']),
    );
  });
});

test('legacy DB files created with old CREATE TABLE SQL open with data intact', async () => {
  await withTempDir(async (dir) => {
    const sudoFile = path.join(dir, 'legacy-sudo.db');
    const rawSudo = new Database(sudoFile);
    rawSudo.prepare(OLD_USERS_SQL).run();
    rawSudo.prepare(OLD_CHATS_SQL).run();
    rawSudo.prepare('INSERT INTO users (uid, username) VALUES (?, ?)').run(7, 'legacy-user');
    rawSudo.prepare('INSERT INTO chats (id, name) VALUES (?, ?)').run(77, 'legacy-chat');
    rawSudo.close();

    const sudo = new SudoDB(sudoFile);
    try {
      assert.deepEqual(sudo.ls(), [{ uid: 7, username: 'legacy-user' }]);
      assert.equal(sudo.has(7), true);
      assert.deepEqual(sudo.lsChats(), [{ id: 77, name: 'legacy-chat' }]);
    } finally {
      sudo.close();
    }

    const sureFile = path.join(dir, 'legacy-sure.db');
    const rawSure = new Database(sureFile);
    rawSure.prepare(OLD_USERS_SQL).run();
    rawSure.prepare(OLD_CHATS_SQL).run();
    rawSure.prepare(OLD_MSGS_SQL).run();
    rawSure.prepare('INSERT INTO users (uid, username) VALUES (?, ?)').run(8, 'legacy-sure');
    rawSure.prepare('INSERT INTO msgs (msg, redirect) VALUES (?, ?)').run('m1', 'r1');
    rawSure.close();

    const sure = new SureDB(sureFile);
    try {
      assert.deepEqual(sure.ls(), [{ uid: 8, username: 'legacy-sure' }]);
      assert.deepEqual(sure.lsMsgs(), [{ id: 1, msg: 'm1', redirect: 'r1' }]);
      sure.addMsg('m2');
      assert.deepEqual(sure.lsMsgs().map((m) => m.msg), ['m1', 'm2']);
    } finally {
      sure.close();
    }
  });
});

// ---------- Shared command handlers ----------

function createFakeDb() {
  const users = new Map();
  const chats = new Map();
  return {
    users,
    chats,
    add(uid, username) {
      users.set(uid, username);
    },
    del(uid) {
      return users.delete(uid);
    },
    ls() {
      return [...users.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([uid, username]) => ({ uid, username }));
    },
    addChat(id, name) {
      chats.set(id, name);
    },
    delChat(id) {
      return chats.delete(id);
    },
    lsChats() {
      return [...chats.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([id, name]) => ({ id, name }));
    },
  };
}

function createHarness(db = createFakeDb()) {
  const events = [];
  const hooks = {
    withDb(fn) {
      events.push(['withDb']);
      return fn(db);
    },
    invalidateCache() {
      events.push(['invalidateCache']);
    },
    async afterEdit(msg) {
      events.push(['afterEdit', msg]);
    },
  };
  return { db, events, hooks };
}

function makeMsg(overrides = {}, events = []) {
  const edits = [];
  return {
    message: '',
    isReply: false,
    edits,
    async edit(o) {
      edits.push(o);
      events.push(['edit', o]);
      return o;
    },
    ...overrides,
  };
}

const AB_USER_ENTITY = { id: 42, firstName: 'A', lastName: 'B', username: 'ab' };
// Plain object entity is NOT `instanceof Api.User`, so isUser=false in target path.
const AB_DISPLAY_CHAT_HREF = 'A B <code>@ab</code> <a href="https://t.me/c/42">42</a>';

test('handleAddDel: explicit target add and del flow, hooks and cache invalidation order', async () => {
  const { db, events, hooks } = createHarness();
  const msg = makeMsg({
    client: {
      async getEntity(target) {
        assert.equal(target, '@ab');
        return AB_USER_ENTITY;
      },
    },
  }, events);

  await handleAddDel(msg, '@ab', 'add', hooks);
  assert.equal(db.users.get(42), AB_DISPLAY_CHAT_HREF);
  assert.deepEqual(msg.edits, [
    { text: `已添加: ${AB_DISPLAY_CHAT_HREF}`, parseMode: 'html' },
  ]);
  assert.deepEqual(events.map((e) => e[0]), ['withDb', 'invalidateCache', 'edit', 'afterEdit']);

  events.length = 0;
  await handleAddDel(msg, '@ab', 'del', hooks);
  assert.equal(db.users.has(42), false);
  assert.deepEqual(msg.edits[1], {
    text: `已删除: ${AB_DISPLAY_CHAT_HREF}`,
    parseMode: 'html',
  });
  assert.deepEqual(events.map((e) => e[0]), ['withDb', 'invalidateCache', 'edit', 'afterEdit']);
});

test('handleAddDel: Api.User target uses user href; error branches do not touch db or afterEdit', async () => {
  const { db, events, hooks } = createHarness();
  const apiUser = new Api.User({ id: 42, firstName: 'A', lastName: 'B', username: 'ab' });
  const userDisplay = 'A B <code>@ab</code> <a href="tg://user?id=42">42</a>';

  const msg = makeMsg({
    client: { async getEntity() { return apiUser; } },
  }, events);
  await handleAddDel(msg, '@ab', 'add', hooks);
  assert.equal(db.users.get(42), userDisplay);

  const notFound = createHarness();
  const msgNoId = makeMsg({
    client: { async getEntity() { return {}; } },
  }, notFound.events);
  await handleAddDel(msgNoId, '@missing', 'add', notFound.hooks);
  assert.deepEqual(msgNoId.edits, [{ text: '无法获取用户 ID' }]);
  assert.equal(notFound.db.users.size, 0);
  assert.deepEqual(notFound.events.map((e) => e[0]), ['edit']);

  const throwing = createHarness();
  const msgThrow = makeMsg({
    client: { async getEntity() { throw new Error('boom'); } },
  }, throwing.events);
  await handleAddDel(msgThrow, '@bad', 'add', throwing.hooks);
  assert.deepEqual(msgThrow.edits, [{ text: '无法获取用户信息' }]);
  assert.equal(throwing.db.users.size, 0);
  assert.deepEqual(throwing.events.map((e) => e[0]), ['edit']);

  const noReply = createHarness();
  const msgNoReply = makeMsg({ isReply: false }, noReply.events);
  await handleAddDel(msgNoReply, undefined, 'add', noReply.hooks);
  assert.deepEqual(msgNoReply.edits, [{ text: '请回复目标用户的消息或带上 uid/@username' }]);
  assert.deepEqual(noReply.events.map((e) => e[0]), ['edit']);
});

test('handleList: empty vs non-empty output text', async () => {
  const empty = createHarness();
  const msgEmpty = makeMsg({}, empty.events);
  await handleList(msgEmpty, empty.hooks);
  assert.deepEqual(msgEmpty.edits, [{ text: '当前没有任何用户' }]);
  assert.deepEqual(empty.events.map((e) => e[0]), ['withDb', 'edit']);

  const nonEmpty = createHarness();
  nonEmpty.db.add(2, 'B <code>@b</code>');
  nonEmpty.db.add(1, 'A');
  const msgList = makeMsg({}, nonEmpty.events);
  await handleList(msgList, nonEmpty.hooks);
  assert.deepEqual(msgList.edits, [
    { text: '当前用户列表：\n- A\n- B <code>@b</code>', parseMode: 'html' },
  ]);
  assert.deepEqual(nonEmpty.events.map((e) => e[0]), ['withDb', 'edit']);
});

test('handleChatAddDel: explicit target and reply-less peerId; handleChatList exact strings', async () => {
  const { db, events, hooks } = createHarness();
  const targetMsg = makeMsg({
    client: {
      async getEntity(target) {
        assert.equal(target, '-100555');
        return { id: 555, title: 'Group🚀' };
      },
    },
  }, events);

  await handleChatAddDel(targetMsg, '-100555', 'add', hooks);
  const chatDisplay = 'Group🚀 <a href="https://t.me/c/555">555</a>';
  assert.equal(db.chats.get(555), chatDisplay);
  assert.deepEqual(targetMsg.edits[0], {
    text: `已添加: ${chatDisplay}`,
    parseMode: 'html',
  });
  assert.deepEqual(events.map((e) => e[0]), ['withDb', 'invalidateCache', 'edit', 'afterEdit']);

  events.length = 0;
  const peerMsg = makeMsg({
    peerId: { chatId: 777 },
    isReply: false,
    client: {
      async getEntity(cid) {
        assert.equal(cid, 777);
        return { id: 777, title: 'Peer Group' };
      },
    },
  }, events);
  await handleChatAddDel(peerMsg, undefined, 'add', hooks);
  assert.equal(db.chats.get(777), 'Peer Group <a href="https://t.me/c/777">777</a>');

  // peerId with userId marks isUser=true in the non-target branch.
  const userPeerMsg = makeMsg({
    peerId: { userId: 888 },
    client: { async getEntity() { return null; } },
  });
  await handleChatAddDel(userPeerMsg, undefined, 'add', hooks);
  assert.equal(db.chats.get(888), '<a href="tg://user?id=888">888</a>');

  await handleChatAddDel(targetMsg, '-100555', 'del', hooks);
  assert.equal(db.chats.has(555), false);
  assert.deepEqual(targetMsg.edits.at(-1), {
    text: `已删除: ${chatDisplay}`,
    parseMode: 'html',
  });

  const badChat = createHarness();
  const badPeerMsg = makeMsg({ peerId: {} }, badChat.events);
  await handleChatAddDel(badPeerMsg, undefined, 'add', badChat.hooks);
  assert.deepEqual(badPeerMsg.edits, [{ text: '无法获取对话 ID' }]);
  assert.deepEqual(badChat.events.map((e) => e[0]), ['edit']);

  const emptyList = createHarness();
  const emptyChatListMsg = makeMsg({}, emptyList.events);
  await handleChatList(emptyChatListMsg, emptyList.hooks);
  assert.deepEqual(emptyChatListMsg.edits, [
    { text: '⚠️ 未设置对话白名单, 所有对话中均可使用' },
  ]);

  const list = createHarness();
  list.db.addChat(2, '乙');
  list.db.addChat(1, '甲');
  const chatListMsg = makeMsg({});
  await handleChatList(chatListMsg, list.hooks);
  assert.deepEqual(chatListMsg.edits, [
    { text: '对话白名单列表：\n- 甲\n- 乙', parseMode: 'html' },
  ]);
});

test('extractId priority, falsy and non-finite handling', () => {
  assert.equal(extractId({ chatId: 11, channelId: 22, userId: 33 }), 11);
  assert.equal(extractId({ channelId: 22, userId: 33 }), 22);
  assert.equal(extractId({ userId: 33 }), 33);
  assert.equal(extractId({ userId: '12345' }), 12345);
  assert.equal(extractId({ chatId: 0, userId: 33 }), 33);
  assert.equal(extractId({ chatId: 0 }), null);
  assert.equal(extractId({ userId: 'not-a-number' }), null);
  assert.equal(extractId({ userId: Infinity }), null);
  assert.equal(extractId({}), null);
  assert.equal(extractId(null), null);
  assert.equal(extractId(undefined), null);
});

test('buildDisplay mention toggle, href variants, empty and unicode entities', () => {
  const entity = { title: 'T😀', firstName: 'F', lastName: 'L', username: 'user' };
  assert.equal(
    buildDisplay(99, entity, true, true),
    'T😀 F L @user <a href="tg://user?id=99">99</a>',
  );
  assert.equal(
    buildDisplay(99, entity, true, false),
    'T😀 F L <code>@user</code> <a href="tg://user?id=99">99</a>',
  );
  assert.equal(
    buildDisplay(-10099, { title: '群组🚀' }, false),
    '群组🚀 <a href="https://t.me/c/-10099">-10099</a>',
  );
  assert.equal(buildDisplay(5, null, true), '<a href="tg://user?id=5">5</a>');
  assert.equal(buildDisplay(5, undefined, false), '<a href="https://t.me/c/5">5</a>');
});
