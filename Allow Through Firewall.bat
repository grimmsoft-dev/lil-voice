@echo off
rem Lets other computers on your home network reach LilVoice.
rem Run once on each computer. Windows will ask for administrator permission.
net session >nul 2>&1
if errorlevel 1 (
  powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  exit /b
)
set "EXE=%~dp0node_modules\electron\dist\electron.exe"
if not exist "%EXE%" (
  echo Start LilVoice once first, then run this again.
  pause
  exit /b 1
)
netsh advfirewall firewall delete rule name="LilVoice" >nul 2>&1
netsh advfirewall firewall add rule name="LilVoice" dir=in action=allow program="%EXE%" profile=private enable=yes
echo.
echo This computer's network is set to:
powershell -NoProfile -Command "Get-NetConnectionProfile | ForEach-Object { '  ' + $_.Name + ' (' + $_.InterfaceAlias + '): ' + $_.NetworkCategory }"
echo.
echo If it says Public, LilVoice stays blocked. Change it in
echo Settings - Network and internet - your connection - Private network.
echo.
pause
