// 看视频截图的上传。不联网。
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import worker from "./src/index.js";
import { resetAgentSchemaCache } from "./src/agentjobs.js";
import { frameKey, handleGlanceFrames, loadGlanceFrames } from "./src/glanceframes.js";
import { MAX_WATCH_FRAMES } from "./src/glance.js";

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
  return { prepare: (sql) => wrap(sql), raw: db };
}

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

const BRIDGE = "b".repeat(48);
const ORIGIN = "https://kandifu.pages.dev";
const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xd9, 1, 2, 3, 4, 5, 6, 7, 8]);

function freshEnv() {
  resetAgentSchemaCache();
  const DB = fakeD1();
  DB.raw.exec(`CREATE TABLE agent_jobs (
    id TEXT PRIMARY KEY, task TEXT NOT NULL, subdir TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending', result TEXT,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, claimed_at INTEGER)`);
  return { DB, FILES: fakeR2(), BRIDGE_TOKEN: BRIDGE, ALLOWED_ORIGINS: ORIGIN };
}

async function putFrame(env, jobId, index, bytes = JPEG, token = BRIDGE) {
  return worker.fetch(
    new Request(`https://worker.test/bridge/jobs/${jobId}/glance-frames?i=${index}`, {
      method: "PUT",
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "image/jpeg",
        "Content-Length": String(bytes.length),
      },
      body: bytes,
    }),
    env,
    { waitUntil() {} },
  );
}

console.log("画面上传");

await check("只有领走的去看任务能上传画面，普通任务和错令牌不行", async () => {
  const env = freshEnv();
  const now = Date.now();
  env.DB.raw
    .prepare("INSERT INTO agent_jobs (id, task, subdir, status, created_at, updated_at, claimed_at) VALUES (?, ?, '', 'claimed', ?, ?, ?)")
    .run("glance-job-01", '[[glance]]{"query":"灯"}', now, now, now);
  env.DB.raw
    .prepare("INSERT INTO agent_jobs (id, task, subdir, status, created_at, updated_at, claimed_at) VALUES (?, ?, '', 'claimed', ?, ?, ?)")
    .run("code-job-0001", "写一段代码", now, now, now);
  const ok = await putFrame(env, "glance-job-01", 0);
  assert.equal(ok.status, 201);
  assert.equal(env.FILES.store.has(frameKey("glance-job-01", 0)), true);
  const loaded = await loadGlanceFrames(env, "glance-job-01", 1);
  assert.equal(loaded.length, 1);
  assert.match(loaded[0], /^data:image\/jpeg;base64,/);
  assert.equal((await putFrame(env, "code-job-0001", 0)).status, 400);
  assert.equal((await putFrame(env, "glance-job-01", 0, JPEG, "wrong-token-wrong-token-wrong-token-12")).status, 401);
  assert.equal((await putFrame(env, "glance-job-01", MAX_WATCH_FRAMES)).status, 400);
});

await check("画面不走手机下载列表", async () => {
  const env = freshEnv();
  const json = (data, status) => new Response(JSON.stringify(data), { status });
  const res = await handleGlanceFrames(
    new Request("https://worker.test/api/agent/files/x/link", { method: "POST" }),
    env,
    new URL("https://worker.test/api/agent/files/x/link"),
    ORIGIN,
    json,
  );
  assert.equal(res, null);
});

console.log(failed ? failed + " 失败" : "全部通过 " + passed);
if (failed) process.exit(1);
