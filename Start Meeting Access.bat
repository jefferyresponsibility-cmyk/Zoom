@echo off
chcp 65001 >nul
title Meeting Access
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo   Node.js was not found.
  echo   Install Node.js 18 or newer from https://nodejs.org/ and run this again.
  echo.
  pause
  exit /b 1
)

if not exist "telegram.config.json" (
  if exist "telegram.config.example.json" (
    copy "telegram.config.example.json" "telegram.config.json" >nul
    echo.
    echo   Created telegram.config.json
    echo   Add your botToken and chatId, save the file, then run this launcher again.
    echo.
    notepad "telegram.config.json"
    pause
    exit /b
  )
)

echo Starting Meeting Access at http://localhost:3000 ...
node server.js --open
pause
