// 学习专注模式（后端这一半）。
// 网页开始 / 结束专注时调 /api/focus；定时任务每分钟看一眼：
//   - 专注期间不发「1 小时没理她」；
//   - 偶尔（默认专注满 45 分钟一次、之后每 45 分钟一次，一段专注最多 2 次）让她用自己的口吻加一句油，走推送和收件箱；
//   - 安静时段不加油；专注开着超过 8 小时（多半是忘了点结束）就当它结束了。
// 加油的话由模型按角色卡现写（proactive.js 的 writeMessage），这里不写任何台词。

import { MINUTE, HOUR } from "./schedule.js";

export const FOCUS_RULES = Object.freeze({ firstAfter: 45 * MINUTE, every: 45 * MINUTE, maxCheers: 2, stale: 8 * HOUR });

export function focusActive(s) {
  return Boolean(s && Number.isFinite(Number(s.focus_started_at)) && s.focus_started_at > 0);
}

// 现在该不该加油：返回 "cheer" / "stale" / null。quiet：现在是不是安静时段。
export function focusDecision(s, now, quiet, rules = FOCUS_RULES) {
  if (!focusActive(s)) return null;
  const started = Number(s.focus_started_at);
  if (now - started > rules.stale) return "stale";
  if (quiet) return null;
  const cheers = Number(s.focus_cheers) || 0;
  if (cheers >= rules.maxCheers) return null;
  if (now - started < rules.firstAfter) return null;
  // 上一次加油、或者他最近说过话以后，都要再隔一段。
  const last = Math.max(Number(s.focus_last_cheer_at) || 0, started, Number(s.last_user_at) || 0);
  if (now - last < (cheers ? rules.every : rules.firstAfter)) return null;
  return "cheer";
}

// 抢占这一次加油（同一分钟跑两次也只发一条）。
export async function claimCheer(env, s, now) {
  const res = await env.DB.prepare(
    `UPDATE state SET focus_cheers = focus_cheers + 1, focus_last_cheer_at = ?1
     WHERE id = 1 AND focus_started_at = ?2 AND focus_cheers = ?3`,
  )
    .bind(now, s.focus_started_at, Number(s.focus_cheers) || 0)
    .run();
  return res.meta.changes === 1;
}

export async function setFocus(env, active, now, startedAt) {
  await env.DB.prepare("INSERT OR IGNORE INTO state (id) VALUES (1)").run();
  if (active) {
    // 开始时间以网页为准（按钮或聊天里开始的那一刻），但不能是未来，也不能早于 8 小时前。
    let start = Number(startedAt);
    if (!Number.isFinite(start) || start > now || now - start > FOCUS_RULES.stale) start = now;
    await env.DB.prepare(
      "UPDATE state SET focus_started_at = ?1, focus_cheers = 0, focus_last_cheer_at = NULL WHERE id = 1",
    )
      .bind(Math.round(start))
      .run();
    return { active: true, startedAt: Math.round(start) };
  }
  await env.DB.prepare("UPDATE state SET focus_started_at = NULL, focus_cheers = 0, focus_last_cheer_at = NULL WHERE id = 1").run();
  return { active: false };
}
