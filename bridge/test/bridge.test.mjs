// 小助手桥的测试，用假的小助手，不需要任何真的 AI。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createBridge, extractAnswer, resolveInside, loadToken, loadConfig, OFFICIAL_PAGE_ORIGIN } from "../bridge.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.join(HERE, "fake-agent.mjs");
let failed = 0;
async function check(name, fn) {
  try { await fn(); console.log("  通过  " + name); }
  catch (err) { failed += 1; console.error("  失败  " + name); console.error(err); }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-test-"));
const workspace = path.join(tmp, "tasks");
const token = "t".repeat(64);
const config = { agentCommand: process.execPath, args: [FAKE], output: "ndjson", workspace, timeoutMinutes: 1, port: 0 };
const server = createBridge(config, token);
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}`;
const PAGE = "http://127.0.0.1:5500";
const auth = { Authorization: "Bearer " + token, "Content-Type": "application/json" };

async function waitJob(id) {
  for (let i = 0; i < 100; i++) {
    const job = await (await fetch(`${base}/jobs/${id}`, { headers: auth })).json();
    if (job.status !== "running") return job;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("job never finished");
}

await check("健康检查会说找没找到小助手", async () => {
  const body = await (await fetch(base + "/health")).json();
  assert.equal(body.agentFound, true);
  assert.equal(body.busy, false);
});

await check("暗号只给 5500 端口的本地网页", async () => {
  const ok = await fetch(base + "/token", { headers: { Origin: PAGE } });
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).token, token);
  assert.equal(ok.headers.get("access-control-allow-origin"), PAGE);
  const local2 = await fetch(base + "/token", { headers: { Origin: "http://localhost:5500" } });
  assert.equal(local2.status, 200);
  for (const origin of ["https://evil.example", "http://127.0.0.1:8000", "null"]) {
    const bad = await fetch(base + "/token", { headers: { Origin: origin } });
    assert.equal(bad.status, 403, origin);
    assert.equal(bad.headers.get("access-control-allow-origin"), null);
  }
  const none = await fetch(base + "/token");
  assert.equal(none.status, 403);
  const official = await fetch(base + "/token", { headers: { Origin: OFFICIAL_PAGE_ORIGIN } });
  assert.equal(official.status, 200);
  assert.equal(official.headers.get("access-control-allow-origin"), OFFICIAL_PAGE_ORIGIN);
  const preflight = await fetch(base + "/token", { method: "OPTIONS", headers: { Origin: OFFICIAL_PAGE_ORIGIN, "Access-Control-Request-Method": "GET", "Access-Control-Request-Private-Network": "true" } });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-private-network"), "true");
  for (const origin of ["https://evil.pages.dev", "https://kandifu.pages.dev.evil.example", "http://kandifu.pages.dev"]) {
    const bad = await fetch(base + "/token", { headers: { Origin: origin } });
    assert.equal(bad.status, 403, origin);
  }
});

await check("Host 不是本机地址时拒绝（防 DNS 重绑定）", async () => {
  const http = await import("node:http");
  const status = await new Promise((resolve) => {
    http.get({ host: "127.0.0.1", port: server.address().port, path: "/health", headers: { Host: "evil.example" } }, (res) => resolve(res.statusCode));
  });
  assert.equal(status, 403);
});

await check("没有暗号不能派活", async () => {
  const res = await fetch(base + "/jobs", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ task: "x" }) });
  assert.equal(res.status, 401);
  const wrong = await fetch(base + "/jobs", { method: "POST", headers: { ...auth, Authorization: "Bearer nope" }, body: JSON.stringify({ task: "x" }) });
  assert.equal(wrong.status, 401);
});

await check("子文件夹不能跑出工作区", async () => {
  assert.equal(resolveInside(workspace, "../x"), null);
  assert.equal(resolveInside(workspace, "/etc"), null);
  assert.equal(resolveInside(workspace, "a/../../x"), null);
  assert.equal(resolveInside(workspace, "ppt"), path.join(workspace, "ppt"));
  const res = await fetch(base + "/jobs", { method: "POST", headers: auth, body: JSON.stringify({ task: "x", subdir: "../../escape" }) });
  assert.equal(res.status, 400);
});

await check("派活：任务走 stdin，拿到最终回答和新文件", async () => {
  const res = await fetch(base + "/jobs", { method: "POST", headers: auth, body: JSON.stringify({ task: "帮我做一个三页的关于光合作用的PPT", subdir: "ppt" }) });
  assert.equal(res.status, 202);
  const { jobId } = await res.json();
  const job = await waitJob(jobId);
  assert.equal(job.status, "done");
  assert.equal(job.exitCode, 0);
  assert.match(job.answer, /光合作用\.pptx/);
  assert.deepEqual(job.files.created, ["ppt/光合作用.pptx"]);
  assert.ok(fs.existsSync(path.join(workspace, "ppt", "光合作用.pptx")));
  assert.match(fs.readFileSync(path.join(workspace, "ppt", "光合作用.pptx"), "utf8"), /三页/);
});

await check("同一时间只做一件事；失败会带退出码和错误", async () => {
  process.env.FAKE_DELAY_MS = "800";
  const first = await (await fetch(base + "/jobs", { method: "POST", headers: auth, body: JSON.stringify({ task: "第一件" }) })).json();
  const second = await fetch(base + "/jobs", { method: "POST", headers: auth, body: JSON.stringify({ task: "第二件" }) });
  assert.equal(second.status, 409);
  await waitJob(first.jobId);
  delete process.env.FAKE_DELAY_MS;
  const bad = await (await fetch(base + "/jobs", { method: "POST", headers: auth, body: JSON.stringify({ task: "FAIL" }) })).json();
  const job = await waitJob(bad.jobId);
  assert.equal(job.status, "failed");
  assert.equal(job.exitCode, 1);
  assert.match(job.error, /boom/);
});

await check("找不到小助手命令时，派活直接报清楚的错", async () => {
  const other = createBridge({ ...config, agentCommand: "definitely-not-a-real-agent-xyz" }, token);
  await new Promise((r) => other.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${other.address().port}`;
  const health = await (await fetch(url + "/health")).json();
  assert.equal(health.agentFound, false);
  const res = await fetch(url + "/jobs", { method: "POST", headers: auth, body: JSON.stringify({ task: "x" }) });
  assert.equal(res.status, 503);
  assert.equal((await res.json()).code, "agent_not_found");
  other.close();
});

