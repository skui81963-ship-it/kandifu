// 定时任务：每分钟跑一次。先发到点的提醒，再看要不要早安 / 晚安 / 主动找他。
// 她说的话由 Grok 现写；写不出来就用保底的一句。

import { buildSystemPrompt } from "../persona.js";
import { prepareMindContext, noteRecall } from "./mindstore.js";
import { stripActions } from "./mind.js";
import { decide, describeLocal, nextRepeat, HOUR, inQuiet, localParts, normalizePrefs } from "./schedule.js";
import { focusActive, focusDecision, claimCheer, setFocus } from "./focus.js";
import {
  getPersona,
  getPrefs,
  getState,
  dueReminders,
  claimReminder,
  finishReminder,
  addOutbox,
  cleanupOutbox,
} from "./store.js";
import { sendToAll } from "./push.js";

const FALLBACK = {
  morning: "早呀，醒了没？",
  night: "该睡啦，晚安。",
  ping: "在忙吗？想你了。",
  // 学习专注时的加油：模型写不出来时不发保底句（不替她编台词），见 runTick。
  focus: "",
};

function instructionFor(kind, info) {
  const common =
    "只写 1 到 2 句短话（不超过 60 个字），就是你要发给他的那条消息本身。不要加引号，不要用 [[ ]] 标记，不要提到程序、提示或指令，不要说自己是 AI。";
  if (kind === "reminder") {
    return `【这一条不是在回复他】他之前让你到点提醒他。现在到点了，提醒他：「${info.text}」。用你平时的口气提醒，内容要让他一眼看懂要做什么。${common}`;
  }
  if (kind === "morning") {
    return `【这一条不是在回复他】现在是他那边的早上（${info.local}）。主动跟他道早安，可以接着你们最近聊的事或他的近况说一句。${common}`;
  }
  if (kind === "night") {
    return `【这一条不是在回复他】现在是他那边的晚上（${info.local}），该睡觉了。主动跟他道晚安，催他早点睡，温柔一点。${common}`;
  }
  if (kind === "focus") {
    return `【这一条不是在回复他】他正在学习专注模式里，已经专注了 ${info.minutes} 分钟（现在是 ${info.local}）。用你平时的口气给他加一句油。不要问问题，不要让他回复，不要打断他太久，不要提学习计划。${common}`;
  }
  return `【这一条不是在回复他】他已经有 ${info.idle} 分钟没跟你说话了（现在是 ${info.local}）。你主动找他说一句：可以接着刚才的话题、问问他在干嘛、撒个娇或分享你此刻的念头。不要查岗，不要抱怨他不回，不要问他安不安全。${common}`;
}

function outputText(data) {
  if (data && typeof data.output_text === "string") return data.output_text;
  const pieces = [];
  for (const item of (data && data.output) || []) {
    if (!Array.isArray(item.content)) continue;
    for (const part of item.content) {
      if (part && typeof part.text === "string" && (part.type === "output_text" || part.type === "text")) {
        pieces.push(part.text);
      }
    }
  }
  return pieces.join("");
}

