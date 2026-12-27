// 记忆球和心情的存放、每晚一次的整理、做梦前的存档。
// 核心人设卡不写在这里。整理结果如果要改性格，直接丢掉。

import { getPersona, getPrefs } from "./store.js";
import { openJson, sealJson } from "./secure.js";
import { localParts } from "./schedule.js";
import { appendArchive, excerptForIds, readArchive, readOriginals } from "./archive.js";
import {
  attachMemoryMeta,
  cleanCognition,
  cleanRule,
  knownSourceIds,
  lookupMemories,
  mergeById,
  parseCognitions,
  parseRules,
  renderCognitionOverview,
  renderRules,
  selectByTopic,
} from "./layers.js";
import {
  applyDream,
  applyHormoneDelta,
  detailsFaded,
  dreamMessages,
  dreamView,
  driftHormones,
  freshMind,
  parseBalls,
  parseDream,
  parseHormoneDelta,
  pruneMemories,
  renderMindPrompt,
} from "./mind.js";

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS mind (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    blob TEXT NOT NULL,
    dream_date TEXT,
    updated_at INTEGER NOT NULL
  )`,
];

const ready = new WeakSet();
const SAVE_PREFIX = "mind/savepoints/";
const SAVE_KEEP = 7;
export const DREAM_HOUR = 3;

export async function ensureMindSchema(env) {
  if (!env || !env.DB || ready.has(env.DB)) return;
  await env.DB.batch(SCHEMA.map((sql) => env.DB.prepare(sql)));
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

async function encodeMind(mind, secret) {
  if (secret) return sealJson(mind, secret);
  return "plain." + JSON.stringify(mind);
}

async function decodeMind(blob, secret) {
  const text = String(blob || "");
  if (text.startsWith("plain.")) return JSON.parse(text.slice(6));
  return openJson(text, secret);
}

export async function loadMind(env, now = Date.now()) {
  await ensureMindSchema(env);
  const row = await env.DB.prepare("SELECT blob, dream_date FROM mind WHERE id = 1").first();
  if (!row) return freshMind(now, await tzOf(env));
  try {
    const data = await decodeMind(row.blob, env.PERSONA_KEY);
    if (row.dream_date) data.dreamDate = row.dream_date;
    if (!data.hormones) return freshMind(now, await tzOf(env));
    if (!Array.isArray(data.memories)) data.memories = [];
    if (!Array.isArray(data.cognitions)) data.cognitions = [];
    if (!Array.isArray(data.rules)) data.rules = [];
    return data;
  } catch {
    return freshMind(now, await tzOf(env));
  }
}

export async function saveMind(env, mind, now) {
  await ensureMindSchema(env);
  const blob = await encodeMind(mind, env.PERSONA_KEY);
  await env.DB.prepare(
    `INSERT INTO mind (id, blob, dream_date, updated_at) VALUES (1, ?1, ?2, ?3)
     ON CONFLICT(id) DO UPDATE SET blob = ?1, dream_date = ?2, updated_at = ?3`,
  )
    .bind(blob, mind.dreamDate || null, now)
    .run();
}

export async function prepareMindContext(env, now, query = "") {
  const tz = env && env.DB ? await tzOf(env) : "Asia/Shanghai";
  if (!env || !env.DB) {
    const blank = freshMind(now, tz);
    return {
      block: renderMindPrompt({
        hormones: blank.hormones,
        impression: "",
        recalled: [],
        titles: [],
        firstDay: true,
        now,
        cognitions: renderCognitionOverview([]),
        rules: renderRules([]),
      }),
      recallIds: [],
    };
  }
  const mind = await loadMind(env, now);
  const pruned = pruneMemories(mind.memories, now);
  if (pruned.length !== mind.memories.length) {
    mind.memories = pruned;
    await saveMind(env, mind, now);
  }
  const hormones = driftHormones(mind, now, tz);
  const picked = selectByTopic(mind.memories, query, hormones, now);
  const firstDay = mind.firstDay !== false && mind.memories.length === 0;
  return {
    block: renderMindPrompt({
      hormones,
      impression: mind.impression || "",
      recalled: picked.recalled,
      titles: picked.titles,
      firstDay,
      now,
      cognitions: renderCognitionOverview(mind.cognitions),
      rules: renderRules(mind.rules),
    }),
    recallIds: picked.recalled.map((ball) => ball.id),
  };
}

export async function commitChatTurn(env, raw, recallIds, now, turn = {}) {
  if (!env || !env.DB) return;
  const text = String(raw || "");
  if (!text.trim()) return;
  const tz = await tzOf(env);
  const mind = await loadMind(env, now);
  let hormones = driftHormones(mind, now, tz);
  const delta = parseHormoneDelta(text);
  if (delta) hormones = applyHormoneDelta(hormones, delta);
  const turnMessages = Array.isArray(turn.messages) ? turn.messages : [];
  if (turnMessages.length) {
    try {
      await appendArchive(env, turnMessages);
    } catch (err) {
      console.log("archive", err && err.message);
    }
  }
  const archive = await readArchive(env);
  const known = knownSourceIds(archive, turn.sourceIds || turnMessages.map((item) => item.id));
  const made = parseBalls(text, now, mind.memories).map((ball) => attachMemoryMeta(ball, turn.sourceIds || []));
  const seen = new Set(recallIds || []);
  for (const ball of mind.memories) {
    if (!seen.has(ball.id)) continue;
    ball.recallCount = (Number(ball.recallCount) || 0) + 1;
    ball.lastRecalledAt = now;
  }
  mind.memories = pruneMemories(mind.memories.concat(made), now);
  let card = turn.card || null;
  if (!card) {
    try {
      const persona = await getPersona(env);
      card = persona && persona.card;
    } catch {
      card = null;
    }
  }
  mind.cognitions = mergeById(mind.cognitions, parseCognitions(text, known, card, mind.cognitions));
  mind.rules = mergeById(mind.rules, parseRules(text, known, card, mind.rules));
  mind.hormones = hormones;
  mind.hormonesAt = now;
  mind.lastChatAt = now;
  mind.firstDay = false;
  await saveMind(env, mind, now);
}

export async function lookupForTurn(env, { query = "", id = "", sourceIds = [] } = {}) {
  const mind = env && env.DB ? await loadMind(env, Date.now()) : freshMind(Date.now());
  const archive = await readArchive(env);
  if (Array.isArray(sourceIds) && sourceIds.length) {
    return JSON.stringify({ originals: readOriginals(archive, sourceIds, 8), note: "原文只读。整理过程不能改这些句子。" });
  }
  const found = lookupMemories(mind.memories, { query, id, includeLow: true });
  return JSON.stringify({
    memories: found.map((ball) => ({
      id: ball.id,
      title: ball.title || ball.gist,
      gist: ball.gist,
      feeling: ball.feeling,
      details: ball.details,
      sourceIds: ball.sourceIds || [],
      importance: ball.importance,
      kind: ball.kind,
      excerpt: excerptForIds(archive, ball.sourceIds || []),
    })),
    note: "这是主动翻出来的。低价值记忆平时不主动出现。",
  });
}

export async function noteRecall(env, recallIds, now) {
  if (!env || !env.DB || !recallIds || !recallIds.length) return;
  const mind = await loadMind(env, now);
  const seen = new Set(recallIds);
  let changed = false;
  for (const ball of mind.memories) {
    if (!seen.has(ball.id)) continue;
    ball.recallCount = (Number(ball.recallCount) || 0) + 1;
    ball.lastRecalledAt = now;
    changed = true;
  }
  if (changed) await saveMind(env, mind, now);
}

function snapshotOf(mind, now, tz) {
  return {
    version: 1,
    savedAt: now,
    hormones: driftHormones(mind, now, tz),
    impression: mind.impression || "",
    memories: mind.memories || [],
    cognitions: mind.cognitions || [],
    rules: mind.rules || [],
  };
}

async function listSaveKeys(env) {
  const keys = [];
  let cursor;
  do {
    const page = await env.FILES.list(cursor ? { prefix: SAVE_PREFIX, cursor } : { prefix: SAVE_PREFIX });
    for (const obj of page.objects || []) keys.push(obj.key);
    cursor = page.truncated ? page.cursor : "";
  } while (cursor);
  keys.sort();
  return keys;
}

export async function writeSavePoint(env, mind, date, now) {
  if (!env || !env.FILES) return { ok: false, reason: "no_r2" };
  if (!env.PERSONA_KEY) return { ok: false, reason: "no_persona_key" };
  const tz = await tzOf(env);
  const sealed = await sealJson(snapshotOf(mind, now, tz), env.PERSONA_KEY);
  await env.FILES.put(SAVE_PREFIX + date + ".json", sealed);
  try {
    const keys = await listSaveKeys(env);
    const extra = keys.slice(0, Math.max(0, keys.length - SAVE_KEEP));
    if (extra.length && env.FILES.delete) await env.FILES.delete(extra);
    return { ok: true, kept: Math.min(keys.length, SAVE_KEEP), deleted: extra.length };
  } catch {
    return { ok: true, kept: null };
  }
}

export async function listSaveDates(env) {
  if (!env || !env.FILES) return [];
  try {
    const keys = await listSaveKeys(env);
    return keys
      .map((key) => {
        const match = /^mind\/savepoints\/(\d{4}-\d{2}-\d{2})\.json$/.exec(key);
        return match ? match[1] : "";
      })
      .filter(Boolean)
      .reverse();
  } catch {
    return [];
  }
}

export async function restoreSavePoint(env, date, now) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || ""))) return null;
  if (!env || !env.FILES || !env.PERSONA_KEY) return null;
  const obj = await env.FILES.get(SAVE_PREFIX + date + ".json");
  if (!obj) return null;
  const text = await new Response(obj.body).text();
  const data = await openJson(text, env.PERSONA_KEY);
  const mind = await loadMind(env, now);
  mind.hormones = data.hormones || mind.hormones;
  mind.hormonesAt = now;
  mind.impression = typeof data.impression === "string" ? data.impression : "";
  mind.memories = Array.isArray(data.memories) ? data.memories : [];
  if (Array.isArray(data.cognitions)) mind.cognitions = data.cognitions;
  if (Array.isArray(data.rules)) mind.rules = data.rules;
  await saveMind(env, mind, now);
  return viewFrom(mind, now, await listSaveDates(env), await tzOf(env));
}

function viewFrom(mind, now, saves, tz) {
  return {
    hormones: driftHormones(mind, now, tz),
    impression: mind.impression || "",
    firstDay: mind.firstDay !== false && (!mind.memories || mind.memories.length === 0),
    dream: {
      date: mind.dreamDate || "",
      status: mind.dreamStatus || "",
      note: mind.dreamNote || "",
    },
    memories: (mind.memories || []).map((ball) => ({
      id: ball.id,
      gist: ball.gist,
      feeling: ball.feeling,
      details: ball.details,
      colours: ball.colours || [],
      intensity: ball.intensity,
      firstTime: ball.firstTime === true,
      recallCount: ball.recallCount || 0,
      lastRecalledAt: ball.lastRecalledAt || null,
      createdAt: ball.createdAt,
      order: ball.order || 0,
      kind: ball.kind || "ordinary",
      intimate: ball.intimate === true,
      title: ball.title || "",
      sourceIds: ball.sourceIds || [],
      importance: ball.importance,
      faded: detailsFaded(ball, now),
    })),
    saves: saves || [],
  };
}

export async function viewMind(env, now) {
  const mind = await loadMind(env, now);
  const pruned = pruneMemories(mind.memories, now);
  if (pruned.length !== mind.memories.length) {
    mind.memories = pruned;
    await saveMind(env, mind, now);
  }
  const view = viewFrom(mind, now, await listSaveDates(env), await tzOf(env));
  view.cognitions = (mind.cognitions || []).map((item) => ({
    id: item.id,
    idea: item.idea,
    why: item.why,
    sourceIds: item.sourceIds || [],
    status: item.status || "active",
  }));
  view.rules = (mind.rules || []).map((item) => ({ id: item.id, text: item.text, sourceIds: item.sourceIds || [] }));
  return view;
}

async function claimTonight(env, date, now) {
  await ensureMindSchema(env);
  const row = await env.DB.prepare("SELECT id, dream_date FROM mind WHERE id = 1").first();
  if (!row) {
    const mind = freshMind(now, await tzOf(env));
    mind.dreamDate = date;
    mind.dreamStatus = "claimed";
    await saveMind(env, mind, now);
    return true;
  }
  const res = await env.DB.prepare(
    "UPDATE mind SET dream_date = ?1, updated_at = ?2 WHERE id = 1 AND (dream_date IS NULL OR dream_date <> ?1)",
  )
    .bind(date, now)
    .run();
  return Boolean(res && res.meta && res.meta.changes === 1);
}

async function callDeepSeek(env, messages) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    const res = await fetch("https://api.deepseek.com/chat/completions", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + env.DEEPSEEK_API_KEY,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: env.DEEPSEEK_MODEL || "deepseek-v4-pro",
        temperature: 0.4,
        max_tokens: 900,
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

function memoriesForDream(memories, now) {
  const list = Array.isArray(memories) ? memories : [];
  const recent = list.filter((ball) => now - (ball.createdAt || 0) < 24 * 60 * 60 * 1000);
  const older = list.filter((ball) => now - (ball.createdAt || 0) >= 24 * 60 * 60 * 1000).slice(-10);
  const seen = new Set();
  const chosen = [];
  for (const ball of recent.concat(older)) {
    if (!ball || seen.has(ball.id)) continue;
    seen.add(ball.id);
    chosen.push(dreamView(ball));
    if (chosen.length >= 40) break;
  }
  return chosen;
}

// 每晚当地时间 3 点那一小时里跑一次。没有 DeepSeek 钥匙就记一笔跳过，不调用，也不打断别的定时任务。
export async function runNightlyDream(env, now) {
  const report = { ran: false, call: false, skipped: "", saved: null };
  if (!env || !env.DB) return { ...report, skipped: "no_db" };
  const tz = await tzOf(env);
  const parts = localParts(now, tz);
  if (parts.hh !== DREAM_HOUR) return { ...report, skipped: "not_night" };
  const date = parts.date;
  const current = await loadMind(env, now);
  if (current.dreamDate === date) return { ...report, skipped: "already" };
  const claimed = await claimTonight(env, date, now);
  if (!claimed) return { ...report, skipped: "already" };
  const mind = await loadMind(env, now);
  try {
    report.saved = await writeSavePoint(env, mind, date, now);
  } catch (err) {
    report.saved = { ok: false, reason: "save_failed" };
    console.log("savepoint", err && err.message);
  }
  if (!env.DEEPSEEK_API_KEY) {
    mind.dreamDate = date;
    mind.dreamStatus = "skipped";
    mind.dreamNote = "没有配置 DEEPSEEK_API_KEY，今晚没有做梦。";
    await saveMind(env, mind, now);
    return { ...report, skipped: "deepseek_not_configured" };
  }
  let card = null;
  try {
    const persona = await getPersona(env);
    card = persona && persona.card;
  } catch {
    card = null;
  }
  const archive = await readArchive(env);
  const dreamMemories = memoriesForDream(mind.memories, now);
  const sourceLines = [];
  for (const ball of dreamMemories) {
    const excerpt = excerptForIds(archive, ball.sourceIds || []);
    if (excerpt) sourceLines.push((ball.id || "") + "\n" + excerpt);
  }
  const messages = dreamMessages({
    card,
    impression: mind.impression || "",
    hormones: driftHormones(mind, now, tz),
    memories: dreamMemories,
    sources: sourceLines.join("\n\n"),
    cognitions: mind.cognitions || [],
    rules: mind.rules || [],
  });
  report.call = true;
  let raw = "";
  try {
    raw = await callDeepSeek(env, messages);
  } catch (err) {
    mind.dreamDate = date;
    mind.dreamStatus = "failed";
    mind.dreamNote = "做梦没有完成。";
    await saveMind(env, mind, now);
    console.log("dream", err && err.message);
    return { ...report, skipped: "failed" };
  }
  const proposed = parseDream(raw);
  const applied = applyDream(mind, proposed, card);
  const known = knownSourceIds(archive, []);
  const nextCognitions = [];
  for (const item of proposed.cognitions || []) {
    const cleaned = cleanCognition(item, known, card);
    if (cleaned) nextCognitions.push(cleaned);
  }
  const nextRules = [];
  for (const item of proposed.rules || []) {
    const cleaned = cleanRule(item, known, card);
    if (cleaned) nextRules.push(cleaned);
  }
  if (nextCognitions.length) applied.cognitions = mergeById(applied.cognitions, nextCognitions);
  if (nextRules.length) applied.rules = mergeById(applied.rules, nextRules);
  applied.dreamDate = date;
  applied.dreamStatus = "ok";
  applied.dreamNote = applied.impressionKept === false ? "有一条改动和核心人设冲突，已经丢掉。" : "夜里整理过了。";
  applied.memories = pruneMemories(applied.memories, now);
  await saveMind(env, applied, now);
  return { ...report, ran: true, skipped: "" };
}

export async function handleMind(request, env, url, origin, json) {
  if (url.pathname !== "/api/mind" && url.pathname !== "/api/mind/restore") return null;
  if (!env || !env.DB) return json({ error: "记忆还没开通（缺数据库）。", code: "no_db" }, 503, origin);
  const now = Date.now();
  if (request.method === "GET" && url.pathname === "/api/mind") {
    return json(await viewMind(env, now), 200, origin);
  }
  if (request.method === "POST" && url.pathname === "/api/mind/restore") {
    if (!env.FILES || !env.PERSONA_KEY) {
      return json({ error: "存档还没开通。", code: "no_save" }, 503, origin);
    }
    let data = {};
    try {
      data = await request.json();
    } catch {
      data = {};
    }
    const restored = await restoreSavePoint(env, data && data.date, now);
    if (!restored) return json({ error: "没有这一天的存档。" }, 404, origin);
    return json(restored, 200, origin);
  }
  return json({ error: "没有这个地址。" }, 404, origin);
}

