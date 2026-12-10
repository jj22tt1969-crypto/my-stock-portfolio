import os
import sys

# 프로젝트 루트 경로를 파이썬 모듈 검색 경로(sys.path)에 최우선 추가
ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT_DIR not in sys.path:
    sys.path.insert(0, ROOT_DIR)

from dotenv import load_dotenv

# .env 파일 명시적 절대경로 로드
load_dotenv(os.path.join(ROOT_DIR, ".env"))

from fastapi import FastAPI, Query, HTTPException, Body
from fastapi.responses import JSONResponse
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field
from typing import Optional
import asyncio
from functools import partial

from backend.data.collector import get_stock_flow_data, resolve_ticker, fetch_stock_chart_analysis
from backend.data.market_collector import fetch_market_indices, fetch_stock_news, fetch_market_index_history
from backend.engine.flow_engine import analyze_stock_flow
from backend.engine.decision_engine import analyze_stock_decision
from backend.engine.cross_validation_engine import analyze_cross_indicators
from backend.engine.stock_identifier import search_stock_or_etf, search_all_stock_or_etf
from backend.engine.news_engine import fetch_qna_stock_news
from backend.engine.official_engine import fetch_official_documents
from backend.engine.citation_engine import generate_citations
from backend.engine.qna_llm_engine import generate_grounded_qna_answer
from backend.engine.calendar_engine import fetch_upcoming_events
from backend.engine import portfolio_engine as pe
from backend.db import database as db
from backend.router import recommend_router
import uvicorn

app = FastAPI(
    title="AI Stock Decision Support & Live Dashboard API",
    description="외국인/기관 수급 사이클, 기술적 지표, Buy/Sell/Watering Score 및 종합 판단 대시보드 API",
    version="1.0.0"
)

app.include_router(recommend_router.router)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.exception_handler(db.DatabaseUnavailableError)
async def db_unavailable_exception_handler(request, exc: db.DatabaseUnavailableError):
    return JSONResponse(
        status_code=503,
        content={
            "detail": {
                "status": "error",
                "error_code": "DB_UNAVAILABLE",
                "db_source": getattr(exc, "db_source", "POSTGRESQL"),
                "message": str(exc)
            }
        }
    )

@app.get("/api/health")
def get_server_health():
    """
    경량 서버 헬스체크 API (Render Cold-Start Wake 확인용)
    외부 API 호출 및 DB/퀀트 연산 없이 0ms 즉시 {"status": "ok"} 반환
    """
    return {"status": "ok"}


import threading

_PORTFOLIO_ACTIVITY_LOCK = threading.Lock()
_ACTIVE_PORTFOLIO_REQUESTS = 0
_FIRST_PORTFOLIO_SERVED = False
_STARTUP_PREWARM_TASK = None
_SHUTDOWN_STOP_EVENT = threading.Event()


def _mark_portfolio_request_start():
    global _ACTIVE_PORTFOLIO_REQUESTS
    with _PORTFOLIO_ACTIVITY_LOCK:
        _ACTIVE_PORTFOLIO_REQUESTS += 1


def _mark_portfolio_request_end():
    global _ACTIVE_PORTFOLIO_REQUESTS, _FIRST_PORTFOLIO_SERVED
    with _PORTFOLIO_ACTIVITY_LOCK:
        _ACTIVE_PORTFOLIO_REQUESTS = max(0, _ACTIVE_PORTFOLIO_REQUESTS - 1)
        _FIRST_PORTFOLIO_SERVED = True


async def _deferred_recommend_prewarm():
    """
    P1-2: 사용자 최초 화면 및 포트폴리오 조회를 최우선 처리한 뒤 추천 Pre-Warm 실행.
    - 최초 포트폴리오 요청이 완료되거나 최대 유휴 대기(20초) 후, 진행 중인 포트폴리오 요청이 없을 때 시작
    - 백그라운드 동시 작업량을 max_workers=5로 제한해 Render/로컬 CPU·GIL 경합 방지
    - 서버 종료/재시작 시 _SHUTDOWN_STOP_EVENT 및 태스크 취소로 안전 종료
    """
    try:
        # 1단계: 부팅 직후 정적 자산/최초 포트폴리오 요청에 자원 양보 (최대 20초 또는 최초 포트폴리오 완료 시까지)
        waited = 0.0
        while waited < 20.0 and not _SHUTDOWN_STOP_EVENT.is_set():
            with _PORTFOLIO_ACTIVITY_LOCK:
                first_done = _FIRST_PORTFOLIO_SERVED
                active_cnt = _ACTIVE_PORTFOLIO_REQUESTS
            if first_done and active_cnt == 0:
                break
            await asyncio.sleep(0.5)
            waited += 0.5

        # 2단계: 진행 중인 포트폴리오 조회가 있다면 완료될 때까지 최대 10초 추가 양보
        extra_wait = 0.0
        while extra_wait < 10.0 and not _SHUTDOWN_STOP_EVENT.is_set():
            with _PORTFOLIO_ACTIVITY_LOCK:
                if _ACTIVE_PORTFOLIO_REQUESTS == 0:
                    break
            await asyncio.sleep(0.5)
            extra_wait += 0.5

        if _SHUTDOWN_STOP_EVENT.is_set():
            return

        loop = asyncio.get_running_loop()
        from backend.router.recommend_router import warm_recommend_snapshot
        await loop.run_in_executor(None, partial(warm_recommend_snapshot, False, 5))
    except asyncio.CancelledError:
        return
    except Exception:
        pass


