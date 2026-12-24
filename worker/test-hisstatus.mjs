// 他现在的状态：只记他亲口说的近况，开口前交给她。不联网。
import assert from "node:assert/strict";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import worker from "./src/index.js";
import { buildSystemPrompt } from "./persona.js";
import { applyHisStatus, readHisStatusChange, renderHisStatusBlock } from "./src/hisstatus.js";
import { loadMind, saveMind } from "./src/mindstore.js";
import { freshMind } from "./src/mind.js";

let failed = 0;
let passed = 0;
async function check(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log("  通过  " + name);
  } catch (err) {
    failed += 1;
    console.error("  失败  " + name);
    console.error(err);
  }
}

function fakeD1() {
  const db = new DatabaseSync(":memory:");
  const wrap = (sql, args = []) => ({
    bind: (...a) => wrap(sql, a),
    run: async () => {
      const r = db.prepare(sql).run(...args);
      return { success: true, meta: { changes: Number(r.changes) } };
    },
    all: async () => ({ results: db.prepare(sql).all(...args).map((row) => ({ ...row })) }),
    first: async () => {
      const row = db.prepare(sql).get(...args);
      return row ? { ...row } : null;
    },
  });
  return {
    prepare: (sql) => wrap(sql),
    batch: async (list) => Promise.all(list.map((statement) => statement.run())),
    raw: db,
  };
}

const KEY = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64");
const ORIGIN = "https://kandifu.pages.dev";

function freshEnv(extra = {}) {
  const DB = fakeD1();
  DB.raw.exec(fs.readFileSync(new URL("migrations/0001_v2.sql", import.meta.url), "utf8"));
  DB.raw.exec(fs.readFileSync(new URL("migrations/0007_mind.sql", import.meta.url), "utf8"));
  return { DB, PERSONA_KEY: KEY, ALLOWED_ORIGINS: ORIGIN, MOCK_DELAY_MS: "0", ...extra };
}

