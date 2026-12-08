// 第二版的接口：通知、云端人设、设置、提醒、收件箱。
// 这些接口都在 /api/ 下面，所以都要先过访问口令（index.js 里统一检查）。

import { normalizePrefs, parseLocalSpec, validTimeZone, REPEATS } from "./schedule.js";
import {
  personaFromPayload,
  putPersona,
  deletePersona,
  hasPersona,
  getPrefs,
  putPrefs,
  upsertDevice,
  deleteDevice,
  getDevice,
  addReminder,
  listReminders,
  deleteReminder,
  inboxFor,
  ackInbox,
  markUserMessage,
} from "./store.js";
import { pushReady, sendToDevice, sendToAll } from "./push.js";
import { runTick } from "./proactive.js";
import { setFocus } from "./focus.js";
import { mergeLogs, readLog, writeLog } from "./focuslog.js";

async function syncCheerState(env, active, now) {
  try {
    const row = await env.DB.prepare("SELECT focus_started_at FROM state WHERE id = 1").first();
    const current = row && row.focus_started_at ? Number(row.focus_started_at) : null;
    if (active && current !== active.startedAt) await setFocus(env, true, now, active.startedAt);
    else if (!active && current) await setFocus(env, false, now);
  } catch {
    // 0005 还没跑：不影响记录同步。
  }
}

const DEVICE_ID = /^[A-Za-z0-9-]{8,64}$/;

async function body(request) {
  try {
    const raw = await request.text();
    if (raw.length > 100000) return null;
    return raw ? JSON.parse(raw) : {};
  } catch {
    return null;
  }
}

function clip(value, max) {
  return String(value || "").replace(/\s+/g, " ").trim().slice(0, max);
}

export function cloudReady(env) {
  return Boolean(env.DB && env.PERSONA_KEY);
}

// 聊天时顺手做两件事：记下他最后说话的时间；刷新云端人设（他没关「云端副本」时）。
export async function afterChat(env, payload, messages, context, now) {
  if (!env.DB) return;
  const last = messages[messages.length - 1];
  if (last && last.role === "user") await markUserMessage(env, now);
  if (payload.cloud === false || !env.PERSONA_KEY) return;
  const data = personaFromPayload({
    card: payload.card || (context && context.card),
    memories: context && context.memories,
    notes: context && context.notes,
    messages,
  });
  if (data) await putPersona(env, data, now);
}

