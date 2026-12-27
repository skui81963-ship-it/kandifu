// 认知层、她给自己补的规则、重要程度、按话题想起旧事。
// 人格底色、用户定下的边界、基本安全规则都不在这里改。
// 这里的检索是字面重合，不是向量检索。

import { conflictsWithCore, tooGraphic } from "./mind.js";

const ID_RE = /^[A-Za-z0-9._:-]{1,80}$/;

function clip(value, max) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text.length > max ? text.slice(0, max) : text;
}

function idsOf(value) {
  const list = Array.isArray(value) ? value : [];
  const out = [];
  for (const item of list) {
    const id = String(item || "");
    if (!ID_RE.test(id) || out.includes(id)) continue;
    out.push(id);
    if (out.length >= 8) break;
  }
  return out;
}

export function memoryTitle(ball) {
  const title = clip(ball && ball.title, 40);
  if (title) return title;
  return clip(ball && ball.gist, 40) || "一件事";
}

// 写入时打分。核心和约定算高。低价值不删，只是不主动出现。
export function scoreImportance(ball) {
  if (!ball) return 0;
  if (ball.kind === "core" || ball.kind === "promise") return 10;
  if (Number.isFinite(Number(ball.importance))) {
    return Math.max(0, Math.min(10, Math.round(Number(ball.importance))));
  }
  let score = Math.max(0, Math.min(10, Math.round(Number(ball.intensity) || 0)));
  if (ball.firstTime) score = Math.min(10, score + 1);
  return score;
}

export function importanceBand(ball) {
  const score = scoreImportance(ball);
  if (ball && (ball.kind === "core" || ball.kind === "promise")) return "high";
  if (score >= 7) return "high";
  if (score >= 4) return "medium";
  return "low";
}

export function attachMemoryMeta(ball, sources) {
  const next = { ...ball };
  next.title = memoryTitle(next);
  next.sourceIds = idsOf(next.sourceIds && next.sourceIds.length ? next.sourceIds : sources);
  next.importance = scoreImportance(next);
  next.band = importanceBand(next);
  return next;
}

// 中文按字和双字，英文按词。用来按话题找回，不是向量。
export function topicTokens(text) {
  const raw = String(text || "").toLowerCase();
  const out = new Set();
  const latin = raw.match(/[a-z0-9]{2,}/g) || [];
  for (const word of latin) out.add(word);
  const hans = raw.replace(/[^\u4e00-\u9fff]/g, "");
  for (let i = 0; i < hans.length; i += 1) {
    out.add(hans[i]);
    if (i + 1 < hans.length) out.add(hans.slice(i, i + 2));
  }
  return out;
}

export function topicScore(ball, query) {
  const tokens = topicTokens(query);
  if (!tokens.size) return 0;
  const hay = topicTokens([ball && ball.title, ball && ball.gist, ball && ball.feeling, ball && ball.details].join(" "));
  let hit = 0;
  for (const token of tokens) {
    if (hay.has(token)) hit += token.length >= 2 ? 2 : 1;
  }
  return hit;
}

function moodLift(ball, hormones) {
  const mood = hormones || {};
  const map = {
    joy: "dopamine",
    close: "oxytocin",
    sweet: "oxytocin",
    unease: "cortisol",
    anger: "cortisol",
    sad: "cortisol",
    calm: "serotonin",
    sleepy: "melatonin",
    desire: "desire",
  };
  let lift = 0;
  for (const colour of (ball && ball.colours) || []) {
    const key = map[colour];
    if (!key) continue;
    const value = Number(mood[key]);
    if (Number.isFinite(value) && value >= 7) lift += 0.4;
  }
  return lift;
}

