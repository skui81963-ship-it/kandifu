// 手机远程模式的测试：假的线上信箱（Worker）+ 假的 Cherry，不联网。
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createBridge, createRemotePoller, loadConfig } from "../bridge.mjs";
import { createFakeCherry } from "./fake-cherry.mjs";

let failed = 0;
async function check(name, fn) {
  try { await fn(); console.log("  通过  " + name); }
  catch (err) { failed += 1; console.error("  失败  " + name); console.error(err); }
}

const TOKEN = "r".repeat(48);
// 假信箱：和 worker/src/agentjobs.js 的 /bridge/* 说同样的话。
function fakeMailbox() {
  const jobs = [];
  const results = new Map();
  const log = [];
  const server = http.createServer(async (req, res) => {
    if (req.method === "PUT") {
      // 文件回传（details 见 upload.test.mjs）：这里只收下。
      req.resume();
      await new Promise((r) => req.on("end", r));
      res.writeHead(201, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ ok: true, file: {} }));
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
    log.push({ url: req.url, auth: req.headers.authorization });
    const send = (status, data) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(data)); };
    if (req.headers.authorization !== "Bearer " + TOKEN) return send(401, { error: "桥的令牌不对。", code: "bridge_token" });
    if (req.url === "/bridge/jobs/claim") {
      const job = jobs.find((j) => j.status === "pending");
      if (!job) return send(200, { job: null });
      job.status = "claimed";
      return send(200, { job: { id: job.id, task: job.task, subdir: job.subdir } });
    }
    const m = req.url.match(/^\/bridge\/jobs\/([\w-]+)\/result$/);
    if (m) {
      const job = jobs.find((j) => j.id === m[1]);
      if (!job || job.status !== "claimed") return send(409, { ok: false });
      job.status = body.status;
      results.set(job.id, body);
      return send(200, { ok: true, status: body.status });
    }
    send(404, { error: "no" });
  });
  return { server, jobs, results, log, add: (task, subdir = "") => { const id = "job-" + (jobs.length + 1) + "-xxxxxxxx"; jobs.push({ id, task, subdir, status: "pending" }); return id; } };
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-remote-"));
const workspace = path.join(tmp, "tasks");
fs.mkdirSync(workspace, { recursive: true });
const cherry = createFakeCherry({ root: workspace });
await new Promise((r) => cherry.listen(0, "127.0.0.1", r));
const box = fakeMailbox();
await new Promise((r) => box.server.listen(0, "127.0.0.1", r));
const mailUrl = `http://127.0.0.1:${box.server.address().port}`;
const cherryUrl = `http://127.0.0.1:${cherry.address().port}`;
const config = (over = {}) => ({
  agentMode: "http", workspace, timeoutMinutes: 1, port: 0, agentCommand: "", args: [], output: "ndjson",
  http: { baseUrl: cherryUrl, apiKey: "test-key", agentId: "agent-1", permissionMode: "auto", pollMs: 50 },
  remote: { workerUrl: mailUrl, token: TOKEN, pollSeconds: 5, ...(over.remote || {}) },
});
const quiet = () => {};

await check("信箱是空的：只问一下，不做事；带着桥令牌", async () => {
  const cfg = config();
  const bridge = createBridge(cfg, "t".repeat(64));
  const poller = createRemotePoller(cfg, bridge, { log: quiet, waitMs: 20 });
  const out = await poller.tick();
  assert.deepEqual(out, { job: null });
  assert.equal(box.log.at(-1).auth, "Bearer " + TOKEN);
  assert.ok(bridge.remoteStatus.lastOkAt);
});

await check("手机确认过的任务：取走 → 交给 Cherry → 结果送回信箱", async () => {
  const cfg = config();
  const bridge = createBridge(cfg, "t".repeat(64));
  const poller = createRemotePoller(cfg, bridge, { log: quiet, waitMs: 20 });
  const id = box.add("做一个三页的PPT", "ppt");
  const out = await poller.tick();
  assert.equal(out.job, id);
  assert.equal(out.posted, 200);
  const sent = box.results.get(id);
  assert.equal(sent.status, "done");
  assert.match(sent.result.answer, /结果\.txt/);
  assert.deepEqual(sent.result.files.created, ["ppt/结果.txt"]);
  assert.equal(sent.result.via, "remote");
  assert.ok(fs.existsSync(path.join(workspace, "ppt", "结果.txt")));
});

await check("Cherry 失败：结果标成 failed 并带原因送回", async () => {
  const cfg = config();
  const bridge = createBridge(cfg, "t".repeat(64));
  const poller = createRemotePoller(cfg, bridge, { log: quiet, waitMs: 20 });
  const id = box.add("FAIL 这件做不了");
  await poller.tick();
  assert.equal(box.results.get(id).status, "failed");
  assert.match(box.results.get(id).result.error, /模型额度用完了/);
});