function request(path, { method = "GET", origin = ORIGIN, body } = {}) {
  const headers = { Origin: origin };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  return new Request("https://worker.test" + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function chatPrompt(env, messages) {
  const original = globalThis.fetch;
  let captured = "";
  globalThis.fetch = async (_url, init) => {
    captured = JSON.parse(init.body).input[0].content;
    const sse = [
      'data: {"type":"response.output_text.delta","delta":"嗯"}',
      "",
      'data: {"type":"response.completed","response":{}}',
      "",
    ].join("\n");
    return new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream" } });
  };
  try {
    const response = await worker.fetch(
      request("/api/chat", { method: "POST", body: { messages } }),
      { ...env, XAI_API_KEY: "sk-test-secret" },
    );
    await response.text();
    return captured;
  } finally {
    globalThis.fetch = original;
  }
}

console.log("他现在的状态");

await check("只把他亲口说的近况记下来，不问她、不说别人、不把麻烦当成烦", () => {
  assert.equal(readHisStatusChange("我好累").action, "set");
  assert.equal(readHisStatusChange("今天有点累").action, "set");
  assert.equal(readHisStatusChange("好烦").action, "set");
  assert.equal(readHisStatusChange("昨晚没睡好").action, "set");
  assert.equal(readHisStatusChange("状态不好").action, "set");
  assert.equal(readHisStatusChange("那件事还没过去").action, "set");
  assert.equal(readHisStatusChange("你好").action, "keep");
  assert.equal(readHisStatusChange("你累不累").action, "keep");
  assert.equal(readHisStatusChange("她好累").action, "keep");
  assert.equal(readHisStatusChange("麻烦你帮我看一下").action, "keep");
  assert.equal(readHisStatusChange("这道题怎么做").action, "keep");
});

await check("新的近况替换旧的，说已经过去了就清掉", () => {
  assert.equal(applyHisStatus("", "我好累"), "我好累");
  assert.equal(applyHisStatus("我好累", "我好烦"), "我好烦");
  assert.equal(applyHisStatus("我好累", "今天吃了面"), "我好累");
  assert.equal(applyHisStatus("我好累", "那件事已经过去了"), "");
  assert.equal(applyHisStatus("我好累", "不累了"), "");
  assert.equal(applyHisStatus("昨晚没睡好", "睡好了"), "");
  assert.equal(applyHisStatus("", "没事了"), "");
});

await check("没有近况时不加这一块，也不写空位", () => {
  assert.equal(renderHisStatusBlock(""), "");
  assert.equal(renderHisStatusBlock("   "), "");
  const empty = buildSystemPrompt({ mindBlock: "【她现在的心情】" });
  assert.equal(empty.includes("【他现在的状态】"), false);
  assert.equal(empty.includes("（空）"), false);
  const filled = buildSystemPrompt({ hisStatusBlock: renderHisStatusBlock("我今天有点累") });
  assert.match(filled, /【他现在的状态】/);
  assert.match(filled, /我今天有点累/);
});

await check("记下之后，近况滑出最近 16 条仍交给她；旧话不会自动当成现在的状态", async () => {
  const env = freshEnv();
  const first = await chatPrompt(env, [{ role: "user", content: "我今天有点累" }]);
  assert.match(first, /【他现在的状态】/);
  assert.match(first, /我今天有点累/);

  const later = [];
  for (let i = 0; i < 16; i += 1) {
    later.push({ role: i % 2 === 0 ? "user" : "assistant", content: "后来的话 " + i });
  }
  later[later.length - 1] = { role: "user", content: "后来的话 15" };
  const prompt = await chatPrompt(env, later);
  assert.equal(later.some((item) => item.content.includes("我今天有点累")), false);
  assert.match(prompt, /【他现在的状态】/);
  assert.match(prompt, /我今天有点累/);

  const stored = await loadMind(env, Date.now());
  assert.equal(stored.hisStatus, "我今天有点累");
  assert.equal(Array.isArray(stored.memories) ? stored.memories.length : 0, 0);
  assert.equal(stored.impression || "", "");
});

await check("不会把窗口里的旧近况自动记成现在的状态", async () => {
  const env = freshEnv();
  const prompt = await chatPrompt(env, [
    { role: "user", content: "我今天有点累" },
    { role: "assistant", content: "嗯" },
    { role: "user", content: "你好" },
  ]);
  assert.equal(prompt.includes("【他现在的状态】"), false);
  const stored = await loadMind(env, Date.now());
  assert.equal(stored.hisStatus || "", "");
});

await check("没有记下时，聊天提示完全不加这一块", async () => {
  const env = freshEnv();
  const prompt = await chatPrompt(env, [{ role: "user", content: "你好" }]);
  assert.equal(prompt.includes("【他现在的状态】"), false);
  assert.doesNotMatch(prompt, /【他现在的状态】\s*（空）/);
});

await check("后来又说了新的近况就替换，说已经过去了就从提示里拿掉", async () => {
  const env = freshEnv();
  await chatPrompt(env, [{ role: "user", content: "我今天有点累" }]);
  const replaced = await chatPrompt(env, [{ role: "user", content: "我好烦" }]);
  assert.match(replaced, /【他现在的状态】/);
  assert.match(replaced, /我好烦/);
  assert.equal(replaced.includes("我今天有点累"), false);
  const cleared = await chatPrompt(env, [{ role: "user", content: "那件事已经过去了" }]);
  assert.equal(cleared.includes("【他现在的状态】"), false);
  const stored = await loadMind(env, Date.now());
  assert.equal(stored.hisStatus || "", "");
});

await check("记下近况不改记忆球和印象", async () => {
  const env = freshEnv();
  const now = Date.now();
  const mind = freshMind(now);
  mind.impression = "他还是他自己";
  mind.memories = [
    {
      id: "keep-1",
      gist: "原来的记忆",
      feeling: "还在",
      details: "原文不动",
      colours: ["calm"],
      intensity: 4,
      firstTime: false,
      recallCount: 0,
      lastRecalledAt: null,
      createdAt: now,
      kind: "ordinary",
      intimate: false,
      mild: "",
      order: 1,
    },
  ];
  mind.firstDay = false;
  await saveMind(env, mind, now);
  await chatPrompt(env, [{ role: "user", content: "我好烦" }]);
  const stored = await loadMind(env, now);
  assert.equal(stored.hisStatus, "我好烦");
  assert.equal(stored.impression, "他还是他自己");
  assert.equal(stored.memories.length, 1);
  assert.equal(stored.memories[0].details, "原文不动");
});

console.log(`\n${passed} 通过，${failed} 失败`);
if (failed) process.exit(1);
