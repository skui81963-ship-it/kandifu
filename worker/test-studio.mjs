// 动作库：不联网。假的 R2 存图，假的 DeepSeek 只负责把请求记下来。
import assert from "node:assert/strict";
import worker from "./src/index.js";
import { buildSystemPrompt } from "./persona.js";
import {
  LOOK_TEXT,
  STUDIO_RULES,
  lookUnlabeled,
  resolvePose,
  sanitizeStudio,
  studioForPrompt,
  studioLines,
  takeMarkers,
  visionRequest,
} from "./src/studio.js";

function fakeR2() {
  const store = new Map();
  return {
    store,
    async put(key, body, options = {}) {
      const bytes = new Uint8Array(await new Response(body).arrayBuffer());
      store.set(key, { bytes, options });
      return { key, size: bytes.length };
    },
    async get(key) {
      const item = store.get(key);
      if (!item) return null;
      return { body: new Response(item.bytes).body, size: item.bytes.length };
    },
    async delete(keys) {
      for (const key of Array.isArray(keys) ? keys : [keys]) store.delete(key);
    },
  };
}

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const ORIGIN = "https://kandifu.pages.dev";
const CODE = "c0de-for-test";

function env(extra = {}) {
  return { FILES: fakeR2(), ACCESS_CODE: CODE, ALLOWED_ORIGINS: ORIGIN, ...extra };
}

