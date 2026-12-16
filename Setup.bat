@echo off
title FauxNotes - Easy Setup
cd /d "%~dp0"
echo.
echo   ========================================
echo     FauxNotes - One-Time Easy Setup
echo   ========================================
echo.

where py >nul 2>nul
if %errorlevel%==0 (
  set "PYCMD=py -3"
  goto :has_python
)
where python >nul 2>nul
if %errorlevel%==0 (
  set "PYCMD=python"
  goto :has_python
)

echo   Step 1: Python is not installed yet.
echo   Opening the official Python download page...
echo   Please run the installer and tick "Add python.exe to PATH",
echo   then double-click Setup.bat again.
echo.
start "" "https://www.python.org/downloads/"
pause
goto :eof

:has_python
echo   [OK] Python is installed.
echo.
echo   Step 1: Adding a "FauxNotes" icon to your Desktop...
%PYCMD% -c "import launcher; print('  [OK] Desktop shortcut created.' if launcher.create_windows_shortcut('desktop') else '  [!] Could not create Desktop shortcut.')"
echo.

set /p AUTOSTART="  Step 2: Start FauxNotes automatically when you turn on your PC? (Y/N): "
if /i "%AUTOSTART%"=="Y" (
  %PYCMD% -c "import launcher; print('  [OK] FauxNotes will start with Windows.' if launcher.create_windows_shortcut('startup') else '  [!] Could not add startup shortcut.')"
) else (
  echo   [OK] Skipped auto-start. You can change this anytime in Settings.
)
echo.

set /p FIREWALL="  Step 3: Allow your tablet to connect through Windows Firewall? (Y/N): "
if /i "%FIREWALL%"=="Y" (
  echo   A Windows permission box may pop up. Click Yes to allow.
  %PYCMD% -c "import launcher; p = int(launcher.load_settings().get('port', 8008)); ok = launcher.allow_firewall_port(p); print(f'  [OK] Firewall updated for port {p}.' if ok else '  [!] Firewall was not changed. You can retry from FauxNotes Settings.')"
) else (
  echo   [OK] Skipped firewall rule.
)
echo.
echo   All done! Starting FauxNotes now...
echo   (Click "Connect tablet" inside FauxNotes to scan a QR code on your tablet.)
echo.
call "%~dp0start.bat"
