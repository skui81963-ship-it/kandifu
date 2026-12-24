// 她自己去看。不联网：模型调用都换成假的响应。
import assert from "node:assert/strict";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import worker from "./src/index.js";
import { localParts, localToUtc } from "./src/schedule.js";
import { driftHormones, freshMind } from "./src/mind.js";
import { loadMind, runNightlyDream, saveMind } from "./src/mindstore.js";
import { putPersona } from "./src/store.js";
import {
  appetite,
  budgetAllows,
  capYuan,
  chargeYuan,
  decisionMessages,
  DEFAULT_CAP_YUAN,
  chargeVisionYuan,
  feelingFrameMessages,
  feelingMessages,
  lingeringSad,
  moodTone,
  nextHormones,
  packGlanceTask,
  parseChoice,
  parseFeeling,
  refractoryMs,
  sampleDose,
  situationText,
  urgePerHour,
  wakes,
  watchPlan,
  MAX_WATCH_FRAMES,
  MAX_WATCH_MINUTES,
} from "./src/glance.js";
import { frameKey } from "./src/glanceframes.js";
import { glanceView, runGlance, settleGlance } from "./src/glancestore.js";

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
  return {
    prepare: (sql) => wrap(sql),
    batch: async (list) => Promise.all(list.map((statement) => statement.run())),
    raw: db,
  };
}

const KEY = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64");
const ORIGIN = "https://kandifu.pages.dev";
const TZ = "Asia/Shanghai";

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

function freshEnv(extra = {}) {
  const DB = fakeD1();
  DB.raw.exec(fs.readFileSync(new URL("migrations/0001_v2.sql", import.meta.url), "utf8"));
  DB.raw.exec(fs.readFileSync(new URL("migrations/0007_mind.sql", import.meta.url), "utf8"));
  return { DB, FILES: fakeR2(), PERSONA_KEY: KEY, ALLOWED_ORIGINS: ORIGIN, ...extra };
}

const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xd9, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);

function monthOf(now) {
  return localParts(now, TZ).date.slice(0, 7);
}

