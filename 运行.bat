@echo off
cd /d "%~dp0"
start "" wscript.exe "%~dp0waker.vbs"
ping -n 3 127.0.0.1 >nul
start "" http://127.0.0.1:8787
exit /b 0
