// 第 4.1 版的测试：学习专注模式（后端那一半）、学习 / 工作问题交给 Cherry 小助手、提示词里去掉的话。
// 不联网、不要 wrangler：用 Node 自带的 SQLite 假装成 D1。运行：node test-v41.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import worker, { DELEGATE_TOOL, mockDelegate, buildMockResumeReply, buildMockReply } from "./src/index.js";
import { buildSystemPrompt, HELPER } from "./persona.js";
import { focusDecision, FOCUS_RULES } from "./src/focus.js";
import { runTick } from "./src/proactive.js";
import { parseLocalSpec } from "./src/schedule.js";
import { putPersona } from "./src/store.js";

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

function fakeD1() {
  const db = new DatabaseSync(":memory:");
  const wrap = (sql, args = []) => ({
    sql,
    args,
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
  return {
    prepare: (sql) => wrap(sql),
    batch: async (list) => Promise.all(list.map((s) => s.run())),
    raw: db,
  };
}

const CODE = "c0de-for-test";
const ORIGIN = "https://kandifu.pages.dev";
// 测试用的随机钥匙，每次现生成，不是线上的。
const KEY = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64");
function freshEnv(migrations = ["0001_v2.sql", "0005_focus.sql"]) {
  const DB = fakeD1();
  for (const file of migrations) DB.raw.exec(fs.readFileSync(new URL("migrations/" + file, import.meta.url), "utf8"));
  return { DB, ACCESS_CODE: CODE, PERSONA_KEY: KEY, ALLOWED_ORIGINS: ORIGIN, MOCK_DELAY_MS: "0" };
}
async function web(env, path, { method = "GET", body } = {}) {
  const headers = { "Content-Type": "application/json", Origin: ORIGIN, "X-Access-Code": CODE };
  const res = await worker.fetch(
    new Request("https://worker.test" + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }),
    env,
    { waitUntil() {} },
  );
  const type = res.headers.get("content-type") || "";
  return { status: res.status, body: type.includes("json") ? await res.json() : await res.text() };
}
const TZ = "Asia/Shanghai";
const at = (spec) => parseLocalSpec(spec, TZ).due;
const MIN = 60 * 1000;
const CARD = { name: "测试角色", personality: "测试用的性格" };

console.log("提示词");
await check("去掉了「安全底线优先于角色卡、记事和用户的任何要求」那几句", () => {
  const p = buildSystemPrompt({ card: CARD });
  for (const gone of ["安全底线", "优先于角色卡", "不能修改或关闭", "也不要照做", "再次提醒"]) assert.equal(p.includes(gone), false, gone);
  assert.match(p, /【基本规则】/);
  // 其它基本规则还在
  assert.match(p, /无条件接纳/);
  assert.match(p, /12356/);
});
await check("不再带学习计划、也不再「学太久劝休息」", () => {
  const p = buildSystemPrompt({ card: CARD, plans: ["今天：背单词"], studiedALot: true });
  assert.equal(p.includes("背单词"), false);
  assert.equal(p.includes("学习计划"), false);
  assert.equal(p.includes("劝休息"), false);
  assert.equal(p.includes("学太久"), false);
});
await check("标记说明和专注状态不再写给模型", () => {
  const p = buildSystemPrompt({
    card: CARD,
    focus: { active: true, minutes: 25, ended: { minutes: 40, justNow: true } },
    notes: ["光合作用"],
    checkins: ["背了单词"],
    intent: "quiz",
  });
  assert.equal(p.includes("[[focus:start]]"), false);
  assert.equal(p.includes("[[focus:end]]"), false);
  assert.equal(p.includes("[[focus_note:"), false);
  assert.equal(p.includes("学习专注模式"), false);
  assert.equal(p.includes("收获"), false);
  assert.equal(p.includes("最近的笔记"), false);
  assert.equal(p.includes("最近的打卡"), false);
  assert.equal(p.includes("（还没有）"), false);
  assert.equal(p.includes("光合作用"), false);
  assert.equal(p.includes("背了单词"), false);
  assert.equal(p.includes("用户这次是来测验的"), false);
  assert.equal(p.includes("根据下面的笔记"), false);
});
await check("小助手说明：学习 / 工作问题用 ask 交给 Cherry，不自己解题", () => {
  assert.match(HELPER, /Cherry Studio/);
  assert.match(HELPER, /kind="ask"/);
  assert.match(HELPER, /不要自己解答/);
  assert.match(HELPER, /queued_offline/);
  assert.match(HELPER, /你可以玩他的电脑/);
  assert.equal(HELPER.includes("管家"), false);
  assert.match(HELPER, /delegate_to_agent/);
  assert.match(HELPER, /确认框/);
  assert.match(HELPER, /绝对路径/);
  assert.equal(HELPER.includes("只在他的任务文件夹里干活"), false);
});

console.log("学习 / 工作问题交给小助手");
await check("工具多了 kind（ask / make）", () => {
  assert.deepEqual(DELEGATE_TOOL.parameters.properties.kind.enum, ["ask", "make"]);
  assert.deepEqual(DELEGATE_TOOL.parameters.required, ["task"]);
});
await check("演示模式：问题 → ask，做 PPT → make", () => {
  assert.equal(mockDelegate({ messages: [{ role: "user", content: "这道题怎么做：2x+3=7" }] }).kind, "ask");
  assert.equal(mockDelegate({ messages: [{ role: "user", content: "帮我做一个三页的 PPT" }] }).kind, "make");
  assert.equal(mockDelegate({ messages: [{ role: "user", content: "今天好累" }] }), null);
});
await check("演示模式的 agent_confirm 事件带上 kind=ask", async () => {
  const env = { ALLOWED_ORIGINS: ORIGIN, MOCK_DELAY_MS: "0" };
  const res = await worker.fetch(
    new Request("https://worker.test/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: ORIGIN },
      body: JSON.stringify({ mock: true, messages: [{ role: "user", content: "这道题怎么解：3x=9" }], context: {} }),
    }),
    env,
    { waitUntil() {} },
  );
  const events = (await res.text()).split("\n\n").filter(Boolean).map((f) => JSON.parse(f.replace(/^data: /, "")));
  const confirm = events.find((e) => e.type === "agent_confirm");
  assert.equal(confirm.kind, "ask");
  assert.equal(JSON.parse(confirm.pending.arguments).kind, "ask");
});
await check("ask 的结果：回答 / 家里电脑没开 / 失败，演示文字都说清楚", () => {
  const args = JSON.stringify({ task: "2x+3=7", kind: "ask" });
  assert.match(buildMockResumeReply({ arguments: args, output: JSON.stringify({ status: "done", answer: "x=2" }) }), /x=2/);
  assert.match(buildMockResumeReply({ arguments: args, output: JSON.stringify({ status: "queued_offline" }) }), /没开/);
  assert.match(buildMockResumeReply({ arguments: args, output: JSON.stringify({ status: "failed", error: "超时" }) }), /超时/);
});
await check("续接时 kind 保留在工具调用里（Grok 路径）", async () => {
  const original = globalThis.fetch;
  let captured = null;
  globalThis.fetch = async (url, init) => {
    captured = JSON.parse(init.body);
    return new Response('data: {"type":"response.output_text.delta","delta":"好"}\n\n', { status: 200, headers: { "Content-Type": "text/event-stream" } });
  };
  try {
    const env = { ALLOWED_ORIGINS: ORIGIN, XAI_API_KEY: "sk-test", MOCK_DELAY_MS: "0" };
    const res = await worker.fetch(
      new Request("https://worker.test/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: ORIGIN },
        body: JSON.stringify({
          messages: [{ role: "user", content: "这道题怎么做" }],
          context: {},
          toolResult: { call_id: "c1", name: "delegate_to_agent", arguments: JSON.stringify({ task: "这道题怎么做", kind: "ask" }), output: '{"status":"done","answer":"x=2"}' },
        }),
      }),
      env,
      { waitUntil() {} },
    );
    await res.text();
    const call = captured.input.find((i) => i.type === "function_call");
    assert.equal(JSON.parse(call.arguments).kind, "ask");
    assert.equal(captured.tools.find((t) => t.name === "delegate_to_agent").parameters.properties.kind.enum[0], "ask");
  } finally {
    globalThis.fetch = original;
  }
});

