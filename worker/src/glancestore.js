// 她自己攒想动的劲，醒了只看现在的情况，决定去看才让他的电脑打开浏览器。
// 记忆球、每晚做梦、基础人格的写法都不在这里改。激素只在「看到文字并且经过基础人格」之后推动。

import { deliver } from "./proactive.js";
import { localParts } from "./schedule.js";
import { openJson, sealJson } from "./secure.js";
import { getPersona, getPrefs } from "./store.js";
import { BRIDGE_ONLINE_MS } from "./agentjobs.js";
import { driftHormones } from "./mind.js";
import { loadMind, saveMind } from "./mindstore.js";
import {
  CAP_BASIS,
  MIN_CALL_YUAN,
  budgetAllows,
  capYuan,
  chargeYuan,
  decisionMessages,
  chargeVisionYuan,
  doseLine,
  feelingFrameMessages,
  feelingMessages,
  idleHoursSince,
  isGlanceTask,
  lingeringSad,
  nextHormones,
  packGlanceTask,
  parseChoice,
  parseFeeling,
  parseGlanceTask,
  refractoryMs,
  sampleDose,
  situationText,
  stepUrge,
  wakes,
  watchPlan,
} from "./glance.js";
import { deleteGlanceFrames, loadGlanceFrames } from "./glanceframes.js";

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS glance (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    urge REAL NOT NULL DEFAULT 0,
    urge_at INTEGER NOT NULL,
    refractory_until INTEGER NOT NULL DEFAULT 0,
    month_key TEXT NOT NULL DEFAULT '',
    spent_yuan REAL NOT NULL DEFAULT 0,
    calls INTEGER NOT NULL DEFAULT 0,
    phase TEXT NOT NULL DEFAULT 'idle',
    job_id TEXT NOT NULL DEFAULT '',
    settled_job TEXT NOT NULL DEFAULT '',
    last_json TEXT NOT NULL DEFAULT '',
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS agent_jobs (
    id TEXT PRIMARY KEY,
    task TEXT NOT NULL,
    subdir TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending',
    result TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    claimed_at INTEGER
  )`,
  `CREATE TABLE IF NOT EXISTS agent_bridge (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    last_seen INTEGER
  )`,
];

async function ensureBridgeGlanceColumn(env) {
  try {
    await env.DB.prepare("ALTER TABLE agent_bridge ADD COLUMN glance_ok INTEGER NOT NULL DEFAULT 0").run();
  } catch {
    /* 这一列已经有了 */
  }
}

const ready = new WeakSet();

async function ensureSchema(env) {
  if (!env || !env.DB || ready.has(env.DB)) return;
  const statements = SCHEMA.map((sql) => env.DB.prepare(sql));
  if (typeof env.DB.batch === "function") await env.DB.batch(statements);
  else for (const statement of statements) await statement.run();
  await ensureBridgeGlanceColumn(env);
  ready.add(env.DB);
}

async function tzOf(env) {
  try {
    const prefs = await getPrefs(env);
    return (prefs && prefs.tz) || "Asia/Shanghai";
  } catch {
    return "Asia/Shanghai";
  }
}

function monthKey(now, tz) {
  return localParts(now, tz).date.slice(0, 7);
}

function localLine(now, tz) {
  const parts = localParts(now, tz);
  return `${parts.date} ${String(parts.hh).padStart(2, "0")}:${String(parts.mm).padStart(2, "0")}（${tz}）`;
}

async function sealLast(value, secret) {
  if (!value) return "";
  if (secret) return sealJson(value, secret);
  return "plain." + JSON.stringify(value);
}

async function openLast(blob, secret) {
  const text = String(blob || "");
  if (!text) return null;
  try {
    if (text.startsWith("plain.")) return JSON.parse(text.slice(6));
    if (!secret) return null;
    return await openJson(text, secret);
  } catch {
    return null;
  }
}

function blankState(now) {
  return {
    urge: 0,
    urgeAt: now,
    refractoryUntil: 0,
    month: "",
    spent: 0,
    calls: 0,
    phase: "idle",
    jobId: "",
    settledJob: "",
    last: null,
  };
}

async function loadState(env, now) {
  await ensureSchema(env);
  const row = await env.DB.prepare("SELECT * FROM glance WHERE id = 1").first();
  if (!row) return blankState(now);
  return {
    urge: Number(row.urge) || 0,
    urgeAt: Number(row.urge_at) || now,
    refractoryUntil: Number(row.refractory_until) || 0,
    month: row.month_key || "",
    spent: Number(row.spent_yuan) || 0,
    calls: Number(row.calls) || 0,
    phase: row.phase || "idle",
    jobId: row.job_id || "",
    settledJob: row.settled_job || "",
    last: await openLast(row.last_json, env.PERSONA_KEY),
  };
}

async function saveState(env, state, now) {
  await ensureSchema(env);
  const last = await sealLast(state.last, env.PERSONA_KEY);
  await env.DB.prepare(
    `INSERT INTO glance (
      id, urge, urge_at, refractory_until, month_key, spent_yuan, calls, phase, job_id, settled_job, last_json, updated_at
    ) VALUES (1, ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
    ON CONFLICT(id) DO UPDATE SET
      urge = ?1, urge_at = ?2, refractory_until = ?3, month_key = ?4, spent_yuan = ?5, calls = ?6,
      phase = ?7, job_id = ?8, settled_job = ?9, last_json = ?10, updated_at = ?11`,
  )
    .bind(
      state.urge,
      state.urgeAt,
      state.refractoryUntil,
      state.month,
      state.spent,
      state.calls,
      state.phase,
      state.jobId || "",
      state.settledJob || "",
      last,
      now,
    )
    .run();
}

async function bridgeOnline(env, now) {
  const row = await env.DB.prepare("SELECT last_seen FROM agent_bridge WHERE id = 1").first();
  return Boolean(row && row.last_seen && now - row.last_seen < BRIDGE_ONLINE_MS);
}

async function bridgeCanGlance(env, now) {
  const row = await env.DB.prepare("SELECT last_seen, glance_ok FROM agent_bridge WHERE id = 1").first();
  return Boolean(row && row.last_seen && now - row.last_seen < BRIDGE_ONLINE_MS && Number(row.glance_ok) === 1);
}

async function readCard(env) {
  try {
    const persona = await getPersona(env);
    return (persona && persona.card) || null;
  } catch {
    return null;
  }
}

async function callModel(env, messages, fetchImpl, extra = {}) {
  const fetchFn = fetchImpl || fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), extra.timeoutMs || 20000);
  try {
    const res = await fetchFn("https://api.deepseek.com/chat/completions", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + env.DEEPSEEK_API_KEY,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: extra.model || env.DEEPSEEK_MODEL || "deepseek-v4-pro",
        temperature: 0.7,
        max_tokens: extra.maxTokens || 500,
        messages,
        response_format: { type: "json_object" },
      }),
      signal: controller.signal,
    });
    if (!res.ok) throw new Error("deepseek " + res.status);
    const data = await res.json();
    const content = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
    if (!content) throw new Error("deepseek empty");
    return String(content);
  } finally {
    clearTimeout(timer);
  }
}

function rollMonth(state, month) {
  if (state.month === month) return;
  state.month = month;
  state.spent = 0;
  state.calls = 0;
  if (state.phase === "held") state.phase = "idle";
}

async function hormonesNow(env, now) {
  const tz = await tzOf(env);
  if (!env || !env.DB) return { tz, hormones: driftHormones(null, now, tz), mind: null };
  try {
    const mind = await loadMind(env, now);
    return { tz, hormones: driftHormones(mind, now, tz), mind };
  } catch {
    // 读不到心情时，这一分钟按静息估想动的劲，不改记忆，也不打断别的定时任务。
    return { tz, hormones: driftHormones(null, now, tz), mind: null };
  }
}

function note(at, extra) {
  return { at, ...extra };
}

async function share(env, text, now) {
  const line = String(text || "").trim();
  if (!line) return;
  let persona = null;
  try {
    persona = await getPersona(env);
  } catch {
    persona = null;
  }
  await deliver(env, "glance", line, now, persona);
}

export async function settleGlance(env, row, result, now, { fetchImpl } = {}) {
  if (!env || !env.DB || !row || !isGlanceTask(row.task)) return { skipped: "not-glance" };
  await ensureSchema(env);
  const state = await loadState(env, now);
  if (state.settledJob === row.id) return { skipped: "already" };
  if (state.phase !== "opening" || state.jobId !== row.id) return { skipped: "not-opening" };
  state.phase = "settling";
  await saveState(env, state, now);
  const glance = result && result.glance && typeof result.glance === "object" ? result.glance : {};
  const opened = glance.opened === true;
  const excerpt = opened ? String(glance.excerpt || "").trim() : "";
  const payload = parseGlanceTask(row.task) || {};
  const dose = glance.dose || payload.dose || null;
  const watch = glance.watch || payload.watch || watchPlan(dose);
  const frameCount = opened ? Math.max(0, Math.min(watch.maxFrames || 8, Math.round(Number(glance.frames) || 0))) : 0;
  const images = frameCount ? await loadGlanceFrames(env, row.id, frameCount) : [];
  const sawFrames = images.length > 0;
  const tries = Number(state.last && state.last.feelTries) || 0;
  try {
    if (!excerpt && !sawFrames) {
      state.phase = "idle";
      state.jobId = "";
      state.settledJob = row.id;
      state.last = note(now, {
        look: true,
        opened,
        query: payload.query || "",
        dose,
        note: opened ? "浏览器打开了，这一页的字没有读回来。" : "浏览器没有打开，所以不算她看到了。",
      });
      await saveState(env, state, now);
      await deleteGlanceFrames(env, row.id);
      await share(env, opened ? "我打开看了，这一页的字没有读回来。" : "我想去看，这一次浏览器没有打开。", now);
      return { settled: true, felt: false, opened };
    }
    const { tz, hormones } = await hormonesNow(env, now);
    const card = await readCard(env);
    const cap = capYuan(env);
    const messages = sawFrames
      ? feelingFrameMessages({ card, hormones, excerpt, dose, watch, images })
      : feelingMessages({ card, hormones, excerpt, dose });
    const textChars = sawFrames
      ? String(messages[1] && messages[1].content && messages[1].content[0] && messages[1].content[0].text).length + 800
      : JSON.stringify(messages).length + 800;
    const planned = sawFrames ? chargeVisionYuan(textChars, images.length) : chargeYuan(textChars);
    if (!env.DEEPSEEK_API_KEY || !budgetAllows(state.spent, cap, planned)) {
      state.phase = "idle";
      state.jobId = "";
      state.settledJob = row.id;
      state.last = note(now, {
        look: true,
        opened: true,
        query: payload.query || "",
        dose,
        note: sawFrames ? "画面送回来了，但花费到了上限，这一次没有再往下感受。" : "字读回来了，但花费到了上限，这一次没有再往下感受。",
      });
      await saveState(env, state, now);
      await deleteGlanceFrames(env, row.id);
      await share(env, "我看了一点，这一回没有再往下感受。", now);
      return { settled: true, felt: false, opened: true };
    }
    const raw = await callModel(
      env,
      messages,
      fetchImpl,
      sawFrames
        ? { model: env.DEEPSEEK_VISION_MODEL || "deepseek-flash", maxTokens: 2048, timeoutMs: 60000 }
        : {},
    );
    const spentNow = sawFrames
      ? chargeVisionYuan(textChars + raw.length, images.length)
      : chargeYuan(JSON.stringify(messages).length + raw.length);
    state.spent = Math.round((state.spent + spentNow) * 1000) / 1000;
    state.calls += 1;
    const felt = parseFeeling(raw, card);
    const mind = await loadMind(env, now);
    const drifted = driftHormones(mind, now, tz);
    mind.hormones = nextHormones(drifted, felt.delta);
    mind.hormonesAt = now;
    await saveMind(env, mind, now);
    state.phase = "idle";
    state.jobId = "";
    state.settledJob = row.id;
    state.last = note(now, {
      look: true,
      opened: true,
      query: payload.query || "",
      dose,
      feeling: felt.feeling,
      note: sawFrames ? "她看过视频画面了。" : "她看完了。",
    });
    await saveState(env, state, now);
    await deleteGlanceFrames(env, row.id);
    try {
      await share(env, felt.share || "我看了一会儿。", now);
    } catch (err) {
      console.log("glance share", err && err.message);
    }
    return { settled: true, felt: true, opened: true, sawFrames };
  } catch (err) {
    console.log("glance", err && err.message);
    if (tries >= 1) {
      state.phase = "idle";
      state.jobId = "";
      state.settledJob = row.id;
      state.last = note(now, {
        look: true,
        opened,
        query: payload.query || "",
        dose,
        feelTries: tries + 1,
        note: "内容可能读回来了，但没有感受完。激素没动，也不会每分钟再花一次。",
      });
      await deleteGlanceFrames(env, row.id);
    } else {
      state.phase = "opening";
      state.last = note(now, { ...(state.last || {}), feelTries: tries + 1, look: true, query: payload.query || "" });
    }
    await saveState(env, state, now);
    return { settled: state.settledJob === row.id, felt: false, error: true };
  }
}

async function finishOpening(env, state, now, deps) {
  if (!state.jobId) {
    state.phase = "idle";
    return { skipped: "opening-empty" };
  }
  const job = await env.DB.prepare("SELECT * FROM agent_jobs WHERE id = ?1").bind(state.jobId).first();
  if (!job) {
    state.phase = "idle";
    state.jobId = "";
    state.last = note(now, { look: true, opened: false, note: "她想看，但没有送进电脑的信箱。" });
    return { skipped: "job-missing" };
  }
  if (job.status === "pending" || job.status === "claimed") return { skipped: "opening" };
  if (job.status === "done" || job.status === "failed") {
    let parsed = {};
    try {
      parsed = JSON.parse(job.result || "{}");
    } catch {
      parsed = {};
    }
    const settled = await settleGlance(env, job, parsed, now, deps);
    if (settled && settled.skipped === "already") {
      state.phase = "idle";
      state.jobId = "";
      return { skipped: "already-settled" };
    }
    return { skipped: "settled-late" };
  }
  state.phase = "idle";
  state.jobId = "";
  state.last = note(now, { look: true, opened: false, note: "电脑没有把看到的内容送回来。" });
  return { skipped: "open-failed" };
}

export async function runGlance(env, now = Date.now(), deps = {}) {
  const report = { skipped: "", woke: false, look: false, queued: false };
  if (!env || !env.DB) return { ...report, skipped: "no_db" };
  await ensureSchema(env);
  const rand = deps.random || Math.random;
  const { tz, hormones, mind } = await hormonesNow(env, now);
  const lastChatAt = mind && (mind.lastChatAt || mind.hormonesAt);
  const idleHours = idleHoursSince(lastChatAt, now);
  const state = await loadState(env, now);
  const month = monthKey(now, tz);
  rollMonth(state, month);
  const elapsed = Math.max(0, now - (state.urgeAt || now));
  state.urge = stepUrge(state.urge, hormones, elapsed, rand, { idleHours });
  state.urgeAt = now;

  if (state.phase === "settling" && state.settledJob !== state.jobId) {
    const row = await env.DB.prepare("SELECT updated_at FROM glance WHERE id = 1").first();
    if (row && now - Number(row.updated_at) > 3 * 60 * 1000) {
      state.phase = "opening";
      await saveState(env, state, now);
    }
  }
  if (state.phase === "settling") {
    await saveState(env, state, now);
    return { ...report, skipped: "settling", urge: state.urge };
  }
  if (state.phase === "opening") {
    const step = await finishOpening(env, state, now, deps);
    if (step.skipped === "settled-late") return { ...report, ...step };
    await saveState(env, state, now);
    return { ...report, skipped: step.skipped, urge: state.urge };
  }

  const cap = capYuan(env);
  const canPay = Boolean(env.DEEPSEEK_API_KEY) && budgetAllows(state.spent, cap, MIN_CALL_YUAN);
  if (state.phase === "held") {
    if (!canPay) {
      await saveState(env, state, now);
      return { ...report, skipped: env.DEEPSEEK_API_KEY ? "budget" : "no-key", urge: state.urge };
    }
    state.phase = "idle";
  }

  const online = await bridgeOnline(env, now);
  if (!online) {
    await saveState(env, state, now);
    return { ...report, skipped: "computer-off", urge: state.urge };
  }
  if (!(await bridgeCanGlance(env, now))) {
    await saveState(env, state, now);
    return { ...report, skipped: "bridge-no-glance", urge: state.urge };
  }
  if (now < state.refractoryUntil) {
    await saveState(env, state, now);
    return { ...report, skipped: "refractory", urge: state.urge };
  }
  if (!wakes(state.urge, rand)) {
    await saveState(env, state, now);
    return { ...report, skipped: "accumulating", urge: state.urge };
  }

  if (!env.DEEPSEEK_API_KEY) {
    state.phase = "held";
    state.refractoryUntil = now + refractoryMs(hormones, rand);
    state.last = note(now, { look: null, note: "她醒了，这一次没有打开浏览器。" });
    await saveState(env, state, now);
    return { ...report, skipped: "no-key", woke: true, urge: state.urge };
  }
  const card = await readCard(env);
  const situation = situationText({ local: localLine(now, tz), hormones, last: state.last, idleHours });
  const messages = decisionMessages({ situation, card });
  const planned = chargeYuan(JSON.stringify(messages).length + 800);
  if (!budgetAllows(state.spent, cap, planned)) {
    state.phase = "held";
    state.refractoryUntil = now + refractoryMs(hormones, rand);
    state.last = note(now, { look: null, note: "她有点想动，但花费到了上限，这一次没有去看。" });
    await saveState(env, state, now);
    return { ...report, skipped: "budget", woke: true, urge: state.urge };
  }

  let raw = "";
  try {
    raw = await callModel(env, messages, deps.fetchImpl);
  } catch (err) {
    state.spent = Math.round((state.spent + planned) * 1000) / 1000;
    state.calls += 1;
    state.urge = Math.min(state.urge, 0.2);
    state.refractoryUntil = now + refractoryMs(hormones, rand);
    state.last = note(now, { look: null, note: "她醒了，这一次没有想成，没有打开浏览器。" });
    await saveState(env, state, now);
    console.log("glance", err && err.message);
    return { ...report, skipped: "call-failed", woke: true };
  }
  state.spent = Math.round((state.spent + chargeYuan(JSON.stringify(messages).length + raw.length)) * 1000) / 1000;
  state.calls += 1;
  const choice = parseChoice(raw);
  state.urge = choice.look ? 0.05 : 0.15;
  state.refractoryUntil = now + refractoryMs(hormones, rand);
  if (!choice.look) {
    state.phase = "idle";
    state.last = note(now, { look: false, note: "她醒了，这一次自己决定不看。" });
    await saveState(env, state, now);
    return { ...report, woke: true, look: false, urge: state.urge };
  }

  const dose = sampleDose(hormones, choice.kind, rand);
  const open = await env.DB.prepare("SELECT COUNT(*) AS n FROM agent_jobs WHERE status IN ('pending', 'claimed')").first();
  if (open && Number(open.n) >= 5) {
    state.phase = "idle";
    state.last = note(now, { look: true, query: choice.query, dose, note: "她想看，但电脑上已经排了别的事，这一次没有打开浏览器。" });
    await saveState(env, state, now);
    return { ...report, woke: true, look: true, queued: false, urge: state.urge };
  }
  const id = crypto.randomUUID();
  const watch = watchPlan(dose);
  const task = packGlanceTask({ v: 2, query: choice.query, kind: choice.kind || "", dose, watch, at: now });
  state.phase = "opening";
  state.jobId = id;
  state.last = note(now, {
    look: true,
    query: choice.query,
    kind: choice.kind || "",
    dose,
    note: "她决定去看，正在等他的电脑打开浏览器。",
  });
  await saveState(env, state, now);
  await env.DB.prepare(
    "INSERT INTO agent_jobs (id, task, subdir, status, created_at, updated_at) VALUES (?1, ?2, '', 'pending', ?3, ?3)",
  )
    .bind(id, task, now)
    .run();
  return { ...report, woke: true, look: true, queued: true, jobId: id, dose, urge: state.urge };
}

function yuanText(value) {
  return (Math.round(Number(value) * 1000) / 1000).toFixed(2);
}

export async function glanceView(env, now = Date.now()) {
  if (!env || !env.DB) {
    return { console: true, error: "还没有数据库。", lines: ["还没有数据库，她还接触不到他的电脑。"] };
  }
  await ensureSchema(env);
  const tz = await tzOf(env);
  const state = await loadState(env, now);
  const online = await bridgeOnline(env, now);
  const canGlance = await bridgeCanGlance(env, now);
  const cap = capYuan(env);
  let idleHours = 0;
  let sadNow = false;
  try {
    const mind = await loadMind(env, now);
    idleHours = idleHoursSince(mind.lastChatAt || mind.hormonesAt, now);
    sadNow = lingeringSad(driftHormones(mind, now, tz));
  } catch {
    idleHours = 0;
  }
  const moodLine =
    idleHours >= 1 && sadNow
      ? "上次聊完后心情还沉着。"
      : state.last && state.last.note
        ? state.last.note
        : "她这会儿还没有自己去看。";
  const computerLine = !online
    ? "他的电脑没开着。"
    : canGlance
      ? "他的电脑开着。"
      : "他的电脑开着，但这台桥还不能替她打开浏览器。";
  const lines = [
    `想动的劲：${state.urge.toFixed(2)} / 1。${computerLine}`,
    moodLine,
    `花费：本月 ${yuanText(state.spent)} / ${yuanText(cap)}。`,
  ];
  return {
    console: true,
    medium: "网页是她接触这个世界的介质。看不看、看什么由她自己定。",
    urge: state.urge,
    computer: online ? "online" : "offline",
    phase: state.phase,
    budget: {
      spentYuan: state.spent,
      capYuan: cap,
      calls: state.calls,
      blocked: !budgetAllows(state.spent, cap, MIN_CALL_YUAN),
      basis: CAP_BASIS,
      month: state.month || monthKey(now, tz),
    },
    last: state.last,
    shareChannel: "web-chat",
    shareProvisional: true,
    lines,
  };
}

export async function handleGlance(request, env, url, origin, json) {
  if (url.pathname !== "/api/glance") return null;
  if (!env || !env.DB) return json({ error: "她的操作台还没开通（缺数据库）。", code: "no_db" }, 503, origin);
  if (request.method !== "GET") return json({ error: "这里只告诉她现在的情况，不派任务。" }, 405, origin);
  return json(await glanceView(env, Date.now()), 200, origin);
}
