@echo off
chcp 65001 > nul
cd /d "%~dp0"
set "PYTHONPATH=%~dp0"
set "DATABASE_URL="

echo ==================================================
echo   AI Stock Portfolio - DEV Server [SQLite]
echo   Dashboard : http://localhost:8800/
echo   Waiting for /api/health ready signal...
echo   Press Ctrl+C to stop the server.
echo ==================================================
echo.

REM 1. 중복 실행 방지: 이미 8800 포트에서 본 앱 서버가 정상 동작 중이면 기존 서버를 유지하고 브라우저만 실행
powershell -NoProfile -Command "try { $r = Invoke-RestMethod -Uri 'http://127.0.0.1:8800/api/health' -TimeoutSec 2; if ($r.status -eq 'ok') { exit 0 } else { exit 1 } } catch { exit 1 }"
if %errorlevel%==0 goto :ALREADY_RUNNING

REM 2. 서버 준비(/api/health) 감지 즉시 브라우저 자동 실행 [최대 30초 폴링, 고정 12초 대기 제거]
start /min "" powershell -NoProfile -Command "$ready=$false; for($i=0; $i -lt 60; $i++) { try { $r = Invoke-RestMethod -Uri 'http://127.0.0.1:8800/api/health' -TimeoutSec 1; if ($r.status -eq 'ok') { $ready=$true; break } } catch {}; Start-Sleep -Milliseconds 500 }; if ($ready) { Start-Process 'http://localhost:8800/' } else { Write-Host '[ERROR] 30초 내에 8800 개발 서버가 준비되지 않았습니다. 실행 창의 오류 로그를 확인하세요.' -ForegroundColor Red; Start-Sleep -Seconds 5 }"

REM 3. 개발용 서버 실행 [SQLite + 핫리로드 편의 기능 유지]
"C:\Users\SKB.0439\AppData\Local\Programs\Python\Python311\python.exe" -m uvicorn backend.main:app --host 0.0.0.0 --port 8800 --reload --reload-exclude "*.db"
if errorlevel 1 goto :SERVER_ERROR
goto :END

:ALREADY_RUNNING
echo [INFO] 포트 8800에서 AI Stock Portfolio 개발 서버가 이미 실행 중입니다.
echo [INFO] 기존 서버를 유지하고 브라우저를 즉시 엽니다.
start http://localhost:8800/
goto :EOF

:SERVER_ERROR
echo.
echo [ERROR] 개발 서버 [8800] 이 비정상 종료되었습니다. 포트 충돌 또는 오류 로그를 확인하세요.
pause
goto :EOF

:END
pause
