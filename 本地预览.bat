@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo 正在安装依赖...
call npm install
if errorlevel 1 goto fail
echo.
echo 启动本地预览，按 Ctrl+C 可停止。
call npm run dev
goto end

:fail
echo.
echo 执行失败，请确认已经安装 Node.js。
pause

:end
