@echo off
chcp 65001 > nul
cd /d "%~dp0"
set PYTHONPATH=%~dp0

echo ==================================================
echo   AI Stock Portfolio - PRODUCTION SERVER [Supabase]
echo   Target Database : Supabase PostgreSQL [Central DB]
echo   Config File : .env.production.local
echo   Port : 8801 [Dual-run compatible with Dev 8800]
echo   Dashboard : http://localhost:8801/
echo ==================================================
echo.

REM 1. 운영용 전용 환경설정 파일[.env.production.local] 존재 여부 확인
if not exist ".env.production.local" goto :ERR_NO_ENV_FILE

REM 2. .env.production.local 에서 DATABASE_URL 읽기 [비밀번호 미출력]
set "DATABASE_URL="
for /f "usebackq tokens=1,* delims==" %%a in (`findstr /i /b "DATABASE_URL=" .env.production.local 2^>nul`) do (
    set "DATABASE_URL=%%b"
)

REM 3. DATABASE_URL 부재 시 즉시 오류 표출 및 안전 종료 [Fail-Closed]
if "%DATABASE_URL%"=="" goto :ERR_NO_DB_URL

echo [OK] .env.production.local 파일 확인 완료
echo [OK] DATABASE_URL 환경변수 로드 완료 [Supabase PostgreSQL 연동]
echo.

REM 4. 중복 실행 방지: 이미 8801 포트에서 본 운영 서버가 정상 동작 중이면 임의 종료하지 않고 브라우저만 즉시 오픈
powershell -NoProfile -Command "try { $r = Invoke-RestMethod -Uri 'http://127.0.0.1:8801/api/health' -TimeoutSec 2; if ($r.status -eq 'ok') { exit 0 } else { exit 1 } } catch { exit 1 }"
if %errorlevel%==0 (
    echo [INFO] 포트 8801에서 AI Stock Portfolio 운영 서버가 이미 실행 중입니다.
    echo [INFO] 기존 운영 서버를 유지하고 브라우저를 즉시 엽니다.
    start http://localhost:8801/
    goto :EOF
)

REM 5. 운영 서버 준비(/api/health) 감지 즉시 브라우저 자동 실행 (최대 30초 폴링, 고정 12초 대기 제거)
start /min "" powershell -NoProfile -Command "$ready=$false; for($i=0; $i -lt 60; $i++) { try { $r = Invoke-RestMethod -Uri 'http://127.0.0.1:8801/api/health' -TimeoutSec 1; if ($r.status -eq 'ok') { $ready=$true; break } } catch {}; Start-Sleep -Milliseconds 500 }; if ($ready) { Start-Process 'http://localhost:8801/' } else { Write-Host '[ERROR] 30초 내에 8801 운영 서버가 준비되지 않았습니다. 실행 창의 오류 로그를 확인하세요.' -ForegroundColor Red; Start-Sleep -Seconds 5 }"

REM 6. uvicorn 운영 서버 실행 [운영 포트 8801, --reload 제거로 파일감시/워커재기동 오버헤드 및 요청중단 방지]
"C:\Users\SKB.0439\AppData\Local\Programs\Python\Python311\python.exe" -m uvicorn backend.main:app --host 0.0.0.0 --port 8801
if errorlevel 1 (
    echo.
    echo [ERROR] 운영 서버(8801)가 비정상 종료되었습니다. 포트 충돌 또는 오류 로그를 확인하세요.
    pause
)

goto :EOF

:ERR_NO_ENV_FILE
echo ==================================================
echo   [ERROR] 운영용 환경설정 파일 누락
echo ==================================================
echo 운영용 전용 설정 파일 '.env.production.local' 이 없습니다.
echo.
echo 프로젝트 루트에 '.env.production.local' 파일을 생성하고,
echo Supabase Session Pooler DATABASE_URL을 설정하세요.
echo.
echo 권장 연결 방식: Supabase Session Pooler [포트 5432]
echo DATABASE_URL=postgresql://[사용자명]:[비밀번호]@aws-0-ap-northeast-2.pooler.supabase.com:5432/postgres?sslmode=require
echo.
echo 참고: 기존 로컬 개발용 SQLite 서버는 AI주식포트폴리오_실행.bat 으로 실행할 수 있습니다.
echo.
pause
exit /b 1

:ERR_NO_DB_URL
echo ==================================================
echo   [ERROR] Supabase DATABASE_URL 설정 누락
echo ==================================================
echo .env.production.local 파일에 DATABASE_URL 설정이 없습니다.
echo 운영 DB 연결 정보를 설정한 후 다시 실행하세요.
echo.
echo 권장 연결 방식: Supabase Session Pooler [포트 5432]
echo DATABASE_URL=postgresql://[사용자명]:[비밀번호]@aws-0-ap-northeast-2.pooler.supabase.com:5432/postgres?sslmode=require
echo.
echo 참고: 기존 로컬 개발용 SQLite 서버는 AI주식포트폴리오_실행.bat 으로 실행할 수 있습니다.
echo.
pause
exit /b 1

:EOF
