@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo [Loom 2028] 正在启动「织境 · Loom 2028」本地认知工作台…
echo [Loom 2028] 访问地址: http://127.0.0.1:4288
start "" http://127.0.0.1:4288
node server.mjs
pause