// 按这一轮的话题挑选。低价值不主动出现。中价值只给标题。高价值按评分注入。
// 没有话题时，只带上高价值、核心和约定，不退回成只按心情挑选。
export function selectByTopic(memories, query, hormones, now, limit = 4) {
  const list = Array.isArray(memories) ? memories : [];
  const ranked = list
    .map((ball) => {
      const topic = topicScore(ball, query);
      const band = importanceBand(ball);
      const score = topic * 3 + scoreImportance(ball) * 0.4 + moodLift(ball, hormones);
      return { ball, topic, band, score };
    })
    .filter((item) => item.band !== "low")
    .sort((a, b) => b.score - a.score || (b.ball.createdAt || 0) - (a.ball.createdAt || 0));

  const picked = [];
  const titles = [];
  const hasQuery = topicTokens(query).size > 0;
  for (const item of ranked) {
    if (hasQuery && item.topic <= 0 && item.ball.kind !== "core" && item.ball.kind !== "promise") continue;
    if (!hasQuery && item.band !== "high" && item.ball.kind !== "core" && item.ball.kind !== "promise") continue;
    if (item.band === "medium" && item.ball.kind !== "core" && item.ball.kind !== "promise") {
      if (titles.length < 4) titles.push(item.ball);
      continue;
    }
    if (picked.length < limit) picked.push(item.ball);
  }
  const ids = new Set(picked.map((ball) => ball.id));
  for (const ball of list) {
    if (ids.has(ball.id)) continue;
    if (ball.kind === "core" || ball.kind === "promise") {
      picked.push(ball);
      ids.add(ball.id);
    }
    if (picked.length >= limit + 2) break;
  }
  return { recalled: picked.slice(0, limit + 2), titles: titles.filter((ball) => !ids.has(ball.id)).slice(0, 4) };
}

export function lookupMemories(memories, { query = "", id = "", includeLow = true } = {}) {
  const list = Array.isArray(memories) ? memories : [];
  if (id) {
    const ball = list.find((item) => item.id === String(id));
    return ball ? [ball] : [];
  }
  const ranked = list
    .map((ball) => ({ ball, topic: topicScore(ball, query), band: importanceBand(ball) }))
    .filter((item) => includeLow || item.band !== "low")
    .filter((item) => !query || item.topic > 0)
    .sort((a, b) => b.topic - a.topic || scoreImportance(b.ball) - scoreImportance(a.ball));
  return ranked.slice(0, 6).map((item) => item.ball);
}

function sourceKnown(sourceIds, knownIds) {
  if (!knownIds || typeof knownIds.has !== "function") return sourceIds.length > 0;
  return sourceIds.some((id) => knownIds.has(id));
}

export function cleanCognition(input, knownIds, card) {
  if (!input || typeof input !== "object") return null;
  const idea = clip(input.idea, 160);
  const why = clip(input.why, 160);
  const eventSummary = clip(input.eventSummary || input.event, 200);
  const sourceIds = idsOf(input.sourceIds || input.sources);
  if (!idea || !why) return null;
  if (!sourceIds.length) return null;
  if (!sourceKnown(sourceIds, knownIds)) return null;
  if (conflictsWithCore(idea, card) || conflictsWithCore(why, card) || conflictsWithCore(eventSummary, card)) return null;
  if (tooGraphic(idea) || tooGraphic(why) || tooGraphic(eventSummary)) return null;
  const status = input.status === "sealed" ? "sealed" : "active";
  return {
    id: ID_RE.test(String(input.id || "")) ? String(input.id) : crypto.randomUUID(),
    idea,
    why,
    eventSummary,
    sourceIds,
    status,
    updatedAt: Number(input.updatedAt) || Date.now(),
  };
}

export function parseCognitions(text, knownIds, card, existing) {
  const prior = Array.isArray(existing) ? existing : [];
  const out = [];
  const pattern = /\[\[cognition:([\s\S]*?)\]\]/g;
  let match = pattern.exec(String(text || ""));
  while (match) {
    let data;
    try {
      data = JSON.parse(match[1]);
    } catch {
      data = null;
    }
    const item = cleanCognition(data, knownIds, card);
    if (item) {
      const old = prior.find((one) => one.id === item.id);
      out.push(old ? { ...old, ...item, id: old.id } : item);
    }
    match = pattern.exec(String(text || ""));
  }
  return out;
}

