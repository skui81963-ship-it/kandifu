// 手机远程派活的「信箱」。
// 网页（手机）这边：点了确认才建任务，再轮询结果。走 /api/agent/*，和别的接口一样过访问口令（index.js 统一检查）。
// 小助手桥（家里电脑）这边：走 /bridge/*，只认 Secret「BRIDGE_TOKEN」（Authorization: Bearer …），常数时间比较。
// Worker 自己从不执行任务，只是存取。

import { sendToAll } from "./push.js";
import { listJobFiles, resetAgentFilesSchemaCache } from "./agentfiles.js";

export const JOB_STATUSES = ["pending", "claimed", "done", "canceled", "failed"];
const ID = /^[A-Za-z0-9-]{8,64}$/;
const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;
// 没人来取的任务放多久算过期；取走后多久没回音算失败；做完的行留多久。
export const PENDING_TTL = DAY;
export const CLAIMED_TTL = 2 * 60 * MINUTE;
export const KEEP_FINISHED = 7 * DAY;
// 网页据此判断「电脑开着没」：桥大约每 5 秒来一次，超过 30 秒没来就当作不在。
export const BRIDGE_ONLINE_MS = 30 * 1000;

let schemaReady = false;
export function resetAgentSchemaCache() {
  schemaReady = false;
  resetAgentFilesSchemaCache();
}

async function ensureSchema(env) {
  if (schemaReady) return;
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS agent_jobs (
      id TEXT PRIMARY KEY, task TEXT NOT NULL, subdir TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending', result TEXT,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, claimed_at INTEGER)`,
  ).run();
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS agent_jobs_status ON agent_jobs (status, created_at)").run();
  await env.DB.prepare(
    "CREATE TABLE IF NOT EXISTS agent_bridge (id INTEGER PRIMARY KEY CHECK (id = 1), last_seen INTEGER)",
  ).run();
  try {
    await env.DB.prepare("ALTER TABLE agent_bridge ADD COLUMN glance_ok INTEGER NOT NULL DEFAULT 0").run();
  } catch {
    /* 这一列已经有了 */
  }
  schemaReady = true;
}

export function bridgeSupportsGlance(request) {
  return String((request && request.headers && request.headers.get("X-Kandifu-Glance")) || "") === "1";
}

async function readBody(request, max = 20000) {
  try {
    const raw = await request.text();
    if (raw.length > max) return null;
    return raw ? JSON.parse(raw) : {};
  } catch {
    return null;
  }
}

// 和 ACCESS_CODE 一样：两边先变成 SHA-256 再逐字节比，比较时间与内容无关。
async function digest(text) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(text))));
}
export async function tokenMatches(given, expected) {
  if (!given || !expected) return false;
  const [a, b] = await Promise.all([digest(given), digest(expected)]);
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a[i] ^ b[i];
  return diff === 0;
}

// 结果存成 JSON 文本，最多约 12000 字。太长时只把「answer」截短，保证存进去的仍然是完整的 JSON。
export const MAX_RESULT_CHARS = 12000;
export function fitResult(result) {
  const copy = { ...result };
  let text = JSON.stringify(copy);
  if (text.length > MAX_RESULT_CHARS && typeof copy.answer === "string") {
    copy.answer = copy.answer.slice(0, Math.max(0, copy.answer.length - (text.length - MAX_RESULT_CHARS) - 20)) + "…";
    text = JSON.stringify(copy);
  }
  return text.length > MAX_RESULT_CHARS ? JSON.stringify({ status: copy.status || "done", answer: String(copy.answer || "").slice(0, 2000) }) : text;
}

function cleanTask(value) {
  return String(value || "").trim().slice(0, 8000);
}
// 相对路径仍落在 kandifu-tasks 里；Windows 绝对路径（C:\、D:\、W:\ …）原样交给桥，由桥确认文件夹存在。
export function cleanSubdir(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  if (raw.length > 260 || raw.includes("\0") || raw.split(/[\\/]/).includes("..")) return null;
  if (/^[A-Za-z]:[\\/]/.test(raw)) return raw;
  const text = raw.replace(/\\/g, "/");
  // 相对路径：不要盘符、不要以 / 开头。真正能不能用，桥还会再检查一次。
  if (!text || text.startsWith("/") || /^[A-Za-z]:/.test(text)) return null;
  return text;
}

function publicJob(row, lastSeen, now) {
  let result = null;
  if (row.result) {
    try {
      result = JSON.parse(row.result);
    } catch {
      result = { status: row.status, answer: String(row.result) };
    }
  }
  return {
    id: row.id,
    task: row.task,
    subdir: row.subdir,
    status: row.status,
    result,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    claimedAt: row.claimed_at || null,
    bridgeSeenAt: lastSeen || null,
    bridgeOnline: Boolean(lastSeen && now - lastSeen < BRIDGE_ONLINE_MS),
  };
}

