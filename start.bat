@echo off
chcp 65001 >nul
title Skidkomet
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js not found. Install it from https://nodejs.org and run this again.
  pause
  exit /b 1
)
start "" cmd /c "timeout /t 2 /nobreak >nul & start "" http://localhost:5173"
node server.js
pause
