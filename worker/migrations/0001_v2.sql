-- 第二版：提醒、早安晚安、主动聊天。
-- 只有一个用户，所以 persona / prefs / state 都只有 id = 1 这一行。

-- 人设卡、记忆、笔记、最近几条聊天。整包用 PERSONA_KEY 加密后再存，这里只有乱码。
CREATE TABLE IF NOT EXISTS persona (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  blob TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

-- 设置：时区、安静时段、各个开关。存成一段 JSON。
CREATE TABLE IF NOT EXISTS prefs (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  data TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

-- 计时用的状态。时间都是毫秒时间戳（UTC）。
CREATE TABLE IF NOT EXISTS state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  last_user_at INTEGER,
  last_proactive_at INTEGER,
  unanswered INTEGER NOT NULL DEFAULT 0,
  morning_date TEXT,
  night_date TEXT,
  night_ts INTEGER,
  ping_date TEXT,
  ping_count INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO state (id) VALUES (1);

-- 每台开了通知的设备（手机、电脑）。
CREATE TABLE IF NOT EXISTS devices (
  id TEXT PRIMARY KEY,
  endpoint TEXT NOT NULL,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  platform TEXT,
  created_at INTEGER NOT NULL,
  last_ok_at INTEGER
);

CREATE TABLE IF NOT EXISTS reminders (
  id TEXT PRIMARY KEY,
  text TEXT NOT NULL,
  due_utc INTEGER NOT NULL,
  hm TEXT NOT NULL,
  tz TEXT NOT NULL,
  repeat TEXT NOT NULL DEFAULT 'once',
  status TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER NOT NULL,
  fired_at INTEGER
);
CREATE INDEX IF NOT EXISTS reminders_due ON reminders (status, due_utc);

-- 她主动发的话先放这里，网页打开时来取。acked_by 记哪些设备已经取过。
CREATE TABLE IF NOT EXISTS outbox (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  text TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  acked_by TEXT NOT NULL DEFAULT '[]'
);
CREATE INDEX IF NOT EXISTS outbox_created ON outbox (created_at);
