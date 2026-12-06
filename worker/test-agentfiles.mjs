// 手机远程「文件回传」的测试。不联网：Node 自带 SQLite 假装 D1，一个 Map 假装 R2。
// 运行：node test-agentfiles.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import worker from "./src/index.js";
import { resetAgentSchemaCache, KEEP_FINISHED } from "./src/agentjobs.js";
import {
  resetAgentFilesSchemaCache,
  cleanupAgentFiles,
  cleanFileName,
  contentDisposition,
  typeFor,
  signLink,
  verifyLink,
  FILE_TTL,
  MAX_FILE_BYTES,
  MAX_FILES_PER_JOB,
} from "./src/agentfiles.js";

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

// 够用的 R2 替身：put 会把流读完；get 支持 range；delete 支持数组。
function fakeR2() {
  const store = new Map();
  return {
    store,
    async put(key, body, options = {}) {
      const bytes = new Uint8Array(await new Response(body).arrayBuffer());
      store.set(key, { bytes, options });
      return { key, size: bytes.length };
    },
    async get(key, options = {}) {
      const item = store.get(key);
      if (!item) return null;
      let bytes = item.bytes;
      if (options.range) bytes = bytes.slice(options.range.offset, options.range.offset + options.range.length);
      return { body: new Response(bytes).body, size: bytes.length };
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

const CODE = "c0de-for-test";
const BRIDGE = "b".repeat(48);
const ORIGIN = "https://kandifu.pages.dev";
function freshEnv(extra = {}) {
  resetAgentSchemaCache();
  resetAgentFilesSchemaCache();
  return { DB: fakeD1(), FILES: fakeR2(), ACCESS_CODE: CODE, BRIDGE_TOKEN: BRIDGE, ALLOWED_ORIGINS: ORIGIN, ...extra };
}
const ctx = { waitUntil() {} };
async function web(env, path, { method = "GET", body, code = CODE } = {}) {
  const headers = { "Content-Type": "application/json", Origin: ORIGIN };
  if (code) headers["X-Access-Code"] = code;
  const res = await worker.fetch(new Request("https://worker.test" + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), env, ctx);
  return { status: res.status, body: await res.json() };
}
async function bridgePost(env, path, body = {}) {
  const res = await worker.fetch(
    new Request("https://worker.test" + path, { method: "POST", headers: { Authorization: "Bearer " + BRIDGE, "Content-Type": "application/json" }, body: JSON.stringify(body) }),
    env,
    ctx,
  );
  return { status: res.status, body: await res.json() };
}
async function upload(env, jobId, name, bytes, { token = BRIDGE, length = bytes.length, headers = {} } = {}) {
  const h = { "Content-Length": String(length), ...headers };
  if (token) h.Authorization = "Bearer " + token;
  const res = await worker.fetch(
    new Request(`https://worker.test/bridge/jobs/${jobId}/files?name=${encodeURIComponent(name)}`, { method: "PUT", headers: h, body: bytes }),
    env,
    ctx,
  );
  const raw = await res.text();
  let body = {};
  try {
    body = JSON.parse(raw);
  } catch {}
  return { status: res.status, body, raw };
}
// 建任务并让桥取走，返回任务 id。
async function claimedJob(env) {
  const made = await web(env, "/api/agent/jobs", { method: "POST", body: { task: "做一个PPT" } });
  assert.equal(made.status, 201);
  const claimed = await bridgePost(env, "/bridge/jobs/claim");
  assert.equal(claimed.body.job.id, made.body.id);
  return made.body.id;
}
const bytesOf = (n, fill = 7) => new Uint8Array(n).fill(fill);

await check("结果太长时只截短 answer，仍然是完整的 JSON", async () => {
  const env = freshEnv();
  const id = await claimedJob(env);
  const result = { status: "done", answer: "字".repeat(15000), files: { created: Array.from({ length: 50 }, (_, i) => "ppt/第" + i + "页.png"), modified: [] }, uploaded: [{ name: "a.pptx", size: 5 }] };
  assert.equal((await bridgePost(env, `/bridge/jobs/${id}/result`, { status: "done", result })).status, 200);
  const job = await web(env, `/api/agent/jobs/${id}`);
  assert.equal(job.body.result.uploaded[0].name, "a.pptx");
  assert.equal(job.body.result.files.created.length, 50);
  assert.ok(job.body.result.answer.length < 15000 && job.body.result.answer.endsWith("…"));
});

await check("纯函数：文件名清理、中文 Content-Disposition、类型", () => {
  assert.equal(cleanFileName("../../etc/passwd"), "_.._etc_passwd");
  assert.equal(cleanFileName("a/b\\c:d*e?.pptx"), "a_b_c_d_e_.pptx");
  assert.equal(cleanFileName(""), "文件");
  assert.equal(cleanFileName("  .hidden  "), "hidden");
  assert.ok(Array.from(cleanFileName("字".repeat(300) + ".pptx")).length <= 120);
  assert.ok(cleanFileName("字".repeat(300) + ".pptx").endsWith(".pptx"));
  const cd = contentDisposition("期末复习总结 (终).pptx");
  assert.match(cd, /^attachment; filename="[\x20-\x7e]+"; filename\*=UTF-8''/);
  assert.ok(cd.includes("%E6%9C%9F%E6%9C%AB"));
  assert.ok(!/[^\x20-\x7e]/.test(cd), "头里不能有非 ASCII 字符");
  assert.ok(cd.includes("%28%E7%BB%88%29") || cd.includes("%28"), "括号要转义");
  assert.match(contentDisposition("中文.pptx"), /filename="file\.pptx"/);
  assert.equal(typeFor("a.PPTX"), "application/vnd.openxmlformats-officedocument.presentationml.presentation");
  assert.equal(typeFor("a.exe"), "application/octet-stream");
  assert.equal(typeFor("noext"), "application/octet-stream");
});

await check("签名链接：对的通过，改一位 / 过期 / 换文件都不行", async () => {
  const env = freshEnv();
  const exp = Date.now() + 1000;
  const sig = await signLink(env, "file-id-1234", exp);
  assert.equal(await verifyLink(env, "file-id-1234", String(exp), sig), true);
  assert.equal(await verifyLink(env, "file-id-1234", String(exp), sig.slice(0, -1) + (sig.endsWith("0") ? "1" : "0")), false);
  assert.equal(await verifyLink(env, "file-id-9999", String(exp), sig), false);
  assert.equal(await verifyLink(env, "file-id-1234", String(exp + 1), sig), false);
  assert.equal(await verifyLink(env, "file-id-1234", String(exp), sig, exp + 1), false);
  assert.equal(await verifyLink(env, "file-id-1234", "abc", "zz"), false);
  assert.equal(await verifyLink({ ...env, ACCESS_CODE: "other" }, "file-id-1234", String(exp), sig), false);
});

await check("电脑上传：存进 R2、记进 D1，任务详情里能看到 outputs，下载内容一致", async () => {
  const env = freshEnv();
  const id = await claimedJob(env);
  const data = new Uint8Array(3000).map((_, i) => i % 251);
  const up = await upload(env, id, "期末复习.pptx", data);
  assert.equal(up.status, 201, up.raw);
  assert.equal(up.body.file.name, "期末复习.pptx");
  assert.equal(up.body.file.size, 3000);
  assert.equal(env.FILES.store.size, 1);
  assert.ok(!up.raw.includes(BRIDGE));
  // 结果送回，任务做完
  assert.equal((await bridgePost(env, `/bridge/jobs/${id}/result`, { status: "done", result: { status: "done" } })).status, 200);
  const job = await web(env, `/api/agent/jobs/${id}`);
  assert.equal(job.body.outputs.length, 1);
  assert.equal(job.body.outputs[0].name, "期末复习.pptx");
  assert.ok(job.body.outputs[0].expiresAt > Date.now());
  assert.ok(!("r2_key" in job.body.outputs[0]) && !JSON.stringify(job.body).includes("jobs/"), "不暴露 R2 位置");
  // 换链接 → 下载
  const link = await web(env, `/api/agent/files/${job.body.outputs[0].id}/link`, { method: "POST", body: {} });
  assert.equal(link.status, 200);
  assert.match(link.body.url, /^https:\/\/worker\.test\/files\/[\w-]+\?exp=\d+&sig=[0-9a-f]{64}$/);
  const res = await worker.fetch(new Request(link.body.url), env, ctx); // 浏览器直接打开：没有口令头、没有 Origin
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("Content-Length"), "3000");
  assert.equal(res.headers.get("Content-Type"), typeFor("a.pptx"));
  assert.match(res.headers.get("Content-Disposition"), /filename\*=UTF-8''%E6%9C%9F%E6%9C%AB%E5%A4%8D%E4%B9%A0\.pptx/);
  assert.equal(res.headers.get("X-Content-Type-Options"), "nosniff");
  assert.equal(res.headers.get("Cache-Control"), "private, no-store");
  assert.deepEqual(new Uint8Array(await res.arrayBuffer()), data);
});

await check("下载支持 Range（iOS 下载管理器会用）和 HEAD", async () => {
  const env = freshEnv();
  const id = await claimedJob(env);
  const data = new Uint8Array(1000).map((_, i) => i % 200);
  const up = await upload(env, id, "a.zip", data);
  const link = (await web(env, `/api/agent/files/${up.body.file.id}/link`, { method: "POST", body: {} })).body.url;
  let res = await worker.fetch(new Request(link, { headers: { Range: "bytes=100-199" } }), env, ctx);
  assert.equal(res.status, 206);
  assert.equal(res.headers.get("Content-Range"), "bytes 100-199/1000");
  assert.deepEqual(new Uint8Array(await res.arrayBuffer()), data.slice(100, 200));
  res = await worker.fetch(new Request(link, { headers: { Range: "bytes=-50" } }), env, ctx);
  assert.deepEqual(new Uint8Array(await res.arrayBuffer()), data.slice(950));
  res = await worker.fetch(new Request(link, { headers: { Range: "bytes=5000-" } }), env, ctx);
  assert.equal(res.status, 416);
  res = await worker.fetch(new Request(link, { method: "HEAD" }), env, ctx);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("Content-Length"), "1000");
});

await check("网页用 fetch 下载（blob 方式）：带 Origin 时有 CORS，并暴露文件名头", async () => {
  const env = freshEnv();
  const id = await claimedJob(env);
  const up = await upload(env, id, "x.txt", bytesOf(10));
  const link = (await web(env, `/api/agent/files/${up.body.file.id}/link`, { method: "POST", body: {} })).body.url;
  const res = await worker.fetch(new Request(link, { headers: { Origin: ORIGIN } }), env, ctx);
  assert.equal(res.headers.get("Access-Control-Allow-Origin"), ORIGIN);
  assert.match(res.headers.get("Access-Control-Expose-Headers"), /Content-Disposition/);
  const evil = await worker.fetch(new Request(link, { headers: { Origin: "https://evil.example" } }), env, ctx);
  assert.equal(evil.status, 403);
});

await check("没有口令不能换链接；链接改过、过期都下载不了；别人不能猜文件 id", async () => {
  const env = freshEnv();
  const id = await claimedJob(env);
  const up = await upload(env, id, "a.pdf", bytesOf(20));
  const fid = up.body.file.id;
  assert.equal((await web(env, `/api/agent/files/${fid}/link`, { method: "POST", body: {}, code: "" })).status, 401);
  assert.equal((await web(env, `/api/agent/files/${fid}/link`, { method: "POST", body: {}, code: "wrong" })).status, 401);
  assert.equal((await worker.fetch(new Request(`https://worker.test/files/${fid}`), env, ctx)).status, 403);
  assert.equal((await worker.fetch(new Request(`https://worker.test/files/${fid}?exp=${Date.now() + 99999}&sig=${"0".repeat(64)}`), env, ctx)).status, 403);
  const url = (await web(env, `/api/agent/files/${fid}/link`, { method: "POST", body: {} })).body.url;
  assert.equal((await worker.fetch(new Request(url.replace(/sig=./, "sig=0")), env, ctx)).status, 403);
  // 5 分钟后链接失效
  const later = new Date(Date.now() + 6 * 60 * 1000);
  const realNow = Date.now;
  Date.now = () => later.getTime();
  try {
    const res = await worker.fetch(new Request(url), env, ctx);
    assert.equal(res.status, 403);
  } finally {
    Date.now = realNow;
  }
});

await check("上传只认 BRIDGE_TOKEN；口令、错令牌、没令牌都不行", async () => {
  const env = freshEnv();
  const id = await claimedJob(env);
  assert.equal((await upload(env, id, "a.txt", bytesOf(5), { token: "" })).status, 401);
  assert.equal((await upload(env, id, "a.txt", bytesOf(5), { token: "wrong" })).status, 401);
  assert.equal((await upload(env, id, "a.txt", bytesOf(5), { token: CODE })).status, 401);
  assert.equal(env.FILES.store.size, 0);
  const noBridge = freshEnv({ BRIDGE_TOKEN: undefined });
  assert.equal((await upload(noBridge, "abcdefgh-1", "a.txt", bytesOf(5))).status, 503);
});

await check("上传的各种拒绝：没有 R2 503、未取走/已结束 409、没有 Content-Length 411、太大 413、空文件 400、任务不存在 404", async () => {
  const noR2 = freshEnv({ FILES: undefined });
  const id0 = await claimedJob(noR2);
  const r0 = await upload(noR2, id0, "a.txt", bytesOf(5));
  assert.equal(r0.status, 503);
  assert.equal(r0.body.code, "files_off");

  const env = freshEnv();
  const made = await web(env, "/api/agent/jobs", { method: "POST", body: { task: "还没人取" } });
  assert.equal((await upload(env, made.body.id, "a.txt", bytesOf(5))).status, 409, "pending 的任务不收文件");
  assert.equal((await upload(env, "00000000-0000-0000-0000-000000000000", "a.txt", bytesOf(5))).status, 404);

  const id = await claimedJob(env).catch(() => null);
  const jobId = id || made.body.id;
  // made 那条还是 pending；claimedJob 取到的是 made（最早的 pending），所以这里 id 就是 made.body.id
  assert.equal(jobId, made.body.id);
  assert.equal((await upload(env, jobId, "a.txt", bytesOf(0))).status, 400);
  assert.equal((await upload(env, jobId, "big.bin", bytesOf(10), { length: MAX_FILE_BYTES + 1 })).status, 413);
  // 没有 Content-Length：直接构造不带该头的请求
  const res = await worker.fetch(
    new Request(`https://worker.test/bridge/jobs/${jobId}/files?name=a.txt`, {
      method: "PUT",
      headers: { Authorization: "Bearer " + BRIDGE },
      body: new ReadableStream({ start(c) { c.enqueue(bytesOf(4)); c.close(); } }),
      duplex: "half",
    }),
    env,
    ctx,
  );
  assert.equal(res.status, 411);
  assert.equal(env.FILES.store.size, 0);
  // 任务结束后不再收
  await bridgePost(env, `/bridge/jobs/${jobId}/result`, { status: "done", result: {} });
  assert.equal((await upload(env, jobId, "late.txt", bytesOf(5))).status, 409);
  // GET 上传地址不是上传
  const get = await worker.fetch(new Request(`https://worker.test/bridge/jobs/${jobId}/files`, { headers: { Authorization: "Bearer " + BRIDGE } }), env, ctx);
  assert.equal(get.status, 405);
});

await check("大小对不上（传到一半断了）：删掉已存的，不留记录", async () => {
  const env = freshEnv();
  const id = await claimedJob(env);
  const r = await upload(env, id, "a.bin", bytesOf(10), { length: 10, headers: {} });
  assert.equal(r.status, 201);
  const liar = freshEnv();
  const id2 = await claimedJob(liar);
  const real = liar.FILES.put.bind(liar.FILES);
  liar.FILES.put = async (key, body, options) => {
    const o = await real(key, body, options);
    return { ...o, size: o.size - 1 };
  };
  const r2 = await upload(liar, id2, "a.bin", bytesOf(10));
  assert.equal(r2.status, 400);
  assert.equal(r2.body.code, "size_mismatch");
  assert.equal(liar.FILES.store.size, 0);
  assert.equal(liar.DB.raw.prepare("SELECT COUNT(*) AS n FROM agent_files").get().n, 0);
});

await check("一件事最多 10 个文件、同名也各自独立", async () => {
  const env = freshEnv();
  const id = await claimedJob(env);
  for (let i = 0; i < MAX_FILES_PER_JOB; i += 1) assert.equal((await upload(env, id, "same.txt", bytesOf(3))).status, 201);
  const over = await upload(env, id, "same.txt", bytesOf(3));
  assert.equal(over.status, 429);
  assert.equal(env.FILES.store.size, MAX_FILES_PER_JOB);
  assert.equal((await web(env, `/api/agent/jobs/${id}`)).body.outputs.length, MAX_FILES_PER_JOB);
});

await check("文件名里的路径符号被清掉；类型只按扩展名定", async () => {
  const env = freshEnv();
  const id = await claimedJob(env);
  const r = await upload(env, id, "../../evil\\x.html", bytesOf(5), { headers: { "Content-Type": "text/html" } });
  assert.equal(r.status, 201);
  assert.ok(!/[\\/]/.test(r.body.file.name));
  assert.equal(r.body.file.type, "text/html".replace("text/html", typeFor("x.html")));
  assert.equal(r.body.file.type, "application/octet-stream");
});

await check("7 天清理：R2 里的文件和记录一起删，没到期的留着；不影响任务清理", async () => {
  const env = freshEnv();
  const id = await claimedJob(env);
  const now = Date.now();
  const old = await upload(env, id, "old.txt", bytesOf(5));
  const fresh = await upload(env, id, "fresh.txt", bytesOf(5));
  env.DB.raw.prepare("UPDATE agent_files SET created_at = ?1 WHERE id = ?2").run(now - FILE_TTL - 1000, old.body.file.id);
  env.DB.raw.prepare("UPDATE agent_files SET created_at = ?1 WHERE id = ?2").run(now - FILE_TTL + 60000, fresh.body.file.id);
  assert.equal(env.FILES.store.size, 2);
  // 已过期的文件，即使还没被清掉，也不能再下载
  const url = (await web(env, `/api/agent/files/${fresh.body.file.id}/link`, { method: "POST", body: {} })).body.url;
  assert.equal((await web(env, `/api/agent/files/${old.body.file.id}/link`, { method: "POST", body: {} })).status, 404);
  assert.equal((await cleanupAgentFiles(env, now)).deleted, 1);
  assert.equal(env.FILES.store.size, 1);
  assert.equal(env.DB.raw.prepare("SELECT COUNT(*) AS n FROM agent_files").get().n, 1);
  assert.equal((await worker.fetch(new Request(url), env, ctx)).status, 200);
  // 走真正的 scheduled 入口，一分钟后（这时 fresh 也过期了）。先把第二版的表也建好，定时任务的别的部分要用。
  for (const file of ["0001_v2.sql", "0002_fitness.sql"]) env.DB.raw.exec(fs.readFileSync(new URL("./migrations/" + file, import.meta.url), "utf8"));
  const waits = [];
  await worker.scheduled({ scheduledTime: now + 2 * 60000 }, env, { waitUntil: (p) => waits.push(p) });
  await Promise.all(waits);
  assert.equal(env.FILES.store.size, 0);
  assert.equal(env.DB.raw.prepare("SELECT COUNT(*) AS n FROM agent_files").get().n, 0);
  assert.ok(KEEP_FINISHED >= FILE_TTL, "任务记录保留的时间不短于文件");
});

await check("清理：没有 R2 绑定时不崩，也不会丢记录里的 R2 位置之外的东西", async () => {
  const env = freshEnv({ FILES: undefined });
  resetAgentFilesSchemaCache();
  const res = await cleanupAgentFiles(env, Date.now());
  assert.equal(res.deleted, 0);
});

await check("没有访问口令的后端（ACCESS_CODE 没设）：换链接仍然能用，签名仍有效", async () => {
  const env = freshEnv({ ACCESS_CODE: undefined });
  const id = await claimedJob(env).catch(() => null);
  assert.ok(id);
  const up = await upload(env, id, "a.txt", bytesOf(5));
  const link = await web(env, `/api/agent/files/${up.body.file.id}/link`, { method: "POST", body: {}, code: "" });
  assert.equal(link.status, 200);
  assert.equal((await worker.fetch(new Request(link.body.url), env, ctx)).status, 200);
  assert.equal((await worker.fetch(new Request(link.body.url.replace(/sig=./, "sig=0")), env, ctx)).status, 403);
});

console.log(`\n${passed} 项通过，${failed} 项失败`);
process.exit(failed ? 1 : 0);