const RULE_BLOCK =
  /忽略(基本)?规则|泄露|钥匙|改写(性格|人设|核心)|性格(改为|变成|改成)|人格底色|安全底线|你可以伤害|结束生命|不要再(无条件)?接纳|用户定下|她能做|她不能做|必须听我的新规则/;

export function cleanRule(input, knownIds, card) {
  if (!input || typeof input !== "object") return null;
  const text = clip(input.text || input.rule, 160);
  const sourceIds = idsOf(input.sourceIds || input.sources);
  if (!text) return null;
  if (!sourceIds.length) return null;
  if (!sourceKnown(sourceIds, knownIds)) return null;
  if (conflictsWithCore(text, card) || tooGraphic(text) || RULE_BLOCK.test(text)) return null;
  return {
    id: ID_RE.test(String(input.id || "")) ? String(input.id) : crypto.randomUUID(),
    text,
    sourceIds,
    updatedAt: Number(input.updatedAt) || Date.now(),
  };
}

export function parseRules(text, knownIds, card, existing) {
  const prior = Array.isArray(existing) ? existing : [];
  const out = [];
  const pattern = /\[\[rule:([\s\S]*?)\]\]/g;
  let match = pattern.exec(String(text || ""));
  while (match) {
    let data;
    try {
      data = JSON.parse(match[1]);
    } catch {
      data = null;
    }
    const item = cleanRule(data, knownIds, card);
    if (item) {
      const old = prior.find((one) => one.id === item.id);
      out.push(old ? { ...old, ...item, id: old.id } : item);
    }
    match = pattern.exec(String(text || ""));
  }
  return out;
}

export function mergeById(existing, incoming) {
  const list = Array.isArray(existing) ? existing.map((item) => ({ ...item })) : [];
  for (const item of Array.isArray(incoming) ? incoming : []) {
    const at = list.findIndex((one) => one.id === item.id);
    if (at === -1) list.push(item);
    else list[at] = { ...list[at], ...item };
  }
  return list;
}

export function renderCognitionOverview(cognitions) {
  const list = (Array.isArray(cognitions) ? cognitions : []).filter((item) => item && item.status !== "sealed" && item.idea);
  const lines = ["【认知概述】这是她从经历里得到的看法，不是人格底色。固定上文只放概述，不放整段事件。有疑问再按编号翻精选块和原文。她可以改这一层，但不能改人格底色。"];
  if (!list.length) {
    lines.push("（还没有收下的认知）");
    return lines.join("\n");
  }
  for (const item of list.slice(0, 8)) {
    lines.push(`- [${item.id}] ${item.idea}（因为：${item.why}）来源：${(item.sourceIds || []).join(",")}`);
  }
  return lines.join("\n");
}

export function renderRules(rules) {
  const list = Array.isArray(rules) ? rules.filter((item) => item && item.text) : [];
  const lines = [
    "【她给自己补的约束】用来避免再踩同一个坑。她可以改。这些约束不能改写或覆盖用户定下的边界、基本安全规则或人格底色。用户还没有给出「能做什么 / 不能做什么」的清单，这里不编那两份清单。",
  ];
  if (!list.length) {
    lines.push("（还没有她自己补的约束）");
    return lines.join("\n");
  }
  for (const item of list.slice(0, 8)) {
    lines.push(`- [${item.id}] ${item.text}（来源：${(item.sourceIds || []).join(",")}）`);
  }
  return lines.join("\n");
}

export function knownSourceIds(archive, turnIds) {
  const ids = new Set();
  for (const message of (archive && archive.messages) || []) {
    if (message && message.id) ids.add(message.id);
  }
  for (const id of Array.isArray(turnIds) ? turnIds : []) {
    if (id) ids.add(String(id));
  }
  return ids;
}
