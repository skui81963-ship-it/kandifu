// 健身记录：接收 iPhone 快捷指令从「健康」里读到的数据，存进 D1，并在聊天时把摘要交给她。
//
// 接口（都在 /api/ 下）：
//   POST   /api/health-data          快捷指令上传。认 X-Health-Token（HEALTH_TOKEN），也认访问口令。
//   GET    /api/fitness?days=14      网页读最近几天（认访问口令）
//   POST   /api/fitness/workout      手动补记一次运动（认访问口令）
//   DELETE /api/fitness/workout/:id  删除一条运动（认访问口令）
//
// 这个文件不依赖别的业务代码，index.js 只在三个地方调用它。
// 没有 D1 绑定（env.DB）时，所有接口返回 503，聊天也不受影响。

const DEFAULT_TZ = "Asia/Shanghai";
const MAX_BODY = 60000;

// ───────────────────────── 小工具 ─────────────────────────

function enc(text) {
  return new TextEncoder().encode(String(text));
}

async function sha(text) {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", enc(text)));
  return bytes;
}

// 比较两个口令：先各自变成固定长度的摘要，比较时间和对了几位无关。
export async function safeEqual(a, b) {
  const [x, y] = await Promise.all([sha(a), sha(b)]);
  let diff = 0;
  for (let i = 0; i < x.length; i += 1) diff |= x[i] ^ y[i];
  return diff === 0;
}

async function shortId(prefix, text) {
  const bytes = await sha(text);
  let hex = "";
  for (let i = 0; i < 8; i += 1) hex += bytes[i].toString(16).padStart(2, "0");
  return prefix + hex;
}

function pad(n) {
  return String(n).padStart(2, "0");
}

export function todayIn(tz, now) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz || DEFAULT_TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(now));
  return parts; // en-CA 就是 2026-12-03 这种格式
}

export function addDays(dateStr, delta) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + delta));
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
}

// 认得 2026-12-03、2026/12/3、2026年12月3日，以及带时间的 ISO 字符串。认不出返回 null。
export function parseDate(value) {
  const match = /(\d{4})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})/.exec(String(value == null ? "" : value));
  if (!match) return null;
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  const t = new Date(Date.UTC(y, m - 1, d));
  if (t.getUTCMonth() !== m - 1) return null;
  return `${y}-${pad(m)}-${pad(d)}`;
}

// 快捷指令传来的数字常常是文字：「8,532」「8532 步」「58 次/分」。把第一个数字拿出来。
export function parseNumber(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string") return null;
  const cleaned = value.replace(/(\d),(?=\d{3}(\D|$))/g, "$1").replace(/，/g, "");
  const match = /-?\d+(?:\.\d+)?/.exec(cleaned);
  return match ? Number(match[0]) : null;
}

// 把「32 分钟」「1小时5分」「1:05:00」「32」统一成分钟。纯数字按 defaultUnit（min / h / s）算。
// 「45:00」这种两段的写法：clock2 = "ms" 当分:秒（运动时长），"hm" 当时:分（睡眠）。
export function parseMinutes(value, defaultUnit = "min", clock2 = "hm") {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    return toMinutes(value, defaultUnit);
  }
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!text) return null;
  const clock = /^(\d{1,3}):(\d{2})(?::(\d{2}))?$/.exec(text);
  if (clock) {
    if (clock[3] !== undefined) return Number(clock[1]) * 60 + Number(clock[2]) + Number(clock[3]) / 60;
    return clock2 === "ms" ? Number(clock[1]) + Number(clock[2]) / 60 : Number(clock[1]) * 60 + Number(clock[2]);
  }
  const cleaned = text.replace(/(\d),(?=\d{3}(\D|$))/g, "$1");
  const unitRe = /(\d+(?:\.\d+)?)\s*(小时|时|hours?|hrs?|h|分钟|分|minutes?|mins?|m|秒钟|秒|seconds?|secs?|s)(?![a-z])/gi;
  let total = 0;
  let hit = false;
  let m = unitRe.exec(cleaned);
  while (m) {
    hit = true;
    const n = Number(m[1]);
    const u = m[2].toLowerCase();
    if (/^(小时|时|h)/.test(u)) total += n * 60;
    else if (/^(分|m)/.test(u)) total += n;
    else total += n / 60;
    m = unitRe.exec(cleaned);
  }
  if (hit) return total;
  const n = parseNumber(cleaned);
  return n == null ? null : toMinutes(n, defaultUnit);
}

