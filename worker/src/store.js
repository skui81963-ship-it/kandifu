// D1 数据库的读写。表结构见 migrations/0001_v2.sql。

import { normalizePrefs } from "./schedule.js";
import { sealJson, openJson } from "./secure.js";
import { normalizeCard } from "../persona.js";

function clip(value, max) {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  return text.length > max ? text.slice(0, max) + "…" : text;
}

function strings(list, maxItems, maxLen) {
  if (!Array.isArray(list)) return [];
  return list
    .filter((item) => typeof item === "string")
    .slice(-maxItems)
    .map((item) => clip(item, maxLen))
    .filter(Boolean);
}

// 云端只留生成主动消息需要的东西：人设文字（不含头像）、记忆、笔记、最近 12 条聊天。
export function personaFromPayload({ card, memories, notes, messages }) {
  const clean = normalizeCard(card);
  if (!clean) return null;
  const recent = Array.isArray(messages)
    ? messages
        .filter((m) => m && (m.role === "user" || m.role === "assistant") && m.retracted !== true && String(m.content || "").trim())
        .slice(-12)
        .map((m) => ({ role: m.role, content: clip(m.content, 200) }))
    : [];
  return {
    card: clean,
    memories: strings(memories, 20, 120),
    notes: strings(notes, 8, 300),
    recent,
  };
}

export async function getPersona(env) {
  const row = await env.DB.prepare("SELECT blob, updated_at FROM persona WHERE id = 1").first();
  if (!row) return null;
  try {
    const data = await openJson(row.blob, env.PERSONA_KEY);
    return { ...data, updatedAt: row.updated_at };
  } catch {
    return null;
  }
}

export async function hasPersona(env) {
  const row = await env.DB.prepare("SELECT updated_at FROM persona WHERE id = 1").first();
  return Boolean(row);
}

// recent 为空时保留旧的最近聊天（比如只是改了人设卡）。
export async function putPersona(env, data, now) {
  let merged = data;
  if (!data.recent || !data.recent.length) {
    const old = await getPersona(env);
    if (old && old.recent) merged = { ...data, recent: old.recent };
  }
  const blob = await sealJson(merged, env.PERSONA_KEY);
  await env.DB.prepare(
    "INSERT INTO persona (id, blob, updated_at) VALUES (1, ?1, ?2) ON CONFLICT(id) DO UPDATE SET blob = ?1, updated_at = ?2",
  )
    .bind(blob, now)
    .run();
}

export async function deletePersona(env) {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM persona WHERE id = 1"),
    env.DB.prepare("DELETE FROM outbox"),
  ]);
}

export async function getPrefs(env) {
  const row = await env.DB.prepare("SELECT data FROM prefs WHERE id = 1").first();
  let data = {};
  try {
    data = row ? JSON.parse(row.data) : {};
  } catch {
    data = {};
  }
  return normalizePrefs(data);
}

export async function putPrefs(env, patch, now) {
  const merged = normalizePrefs(patch, await getPrefs(env));
  await env.DB.prepare(
    "INSERT INTO prefs (id, data, updated_at) VALUES (1, ?1, ?2) ON CONFLICT(id) DO UPDATE SET data = ?1, updated_at = ?2",
  )
    .bind(JSON.stringify(merged), now)
    .run();
  return merged;
}

export async function getState(env) {
  await env.DB.prepare("INSERT OR IGNORE INTO state (id) VALUES (1)").run();
  return env.DB.prepare("SELECT * FROM state WHERE id = 1").first();
}

// 他说话了：记下时间，「没被回复」清零。
export async function markUserMessage(env, now) {
  await env.DB.batch([
    env.DB.prepare("INSERT OR IGNORE INTO state (id) VALUES (1)"),
    env.DB.prepare("UPDATE state SET last_user_at = ?1, unanswered = 0 WHERE id = 1").bind(now),
  ]);
}

// ---------- 设备 ----------
export async function upsertDevice(env, { id, endpoint, p256dh, auth, platform }, now) {
  await env.DB.prepare(
    `INSERT INTO devices (id, endpoint, p256dh, auth, platform, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
     ON CONFLICT(id) DO UPDATE SET endpoint = ?2, p256dh = ?3, auth = ?4, platform = ?5`,
  )
    .bind(id, endpoint, p256dh, auth, platform || "", now)
    .run();
}

