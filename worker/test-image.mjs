// 看图功能的测试。不需要真钥匙：假的 xAI 只负责把收到的请求记下来。
import assert from "node:assert/strict";
import worker from "./src/index.js";
import { checkImage, MAX_IMAGE_BYTES } from "./image.js";

const PAGES = "https://study-buddy-demo.pages.dev";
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

// 最小的合法文件头 + 填充，足够通过类型和大小检查。
function dataUrl(type, head, size = 64) {
  const bytes = new Uint8Array(size);
  bytes.set(head);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return `data:${type};base64,${btoa(bin)}`;
}
const JPEG = dataUrl("image/jpeg", [0xff, 0xd8, 0xff, 0xe0]);
const PNG = dataUrl("image/png", [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const WEBP = dataUrl("image/webp", [0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);

function chat(body, env = { MOCK_DELAY_MS: "0" }) {
  return worker.fetch(
    new Request("https://worker.test/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: PAGES },
      body: JSON.stringify(body),
    }),
    { ALLOWED_ORIGINS: PAGES, ...env },
  );
}
async function events(response) {
  return (await response.text())
    .split("\n\n")
    .map((f) => f.trim())
    .filter(Boolean)
    .map((f) => JSON.parse(f.replace(/^data:\s*/, "")));
}

await check("checkImage：JPEG / PNG / WebP 通过，其它类型和坏数据被挡", () => {
  for (const url of [JPEG, PNG, WEBP]) assert.equal(checkImage(url).ok, true);
  assert.equal(checkImage("data:image/gif;base64,R0lGODlh").status, 415);
  assert.equal(checkImage("data:application/pdf;base64,JVBERi0=").status, 415);
  assert.equal(checkImage("https://example.com/a.jpg").status, 400);
  assert.equal(checkImage("").status, 400);
  assert.equal(checkImage(123).status, 400);
  // 声明是 jpeg，内容其实是别的东西
  assert.equal(checkImage(dataUrl("image/jpeg", [0x50, 0x4b, 3, 4])).status, 415);
});

await check("checkImage：太大的图给中文提示", () => {
  const big = dataUrl("image/jpeg", [0xff, 0xd8, 0xff], MAX_IMAGE_BYTES + 10);
  const r = checkImage(big);
  assert.equal(r.ok, false);
  assert.equal(r.status, 413);
  assert.match(r.error, /太大/);
});

await check("接口：超大图 413、错类型 415，不会走到 xAI", async () => {
  const original = globalThis.fetch;
  let called = false;
  globalThis.fetch = async () => {
    called = true;
    return new Response("", { status: 500 });
  };
  try {
    const big = dataUrl("image/jpeg", [0xff, 0xd8, 0xff], MAX_IMAGE_BYTES + 10);
    const r1 = await chat({ messages: [{ role: "user", content: "看", image: big }] }, { XAI_API_KEY: "k" });
    assert.equal(r1.status, 413);
    assert.match((await r1.json()).error, /太大/);
    const r2 = await chat({ messages: [{ role: "user", content: "看", image: "data:image/gif;base64,R0lGODlh" }] }, { XAI_API_KEY: "k" });
    assert.equal(r2.status, 415);
    // 远超上限的整包：同样给「图太大」的提示，而不是笼统的「说得太长」
    const huge = dataUrl("image/jpeg", [0xff, 0xd8, 0xff], 4 * 1024 * 1024);
    const r3 = await chat({ messages: [{ role: "user", content: "看", image: huge }] }, { XAI_API_KEY: "k" });
    assert.equal(r3.status, 413);
    assert.match((await r3.json()).error, /图太大/);
    assert.equal(called, false);
  } finally {
    globalThis.fetch = original;
  }
});

await check("演示模式：有图就确认收到图片，没图照旧", async () => {
  const withPic = await events(await chat({ messages: [{ role: "user", content: "", image: JPEG }], card: { name: "小页", userName: "同学" } }));
  const text = withPic.filter((e) => e.type === "delta").map((e) => e.text).join("");
  assert.match(text, /图片收到/);
  assert.match(text, /小页/);
  const plain = await events(await chat({ messages: [{ role: "user", content: "你好" }] }));
  assert.doesNotMatch(plain.filter((e) => e.type === "delta").map((e) => e.text).join(""), /图片收到/);
});

async function live(body, env = {}) {
  const original = globalThis.fetch;
  let captured = null;
  globalThis.fetch = async (url, init) => {
    captured = { url: String(url), raw: init.body, body: JSON.parse(init.body) };
    return new Response('data: {"type":"response.output_text.delta","delta":"看到了"}\n\ndata: {"type":"response.completed","response":{}}\n\n', {
      status: 200,
      headers: { "Content-Type": "text/event-stream" },
    });
  };
  try {
    const response = await chat(body, { XAI_API_KEY: "sk-test-secret", MOCK_DELAY_MS: "0", ...env });
    assert.equal(response.status, 200);
    const evs = await events(response);
    assert.match(evs.filter((e) => e.type === "delta").map((e) => e.text).join(""), /看到了/);
    return captured;
  } finally {
    globalThis.fetch = original;
  }
}

await check("发给 xAI：最后一轮带 input_image（data URL），文字在后", async () => {
  const c = await live({ messages: [{ role: "user", content: "这是什么？", image: JPEG }] });
  assert.equal(c.url, "https://api.x.ai/v1/responses");
  assert.equal(c.body.model, "grok-4.7");
  assert.equal(c.body.store, false);
  const last = c.body.input[c.body.input.length - 1];
  assert.equal(last.role, "user");
  assert.deepEqual(last.content[0], { type: "input_image", image_url: JPEG, detail: "high" });
  assert.deepEqual(last.content[1], { type: "input_text", text: "这是什么？" });
  assert.equal(c.raw.includes("sk-test-secret"), false);
});

await check("只发图不写字：文字部分是说明，不是空的", async () => {
  const c = await live({ messages: [{ role: "user", content: "", image: PNG }] });
  const last = c.body.input[c.body.input.length - 1];
  assert.equal(last.content[0].type, "input_image");
  assert.match(last.content[1].text, /图片/);
});

await check("更早的图只剩 [图片] 占位，只有最后一轮是真图", async () => {
  const c = await live({
    messages: [
      { role: "user", content: "看这张", image: JPEG },
      { role: "assistant", content: "好看" },
      { role: "user", content: "上次那张我也发过 [图片]" },
      { role: "assistant", content: "嗯" },
      { role: "user", content: "", image: WEBP },
    ],
  });
  const raw = c.raw;
  assert.equal(raw.split("input_image").length - 1, 1, "整个请求里只有一张真图");
  assert.equal(raw.includes(JPEG), false);
  const users = c.body.input.filter((i) => i.role === "user");
  assert.equal(users[0].content, "看这张");
  assert.equal(users[2].content[0].image_url, WEBP);
  // 图片在前面轮次且没配文字时变成 [图片]
  const d = await live({
    messages: [
      { role: "user", content: "", image: JPEG },
      { role: "assistant", content: "收到" },
      { role: "user", content: "再聊聊" },
    ],
  });
  assert.equal(d.body.input.filter((i) => i.role === "user")[0].content, "[图片]");
  assert.equal(d.raw.includes("input_image"), false);
});

await check("XAI_VISION_MODEL：只在带图的那一轮换模型", async () => {
  const withPic = await live({ messages: [{ role: "user", content: "看", image: JPEG }] }, { XAI_VISION_MODEL: "grok-vision-x" });
  assert.equal(withPic.body.model, "grok-vision-x");
  const plain = await live({ messages: [{ role: "user", content: "你好" }] }, { XAI_VISION_MODEL: "grok-vision-x" });
  assert.equal(plain.body.model, "grok-4.7");
});

await check("图片不会进 D1 或日志", async () => {
  const sqls = [];
  const logs = [];
  const origLog = console.log;
  console.log = (...a) => logs.push(a.join(" "));
  const db = {
    prepare(sql) {
      const stmt = { bind: (...args) => { sqls.push(sql + " " + JSON.stringify(args)); return stmt; }, run: async () => ({}), first: async () => null, all: async () => ({ results: [] }) };
      return stmt;
    },
  };
  const ctx = { waitUntil(p) { ctx.p = p; } };
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response('data: {"type":"response.completed","response":{}}\n\n', { status: 200, headers: { "Content-Type": "text/event-stream" } });
  try {
    const response = await worker.fetch(
      new Request("https://worker.test/api/chat", { method: "POST", headers: { "Content-Type": "application/json", Origin: PAGES }, body: JSON.stringify({ messages: [{ role: "user", content: "看", image: JPEG }], mock: true }) }),
      { ALLOWED_ORIGINS: PAGES, MOCK_DELAY_MS: "0", DB: db },
      ctx,
    );
    await response.text();
    if (ctx.p) await ctx.p;
  } finally {
    globalThis.fetch = original;
    console.log = origLog;
  }
  const b64 = JPEG.split(",")[1];
  assert.equal(sqls.some((s) => s.includes(b64) || s.includes("data:image")), false);
  assert.equal(logs.some((s) => s.includes(b64) || s.includes("data:image")), false);
});

if (failed) {
  console.error("\n" + failed + " 项没过");
  process.exit(1);
}
console.log("\n全部通过");
