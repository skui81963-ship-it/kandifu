#!/bin/bash
# 在 macOS 上双击这个文件。终端会留着，按 Ctrl+C 就全部停下。
cd "$(dirname "$0")" || exit 1

if ! command -v node >/dev/null 2>&1; then
  echo "还没有 Node.js。请先安装 https://nodejs.org/ 再双击一次。"
  exit 1
fi

if [ ! -d worker/node_modules ]; then
  echo "第一次运行，正在安装后端工具..."
  (cd worker && npm install) || exit 1
fi

cleanup() {
  if [ -n "$WORKER_PID" ]; then kill "$WORKER_PID" 2>/dev/null; fi
  if [ -n "$WEB_PID" ]; then kill "$WEB_PID" 2>/dev/null; fi
  if [ -n "$BRIDGE_PID" ]; then kill "$BRIDGE_PID" 2>/dev/null; fi
}
trap cleanup INT TERM EXIT

# 不让 wrangler 启动时去 Cloudflare 取网络信息，网络不好时它会超时。
export CLOUDFLARE_CF_FETCH_ENABLED=false
(cd worker && npm run dev) &
WORKER_PID=$!
# 小助手桥：只在本机 127.0.0.1:8790 上，网页里点了「确认」才会叫本机的 AI 助手干活。
if [ -f bridge/config.json ]; then
  (cd bridge && node bridge.mjs) &
  BRIDGE_PID=$!
else
  echo "还没有 bridge/config.json。请先复制 bridge/config.cherry.example.json 为 config.json，自己填好密钥和智能体 id 后再开桥。"
fi
python3 -m http.server 5500 &
WEB_PID=$!

sleep 2
open "http://127.0.0.1:5500"
echo "学习搭档已在 http://127.0.0.1:5500  按 Ctrl+C 结束。"
wait
