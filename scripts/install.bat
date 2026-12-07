@echo off
rem Runs install.ps1 from this folder. Windows blocks running downloaded .ps1 files directly, hence this wrapper.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1"
pause
