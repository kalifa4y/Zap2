@echo off
setlocal
cd /d "%~dp0"

where node >nul 2>&1
if errorlevel 1 (
  echo Node.js est introuvable. Installez Node.js puis relancez start.bat.
  pause
  exit /b 1
)

if not exist "node_modules" (
  echo Installation des dependances...
  call npm install
  if errorlevel 1 (
    pause
    exit /b 1
  )
)

if not exist "dist\index.html" (
  echo Construction de l'interface Zap2...
  call npm run build
  if errorlevel 1 (
    pause
    exit /b 1
  )
)

powershell -NoProfile -Command "try { $r = Invoke-WebRequest -Uri 'http://127.0.0.1:4242/api/health' -UseBasicParsing -TimeoutSec 1; if ($r.StatusCode -eq 200) { exit 0 } else { exit 1 } } catch { exit 1 }"
if %errorlevel%==0 (
  echo Zap2 tourne deja sur http://127.0.0.1:4242. Ouverture du navigateur...
  start "" "http://127.0.0.1:4242"
  exit /b 0
)

echo Demarrage de Zap2 sur http://127.0.0.1:4242 ...
start "" /b powershell -NoProfile -WindowStyle Hidden -Command "for ($i = 0; $i -lt 120; $i++) { Start-Sleep -Milliseconds 250; try { $r = Invoke-WebRequest -Uri 'http://127.0.0.1:4242/api/health' -UseBasicParsing -TimeoutSec 1; if ($r.StatusCode -eq 200) { Start-Process 'http://127.0.0.1:4242'; break } } catch {} }"
call npm start
