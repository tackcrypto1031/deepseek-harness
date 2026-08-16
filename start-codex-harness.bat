@echo off
setlocal
cd /d "%~dp0"
title Codex + DeepSeek Harness

where node >nul 2>nul || goto :missing_node
where pnpm >nul 2>nul || goto :missing_pnpm
where codex >nul 2>nul || goto :missing_codex
call codex login status >nul 2>nul || goto :missing_login

if not exist "node_modules\.modules.yaml" (
  echo [Codex Harness] Installing dependencies...
  call pnpm install --frozen-lockfile || goto :failed
)

if not exist "apps\web\dist\index.html" goto :build
if not exist "packages\codex\llm-codex\lib\index.js" goto :build
if not exist "packages\bundle\codex-web\lib\index.js" goto :build
if not exist "packages\host\apiproxy\lib\index.js" goto :build
goto :build_done

:build
echo [Codex Harness] Building the project for the first launch...
call pnpm run build || goto :failed

:build_done
powershell.exe -NoProfile -Command "if (Get-NetTCPConnection -LocalPort 3080 -State Listen -ErrorAction SilentlyContinue) { exit 1 }"
if errorlevel 1 goto :port_in_use

echo [Codex Harness] Starting switchable Codex + API Web UI at http://127.0.0.1:3080
start "" powershell.exe -NoProfile -WindowStyle Hidden -Command "$url='http://127.0.0.1:3080'; for ($i=0; $i -lt 60; $i++) { try { Invoke-WebRequest -UseBasicParsing -TimeoutSec 2 $url ^| Out-Null; Start-Process $url; exit } catch { Start-Sleep -Seconds 1 } }"
call pnpm dsh --profile codex-web --port 3080
if errorlevel 1 goto :failed
exit /b 0

:missing_node
echo [ERROR] Node.js is not installed or is not available in PATH.
goto :pause_failed

:missing_pnpm
echo [ERROR] pnpm is not installed or is not available in PATH.
goto :pause_failed

:missing_codex
echo [ERROR] Official Codex CLI is not installed or is not available in PATH.
goto :pause_failed

:missing_login
echo [ERROR] Codex CLI is not logged in. Run: codex login
goto :pause_failed

:port_in_use
echo [ERROR] Port 3080 is already in use. Close the existing Harness window first.
goto :pause_failed

:failed
echo.
echo [ERROR] Codex Harness failed to start.

:pause_failed
echo Press any key to close this window.
pause >nul
exit /b 1