@app.on_event("startup")
async def startup_warmup_cache():
    """
    서버 가동 시:
    1. KRX 전종목 캐시 사전 워밍업 (종목 검색/자동완성 응답 보장)
    2. Recommendation Snapshot Pre-Warm 지연 스케줄링 (최초 화면·포트폴리오 우선 처리 후 실행)
    """
    global _STARTUP_PREWARM_TASK
    _SHUTDOWN_STOP_EVENT.clear()
    loop = asyncio.get_running_loop()

    # 1. KRX 전종목 캐시 워밍
    try:
        from backend.engine.krx_loader import load_krx_all_stocks
        loop.run_in_executor(None, load_krx_all_stocks)
    except Exception:
        pass

    # 2. Recommendation Snapshot Pre-Warm (중복 태스크 방지 + 초기 요청 우선 양보)
    try:
        if _STARTUP_PREWARM_TASK is None or _STARTUP_PREWARM_TASK.done():
            _STARTUP_PREWARM_TASK = asyncio.create_task(_deferred_recommend_prewarm())
    except Exception:
        pass


@app.on_event("shutdown")
async def shutdown_cleanup_tasks():
    """서버 종료 및 재시작 시 대기 중인 백그라운드 Pre-Warm 태스크 안전 정리"""
    global _STARTUP_PREWARM_TASK
    _SHUTDOWN_STOP_EVENT.set()
    if _STARTUP_PREWARM_TASK is not None and not _STARTUP_PREWARM_TASK.done():
        _STARTUP_PREWARM_TASK.cancel()
        try:
            await _STARTUP_PREWARM_TASK
        except asyncio.CancelledError:
            pass
    _STARTUP_PREWARM_TASK = None


class AddStockRequest(BaseModel):
    ticker_or_name: str = Field(..., description="종목명 또는 종목코드")
    avg_price: float = Field(..., gt=0, description="평균매수가")
    quantity: int = Field(..., gt=0, description="보유수량")
    buy_date: Optional[str] = Field("", description="매수일")
    investment_purpose: Optional[str] = Field("장기투자", description="투자목적")
    sector: Optional[str] = Field("기타", description="업종")
    asset_type: Optional[str] = Field("STOCK", description="자산분류 ('STOCK': 개별주식, 'ETF': ETF)")
    market: Optional[str] = Field("KOSPI", description="시장구분 ('KOSPI', 'KOSDAQ', 'ETF')")

class UpdateStockRequest(BaseModel):
    avg_price: float = Field(..., gt=0, description="평균매수가")
    quantity: int = Field(..., gt=0, description="보유수량")
    buy_date: Optional[str] = Field("", description="매수일")
    investment_purpose: Optional[str] = Field("장기투자", description="투자목적")
    sector: Optional[str] = Field("기타", description="업종")
    market: Optional[str] = Field("KOSPI", description="시장구분 ('KOSPI', 'KOSDAQ', 'ETF')")

class SimulateAddBuyRequest(BaseModel):
    item_id: Optional[int] = Field(None, description="등록된 포트폴리오 종목 ID")
    ticker_or_name: Optional[str] = Field(None, description="종목명 또는 종목코드")
    add_price: float = Field(..., gt=0, description="추가매수가")
    add_quantity: Optional[int] = Field(0, description="추가수량")
    add_amount: Optional[float] = Field(0.0, description="추가투자금액")

# API Endpoints

# 1. 시장 지수 및 환율
@app.get("/api/market/overview")
def get_market_overview():
    return fetch_market_indices()

# 1-2. 최근 6개월 지수/환율 이력 차트 API
@app.get("/api/market/index-history")
def get_market_index_history(symbol: str = Query("KOSPI", description="지수/환율 기호 (KOSPI, KOSDAQ, USDKRW, SP500, NASDAQ)")):
    res = fetch_market_index_history(symbol, count=180)
    if res.get("status") == "error":
        raise HTTPException(status_code=404, detail=res.get("message"))
    return {
        "status": "success",
        "symbol": symbol,
        "data": res
    }


# 1-2b. 향후 7일간 주요 경제 이벤트 캘린더 (물가, 금리, 고용, 빅테크 실적)
@app.get("/api/calendar/upcoming")
async def get_upcoming_calendar(days: int = Query(7, description="조회할 앞으로의 일수 (기본 7일)")):
    """
    향후 N일간 주요 경제 지표 발표 및 빅테크 실적 일정을 반환합니다.
    - 미국 CPI, FOMC, 고용, 실업률
    - 한국 기준금리, 소비자물가
    - 빅테크(NVIDIA/Apple/MS 등) 및 국내 대형주 실적발표
    """
    import asyncio
    from functools import partial
    loop = asyncio.get_event_loop()
    result = await loop.run_in_executor(None, partial(fetch_upcoming_events, days))
    return result

