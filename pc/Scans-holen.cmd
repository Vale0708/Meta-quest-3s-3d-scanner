@echo off
rem Doppelklick: kopiert neue Scans per USB-Kabel von der Quest auf den PC.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0Scans-holen.ps1"
pause