export function cleanReply(text) {
  return stripActions(String(text || ""))
    .replace(/\[\[[\s\S]*?\]\]/g, "")
    .replace(/^["“「]+|["”」]+$/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .slice(0, 300);
}

// 让 Grok 用她的口吻写一条。没有钥匙（本地测试）时返回演示文字。
export async function writeMessage(env, kind, persona, prefs, now, info = {}) {
  const local = describeLocal(now, prefs.tz);
  const fallback = kind === "reminder" ? `⏰ ${info.text}` : FALLBACK[kind] || "";
  if (!env.XAI_API_KEY) return `[演示] ${fallback || (kind === "focus" ? "（这里是学习专注时她的加油，真模型会按角色卡来写）" : "")}`;
  let mindBlock = "";
  let recallIds = [];
  try {
    const prepared = await prepareMindContext(env, now);
    mindBlock = prepared.block;
    recallIds = prepared.recallIds;
  } catch (err) {
    console.log("mind", err && err.message);
  }
  const system = buildSystemPrompt({
    card: persona && persona.card,
    notes: persona && persona.notes,
    now: local + `（${prefs.tz}）`,
    mindBlock,
  });
  const recent = ((persona && persona.recent) || []).map((m) => ({ role: m.role, content: m.content }));
  const body = {
    model: env.XAI_MODEL || "grok-4.7",
    store: false,
    reasoning: { effort: "low" },
    max_output_tokens: 800,
    input: [
      { role: "system", content: system },
      ...recent,
      { role: "system", content: instructionFor(kind, { ...info, local }) },
    ],
  };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 25000);
  try {
    const res = await fetch("https://api.x.ai/v1/responses", {
      method: "POST",
      headers: { Authorization: `Bearer ${env.XAI_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!res.ok) {
      console.log("xai status", res.status);
      return fallback;
    }
    const text = cleanReply(outputText(await res.json())) || fallback;
    if (text) {
      try {
        await noteRecall(env, recallIds, now);
      } catch (err) {
        console.log("mind", err && err.message);
      }
    }
    return text;
  } catch (err) {
    console.log("xai error", err && err.message);
    return fallback;
  } finally {
    clearTimeout(timer);
  }
}

// 先存进收件箱，再推送。通知只是敲门，话在收件箱里不会丢。
export async function deliver(env, kind, text, now, persona) {
  const id = crypto.randomUUID();
  await addOutbox(env, { id, kind, text }, now);
  const title = (persona && persona.card && persona.card.name) || (kind === "reminder" ? "提醒" : "新消息");
  const body = text.length > 120 ? text.slice(0, 120) + "…" : text;
  const ttl = kind === "reminder" ? 24 * 3600 : 6 * 3600;
  const pushes = await sendToAll(env, { id, kind, title, body }, { ttl, urgency: "high" }, now);
  return { id, kind, text, pushes };
}

export async function runTick(env, now, { log } = {}) {
  const report = { now, reminders: [], proactive: null };
  if (!env.DB) return report;
  const say = log || (() => {});
  let persona;
  let prefs;
  const ensure = async () => {
    if (persona === undefined) persona = await getPersona(env);
    if (prefs === undefined) prefs = await getPrefs(env);
  };

  // 1. 到点的提醒（不受安静时段限制）。
  for (const r of await dueReminders(env, now)) {
    if (!(await claimReminder(env, r.id, now))) continue;
    const next = nextRepeat(r, now);
    if (now - r.due_utc > 24 * HOUR) {
      await finishReminder(env, r.id, next, "missed");
      report.reminders.push({ id: r.id, status: "missed" });
      continue;
    }
    await ensure();
    try {
      const text = await writeMessage(env, "reminder", persona, prefs, now, { text: r.text });
      const sent = await deliver(env, "reminder", text, now, persona);
      report.reminders.push({ id: r.id, status: "sent", text, pushes: sent.pushes });
    } finally {
      await finishReminder(env, r.id, next, "done");
    }
  }

  // 2. 学习专注：偶尔加个油；专注期间不发「1 小时没理她」。
  await ensure();
  const s = await getState(env);
  let focusing = focusActive(s);
  if (focusing) {
    const fp = normalizePrefs(prefs);
    const quiet = inQuiet(localParts(now, fp.tz).minutes, fp.quiet_start, fp.quiet_end);
    const what = focusDecision(s, now, quiet);
    if (what === "stale") {
      await setFocus(env, false, now);
      focusing = false;
      report.focus = { stale: true };
    } else if (what === "cheer" && persona && (await claimCheer(env, s, now))) {
      const minutes = Math.round((now - s.focus_started_at) / 60000);
      const text = await writeMessage(env, "focus", persona, prefs, now, { minutes });
      // 写不出来就不发，不用保底句替她说话。
      if (text) {
        const sent = await deliver(env, "focus", text, now, persona);
        report.focus = { cheer: true, text, pushes: sent.pushes };
      } else report.focus = { cheer: false };
    }
  }

  // 3. 早安 / 晚安 / 1 小时没理她。
  const recent = (persona && persona.recent) || [];
  const lastUser = [...recent].reverse().find((m) => m.role === "user");
  let action = decide(s, prefs, now, { hasPersona: Boolean(persona), lastUserText: lastUser && lastUser.content });
  if (focusing && action && action.kind === "ping") action = null; // 他在专注，不去打扰
  if (action) {
    let claimed = false;
    if (action.kind === "morning") {
      const res = await env.DB.prepare(
        "UPDATE state SET morning_date = ?1 WHERE id = 1 AND (morning_date IS NULL OR morning_date <> ?1)",
      )
        .bind(action.date)
        .run();
      claimed = res.meta.changes === 1;
    } else if (action.kind === "night") {
      const res = await env.DB.prepare(
        "UPDATE state SET night_date = ?1, night_ts = ?2 WHERE id = 1 AND (night_date IS NULL OR night_date <> ?1)",
      )
        .bind(action.date, now)
        .run();
      claimed = res.meta.changes === 1;
    } else {
      const count = s.ping_date === action.date ? (s.ping_count || 0) + 1 : 1;
      const res = await env.DB.prepare(
        `UPDATE state SET ping_date = ?1, ping_count = ?2, last_proactive_at = ?3
         WHERE id = 1 AND last_user_at = ?4 AND (last_proactive_at IS NULL OR last_proactive_at < last_user_at)`,
      )
        .bind(action.date, count, now, s.last_user_at)
        .run();
      claimed = res.meta.changes === 1;
    }
    report.proactive = { ...action, claimed };
    if (claimed && action.send) {
      const idle = s.last_user_at ? Math.round((now - s.last_user_at) / 60000) : 0;
      const text = await writeMessage(env, action.kind, persona, prefs, now, { idle });
      const sent = await deliver(env, action.kind, text, now, persona);
      await env.DB.prepare(
        "UPDATE state SET unanswered = unanswered + 1, last_proactive_at = ?1 WHERE id = 1",
      )
        .bind(now)
        .run();
      report.proactive.text = text;
      report.proactive.pushes = sent.pushes;
      say(`proactive ${action.kind} sent`);
    }
  }

  // 4. 每天清一次旧收件箱和旧提醒（UTC 20:00，也就是北京时间凌晨 4 点那一分钟）。
  if (new Date(now).getUTCHours() === 20 && new Date(now).getUTCMinutes() === 0) {
    await cleanupOutbox(env, now);
  }
  return report;
}
