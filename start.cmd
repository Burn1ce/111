@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo.
echo   K01 Textile QA - local server
echo   Website: http://127.0.0.1:3000/
echo   Setup  : open the website, go to Settings - Backend, fill in API Key.
echo   (optional: edit api-config.txt or set AI_API_KEY env var)
echo.
where node >nul 2>nul
if errorlevel 1 (
  echo   [ERROR] Node.js not found. Install Node.js 18+ from https://nodejs.org
  echo.
  pause
  exit /b 1
)
echo   Starting server. Keep this window open while using the website.
echo.
node server.js
echo.
echo   Server stopped.
pause
