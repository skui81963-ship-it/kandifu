// 他现在的状态：只记他亲口说过的近况，开口前再交给她。
// 不写进记忆球、印象或做梦，也不从旧聊天里自动翻出来。

import { loadMind, saveMind } from "./mindstore.js";

const MAX = 200;

function clip(value, max = MAX) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  if (!text) return "";
  return text.length > max ? text.slice(0, max) : text;
}

function plain(text) {
  return clip(text).replace(/麻烦/g, "");
}

// 他在问她，不是在说自己。
function askingHer(text) {
  if (/我/.test(text)) return false;
  return /你.{0,8}(累不累|烦不烦|睡好了没|睡得好吗|状态)/.test(text);
}

// 没说「我」，却在说别人。
function aboutOthers(text) {
  if (/我/.test(text)) return false;
  return /(?:他|她).{0,8}(?:累|烦|没睡好|睡不好|状态不好|状态不太好)/.test(text);
}

function saysPassed(text) {
  return /已经过去了|那件事过去了|这件事过去了|那件事已经过去|这件事已经过去|没事了|不累了|不烦了|睡好了|缓过来了|已经好了|现在没事了/.test(
    text,
  );
}

function saysCurrent(text) {
  const body = plain(text);
  if (!body) return false;
  if (/(?<!不)(?:好|很|太|有点|有点儿|特别|超级)?累/.test(body)) return true;
  if (/(?<!不)(?:好|很|太|有点|有点儿|特别|超级)?烦/.test(body)) return true;
  if (/没睡好|没有睡好|睡不好|睡得不好|失眠/.test(body)) return true;
  if (/状态(?:很|有点|不太|不)?不好|状态差|状态不好/.test(body)) return true;
  if (/还没过去|还没缓过来|还没结束|那件事还/.test(body)) return true;
  return false;
}

// 只看他这一句。返回 set / clear / keep。
export function readHisStatusChange(raw) {
  const text = clip(raw);
  if (!text || text === "[图片]") return { action: "keep" };
  if (askingHer(text) || aboutOthers(text)) return { action: "keep" };
  if (saysCurrent(text)) return { action: "set", text };
  if (saysPassed(text)) return { action: "clear" };
  return { action: "keep" };
}

export function renderHisStatusBlock(text) {
  const value = clip(text);
  if (!value) return "";
  return "【他现在的状态】\n" + value;
}

export function applyHisStatus(current, userText) {
  const prev = clip(current);
  const change = readHisStatusChange(userText);
  if (change.action === "set") return change.text;
  if (change.action === "clear") return "";
  return prev;
}

export async function rememberHisStatus(env, userText, now = Date.now()) {
  if (!env || !env.DB) return "";
  const mind = await loadMind(env, now);
  const current = typeof mind.hisStatus === "string" ? mind.hisStatus : "";
  const next = applyHisStatus(current, userText);
  if (next !== current) {
    mind.hisStatus = next;
    await saveMind(env, mind, now);
  }
  return renderHisStatusBlock(next);
}

export async function currentHisStatusBlock(env, now = Date.now()) {
  if (!env || !env.DB) return "";
  const mind = await loadMind(env, now);
  return renderHisStatusBlock(mind.hisStatus);
}
