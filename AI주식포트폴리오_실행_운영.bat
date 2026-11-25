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

REM 4. 기존 8801 포트 프로세스만 정리 [개발용 8800 포트 간섭 0건]
powershell -Command "Get-NetTCPConnection -LocalPort 8801 -State Listen -ErrorAction SilentlyContinue | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue }"

REM 5. 브라우저 12초 후 자동 실행 [http://localhost:8801/]
start /min "" cmd /c "timeout /t 12 /nobreak > nul && start http://localhost:8801/"

REM 6. uvicorn 서버 실행 [운영 포트 8801]
"C:\Users\SKB.0439\AppData\Local\Programs\Python\Python311\python.exe" -m uvicorn backend.main:app --host 0.0.0.0 --port 8801 --reload --reload-exclude "*.db"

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
