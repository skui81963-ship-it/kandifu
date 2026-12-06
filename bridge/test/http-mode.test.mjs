// 桥的 http 模式测试：对着假的 Cherry 统一网关，不需要真的 Cherry。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createBridge, loadConfig, cherryClient } from "../bridge.mjs";
import { createFakeCherry } from "./fake-cherry.mjs";

let failed = 0;
async function check(name, fn) {
  try { await fn(); console.log("  通过  " + name); }
  catch (err) { failed += 1; console.error("  失败  " + name); console.error(err); }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-http-"));
const workspace = path.join(tmp, "tasks");
fs.mkdirSync(workspace, { recursive: true });
const cherry = createFakeCherry({ root: workspace });
await new Promise((r) => cherry.listen(0, "127.0.0.1", r));
const cherryUrl = `http://127.0.0.1:${cherry.address().port}`;
const token = "t".repeat(64);
const mk = (over = {}) => ({
  agentMode: "http", workspace, timeoutMinutes: 1, port: 0, agentCommand: "", args: [], output: "ndjson",
  http: { baseUrl: cherryUrl, apiKey: "test-key", agentId: "agent-1", permissionMode: "auto", pollMs: 50, ...(over.http || {}) },
  ...Object.fromEntries(Object.entries(over).filter(([k]) => k !== "http")),
});
async function start(config) {
  const server = createBridge(config, token);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const auth = { Authorization: "Bearer " + token, "Content-Type": "application/json" };
  const post = (task, subdir) => fetch(base + "/jobs", { method: "POST", headers: auth, body: JSON.stringify({ task, subdir }) });
  const wait = async (id) => {
    for (let i = 0; i < 200; i++) {
      const job = await (await fetch(`${base}/jobs/${id}`, { headers: auth })).json();
      if (job.status !== "running") return job;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error("job never finished");
  };
  return { server, base, post, wait };
}

await check("健康检查：能连上 Cherry 并找到智能体", async () => {
  const b = await start(mk());
  const health = await (await fetch(b.base + "/health")).json();
  assert.equal(health.agentMode, "http");
  assert.equal(health.agentConfigured, true);
  assert.equal(health.agentFound, true);
  assert.equal(JSON.stringify(health).includes("test-key"), false, "不能把密钥露出来");
  b.server.close();
});

await check("健康检查：密钥不对时说得清楚", async () => {
  const b = await start(mk({ http: { apiKey: "wrong" } }));
  const health = await (await fetch(b.base + "/health")).json();
  assert.equal(health.agentFound, false);
  assert.match(health.note, /API 密钥/);
  b.server.close();
});

await check("派活：建会话、发消息、轮询，拿到回答和新文件", async () => {
  const b = await start(mk());
  const res = await b.post("做一个三页的PPT", "ppt");
  assert.equal(res.status, 202);
  const job = await b.wait((await res.json()).jobId);
  assert.equal(job.status, "done");
  assert.match(job.answer, /结果\.txt/);
  assert.deepEqual(job.files.created, ["ppt/结果.txt"]);
  const create = cherry.log.find((e) => e.method === "POST" && e.url.endsWith("/sessions"));
  assert.equal(create.body.workspace_path, path.join(workspace, "ppt"));
  assert.equal(create.auth, "Bearer test-key");
  const send = cherry.log.filter((e) => e.url.endsWith("/messages")).pop();
  assert.equal(send.body.permission_mode, "auto");
  assert.equal(send.body.content, "做一个三页的PPT");
  b.server.close();
});

await check("Cherry 说失败，桥也标成失败并带原因", async () => {
  const b = await start(mk());
  const job = await b.wait((await (await b.post("FAIL")).json()).jobId);
  assert.equal(job.status, "failed");
  assert.match(job.error, /模型额度用完了/);
  b.server.close();
});

await check("同一时间只做一件事", async () => {
  const b = await start(mk());
  const first = await (await b.post("SLEEP 先占着")).json();
  const second = await b.post("第二件");
  assert.equal(second.status, 409);
  b.server.close();
  // 清理：让第一件超时结束，不影响后面的测试
  cherry.sessions.forEach((s) => (s.status = "cancelled"));
  void first;
});

await check("超时：桥会让 Cherry 取消任务", async () => {
  const b = await start(mk({ timeoutMinutes: 0.02 }));
  const before = cherry.log.length;
  const job = await b.wait((await (await b.post("SLEEP 很久")).json()).jobId);
  assert.equal(job.status, "timeout");
  assert.ok(cherry.log.slice(before).some((e) => e.url.endsWith("/cancel")), "应该调用了 cancel");
  b.server.close();
});

await check("密钥错了：任务失败并提示去哪里改，不会卡住", async () => {
  const b = await start(mk({ http: { apiKey: "wrong" } }));
  const job = await b.wait((await (await b.post("随便")).json()).jobId);
  assert.equal(job.status, "failed");
  assert.match(job.error, /API 密钥/);
  b.server.close();
});

await check("Cherry 没开：提示去启动统一网关", async () => {
  const b = await start(mk({ http: { baseUrl: "http://127.0.0.1:1" } }));
  const job = await b.wait((await (await b.post("随便")).json()).jobId);
  assert.equal(job.status, "failed");
  assert.match(job.error, /统一网关/);
  b.server.close();
});

await check("没填密钥或智能体：派活直接报清楚的错", async () => {
  const b = await start(mk({ http: { apiKey: "" } }));
  const res = await b.post("x");
  assert.equal(res.status, 503);
  assert.equal((await res.json()).code, "agent_not_configured");
  b.server.close();
});

await check("配置：baseUrl 只能是本机；环境变量能给密钥", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-cfg-"));
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ agentMode: "http", http: { baseUrl: "http://evil.example:23333", apiKey: "k", agentId: "a" } }));
  assert.throws(() => loadConfig(dir), /本机/);
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ agentMode: "http", http: { baseUrl: "http://localhost:23333/", agentId: "a" } }));
  process.env.CHERRY_API_KEY = "from-env";
  const cfg = loadConfig(dir);
  delete process.env.CHERRY_API_KEY;
  assert.equal(cfg.http.apiKey, "from-env");
  assert.equal(cfg.http.baseUrl, "http://localhost:23333");
  assert.equal(cfg.agentMode, "http");
});

await check("默认仍是 cli 模式（老配置不受影响）", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-cfg2-"));
  assert.equal(loadConfig(dir).agentMode, "cli");
});

cherry.close();
fs.rmSync(tmp, { recursive: true, force: true });
if (failed) { console.error(`\n${failed} 项没过`); process.exit(1); }
console.log("\n全部通过");
