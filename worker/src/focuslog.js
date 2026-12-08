// 学习专注记录的云端同步（手机 ↔ 电脑）。
// 每台设备把自己那份记录送来（POST /api/focus/log），后端和云端那份「合并」后存回去，再把合并结果给这台设备。
// 合并规则（两边都能离线改，所以不能简单用「后写的覆盖先写的」）：
//   - 每一段专注按 id 合并；同一段两边都改过，用改得晚的那份（updatedAt）。
//   - 删掉的那段留一个「已删除」记号（墓碑），免得别的设备又把它带回来。
//   - 正在进行的那段（active）和「等他说收获」（awaiting）：看谁的改动更晚（activeAt / awaitingAt）。
// 内容用 PERSONA_KEY 加密（和云端人设同一把钥匙、同一种做法）。

import { sealJson, openJson } from "./secure.js";

const MAX_SESSIONS = 1000;
const TOMBSTONE_KEEP = 90 * 24 * 3600 * 1000;

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}
function id(v) {
  const s = String(v || "");
  return /^[A-Za-z0-9-]{1,64}$/.test(s) ? s : "";
}

export function emptyLog() {
  return { sessions: [], active: null, activeAt: 0, awaiting: null, awaitingAt: 0 };
}

function cleanSession(s) {
  if (!s || typeof s !== "object") return null;
  const sid = id(s.id);
  const startedAt = num(s.startedAt);
  if (!sid || !startedAt) return null;
  const deleted = s.deleted === true;
  const endedAt = num(s.endedAt) || startedAt;
  return {
    id: sid,
    startedAt,
    endedAt,
    minutes: Math.max(0, Math.round(num(s.minutes))),
    takeaway: deleted ? "" : String(s.takeaway || "").replace(/\s+/g, " ").trim().slice(0, 300),
    ...(num(s.takeawayAt) ? { takeawayAt: num(s.takeawayAt) } : {}),
    updatedAt: num(s.updatedAt) || endedAt,
    ...(deleted ? { deleted: true } : {}),
  };
}

function cleanActive(a) {
  if (!a || typeof a !== "object") return null;
  const aid = id(a.id);
  const startedAt = num(a.startedAt);
  if (!aid || !startedAt) return null;
  return { id: aid, startedAt, via: a.via === "chat" ? "chat" : "button" };
}

function cleanAwaiting(a) {
  if (!a || typeof a !== "object") return null;
  const sid = id(a.sessionId);
  if (!sid) return null;
  return { sessionId: sid, minutes: Math.max(0, Math.round(num(a.minutes))), until: num(a.until), turns: Math.max(0, Math.round(num(a.turns))) };
}

export function cleanLog(input) {
  const src = input && typeof input === "object" ? input : {};
  const seen = new Map();
  for (const raw of Array.isArray(src.sessions) ? src.sessions : []) {
    const s = cleanSession(raw);
    if (!s) continue;
    const old = seen.get(s.id);
    if (!old || s.updatedAt >= old.updatedAt) seen.set(s.id, s);
  }
  let sessions = [...seen.values()].sort((a, b) => a.startedAt - b.startedAt);
  if (sessions.length > MAX_SESSIONS) sessions = sessions.slice(-MAX_SESSIONS);
  return {
    sessions,
    active: cleanActive(src.active),
    activeAt: num(src.activeAt),
    awaiting: cleanAwaiting(src.awaiting),
    awaitingAt: num(src.awaitingAt),
  };
}

export function mergeLogs(aInput, bInput, now = Date.now()) {
  const a = cleanLog(aInput);
  const b = cleanLog(bInput);
  const byId = new Map();
  for (const s of [...a.sessions, ...b.sessions]) {
    const old = byId.get(s.id);
    if (!old || s.updatedAt > old.updatedAt) byId.set(s.id, s);
  }
  // 太老的墓碑可以丢掉。
  const sessions = [...byId.values()]
    .filter((s) => !s.deleted || now - s.updatedAt < TOMBSTONE_KEEP)
    .sort((x, y) => x.startedAt - y.startedAt)
    .slice(-MAX_SESSIONS);
  const act = b.activeAt > a.activeAt ? b : a;
  const aw = b.awaitingAt > a.awaitingAt ? b : a;
  const out = { sessions, active: act.active, activeAt: act.activeAt, awaiting: aw.awaiting, awaitingAt: aw.awaitingAt };
  // 正在进行的那段如果已经在记录里（别的设备结束了它），就不再算进行中。
  if (out.active && sessions.some((s) => s.id === out.active.id)) {
    const ended = sessions.find((s) => s.id === out.active.id);
    out.active = null;
    out.activeAt = Math.max(out.activeAt, num(ended.updatedAt));
  }
  return out;
}

export async function readLog(env) {
  const row = await env.DB.prepare("SELECT blob FROM focus_log WHERE id = 1").first();
  if (!row) return emptyLog();
  return cleanLog(await openJson(row.blob, env.PERSONA_KEY));
}

export async function writeLog(env, log, now) {
  const blob = await sealJson(log, env.PERSONA_KEY);
  await env.DB.prepare(
    "INSERT INTO focus_log (id, blob, updated_at) VALUES (1, ?1, ?2) ON CONFLICT(id) DO UPDATE SET blob = ?1, updated_at = ?2",
  )
    .bind(blob, now)
    .run();
}
