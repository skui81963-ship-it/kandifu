// 第二版的时间规则测试：安静时段、早安晚安、「1 小时没理她只发一次」、重复提醒。
// 运行：node test-schedule.mjs
import assert from "node:assert/strict";
import { decide, localToUtc, nextRepeat, parseLocalSpec, inQuiet, lastOccurrence, normalizePrefs } from "./src/schedule.js";

const TZ = "Asia/Shanghai";
const at = (spec) => parseLocalSpec(spec, TZ).due; // 「2026-12-04 08:00」北京时间 → 时间戳
const MIN = 60 * 1000;
const prefs = { tz: TZ };
const P = { hasPersona: true };
let failed = 0;
function check(name, fn) {
  try {
    fn();
    console.log("  通过  " + name);
  } catch (err) {
    failed += 1;
    console.error("  失败  " + name);
    console.error(err);
  }
}

check("北京时间换算正确", () => {
  assert.equal(localToUtc("2026-12-04", "08:00", TZ), Date.UTC(2026, 11, 4, 0, 0));
  assert.equal(at("2026-12-04 00:30"), Date.UTC(2026, 11, 3, 16, 30));
});

check("安静时段跨午夜也算对", () => {
  assert.equal(inQuiet(60, "01:00", "08:00"), true);
  assert.equal(inQuiet(8 * 60, "01:00", "08:00"), false);
  assert.equal(inQuiet(23 * 60 + 30, "23:00", "07:00"), true);
  assert.equal(inQuiet(6 * 60, "23:00", "07:00"), true);
  assert.equal(inQuiet(12 * 60, "23:00", "07:00"), false);
});

check("lastOccurrence 取最近一次", () => {
  assert.equal(lastOccurrence(at("2026-12-04 07:00"), "08:00", TZ), at("2026-12-03 08:00"));
  assert.equal(lastOccurrence(at("2026-12-04 08:00"), "08:00", TZ), at("2026-12-04 08:00"));
});

check("设置会被校正", () => {
  const p = normalizePrefs({ tz: "Not/AZone", quiet_start: "25:00", idle_minutes: 1, daily_cap: 99 });
  assert.equal(p.tz, "Asia/Shanghai");
  assert.equal(p.quiet_start, "01:00");
  assert.equal(p.idle_minutes, 15);
  assert.equal(p.daily_cap, 20);
});

// ---------- 早安 ----------
check("08:00 安静时段结束：发早安", () => {
  const s = { last_user_at: at("2026-12-03 23:00") };
  assert.deepEqual(decide(s, prefs, at("2026-12-04 08:00"), P), { kind: "morning", date: "2026-12-04", send: true });
});
check("07:59 还在安静时段：什么都不做", () => {
  const s = { last_user_at: at("2026-12-03 20:00") };
  assert.equal(decide(s, prefs, at("2026-12-04 07:59"), P), null);
});
check("凌晨他自己说过话：早安只记下不发", () => {
  const s = { last_user_at: at("2026-12-04 07:10") };
  assert.equal(decide(s, prefs, at("2026-12-04 08:00"), P).send, false);
});
check("今天早安处理过就不再处理", () => {
  const s = { morning_date: "2026-12-04", last_user_at: at("2026-12-04 08:30"), last_proactive_at: at("2026-12-04 08:00") };
  assert.equal(decide(s, prefs, at("2026-12-04 08:31"), P), null);
});
check("连续 3 条没回：早安也不发", () => {
  const s = { unanswered: 3, last_user_at: at("2026-12-01 20:00") };
  assert.equal(decide(s, prefs, at("2026-12-04 08:00"), P).send, false);
});
check("没有云端人设：早安不发", () => {
  assert.equal(decide({}, prefs, at("2026-12-04 08:00"), { hasPersona: false }).send, false);
});
check("关掉早安：只记下不发", () => {
  assert.equal(decide({}, { ...prefs, morning_on: false }, at("2026-12-04 08:00"), P).send, false);
});
check("早安时间跟着安静时段结束走（改成 07:00）", () => {
  const r = decide({}, { ...prefs, quiet_end: "07:00" }, at("2026-12-04 07:00"), P);
  assert.equal(r.kind, "morning");
});

// ---------- 晚安 ----------
const dayDone = { morning_date: "2026-12-04" };
check("23:30 发晚安", () => {
  const s = { ...dayDone, last_user_at: at("2026-12-04 23:20"), last_proactive_at: at("2026-12-04 21:00") };
  assert.deepEqual(decide(s, prefs, at("2026-12-04 23:30"), P), { kind: "night", date: "2026-12-04", send: true });
});
check("他刚说过晚安：晚安只记下不发", () => {
  const s = { ...dayDone, last_user_at: at("2026-12-04 23:10") };
  assert.equal(decide(s, prefs, at("2026-12-04 23:30"), { ...P, lastUserText: "我去睡了，晚安" }).send, false);
});
check("晚安时间可以改", () => {
  const r = decide({ ...dayDone, last_user_at: at("2026-12-04 22:00"), last_proactive_at: at("2026-12-04 22:01") }, { ...prefs, night_at: "22:30" }, at("2026-12-04 22:30"), P);
  assert.equal(r.kind, "night");
});