# 1-3. 개별 종목 6개월 시세, 추세선(이동평균), 거래량, MFI 지표 분석 API
@app.get("/api/stock/history-analysis")
def get_stock_history_analysis(
    ticker: str = Query(..., description="종목명 또는 종목코드"),
    timeframe: str = Query("day", description="주기 ('day': 일간, 'month': 월간, 'year': 연간)")
):
    res = fetch_stock_chart_analysis(ticker, timeframe=timeframe)
    if res.get("status") == "error":
        raise HTTPException(status_code=404, detail=res.get("message"))
    return res

# 2. 종목 뉴스
@app.get("/api/market/news")
def get_stock_news(ticker: str = Query(..., description="종목명 또는 종목코드")):
    ticker_code, name = resolve_ticker(ticker)
    if not ticker_code:
        raise HTTPException(status_code=404, detail="종목을 찾을 수 없습니다.")
    return fetch_stock_news(ticker_code, name, count=5)

# 3. 파이프라인 자동 테스트
@app.get("/api/market/pipeline-test")
def test_market_pipeline(ticker: str = Query("005930", description="종목코드 또는 종목명")):
    ticker_code, name = resolve_ticker(ticker)
    if not ticker_code:
        raise HTTPException(status_code=404, detail="종목을 찾을 수 없습니다.")

    flow_data = get_stock_flow_data(ticker_code, min_days=30)
    if not flow_data.get("data_available", False):
        return {
            "status": "error",
            "status_code": flow_data.get("status_code", "DATA_NOT_FOUND"),
            "status_message": flow_data.get("status_message", "데이터 없음"),
            "message": flow_data.get("error")
        }

    df = flow_data["df"]
    m_info_pipe = search_stock_or_etf(ticker_code)
    p_asset = m_info_pipe[0].get("asset_type", "STOCK") if m_info_pipe else "STOCK"
    p_market = m_info_pipe[0].get("market", "KOSPI") if m_info_pipe else "KOSPI"
    decision_data = analyze_stock_decision(df, market=p_market, asset_type=p_asset, ticker=ticker_code, name=name)
    news_data = fetch_stock_news(ticker_code, name, count=3)

    return {
        "status": "success",
        "ticker": ticker_code,
        "name": name,
        "market": "ETF" if p_asset == "ETF" else p_market,
        "asset_type": p_asset,
        "metadata": {
            "updated_at": flow_data["updated_at"],
            "source": flow_data["source"],
            "is_delayed": flow_data["is_delayed"]
        },
        "pipeline_result": decision_data,
        "news": news_data.get("news", [])
    }

# 4. 수급 사이클 분석 API
@app.get("/api/flow/analyze")
def analyze_flow(ticker: str = Query(..., description="종목명 또는 6자리 종목코드")):
    if not ticker or not ticker.strip():
        raise HTTPException(status_code=400, detail="종목명 또는 종목코드를 입력해주세요.")

    flow_data = get_stock_flow_data(ticker.strip(), min_days=30)
    if not flow_data.get("data_available", False):
        return {
            "status": "error",
            "status_code": flow_data.get("status_code", "DATA_NOT_FOUND"),
            "status_message": flow_data.get("status_message", "데이터 없음"),
            "message": flow_data.get("error", "데이터 없음")
        }

    df = flow_data["df"]
    analysis_result = analyze_stock_flow(df)

    return {
        "status": "success",
        "data_available": True,
        "ticker": flow_data["ticker"],
        "name": flow_data["name"],
        "metadata": {
            "updated_at": flow_data["updated_at"],
            "source": flow_data["source"],
            "is_delayed": flow_data["is_delayed"]
        },
        "analysis": analysis_result,
        "investor_breakdown": flow_data.get("investor_breakdown")
    }

