-- 她自己去看的状态：想动的劲、暂定花费账本、最近一次决定。
-- 不放记忆球，不放基础人格。last_json 在有 PERSONA_KEY 时加密。
-- worker/src/glancestore.js 第一次用到时也会自己建这张表。

CREATE TABLE IF NOT EXISTS glance (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  urge REAL NOT NULL DEFAULT 0,
  urge_at INTEGER NOT NULL,
  refractory_until INTEGER NOT NULL DEFAULT 0,
  month_key TEXT NOT NULL DEFAULT '',
  spent_yuan REAL NOT NULL DEFAULT 0,
  calls INTEGER NOT NULL DEFAULT 0,
  phase TEXT NOT NULL DEFAULT 'idle',
  job_id TEXT NOT NULL DEFAULT '',
  settled_job TEXT NOT NULL DEFAULT '',
  last_json TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL
);