async function lastSeen(env) {
  const row = await env.DB.prepare("SELECT last_seen FROM agent_bridge WHERE id = 1").first();
  return row ? row.last_seen : null;
}

async function getJob(env, id) {
  return env.DB.prepare("SELECT * FROM agent_jobs WHERE id = ?1").bind(id).first();
}

// 定时任务每分钟调用一次：过期的标成失败，做完很久的删掉。
export async function cleanupAgentJobs(env, now = Date.now()) {
  if (!env.DB) return { expired: 0, stale: 0, deleted: 0 };
  await ensureSchema(env);
  const expired = await env.DB.prepare(
    "UPDATE agent_jobs SET status = 'failed', result = ?2, updated_at = ?1 WHERE status = 'pending' AND created_at < ?3",
  )
    .bind(now, JSON.stringify({ status: "failed", error: "电脑一直没来取，任务过期了。" }), now - PENDING_TTL)
    .run();
  const stale = await env.DB.prepare(
    "UPDATE agent_jobs SET status = 'failed', result = ?2, updated_at = ?1 WHERE status = 'claimed' AND claimed_at < ?3",
  )
    .bind(now, JSON.stringify({ status: "failed", error: "电脑取走了任务，但很久没有送回结果。" }), now - CLAIMED_TTL)
    .run();
  const deleted = await env.DB.prepare(
    "DELETE FROM agent_jobs WHERE status IN ('done', 'canceled', 'failed') AND updated_at < ?1",
  )
    .bind(now - KEEP_FINISHED)
    .run();
  return { expired: expired.meta.changes || 0, stale: stale.meta.changes || 0, deleted: deleted.meta.changes || 0 };
}

async function notifyDone(env, row, status, now) {
  try {
    const body = status === "done" ? "电脑上的事做好了，回来看看吧。" : "电脑上的事没做成，回来看看怎么回事。";
    await sendToAll(env, { id: "agent-" + row.id, kind: "agent", title: "坎荻芙", body }, { ttl: 6 * 3600, urgency: "high" }, now);
  } catch (err) {
    console.log("agent push", err && err.message);
  }
}