function toMinutes(n, unit) {
  if (unit === "h") return n * 60;
  if (unit === "s") return n / 60;
  return n;
}

function inRange(n, lo, hi) {
  return typeof n === "number" && Number.isFinite(n) && n >= lo && n <= hi;
}

function round(n, digits) {
  const k = 10 ** digits;
  return Math.round(n * k) / k;
}

function cleanText(value, max) {
  const text = String(value == null ? "" : value).replace(/\s+/g, " ").trim();
  return text.length > max ? text.slice(0, max) : text;
}

const TYPE_NAMES = {
  running: "跑步",
  walking: "步行",
  cycling: "骑行",
  swimming: "游泳",
  yoga: "瑜伽",
  hiking: "徒步",
  hiit: "高强度间歇训练",
  "high intensity interval training": "高强度间歇训练",
  "traditional strength training": "力量训练",
  "functional strength training": "力量训练",
  "strength training": "力量训练",
  elliptical: "椭圆机",
  rowing: "划船",
  dance: "舞蹈",
  pilates: "普拉提",
  "core training": "核心训练",
  "mixed cardio": "有氧训练",
  cooldown: "放松",
  "other": "其他运动",
};

export function normalizeType(value) {
  const text = cleanText(value, 20);
  if (!text) return "";
  return TYPE_NAMES[text.toLowerCase()] || text;
}

// ───────────────────────── 读懂上传的数据 ─────────────────────────

// 每个字段认哪些名字（小写后比较）。英文名是正式的，别的是容错，防止快捷指令里手滑。
const DAILY_FIELDS = [
  { col: "steps", names: ["steps", "step_count", "步数"], lo: 0, hi: 200000, digits: 0, cumulative: true },
  { col: "active_kcal", names: ["active_kcal", "active_energy", "active_energy_kcal", "活动能量", "活动千卡"], lo: 0, hi: 20000, digits: 0, cumulative: true },
  { col: "exercise_min", names: ["exercise_min", "exercise_minutes", "exercise_time", "锻炼分钟", "锻炼时间"], lo: 0, hi: 1440, digits: 0, cumulative: true, minutes: "min" },
  { col: "stand_hours", names: ["stand_hours", "站立小时"], lo: 0, hi: 24, digits: 0, cumulative: true },
  { col: "distance_km", names: ["distance_km", "distance", "距离"], lo: 0, hi: 500, digits: 2, cumulative: true },
  { col: "resting_hr", names: ["resting_hr", "resting_heart_rate", "静息心率"], lo: 20, hi: 220, digits: 0 },
  { col: "avg_hr", names: ["avg_hr", "average_heart_rate", "avg_heart_rate", "heart_rate", "平均心率", "心率"], lo: 20, hi: 250, digits: 0 },
  { col: "sleep_min", names: ["sleep_hours", "sleep_minutes", "sleep", "睡眠", "睡眠小时"], lo: 1, hi: 1440, digits: 0 },
  { col: "weight_kg", names: ["weight_kg", "weight", "body_mass", "体重"], lo: 20, hi: 400, digits: 1 },
];
export const DAILY_COLUMNS = DAILY_FIELDS.map((f) => f.col);
const CUMULATIVE = new Set(DAILY_FIELDS.filter((f) => f.cumulative).map((f) => f.col));

function pick(body, names) {
  for (const key of Object.keys(body)) {
    if (names.includes(key.trim().toLowerCase())) return { key, value: body[key] };
  }
  return null;
}

function weightKg(value) {
  const n = parseNumber(value);
  if (n == null) return null;
  const text = typeof value === "string" ? value : "";
  if (/斤/.test(text)) return n / 2;
  if (/lb|磅|pound/i.test(text)) return n * 0.45359237;
  if (/\bg\b|克(?!拉)/i.test(text) && !/千克|公斤|kg/i.test(text)) return n / 1000;
  return n;
}

function sleepMinutes(key, value) {
  const defaultUnit = /minute|min/i.test(key) ? "min" : "h";
  const n = parseMinutes(value, defaultUnit);
  if (n == null) return null;
  // 单位没写、数字又大于 24：不可能是 24 小时以上的睡眠，当成分钟。
  if (defaultUnit === "h" && typeof value !== "string" && n > 24 * 60) return n / 60;
  if (defaultUnit === "h" && typeof value === "string" && !/[a-z小时分秒时:]/i.test(value)) {
    const plain = parseNumber(value);
    if (plain != null && plain > 24) return plain;
  }
  return n;
}

