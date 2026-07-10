@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo 正在安装依赖...
call npm install
if errorlevel 1 goto fail
echo.
echo 如果尚未登录 Cloudflare，接下来会打开浏览器登录。
call npx wrangler login
if errorlevel 1 goto fail
echo.
echo 开始部署...
call npm run deploy
if errorlevel 1 goto fail
echo.
echo 部署完成。请复制上方输出的 workers.dev 网址。
pause
goto end

:fail
echo.
echo 执行失败，请检查 Node.js、网络或 Cloudflare 登录状态。
pause

:end
