-- 学习专注记录的云端副本：手机和电脑共用同一份（时长 + 收获、正在进行的那段、等他说收获的状态）。
-- 只有一个用户，所以只有 id = 1 这一行。
-- 整包用 PERSONA_KEY 加密后再存（和云端人设一样），数据库里只有乱码。
CREATE TABLE IF NOT EXISTS focus_log (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  blob TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
