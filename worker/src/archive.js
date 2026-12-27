// 原文层：对话原文完整留下，只读。整理过程不能改写这里的句子。
// 共用聊天记录仍只留最近 200 条给页面看；这一层另存在 R2，加密方式和聊天记录相同。
// 完整保存不等于每轮都把全部原文塞进模型。

import { sealJson, openJson } from "./secure.js";

export const ARCHIVE_KEY = "chat/archive.v1";
const MAX_CONTENT = 20000;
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

export function emptyArchive() {
  return { messages: [], rev: 0 };
}

export function cleanArchiveMessage(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  if (input.pending) return null;
  const id = idOf(input.id);
  const role = input.role === "user" || input.role === "assistant" ? input.role : "";
  if (!id || !role) return null;
  const createdAt = num(input.createdAt) || num(input.updatedAt);
  if (!createdAt) return null;
  const retracted = input.retracted === true && role === "user";
  const content = retracted ? "" : clip(input.content, MAX_CONTENT);
  if (!retracted && !content.trim() && input.hasImage !== true) return null;
  const message = {
    id,
    role,
    content,
    createdAt,
    updatedAt: num(input.updatedAt) || createdAt,
  };
  if (retracted) message.retracted = true;
  if (!retracted && input.hasImage === true) message.hasImage = true;
  return message;
}

function stamp(message) {
  return num(message && message.updatedAt) || num(message && message.createdAt);
}

// 已经写下的原文不改。只有撤回能把用户那一句的字拿掉，这是他本人的动作，不是整理。
function keepOriginal(existing, incoming) {
  if (!existing) return incoming;
  if (!incoming) return existing;
  if (existing.retracted || incoming.retracted) {
    return {
      id: existing.id || incoming.id,
      role: "user",
      content: "",
      createdAt: Math.min(num(existing.createdAt) || stamp(existing), num(incoming.createdAt) || stamp(incoming)),
      updatedAt: Math.max(stamp(existing), stamp(incoming)),
      retracted: true,
    };
  }
  return existing;
}

export function mergeArchive(storedInput, incomingList) {
  const stored = storedInput && typeof storedInput === "object" ? storedInput : emptyArchive();
  const byId = new Map();
  for (const raw of Array.isArray(stored.messages) ? stored.messages : []) {
    const message = cleanArchiveMessage(raw);
    if (message) byId.set(message.id, message);
  }
  for (const raw of Array.isArray(incomingList) ? incomingList : []) {
    const message = cleanArchiveMessage(raw);
    if (!message) continue;
    byId.set(message.id, keepOriginal(byId.get(message.id), message));
  }
  const messages = [...byId.values()].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  return { messages, rev: Math.max(0, Math.round(num(stored.rev))) + 1 };
}

function chatReady(env) {
  return Boolean(env && env.FILES && env.PERSONA_KEY);
}

async function readStored(env) {
  const obj = await env.FILES.get(ARCHIVE_KEY);
  if (!obj) return { archive: emptyArchive(), etag: "" };
  try {
    const blob = await new Response(obj.body).text();
    const data = await openJson(blob, env.PERSONA_KEY);
    const messages = [];
    for (const raw of Array.isArray(data && data.messages) ? data.messages : []) {
      const message = cleanArchiveMessage(raw);
      if (message) messages.push(message);
    }
    return { archive: { messages, rev: Math.max(0, Math.round(num(data && data.rev))) }, etag: obj.etag || "" };
  } catch {
    const err = new Error("archive_unreadable");
    err.etag = obj.etag || "";
    throw err;
  }
}

async function writeArchive(env, archive, etag) {
  const blob = await sealJson(archive, env.PERSONA_KEY);
  const options = { httpMetadata: { contentType: "text/plain" } };
  if (etag) options.onlyIf = { etagMatches: etag };
  return env.FILES.put(ARCHIVE_KEY, blob, options);
}

export async function readArchive(env) {
  if (!chatReady(env)) return emptyArchive();
  try {
    const stored = await readStored(env);
    return stored.archive;
  } catch {
    return emptyArchive();
  }
}

export async function appendArchive(env, incomingList) {
  if (!chatReady(env)) return emptyArchive();
  const list = Array.isArray(incomingList) ? incomingList : [];
  if (!list.length) return readArchive(env);
  let payload = list;
  for (let attempt = 0; attempt < WRITE_TRIES; attempt += 1) {
    const stored = await readStored(env);
    const merged = mergeArchive(stored.archive, payload);
    const written = await writeArchive(env, merged, stored.etag);
    if (written) return merged;
  }
  throw new Error("archive_busy");
}

export function archiveIndex(archive) {
  const ids = new Set();
  const byId = new Map();
  for (const message of (archive && archive.messages) || []) {
    if (!message || !message.id) continue;
    ids.add(message.id);
    byId.set(message.id, message);
  }
  return { ids, byId };
}

export function readOriginals(archive, ids, limit = 8) {
  const want = Array.isArray(ids) ? ids.map((id) => String(id || "")).filter(Boolean) : [];
  const { byId } = archiveIndex(archive);
  const out = [];
  for (const id of want) {
    if (out.length >= limit) break;
    const message = byId.get(id);
    if (!message) continue;
    out.push({
      id: message.id,
      role: message.role,
      content: message.retracted ? "（已撤回）" : message.content,
      createdAt: message.createdAt,
      retracted: message.retracted === true,
    });
  }
  return out;
}

export function excerptForIds(archive, ids, max = 400) {
  const lines = [];
  for (const message of readOriginals(archive, ids, 6)) {
    const who = message.role === "user" ? "他" : "她";
    lines.push(who + "：" + clip(message.content, 180));
  }
  const text = lines.join("\n");
  return text.length > max ? text.slice(0, max) : text;
}
