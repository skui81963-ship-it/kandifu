@echo off
REM 双击这个文件：在自己电脑上打开学习搭档。钥匙不要写在这里。
cd /d "%~dp0"

where node >nul 2>&1
if errorlevel 1 (
  echo 还没有 Node.js。请先安装 https://nodejs.org/ 再双击一次。
  pause
  exit /b 1
)

if not exist "worker\node_modules\" (
  echo 第一次运行，正在安装后端工具...
  pushd worker
  call npm install
  if errorlevel 1 (
    echo 安装失败。
    popd
    pause
    exit /b 1
  )
  popd
)

where py >nul 2>&1
if not errorlevel 1 (
  set "PY=py"
) else (
  set "PY=python"
)

rem 关掉 wrangler 启动时去 Cloudflare 取网络信息的步骤，国内网络下它会超时，导致网页显示「线断了」。
start "学习搭档-后端" /D "%~dp0worker" cmd /k "set CLOUDFLARE_CF_FETCH_ENABLED=false&& npm run dev"
start "学习搭档-网页" /D "%~dp0" cmd /k %PY% -m http.server 5500
timeout /t 3 /nobreak >nul
start "" "http://127.0.0.1:5500"
echo 已经尝试打开浏览器。关掉标题里带「学习搭档」的两个黑窗口，网站就会停。
