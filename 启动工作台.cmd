@echo off
cd /d "%~dp0"
if not exist .venv\Scripts\python.exe (
  py -3.12 -m venv .venv
  if errorlevel 1 exit /b 1
)
.venv\Scripts\python.exe -c "import fastapi, uvicorn, multipart, openpyxl, scipy" >nul 2>&1
if errorlevel 1 (
  .venv\Scripts\python.exe -m pip install -r requirements.txt
  if errorlevel 1 exit /b 1
)
if not exist demo\verification.json (
  .venv\Scripts\python.exe scripts\prepare_demo.py
  if errorlevel 1 exit /b 1
)
if not defined F3_HOST set F3_HOST=127.0.0.1
.venv\Scripts\python.exe server.py
