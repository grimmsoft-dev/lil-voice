@echo off
cd /d "%~dp0"
if not exist "node_modules\electron\dist\electron.exe" (
  echo First run: downloading the app engine, one moment...
  call npm install --no-audit --no-fund || (echo. & echo Install failed. Is Node.js installed? & pause & exit /b 1)
)
start "" "node_modules\electron\dist\electron.exe" .
