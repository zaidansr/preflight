@echo off
cd /d "%~dp0"
echo Starting Preflight...
node bin\preflight.mjs
pause