// ---------- 1 小时没理她 ----------
const base = { ...dayDone, night_date: "2026-12-03", night_ts: at("2026-12-03 23:30") };
check("59 分钟：不发", () => {
  assert.equal(decide({ ...base, last_user_at: at("2026-12-04 14:00") }, prefs, at("2026-12-04 14:59"), P), null);
});
check("60 分钟：发一次", () => {
  assert.deepEqual(decide({ ...base, last_user_at: at("2026-12-04 14:00") }, prefs, at("2026-12-04 15:00"), P), {
    kind: "ping",
    date: "2026-12-04",
    send: true,
  });
});
check("发过以后他没回：不再发第二次", () => {
  const s = { ...base, last_user_at: at("2026-12-04 14:00"), last_proactive_at: at("2026-12-04 15:00"), unanswered: 1 };
  assert.equal(decide(s, prefs, at("2026-12-04 17:30"), P), null);
});
check("他回了又沉默 1 小时：可以再发", () => {
  const s = { ...base, last_user_at: at("2026-12-04 16:00"), last_proactive_at: at("2026-12-04 15:00"), ping_date: "2026-12-04", ping_count: 1 };
  assert.equal(decide(s, prefs, at("2026-12-04 17:00"), P).kind, "ping");
});
check("今天已经发了 4 条：不发", () => {
  const s = { ...base, last_user_at: at("2026-12-04 16:00"), ping_date: "2026-12-04", ping_count: 4 };
  assert.equal(decide(s, prefs, at("2026-12-04 17:00"), P), null);
});
check("昨天的计数不算今天", () => {
  const s = { ...base, last_user_at: at("2026-12-04 16:00"), ping_date: "2026-12-03", ping_count: 4 };
  assert.equal(decide(s, prefs, at("2026-12-04 17:00"), P).kind, "ping");
});
check("安静时段里不发", () => {
  const s = { ...base, morning_date: "2026-12-04", night_date: "2026-12-04", last_user_at: at("2026-12-04 23:50") };
  assert.equal(decide(s, prefs, at("2026-12-05 01:30"), P), null);
});
check("道过晚安后到早上都不发（就算 1 小时没说话）", () => {
  const s = { morning_date: "2026-12-04", night_date: "2026-12-04", night_ts: at("2026-12-04 23:30"), last_user_at: at("2026-12-04 23:40"), last_proactive_at: at("2026-12-04 23:30") };
  assert.equal(decide(s, prefs, at("2026-12-05 00:45"), P), null);
});
check("关掉主动消息：不发", () => {
  assert.equal(decide({ ...base, last_user_at: at("2026-12-04 14:00") }, { ...prefs, proactive_on: false }, at("2026-12-04 15:00"), P), null);
});
check("从没聊过：不发", () => {
  assert.equal(decide({ ...base }, prefs, at("2026-12-04 15:00"), P), null);
});
check("沉默时长可以改成 30 分钟", () => {
  assert.equal(decide({ ...base, last_user_at: at("2026-12-04 14:00") }, { ...prefs, idle_minutes: 30 }, at("2026-12-04 14:30"), P).kind, "ping");
});

// ---------- 重复提醒 ----------
check("每天重复：下一天同一时间", () => {
  const r = { repeat: "daily", hm: "08:00", tz: TZ, due_utc: at("2026-12-04 08:00") };
  assert.equal(nextRepeat(r, at("2026-12-04 08:00")), at("2026-12-05 08:00"));
});
check("工作日：周五之后是周一", () => {
  const r = { repeat: "weekdays", hm: "07:30", tz: TZ, due_utc: at("2026-12-04 07:30") }; // 2026-12-04 是周五
  assert.equal(nextRepeat(r, at("2026-12-04 07:30")), at("2026-12-07 07:30"));
});
check("每周：加 7 天", () => {
  const r = { repeat: "weekly", hm: "20:00", tz: TZ, due_utc: at("2026-12-04 20:00") };
  assert.equal(nextRepeat(r, at("2026-12-04 20:00")), at("2026-12-11 20:00"));
});
check("一次性：没有下一次", () => {
  assert.equal(nextRepeat({ repeat: "once", hm: "08:00", tz: TZ, due_utc: 0 }, 0), null);
});
check("错过很多天的每日提醒：跳到未来", () => {
  const r = { repeat: "daily", hm: "08:00", tz: TZ, due_utc: at("2026-11-01 08:00") };
  assert.equal(nextRepeat(r, at("2026-12-04 09:00")), at("2026-12-05 08:00"));
});
check("夏令时时区也能换算（洛杉矶）", () => {
  const due = parseLocalSpec("2026-07-01 09:00", "America/Los_Angeles").due;
  assert.equal(due, Date.UTC(2026, 6, 1, 16, 0));
});

if (failed) {
  console.error(`\n${failed} 项没通过。`);
  process.exit(1);
}
console.log("\n时间规则测试全部通过。");
