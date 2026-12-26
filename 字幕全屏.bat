@echo off
chcp 65001 >nul
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is not installed. Opening https://nodejs.org ...
  echo Download the LTS version, install it, then double-click this file again.
  start "" https://nodejs.org
  pause
  exit /b 1
)
node overlay\launch.js --full %*
if errorlevel 1 pause