export async function deleteDevice(env, id) {
  await env.DB.prepare("DELETE FROM devices WHERE id = ?1").bind(id).run();
}

export async function listDevices(env) {
  const { results } = await env.DB.prepare("SELECT * FROM devices").all();
  return results || [];
}

export async function getDevice(env, id) {
  return env.DB.prepare("SELECT id, platform, created_at, last_ok_at FROM devices WHERE id = ?1").bind(id).first();
}

export async function touchDevice(env, id, now) {
  await env.DB.prepare("UPDATE devices SET last_ok_at = ?2 WHERE id = ?1").bind(id, now).run();
}

// ---------- 提醒 ----------
export async function addReminder(env, r) {
  await env.DB.prepare(
    "INSERT INTO reminders (id, text, due_utc, hm, tz, repeat, status, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'pending', ?7)",
  )
    .bind(r.id, r.text, r.due_utc, r.hm, r.tz, r.repeat, r.created_at)
    .run();
}

export async function listReminders(env) {
  const { results } = await env.DB.prepare(
    "SELECT id, text, due_utc, hm, tz, repeat, status, created_at, fired_at FROM reminders WHERE status = 'pending' ORDER BY due_utc LIMIT 100",
  ).all();
  return results || [];
}

export async function deleteReminder(env, id) {
  const res = await env.DB.prepare("DELETE FROM reminders WHERE id = ?1").bind(id).run();
  return (res.meta && res.meta.changes) || 0;
}

export async function dueReminders(env, now) {
  const { results } = await env.DB.prepare(
    "SELECT * FROM reminders WHERE status = 'pending' AND due_utc <= ?1 ORDER BY due_utc LIMIT 10",
  )
    .bind(now)
    .all();
  return results || [];
}

// 抢占：只有一个定时任务能把 pending 改成 firing，避免同一条发两次。
export async function claimReminder(env, id, now) {
  const res = await env.DB.prepare(
    "UPDATE reminders SET status = 'firing', fired_at = ?2 WHERE id = ?1 AND status = 'pending'",
  )
    .bind(id, now)
    .run();
  return ((res.meta && res.meta.changes) || 0) === 1;
}

export async function finishReminder(env, id, nextDue, status) {
  if (nextDue) {
    await env.DB.prepare("UPDATE reminders SET status = 'pending', due_utc = ?2 WHERE id = ?1").bind(id, nextDue).run();
  } else {
    await env.DB.prepare("UPDATE reminders SET status = ?2 WHERE id = ?1").bind(id, status || "done").run();
  }
}

// ---------- 收件箱 ----------
export async function addOutbox(env, { id, kind, text }, now) {
  await env.DB.prepare("INSERT INTO outbox (id, kind, text, created_at) VALUES (?1, ?2, ?3, ?4)")
    .bind(id, kind, text, now)
    .run();
}

export async function inboxFor(env, device, since) {
  const { results } = await env.DB.prepare(
    "SELECT id, kind, text, created_at, acked_by FROM outbox WHERE created_at > ?1 ORDER BY created_at LIMIT 50",
  )
    .bind(since)
    .all();
  return (results || [])
    .filter((row) => {
      try {
        return !JSON.parse(row.acked_by).includes(device);
      } catch {
        return true;
      }
    })
    .map(({ id, kind, text, created_at }) => ({ id, kind, text, createdAt: created_at }));
}

export async function ackInbox(env, device, ids) {
  for (const id of ids.slice(0, 50)) {
    // json_insert 在数组末尾追加设备 id；已经有了就不重复加。
    await env.DB.prepare(
      `UPDATE outbox SET acked_by = json_insert(acked_by, '$[#]', ?2)
       WHERE id = ?1 AND NOT EXISTS (SELECT 1 FROM json_each(outbox.acked_by) WHERE value = ?2)`,
    )
      .bind(id, device)
      .run();
  }
}

export async function cleanupOutbox(env, now) {
  await env.DB.prepare("DELETE FROM outbox WHERE created_at < ?1").bind(now - 14 * 24 * 3600 * 1000).run();
  await env.DB.prepare("DELETE FROM reminders WHERE status IN ('done', 'missed') AND fired_at < ?1")
    .bind(now - 30 * 24 * 3600 * 1000)
    .run();
}
