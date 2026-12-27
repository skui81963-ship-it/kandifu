// 聊天记录的私有副本：手机和电脑共用同一份。
// 整包用 PERSONA_KEY 做 AES-GCM 加密（和云端人设、专注记录同一把钥匙、同一种做法），
// 密文放在已有的 R2（FILES）里。完整聊天带缩略图时装不进 D1 的单行上限，所以不进 D1。
// 口令检查在入口里，和别的 /api/* 一样。这里不写聊天原文，也不打日志。

import { sealJson, openJson } from "./secure.js";
import { appendArchive } from "./archive.js";

export const CHAT_LOG_KEY = "chat/log.v1";
export const MESSAGE_LIMIT = 200;
export const MAX_BODY = 2500000;
const TOMBSTONE_KEEP = 90 * 24 * 3600 * 1000;
const MAX_TOMBS = 800;
const MAX_THUMB = 80000;
const MAX_CONTENT = 20000;
const MAX_AGENT_JSON = 12000;
const ID_RE = /^[A-Za-z0-9._:-]{1,80}$/;
const WRITE_TRIES = 6;

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function clip(value, max) {
  const text = String(value || "");
  return text.length > max ? text.slice(0, max) : text;
}

function idOf(value) {
  const text = String(value || "");
  return ID_RE.test(text) ? text : "";
}

function dateOf(value) {
  const text = String(value || "");
  return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : "";
}

function laterDate(a, b) {
  if (!a) return b || "";
  if (!b) return a;
  return a >= b ? a : b;
}

export function emptyLog() {
  return { messages: [], tombs: [], clearedAt: 0, lastGreetingDate: "", rev: 0 };
}

function cleanSources(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const item of list) {
    if (out.length >= 8) break;
    const url = String(item || "");
    if (/^https?:\/\//.test(url) && url.length <= 500) out.push(url);
  }
  return out;
}

