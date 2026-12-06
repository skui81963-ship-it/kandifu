// 文件回传的测试：假的线上信箱（带 PUT 上传）+ 假的 Cherry，不联网。
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createBridge, createRemotePoller, collectOutputs, humanSize, MAX_UPLOAD_BYTES } from "../bridge.mjs";
import { createFakeCherry } from "./fake-cherry.mjs";

let failed = 0;
async function check(name, fn) {
  try { await fn(); console.log("  通过  " + name); }
  catch (err) { failed += 1; console.error("  失败  " + name); console.error(err); }
}

const TOKEN = "u".repeat(48);
// 假信箱：认 claim / result / PUT files。PUT 把请求体边收边算 sha256（不整个放内存）。
function fakeMailbox() {
  const jobs = [];
  const results = new Map();
  const events = []; // 按顺序记下发生了什么，用来检查「先传文件再送结果」
  const uploads = [];
  const mode = { putStatus: 201, putCode: "", failFirstNetwork: false, putCalls: 0 };
  const server = http.createServer(async (req, res) => {
    const send = (status, data) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(data)); };
    if (req.method === "PUT") {
      mode.putCalls += 1;
      const url = new URL(req.url, "http://x");
      const hash = crypto.createHash("sha256");
      let bytes = 0;
      if (mode.failFirstNetwork && mode.putCalls === 1) { req.destroy(); return; }
      if (req.headers.authorization !== "Bearer " + TOKEN) { req.resume(); return send(401, { error: "no" }); }
      if (mode.putStatus !== 201) { req.resume(); return send(mode.putStatus, { error: "no", code: mode.putCode }); }
      for await (const c of req) { hash.update(c); bytes += c.length; }
      const m = url.pathname.match(/^\/bridge\/jobs\/([\w-]+)\/files$/);
      const name = url.searchParams.get("name");
      uploads.push({ jobId: m && m[1], name, bytes, sha: hash.digest("hex"), contentLength: req.headers["content-length"], te: req.headers["transfer-encoding"] });
      events.push("put:" + name);
      return send(201, { ok: true, file: { id: "f-" + uploads.length, name, size: bytes } });
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
    if (req.headers.authorization !== "Bearer " + TOKEN) return send(401, { error: "bad", code: "bridge_token" });
    if (req.url === "/bridge/jobs/claim") {
      const job = jobs.find((j) => j.status === "pending");
      if (!job) return send(200, { job: null });
      job.status = "claimed";
      return send(200, { job: { id: job.id, task: job.task, subdir: job.subdir } });
    }
    const m = req.url.match(/^\/bridge\/jobs\/([\w-]+)\/result$/);
    if (m) {
      const job = jobs.find((j) => j.id === m[1]);
      job.status = body.status;
      results.set(job.id, body);
      events.push("result");
      return send(200, { ok: true });
    }
    send(404, { error: "no" });
  });
  let n = 0;
  return { server, jobs, results, events, uploads, mode, add: (task, subdir = "") => { const id = "job-" + ++n + "-xxxxxxxx"; jobs.push({ id, task, subdir, status: "pending" }); return id; } };
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-upload-"));
const workspace = path.join(tmp, "tasks");
fs.mkdirSync(workspace, { recursive: true });
const cherry = createFakeCherry({ root: workspace });
await new Promise((r) => cherry.listen(0, "127.0.0.1", r));
const box = fakeMailbox();
await new Promise((r) => box.server.listen(0, "127.0.0.1", r));
const config = () => ({
  agentMode: "http", workspace, timeoutMinutes: 1, port: 0, agentCommand: "", args: [], output: "ndjson",
  http: { baseUrl: `http://127.0.0.1:${cherry.address().port}`, apiKey: "test-key", agentId: "agent-1", permissionMode: "auto", pollMs: 50 },
  remote: { workerUrl: `http://127.0.0.1:${box.server.address().port}`, token: TOKEN, pollSeconds: 5 },
});
function setup(logs = []) {
  const cfg = config();
  const bridge = createBridge(cfg, "t".repeat(64));
  return createRemotePoller(cfg, bridge, { log: (l) => logs.push(l), waitMs: 20 });
}

await check("纯函数：只挑新建/改过的、跳过隐藏和临时文件、空文件；太大和太多单独列出", () => {
  const root = path.join(tmp, "unit");
  const f = (rel) => path.join(root, ...rel.split("/"));
  const before = new Map([[f("old.txt"), "10:1"], [f("same.txt"), "10:1"]]);
  const after = new Map([
    [f("old.txt"), "11:2"], [f("same.txt"), "10:1"], [f("ppt/a.pptx"), "100:5"], [f(".claude/x.json"), "5:5"],
    [f("~$a.docx"), "5:5"], [f("Thumbs.db"), "5:5"], [f("b.part"), "5:5"], [f("empty.txt"), "0:5"],
    [f("huge.zip"), (60 * 1024 * 1024) + ":9"], [f("c.png"), "7:9"], [f("d.png"), "7:8"],
  ]);
  const out = collectOutputs(before, after, root, { maxFiles: 3 });
  assert.deepEqual(out.send.map((x) => x.rel), ["c.png", "d.png", "ppt/a.pptx"]);
  assert.deepEqual(out.skipped.map((x) => [x.name, x.reason]), [["huge.zip", "too_large"], ["old.txt", "too_many"]].sort());
  assert.equal(humanSize(3.5 * 1048576), "3.5MB");
});