# 5. 기술적 지표 + 수급 + 의사결정 API
@app.get("/api/decision/analyze")
def analyze_decision(
    ticker: str = Query(..., description="종목명 또는 종목코드"),
    return_rate: float = Query(0.0, description="현재 수익률 (%)")
):
    if not isinstance(return_rate, (int, float)):
        return_rate = 0.0

    ticker_code, name = resolve_ticker(ticker)
    if not ticker_code:
        raise HTTPException(status_code=404, detail="종목을 찾을 수 없습니다.")

    flow_data = get_stock_flow_data(ticker_code, min_days=30)
    if not flow_data.get("data_available", False):
        return {
            "status": "error",
            "status_code": flow_data.get("status_code", "DATA_NOT_FOUND"),
            "status_message": flow_data.get("status_message", "데이터 없음"),
            "message": flow_data.get("error", "데이터 없음")
        }

    df = flow_data["df"]

    m_info = search_stock_or_etf(ticker_code)
    asset_type = m_info[0].get("asset_type", "STOCK") if m_info else "STOCK"
    market = m_info[0].get("market", "KOSPI") if m_info else "KOSPI"

    from backend.data.market_collector import fetch_market_index_history
    benchmark_df = fetch_market_index_history(market, count=180) if asset_type != "ETF" else None

    res = analyze_stock_decision(
        df, 
        return_rate=return_rate, 
        benchmark_df=benchmark_df, 
        market=market, 
        asset_type=asset_type,
        ticker=ticker_code,
        name=name,
        has_position=(return_rate != 0.0),
    )

    cross_res = analyze_cross_indicators(
        flow_analysis=res.get("flow_analysis"),
        technical_analysis=res.get("technical_analysis"),
        decision_analysis=res.get("decision")
    )


    # 6. Fundamental State (Additive field, ETF는 Snapshot 로딩 방지)
    if asset_type == "ETF":
        fundamental_state = {
            "ticker": ticker_code,
            "name": name,
            "market": "ETF",
            "asset_type": "ETF",
            "data_state": "NOT_APPLICABLE",
            "data_quality": {
                "available_metric_count": 0,
                "missing_metric_count": 13,
                "coverage_ratio": 0.0
            },
            "earnings_state": {
                "status": "UNKNOWN",
                "operating_profit": None,
                "net_profit": None,
                "revenue": None,
                "fiscal_period": None
            },
            "profitability": {
                "roe": {"value": None, "sign": "UNKNOWN"},
                "operating_margin": {"value": None, "sign": "UNKNOWN"},
                "net_margin": {"value": None, "sign": "UNKNOWN"}
            },
            "growth": {
                "revenue": {"raw_growth_rate": None, "status": "NOT_COMPARABLE", "direction": "UNKNOWN"},
                "operating_profit": {"raw_growth_rate": None, "status": "NOT_COMPARABLE", "direction": "UNKNOWN"},
                "net_profit": {"raw_growth_rate": None, "status": "NOT_COMPARABLE", "direction": "UNKNOWN"}
            },
            "valuation": {
                "per": None,
                "per_status": "UNKNOWN",
                "pbr": None,
                "pbr_status": "UNKNOWN",
                "eps": None,
                "bps": None
            },
            "balance_sheet": {
                "debt_ratio": None,
                "quick_ratio": None,
                "sector_adjustment_available": False
            },
            "summary_flags": []
        }
    else:
        from backend.engine.fundamental_state_engine import get_fundamental_state
        fundamental_state = get_fundamental_state(ticker_code)

    return {
        "status": "success",
        "ticker": ticker_code,
        "name": name,
        "market": "ETF" if asset_type == "ETF" else market,
        "asset_type": asset_type,
        "metadata": {
            "updated_at": flow_data["updated_at"],
            "source": flow_data["source"],
            "is_delayed": flow_data["is_delayed"]
        },
        "data": res,
        "investor_breakdown": flow_data.get("investor_breakdown"),
        "cross_analysis": cross_res,
        "fundamental_state": fundamental_state
    }

# 6. 포트폴리오 조회 API (asset_type: 'STOCK' 또는 'ETF')
@app.get("/api/portfolio")
def get_portfolio(asset_type: str = Query("STOCK", description="자산분류 ('STOCK': 개별주식, 'ETF': ETF)")):
    _mark_portfolio_request_start()
    try:
        target_asset_type = asset_type.upper() if asset_type else "STOCK"
        data = pe.analyze_portfolio(asset_type=target_asset_type)

        if target_asset_type == "ETF":
            data["fundamental_assessment"] = {
                "status": "NOT_APPLICABLE",
                "asset_type": "ETF",
                "message": "ETF is not applicable for corporate fundamental metrics"
            }
            for it in data.get("items", []):
                it["fundamental_state"] = {
                    "ticker": it.get("ticker", ""),
                    "name": it.get("name", ""),
                    "market": it.get("market", "ETF"),
                    "asset_type": "ETF",
                    "data_state": "NOT_APPLICABLE",
                    "summary_flags": []
                }
        else:
            from backend.engine.portfolio_assessment_engine import assess_portfolio_fundamentals
            assessment = assess_portfolio_fundamentals(portfolio_data=data, asset_type="STOCK")
            data["fundamental_assessment"] = {
                "coverage": assessment.get("coverage"),
                "raw_assessment": assessment.get("raw_assessment"),
                "state_summary": assessment.get("state_summary")
            }
            # 종목별 fundamental_state 연결
            assessment_items_map = {
                it.get("ticker"): it.get("fundamental_state") or it.get("state")
                for it in assessment.get("items", [])
            }
            for it in data.get("items", []):
                t = it.get("ticker")
                if t in assessment_items_map:
                    it["fundamental_state"] = assessment_items_map[t]

        return {
            "status": "success",
            "asset_type": target_asset_type,
            "db_source": data.get("db_source", db.get_db_source()),
            "data": data
        }
    except db.DatabaseUnavailableError as e:
        raise HTTPException(
            status_code=503,
            detail={
                "status": "error",
                "error_code": "DB_UNAVAILABLE",
                "db_source": getattr(e, "db_source", "POSTGRESQL"),
                "message": str(e)
            }
        )
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))
    finally:
        _mark_portfolio_request_end()

