// 聊天记录跨设备同步：不联网。假的 R2 记下读写，并检查密文里没有原文。
import assert from "node:assert/strict";
import worker from "./src/index.js";
import { mergeLogs, CHAT_LOG_KEY } from "./src/chatlog.js";
import { openJson } from "./src/secure.js";

function fakeR2() {
  const store = new Map();
  let seq = 0;
  return {
    store,
    async put(key, body, options = {}) {
      const current = store.get(key);
      const onlyIf = options.onlyIf || {};
      if (onlyIf.etagMatches && (!current || current.etag !== onlyIf.etagMatches)) return null;
      if (onlyIf.etagDoesNotMatch && current && current.etag === onlyIf.etagDoesNotMatch) return null;
      const bytes = new Uint8Array(await new Response(body).arrayBuffer());
      seq += 1;
      const etag = "etag-" + seq;
      store.set(key, { bytes, etag, options });
      return { key, size: bytes.length, etag };
    },
    async get(key) {
      const item = store.get(key);
      if (!item) return null;
      return { body: new Response(item.bytes).body, size: item.bytes.length, etag: item.etag };
    },
    async delete(keys) {
      for (const key of Array.isArray(keys) ? keys : [keys]) store.delete(key);
    },
  };
}

const ORIGIN = "https://kandifu.pages.dev";
const CODE = "c0de-for-test";
const KEY = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64");

function env(extra = {}) {
  return { FILES: fakeR2(), PERSONA_KEY: KEY, ACCESS_CODE: CODE, ALLOWED_ORIGINS: ORIGIN, ...extra };
}

async function call(box, path, { method = "GET", body, code = CODE } = {}) {
  const headers = { Origin: ORIGIN };
  if (code) headers["X-Access-Code"] = code;
  let payload;
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    payload = JSON.stringify(body);
  }
  const res = await worker.fetch(new Request("https://worker.test" + path, { method, headers, body: payload }), box);
  const text = await res.text();
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = text;
  }
  return { status: res.status, body: parsed };
}

function msg(id, content, createdAt, extra = {}) {
  return { id, role: extra.role || "user", content, createdAt, updatedAt: extra.updatedAt || createdAt, ...extra };
}

function storedText(box) {
  const item = box.FILES.store.get(CHAT_LOG_KEY);
  if (!item) return "";
  return new TextDecoder().decode(item.bytes);
}

let failed = 0;
async function check(name, fn) {
  try {
    await fn();
    console.log("  通过  " + name);
  } catch (err) {
    failed += 1;
    console.error("  失败  " + name);
    console.error(err);
  }
}

await check("没有口令或口令不对时不能读写聊天记录", async () => {
  const box = env();
  assert.equal((await call(box, "/api/chat/log", { code: "" })).status, 401);
  assert.equal((await call(box, "/api/chat/log", { method: "POST", code: "nope", body: { messages: [] } })).status, 401);
  assert.equal(box.FILES.store.has(CHAT_LOG_KEY), false);
});

await check("没有文件仓库或加密钥匙时不假装存上了", async () => {
  assert.equal((await call(env({ FILES: undefined }), "/api/chat/log")).status, 503);
  assert.equal((await call(env({ PERSONA_KEY: undefined }), "/api/chat/log")).body.code, "no_chat_store");
});

await check("两边同时聊会合成一份，旧记录盖不掉新记录", async () => {
  const box = env();
  const phone = await call(box, "/api/chat/log", {
    method: "POST",
    body: { messages: [msg("m-phone", "手机上说的", 1000)] },
  });
  assert.equal(phone.status, 200);
  const pc = await call(box, "/api/chat/log", {
    method: "POST",
    body: { messages: [msg("m-pc", "电脑上说的", 2000)] },
  });
  assert.equal(pc.status, 200);
  const ids = pc.body.log.messages.map((item) => item.id).sort();
  assert.deepEqual(ids, ["m-pc", "m-phone"]);
  const stale = await call(box, "/api/chat/log", {
    method: "POST",
    body: { messages: [msg("m-phone", "手机上说的", 1000)] },
  });
  assert.deepEqual(
    stale.body.log.messages.map((item) => item.id).sort(),
    ["m-pc", "m-phone"],
  );
});

await check("清空留下记号，旧记录不会再回来；清空之后的新消息还在", async () => {
  const box = env();
  await call(box, "/api/chat/log", {
    method: "POST",
    body: { messages: [msg("old-1", "以前的话", 1000), msg("old-2", "也是以前", 1100)] },
  });
  const cleared = await call(box, "/api/chat/log", {
    method: "POST",
    body: {
      messages: [],
      tombs: [
        { id: "old-1", updatedAt: 5000 },
        { id: "old-2", updatedAt: 5000 },
      ],
      clearedAt: 5000,
    },
  });
  assert.equal(cleared.body.log.messages.length, 0);
  const resurrect = await call(box, "/api/chat/log", {
    method: "POST",
    body: { messages: [msg("old-1", "以前的话", 1000), msg("old-2", "也是以前", 1100)] },
  });
  assert.equal(resurrect.body.log.messages.length, 0);
  const later = await call(box, "/api/chat/log", {
    method: "POST",
    body: { messages: [msg("new-1", "清空之后又说的", 6000)] },
  });
  assert.deepEqual(
    later.body.log.messages.map((item) => item.id),
    ["new-1"],
  );
});

