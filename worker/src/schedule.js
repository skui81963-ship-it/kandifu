// 时间和「该不该主动说话」的判断。这里全是纯函数，不碰数据库，方便测试。
// 所有时间戳都是毫秒（UTC）；「几点」都按用户自己的时区算。

export const DEFAULT_PREFS = Object.freeze({
  tz: "Asia/Shanghai",
  quiet_start: "01:00",
  quiet_end: "08:00", // 早安时间 = 安静时段结束
  night_at: "23:30",
  idle_minutes: 60,
  daily_cap: 4, // 每天「1 小时没理她」的主动消息最多几条
  unanswered_cap: 3, // 连续几条没被回复，就先不再主动说（提醒除外）
  proactive_on: true,
  morning_on: true,
  night_on: true,
});

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export function validTimeZone(tz) {
  if (typeof tz !== "string" || !tz || tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function parseHM(value) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(value || "").trim());
  if (!match) return null;
  const h = Number(match[1]);
  const m = Number(match[2]);
  if (h > 23 || m > 59) return null;
  return h * 60 + m;
}

function pad(n) {
  return String(n).padStart(2, "0");
}

export function normalizePrefs(input, base = DEFAULT_PREFS) {
  const src = input && typeof input === "object" ? input : {};
  const out = { ...DEFAULT_PREFS, ...base };
  if (validTimeZone(src.tz)) out.tz = src.tz;
  for (const key of ["quiet_start", "quiet_end", "night_at"]) {
    const minutes = parseHM(src[key]);
    if (minutes !== null) out[key] = pad(Math.floor(minutes / 60)) + ":" + pad(minutes % 60);
  }
  const ints = { idle_minutes: [15, 24 * 60], daily_cap: [0, 20], unanswered_cap: [1, 20] };
  for (const [key, [lo, hi]] of Object.entries(ints)) {
    const n = Number(src[key]);
    if (Number.isFinite(n)) out[key] = Math.min(hi, Math.max(lo, Math.round(n)));
  }
  for (const key of ["proactive_on", "morning_on", "night_on"]) {
    if (typeof src[key] === "boolean") out[key] = src[key];
  }
  return out;
}

const partsCache = new Map();
function formatter(tz) {
  if (!partsCache.has(tz)) {
    partsCache.set(
      tz,
      new Intl.DateTimeFormat("en-US", {
        timeZone: tz,
        hourCycle: "h23",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        weekday: "short",
      }),
    );
  }
  return partsCache.get(tz);
}

const WEEKDAYS = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

// 某一刻在用户时区里是几月几号几点。
export function localParts(ts, tz) {
  const bag = {};
  for (const part of formatter(tz).formatToParts(new Date(ts))) bag[part.type] = part.value;
  const hh = Number(bag.hour) % 24;
  const mm = Number(bag.minute);
  return {
    y: Number(bag.year),
    mo: Number(bag.month),
    d: Number(bag.day),
    hh,
    mm,
    ss: Number(bag.second),
    minutes: hh * 60 + mm,
    weekday: WEEKDAYS[bag.weekday],
    date: `${bag.year}-${bag.month}-${bag.day}`,
  };
}

export function localDate(ts, tz) {
  return localParts(ts, tz).date;
}

// 用户时区里的「某天几点」对应哪一刻（UTC 毫秒）。夏令时跳过的时刻会往后挪。
export function localToUtc(dateStr, hm, tz) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr || ""));
  const minutes = parseHM(hm);
  if (!match || minutes === null) return null;
  const wanted = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), Math.floor(minutes / 60), minutes % 60);
  let guess = wanted;
  for (let i = 0; i < 3; i += 1) {
    const p = localParts(guess, tz);
    const seen = Date.UTC(p.y, p.mo - 1, p.d, p.hh, p.mm);
    const diff = wanted - seen;
    if (diff === 0) break;
    guess += diff;
  }
  return guess;
}

export function addDays(dateStr, n) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
}

// 最近一次（不晚于 ts）的本地 hm 时刻。
export function lastOccurrence(ts, hm, tz) {
  const today = localDate(ts, tz);
  const candidate = localToUtc(today, hm, tz);
  return candidate <= ts ? candidate : localToUtc(addDays(today, -1), hm, tz);
}

export function inQuiet(minutes, quietStart, quietEnd) {
  const qs = parseHM(quietStart);
  const qe = parseHM(quietEnd);
  if (qs === null || qe === null || qs === qe) return false;
  return qs < qe ? minutes >= qs && minutes < qe : minutes >= qs || minutes < qe;
}

