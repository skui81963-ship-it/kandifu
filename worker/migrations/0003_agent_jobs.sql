-- 手机远程派活：手机上点了「确认」以后，任务先放进这个信箱，家里电脑上的小助手桥来取、做完再把结果送回来。
-- 时间都是毫秒时间戳（UTC）。做完 / 取消 / 失败的任务大约 7 天后自动删除。
-- 全部用 IF NOT EXISTS，重复执行不会出错；worker/src/agentjobs.js 第一次用到时也会自己补建。

CREATE TABLE IF NOT EXISTS agent_jobs (
  id TEXT PRIMARY KEY,
  task TEXT NOT NULL,
  subdir TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',   -- pending / claimed / done / canceled / failed
  result TEXT,                              -- 小助手桥送回的结果（JSON 文本，最多约 8000 字）
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  claimed_at INTEGER
);
CREATE INDEX IF NOT EXISTS agent_jobs_status ON agent_jobs (status, created_at);

-- 小助手桥最后一次来问「有活吗」的时间，网页用它判断电脑是不是开着。只有 id = 1 这一行。
CREATE TABLE IF NOT EXISTS agent_bridge (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  last_seen INTEGER
);
