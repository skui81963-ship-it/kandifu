-- 学习专注模式：网页开始 / 结束专注时写这里。定时任务据此偶尔给他加个油，
-- 专注期间也不发「1 小时没理她」。只有一个用户，所以还是 state 表 id = 1 那一行。
ALTER TABLE state ADD COLUMN focus_started_at INTEGER;
ALTER TABLE state ADD COLUMN focus_cheers INTEGER NOT NULL DEFAULT 0;
ALTER TABLE state ADD COLUMN focus_last_cheer_at INTEGER;