export const REPEATS = ["once", "daily", "weekdays", "weekly"];

// 「2026-12-04 08:00」这种本地时间 → 提醒记录要的字段。
export function parseLocalSpec(spec, tz) {
  const match = /^(\d{4}-\d{2}-\d{2})[ T](\d{1,2}:\d{2})$/.exec(String(spec || "").trim());
  if (!match) return null;
  const due = localToUtc(match[1], match[2], tz);
  if (due === null) return null;
  const minutes = parseHM(match[2]);
  return { due, hm: pad(Math.floor(minutes / 60)) + ":" + pad(minutes % 60) };
}

// 重复提醒的下一次（一定晚于 now）。
export function nextRepeat(reminder, now) {
  const { repeat, hm, tz } = reminder;
  if (!REPEATS.includes(repeat) || repeat === "once") return null;
  let date = localDate(reminder.due_utc, tz);
  for (let i = 0; i < 400; i += 1) {
    date = addDays(date, repeat === "weekly" ? 7 : 1);
    const due = localToUtc(date, hm, tz);
    if (repeat === "weekdays") {
      const wd = localParts(due, tz).weekday;
      if (wd === 0 || wd === 6) continue;
    }
    if (due > now) return due;
  }
  return null;
}

const GOODNIGHT = /晚安|睡了|去睡|睡觉|睡啦|good ?night/i;

// 这一分钟要不要主动说话。一次最多做一件事。
// s：state 表那一行；ctx：{ hasPersona, lastUserText }。
// 返回 null，或 { kind: "morning" | "night" | "ping", send: bool, date? }。
// send 为 false 时只记下「今天这件事已经处理过了」，不发消息。
export function decide(s, prefsInput, now, ctx = {}) {
  const prefs = normalizePrefs(prefsInput);
  const tz = prefs.tz;
  const p = localParts(now, tz);
  const quiet = inQuiet(p.minutes, prefs.quiet_start, prefs.quiet_end);
  const quietEndTs = lastOccurrence(now, prefs.quiet_end, tz);
  const quietStartTs = lastOccurrence(now, prefs.quiet_start, tz);
  const unansweredOk = (s.unanswered || 0) < prefs.unanswered_cap;
  const hasPersona = Boolean(ctx.hasPersona);

  // 早安：安静时段结束后 3 小时内，今天还没处理过。
  // 安静时段开始以后他已经说过话了，就不再道早安（只记下今天处理过）。
  const morningDate = localDate(quietEndTs, tz);
  if (!quiet && now - quietEndTs < 3 * HOUR && s.morning_date !== morningDate) {
    const talked = Boolean(s.last_user_at && s.last_user_at >= quietStartTs);
    return {
      kind: "morning",
      date: morningDate,
      send: prefs.morning_on && hasPersona && unansweredOk && !talked,
    };
  }

  // 晚安：到点后 90 分钟内，今天还没处理过。他刚说过晚安就不重复。
  const nightTs = lastOccurrence(now, prefs.night_at, tz);
  const nightDate = localDate(nightTs, tz);
  if (prefs.night_on && now - nightTs < 90 * MINUTE && s.night_date !== nightDate) {
    const saidGoodnight = Boolean(
      s.last_user_at && now - s.last_user_at < HOUR && GOODNIGHT.test(String(ctx.lastUserText || "")),
    );
    return { kind: "night", date: nightDate, send: hasPersona && unansweredOk && !saidGoodnight };
  }

  // 1 小时没理她：只发一次，直到他再说话。
  if (!prefs.proactive_on || !hasPersona || quiet || !s.last_user_at) return null;
  if (now - s.last_user_at < prefs.idle_minutes * MINUTE) return null;
  if (s.last_proactive_at && s.last_proactive_at >= s.last_user_at) return null;
  if (!unansweredOk) return null;
  const todayCount = s.ping_date === p.date ? s.ping_count || 0 : 0;
  if (todayCount >= prefs.daily_cap) return null;
  // 道过晚安以后，到早上安静时段结束前都不用「1 小时」打扰。
  if (s.night_ts && s.night_ts >= quietEndTs) return null;
  return { kind: "ping", date: p.date, send: true };
}

export function describeLocal(ts, tz) {
  const p = localParts(ts, tz);
  const names = ["日", "一", "二", "三", "四", "五", "六"];
  return `${p.date} ${pad(p.hh)}:${pad(p.mm)} 星期${names[p.weekday]}`;
}

export { MINUTE, HOUR, DAY };