# 6-1. 15초 자동 타이머 전용 초경량 시세 조회 API
@app.get("/api/portfolio/live-prices")
def get_portfolio_live_prices(asset_type: str = Query("STOCK", description="자산분류 ('STOCK': 개별주식, 'ETF': ETF)")):
    try:
        data = pe.get_portfolio_live_prices(asset_type=asset_type)
        return data
    except db.DatabaseUnavailableError as e:
        raise HTTPException(
            status_code=503,
            detail={
                "status": "error",
                "error_code": "DB_UNAVAILABLE",
                "db_source": getattr(e, "db_source", "POSTGRESQL"),
                "message": str(e)
            }
        )
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))

# 6-2. 실시간 종목/ETF 자동완성 연관검색 API
@app.get("/api/stock/search")
def search_stock_or_etf_api(
    query: str = Query(..., description="검색어 (한글 종목명/코드/ETF 브랜드명/초성)"),
    asset_type: Optional[str] = Query("ALL", description="자산 유형 ('STOCK': 주식, 'ETF': ETF, 'ALL': 전체)")
):
    candidates = search_all_stock_or_etf(query, asset_type=asset_type or "ALL")
    return {
        "status": "success",
        "query": query,
        "asset_type": asset_type,
        "count": len(candidates),
        "candidates": candidates[:10]  # 상위 10개 연관종목 추천
    }

# 7. 포트폴리오 종목 추가 API
@app.post("/api/portfolio")
def add_portfolio_stock(req: AddStockRequest):
    ticker, name = resolve_ticker(req.ticker_or_name, asset_type_hint=req.asset_type)
    if not ticker:
        raise HTTPException(status_code=404, detail=f"'{req.ticker_or_name}' 종목을 찾을 수 없습니다. 종목명 또는 6자리 코드를 확인 후 다시 시도해 주세요.")

    res = db.add_stock(
        name=name,
        ticker=ticker,
        avg_price=req.avg_price,
        quantity=req.quantity,
        buy_date=req.buy_date or "",
        investment_purpose=req.investment_purpose or "장기투자",
        sector=req.sector or "기타",
        asset_type=req.asset_type or "STOCK",
        market=req.market or "KOSPI"
    )
    if not res.get("success", False):
        raise HTTPException(status_code=500, detail=res.get("error", "종목 추가 실패"))

    # 종목 추가 성공 시 백엔드 포트폴리오 분석 캐시 즉시 무효화
    pe.invalidate_portfolio_cache(req.asset_type)

    return {
        "status": "success",
        "message": res["message"],
        "id": res.get("id")
    }


# 8. 포트폴리오 종목 삭제 API
@app.delete("/api/portfolio/{item_id}")
def delete_portfolio_stock(item_id: int):
    success = db.delete_stock(item_id)
    if not success:
        raise HTTPException(status_code=404, detail="해당 종목을 찾을 수 없거나 이미 삭제되었습니다.")
    
    # 종목 삭제 성공 시 포트폴리오 분석 캐시 전체 무효화
    pe.invalidate_portfolio_cache()
    
    return {
        "status": "success",
        "message": f"포트폴리오 종목(ID: {item_id})이 삭제되었습니다."
    }

# 8-2. 포트폴리오 종목 수정 API (매입단가, 보유수량, 업종)
@app.put("/api/portfolio/{item_id}")
def update_portfolio_stock(item_id: int, req: UpdateStockRequest):
    res = db.update_stock(
        item_id=item_id,
        avg_price=req.avg_price,
        quantity=req.quantity,
        buy_date=req.buy_date or "",
        investment_purpose=req.investment_purpose or "장기투자",
        sector=req.sector or "기타",
        market=req.market or "KOSPI"
    )
    if not res.get("success", False):
        raise HTTPException(status_code=400, detail=res.get("error", "종목 수정 실패"))
    return {
        "status": "success",
        "message": res["message"]
    }

# 9. 추가매수 시뮬레이션 API
@app.post("/api/portfolio/simulate-add-buy")
def simulate_add_buy(req: SimulateAddBuyRequest):
    current_price = 0.0
    current_avg_price = 0.0
    current_qty = 0

    if req.item_id:
        stock = db.get_stock_by_id(req.item_id)
        if not stock:
            raise HTTPException(status_code=404, detail="포트폴리오 종목을 찾을 수 없습니다.")
        current_avg_price = float(stock["avg_price"])
        current_qty = int(stock["quantity"])
        
        flow_data = get_stock_flow_data(stock["ticker"], min_days=5)
        if flow_data.get("data_available", False):
            current_price = float(flow_data["df"].iloc[-1]['close_price'])
        else:
            current_price = current_avg_price

    elif req.ticker_or_name:
        flow_data = get_stock_flow_data(req.ticker_or_name, min_days=5)
        if flow_data.get("data_available", False):
            current_price = float(flow_data["df"].iloc[-1]['close_price'])
        current_avg_price = current_price
        current_qty = 10
    else:
        raise HTTPException(status_code=400, detail="item_id 또는 ticker_or_name을 입력해주세요.")

    res = pe.calculate_additional_buy(
        current_price=current_price,
        current_avg_price=current_avg_price,
        current_qty=current_qty,
        add_price=req.add_price,
        add_qty=req.add_quantity or 0,
        add_amount=req.add_amount or 0.0
    )

    return {
        "status": "success",
        "simulation": res
    }

