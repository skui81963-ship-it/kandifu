-- 可变的那一层：心情数字、对他的印象、记忆球。核心人设不在这张表里。
-- 整包用 PERSONA_KEY 加密后再存（和云端人设一样）。没有钥匙时只在本机调试里存明文。
-- dream_date 是她那边「今晚已经整理过」的日期，用来保证一夜只跑一次。

CREATE TABLE IF NOT EXISTS mind (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  blob TEXT NOT NULL,
  dream_date TEXT,
  updated_at INTEGER NOT NULL
);