export async function handleAgentJobs(request, env, url, origin, json, { now = Date.now(), waitUntil } = {}) {
  const path = url.pathname;
  const method = request.method;
  const isWeb = path === "/api/agent/jobs" || path.startsWith("/api/agent/jobs/");
  const isBridge = path.startsWith("/bridge/");
  if (!isWeb && !isBridge) return null;
  if (!env.DB) return json({ error: "后端还没开通手机远程（没有数据库）。", code: "no_cloud" }, 503, origin);
  await ensureSchema(env);

  // ---------- 小助手桥（家里电脑） ----------
  if (isBridge) {
    if (!env.BRIDGE_TOKEN) return json({ error: "后端还没设置 BRIDGE_TOKEN。", code: "bridge_off" }, 503, origin);
    const given = String(request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
    if (!(await tokenMatches(given, env.BRIDGE_TOKEN))) return json({ error: "桥的令牌不对。", code: "bridge_token" }, 401, origin);
    const glanceOk = bridgeSupportsGlance(request) ? 1 : 0;
    await env.DB.prepare(
      `INSERT INTO agent_bridge (id, last_seen, glance_ok) VALUES (1, ?1, ?2)
       ON CONFLICT(id) DO UPDATE SET last_seen = excluded.last_seen, glance_ok = excluded.glance_ok`,
    )
      .bind(now, glanceOk)
      .run();

    if (method === "POST" && path === "/bridge/jobs/claim") {
      // 先挑最早的一条，再「只在它还是 pending 时」改成 claimed。两台电脑同时来取也只会有一台拿到。
      // 旧桥不带 X-Kandifu-Glance，拿不到 [[glance]]，免得把它当成写代码的活。
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const row = await env.DB.prepare(
          `SELECT * FROM agent_jobs
           WHERE status = 'pending' AND created_at >= ?1
             AND (?2 = 1 OR task NOT LIKE '[[glance]]%')
           ORDER BY created_at LIMIT 1`,
        )
          .bind(now - PENDING_TTL, glanceOk)
          .first();
        if (!row) return json({ job: null }, 200, origin);
        const res = await env.DB.prepare(
          "UPDATE agent_jobs SET status = 'claimed', claimed_at = ?2, updated_at = ?2 WHERE id = ?1 AND status = 'pending'",
        )
          .bind(row.id, now)
          .run();
        if (res.meta.changes === 1) return json({ job: { id: row.id, task: row.task, subdir: row.subdir } }, 200, origin);
      }
      return json({ job: null }, 200, origin);
    }

    const match = path.match(/^\/bridge\/jobs\/([A-Za-z0-9-]{8,64})\/result$/);
    if (method === "POST" && match) {
      const data = await readBody(request);
      if (!data) return json({ error: "结果太长或不是 JSON。" }, 400, origin);
      const status = data.status === "done" ? "done" : "failed";
      const result = fitResult(data.result && typeof data.result === "object" ? data.result : { status });
      const res = await env.DB.prepare(
        "UPDATE agent_jobs SET status = ?2, result = ?3, updated_at = ?4 WHERE id = ?1 AND status = 'claimed'",
      )
        .bind(match[1], status, result, now)
        .run();
      if (res.meta.changes !== 1) {
        // 已取消、已过期或根本没有这条：告诉桥一声，结果不再写入。
        const row = await getJob(env, match[1]);
        return json({ ok: false, status: row ? row.status : "missing" }, row ? 409 : 404, origin);
      }
      const row = await getJob(env, match[1]);
      if (String(row && row.task).startsWith("[[glance]]")) {
        const pending = import("./glancestore.js").then((mod) =>
          mod.settleGlance(env, row, data.result && typeof data.result === "object" ? data.result : { status }, now),
        );
        const watched = pending.catch((err) => console.log("glance", err && err.message));
        if (waitUntil) waitUntil(watched);
        else await watched;
      } else {
        const push = notifyDone(env, row, status, now);
        if (waitUntil) waitUntil(push);
        else await push;
      }
      return json({ ok: true, status }, 200, origin);
    }
    return json({ error: "没有这个地址。" }, 404, origin);
  }

  // ---------- 网页（手机或电脑） ----------
  if (method === "POST" && path === "/api/agent/jobs") {
    const data = await readBody(request);
    if (!data) return json({ error: "我没看懂这包数据。" }, 400, origin);
    const task = cleanTask(data.task);
    const subdir = cleanSubdir(data.subdir);
    if (!task) return json({ error: "任务是空的。" }, 400, origin);
    if (subdir === null) return json({ error: "文件夹路径不对。相对路径写在任务文件夹里，绝对路径用 C:\\ 这样的 Windows 路径。" }, 400, origin);
    // 防止一下子塞满：同时最多 5 条还没做完的。
    const open = await env.DB.prepare("SELECT COUNT(*) AS n FROM agent_jobs WHERE status IN ('pending', 'claimed')").first();
    if (open && open.n >= 5) return json({ error: "电脑那边已经排了好几件事，先等它们做完。", code: "queue_full" }, 429, origin);
    const id = crypto.randomUUID();
    await env.DB.prepare(
      "INSERT INTO agent_jobs (id, task, subdir, status, created_at, updated_at) VALUES (?1, ?2, ?3, 'pending', ?4, ?4)",
    )
      .bind(id, task, subdir, now)
      .run();
    const row = await getJob(env, id);
    return json(publicJob(row, await lastSeen(env), now), 201, origin);
  }

  const match = path.match(/^\/api\/agent\/jobs\/([A-Za-z0-9-]{8,64})(\/cancel)?$/);
  if (match && ID.test(match[1])) {
    const row = await getJob(env, match[1]);
    if (!row) return json({ error: "没有这个任务。" }, 404, origin);
    if (method === "GET" && !match[2]) {
      // outputs：这件事做出来、已经传到线上（R2）的文件，手机据此显示下载按钮。
      const outputs = await listJobFiles(env, row.id);
      return json({ ...publicJob(row, await lastSeen(env), now), outputs }, 200, origin);
    }
    if (method === "POST" && match[2]) {
      // 只能取消还没被电脑取走的；已经在电脑上做了的停不下来。
      const res = await env.DB.prepare(
        "UPDATE agent_jobs SET status = 'canceled', result = ?2, updated_at = ?3 WHERE id = ?1 AND status = 'pending'",
      )
        .bind(row.id, JSON.stringify({ status: "declined", note: "用户在手机上取消了，电脑没有做。" }), now)
        .run();
      const after = await getJob(env, row.id);
      if (res.meta.changes !== 1) {
        return json({ ...publicJob(after, await lastSeen(env), now), error: "电脑已经开始做或已经做完，取消不了。" }, 409, origin);
      }
      return json(publicJob(after, await lastSeen(env), now), 200, origin);
    }
  }
  return json({ error: "没有这个地址。" }, 404, origin);
}
