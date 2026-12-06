@echo off
cd /d "%~dp0"
where node >nul 2>nul || (echo Node.js 18+ is required: https://nodejs.org & pause & exit /b 1)
if not exist node_modules ( echo Installing optional Claude SDK... & call npm install --no-audit --no-fund )
start "" http://localhost:4300
node server.js
