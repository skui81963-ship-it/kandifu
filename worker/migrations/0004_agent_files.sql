-- 手机远程：电脑上的小助手做出来的文件，会传到 R2（Cloudflare 的文件仓库），手机上点一下就能下载。
-- 文件本体在 R2，这里只记「是哪件事的、叫什么名字、多大、放在 R2 的哪个位置」。
-- 7 天后（created_at 往后数）由每分钟的定时任务连文件带这一行一起删掉。
-- 时间是毫秒时间戳（UTC）。IF NOT EXISTS，重复执行不会出错；worker/src/agentfiles.js 第一次用到时也会自己补建。

CREATE TABLE IF NOT EXISTS agent_files (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL,
  name TEXT NOT NULL,
  size INTEGER NOT NULL,
  type TEXT NOT NULL,
  r2_key TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS agent_files_job ON agent_files (job_id);
CREATE INDEX IF NOT EXISTS agent_files_created ON agent_files (created_at);