await check("子文件夹跑出工作区：不开工，直接送回失败", async () => {
  const cfg = config();
  const bridge = createBridge(cfg, "t".repeat(64));
  const poller = createRemotePoller(cfg, bridge, { log: quiet, waitMs: 20 });
  const id = box.add("x", "../../escape");
  await poller.tick();
  assert.equal(box.results.get(id).status, "failed");
  assert.match(box.results.get(id).result.error, /工作区/);
});

await check("本机正在干活时不去取，等空了再取", async () => {
  const cfg = config();
  const bridge = createBridge(cfg, "t".repeat(64));
  const poller = createRemotePoller(cfg, bridge, { log: quiet, waitMs: 20 });
  const local = bridge.startTask("SLEEP 本机的活", "");
  assert.equal(local.status, 202);
  const id = box.add("排在后面的");
  assert.deepEqual(await poller.tick(), { skipped: "local" });
  assert.equal(box.jobs.find((j) => j.id === id).status, "pending");
  // 等本机这件真的在 Cherry 里跑起来，再让它结束。
  for (let i = 0; i < 100 && ![...cherry.sessions.values()].some((s) => s.status === "running"); i++) await new Promise((r) => setTimeout(r, 20));
  cherry.sessions.forEach((s) => (s.status = "cancelled"));
  for (let i = 0; i < 100 && bridge.isBusy(); i++) await new Promise((r) => setTimeout(r, 30));
  const out = await poller.tick();
  assert.equal(out.job, id, JSON.stringify(out));
});

await check("令牌不对：记下清楚的错误，不崩，也不把令牌打出来", async () => {
  const lines = [];
  const cfg = config({ remote: { token: "wrong-token-value" } });
  const bridge = createBridge(cfg, "t".repeat(64));
  const poller = createRemotePoller(cfg, bridge, { log: (l) => lines.push(l), waitMs: 20 });
  const out = await poller.tick();
  assert.match(out.error, /桥令牌不对/);
  await poller.tick();
  assert.equal(lines.length, 1, "同样的错误只打印一次");
  assert.equal(lines.join("").includes("wrong-token-value"), false);
  assert.equal(JSON.stringify(bridge.remoteStatus).includes("wrong-token-value"), false);
});

await check("线上后端连不上：说清楚，下次再试", async () => {
  const cfg = config({ remote: { workerUrl: "http://127.0.0.1:1" } });
  const bridge = createBridge(cfg, "t".repeat(64));
  const poller = createRemotePoller(cfg, bridge, { log: quiet, waitMs: 20 });
  assert.match((await poller.tick()).error, /连不上线上后端/);
});

await check("健康检查会说手机远程开没开、上次连上没有（没有令牌）", async () => {
  const cfg = config();
  const bridge = createBridge(cfg, "t".repeat(64));
  await new Promise((r) => bridge.listen(0, "127.0.0.1", r));
  const health = await (await fetch(`http://127.0.0.1:${bridge.address().port}/health`)).json();
  assert.equal(health.remote.configured, true);
  assert.equal(JSON.stringify(health).includes(TOKEN), false);
  bridge.close();
});

await check("配置：workerUrl 只能是 https（本机测试可用 127.0.0.1）；令牌可以来自环境变量", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-rcfg-"));
  const write = (remote) => fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ remote }));
  write({ workerUrl: "http://evil.example", token: "x" });
  assert.throws(() => loadConfig(dir), /https/);
  write({ workerUrl: "https://kandifu-worker.kandifu.workers.dev/", token: "" });
  process.env.KANDIFU_BRIDGE_TOKEN = "from-env";
  const cfg = loadConfig(dir);
  delete process.env.KANDIFU_BRIDGE_TOKEN;
  assert.equal(cfg.remote.workerUrl, "https://kandifu-worker.kandifu.workers.dev");
  assert.equal(cfg.remote.token, "from-env");
  assert.equal(cfg.remote.pollSeconds, 5);
  write(undefined);
  assert.equal(loadConfig(dir).remote.workerUrl, "", "没写 remote 就是不开");
  write({ workerUrl: "https://kandifu-worker.kandifu.workers.dev", token: "把令牌粘到这里" });
  assert.equal(loadConfig(dir).remote.token, "", "模板里的中文提示不算令牌");
  fs.writeFileSync(path.join(dir, "bridge-token.txt"), "\uFEFFfile-token-abc\r\n");
  assert.equal(loadConfig(dir).remote.token, "file-token-abc", "下载的 bridge-token.txt 放进文件夹就能用");
  write({ workerUrl: "https://kandifu-worker.kandifu.workers.dev", token: "config-token" });
  assert.equal(loadConfig(dir).remote.token, "config-token", "config.json 里写了就用 config.json 的");
});

cherry.close();
box.server.close();
fs.rmSync(tmp, { recursive: true, force: true });
if (failed) { console.error(`\n${failed} 项没过`); process.exit(1); }
console.log("\n全部通过");
