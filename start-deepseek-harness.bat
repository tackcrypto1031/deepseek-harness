@echo off
setlocal
cd /d "%~dp0"
title DeepSeek Harness

where node >nul 2>nul || goto :missing_node
where pnpm >nul 2>nul || goto :missing_pnpm

if not exist "node_modules\.modules.yaml" (
  echo [DeepSeek Harness] Installing dependencies...
  call pnpm install --frozen-lockfile || goto :failed
)

if not exist "apps\web\dist\index.html" (
  echo [DeepSeek Harness] Building the project for the first launch...
  call pnpm run build || goto :failed
)

echo [DeepSeek Harness] Starting Web UI at http://127.0.0.1:3080
start "" powershell.exe -NoProfile -WindowStyle Hidden -Command "$url='http://127.0.0.1:3080'; for ($i=0; $i -lt 60; $i++) { try { Invoke-WebRequest -UseBasicParsing -TimeoutSec 2 $url ^| Out-Null; Start-Process $url; exit } catch { Start-Sleep -Seconds 1 } }"
call pnpm dsh web
if errorlevel 1 goto :failed
exit /b 0

:missing_node
echo [ERROR] Node.js is not installed or is not available in PATH.
goto :pause_failed

:missing_pnpm
echo [ERROR] pnpm is not installed or is not available in PATH.
goto :pause_failed

:failed
echo.
echo [ERROR] DeepSeek Harness failed to start.

:pause_failed
echo Press any key to close this window.
pause >nul
exit /b 1
