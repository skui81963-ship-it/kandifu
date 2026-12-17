// 角色卡的私有副本：不联网。假的 R2 只负责记下读写。
// 测试数据是虚构的示例，不要写真实的人名或私人设定。
import assert from "node:assert/strict";
import worker from "./src/index.js";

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

const ORIGIN = "https://kandifu.pages.dev";
const CODE = "c0de-for-test";
const KEY = "card/current.json";

const SAMPLE = {
  name: "示例搭档",
  userName: "同学",
  age: "二十出头",
  appearance: "短发，圆框眼镜。虚构示例。",
  personality: "耐心，讲完会停一下。",
  speakingStyle: "短句。",
  examples: [{ situation: "日常", line: "今天还剩哪一条？" }],
  nicknames: { daily: "同学", caring: "朋友", teasing: "小马虎", comforting: "伙伴" },
  emotionalSupport: "先听完。",
  studyBuddy: "一次只问一个小问题。",
  avatar: "data:image/png;base64,AAAA",
  secret: "不要写进仓库",
};

function env(extra = {}) {
  return { FILES: fakeR2(), ACCESS_CODE: CODE, ALLOWED_ORIGINS: ORIGIN, ...extra };
}

async function call(box, path, { method = "GET", body, code = CODE, raw = false } = {}) {
  const headers = { Origin: ORIGIN };
  if (code) headers["X-Access-Code"] = code;
  let payload;
  if (body !== undefined) {
    if (!raw) headers["Content-Type"] = "application/json";
    payload = raw ? body : JSON.stringify(body);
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

function stored(box) {
  const item = box.FILES.store.get(KEY);
  if (!item) return null;
  return JSON.parse(new TextDecoder().decode(item.bytes));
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

await check("没有口令或口令不对时不能读写角色卡", async () => {
  const box = env();
  const missing = await call(box, "/api/card", { code: "" });
  assert.equal(missing.status, 401);
  assert.equal(missing.body.code, "access_code");
  const wrong = await call(box, "/api/card", { code: "nope" });
  assert.equal(wrong.status, 401);
  const put = await call(box, "/api/card", { method: "PUT", code: "nope", body: SAMPLE });
  assert.equal(put.status, 401);
  assert.equal(box.FILES.store.has(KEY), false);
  const del = await call(box, "/api/card", { method: "DELETE", code: "" });
  assert.equal(del.status, 401);
});

await check("空仓库读到 null，非法或空卡片拒绝并不写入", async () => {
  const box = env();
  const empty = await call(box, "/api/card");
  assert.equal(empty.status, 200);
  assert.equal(empty.body.card, null);
  for (const body of [{}, { card: {} }, { card: { avatar: SAMPLE.avatar, userName: "同学" } }, { name: "   ", personality: "" }]) {
    const rejected = await call(box, "/api/card", { method: "PUT", body });
    assert.equal(rejected.status, 400, JSON.stringify(body));
  }
  const badJson = await call(box, "/api/card", { method: "PUT", body: "{", raw: true });
  assert.equal(badJson.status, 400);
  const post = await call(box, "/api/card", { method: "POST", body: SAMPLE });
  assert.equal(post.status, 405);
  assert.equal(box.FILES.store.has(KEY), false);
});

await check("PUT 接受包一层或直接的卡片，只保存规范化字段", async () => {
  const box = env();
  const wrapped = await call(box, "/api/card", { method: "PUT", body: { card: SAMPLE } });
  assert.equal(wrapped.status, 200);
  assert.equal(wrapped.body.ok, true);
  assert.equal(wrapped.body.card.name, "示例搭档");
  assert.equal(wrapped.body.card.personality, SAMPLE.personality);
  assert.equal(wrapped.body.card.avatar, undefined);
  assert.equal(wrapped.body.card.secret, undefined);
  const saved = stored(box);
  assert.equal(saved.name, "示例搭档");
  assert.equal(saved.avatar, undefined);
  assert.equal(JSON.stringify(saved).includes("不要写进仓库"), false);
  assert.equal(JSON.stringify(saved).includes("base64"), false);
  assert.equal(box.FILES.store.get(KEY).options.httpMetadata.contentType, "application/json");

  const direct = await call(box, "/api/card", {
    method: "PUT",
    body: { name: "另一位示例", personality: "更安静", extra: "丢掉" },
  });
  assert.equal(direct.status, 200);
  assert.equal(direct.body.card.name, "另一位示例");
  assert.equal(direct.body.card.extra, undefined);
  const again = await call(box, "/api/card");
  assert.equal(again.status, 200);
  assert.equal(again.body.card.name, "另一位示例");
  assert.equal(again.body.card.personality, "更安静");
  assert.equal(again.body.card.userName, "");
});

await check("DELETE 删掉私有副本，再读是 null", async () => {
  const box = env();
  await call(box, "/api/card", { method: "PUT", body: SAMPLE });
  assert.equal(box.FILES.store.has(KEY), true);
  const removed = await call(box, "/api/card", { method: "DELETE" });
  assert.equal(removed.status, 200);
  assert.equal(removed.body.ok, true);
  assert.equal(box.FILES.store.has(KEY), false);
  const after = await call(box, "/api/card");
  assert.equal(after.body.card, null);
  const again = await call(box, "/api/card", { method: "DELETE" });
  assert.equal(again.status, 200);
  assert.equal(again.body.ok, true);
});

await check("没有文件仓库时不假装存上了", async () => {
  const box = env({ FILES: undefined });
  const res = await call(box, "/api/card");
  assert.equal(res.status, 503);
  assert.equal(res.body.code, "no_store");
});

if (failed) {
  console.error(failed + " 个失败");
  process.exit(1);
}
console.log("角色卡测试通过");