async function call(env, path, { method = "GET", body, headers = {}, raw = false, code = CODE } = {}) {
  const h = { Origin: ORIGIN, ...headers };
  if (code) h["X-Access-Code"] = code;
  let payload;
  if (body !== undefined) {
    if (raw) payload = body;
    else {
      h["Content-Type"] = "application/json";
      payload = JSON.stringify(body);
    }
  }
  const res = await worker.fetch(new Request("https://worker.test" + path, { method, headers: h, body: payload }), env);
  const buf = new Uint8Array(await res.arrayBuffer());
  const type = res.headers.get("Content-Type") || "";
  if (type.includes("json")) return { status: res.status, body: JSON.parse(new TextDecoder().decode(buf)) };
  return { status: res.status, bytes: buf, type };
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

const LABELS = ["开心", "傲娇", "害羞", "担心", "生气", "温柔", "难过"];

await check("用法说明里没有我们起的表情名字", () => {
  for (const word of LABELS) assert.equal(STUDIO_RULES.includes(word), false, word);
  for (const word of LABELS) assert.equal(LOOK_TEXT.includes(word), false, word);
  assert.match(STUDIO_RULES, /\[\[pose:编号\]\]/);
  assert.match(STUDIO_RULES, /问他要一张/);
  assert.match(STUDIO_RULES, /平时那张/);
  assert.match(STUDIO_RULES, /每一轮/);
  assert.match(STUDIO_RULES, /回到平时那张/);
  assert.match(STUDIO_RULES, /不会留到这一轮/);
  assert.match(STUDIO_RULES, /和现在画面不同的编号/);
});

await check("提示词只带她自己的备注，没有动作库时不提动作库", () => {
  const plain = buildSystemPrompt({ card: { name: "测试", personality: "测试" } });
  assert.equal(plain.includes("【动作库】"), false);
  assert.match(plain, /【基本规则】/);
  const lined = studioLines({
    fallbackId: "p0",
    poses: [
      { id: "p0", note: "" },
      { id: "p1", note: "她自己写的一句" },
    ],
    inboxId: "in_abc",
  });
  assert.match(lined, /p1：她自己写的一句/);
  assert.match(lined, /p0：还没看过/);
  assert.match(lined, /平时那张的编号是 p0/);
  assert.match(lined, /\[\[avatar:in_abc\]\]/);
  assert.match(lined, /不要从动作库的编号里挑头像/);
  const withCurrent = studioLines({
    fallbackId: "p0",
    currentId: "p1",
    poses: [
      { id: "p0", note: "" },
      { id: "p1", note: "她自己写的一句" },
    ],
  });
  assert.match(withCurrent, /现在画面上的编号是 p1/);
  const badCurrent = sanitizeStudio({
    fallbackId: "p0",
    currentId: "没有",
    poses: [{ id: "p0" }, { id: "p1" }],
  });
  assert.equal(badCurrent.currentId, "");
  for (const word of LABELS) assert.equal(lined.includes(word), false, word);
  const withPrompt = buildSystemPrompt({
    studio: { fallbackId: "p0", poses: [{ id: "p0", note: "她自己写的一句" }] },
  });
  assert.match(withPrompt, /【动作库】/);
  assert.match(withPrompt, /她自己写的一句/);
  assert.match(withPrompt, /无条件接纳/);
});

await check("对不上的编号用平时那张；头像编号不能是动作图", () => {
  const studio = { fallbackId: "p0", poses: [{ id: "p0" }, { id: "p1", note: "一句" }], inboxId: "p1" };
  assert.equal(resolvePose("p1", studio), "p1");
  assert.equal(resolvePose("没有", studio), "p0");
  assert.equal(resolvePose("", studio), "p0");
  const clean = sanitizeStudio(studio);
  assert.equal(clean.inboxId, "");
  assert.equal(sanitizeStudio({ poses: [], inboxId: "in_abc" }), null);
});

await check("标记从正文里拿走，话还在", () => {
  const got = takeMarkers("今天还好。\n[[pose:p1]]\n[[avatar:in_abc]]\n[[look]]");
  assert.deepEqual(got.poses, ["p1"]);
  assert.deepEqual(got.avatars, ["in_abc"]);
  assert.equal(got.look, true);
  assert.equal(got.text.includes("pose"), false);
  assert.match(got.text, /今天还好/);
});

await check("R2 里已有她的备注时，不用网页带来的句子盖掉", async () => {
  const box = env();
  box.FILES.store.set(
    "studio/manifest.json",
    {
      bytes: new TextEncoder().encode(JSON.stringify({ fallbackId: "p0", poses: [{ id: "p0", note: "她存在库里的一句" }] })),
      options: {},
    },
  );
  const merged = await studioForPrompt(box, {
    fallbackId: "p0",
    poses: [{ id: "p0", note: "网页临时写的" }],
    inboxId: "in_pic",
    currentId: "p0",
  });
  assert.equal(merged.poses[0].note, "她存在库里的一句");
  assert.equal(merged.inboxId, "in_pic");
  assert.equal(merged.currentId, "p0");
});

await check("没有钥匙就不去读图", async () => {
  let called = false;
  const box = env();
  const result = await lookUnlabeled(box, async () => {
    called = true;
    return new Response("no");
  });
  assert.equal(result.skipped, "no_key");
  assert.equal(called, false);
});

await check("读图走 deepseek-flash，提示里不带标签，已有备注的不重写", async () => {
  const box = env({ DEEPSEEK_API_KEY: "secret-key" });
  await box.FILES.put("studio/pose/p0", PNG, { httpMetadata: { contentType: "image/png" } });
  await box.FILES.put("studio/pose/p1", PNG, { httpMetadata: { contentType: "image/png" } });
  await box.FILES.put(
    "studio/manifest.json",
    JSON.stringify({
      fallbackId: "p0",
      poses: [
        { id: "p0", note: "已经写过" },
        { id: "p1", note: "" },
      ],
    }),
  );
  const seen = [];
  const result = await lookUnlabeled(box, async (url, init) => {
    seen.push({ url, init });
    assert.equal(init.headers.Authorization.includes("secret-key"), true);
    return new Response(JSON.stringify({ choices: [{ message: { content: "她靠着椅背，眼睛眯着。" } }] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, "https://api.deepseek.com/chat/completions");
  const body = JSON.parse(seen[0].init.body);
  assert.equal(body.model, "deepseek-flash");
  assert.ok(body.max_tokens >= 1024);
  assert.equal(body.messages[0].content[0].text, LOOK_TEXT);
  assert.equal(body.messages[0].content[1].type, "image_url");
  assert.match(body.messages[0].content[1].image_url.url, /^data:image\/png;base64,/);
  for (const word of LABELS) assert.equal(body.messages[0].content[0].text.includes(word), false);
  assert.equal(result.failed, 0);
  assert.equal(result.notes.length, 1);
  assert.equal(result.notes[0].id, "p1");
  assert.match(result.notes[0].note, /椅背/);
  const again = [];
  await lookUnlabeled(box, async () => {
    again.push(1);
    return new Response("no", { status: 500 });
  });
  assert.equal(again.length, 0);
  const req = visionRequest({ DEEPSEEK_API_KEY: "k", DEEPSEEK_VISION_MODEL: "deepseek-flash" }, "data:image/png;base64,YQ==");
  const vision = JSON.parse(req.init.body);
  assert.equal(vision.model, "deepseek-flash");
  assert.ok(vision.max_tokens >= 1024);
  assert.deepEqual(Object.keys(vision).sort(), ["max_tokens", "messages", "model", "temperature"]);
});

await check("推理把额度用完、正文为空时不写备注，并记下失败次数", async () => {
  const box = env({ DEEPSEEK_API_KEY: "secret-key" });
  await box.FILES.put("studio/pose/p0", PNG, { httpMetadata: { contentType: "image/png" } });
  await box.FILES.put("studio/pose/p1", PNG, { httpMetadata: { contentType: "image/png" } });
  await box.FILES.put(
    "studio/manifest.json",
    JSON.stringify({
      fallbackId: "p0",
      poses: [
        { id: "p0", note: "已经写过" },
        { id: "p1", note: "" },
      ],
    }),
  );
  const result = await lookUnlabeled(box, async () => {
    return new Response(
      JSON.stringify({
        choices: [{ finish_reason: "length", message: { content: "", reasoning_content: "thinking" } }],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  });
  assert.equal(result.ok, true);
  assert.equal(result.notes.length, 0);
  assert.equal(result.failed, 1);
  const saved = JSON.parse(new TextDecoder().decode(box.FILES.store.get("studio/manifest.json").bytes));
  assert.equal(saved.poses[0].note, "已经写过");
  assert.equal(saved.poses[1].note, "");
});

await check("上传和读取不接收路径穿越，头像不能选动作图", async () => {
  const box = env();
  const denied = await call(box, "/api/studio", { code: "wrong" });
  assert.equal(denied.status, 401);
  const put = await call(box, "/api/studio/file/pose/p0", {
    method: "PUT",
    raw: true,
    body: PNG,
    headers: { "Content-Type": "image/png", "X-Studio-Fallback": "1" },
  });
  assert.equal(put.status, 200);
  const slip = await call(box, "/api/studio/file/pose/..%2F..%2Fpersona.js");
  assert.equal(slip.status, 404);
  const sceneBad = await call(box, "/api/studio/file/scene/not-a-layer", { method: "PUT", raw: true, body: PNG });
  assert.equal(sceneBad.status, 404);
  const list = await call(box, "/api/studio");
  assert.equal(list.body.fallbackId, "p0");
  assert.equal(list.body.poses[0].note, "");
  assert.equal(list.body.poses[0].url, "/api/studio/file/pose/p0");
  const bin = await call(box, "/api/studio/file/pose/p0");
  assert.equal(bin.status, 200);
  assert.equal(bin.type.includes("image/png"), true);
  const inbox = await call(box, "/api/studio/file/inbox/in_pic", { method: "PUT", raw: true, body: PNG });
  assert.equal(inbox.status, 200);
  const asPose = await call(box, "/api/studio/avatar", { method: "POST", body: { id: "p0" } });
  assert.equal(asPose.status, 400);
  const asInbox = await call(box, "/api/studio/avatar", { method: "POST", body: { id: "in_pic" } });
  assert.equal(asInbox.status, 200);
  const nudged = await call(box, "/api/studio/nudge", { method: "POST", body: { id: "p0", x: 99, y: -1.26 } });
  assert.equal(nudged.body.chairX, 8);
  assert.equal(nudged.body.chairY, -1.3);
  const diary = await call(box, "/api/studio/diary", { method: "PUT", body: { pages: ["第一页", "第二页"] } });
  assert.deepEqual(diary.body.pages, ["第一页", "第二页"]);
});

if (failed) {
  console.error(failed + " 个失败");
  process.exit(1);
}
console.log("动作库测试通过");