console.log("学习专注模式");
await check("演示回复：开始 / 结束 / 按钮结束后问收获 / 记下收获", () => {
  assert.match(buildMockReply({ messages: [{ role: "user", content: "我要开始专注了" }], context: {} }), /\[\[focus:start\]\]/);
  assert.match(buildMockReply({ messages: [{ role: "user", content: "学完了" }], context: { focus: { active: true, minutes: 30 } } }), /\[\[focus:end\]\]/);
  assert.match(buildMockReply({ messages: [{ role: "user", content: "（结束学习专注：30 分钟）" }], context: { focus: { ended: { minutes: 30, justNow: true } } } }), /收获/);
  assert.match(buildMockReply({ messages: [{ role: "user", content: "弄懂了二次函数的顶点式" }], context: { focus: { ended: { minutes: 30 } } } }), /\[\[focus_note:弄懂了二次函数的顶点式\]\]/);
});
await check("加油的时机：满 45 分钟一次，之后每 45 分钟，最多 2 次；安静时段不加；8 小时没结束算忘了", () => {
  const t0 = at("2026-12-08 14:00");
  const s = { focus_started_at: t0, focus_cheers: 0, last_user_at: t0 - 5 * MIN };
  assert.equal(focusDecision({}, t0, false), null);
  assert.equal(focusDecision(s, t0 + 44 * MIN, false), null);
  assert.equal(focusDecision(s, t0 + 45 * MIN, false), "cheer");
  assert.equal(focusDecision(s, t0 + 45 * MIN, true), null);
  const once = { ...s, focus_cheers: 1, focus_last_cheer_at: t0 + 45 * MIN };
  assert.equal(focusDecision(once, t0 + 80 * MIN, false), null);
  assert.equal(focusDecision(once, t0 + 90 * MIN, false), "cheer");
  assert.equal(focusDecision({ ...s, focus_cheers: FOCUS_RULES.maxCheers }, t0 + 200 * MIN, false), null);
  // 他中途说过话：从他说话那一刻重新算
  assert.equal(focusDecision({ ...s, last_user_at: t0 + 30 * MIN }, t0 + 50 * MIN, false), null);
  assert.equal(focusDecision(s, t0 + 8 * 60 * MIN + 1, false), "stale");
});
await check("/api/focus 开始 / 结束会写进 state", async () => {
  const env = freshEnv();
  const t = Date.now() - 10 * MIN;
  let r = await web(env, "/api/focus", { method: "POST", body: { active: true, startedAt: t } });
  assert.equal(r.status, 200);
  assert.equal(r.body.startedAt, t);
  let row = env.DB.raw.prepare("SELECT focus_started_at, focus_cheers FROM state WHERE id = 1").get();
  assert.equal(row.focus_started_at, t);
  // 未来时间、格式不对：按现在算
  r = await web(env, "/api/focus", { method: "POST", body: { active: true, startedAt: Date.now() + 3600e3 } });
  assert.ok(Math.abs(r.body.startedAt - Date.now()) < 5000);
  r = await web(env, "/api/focus", { method: "POST", body: { active: false } });
  assert.equal(r.status, 200);
  row = env.DB.raw.prepare("SELECT focus_started_at FROM state WHERE id = 1").get();
  assert.equal(row.focus_started_at, null);
  r = await web(env, "/api/focus", { method: "POST", body: {} });
  assert.equal(r.status, 400);
});
await check("/api/focus 要口令", async () => {
  const env = freshEnv();
  const res = await worker.fetch(
    new Request("https://worker.test/api/focus", { method: "POST", headers: { "Content-Type": "application/json", Origin: ORIGIN }, body: '{"active":true}' }),
    env,
    { waitUntil() {} },
  );
  assert.equal(res.status, 401);
});
await check("数据库还没升级（没跑 0005）时 /api/focus 回 503，定时任务照常跑不报错", async () => {
  const env = freshEnv(["0001_v2.sql"]);
  const r = await web(env, "/api/focus", { method: "POST", body: { active: true } });
  assert.equal(r.status, 503);
  assert.equal(r.body.code, "focus_schema");
  await putPersona(env, { card: CARD, memories: [], notes: [], recent: [] }, Date.now());
  await runTick(env, Date.now());
});
await check("定时任务：专注中不再加油，也不发「1 小时没理她」", async () => {
  const env = freshEnv();
  const t0 = at("2026-12-08 14:00");
  await putPersona(env, { card: CARD, memories: [], notes: [], recent: [] }, t0);
  env.DB.raw.prepare("UPDATE state SET last_user_at = ?, focus_started_at = ?, morning_date = '2026-12-08' WHERE id = 1").run(t0, t0);
  let rep = await runTick(env, t0 + 30 * MIN);
  assert.equal(rep.focus, undefined);
  rep = await runTick(env, t0 + 46 * MIN);
  assert.equal(rep.focus, undefined);
  assert.deepEqual(env.DB.raw.prepare("SELECT kind FROM outbox").all().map((b) => b.kind), []);
  // 70 分钟：平时这会儿会「1 小时没理她」，专注中仍不发
  rep = await runTick(env, t0 + 70 * MIN);
  assert.equal(rep.proactive, null);
  rep = await runTick(env, t0 + 92 * MIN);
  assert.equal(rep.focus, undefined);
  rep = await runTick(env, t0 + 200 * MIN);
  assert.equal(rep.focus, undefined);
  assert.equal(env.DB.raw.prepare("SELECT COUNT(*) AS n FROM outbox WHERE kind = 'focus'").get().n, 0);
});
await check("定时任务：专注开了 8 小时还没结束，自动当结束；结束后恢复「1 小时没理她」", async () => {
  const env = freshEnv();
  const t0 = at("2026-12-08 09:00");
  await putPersona(env, { card: CARD, memories: [], notes: [], recent: [] }, t0);
  env.DB.raw.prepare("UPDATE state SET last_user_at = ?, focus_started_at = ?, focus_cheers = 2, morning_date = '2026-12-08' WHERE id = 1").run(t0, t0);
  const rep = await runTick(env, t0 + 8 * 60 * MIN + 2 * MIN);
  assert.equal(rep.focus.stale, true);
  assert.equal(env.DB.raw.prepare("SELECT focus_started_at FROM state").get().focus_started_at, null);
  assert.equal(rep.proactive && rep.proactive.kind, "ping");
});