export function normalizeDaily(body) {
  const out = {};
  const ignored = [];
  for (const field of DAILY_FIELDS) {
    const hit = pick(body, field.names);
    if (!hit || hit.value === null || hit.value === "" || hit.value === undefined) continue;
    let n;
    if (field.col === "weight_kg") n = weightKg(hit.value);
    else if (field.col === "sleep_min") n = sleepMinutes(hit.key, hit.value);
    else if (field.minutes) n = parseMinutes(hit.value, field.minutes);
    else n = parseNumber(hit.value);
    if (n == null) {
      ignored.push(hit.key);
      continue;
    }
    // 0 对步数、能量这类「当天累计」是正常值；心率、睡眠、体重的范围不含 0，等于没读到，丢掉。
    if (!inRange(n, field.lo, field.hi)) {
      ignored.push(hit.key);
      continue;
    }
    out[field.col] = round(n, field.digits);
  }
  return { values: out, ignored };
}

function lineToWorkout(line) {
  const parts = String(line)
    .split(/[|｜,，\t;；]/)
    .map((p) => p.trim());
  if (!parts[0]) return null;
  return {
    type: parts[0],
    duration: parts[1],
    kcal: parts[2],
    distance_km: parts[3],
    start: parts[4],
  };
}

function workoutList(raw) {
  if (Array.isArray(raw)) {
    return raw.flatMap((item) => {
      if (typeof item === "string") return item.split(/\r?\n/).map(lineToWorkout).filter(Boolean);
      return item && typeof item === "object" ? [item] : [];
    });
  }
  if (typeof raw === "string") return raw.split(/\r?\n/).map(lineToWorkout).filter(Boolean);
  return [];
}

function field(obj, names) {
  for (const key of Object.keys(obj)) {
    if (names.includes(key.trim().toLowerCase())) return obj[key];
  }
  return undefined;
}

// 每一项运动变成统一格式。不合格的丢掉。
export async function normalizeWorkouts(raw, fallbackDate, source) {
  const out = [];
  const skipped = [];
  for (const item of workoutList(raw).slice(0, 30)) {
    const type = normalizeType(field(item, ["type", "类型", "name", "运动"]));
    const duration = parseMinutes(field(item, ["duration_min", "duration", "minutes", "时长", "持续时间"]), "min", "ms");
    const kcal = parseNumber(field(item, ["kcal", "calories", "energy", "active_energy", "千卡", "能量"]));
    const distance = parseNumber(field(item, ["distance_km", "distance", "距离"]));
    const avgHr = parseNumber(field(item, ["avg_hr", "average_heart_rate", "平均心率"]));
    const startRaw = field(item, ["start", "start_at", "开始"]);
    const note = cleanText(field(item, ["note", "备注"]), 80);
    const startDate = parseDate(startRaw) || parseDate(field(item, ["date", "日期"]));
    const date = startDate || fallbackDate;
    if (!type || !inRange(duration, 0.5, 1440)) {
      skipped.push(type || "（没写类型）");
      continue;
    }
    const startAt = startRaw ? cleanText(startRaw, 40) : "";
    const row = {
      date,
      type,
      duration_min: round(duration, 1),
      kcal: inRange(kcal, 0, 20000) ? round(kcal, 0) : null,
      distance_km: inRange(distance, 0, 500) ? round(distance, 2) : null,
      avg_hr: inRange(avgHr, 20, 250) ? round(avgHr, 0) : null,
      start_at: startAt || null,
      note,
      source,
    };
    // 同一次运动重复上传 id 相同：有开始时间就用开始时间，没有就用日期+类型+分钟数。
    row.id = await shortId(
      source === "manual" ? "m" : "w",
      [date, type, startAt || Math.round(duration), source === "manual" ? note : ""].join("|"),
    );
    out.push(row);
  }
  return { rows: out, skipped };
}

// ───────────────────────── 数据库 ─────────────────────────

