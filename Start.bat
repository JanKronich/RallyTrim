@echo off
setlocal
title RallyTrim
cd /d "%~dp0"

if not exist ".venv\Scripts\python.exe" (
    echo Python-Umgebung .venv nicht gefunden. Bitte zuerst die Einrichtung aus der README ausfuehren.
    pause
    exit /b 1
)

where ffmpeg >nul 2>nul
if errorlevel 1 (
    rem PATH kennt ffmpeg evtl. noch nicht (Explorer vor der Installation gestartet): winget-Ordner direkt suchen
    for /d %%D in ("%LOCALAPPDATA%\Microsoft\WinGet\Packages\Gyan.FFmpeg*") do for /d %%E in ("%%D\ffmpeg-*") do if exist "%%E\bin\ffmpeg.exe" set "PATH=%%E\bin;%PATH%"
)
where ffmpeg >nul 2>nul
if errorlevel 1 (
    echo ffmpeg wurde nicht gefunden. Installation: winget install Gyan.FFmpeg  und danach diese Datei neu starten.
    pause
    exit /b 1
)

echo RallyTrim startet. Der Browser oeffnet sich gleich von selbst.
echo Zum Beenden dieses Fenster schliessen.
echo.
".venv\Scripts\python.exe" -m rallytrim review
if errorlevel 1 pause
