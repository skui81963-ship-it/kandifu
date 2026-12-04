-- 健身记录：每天一行汇总 + 每次运动一行。
-- 全部用 IF NOT EXISTS，重复执行不会出错；worker/fitness.js 第一次用到时也会自己补建。
-- 里面只有数字和运动名称，没有姓名、没有人设。

CREATE TABLE IF NOT EXISTS fitness_daily (
  date TEXT PRIMARY KEY,          -- 2026-12-03（以手机上的日期为准）
  steps INTEGER,
  active_kcal REAL,               -- 活动能量，千卡
  exercise_min REAL,              -- 锻炼分钟数
  stand_hours REAL,
  distance_km REAL,
  resting_hr REAL,                -- 静息心率
  avg_hr REAL,                    -- 平均心率
  sleep_min REAL,                 -- 睡眠，分钟
  weight_kg REAL,
  updated_at INTEGER NOT NULL     -- 毫秒时间戳（UTC）
);

CREATE TABLE IF NOT EXISTS fitness_workouts (
  id TEXT PRIMARY KEY,            -- 同一次运动重复上传时 id 相同，所以不会重复
  date TEXT NOT NULL,
  type TEXT NOT NULL,
  duration_min REAL,
  kcal REAL,
  distance_km REAL,
  avg_hr REAL,
  start_at TEXT,
  note TEXT,
  source TEXT NOT NULL DEFAULT 'watch',   -- watch = 手表同步，manual = 手动或聊天里记的
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS fitness_workouts_date ON fitness_workouts (date);

-- 记录最近一次收到手表数据的时间，网页上显示「最近同步」。
CREATE TABLE IF NOT EXISTS fitness_meta (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  last_sync_at INTEGER,
  last_sync_count INTEGER
);
INSERT OR IGNORE INTO fitness_meta (id) VALUES (1);