let schemaReady = false;

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS fitness_daily (date TEXT PRIMARY KEY, steps INTEGER, active_kcal REAL, exercise_min REAL, stand_hours REAL, distance_km REAL, resting_hr REAL, avg_hr REAL, sleep_min REAL, weight_kg REAL, updated_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS fitness_workouts (id TEXT PRIMARY KEY, date TEXT NOT NULL, type TEXT NOT NULL, duration_min REAL, kcal REAL, distance_km REAL, avg_hr REAL, start_at TEXT, note TEXT, source TEXT NOT NULL DEFAULT 'watch', created_at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS fitness_workouts_date ON fitness_workouts (date)`,
  `CREATE TABLE IF NOT EXISTS fitness_meta (id INTEGER PRIMARY KEY CHECK (id = 1), last_sync_at INTEGER, last_sync_count INTEGER)`,
  `INSERT OR IGNORE INTO fitness_meta (id) VALUES (1)`,
];

// 和 migrations/0002_fitness.sql 一致。正常情况下迁移已经建好表，这里只是兜底。
export async function ensureSchema(env) {
  if (schemaReady) return;
  await env.DB.batch(SCHEMA.map((sql) => env.DB.prepare(sql)));
  schemaReady = true;
}

export function resetSchemaCache() {
  schemaReady = false;
}

export async function saveDaily(env, date, values, now) {
  const cols = Object.keys(values);
  if (!cols.length) return;
  const insertCols = ["date", ...cols, "updated_at"];
  const marks = insertCols.map(() => "?").join(", ");
  const updates = cols.map((c) => {
    if (CUMULATIVE.has(c)) {
      // 当天累计的数字只增不减：快捷指令偶尔读到 0 或旧值，不会把已有的好数据盖掉。
      return `${c} = CASE WHEN ${c} IS NULL THEN excluded.${c} WHEN excluded.${c} > ${c} THEN excluded.${c} ELSE ${c} END`;
    }
    return `${c} = excluded.${c}`;
  });
  updates.push("updated_at = excluded.updated_at");
  const sql = `INSERT INTO fitness_daily (${insertCols.join(", ")}) VALUES (${marks}) ON CONFLICT(date) DO UPDATE SET ${updates.join(", ")}`;
  await env.DB.prepare(sql)
    .bind(date, ...cols.map((c) => values[c]), now)
    .run();
}

export async function saveWorkouts(env, rows, now) {
  if (!rows.length) return;
  const stmt = env.DB.prepare(
    `INSERT INTO fitness_workouts (id, date, type, duration_min, kcal, distance_km, avg_hr, start_at, note, source, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET duration_min = excluded.duration_min, kcal = excluded.kcal,
       distance_km = excluded.distance_km, avg_hr = excluded.avg_hr`,
  );
  await env.DB.batch(
    rows.map((r) =>
      stmt.bind(r.id, r.date, r.type, r.duration_min, r.kcal, r.distance_km, r.avg_hr, r.start_at, r.note, r.source, now),
    ),
  );
}

export async function readRange(env, fromDate, toDate) {
  const daily = await env.DB.prepare("SELECT * FROM fitness_daily WHERE date >= ? AND date <= ? ORDER BY date DESC")
    .bind(fromDate, toDate)
    .all();
  const workouts = await env.DB.prepare(
    "SELECT * FROM fitness_workouts WHERE date >= ? AND date <= ? ORDER BY date DESC, created_at DESC",
  )
    .bind(fromDate, toDate)
    .all();
  const meta = await env.DB.prepare("SELECT last_sync_at, last_sync_count FROM fitness_meta WHERE id = 1").first();
  return {
    daily: daily.results || [],
    workouts: workouts.results || [],
    lastSyncAt: (meta && meta.last_sync_at) || null,
  };
}

// ───────────────────────── 聊天里的摘要 ─────────────────────────

const RELEVANT = new RegExp(
  [
    "运动|健身|锻炼|训练|workout",
    "跑步|慢跑|晨跑|夜跑|长跑|跑完步|跑了[一二两三四五六七八九十\\d.]+\\s*(公里|km|千米|圈|分钟|个)",
    "步数|走了[一二两三四五六七八九十\\d]|散步|健走",
    "心率|睡眠|睡了|睡得|失眠|熬夜",
    "体重|减肥|减脂|增肌|瘦了|胖了|卡路里|千卡|消耗",
    "手表|apple\\s*watch|健康数据",
    "游泳|骑车|骑行|瑜伽|俯卧撑|深蹲|撸铁|力量|有氧|爬山|徒步|打球|篮球|羽毛球|乒乓|足球|网球|拉伸|热身|普拉提|跳绳|引体",
    "(练|游|骑)完|练了|练腿|练胸|练背|肌肉|腿酸|腿疼",
  ].join("|"),
  "i",
);

// 最近两句用户的话里提到了运动或身体状态，才把数据塞进提示。
export function isFitnessRelevant(messages) {
  if (!Array.isArray(messages)) return false;
  const users = messages.filter((m) => m && m.role === "user").slice(-2);
  return users.some((m) => RELEVANT.test(String(m.content || "")));
}

function fmtDay(row, workoutsOfDay) {
  const bits = [];
  if (row) {
    if (row.steps != null) bits.push(`步数${row.steps}`);
    if (row.active_kcal != null) bits.push(`活动${Math.round(row.active_kcal)}千卡`);
    if (row.exercise_min != null) bits.push(`锻炼${Math.round(row.exercise_min)}分钟`);
    if (row.distance_km != null) bits.push(`${row.distance_km}公里`);
    if (row.resting_hr != null) bits.push(`静息心率${Math.round(row.resting_hr)}`);
    if (row.avg_hr != null) bits.push(`平均心率${Math.round(row.avg_hr)}`);
    if (row.sleep_min != null) bits.push(`睡眠${(row.sleep_min / 60).toFixed(1)}小时`);
    if (row.weight_kg != null) bits.push(`体重${row.weight_kg}kg`);
  }
  const ws = (workoutsOfDay || []).map((w) => {
    const extra = [w.duration_min != null ? `${Math.round(w.duration_min)}分钟` : "", w.kcal != null ? `${Math.round(w.kcal)}千卡` : ""]
      .filter(Boolean)
      .join("，");
    return `${w.type}${extra ? "（" + extra + "）" : ""}${w.source === "manual" ? "[他自己说的]" : ""}`;
  });
  if (ws.length) bits.push("运动：" + ws.join("、"));
  return bits.join("，");
}

function avg(list) {
  const nums = list.filter((n) => typeof n === "number");
  return nums.length ? nums.reduce((a, b) => a + b, 0) / nums.length : null;
}

// 纯函数：把数据库里的行变成给模型看的几行字。today 是 YYYY-MM-DD。
export function summarize(data, today, days = 7) {
  const from = addDays(today, -(days - 1));
  const lines = [];
  const dailyBy = new Map(data.daily.map((r) => [r.date, r]));
  const wBy = new Map();
  for (const w of data.workouts) {
    if (!wBy.has(w.date)) wBy.set(w.date, []);
    wBy.get(w.date).push(w);
  }
  for (let i = 0; i < days; i += 1) {
    const date = addDays(today, -i);
    if (date < from) break;
    const text = fmtDay(dailyBy.get(date), wBy.get(date));
    if (text) lines.push(`${date.slice(5)}${i === 0 ? "（今天）" : ""}：${text}`);
  }
  const rows = data.daily.filter((r) => r.date >= from && r.date <= today);
  const parts = [];
  const steps = avg(rows.map((r) => r.steps));
  const sleep = avg(rows.map((r) => r.sleep_min));
  const rhr = avg(rows.map((r) => r.resting_hr));
  const exMin = avg(rows.map((r) => r.exercise_min));
  if (steps != null) parts.push(`日均步数${Math.round(steps)}`);
  if (exMin != null) parts.push(`日均锻炼${Math.round(exMin)}分钟`);
  if (sleep != null) parts.push(`平均睡眠${(sleep / 60).toFixed(1)}小时`);
  if (rhr != null) parts.push(`平均静息心率${Math.round(rhr)}`);
  const count = data.workouts.filter((w) => w.date >= from && w.date <= today).length;
  parts.push(`运动${count}次`);
  return { lines, tail: `最近${days}天：${parts.join("，")}` };
}

const MARKER_HELP =
  "他告诉你他做了某项运动、而下面的手表数据里没有时（比如没戴手表），在回复最后单独一行写标记 [[workout:YYYY-MM-DD|运动类型|分钟|千卡|备注]]，千卡和备注不知道就留空，例如 [[workout:2026-12-03|俯卧撑|10||两组]]。手表已经同步过的运动不要再记一遍。";

const FITNESS_HEAD =
  "【他的运动数据】来自他的 Apple Watch，通过快捷指令同步。这是你想关心他时看的一眼。不要把这些数字念成报告，最多自然提一两点；不想提就当没看过。不要评判身材，不要催他练，不要给医疗诊断。今天的数字可能还没同步完。";

// 最近 7 天的运动摘要。没有数据库、或读失败时返回空字符串。不看对话内容。
async function renderFitnessBlock(env, now) {
  if (!env || !env.DB) return "";
  try {
    await ensureSchema(env);
    const tz = env.FITNESS_TZ || DEFAULT_TZ;
    const today = todayIn(tz, now);
    const data = await readRange(env, addDays(today, -6), today);
    const { lines, tail } = summarize(data, today, 7);
    if (!lines.length) {
      return [FITNESS_HEAD, "手表数据：最近 7 天还没有收到（可能还没设置同步，或者这几天没同步）。不要编造数字。", MARKER_HELP].join("\n");
    }
    const sync = data.lastSyncAt ? `最近一次同步：${new Date(data.lastSyncAt).toISOString().slice(0, 16).replace("T", " ")} UTC。` : "";
    return [FITNESS_HEAD, ...lines, tail, sync, MARKER_HELP].filter(Boolean).join("\n");
  } catch (err) {
    console.log("fitnessPromptBlock", err && err.message);
    return "";
  }
}

// 旧的按话题附带。聊天不再用它把数字塞进每轮提示。
export async function fitnessPromptBlock(env, messages, now = Date.now()) {
  if (!env || !env.DB || !isFitnessRelevant(messages)) return "";
  return renderFitnessBlock(env, now);
}

// 她想关心时看的一眼。不看他这句有没有提到运动。
export async function fitnessGlance(env, now = Date.now()) {
  return renderFitnessBlock(env, now);
}

// ───────────────────────── 接口 ─────────────────────────

function isIngest(request, url) {
  return request.method === "POST" && url.pathname === "/api/health-data";
}

function headerToken(request) {
  const direct = request.headers.get("X-Health-Token");
  if (direct) return direct.trim();
  const auth = request.headers.get("Authorization") || "";
  const m = /^Bearer\s+(.+)$/i.exec(auth);
  return m ? m[1].trim() : "";
}

// 总闸（访问口令）的例外：上传接口带了对的 HEALTH_TOKEN，就不需要访问口令。
// 这个令牌只能往 /api/health-data 写数据，不能聊天，也不能读任何东西。
export async function healthTokenBypass(request, env, url) {
  if (!isIngest(request, url) || !env.HEALTH_TOKEN) return false;
  const given = headerToken(request);
  return Boolean(given) && (await safeEqual(given, env.HEALTH_TOKEN));
}

async function readJson(request) {
  const raw = await request.text();
  if (raw.length > MAX_BODY) return { error: "一次传得太多了。", status: 413 };
  if (!raw.trim()) return { error: "没有收到内容。", status: 400 };
  try {
    const body = JSON.parse(raw);
    if (!body || typeof body !== "object" || Array.isArray(body)) return { error: "内容要是一个字典（键和值）。", status: 400 };
    return { body };
  } catch {
    return { error: "我没看懂这包数据，它不是 JSON。检查「获取URL内容」的请求正文是不是选了 JSON。", status: 400 };
  }
}

function dateWindowOk(date, today) {
  return date <= addDays(today, 1) && date >= addDays(today, -400);
}

async function handleIngest(request, env, origin, json, now) {
  const parsed = await readJson(request);
  if (parsed.error) return json({ error: parsed.error }, parsed.status, origin);
  const tz = env.FITNESS_TZ || DEFAULT_TZ;
  const today = todayIn(tz, now);
  const body = parsed.body;
  const dateRaw = pick(body, ["date", "日期"]);
  const date = dateRaw ? parseDate(dateRaw.value) : today;
  if (!date || !dateWindowOk(date, today)) {
    return json({ error: "日期看不懂或不合理，请用 2026-12-03 这样的格式。", got: cleanText(dateRaw && dateRaw.value, 40) }, 400, origin);
  }
  const daily = normalizeDaily(body);
  const wRaw = pick(body, ["workouts", "运动"]);
  const workouts = wRaw ? await normalizeWorkouts(wRaw.value, date, "watch") : { rows: [], skipped: [] };
  if (!Object.keys(daily.values).length && !workouts.rows.length) {
    return json(
      {
        error: "没有认出任何有用的数据。",
        keys: Object.keys(body).slice(0, 20),
        hint: "字典里至少要有 steps、active_energy、exercise_minutes、resting_hr、avg_hr、sleep_hours、weight_kg、workouts 其中一个，名字要完全一样。",
        ignored: daily.ignored,
      },
      422,
      origin,
    );
  }
  await ensureSchema(env);
  await saveDaily(env, date, daily.values, now);
  await saveWorkouts(env, workouts.rows, now);
  await env.DB.prepare("UPDATE fitness_meta SET last_sync_at = ?, last_sync_count = ? WHERE id = 1")
    .bind(now, Object.keys(daily.values).length + workouts.rows.length)
    .run();
  return json(
    {
      ok: true,
      date,
      saved: Object.keys(daily.values),
      workouts: workouts.rows.length,
      ignored: [...daily.ignored, ...workouts.skipped.map((t) => "workout:" + t)],
    },
    200,
    origin,
  );
}

async function handleManualWorkout(request, env, origin, json, now) {
  const parsed = await readJson(request);
  if (parsed.error) return json({ error: parsed.error }, parsed.status, origin);
  const tz = env.FITNESS_TZ || DEFAULT_TZ;
  const today = todayIn(tz, now);
  const body = parsed.body;
  const date = body.date ? parseDate(body.date) : today;
  if (!date || !dateWindowOk(date, today)) return json({ error: "日期不合理。" }, 400, origin);
  const { rows } = await normalizeWorkouts([{ ...body, date }], date, "manual");
  if (!rows.length) return json({ error: "要写运动类型，和大于 0 的分钟数。" }, 400, origin);
  await ensureSchema(env);
  await saveWorkouts(env, rows, now);
  return json({ ok: true, workout: rows[0] }, 200, origin);
}

export async function handleFitness(request, env, url, origin, json, now = Date.now()) {
  const path = url.pathname;
  const mine = path === "/api/health-data" || path === "/api/fitness" || path.startsWith("/api/fitness/");
  if (!mine) return null;
  if (!env.DB) {
    return json({ error: "后端还没有开启数据库，健身记录暂时用不了。", code: "no_db" }, 503, origin);
  }

  if (isIngest(request, url)) {
    // 总闸已经放行了「口令对」或「令牌对」的请求。本地没设任何口令时也放行。
    // 这里再核一遍：设了 HEALTH_TOKEN 或 ACCESS_CODE 的话，至少要有一个对。
    if (env.HEALTH_TOKEN || env.ACCESS_CODE) {
      const tokenOk = env.HEALTH_TOKEN && headerToken(request) && (await safeEqual(headerToken(request), env.HEALTH_TOKEN));
      const code = request.headers.get("X-Access-Code") || "";
      const codeOk = env.ACCESS_CODE && code && (await safeEqual(code, env.ACCESS_CODE));
      if (!tokenOk && !codeOk) {
        return json({ error: headerToken(request) || code ? "令牌不对。" : "需要令牌。", code: "health_token" }, 401, origin);
      }
    }
    return handleIngest(request, env, origin, json, now);
  }

  if (request.method === "GET" && path === "/api/fitness") {
    const days = Math.min(60, Math.max(1, Math.floor(Number(url.searchParams.get("days")) || 14)));
    const tz = env.FITNESS_TZ || DEFAULT_TZ;
    const today = todayIn(tz, now);
    await ensureSchema(env);
    const data = await readRange(env, addDays(today, -(days - 1)), today);
    return json({ ok: true, today, tz, days, ...data }, 200, origin);
  }

  if (request.method === "POST" && path === "/api/fitness/workout") {
    return handleManualWorkout(request, env, origin, json, now);
  }

  const del = /^\/api\/fitness\/workout\/([A-Za-z0-9_-]{1,40})$/.exec(path);
  if (request.method === "DELETE" && del) {
    await ensureSchema(env);
    const res = await env.DB.prepare("DELETE FROM fitness_workouts WHERE id = ?").bind(del[1]).run();
    return json({ ok: true, deleted: (res.meta && res.meta.changes) || 0 }, 200, origin);
  }

  return json({ error: "没有这个地址。" }, 404, origin);
}