# 9. AI Q&A 종목/ETF 식별 검색 API
@app.get("/api/qna/search")
def search_qna_stock_or_etf(q: str = ""):
    candidates = search_stock_or_etf(q)
    return {
        "status": "success",
        "query": q,
        "count": len(candidates),
        "candidates": candidates
    }

# 10. AI Q&A 실시간 뉴스 검색 API (비동기 처리 - 블로킹 방지)
@app.get("/api/qna/news")
async def get_qna_stock_news(ticker: str = "", name: str = "", query: str = ""):
    loop = asyncio.get_event_loop()
    res = await loop.run_in_executor(
        None,
        partial(fetch_qna_stock_news, ticker=ticker, name=name, query=query)
    )
    return res

# 11. AI Q&A 공식자료 검색 API (DART/정부기관/ETF 운용사 - 비동기 처리)
@app.get("/api/qna/official")
async def get_qna_official_docs(
    ticker: str = "",
    name: str = "",
    query: str = "",
    asset_type: str = "STOCK",
    manager: str = ""
):
    loop = asyncio.get_event_loop()
    res = await loop.run_in_executor(
        None,
        partial(
            fetch_official_documents,
            ticker=ticker,
            name=name,
            query=query,
            asset_type=asset_type,
            manager=manager
        )
    )
    return res

# 12. AI Q&A 출처 및 인용 (Citations) 생성 API (STEP 5)
@app.get("/api/qna/citations")
async def get_qna_citations(
    ticker: str = "",
    name: str = "",
    query: str = "",
    asset_type: str = "STOCK",
    manager: str = ""
):
    loop = asyncio.get_event_loop()
    news_res = await loop.run_in_executor(
        None,
        partial(fetch_qna_stock_news, ticker=ticker, name=name, query=query)
    )
    official_res = await loop.run_in_executor(
        None,
        partial(
            fetch_official_documents,
            ticker=ticker,
            name=name,
            query=query,
            asset_type=asset_type,
            manager=manager
        )
    )
    
    news_items = news_res.get("items", []) if news_res.get("status") == "success" else []
    official_items = official_res.get("items", []) if official_res.get("status") == "success" else []

    citations = generate_citations(news_items, official_items)

    return {
        "status": "success",
        "count": len(citations),
        "citations": citations,
        "raw_news_count": len(news_items),
        "raw_official_count": len(official_items)
    }

# 13. STEP 6 — 근거 기반 종합 AI Q&A 리포트 생성 API
@app.get("/api/qna/answer")
async def get_qna_grounded_answer(
    ticker: str = "",
    name: str = "",
    query: str = "",
    asset_type: str = "STOCK",
    manager: str = ""
):
    loop = asyncio.get_event_loop()
    res = await loop.run_in_executor(
        None,
        partial(
            generate_grounded_qna_answer,
            ticker=ticker,
            name=name,
            query=query,
            asset_type=asset_type,
            manager=manager
        )
    )
    return res

# AI Q&A KOSPI/KOSDAQ 전체 상장종목 실시간 검색 API
@app.get("/api/qna/search-target")
def qna_search_target(query: str = Query(..., description="검색어 (종목명/코드/ETF)")):
    candidates = search_all_stock_or_etf(query)
    return {
        "status": "success",
        "query": query,
        "count": len(candidates),
        "candidates": candidates
    }

# =========================================================
# 🧪 7차 Forward Test 전진검증 전용 API 엔드포인트
# =========================================================
@app.get("/api/forward-test/dashboard")
def get_forward_test_dashboard():
    """Forward Test 대시보드 종합 통계 및 이력 반환 API"""
    from backend.engine.forward_test_engine import get_forward_test_dashboard_stats
    stats = get_forward_test_dashboard_stats()
    return {
        "status": "success",
        "data": stats
    }

@app.post("/api/forward-test/evaluate")
def trigger_forward_test_evaluate():
    """Forward Test 5D/10D/20D 미래 성과 자동 추적 및 평가 API"""
    from backend.engine.forward_test_engine import evaluate_forward_outcomes
    res = evaluate_forward_outcomes()
    return {
        "status": "success",
        "result": res
    }

@app.post("/api/forward-test/record")
def record_forward_test_snapshot(payload: dict = Body(...)):
    """Forward Test 신호 스냅샷 수동/자동 독립 기록 API"""
    from backend.engine.forward_test_engine import record_signal_snapshot
    ticker = payload.get("ticker", "")
    name = payload.get("name", "")
    asset_type = payload.get("asset_type", "STOCK")
    price = payload.get("price", 0.0)
    analysis_data = payload.get("analysis_data", {})

    if not ticker or not price:
        raise HTTPException(status_code=400, detail="필수 종목정보가 부족합니다.")

    success = record_signal_snapshot(
        ticker=ticker,
        name=name,
        asset_type=asset_type,
        price=price,
        analysis_data=analysis_data
    )
    return {
        "status": "success" if success else "ignored",
        "recorded": success
    }