await check("超时会被停下", async () => {
  const quick = createBridge({ ...config, timeoutMinutes: 0.02 }, token);
  // timeoutMinutes 在 loadConfig 才会被夹到最少 1 分钟；这里直接传小数测试超时。
  await new Promise((r) => quick.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${quick.address().port}`;
  const { jobId } = await (await fetch(url + "/jobs", { method: "POST", headers: auth, body: JSON.stringify({ task: "SLEEP" }) })).json();
  let job;
  for (let i = 0; i < 60; i++) {
    job = await (await fetch(`${url}/jobs/${jobId}`, { headers: auth })).json();
    if (job.status !== "running") break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(job.status, "timeout");
  quick.close();
});

await check("回答提取：final 优先，其次最后一段 text，再退回原文", async () => {
  assert.equal(extractAnswer('{"type":"text","text":"a"}\n{"type":"final","text":"b"}\n').answer, "b");
  assert.equal(extractAnswer('{"type":"text","text":"a"}\n').answer, "a");
  assert.equal(extractAnswer('{"type":"result","result":"r"}\n').answer, "r");
  assert.equal(extractAnswer("plain answer", "text").answer, "plain answer");
});

await check("暗号文件第一次运行时生成，之后不变", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-token-"));
  const a = loadToken(dir);
  const b = loadToken(dir);
  assert.equal(a, b);
  assert.ok(a.length >= 32);
});


await check("配置里可以写线上网址，假的 https 地址会被丢掉", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-origins-"));
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({
    pageOrigins: [OFFICIAL_PAGE_ORIGIN, "https://evil.example", "http://127.0.0.1:5500"],
  }));
  const cfg = loadConfig(dir);
  assert.deepEqual(cfg.pageOrigins, [OFFICIAL_PAGE_ORIGIN, "http://127.0.0.1:5500"]);
});

server.close();
fs.rmSync(tmp, { recursive: true, force: true });
if (failed) { console.error(`\n${failed} 项没过`); process.exit(1); }
console.log("\n全部通过");