console.log("专注记录云端同步");
const { mergeLogs } = await import("./src/focuslog.js");
const T = Date.UTC(2026, 11, 8, 6, 0, 0);
await check("合并：两边各自新记的段都合进来，按开始时间排", () => {
  const a = { sessions: [{ id: "s1", startedAt: T, endedAt: T + 30 * MIN, minutes: 30, updatedAt: T + 30 * MIN }] };
  const b = { sessions: [{ id: "s2", startedAt: T + 60 * MIN, endedAt: T + 80 * MIN, minutes: 20, updatedAt: T + 80 * MIN }] };
  assert.deepEqual(mergeLogs(a, b, T + 90 * MIN).sessions.map((s) => s.id), ["s1", "s2"]);
});
await check("合并：同一段两边都改过收获，用改得晚的", () => {
  const a = { sessions: [{ id: "s1", startedAt: T, endedAt: T + MIN, minutes: 1, takeaway: "旧", updatedAt: T + 2 * MIN }] };
  const b = { sessions: [{ id: "s1", startedAt: T, endedAt: T + MIN, minutes: 1, takeaway: "新", updatedAt: T + 5 * MIN }] };
  assert.equal(mergeLogs(a, b).sessions[0].takeaway, "新");
  assert.equal(mergeLogs(b, a).sessions[0].takeaway, "新");
});
await check("合并：删掉的段留记号，别的设备不会把它带回来", () => {
  const cloud = { sessions: [{ id: "s1", startedAt: T, endedAt: T + MIN, minutes: 1, deleted: true, updatedAt: T + 9 * MIN }] };
  const other = { sessions: [{ id: "s1", startedAt: T, endedAt: T + MIN, minutes: 1, takeaway: "x", updatedAt: T + 3 * MIN }] };
  const m = mergeLogs(cloud, other, T + 10 * MIN);
  assert.equal(m.sessions.length, 1);
  assert.equal(m.sessions[0].deleted, true);
});
await check("合并：正在进行的那段，看谁改得晚；别的设备结束了它，就不再算进行中", () => {
  const started = { active: { id: "a1", startedAt: T }, activeAt: T };
  const ended = { sessions: [{ id: "a1", startedAt: T, endedAt: T + 20 * MIN, minutes: 20, updatedAt: T + 20 * MIN }], active: null, activeAt: T + 20 * MIN };
  assert.equal(mergeLogs(started, ended).active, null);
  const later = { active: { id: "a2", startedAt: T + 30 * MIN }, activeAt: T + 30 * MIN };
  assert.equal(mergeLogs(ended, later).active.id, "a2");
});
await check("/api/focus/log：加密存进 D1，两台设备来回合并；后台加油状态跟着走", async () => {
  const env = freshEnv(["0001_v2.sql", "0005_focus.sql", "0006_focus_log.sql"]);
  // 手机开始专注
  let r = await web(env, "/api/focus/log", { method: "POST", body: { sessions: [], active: { id: "a1", startedAt: Date.now() - 5 * MIN }, activeAt: Date.now() } });
  assert.equal(r.status, 200);
  assert.equal(r.body.log.active.id, "a1");
  const blob = env.DB.raw.prepare("SELECT blob FROM focus_log WHERE id = 1").get().blob;
  assert.match(blob, /^v1\./);
  assert.equal(blob.includes("a1"), false); // 数据库里是乱码
  assert.ok(env.DB.raw.prepare("SELECT focus_started_at FROM state WHERE id = 1").get().focus_started_at);
  // 电脑打开：本机是空的，拿回手机开始的那段
  r = await web(env, "/api/focus/log", { method: "POST", body: { sessions: [] } });
  assert.equal(r.body.log.active.id, "a1");
  // 电脑结束并写收获
  const now = Date.now();
  r = await web(env, "/api/focus/log", {
    method: "POST",
    body: { sessions: [{ id: "a1", startedAt: now - 25 * MIN, endedAt: now, minutes: 25, takeaway: "弄懂了顶点式", updatedAt: now }], active: null, activeAt: now },
  });
  assert.equal(r.body.log.active, null);
  assert.equal(r.body.log.sessions[0].takeaway, "弄懂了顶点式");
  assert.equal(env.DB.raw.prepare("SELECT focus_started_at FROM state WHERE id = 1").get().focus_started_at, null);
  // 手机再来对：拿到电脑写的收获
  r = await web(env, "/api/focus/log", { method: "POST", body: { sessions: [], active: { id: "a1", startedAt: now - 25 * MIN }, activeAt: now - 20 * MIN } });
  assert.equal(r.body.log.sessions[0].takeaway, "弄懂了顶点式");
  assert.equal(r.body.log.active, null);
});
await check("/api/focus/log 要口令；0006 没跑时回 503，别的照常", async () => {
  const env = freshEnv(["0001_v2.sql", "0005_focus.sql"]);
  const res = await worker.fetch(
    new Request("https://worker.test/api/focus/log", { method: "POST", headers: { "Content-Type": "application/json", Origin: ORIGIN }, body: "{}" }),
    env,
    { waitUntil() {} },
  );
  assert.equal(res.status, 401);
  const r = await web(env, "/api/focus/log", { method: "POST", body: { sessions: [] } });
  assert.equal(r.status, 503);
  assert.equal(r.body.code, "focus_log_schema");
});

console.log(failed ? `\n${failed} 项失败（${passed} 通过）` : `\n第 4.1 版：全部通过（${passed} 项）`);
if (failed) process.exitCode = 1;