@app.delete("/api/forward-test/record/{signal_id}")
def delete_forward_test_signal(signal_id: int):
    """Forward Test 신호 스냅샷 삭제 API"""
    from backend.engine.forward_test_engine import delete_signal_snapshot
    success = delete_signal_snapshot(signal_id)
    if not success:
        raise HTTPException(status_code=404, detail="해당 신호를 찾을 수 없거나 이미 삭제되었습니다.")
    return {"status": "success", "message": f"신호(ID: {signal_id})가 삭제되었습니다."}


@app.get("/api/forward-test/drm-readonly")
def get_drm_forward_test_readonly():
    """
    [실험·읽기 전용] 독립 DRM Forward Test(drm.db) 스냅샷 및 성과 추적 조회 API.
    - 기존 운영 DB(SQLite/Supabase), V2 엔진, AI 추천에 일절 접근·쓰기하지 않음.
    - PC 로컬 DRM DB 미존재 환경(Render 모바일 등)에서는 오류 없이 unavailable 반환.
    """
    import sqlite3
    from urllib.parse import quote

    default_drm_db = os.path.abspath(
        os.path.join(os.path.dirname(os.path.dirname(__file__)), "..", "stock_drm_worktree", "drm", "data", "drm.db")
    )
    drm_db_path = os.environ.get("DRM_DB_PATH") or default_drm_db

    if not os.path.exists(drm_db_path):
        # 2순위 (Render 모바일 / 원격 환경): Supabase 독립 요약 테이블(drm_ft_snapshots) 읽기 전용 조회
        db_url = (os.environ.get("DATABASE_URL") or "").strip()
        if db_url.startswith("postgres"):
            pg_conn = None
            try:
                import json as _json
                import psycopg2
                pg_conn = psycopg2.connect(db_url, connect_timeout=8)
                pg_conn.set_session(readonly=True, autocommit=True)
                with pg_conn.cursor() as cur:
                    cur.execute(
                        "SELECT payload_json, synced_at FROM drm_ft_snapshots WHERE market = %s",
                        ("KOSPI200",),
                    )
                    row = cur.fetchone()
                if row and row[0]:
                    payload = _json.loads(row[0])
                    if isinstance(payload, dict) and isinstance(payload.get("summary"), dict):
                        payload["summary"]["synced_at"] = row[1]
                    return {"status": "success", "source": "supabase_snapshot", "data": payload}
                return {
                    "status": "empty",
                    "message": "동기화된 DRM Forward Test 스냅샷이 아직 없습니다. PC에서 DRM_ForwardTest_실행.bat을 1회 실행해 주세요.",
                }
            except Exception:
                return {
                    "status": "unavailable",
                    "message": "DRM Forward Test 원격 스냅샷을 조회할 수 없습니다. (기존 앱 기능에는 영향 없음)",
                }
            finally:
                if pg_conn is not None:
                    try:
                        pg_conn.close()
                    except Exception:
                        pass
        return {
            "status": "unavailable",
            "message": "PC 로컬 DRM Forward Test DB(drm.db)가 연결되어 있지 않습니다.",
        }

    conn = None
    try:
        db_uri = "file:" + quote(drm_db_path.replace("\\", "/"), safe="/:") + "?mode=ro"
        conn = sqlite3.connect(db_uri, uri=True, timeout=2.0)
        conn.row_factory = sqlite3.Row

        tbl = conn.execute(
            "SELECT name FROM sqlite_master WHERE type='table' AND name='drm_ft_runs'"
        ).fetchone()
        if not tbl:
            return {"status": "empty", "message": "DRM Forward Test 기록이 아직 없습니다."}

        runs = [
            dict(r)
            for r in conn.execute(
                "SELECT as_of_date, market, run_at, model_bundle_version, benchmark_code, "
                "benchmark_close, universe_count, data_status, elapsed_sec "
                "FROM drm_ft_runs WHERE market='KOSPI200' ORDER BY as_of_date"
            ).fetchall()
        ]
        if not runs:
            return {"status": "empty", "message": "DRM Forward Test 기록이 아직 없습니다."}

        latest = runs[-1]
        latest_dt = latest["as_of_date"]

        latest_sigs = [
            dict(r)
            for r in conn.execute(
                "SELECT * FROM drm_ft_signals WHERE as_of_date=? AND market='KOSPI200' ORDER BY model_id",
                (latest_dt,),
            ).fetchall()
        ]
        latest_pos = [
            dict(r)
            for r in conn.execute(
                "SELECT model_id, rank, ticker, name, entry_ref_price, entry_exec_date, entry_exec_price, "
                "target_weight, price_score_90, flow_score_10, total_score_100, ffcs_score, flow_complete, "
                "dcr, ucr, capture_spread, rs_60d, rs_125d, confidence_grade "
                "FROM drm_ft_positions WHERE as_of_date=? AND market='KOSPI200' ORDER BY model_id, rank",
                (latest_dt,),
            ).fetchall()
        ]
        pos_by_model = {}
        for p in latest_pos:
            pos_by_model.setdefault(p["model_id"], []).append(p)

        model_order = [
            "V2_A_REGIME_CAP20",
            "V2_ABL_WEIGHTS_CAP20",
            "V1_GATE70_CAP20",
            "LOW_VOL_10",
            "SIMPLE_RS_10",
            "BENCHMARK_KS200",
        ]
        sig_by_model = {s["model_id"]: s for s in latest_sigs}
        latest_models = []
        for mid in model_order:
            s = sig_by_model.get(mid)
            if not s:
                continue
            latest_models.append({
                "model_id": mid,
                "score_scope": s["score_scope"],
                "weighting_policy": s["weighting_policy"],
                "rec_count": s["rec_count"],
                "planned_equity_weight": s["planned_equity_weight"],
                "planned_cash_weight": s["planned_cash_weight"],
                "no_rec_reason": s["no_rec_reason"],
                "positions": pos_by_model.get(mid, []),
            })

        # 20 / 60 / 125-day aggregated forward outcomes
        all_sigs = [
            dict(r)
            for r in conn.execute(
                "SELECT as_of_date, model_id, rec_count, "
                "eval_20d_date, eval_20d_port_net_pct, eval_20d_eq_only_net_pct, eval_20d_bm_pct, eval_20d_port_excess_pct, eval_20d_eq_excess_pct, "
                "eval_60d_date, eval_60d_port_net_pct, eval_60d_eq_only_net_pct, eval_60d_bm_pct, eval_60d_port_excess_pct, eval_60d_eq_excess_pct, eval_60d_mdd_pct, "
                "eval_125d_date, eval_125d_port_net_pct, eval_125d_eq_only_net_pct, eval_125d_bm_pct, eval_125d_port_excess_pct, eval_125d_eq_excess_pct, eval_125d_mdd_pct "
                "FROM drm_ft_signals WHERE market='KOSPI200' ORDER BY as_of_date"
            ).fetchall()
        ]
        sigs_by_model = {}
        counts_by_date = {}
        for r in all_sigs:
            sigs_by_model.setdefault(r["model_id"], []).append(r)
            counts_by_date.setdefault(r["as_of_date"], {})[r["model_id"]] = r["rec_count"]

        horizon_stats = []
        for mid in model_order:
            mrows = sigs_by_model.get(mid, [])
            item = {"model_id": mid}
            for h in (20, 60, 125):
                done = [r for r in mrows if r.get(f"eval_{h}d_date") is not None]
                if done:
                    p_ex = [r[f"eval_{h}d_port_excess_pct"] for r in done if r.get(f"eval_{h}d_port_excess_pct") is not None]
                    e_ex = [r[f"eval_{h}d_eq_excess_pct"] for r in done if r.get(f"eval_{h}d_eq_excess_pct") is not None]
                    item[f"d{h}"] = {
                        "count": len(done),
                        "avg_port_excess_pct": round(sum(p_ex) / len(p_ex), 2) if p_ex else None,
                        "avg_eq_excess_pct": round(sum(e_ex) / len(e_ex), 2) if e_ex else None,
                    }
                else:
                    item[f"d{h}"] = {"count": 0, "avg_port_excess_pct": None, "avg_eq_excess_pct": None}
            horizon_stats.append(item)

        recent_runs = []
        for r in reversed(runs[-30:]):
            dt = r["as_of_date"]
            cm = counts_by_date.get(dt, {})
            recent_runs.append({
                "as_of_date": dt,
                "benchmark_close": r["benchmark_close"],
                "data_status": r["data_status"],
                "v2_a": cm.get("V2_A_REGIME_CAP20", 0),
                "v2_abl": cm.get("V2_ABL_WEIGHTS_CAP20", 0),
                "v1_g70": cm.get("V1_GATE70_CAP20", 0),
                "low_vol": cm.get("LOW_VOL_10", 0),
                "simple_rs": cm.get("SIMPLE_RS_10", 0),
            })

        nav_days = conn.execute(
            "SELECT COUNT(DISTINCT nav_date) FROM drm_ft_daily_nav WHERE market='KOSPI200'"
        ).fetchone()[0]

        return {
            "status": "success",
            "data": {
                "summary": {
                    "recorded_days": len(runs),
                    "target_days_min": 125,
                    "target_days_max": 250,
                    "first_date": runs[0]["as_of_date"],
                    "latest_date": latest_dt,
                    "benchmark_close": latest["benchmark_close"],
                    "universe_count": latest["universe_count"],
                    "data_status": latest["data_status"],
                    "model_bundle_version": latest["model_bundle_version"],
                    "integration_status": "NOT_READY",
                    "kosdaq150_status": "DEFERRED_API_REQUIRED",
                    "nav_days": nav_days,
                },
                "latest_models": latest_models,
                "horizon_stats": horizon_stats,
                "recent_runs": recent_runs,
            },
        }
    except Exception as e:
        return {"status": "error", "message": f"DRM DB 읽기 전용 조회 오류: {e}"}
    finally:
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass

# 프론트엔드 정적 파일 서빙 (HTML5 Dashboard UI)
frontend_dir = os.path.join(os.path.dirname(os.path.dirname(__file__)), "frontend")
if os.path.exists(frontend_dir):
    app.mount("/", StaticFiles(directory=frontend_dir, html=True), name="frontend")

if __name__ == "__main__":
    port = int(os.environ.get("PORT", 8800))
    uvicorn.run("backend.main:app", host="0.0.0.0", port=port, reload=True)