function cleanLabels(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const out = {};
  let n = 0;
  for (const [key, label] of Object.entries(value)) {
    if (n >= 8) break;
    if (!/^https?:\/\//.test(key) || key.length > 500) continue;
    const text = clip(label, 80).trim();
    if (!text) continue;
    out[key] = text;
    n += 1;
  }
  return n ? out : undefined;
}

function cleanAgent(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  try {
    const raw = JSON.stringify(value);
    if (!raw || raw.length > MAX_AGENT_JSON) return undefined;
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function cleanThumb(value) {
  const text = String(value || "");
  if (!text.startsWith("data:image/") || text.length > MAX_THUMB) return "";
  return text;
}

// 撤回只对用户自己的话生效。原文、缩略图都丢掉，只留下「已撤回」这个记号。
export function wipeRetracted(message) {
  if (!message || typeof message !== "object") return message;
  if (message.role !== "user") {
    if (message.retracted) delete message.retracted;
    return message;
  }
  message.retracted = true;
  message.content = "";
  message.sources = [];
  delete message.thumb;
  delete message.hasImage;
  delete message.sourceLabels;
  delete message.agent;
  delete message.via;
  delete message.viaModel;
  delete message.workoutLogged;
  delete message.reminderId;
  delete message.undone;
  return message;
}

function isRetractedUser(message) {
  return Boolean(message && message.role === "user" && message.retracted === true);
}

export function cleanMessage(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  if (input.pending) return null;
  const id = idOf(input.id);
  const role = input.role === "user" || input.role === "assistant" ? input.role : "";
  if (!id || !role) return null;
  const createdAt = num(input.createdAt) || num(input.updatedAt);
  if (!createdAt) return null;
  const retracted = input.retracted === true && role === "user";
  const content = retracted ? "" : clip(input.content, MAX_CONTENT);
  const kind = typeof input.kind === "string" ? clip(input.kind, 40) : "";
  const hasImage = !retracted && input.hasImage === true;
  if (!retracted && !content.trim() && !hasImage && kind !== "agent") return null;
  const message = {
    id,
    role,
    content,
    createdAt,
    updatedAt: num(input.updatedAt) || createdAt,
    sources: retracted ? [] : cleanSources(input.sources),
  };
  if (kind) message.kind = kind;
  if (retracted) {
    message.retracted = true;
    return message;
  }
  if (hasImage) message.hasImage = true;
  const thumb = cleanThumb(input.thumb);
  if (thumb) message.thumb = thumb;
  if (input.via === "Grok" || input.via === "Gemini") message.via = input.via;
  if (typeof input.viaModel === "string" && input.viaModel) message.viaModel = clip(input.viaModel, 80);
  const labels = cleanLabels(input.sourceLabels);
  if (labels) message.sourceLabels = labels;
  if (input.workoutLogged === true) message.workoutLogged = true;
  if (typeof input.reminderId === "string" && input.reminderId) message.reminderId = clip(input.reminderId, 80);
  if (input.undone === true) message.undone = true;
  const agent = cleanAgent(input.agent);
  if (agent) message.agent = agent;
  return message;
}

function cleanTomb(input) {
  if (!input || typeof input !== "object") return null;
  const id = idOf(input.id);
  const updatedAt = num(input.updatedAt);
  if (!id || !updatedAt) return null;
  return { id, updatedAt };
}

function stamp(message) {
  return num(message && message.updatedAt) || num(message && message.createdAt);
}

function preferMessage(a, b) {
  if (!a) return b;
  if (!b) return a;
  // 一边已经撤回：另一边就算拿着旧原文、或时间戳更晚，也不能把原文送回来。
  if (isRetractedUser(a) || isRetractedUser(b)) {
    const createdAt = Math.min(num(a.createdAt) || stamp(a), num(b.createdAt) || stamp(b));
    const updatedAt = Math.max(stamp(a), stamp(b));
    const kept = {
      id: a.id || b.id,
      role: "user",
      content: "",
      createdAt,
      updatedAt,
      sources: [],
      retracted: true,
    };
    const kind = (isRetractedUser(a) && a.kind) || (isRetractedUser(b) && b.kind) || a.kind || b.kind;
    if (kind) kept.kind = kind;
    return kept;
  }
  let winner = b;
  if (stamp(b) !== stamp(a)) winner = stamp(b) > stamp(a) ? b : a;
  else {
    const aLen = String(a.content || "").length;
    const bLen = String(b.content || "").length;
    if (bLen !== aLen) winner = bLen > aLen ? b : a;
    else if (Boolean(b.thumb) !== Boolean(a.thumb)) winner = b.thumb ? b : a;
  }
  // 同一条消息的发出时间取更早的，免得另一台设备后打开时把问候挤到后面。
  const createdAt = Math.min(num(a.createdAt) || stamp(a), num(b.createdAt) || stamp(b));
  return createdAt && createdAt !== winner.createdAt ? { ...winner, createdAt } : winner;
}

export function cleanLog(input) {
  const src = input && typeof input === "object" ? input : {};
  const byId = new Map();
  for (const raw of Array.isArray(src.messages) ? src.messages : []) {
    const message = cleanMessage(raw);
    if (!message) continue;
    byId.set(message.id, preferMessage(byId.get(message.id), message));
  }
  const tombs = new Map();
  for (const raw of Array.isArray(src.tombs) ? src.tombs : []) {
    const tomb = cleanTomb(raw);
    if (!tomb) continue;
    const old = tombs.get(tomb.id);
    if (!old || tomb.updatedAt >= old.updatedAt) tombs.set(tomb.id, tomb);
  }
  return {
    messages: [...byId.values()],
    tombs: [...tombs.values()],
    clearedAt: num(src.clearedAt),
    lastGreetingDate: dateOf(src.lastGreetingDate),
    rev: Math.max(0, Math.round(num(src.rev))),
  };
}

function visibleAfterClear(message, clearedAt) {
  if (!clearedAt) return true;
  // 清空当毫秒里新写的问候也要留下；旧消息靠墓碑挡住。
  return stamp(message) >= clearedAt || num(message.createdAt) >= clearedAt;
}

export function mergeLogs(aInput, bInput, now = Date.now()) {
  const a = cleanLog(aInput);
  const b = cleanLog(bInput);
  const clearedAt = Math.max(a.clearedAt, b.clearedAt);
  const tombs = new Map();
  for (const tomb of [...a.tombs, ...b.tombs]) {
    const old = tombs.get(tomb.id);
    if (!old || tomb.updatedAt >= old.updatedAt) tombs.set(tomb.id, tomb);
  }
  const byId = new Map();
  for (const message of [...a.messages, ...b.messages]) {
    byId.set(message.id, preferMessage(byId.get(message.id), message));
  }
  const keptTombs = [];
  for (const tomb of tombs.values()) {
    if (now - tomb.updatedAt >= TOMBSTONE_KEEP) continue;
    const message = byId.get(tomb.id);
    if (message && stamp(message) > tomb.updatedAt) {
      byId.delete(tomb.id);
      byId.set(tomb.id, message);
      continue;
    }
    byId.delete(tomb.id);
    keptTombs.push(tomb);
  }
  let messages = [...byId.values()]
    .filter((message) => visibleAfterClear(message, clearedAt))
    .sort((x, y) => x.createdAt - y.createdAt || x.id.localeCompare(y.id));
  const keptAll = messages;
  if (messages.length > MESSAGE_LIMIT) messages = messages.slice(-MESSAGE_LIMIT);
  keptTombs.sort((x, y) => x.updatedAt - y.updatedAt);
  return {
    messages,
    archiveMessages: keptAll,
    tombs: keptTombs.slice(-MAX_TOMBS),
    clearedAt,
    lastGreetingDate: laterDate(a.lastGreetingDate, b.lastGreetingDate),
    rev: Math.max(a.rev, b.rev) + 1,
  };
}

function publicLog(log) {
  return {
    messages: log.messages,
    tombs: log.tombs,
    clearedAt: log.clearedAt,
    lastGreetingDate: log.lastGreetingDate,
    rev: log.rev,
  };
}

async function readStored(env) {
  const obj = await env.FILES.get(CHAT_LOG_KEY);
  if (!obj) return { log: emptyLog(), etag: "" };
  try {
    const blob = await new Response(obj.body).text();
    const data = await openJson(blob, env.PERSONA_KEY);
    return { log: cleanLog(data), etag: obj.etag || "" };
  } catch {
    const err = new Error("chat_log_unreadable");
    err.etag = obj.etag || "";
    throw err;
  }
}

export async function readLog(env) {
  const stored = await readStored(env);
  return stored.log;
}

async function writeLog(env, log, etag) {
  const blob = await sealJson(log, env.PERSONA_KEY);
  const options = { httpMetadata: { contentType: "text/plain" } };
  if (etag) options.onlyIf = { etagMatches: etag };
  return env.FILES.put(CHAT_LOG_KEY, blob, options);
}

export async function mergeAndWrite(env, incoming, now = Date.now()) {
  let payload = incoming;
  for (let attempt = 0; attempt < WRITE_TRIES; attempt += 1) {
    const stored = await readStored(env);
    const merged = mergeLogs(stored.log, payload, now);
    const visible = { ...merged };
    const archiveMessages = visible.archiveMessages || visible.messages;
    delete visible.archiveMessages;
    const written = await writeLog(env, visible, stored.etag);
    if (written) {
      try {
        await appendArchive(env, archiveMessages);
      } catch {
        /* 原文层写不上时，页面上的 200 条同步仍然成立 */
      }
      if (stored.etag) return visible;
      const again = await readStored(env);
      const missing = mergeLogs(again.log, payload, now);
      const sameIds = missing.messages.map((item) => item.id).join() === again.log.messages.map((item) => item.id).join();
      if (sameIds && missing.clearedAt === again.log.clearedAt) {
        const kept = again.log.rev ? again.log : visible;
        delete kept.archiveMessages;
        return kept;
      }
      payload = missing;
      continue;
    }
  }
  throw new Error("chat_log_busy");
}

async function readBody(request) {
  try {
    const raw = await request.text();
    if (raw.length > MAX_BODY) return { error: "too_big" };
    return { data: raw ? JSON.parse(raw) : {} };
  } catch {
    return { error: "bad_json" };
  }
}

function chatReady(env) {
  return Boolean(env && env.FILES && env.PERSONA_KEY);
}

export async function handleChatLog(request, env, url, origin, json) {
  if (url.pathname !== "/api/chat/log") return null;
  if (!chatReady(env)) {
    return json({ error: "聊天同步还没准备好（缺文件仓库或加密钥匙）。", code: "no_chat_store" }, 503, origin);
  }

  if (request.method === "GET") {
    try {
      return json({ log: publicLog(await readLog(env)) }, 200, origin);
    } catch (err) {
      const code = err && err.message === "chat_log_unreadable" ? "chat_log_unreadable" : "chat_log_read";
      return json({ error: "聊天记录暂时读不出来。", code }, 500, origin);
    }
  }

  if (request.method === "POST" || request.method === "PUT") {
    const parsed = await readBody(request);
    if (parsed.error === "too_big") return json({ error: "这次同步的聊天太长了。" }, 413, origin);
    if (parsed.error || !parsed.data || typeof parsed.data !== "object") {
      return json({ error: "聊天记录格式不对。" }, 400, origin);
    }
    try {
      const merged = await mergeAndWrite(env, parsed.data, Date.now());
      return json({ log: publicLog(merged) }, 200, origin);
    } catch (err) {
      if (err && err.message === "chat_log_busy") {
        return json({ error: "这会儿同步的人有点多，稍后再试。", code: "chat_log_busy" }, 409, origin);
      }
      if (err && err.message === "chat_log_unreadable") {
        return json({ error: "云端的聊天记录解不开，没有覆盖它。", code: "chat_log_unreadable" }, 500, origin);
      }
      return json({ error: "聊天记录暂时存不上。", code: "chat_log_write" }, 500, origin);
    }
  }

  return json({ error: "不支持这个方法。" }, 405, origin);
}
