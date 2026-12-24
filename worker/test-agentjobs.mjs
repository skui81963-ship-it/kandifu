// 手机远程派活（信箱）的测试。不联网、不要 wrangler：用 Node 自带的 SQLite 假装成 D1。
// 运行：node test-agentjobs.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import worker from "./src/index.js";
import {
  cleanupAgentJobs,
  resetAgentSchemaCache,
  tokenMatches,
  PENDING_TTL,
  CLAIMED_TTL,
  KEEP_FINISHED,
} from "./src/agentjobs.js";

function fakeD1() {
  const db = new DatabaseSync(":memory:");
  const wrap = (sql, args = []) => ({
    bind: (...a) => wrap(sql, a),
    run: async () => {
      const r = db.prepare(sql).run(...args);
      return { success: true, meta: { changes: Number(r.changes) } };
    },
    all: async () => ({ results: db.prepare(sql).all(...args).map((r) => ({ ...r })) }),
    first: async () => {
      const r = db.prepare(sql).get(...args);
      return r ? { ...r } : null;
    },
  });
  return { prepare: (sql) => wrap(sql), raw: db };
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

const CODE = "c0de-for-test";
const BRIDGE = "b".repeat(48);
const ORIGIN = "https://kandifu.pages.dev";
function freshEnv(extra = {}) {
  resetAgentSchemaCache();
  return { DB: fakeD1(), ACCESS_CODE: CODE, BRIDGE_TOKEN: BRIDGE, ALLOWED_ORIGINS: ORIGIN, ...extra };
}
const ctx = { waitUntil() {} };
async function web(env, path, { method = "GET", body, code = CODE } = {}) {
  const headers = { "Content-Type": "application/json", Origin: ORIGIN };
  if (code) headers["X-Access-Code"] = code;
  const res = await worker.fetch(new Request("https://worker.test" + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), env, ctx);
  return { status: res.status, body: await res.json(), text: null };
}
async function bridge(env, path, { body, token = BRIDGE } = {}) {
  const headers = { "Content-Type": "application/json" };
  if (token) headers.Authorization = "Bearer " + token;
  const res = await worker.fetch(new Request("https://worker.test" + path, { method: "POST", headers, body: JSON.stringify(body || {}) }), env, ctx);
  const raw = await res.text();
  return { status: res.status, body: JSON.parse(raw), raw };
}

await check("没有数据库：503，聊天以外的东西不受影响", async () => {
  const env = { ACCESS_CODE: CODE, BRIDGE_TOKEN: BRIDGE, ALLOWED_ORIGINS: ORIGIN };
  const res = await web(env, "/api/agent/jobs", { method: "POST", body: { task: "x" } });
  assert.equal(res.status, 503);
});

await check("网页接口要访问口令；桥接口不认口令，只认 BRIDGE_TOKEN", async () => {
  const env = freshEnv();
  assert.equal((await web(env, "/api/agent/jobs", { method: "POST", body: { task: "x" }, code: "" })).status, 401);
  assert.equal((await web(env, "/api/agent/jobs", { method: "POST", body: { task: "x" }, code: "wrong" })).status, 401);
  // 只带口令不带令牌，桥接口不放行
  const res = await worker.fetch(
    new Request("https://worker.test/bridge/jobs/claim", { method: "POST", headers: { "X-Access-Code": CODE } }),
    env,
    ctx,
  );
  assert.equal(res.status, 401);
  const wrong = await bridge(env, "/bridge/jobs/claim", { token: "nope" });
  assert.equal(wrong.status, 401);
  assert.equal(wrong.raw.includes(BRIDGE), false, "不能把令牌写回响应");
  // 令牌前缀对也不行
  assert.equal((await bridge(env, "/bridge/jobs/claim", { token: BRIDGE.slice(0, 40) })).status, 401);
});

await check("Worker 没设 BRIDGE_TOKEN：桥接口一律 503", async () => {
  const env = freshEnv({ BRIDGE_TOKEN: "" });
  const res = await bridge(env, "/bridge/jobs/claim");
  assert.equal(res.status, 503);
  assert.equal(res.body.code, "bridge_off");
});

await check("完整一轮：建任务 → 电脑取走 → 送回结果 → 网页读到", async () => {
  const env = freshEnv();
  const created = await web(env, "/api/agent/jobs", { method: "POST", body: { task: "做一个三页的光合作用 PPT", subdir: "ppt" } });
  assert.equal(created.status, 201);
  assert.equal(created.body.status, "pending");
  assert.equal(created.body.bridgeOnline, false);
  const id = created.body.id;

  const claim = await bridge(env, "/bridge/jobs/claim");
  assert.equal(claim.status, 200);
  assert.deepEqual(claim.body.job, { id, task: "做一个三页的光合作用 PPT", subdir: "ppt" });
  const again = await bridge(env, "/bridge/jobs/claim");
  assert.equal(again.body.job, null, "同一条不会被取两次");

  const mid = await web(env, "/api/agent/jobs/" + id);
  assert.equal(mid.body.status, "claimed");
  assert.equal(mid.body.bridgeOnline, true);

  const result = { status: "done", answer: "做好了", files: { created: ["ppt/光合作用.pptx"], modified: [] }, workspace: "C:/Users/me/Desktop/kandifu-tasks/ppt" };
  const posted = await bridge(env, `/bridge/jobs/${id}/result`, { body: { status: "done", result } });
  assert.equal(posted.status, 200);
  const done = await web(env, "/api/agent/jobs/" + id);
  assert.equal(done.body.status, "done");
  assert.deepEqual(done.body.result.files.created, ["ppt/光合作用.pptx"]);
  // 再送一次不会覆盖
  assert.equal((await bridge(env, `/bridge/jobs/${id}/result`, { body: { status: "failed" } })).status, 409);
});

await check("取消：没被取走的能取消，桥再送结果会被拒；已取走的取消不了", async () => {
  const env = freshEnv();
  const a = (await web(env, "/api/agent/jobs", { method: "POST", body: { task: "A" } })).body.id;
  const cancel = await web(env, `/api/agent/jobs/${a}/cancel`, { method: "POST" });
  assert.equal(cancel.status, 200);
  assert.equal(cancel.body.status, "canceled");
  assert.equal((await bridge(env, "/bridge/jobs/claim")).body.job, null, "取消的不会被电脑取走");
  assert.equal((await bridge(env, `/bridge/jobs/${a}/result`, { body: { status: "done" } })).status, 409);

  const b = (await web(env, "/api/agent/jobs", { method: "POST", body: { task: "B" } })).body.id;
  await bridge(env, "/bridge/jobs/claim");
  const late = await web(env, `/api/agent/jobs/${b}/cancel`, { method: "POST" });
  assert.equal(late.status, 409);
  assert.equal(late.body.status, "claimed");
});

await check("坏数据：空任务、跑出去的子文件夹、不存在的任务、排太多", async () => {
  const env = freshEnv();
  assert.equal((await web(env, "/api/agent/jobs", { method: "POST", body: { task: "  " } })).status, 400);
  for (const subdir of ["../x", "/etc", "a/../../b", "C:Windows", "C:\\Users\\devogreen\\..\\Windows"]) {
    assert.equal((await web(env, "/api/agent/jobs", { method: "POST", body: { task: "x", subdir } })).status, 400, subdir);
  }
  assert.equal((await web(env, "/api/agent/jobs/00000000-0000-0000-0000-000000000000")).status, 404);
  for (let i = 0; i < 5; i += 1) assert.equal((await web(env, "/api/agent/jobs", { method: "POST", body: { task: "t" + i } })).status, 201);
  const full = await web(env, "/api/agent/jobs", { method: "POST", body: { task: "第六件" } });
  assert.equal(full.status, 429);
  assert.equal(full.body.code, "queue_full");
});

await check("文件夹：相对路径仍可用，Windows 绝对路径也能建任务并交给桥", async () => {
  const env = freshEnv();
  const cases = ["ppt/week1", "C:\\Users\\devogreen", "C:/Users/devogreen/Desktop", "D:\\资料", "W:\\share", ""];
  for (const subdir of cases) {
    const created = await web(env, "/api/agent/jobs", { method: "POST", body: { task: "folder " + (subdir || "default"), subdir } });
    assert.equal(created.status, 201, subdir || "(empty)");
    assert.equal(created.body.subdir, subdir);
    const claimed = (await bridge(env, "/bridge/jobs/claim")).body.job;
    assert.equal(claimed.subdir, subdir);
    await bridge(env, `/bridge/jobs/${claimed.id}/result`, { body: { status: "done", result: { status: "done", answer: "ok" } } });
  }
});

await check("按顺序取：先建的先做", async () => {
  const env = freshEnv();
  const first = (await web(env, "/api/agent/jobs", { method: "POST", body: { task: "先" } })).body.id;
  await new Promise((r) => setTimeout(r, 5));
  await web(env, "/api/agent/jobs", { method: "POST", body: { task: "后" } });
  assert.equal((await bridge(env, "/bridge/jobs/claim")).body.job.id, first);
});

await check("清理：没人取的过期、取走没回音的失败、做完 7 天后删除", async () => {
  const env = freshEnv();
  await cleanupAgentJobs(env, Date.now()); // 建表
  const now = Date.now();
  const insert = (id, status, created, updated, claimed = null) =>
    env.DB.raw
      .prepare("INSERT INTO agent_jobs (id, task, subdir, status, created_at, updated_at, claimed_at) VALUES (?, 't', '', ?, ?, ?, ?)")
      .run(id, status, created, updated, claimed);
  insert("old-pending-1", "pending", now - PENDING_TTL - 1000, now - PENDING_TTL - 1000);
  insert("new-pending-1", "pending", now - 1000, now - 1000);
  insert("stale-claimed", "claimed", now - CLAIMED_TTL - 5000, now - CLAIMED_TTL - 5000, now - CLAIMED_TTL - 5000);
  insert("old-done-0001", "done", now - KEEP_FINISHED - 5000, now - KEEP_FINISHED - 5000);
  insert("new-done-0001", "done", now - 1000, now - 1000);
  const report = await cleanupAgentJobs(env, now);
  assert.deepEqual(report, { expired: 1, stale: 1, deleted: 1 });
  const status = (id) => env.DB.raw.prepare("SELECT status FROM agent_jobs WHERE id = ?").get(id)?.status;
  assert.equal(status("old-pending-1"), "failed");
  assert.equal(status("new-pending-1"), "pending");
  assert.equal(status("stale-claimed"), "failed");
  assert.equal(status("old-done-0001"), undefined);
  assert.equal(status("new-done-0001"), "done");
});

await check("旧桥不带支持标记时，拿不到 [[glance]]，普通任务仍能取", async () => {
  const env = freshEnv();
  await bridge(env, "/bridge/jobs/claim");
  const glanceId = "glance-job-01";
  const now = Date.now();
  await env.DB.prepare(
    "INSERT INTO agent_jobs (id, task, subdir, status, created_at, updated_at) VALUES (?1, ?2, '', 'pending', ?3, ?3)",
  )
    .bind(glanceId, '[[glance]]{"query":"灯"}', now - 1000)
    .run();
  const created = await web(env, "/api/agent/jobs", { method: "POST", body: { task: "做一个三页的光合作用 PPT" } });
  assert.equal(created.status, 201);
  const oldClaim = await bridge(env, "/bridge/jobs/claim");
  assert.equal(oldClaim.body.job.task, "做一个三页的光合作用 PPT");
  const leftover = await env.DB.prepare("SELECT status FROM agent_jobs WHERE id = ?1").bind(glanceId).first();
  assert.equal(leftover.status, "pending");
  const headers = { "Content-Type": "application/json", Authorization: "Bearer " + BRIDGE, "X-Kandifu-Glance": "1" };
  const newClaim = await worker.fetch(
    new Request("https://worker.test/bridge/jobs/claim", { method: "POST", headers, body: "{}" }),
    env,
    ctx,
  );
  const body = await newClaim.json();
  assert.equal(body.job.id, glanceId);
  assert.match(body.job.task, /^\[\[glance\]\]/);
});

await check("定时任务 scheduled() 也会顺手清理信箱", async () => {
  const env = freshEnv();
  // 定时任务还会跑提醒那一套，先按真实迁移建好那些表，再把信箱迁移也跑一遍（重复执行不报错）。
  for (const file of ["migrations/0001_v2.sql", "migrations/0003_agent_jobs.sql", "migrations/0003_agent_jobs.sql"]) {
    env.DB.raw.exec(fs.readFileSync(new URL(file, import.meta.url), "utf8"));
  }
  const promises = [];
  await worker.scheduled({ scheduledTime: Date.now() }, env, { waitUntil: (p) => promises.push(p) });
  await Promise.all(promises);
  const tables = env.DB.raw.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='agent_jobs'").all();
  assert.equal(tables.length, 1);
});

await check("tokenMatches：对、错、空", async () => {
  assert.equal(await tokenMatches(BRIDGE, BRIDGE), true);
  assert.equal(await tokenMatches(BRIDGE + "x", BRIDGE), false);
  assert.equal(await tokenMatches("", BRIDGE), false);
  assert.equal(await tokenMatches(BRIDGE, ""), false);
});

console.log(`\n${passed} 通过，${failed} 失败`);
if (failed) process.exit(1);
