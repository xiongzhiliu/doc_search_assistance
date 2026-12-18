@echo off
chcp 65001 >nul
setlocal
title 中文离线 PDF 检索工具 (127.0.0.1)

set "BASE_DIR=%~dp0"
set "SERVER_SCRIPT=%BASE_DIR%launcher\server.ps1"
if not exist "%SERVER_SCRIPT%" set "SERVER_SCRIPT=%BASE_DIR%server.ps1"

set "APP_DIR=%BASE_DIR%app"
if not exist "%APP_DIR%\index.html" (
  if exist "%BASE_DIR%dist\index.html" (
    set "APP_DIR=%BASE_DIR%dist"
  ) else if exist "%BASE_DIR%..\dist\index.html" (
    set "APP_DIR=%BASE_DIR%..\dist"
  )
)

echo 正在启动本地离线服务（仅监听 127.0.0.1，无需安装 Python 或 Node）...
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%SERVER_SCRIPT%" -RootDir "%APP_DIR%"

if errorlevel 1 (
  echo.
  echo 启动失败，请查看上方提示信息。
  pause
)
endlocal