export async function handleV2(request, env, url, origin, json) {
  const path = url.pathname;
  const method = request.method;
  if (!path.startsWith("/api/push/") && !path.startsWith("/api/prefs") && !path.startsWith("/api/persona")
    && !path.startsWith("/api/reminders") && !path.startsWith("/api/inbox") && !path.startsWith("/api/dev/")
    && path !== "/api/focus" && path !== "/api/focus/log") {
    return null;
  }

  // 测试专用：模拟「现在是几点」跑一次定时任务。只有 DEV_TICK=1（本机 .dev.vars）时才存在，线上没有。
  if (path === "/api/dev/tick") {
    if (env.DEV_TICK !== "1" || method !== "POST") return json({ error: "没有这个地址。" }, 404, origin);
    const now = url.searchParams.get("now") ? Date.parse(url.searchParams.get("now")) : Date.now();
    if (!Number.isFinite(now)) return json({ error: "now 不是时间" }, 400, origin);
    return json(await runTick(env, now), 200, origin);
  }

  // 测试专用：直接看 / 改计时状态。同样只在 DEV_TICK=1 时存在。
  if (path === "/api/dev/state") {
    if (env.DEV_TICK !== "1" || !env.DB) return json({ error: "没有这个地址。" }, 404, origin);
    if (method === "POST") {
      const data = (await body(request)) || {};
      const cols = ["last_user_at", "last_proactive_at", "unanswered", "morning_date", "night_date", "night_ts", "ping_date", "ping_count",
        "focus_started_at", "focus_cheers", "focus_last_cheer_at"];
      await env.DB.prepare("INSERT OR IGNORE INTO state (id) VALUES (1)").run();
      for (const col of cols) {
        if (col in data) await env.DB.prepare(`UPDATE state SET ${col} = ?1 WHERE id = 1`).bind(data[col]).run();
      }
    }
    return json(await env.DB.prepare("SELECT * FROM state WHERE id = 1").first(), 200, origin);
  }

  if (!cloudReady(env)) return json({ error: "云端功能还没开通（缺数据库或 PERSONA_KEY）。", code: "no_cloud" }, 503, origin);
  const now = Date.now();

  // ---------- 通知 ----------
  if (path === "/api/push/key" && method === "GET") {
    return json({ publicKey: env.VAPID_PUBLIC_KEY || "", ready: pushReady(env) }, 200, origin);
  }
  if (path === "/api/push/subscribe" && method === "POST") {
    const data = await body(request);
    const sub = data && data.subscription;
    if (!data || !DEVICE_ID.test(String(data.device || "")) || !sub || !sub.keys) {
      return json({ error: "订阅信息不完整。" }, 400, origin);
    }
    let endpoint;
    try {
      endpoint = new URL(String(sub.endpoint));
    } catch {
      return json({ error: "推送地址不对。" }, 400, origin);
    }
    if (endpoint.protocol !== "https:") return json({ error: "推送地址必须是 https。" }, 400, origin);
    await upsertDevice(
      env,
      {
        id: data.device,
        endpoint: endpoint.toString(),
        p256dh: clip(sub.keys.p256dh, 200),
        auth: clip(sub.keys.auth, 100),
        platform: clip(data.platform, 40),
      },
      now,
    );
    return json({ ok: true }, 200, origin);
  }
  if (path === "/api/push/unsubscribe" && method === "POST") {
    const data = await body(request);
    if (!data || !DEVICE_ID.test(String(data.device || ""))) return json({ error: "缺设备编号。" }, 400, origin);
    await deleteDevice(env, data.device);
    return json({ ok: true }, 200, origin);
  }
  if (path === "/api/push/test" && method === "POST") {
    const data = await body(request);
    if (!pushReady(env)) return json({ error: "后端还没配推送钥匙。" }, 503, origin);
    const payload = { id: "test-" + now, kind: "test", title: "通知已接通", body: "以后她想你、提醒你，都会从这里出现。" };
    if (data && DEVICE_ID.test(String(data.device || ""))) {
      const device = await getDevice(env, data.device);
      if (!device) return json({ error: "这台设备还没开通知。" }, 404, origin);
      const full = await env.DB.prepare("SELECT * FROM devices WHERE id = ?1").bind(data.device).first();
      const status = await sendToDevice(env, full, payload, { ttl: 600 });
      return json({ ok: status >= 200 && status < 300, status }, 200, origin);
    }
    return json({ ok: true, results: await sendToAll(env, payload, { ttl: 600 }, now) }, 200, origin);
  }

  // ---------- 设置 ----------
  if (path === "/api/prefs" && method === "GET") {
    const device = url.searchParams.get("device") || "";
    return json(
      {
        prefs: await getPrefs(env),
        persona: await hasPersona(env),
        pushReady: pushReady(env),
        publicKey: env.VAPID_PUBLIC_KEY || "",
        device: DEVICE_ID.test(device) ? Boolean(await getDevice(env, device)) : false,
      },
      200,
      origin,
    );
  }
  if (path === "/api/prefs" && (method === "PUT" || method === "POST")) {
    const data = await body(request);
    if (!data) return json({ error: "设置格式不对。" }, 400, origin);
    return json({ prefs: await putPrefs(env, data, now) }, 200, origin);
  }

  // ---------- 云端人设 ----------
  if (path === "/api/persona" && (method === "PUT" || method === "POST")) {
    const data = await body(request);
    const persona = data && personaFromPayload(data);
    if (!persona) return json({ error: "没有可用的人设卡。" }, 400, origin);
    await putPersona(env, persona, now);
    return json({ ok: true, updatedAt: now }, 200, origin);
  }
  if (path === "/api/persona" && method === "DELETE") {
    await deletePersona(env);
    return json({ ok: true }, 200, origin);
  }

  // ---------- 提醒 ----------
  if (path === "/api/reminders" && method === "GET") {
    return json({ reminders: await listReminders(env) }, 200, origin);
  }
  if (path === "/api/reminders" && method === "POST") {
    const data = await body(request);
    if (!data) return json({ error: "提醒格式不对。" }, 400, origin);
    const text = clip(data.text, 200);
    if (!text) return json({ error: "要提醒什么？" }, 400, origin);
    const tz = validTimeZone(data.tz) ? data.tz : (await getPrefs(env)).tz;
    const parsed = parseLocalSpec(data.when, tz);
    if (!parsed) return json({ error: "时间要写成 2026-12-04 08:00 这样。" }, 400, origin);
    if (parsed.due < now - 60 * 1000) return json({ error: "这个时间已经过去了。", code: "past" }, 400, origin);
    if (parsed.due > now + 400 * 24 * 3600 * 1000) return json({ error: "太远了，一年以内的提醒才行。" }, 400, origin);
    const repeat = REPEATS.includes(data.repeat) ? data.repeat : "once";
    const pending = await listReminders(env);
    if (pending.length >= 100) return json({ error: "提醒太多了，先删掉一些。" }, 400, origin);
    const reminder = {
      id: DEVICE_ID.test(String(data.id || "")) ? data.id : crypto.randomUUID(),
      text,
      due_utc: parsed.due,
      hm: parsed.hm,
      tz,
      repeat,
      created_at: now,
    };
    try {
      await addReminder(env, reminder);
    } catch {
      return json({ error: "这条提醒已经有了。" }, 409, origin);
    }
    return json({ reminder: { ...reminder, status: "pending" } }, 201, origin);
  }
  const rem = /^\/api\/reminders\/([A-Za-z0-9-]{8,64})$/.exec(path);
  if (rem && method === "DELETE") {
    const changes = await deleteReminder(env, rem[1]);
    return json({ ok: changes > 0 }, changes ? 200 : 404, origin);
  }

  // ---------- 学习专注模式 ----------
  // 网页开始 / 结束专注时调用。后端只记「现在在不在专注、从几点开始」，给后台加油用。专注记录本身走 /api/focus/log（云端副本）。
  if (path === "/api/focus" && method === "POST") {
    const data = await body(request);
    if (!data || typeof data.active !== "boolean") return json({ error: "要说明是开始还是结束。" }, 400, origin);
    try {
      return json(await setFocus(env, data.active, now, data.startedAt), 200, origin);
    } catch (err) {
      // 多半是 0005 迁移还没跑。网页会安静地忽略，专注模式照样能用，只是没有后台加油。
      return json({ error: "后台还没准备好专注模式（数据库要先升级）。", code: "focus_schema" }, 503, origin);
    }
  }

  // 专注记录的云端副本：网页把自己那份送来，和云端那份合并，存回去，再把合并结果给网页。
  if (path === "/api/focus/log" && method === "POST") {
    if (!cloudReady(env)) return json({ error: "云端功能还没开通（缺数据库或 PERSONA_KEY）。", code: "no_cloud" }, 503, origin);
    const data = await body(request);
    if (!data || typeof data !== "object") return json({ error: "专注记录格式不对。" }, 400, origin);
    try {
      const merged = mergeLogs(await readLog(env), data, now);
      await writeLog(env, merged, now);
      // 后台加油看的是 state.focus_started_at：跟着合并后的「正在进行的那段」走（别的设备开始 / 结束了也算）。
      await syncCheerState(env, merged.active, now);
      return json({ log: merged }, 200, origin);
    } catch (err) {
      // 多半是 0006 迁移还没跑。网页会安静地只用本机那份。
      return json({ error: "后台还没准备好专注记录的云端副本（数据库要先升级）。", code: "focus_log_schema" }, 503, origin);
    }
  }

  // ---------- 收件箱 ----------
  if (path === "/api/inbox" && method === "GET") {
    const device = url.searchParams.get("device") || "";
    if (!DEVICE_ID.test(device)) return json({ error: "缺设备编号。" }, 400, origin);
    const since = Number(url.searchParams.get("since")) || 0;
    return json({ messages: await inboxFor(env, device, since) }, 200, origin);
  }
  if (path === "/api/inbox/ack" && method === "POST") {
    const data = await body(request);
    if (!data || !DEVICE_ID.test(String(data.device || "")) || !Array.isArray(data.ids)) {
      return json({ error: "缺设备编号或消息编号。" }, 400, origin);
    }
    await ackInbox(env, data.device, data.ids.map(String).filter((id) => DEVICE_ID.test(id)));
    return json({ ok: true }, 200, origin);
  }

  return json({ error: "没有这个地址。" }, 404, origin);
}

export { normalizePrefs };