await check("做完 → 先把文件流式传上去（带 Content-Length、不分块）→ 再送结果；隐藏/临时/空文件不传；内容逐字节一致", async () => {
  const poller = setup();
  const id = box.add("BIG 做一个PPT", "ppt");
  const out = await poller.tick();
  assert.equal(out.job, id);
  if (process.env.DEBUG_UPLOAD) console.log(JSON.stringify(box.results.get(id)).slice(0, 1500));
  const names = box.uploads.map((u) => u.name).sort();
  assert.deepEqual(names, ["期末复习（终稿）.pptx", "结果.txt"].sort());
  assert.deepEqual(box.events.slice(-3).sort().slice(0, 2), ["put:期末复习（终稿）.pptx", "put:结果.txt"].sort().slice(0, 2));
  assert.equal(box.events.at(-1), "result", "结果最后才送回");
  const big = box.uploads.find((u) => u.name.endsWith(".pptx"));
  const real = crypto.createHash("sha256").update(fs.readFileSync(path.join(workspace, "ppt", "期末复习（终稿）.pptx"))).digest("hex");
  assert.equal(big.sha, real);
  assert.equal(big.bytes, 20 * 1024 * 1024);
  assert.equal(big.contentLength, String(20 * 1024 * 1024));
  assert.equal(big.te, undefined, "不能用分块传输");
  assert.equal(big.jobId, id);
  const sent = box.results.get(id).result;
  assert.deepEqual(sent.uploaded.map((u) => u.name).sort(), names);
  assert.equal(sent.uploadNote, "");
  assert.ok(!JSON.stringify(sent).includes(TOKEN));
});

await check("线上还没开通 R2（503 files_off）：结果照样送回，写明文件没传、还在电脑上；只试一次", async () => {
  box.mode.putStatus = 503;
  box.mode.putCode = "files_off";
  box.mode.putCalls = 0;
  const logs = [];
  const poller = setup(logs);
  const id = box.add("BIG 再做一个");
  const out = await poller.tick();
  assert.equal(out.posted, 200);
  const sent = box.results.get(id);
  assert.equal(sent.status, "done");
  assert.deepEqual(sent.result.uploaded, []);
  assert.match(sent.result.uploadNote, /文件仓库（R2）/);
  assert.match(sent.result.uploadNote, /还在电脑的工作区里/);
  assert.equal(box.mode.putCalls, 1, "files_off 说明后面都一样，不用每个文件都试");
  box.mode.putStatus = 201;
  box.mode.putCode = "";
});

await check("网络断了一次：自动重试一次就成功", async () => {
  box.mode.failFirstNetwork = true;
  box.mode.putCalls = 0;
  const poller = setup();
  const id = box.add("这次只有结果");
  await poller.tick();
  box.mode.failFirstNetwork = false;
  assert.ok(box.mode.putCalls >= 2);
  assert.deepEqual(box.results.get(id).result.uploaded.map((u) => u.name), ["结果.txt"]);
  assert.equal(box.results.get(id).result.uploadNote, "");
});

await check("令牌不对（401）：不传、说明原因，结果送回的请求照常（由信箱自己拒绝）", async () => {
  const cfg = config();
  const bridge = createBridge(cfg, "t".repeat(64));
  cfg.remote.token = TOKEN; // claim 用对的
  let putAuth = null;
  const poller = createRemotePoller(cfg, bridge, {
    log: () => {}, waitMs: 20,
    fetchImpl: (url, init) => {
      if (init.method === "PUT") { putAuth = init.headers.Authorization; return Promise.resolve(new Response(JSON.stringify({ error: "x" }), { status: 401 })); }
      return fetch(url, init);
    },
  });
  const id = box.add("令牌测试");
  await poller.tick();
  assert.equal(putAuth, "Bearer " + TOKEN);
  assert.match(box.results.get(id).result.uploadNote, /桥令牌不对/);
});

await check("有个文件读不了（被占用）：说明原因，不崩，别的文件照传", async () => {
  if (process.platform === "win32") return;
  box.mode.putCalls = 0;
  const poller = setup();
  const id = box.add("LOCK 一个读不了的文件");
  await poller.tick();
  const sent = box.results.get(id).result;
  assert.equal(sent.status, "done");
  assert.deepEqual(sent.uploaded.map((u) => u.name), ["结果.txt"]);
  assert.match(sent.uploadNote, /「占用中\.docx」读不了/);
  assert.equal(box.mode.putCalls, 1);
  fs.chmodSync(path.join(workspace, "占用中.docx"), 0o644);
});

await check("没有产生任何文件：不发 PUT", async () => {
  box.mode.putCalls = 0;
  const poller = setup();
  const id = box.add("FAIL 这件做不了");
  await poller.tick();
  assert.equal(box.mode.putCalls, 0);
  assert.equal(box.results.get(id).status, "failed");
  assert.deepEqual(box.results.get(id).result.uploaded, []);
});

cherry.close();
box.server.close();
fs.rmSync(tmp, { recursive: true, force: true });
if (failed) { console.error(`\n${failed} 项没过`); process.exit(1); }
console.log("\n全部通过");
