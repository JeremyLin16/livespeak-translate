@echo off
chcp 65001 >nul
cd /d "%~dp0"
title Sermon captions - keep this window open
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is not installed. Opening https://nodejs.org ...
  echo Download the LTS version, install it, then double-click this file again.
  start "" https://nodejs.org
  pause
  exit /b 1
)
if not exist node_modules call npm install
if not exist .env if not exist .env.txt (
  copy .env.example .env >nul
  echo .env has been created. Write your API keys in it, save, then double-click this file again.
  start "" notepad .env
  pause
  exit /b 0
)
set OPEN=--open
set TRIES=0
:run
node server.js %OPEN%
set CODE=%errorlevel%
rem 0 = closed normally, 1 = the message above says what to fix. Anything else is a crash: start again
if "%CODE%"=="0" goto end
if "%CODE%"=="1" goto end
set /a TRIES+=1
if %TRIES% GEQ 20 goto end
echo.
echo The server stopped unexpectedly (code %CODE%). Starting it again...
echo.
set OPEN=
ping -n 3 127.0.0.1 >nul
goto run
:end
pause