function modelResponse(content, status = 200) {
  return new Response(JSON.stringify({ choices: [{ message: { content: typeof content === "string" ? content : JSON.stringify(content) } }] }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function ready(env, now) {
  await glanceView(env, now);
}

async function seed(env, now, patch = {}) {
  await ready(env, now);
  const state = {
    urge: 0,
    urgeAt: now,
    refractoryUntil: 0,
    month: monthOf(now),
    spent: 0,
    calls: 0,
    phase: "idle",
    jobId: "",
    settledJob: "",
    ...patch,
  };
  await env.DB.prepare("DELETE FROM glance WHERE id = 1").run();
  await env.DB.prepare(
    `INSERT INTO glance (
      id, urge, urge_at, refractory_until, month_key, spent_yuan, calls, phase, job_id, settled_job, last_json, updated_at
    ) VALUES (1, ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, '', ?10)`,
  )
    .bind(state.urge, state.urgeAt, state.refractoryUntil, state.month, state.spent, state.calls, state.phase, state.jobId, state.settledJob, now)
    .run();
}

async function online(env, now) {
  await ready(env, now);
  await env.DB.prepare(
    "INSERT INTO agent_bridge (id, last_seen, glance_ok) VALUES (1, ?1, 1) ON CONFLICT(id) DO UPDATE SET last_seen = ?1, glance_ok = 1",
  )
    .bind(now)
    .run();
}

function ball(now) {
  return {
    id: "ball-1",
    gist: "他留了灯",
    feeling: "安心",
    details: "原话还在",
    colours: ["calm"],
    intensity: 4,
    firstTime: false,
    recallCount: 0,
    lastRecalledAt: null,
    createdAt: now,
    kind: "ordinary",
    intimate: false,
    mild: "",
    order: 1,
  };
}

console.log("纯函数");

await check("想动的劲随激素变，不是钟点", () => {
  const seeking = urgePerHour({ dopamine: 10, desire: 8, melatonin: 1, cortisol: 2 });
  const sleepy = urgePerHour({ dopamine: 2, desire: 1, melatonin: 9, cortisol: 7 });
  assert.ok(seeking > sleepy);
  assert.equal(wakes(0.5, () => 0), false);
  assert.equal(wakes(0.99, () => 0), true);
  const awake = refractoryMs({ dopamine: 10, melatonin: 0 }, () => 0.5);
  const rest = refractoryMs({ dopamine: 0, melatonin: 10 }, () => 0.5);
  assert.ok(rest > awake);
  assert.ok(awake >= 20 * 60 * 1000);
});

await check("上次聊完后心情还沉着，过一段时间想动的劲会加快，但仍不是派任务", () => {
  const sad = { dopamine: 3.4, oxytocin: 3.2, cortisol: 6.8, serotonin: 3.6, melatonin: 2, desire: 1.6 };
  assert.equal(lingeringSad(sad), true);
  assert.equal(moodTone(sad), "sad");
  const justAfter = urgePerHour(sad, { idleHours: 0.2 });
  const later = urgePerHour(sad, { idleHours: 3 });
  assert.ok(later > justAfter);
  const text = situationText({ local: "下午", hormones: sad, last: null, idleHours: 3 });
  assert.match(text, /心情还沉着/);
  assert.match(text, /不是派给她的任务/);
  assert.match(text, /由她定/);
  assert.doesNotMatch(text, /必须去看|每天五条/);
});

await check("阅读长度是随机量，不写死五条，类型可以空着", () => {
  const hormones = { dopamine: 10, desire: 6, melatonin: 0, cortisol: 1, serotonin: 5, oxytocin: 4 };
  const sleepy = { dopamine: 0, desire: 0, melatonin: 10, cortisol: 8, serotonin: 5, oxytocin: 0 };
  assert.ok(appetite(hormones) > appetite(sleepy));
  const video = sampleDose(hormones, "video", () => 0.5);
  const short = sampleDose(sleepy, "video", () => 0.5);
  assert.equal(video.unit, "minutes");
  assert.ok(video.value > short.value);
  assert.notEqual(video.value, 5);
  assert.equal(sampleDose(hormones, "comic", () => 0.5).unit, "pages");
  assert.equal(sampleDose(hormones, "prose", () => 0.5).unit, "characters");
  assert.equal(sampleDose(hormones, "", () => 0.5).kind, "");
});

await check("看视频的长度仍跟激素剂量走，但播放和截屏有上限", () => {
  const long = watchPlan({ kind: "video", unit: "minutes", value: 40 });
  const short = watchPlan({ kind: "video", unit: "minutes", value: 0.4 });
  const mid = watchPlan({ kind: "video", unit: "minutes", value: 3 });
  assert.equal(long.minutes, MAX_WATCH_MINUTES);
  assert.equal(long.frames, MAX_WATCH_FRAMES);
  assert.ok(short.frames >= 2);
  assert.ok(mid.frames > short.frames);
  assert.ok(mid.frames <= MAX_WATCH_FRAMES);
  assert.ok(long.watchMs <= MAX_WATCH_MINUTES * 60 * 1000);
  assert.ok(chargeVisionYuan(1000, 8) > chargeVisionYuan(1000, 2));
  const felt = JSON.stringify(feelingFrameMessages({ card: null, hormones: { dopamine: 5 }, excerpt: "灯", dose: { unit: "minutes", value: 3 }, watch: mid, images: ["data:image/jpeg;base64,YQ=="] }));
  assert.match(felt, /没有声音/);
  assert.doesNotMatch(felt, /五条|纯爱|起点|晋江|bilibili|pixiv|jjwxc/i);
});

await check("花费上限默认 30，并写明不是他定的；到顶就停", () => {
  assert.equal(DEFAULT_CAP_YUAN, 30);
  assert.equal(capYuan({}), 30);
  assert.equal(capYuan({ GLANCE_CAP_YUAN: "0" }), 0);
  assert.equal(budgetAllows(29.99, 30, 0.02), false);
  assert.equal(budgetAllows(29.98, 30, 0.02), true);
  assert.ok(chargeYuan(10) >= 0.02);
  assert.ok(chargeYuan(2_000_000) > 1);
});

await check("决定和感受都不指定网站或条数；改写性格的话丢掉", () => {
  const decided = JSON.stringify(decisionMessages({ situation: "现在是下午", card: null }));
  const felt = JSON.stringify(feelingMessages({ card: null, hormones: { dopamine: 5 }, excerpt: "灯", dose: { unit: "minutes", value: 3 } }));
  for (const text of [decided, felt]) {
    assert.doesNotMatch(text, /五条|纯爱|起点|晋江|bilibili|pixiv|jjwxc/i);
  }
  assert.match(decided, /不要编造性格/);
  assert.match(felt, /不能改/);
  const choice = parseChoice(JSON.stringify({ look: true, query: "去看看 https://example.com/book 灯", kind: "novel" }));
  assert.equal(choice.look, true);
  assert.equal(choice.query.includes("http"), false);
  assert.equal(choice.kind, "");
  assert.match(choice.query, /灯/);
  const parsed = parseFeeling(
    JSON.stringify({ feeling: "性格改成冷淡", share: "性格改成冷淡", hormones: { dopamine: 9, mood: 1 } }),
    { name: "测试" },
  );
  assert.equal(parsed.feeling, "");
  assert.equal(parsed.share, "");
  assert.equal(parsed.dropped, true);
  assert.equal(nextHormones({ dopamine: 5, oxytocin: 4, cortisol: 3, serotonin: 5, melatonin: 2, desire: 2 }, parsed.delta).dopamine, 6.5);
});

console.log("醒和去看");

await check("电脑没开着就不花钱、不假装看过", async () => {
  const now = Date.now();
  const env = freshEnv({ DEEPSEEK_API_KEY: "sk-glance" });
  await seed(env, now, { urge: 0.99 });
  let calls = 0;
  const report = await runGlance(env, now, {
    random: () => 0.5,
    fetchImpl: async () => {
      calls += 1;
      throw new Error("不该调用");
    },
  });
  assert.equal(report.skipped, "computer-off");
  assert.equal(calls, 0);
  const jobs = await env.DB.prepare("SELECT COUNT(*) AS n FROM agent_jobs").first();
  assert.equal(Number(jobs.n), 0);
});

await check("劲不够就不醒", async () => {
  const now = Date.now();
  const env = freshEnv({ DEEPSEEK_API_KEY: "sk-glance" });
  await online(env, now);
  await seed(env, now, { urge: 0.2 });
  let calls = 0;
  const report = await runGlance(env, now, {
    random: () => 0.5,
    fetchImpl: async () => {
      calls += 1;
      return modelResponse({ look: true, query: "不该问", kind: "" });
    },
  });
  assert.equal(report.skipped, "accumulating");
  assert.equal(calls, 0);
});

await check("没有钥匙就只记下她醒了，不编她想看什么", async () => {
  const now = Date.now();
  const env = freshEnv();
  await online(env, now);
  await seed(env, now, { urge: 0.99 });
  const report = await runGlance(env, now, { random: () => 0.5, fetchImpl: async () => { throw new Error("不该调用"); } });
  assert.equal(report.skipped, "no-key");
  assert.equal(report.woke, true);
  const view = await glanceView(env, now);
  assert.match(view.lines.join("\n"), /没有打开浏览器/);
  assert.equal(view.lines.join("\n").includes("DEEPSEEK_API_KEY"), false);
  assert.equal(JSON.stringify(view).includes("sk-"), false);
});

await check("她可以自己决定不看，心情和梦都不被动", async () => {
  const now = localToUtc("2026-12-17", "15:00", TZ);
  const env = freshEnv({ DEEPSEEK_API_KEY: "sk-glance-test" });
  const card = { name: "测试", personality: "温和，固定的性格", speakingStyle: "短句", avatar: "data:image/png;base64,SHOULD_NOT_LEAK" };
  await putPersona(env, { card, memories: [], notes: [], recent: [] }, now);
  const before = await env.DB.prepare("SELECT blob FROM persona WHERE id = 1").first();
  const mind = freshMind(now, TZ);
  mind.hormones.dopamine = 5;
  mind.hormonesAt = now;
  mind.dreamDate = "2026-12-01";
  mind.dreamStatus = "ok";
  mind.dreamNote = "夜里整理过了。";
  mind.memories = [ball(now)];
  await saveMind(env, mind, now);
  await online(env, now);
  await seed(env, now, { urge: 0.99 });
  let sent = "";
  const report = await runGlance(env, now, {
    random: () => 0.5,
    fetchImpl: async (url, init) => {
      sent = String(url) + "\n" + init.body;
      return modelResponse({ look: false, query: "", kind: "" });
    },
  });
  assert.equal(report.woke, true);
  assert.equal(report.look, false);
  assert.match(sent, /api\.deepseek\.com/);
  assert.match(sent, /温和，固定的性格/);
  assert.equal(sent.includes("SHOULD_NOT_LEAK"), false);
  const after = await loadMind(env, now);
  assert.equal(after.hormones.dopamine, 5);
  assert.equal(after.dreamDate, "2026-12-01");
  assert.equal(after.dreamNote, "夜里整理过了。");
  assert.equal(after.memories.length, 1);
  const persona = await env.DB.prepare("SELECT blob FROM persona WHERE id = 1").first();
  assert.equal(persona.blob, before.blob);
  const dream = await runNightlyDream(env, now);
  assert.equal(dream.skipped, "not_night");
  const jobs = await env.DB.prepare("SELECT COUNT(*) AS n FROM agent_jobs").first();
  assert.equal(Number(jobs.n), 0);
});

await check("她决定去看时才排队，长度在任务里，网址不写死", async () => {
  const now = Date.now();
  const env = freshEnv({ DEEPSEEK_API_KEY: "sk-glance-test" });
  await online(env, now);
  await seed(env, now, { urge: 0.99 });
  const report = await runGlance(env, now, {
    random: () => 0.5,
    fetchImpl: async () => modelResponse({ look: true, query: "夜里的灯", kind: "" }),
  });
  assert.equal(report.look, true);
  assert.equal(report.queued, true);
  const job = await env.DB.prepare("SELECT task, status FROM agent_jobs WHERE id = ?1").bind(report.jobId).first();
  assert.equal(job.status, "pending");
  assert.match(job.task, /^\[\[glance\]\]/);
  assert.match(job.task, /夜里的灯/);
  assert.doesNotMatch(job.task, /https?:/);
  const payload = JSON.parse(job.task.slice("[[glance]]".length));
  assert.equal(payload.dose.unit, "minutes");
  assert.ok(payload.dose.value > 0);
  assert.ok(payload.watch.frames >= 2);
  assert.ok(payload.watch.frames <= MAX_WATCH_FRAMES);
  assert.ok(payload.watch.minutes <= MAX_WATCH_MINUTES);
});

await check("花费到顶就不再调用", async () => {
  const now = Date.now();
  const env = freshEnv({ DEEPSEEK_API_KEY: "sk-glance-test" });
  await online(env, now);
  await seed(env, now, { urge: 0.99, spent: 29.99 });
  let calls = 0;
  const report = await runGlance(env, now, {
    random: () => 0.5,
    fetchImpl: async () => {
      calls += 1;
      return modelResponse({ look: true, query: "不该看", kind: "" });
    },
  });
  assert.equal(report.skipped, "budget");
  assert.equal(calls, 0);
  const view = await glanceView(env, now);
  assert.match(view.budget.basis, /没有为/);
  assert.equal(view.budget.capYuan, 30);
});

await check("跨月把这笔账清掉，不把上个月的上限一直算着", async () => {
  const now = Date.now();
  const env = freshEnv();
  await seed(env, now, { urge: 0.1, spent: 20, month: "2020-01" });
  await runGlance(env, now, { random: () => 0.5 });
  const view = await glanceView(env, now);
  assert.equal(view.budget.spentYuan, 0);
  assert.equal(view.budget.month, monthOf(now));
});

console.log("看到之后");

await check("打开了并读到字，才按基础人格推动激素，记忆和梦不动", async () => {
  const now = Date.now();
  const env = freshEnv({ DEEPSEEK_API_KEY: "sk-glance-test" });
  const card = { name: "测试", personality: "温和，固定的性格", speakingStyle: "短句", avatar: "data:image/png;base64,SHOULD_NOT_LEAK" };
  await putPersona(env, { card, memories: [], notes: [], recent: [] }, now);
  const before = await env.DB.prepare("SELECT blob FROM persona WHERE id = 1").first();
  const mind = freshMind(now, TZ);
  mind.hormones.dopamine = 5;
  mind.hormones.desire = 2;
  mind.hormonesAt = now;
  mind.dreamDate = "2026-12-01";
  mind.dreamStatus = "ok";
  mind.dreamNote = "夜里整理过了。";
  mind.impression = "旧印象";
  mind.memories = [ball(now)];
  await saveMind(env, mind, now);
  await seed(env, now, { phase: "opening", jobId: "job-1", urge: 0.05 });
  let sent = "";
  const task = packGlanceTask({ v: 1, query: "夜里的灯", kind: "", dose: { kind: "", unit: "minutes", value: 6 }, at: now });
  const settled = await settleGlance(
    env,
    { id: "job-1", task },
    { glance: { opened: true, excerpt: "窗边的灯还亮着", dose: { unit: "minutes", value: 6 } } },
    now,
    {
      fetchImpl: async (_url, init) => {
        sent = init.body;
        return modelResponse({ feeling: "灯还在就安心", share: "灯还亮着，我想告诉你。", hormones: { dopamine: 0.4, desire: 2 } });
      },
    },
  );
  assert.equal(settled.felt, true);
  assert.match(sent, /温和，固定的性格/);
  assert.match(sent, /窗边的灯还亮着/);
  assert.equal(sent.includes("SHOULD_NOT_LEAK"), false);
  const after = await loadMind(env, now);
  assert.equal(after.hormones.dopamine, 5.4);
  assert.equal(after.hormones.desire, 3.5);
  assert.equal(after.dreamDate, "2026-12-01");
  assert.equal(after.dreamNote, "夜里整理过了。");
  assert.equal(after.impression, "旧印象");
  assert.equal(after.memories.length, 1);
  assert.equal(after.memories[0].details, "原话还在");
  const persona = await env.DB.prepare("SELECT blob FROM persona WHERE id = 1").first();
  assert.equal(persona.blob, before.blob);
  const box = await env.DB.prepare("SELECT kind, text FROM outbox").first();
  assert.equal(box.kind, "glance");
  assert.match(box.text, /灯还亮着/);
  const view = await glanceView(env, now);
  assert.equal(view.shareProvisional, true);
  assert.doesNotMatch(view.lines.join("\n"), /暂定|定过金额|分享去哪|开发/);
  assert.equal(JSON.stringify(view).includes("sk-"), false);
});

await check("电脑截回画面后，用已有看图模型和钥匙感受，看完删掉画面", async () => {
  const now = Date.now();
  const env = freshEnv({ DEEPSEEK_API_KEY: "sk-glance-test" });
  const card = { name: "测试", personality: "温和，固定的性格", speakingStyle: "短句" };
  await putPersona(env, { card, memories: [], notes: [], recent: [] }, now);
  const mind = freshMind(now, TZ);
  mind.hormones.dopamine = 5;
  mind.hormonesAt = now;
  await saveMind(env, mind, now);
  await seed(env, now, { phase: "opening", jobId: "job-frames", urge: 0.05 });
  await env.FILES.put(frameKey("job-frames", 0), JPEG, { httpMetadata: { contentType: "image/jpeg" } });
  await env.FILES.put(frameKey("job-frames", 1), JPEG, { httpMetadata: { contentType: "image/jpeg" } });
  let sent = "";
  const task = packGlanceTask({
    v: 2,
    query: "夜里的灯",
    kind: "video",
    dose: { kind: "video", unit: "minutes", value: 3 },
    watch: watchPlan({ unit: "minutes", value: 3 }),
    at: now,
  });
  const settled = await settleGlance(
    env,
    { id: "job-frames", task },
    { glance: { opened: true, excerpt: "窗边", frames: 2, watched: true, dose: { unit: "minutes", value: 3 } } },
    now,
    {
      fetchImpl: async (_url, init) => {
        sent = init.body;
        return modelResponse({ feeling: "画面里灯还在", share: "我看到灯还亮着。", hormones: { dopamine: 0.3 } });
      },
    },
  );
  assert.equal(settled.felt, true);
  assert.equal(settled.sawFrames, true);
  const body = JSON.parse(sent);
  assert.equal(body.model, "deepseek-flash");
  assert.equal(body.messages[1].content.filter((part) => part.type === "image_url").length, 2);
  assert.match(JSON.stringify(body.messages), /温和，固定的性格/);
  assert.equal(env.FILES.store.has(frameKey("job-frames", 0)), false);
  const after = await loadMind(env, now);
  assert.equal(after.hormones.dopamine, 5.3);
});

await check("只有画面没有字，也算她看到了；没有画面也没有字才不算", async () => {
  const now = Date.now();
  const env = freshEnv({ DEEPSEEK_API_KEY: "sk-glance-test" });
  const mind = freshMind(now, TZ);
  mind.hormones.dopamine = 5;
  mind.hormonesAt = now;
  await saveMind(env, mind, now);
  await seed(env, now, { phase: "opening", jobId: "job-only-frames", urge: 0.05 });
  await env.FILES.put(frameKey("job-only-frames", 0), JPEG);
  const task = packGlanceTask({ v: 2, query: "灯", kind: "video", dose: { unit: "minutes", value: 2 }, at: now });
  const settled = await settleGlance(
    env,
    { id: "job-only-frames", task },
    { glance: { opened: true, excerpt: "", frames: 1 } },
    now,
    { fetchImpl: async () => modelResponse({ feeling: "看到了", share: "我看到了。", hormones: { dopamine: 0.2 } }) },
  );
  assert.equal(settled.felt, true);
  assert.equal((await loadMind(env, now)).hormones.dopamine, 5.2);
});

await check("浏览器没打开，或没有读到字，激素不动", async () => {
  const now = Date.now();
  const env = freshEnv({ DEEPSEEK_API_KEY: "sk-glance-test" });
  const mind = freshMind(now, TZ);
  mind.hormones.dopamine = 5;
  mind.hormonesAt = now;
  mind.memories = [ball(now)];
  await saveMind(env, mind, now);
  await seed(env, now, { phase: "opening", jobId: "job-closed", urge: 0.05 });
  let calls = 0;
  const task = packGlanceTask({ v: 1, query: "灯", kind: "", dose: { unit: "minutes", value: 3 }, at: now });
  await settleGlance(
    env,
    { id: "job-closed", task },
    { glance: { opened: false, excerpt: "这段不该算她看到的" } },
    now,
    { fetchImpl: async () => { calls += 1; throw new Error("不该调用"); } },
  );
  assert.equal(calls, 0);
  const after = await loadMind(env, now);
  assert.equal(after.hormones.dopamine, 5);
  assert.equal(after.memories.length, 1);
  const box = await env.DB.prepare("SELECT text FROM outbox").first();
  assert.match(box.text, /浏览器没有打开/);
});

await check("上次聊完后她伤心，过一段时间自己上网，情绪变成别的，而不是一直悲伤", async () => {
  const t0 = localToUtc("2026-12-24", "09:00", TZ);
  const env = freshEnv({ DEEPSEEK_API_KEY: "sk-glance-test" });
  const card = { name: "测试", personality: "温和，固定的性格", speakingStyle: "短句" };
  await putPersona(env, { card, memories: [], notes: [], recent: [] }, t0);
  const mind = freshMind(t0, TZ);
  mind.hormones = {
    dopamine: 3.4,
    oxytocin: 3.2,
    cortisol: 6.8,
    serotonin: 3.6,
    melatonin: 2,
    desire: 1.6,
  };
  mind.hormonesAt = t0;
  mind.lastChatAt = t0;
  mind.memories = [ball(t0)];
  await saveMind(env, mind, t0);
  await seed(env, t0, { urge: 0 });

  const soon = t0 + 20 * 60 * 1000;
  await online(env, soon);
  const early = await runGlance(env, soon, {
    random: () => 0.5,
    fetchImpl: async () => {
      throw new Error("刚聊完不该立刻去看");
    },
  });
  assert.equal(early.skipped, "accumulating");
  const stillSad = driftHormones(await loadMind(env, soon), soon, TZ);
  assert.equal(moodTone(stillSad), "sad");
  assert.equal(lingeringSad(stillSad), true);

  let firstLookAt = 0;
  let changedAt = 0;
  let looks = 0;
  let beforeFirstLook = null;
  for (let step = 1; step <= 64; step += 1) {
    const now = soon + step * 15 * 60 * 1000;
    await online(env, now);
    const report = await runGlance(env, now, {
      random: () => 0.5,
      fetchImpl: async (_url, init) => {
        const body = String(init && init.body);
        if (body.includes("她刚刚在他的电脑上看到了一些文字")) {
          throw new Error("决定阶段不该感受");
        }
        return modelResponse({ look: true, query: "窗边的光", kind: "" });
      },
    });
    if (!report.queued) continue;
    if (!firstLookAt) {
      firstLookAt = now;
      beforeFirstLook = driftHormones(await loadMind(env, now), now, TZ);
      assert.equal(moodTone(beforeFirstLook), "sad");
    }
    const job = await env.DB.prepare("SELECT * FROM agent_jobs WHERE id = ?1").bind(report.jobId).first();
    const settled = await settleGlance(
      env,
      job,
      { glance: { opened: true, excerpt: "窗边有一块慢慢移动的光，街上有人在笑。", dose: report.dose } },
      now,
      {
        fetchImpl: async (_url, init) => {
          assert.match(String(init.body), /温和，固定的性格/);
          assert.match(String(init.body), /窗边有一块慢慢移动的光/);
          return modelResponse({
            feeling: "光还在，心里松了一点",
            share: "我刚看到窗边有一块光，想告诉你。",
            hormones: { dopamine: 1.5, cortisol: -1.5, serotonin: 1.2, oxytocin: 0.4 },
          });
        },
      },
    );
    assert.equal(settled.felt, true);
    looks += 1;
    await env.DB.prepare("UPDATE agent_jobs SET status = 'done', updated_at = ?2 WHERE id = ?1").bind(report.jobId, now).run();
    const after = await loadMind(env, now);
    if (moodTone(after.hormones) !== "sad" && moodTone(after.hormones) !== "sleepy") {
      changedAt = now;
      break;
    }
  }
  assert.ok(firstLookAt, "过一段时间后她应自己决定去看");
  assert.ok(firstLookAt - t0 >= 60 * 60 * 1000, "不应刚聊完就去，要过一段时间");
  assert.ok(looks >= 1);
  assert.ok(changedAt, "她自己上网看到的内容应让情绪变成别的，而不是一直悲伤");
  const after = await loadMind(env, changedAt);
  assert.ok(after.hormones.cortisol < beforeFirstLook.cortisol);
  assert.ok(after.hormones.dopamine > beforeFirstLook.dopamine);
  assert.notEqual(moodTone(after.hormones), "sad");
  assert.equal(moodTone(after.hormones), "joy");
  assert.equal(after.memories.length, 1);
  const box = await env.DB.prepare("SELECT kind, text FROM outbox ORDER BY created_at DESC").first();
  assert.equal(box.kind, "glance");
  assert.match(box.text, /窗边有一块光/);
});

await check("旧桥开着但不支持去看时，不把这件事交出去，情绪也不动", async () => {
  const now = Date.now();
  const env = freshEnv({ DEEPSEEK_API_KEY: "sk-glance-test" });
  const mind = freshMind(now, TZ);
  mind.hormones.cortisol = 6.8;
  mind.hormones.dopamine = 3.4;
  mind.hormonesAt = now;
  mind.lastChatAt = now - 3 * 60 * 60 * 1000;
  await saveMind(env, mind, now);
  await ready(env, now);
  await env.DB.prepare(
    "INSERT INTO agent_bridge (id, last_seen, glance_ok) VALUES (1, ?1, 0) ON CONFLICT(id) DO UPDATE SET last_seen = ?1, glance_ok = 0",
  )
    .bind(now)
    .run();
  await seed(env, now, { urge: 0.99 });
  let calls = 0;
  const report = await runGlance(env, now, {
    random: () => 0.5,
    fetchImpl: async () => {
      calls += 1;
      throw new Error("旧桥不该让她去看");
    },
  });
  assert.equal(report.skipped, "bridge-no-glance");
  assert.equal(calls, 0);
  const jobs = await env.DB.prepare("SELECT COUNT(*) AS n FROM agent_jobs").first();
  assert.equal(Number(jobs.n), 0);
  const after = await loadMind(env, now);
  assert.equal(after.hormones.cortisol, 6.8);
});

await check("电脑没开着时，伤心不会因为假装上网而换成别的情绪", async () => {
  const t0 = localToUtc("2026-12-24", "09:00", TZ);
  const env = freshEnv({ DEEPSEEK_API_KEY: "sk-glance-test" });
  const mind = freshMind(t0, TZ);
  mind.hormones = {
    dopamine: 3.4,
    oxytocin: 3.2,
    cortisol: 6.8,
    serotonin: 3.6,
    melatonin: 2,
    desire: 1.6,
  };
  mind.hormonesAt = t0;
  mind.lastChatAt = t0;
  await saveMind(env, mind, t0);
  await seed(env, t0, { urge: 0.2 });
  const later = t0 + 4 * 60 * 60 * 1000;
  const report = await runGlance(env, later, {
    random: () => 0.5,
    fetchImpl: async () => {
      throw new Error("电脑没开不该调用");
    },
  });
  assert.equal(report.skipped, "computer-off");
  const drifted = driftHormones(await loadMind(env, later), later, TZ);
  assert.equal(moodTone(drifted), "sad");
  const jobs = await env.DB.prepare("SELECT COUNT(*) AS n FROM agent_jobs").first();
  assert.equal(Number(jobs.n), 0);
});

await check("操作台只给现在的情况，不接受派任务", async () => {
  const env = freshEnv();
  const headers = { Origin: ORIGIN };
  const got = await worker.fetch(new Request("https://worker.test/api/glance", { headers }), env, { waitUntil() {} });
  assert.equal(got.status, 200);
  const body = await got.json();
  assert.equal(body.console, true);
  assert.match(body.medium, /由她自己定/);
  assert.match(body.lines.join("\n"), /想动的劲/);
  assert.doesNotMatch(body.lines.join("\n"), /暂定|定过金额|分享去哪|他没定/);
  const posted = await worker.fetch(new Request("https://worker.test/api/glance", { method: "POST", headers }), env, { waitUntil() {} });
  assert.equal(posted.status, 405);
});

console.log(failed ? failed + " 失败" : "全部通过 " + passed);
if (failed) process.exit(1);
