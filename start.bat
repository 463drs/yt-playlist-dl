@echo off
rem Starts the app with a console window and opens the browser.
cd /d "%~dp0"
".venv\Scripts\python.exe" app.py %*