await check("同一条问候合并后仍用更早的发出时间", async () => {
  const merged = mergeLogs(
    { messages: [msg("greeting-2026-12-24", "还没睡呀。", 1000, { role: "assistant", kind: "greeting" })] },
    { messages: [msg("greeting-2026-12-24", "还没睡呀。", 5000, { role: "assistant", kind: "greeting", updatedAt: 5000 })] },
    6000,
  );
  assert.equal(merged.messages.length, 1);
  assert.equal(merged.messages[0].createdAt, 1000);
});

await check("清空当毫秒里新写的问候不会被清掉", async () => {
  const merged = mergeLogs(
    { messages: [], tombs: [{ id: "old-1", updatedAt: 5000 }], clearedAt: 5000 },
    { messages: [msg("greeting-2026-12-24", "还没睡呀。", 5000, { role: "assistant", kind: "greeting" })] },
    5000,
  );
  assert.deepEqual(
    merged.messages.map((item) => item.id),
    ["greeting-2026-12-24"],
  );
});

await check("同一条消息改得晚的算，还在回复中的不存", async () => {
  const merged = mergeLogs(
    { messages: [msg("same", "先写的", 1000, { updatedAt: 1000 })] },
    { messages: [msg("same", "后改的", 1000, { updatedAt: 2000 }), { id: "pending", role: "assistant", content: "", createdAt: 3000, pending: true }] },
    4000,
  );
  assert.equal(merged.messages.length, 1);
  assert.equal(merged.messages[0].content, "后改的");
});

await check("仓库里只有密文，解开后才看得到原文", async () => {
  const box = env();
  const secretLine = "这句不该出现在仓库明文里";
  await call(box, "/api/chat/log", { method: "POST", body: { messages: [msg("secret-1", secretLine, 1000)] } });
  const blob = storedText(box);
  assert.equal(blob.startsWith("v1."), true);
  assert.equal(blob.includes(secretLine), false);
  assert.equal(blob.includes("secret-1"), false);
  const opened = await openJson(blob, KEY);
  assert.equal(opened.messages[0].content, secretLine);
  const got = await call(box, "/api/chat/log");
  assert.equal(got.body.log.messages[0].content, secretLine);
});

await check("撤回后只留记号，旧原文同步回来也不能恢复", async () => {
  const box = env();
  const secretLine = "这句撤回后不该再出现";
  await call(box, "/api/chat/log", {
    method: "POST",
    body: { messages: [msg("mine-1", secretLine, 1000), msg("her-1", "我还在", 1100, { role: "assistant" })] },
  });
  const retracted = await call(box, "/api/chat/log", {
    method: "POST",
    body: {
      messages: [
        msg("mine-1", secretLine, 1000, { retracted: true, updatedAt: 4000, thumb: "data:image/jpeg;base64,abcd", hasImage: true }),
        msg("her-1", "我还在", 1100, { role: "assistant" }),
      ],
    },
  });
  assert.equal(retracted.status, 200);
  const mine = retracted.body.log.messages.find((item) => item.id === "mine-1");
  assert.equal(mine.retracted, true);
  assert.equal(mine.content, "");
  assert.equal(mine.thumb, undefined);
  assert.equal(mine.hasImage, undefined);
  assert.equal(retracted.body.log.messages.find((item) => item.id === "her-1").content, "我还在");
  const blob = storedText(box);
  assert.equal(blob.includes(secretLine), false);
  const opened = await openJson(blob, KEY);
  assert.equal(opened.messages.find((item) => item.id === "mine-1").content, "");
  const stale = await call(box, "/api/chat/log", {
    method: "POST",
    body: { messages: [msg("mine-1", secretLine, 1000, { updatedAt: 9000 })] },
  });
  const again = stale.body.log.messages.find((item) => item.id === "mine-1");
  assert.equal(again.retracted, true);
  assert.equal(again.content, "");
  assert.equal(stale.body.log.messages.find((item) => item.id === "her-1").content, "我还在");
});

await check("助手的回复不能标成已撤回", async () => {
  const merged = mergeLogs(
    { messages: [msg("her-2", "原来的回复", 1000, { role: "assistant" })] },
    { messages: [msg("her-2", "原来的回复", 1000, { role: "assistant", retracted: true, updatedAt: 5000 })] },
    6000,
  );
  assert.equal(merged.messages.length, 1);
  assert.equal(merged.messages[0].content, "原来的回复");
  assert.equal(merged.messages[0].retracted, undefined);
});

await check("超过 200 条时页面记录截断，密文里仍没有原文层以外的新明文", async () => {
  const box = env();
  const messages = [];
  for (let i = 0; i < 203; i += 1) messages.push(msg("k" + i, "句子" + i, 1000 + i));
  const posted = await call(box, "/api/chat/log", { method: "POST", body: { messages } });
  assert.equal(posted.status, 200);
  assert.equal(posted.body.log.messages.length, 200);
  const blob = storedText(box);
  assert.equal(blob.includes("句子0"), false);
});

await check("坏方法和坏 JSON 会被拒绝", async () => {
  const box = env();
  assert.equal((await call(box, "/api/chat/log", { method: "DELETE" })).status, 405);
  const headers = { Origin: ORIGIN, "X-Access-Code": CODE, "Content-Type": "application/json" };
  const res = await worker.fetch(
    new Request("https://worker.test/api/chat/log", { method: "POST", headers, body: "{" }),
    box,
  );
  assert.equal(res.status, 400);
});

if (failed) {
  console.error(failed + " 个失败");
  process.exit(1);
}
console.log("聊天同步测试通过");
