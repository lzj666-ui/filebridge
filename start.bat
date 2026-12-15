@echo off
chcp 65001 >nul
title FileBridge 文件快传
echo.
echo   FileBridge 正在启动...
echo.
node "%~dp0server.js"
if errorlevel 1 (
  echo.
  echo   启动失败：请确认已安装 Node.js 18 或更高版本，且端口未被占用。
  pause
)
