@echo off
rem Double-click to start FauxNotes.
rem Set START_MINIMISED=1 below to always start minimised in the Windows system tray.
set START_MINIMISED=0
cd /d "%~dp0"
set EXTRA_ARGS=
if "%START_MINIMISED%"=="1" set EXTRA_ARGS=--minimised
where pyw >nul 2>nul && (start "" pyw -3 launcher.py %EXTRA_ARGS% %* & goto :eof)
where pythonw >nul 2>nul && (start "" pythonw launcher.py %EXTRA_ARGS% %* & goto :eof)
where py >nul 2>nul && (py -3 server.py --open %* & goto :end)
where python >nul 2>nul && (python server.py --open %* & goto :end)
echo.
echo   Python is needed to run FauxNotes (one-time free install).
echo   Opening the Python download page now...
echo   When installing, tick "Add python.exe to PATH".
echo.
start "" "https://www.python.org/downloads/"
:end
pause
