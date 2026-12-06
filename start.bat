@echo off
REM Double-click this file to start the local demo. No keys are stored here.
cd /d "%~dp0"

where node >nul 2>&1
if errorlevel 1 (
  echo Node.js is not installed. Install it from https://nodejs.org/ and double-click this file again.
  pause
  exit /b 1
)

if not exist "worker\node_modules\" (
  echo First run: installing backend tools...
  pushd worker
  call npm install
  if errorlevel 1 (
    echo Install failed.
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

rem Turn off the wrangler Cloudflare request-info lookup; on some networks it hangs and the page says "disconnected".
start "kandifu-backend" /D "%~dp0worker" cmd /k "set CLOUDFLARE_CF_FETCH_ENABLED=false&& npm run dev"
rem Helper bridge: listens only on 127.0.0.1:8790. The page calls it only after you tap Confirm.
rem If bridge\config.json has a "remote" block, the bridge also picks up jobs confirmed on the phone.
if not exist "bridge\config.json" (
  echo bridge\config.json not found. Copy bridge\config.cherry.example.json to config.json, fill in the key and agent id, then start again.
) else (
  start "kandifu-bridge" /D "%~dp0bridge" cmd /k node bridge.mjs
)
start "kandifu-web" /D "%~dp0" cmd /k %PY% -m http.server 5500
timeout /t 3 /nobreak >nul
start "" "http://127.0.0.1:5500"
echo Browser opened. To stop, close the three "kandifu-..." windows.
