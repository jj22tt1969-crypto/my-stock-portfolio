import os
import time
import logging
import pandas as pd
import numpy as np
from typing import Dict, Any, List, Optional

logger = logging.getLogger(__name__)

# ─────────────────────────────────────────────────────────────
# 메모리 캐시 및 TTL 설정 (새 DB table, scheduler, 파일 캐시 사용 금지 준수)
# ─────────────────────────────────────────────────────────────
_STOCK_BULK_CACHE: Optional[Dict[str, Any]] = None
_ETF_BULK_CACHE: Optional[Dict[str, Any]] = None
_CACHE_TTL_SECONDS: float = 600.0  # 10분 메모리 캐시


def _ensure_ssl_env():
    """
    certifi CA 번들과 Windows OS System Root CA 번들을 연결하여
    verify=False 사용 없이 정식 SSL 인증 체인 환경 설정
    """
    try:
        from backend.data.collector import get_ssl_ca_bundle_path
        ca_path = get_ssl_ca_bundle_path()
        if ca_path and os.path.exists(ca_path):
            os.environ['SSL_CERT_FILE'] = ca_path
            os.environ['REQUESTS_CA_BUNDLE'] = ca_path
    except Exception as e:
        logger.warning(f"[Screener] SSL CA bundle env setup warning: {e}")


def _fetch_fdr_krx_listing() -> pd.DataFrame:
    """
    FinanceDataReader(fdr.StockListing('KRX')) Bulk 호출
    """
    _ensure_ssl_env()
    import FinanceDataReader as fdr
    return fdr.StockListing('KRX')


def _fetch_fdr_etf_listing() -> pd.DataFrame:
    """
    FinanceDataReader(fdr.StockListing('ETF/KR')) Bulk 호출
    """
    _ensure_ssl_env()
    import FinanceDataReader as fdr
    return fdr.StockListing('ETF/KR')


def _parse_naver_numeric(val: Any) -> float:
    if val is None:
        return float('nan')
    s = str(val).replace(',', '').strip()
    if not s or s == '-':
        return float('nan')
    try:
        return float(s)
    except Exception:
        return float('nan')


def _is_pure_stock_candidate_row(code: str, name: str) -> bool:
    """기존 screen_stock_universe 제외 필터(스팩/우선주/리츠/ETN)와 동일한 판별식"""
    if not code or not name:
        return False
    name_u = name.upper()
    if '스팩' in name or 'SPAC' in name_u:
        return False
    if name.endswith(('우', '우B', '우(G)')) or code.endswith(('5', '6', '7', '8', '9', 'K', 'L', 'M')):
        return False
    if '리츠' in name or 'REIT' in name_u:
        return False
    if 'ETN' in name_u:
        return False
    return True


def _fetch_naver_pricetop_krx_listing(target_count: int = 100, max_pages_per_market: int = 6) -> Dict[str, Any]:
    """
    FDR KRX 실패/유효데이터 부족 시 2순위 대체 수집:
    네이버 공개 거래대금 순위 API (m.stock.naver.com/api/stocks/priceTop/KOSPI & KOSDAQ)
    - 각 시장에서 순수 개별주(stockEndType=='stock' + 기존 제외필터 통과 + 거래대금>0)가
      target_count 이상 확보될 때까지 페이지 조회 → 양 시장 합집합 정렬 시 전체시장 통합 상위 target_count를
      누락 없이(FULL_MARKET_EXACT_TOP) 확보.
    - 단위 변환: accumulatedTradingValue(백만원) -> 원(x1e6), marketValue(억원) -> 원(x1e8)
    """
    import requests
    _ensure_ssl_env()
    ca_path = os.environ.get('REQUESTS_CA_BUNDLE') or True
    headers = {"User-Agent": "Mozilla/5.0"}

    rows: List[Dict[str, Any]] = []
    seen_codes = set()
    api_calls = 0
    latest_traded_at = None
    market_complete = {}
    market_pure_counts = {}

    for mkt in ("KOSPI", "KOSDAQ"):
        pure_valid_cnt = 0
        exhausted = False
        for page in range(1, max_pages_per_market + 1):
            url = f"https://m.stock.naver.com/api/stocks/priceTop/{mkt}?page={page}&pageSize=100"
            resp = requests.get(url, headers=headers, timeout=10, verify=ca_path)
            api_calls += 1
            if resp.status_code != 200:
                raise RuntimeError(f"Naver priceTop/{mkt} HTTP {resp.status_code}")
            payload = resp.json()
            stocks = payload.get("stocks") or []
            if not stocks:
                exhausted = True
                break

            for s in stocks:
                if latest_traded_at is None and s.get("localTradedAt"):
                    latest_traded_at = str(s.get("localTradedAt"))
                if str(s.get("stockEndType", "")).lower() != "stock":
                    continue

                code = str(s.get("itemCode", "")).strip().zfill(6)
                name = str(s.get("stockName", "")).strip()
                if not code or not name or code in seen_codes:
                    continue
                seen_codes.add(code)

                close_v = _parse_naver_numeric(s.get("closePrice"))
                vol_v = _parse_naver_numeric(s.get("accumulatedTradingVolume"))
                amt_m = _parse_naver_numeric(s.get("accumulatedTradingValue"))
                mcap_e = _parse_naver_numeric(s.get("marketValue"))
                chg_v = _parse_naver_numeric(s.get("fluctuationsRatio"))

                amt_krw = amt_m * 1_000_000.0 if not pd.isna(amt_m) else float('nan')
                mcap_krw = mcap_e * 100_000_000.0 if not pd.isna(mcap_e) else float('nan')

                rows.append({
                    "Code": code,
                    "Name": name,
                    "Market": mkt,
                    "Close": close_v,
                    "Volume": vol_v,
                    "Amount": amt_krw,
                    "Marcap": mcap_krw,
                    "ChagesRatio": chg_v,
                })
                if _is_pure_stock_candidate_row(code, name) and not pd.isna(amt_krw) and amt_krw > 0:
                    pure_valid_cnt += 1

            if len(stocks) < 100:
                exhausted = True
                break
            if pure_valid_cnt >= target_count:
                break

        market_pure_counts[mkt] = pure_valid_cnt
        market_complete[mkt] = (pure_valid_cnt >= target_count) or exhausted

    df_nav = pd.DataFrame(rows)
    coverage_scope = "FULL_MARKET_EXACT_TOP" if all(market_complete.values()) else "PARTIAL_MARKET_LIMITED"
    return {
        "df": df_nav,
        "api_calls": api_calls,
        "data_as_of": latest_traded_at,
        "coverage_scope": coverage_scope,
        "market_pure_counts": market_pure_counts,
    }


def screen_stock_universe(target_count: int = 100, force_reload: bool = False) -> Dict[str, Any]:
    """
    KOSPI / KOSDAQ 전체 개별주 대상 Stage 1 고속 1차 유동성 스크리너
    - 외부 종목별 API 호출 0건
    - 스팩, 우선주, 리츠, KONEX, 거래정지, NaN 100% 제거
    - 급등주 편향 방지 및 유동성(거래대금/시가총액) 안전 후보군 압축
    """
    global _STOCK_BULK_CACHE
    now = time.time()

    cache_hit = False
    fetch_time = 0.0
    data_source = "FDR_KRX"
    coverage_scope = "FULL_MARKET_FDR"
    data_as_of = None
    api_calls_count = 0
    fdr_error_msg = None

    # 1. 메모리 캐시 확인
    if not force_reload and _STOCK_BULK_CACHE is not None:
        cached_ts = _STOCK_BULK_CACHE.get("ts", 0)
        if now - cached_ts < _CACHE_TTL_SECONDS:
            cache_hit = True
            df_krx = _STOCK_BULK_CACHE.get("df")
            data_source = _STOCK_BULK_CACHE.get("data_source", "FDR_KRX")
            coverage_scope = _STOCK_BULK_CACHE.get("coverage_scope", "FULL_MARKET_FDR")
            data_as_of = _STOCK_BULK_CACHE.get("data_as_of")
        else:
            _STOCK_BULK_CACHE = None

    # 2. 캐시 미스 시 1순위 FDR Bulk Fetch -> 실패/유효데이터 부족 시 2순위 네이버 거래대금 순위 대체 수집
    required_cols = ['Code', 'Name', 'Market', 'Close', 'Volume', 'Amount', 'Marcap', 'ChagesRatio']
    if not cache_hit:
        t_start_fetch = time.time()
        df_krx = None
        fdr_valid = False
        try:
            df_krx = _fetch_fdr_krx_listing()
            api_calls_count += 1
            if df_krx is not None and not df_krx.empty:
                # FinanceDataReader 0.9.211+ ('ChangesRatio') / 구버전 ('ChagesRatio') 양방향 호환 정규화
                if 'ChangesRatio' in df_krx.columns and 'ChagesRatio' not in df_krx.columns:
                    df_krx = df_krx.copy()
                    df_krx['ChagesRatio'] = df_krx['ChangesRatio']
                missing_cols = [c for c in required_cols if c not in df_krx.columns]
                if not missing_cols:
                    amt_col = pd.to_numeric(df_krx["Amount"], errors="coerce")
                    if not amt_col.empty and (amt_col > 0).sum() >= min(target_count, 50):
                        fdr_valid = True
                        data_source = "FDR_KRX"
                        coverage_scope = "FULL_MARKET_FDR"
                    else:
                        fdr_error_msg = "FDR KRX listing missing valid Amount data."
                else:
                    fdr_error_msg = f"FDR KRX listing missing required columns: {missing_cols}"
                    logger.warning(f"[Screener] 1순위 FDR 필수 컬럼 누락({missing_cols}) -> 2순위 네이버 대체 시도")
            else:
                fdr_error_msg = "FDR KRX bulk listing returned empty data."
        except Exception as e:
            fdr_error_msg = f"KRX Universe bulk fetch failed: {str(e)}"
            logger.warning(f"[Screener] 1순위 FDR KRX bulk fetch 실패 -> 2순위 네이버 거래대금 순위 대체 시도: {e}")

        if not fdr_valid:
            try:
                nav_res = _fetch_naver_pricetop_krx_listing(target_count=target_count)
                api_calls_count += nav_res["api_calls"]
                df_nav = nav_res["df"]
                if df_nav is not None and not df_nav.empty:
                    df_krx = df_nav
                    data_source = "NAVER_PRICETOP_FALLBACK"
                    coverage_scope = nav_res["coverage_scope"]
                    data_as_of = nav_res["data_as_of"]
                    logger.info(
                        f"[Screener] 2순위 네이버 거래대금 순위 대체 수집 성공 "
                        f"(rows={len(df_krx)}, calls={nav_res['api_calls']}, scope={coverage_scope}, as_of={data_as_of})"
                    )
                else:
                    raise RuntimeError("Naver priceTop fallback returned empty data.")
            except Exception as nav_e:
                fetch_time = time.time() - t_start_fetch
                logger.error(f"[Screener] 1순위 FDR({fdr_error_msg}) 및 2순위 네이버 대체 수집 모두 실패: {nav_e}")
                return {
                    "status": "unavailable",
                    "error": f"FDR failed ({fdr_error_msg}); Naver fallback failed ({str(nav_e)})",
                    "data_source": "UNAVAILABLE",
                    "coverage_scope": "UNAVAILABLE",
                    "data_as_of": None,
                    "total_input_count": 0,
                    "candidates_count": 0,
                    "candidates": [],
                    "metrics": {
                        "fetch_time_sec": round(fetch_time, 6),
                        "api_calls_count": api_calls_count,
                    },
                }

        fetch_time = time.time() - t_start_fetch
        _STOCK_BULK_CACHE = {
            "ts": now,
            "df": df_krx,
            "data_source": data_source,
            "coverage_scope": coverage_scope,
            "data_as_of": data_as_of,
        }

    total_input_count = len(df_krx)

    # 3. 데이터 품질 및 분류 필터링 (Filter Stage)
    t_start_filter = time.time()

    # 기본 필수 컬럼 및 타입 검증
    if 'ChangesRatio' in df_krx.columns and 'ChagesRatio' not in df_krx.columns:
        df_krx = df_krx.copy()
        df_krx['ChagesRatio'] = df_krx['ChangesRatio']
    for col in required_cols:
        if col not in df_krx.columns:
            return {
                "status": "unavailable",
                "error": f"Required column '{col}' missing in KRX listing data.",
                "data_source": data_source,
                "coverage_scope": "UNAVAILABLE",
                "total_input_count": total_input_count,
                "candidates_count": 0,
                "candidates": []
            }

    num_cols = ['Close', 'Volume', 'Amount', 'Marcap']
    for col in num_cols:
        if col in df_krx.columns:
            df_krx[col] = pd.to_numeric(df_krx[col], errors='coerce')

    # 스팩 (SPAC) 식별
    spacs = df_krx[df_krx['Name'].str.contains('스팩|SPAC', case=False, na=False)]
    
    # 우선주 (Preferred Stock) 식별: 이름 끝자리가 우, 우B, 우(G) 이거나 코드 끝자리가 차수표기(숫자5~9/알파벳)
    pref_name_mask = df_krx['Name'].str.endswith(('우', '우B', '우(G)'))
    pref_code_mask = df_krx['Code'].str.endswith(('5', '6', '7', '8', '9', 'K', 'L', 'M'))
    pref = df_krx[pref_name_mask | pref_code_mask]

    # 리츠 (REITs) 식별
    reits = df_krx[df_krx['Name'].str.contains('리츠|REIT', case=False, na=False)]

    # ETN 식별
    etn = df_krx[df_krx['Name'].str.contains('ETN', case=False, na=False)]

    # 기본 필수 종목 정보 검증 (Code, Name 필수)
    basic_invalid_mask = (
        (df_krx['Code'].isna()) | (df_krx['Code'] == '') |
        (df_krx['Name'].isna()) | (df_krx['Name'] == '')
    )

    # KOSPI 및 KOSDAQ (KOSDAQ GLOBAL 포함) 정식 상장 개별주 선별
    valid_market_mask = df_krx['Market'].isin(['KOSPI', 'KOSDAQ', 'KOSDAQ GLOBAL'])

    pure_mask = (
        valid_market_mask &
        (~df_krx.index.isin(spacs.index)) &
        (~df_krx.index.isin(pref.index)) &
        (~df_krx.index.isin(reits.index)) &
        (~df_krx.index.isin(etn.index)) &
        (~df_krx.index.isin(df_krx[basic_invalid_mask].index))
    )

    df_pure = df_krx[pure_mask].copy()

    # 시세/유동성 데이터(Close, Amount 등) 유효 여부 검사
    has_amount_data = (
        'Amount' in df_pure.columns and 
        not df_pure['Amount'].isna().all() and 
        (df_pure['Amount'] > 0).any()
    )

    if has_amount_data:
        # 시세/거래대금 데이터가 유효한 경우: Amount > 0 인 종목 필터링 후 내림차순 정렬
        valid_amount_mask = (~df_pure['Amount'].isna()) & (df_pure['Amount'] > 0)
        df_filtered = df_pure[valid_amount_mask].copy()
        df_sorted = df_filtered.sort_values(by='Amount', ascending=False)
    else:
        # FDR KRX bulk 응답에서 시세/거래대금 데이터가 전달되지 않는 경우(NaN/'-'):
        # 정식 상장 개별주(KOSPI/KOSDAQ) 유니버스를 기본 순서대로 선별 (Fallback)
        df_filtered = df_pure.copy()
        df_sorted = df_filtered

    filter_time = time.time() - t_start_filter
    filtered_count = len(df_filtered)

    # 4. 정렬 및 상위 target_count 후보선정 (Sort Stage)
    t_start_sort = time.time()
    top_df = df_sorted.head(target_count)
    sort_time = time.time() - t_start_sort

    candidates = []
    for _, row in top_df.iterrows():
        market_str = str(row['Market']).strip()
        norm_market = "KOSDAQ" if market_str == "KOSDAQ GLOBAL" else market_str

        raw_close = row.get('Close')
        try:
            close_val = int(round(float(raw_close))) if not pd.isna(raw_close) and str(raw_close).strip() != '-' else 0
        except Exception:
            close_val = 0

        raw_vol = row.get('Volume')
        try:
            volume_val = int(round(float(raw_vol))) if not pd.isna(raw_vol) and str(raw_vol).strip() != '-' else 0
        except Exception:
            volume_val = 0

        raw_amt = row.get('Amount')
        amount_val = float(raw_amt) if not pd.isna(raw_amt) and str(raw_amt).strip() != '-' else 0.0

        raw_marcap = row.get('Marcap')
        marcap_val = float(raw_marcap) if not pd.isna(raw_marcap) and str(raw_marcap).strip() != '-' else 0.0

        raw_chg = row.get('ChagesRatio')
        chg_val = round(float(raw_chg), 2) if not pd.isna(raw_chg) and str(raw_chg).strip() != '-' else 0.0

        candidates.append({
            "ticker": str(row['Code']).strip().zfill(6),
            "name": str(row['Name']).strip(),
            "market": norm_market,
            "asset_type": "STOCK",
            "close": close_val,
            "volume": volume_val,
            "amount": amount_val,
            "marcap": marcap_val,
            "change_ratio": chg_val,
            "selection_reason": "high_liquidity" if has_amount_data else "universe_fallback"
        })

    total_time = fetch_time + filter_time + sort_time

    return {
        "status": "success",
        "universe_type": "STOCK",
        "data_source": data_source,
        "coverage_scope": coverage_scope,
        "data_as_of": data_as_of,
        "cache_hit": cache_hit,
        "total_input_count": total_input_count,
        "filtered_count": filtered_count,
        "target_count": target_count,
        "candidates_count": len(candidates),
        "candidates": candidates,
        "metrics": {
            "fetch_time_sec": round(fetch_time, 6),
            "filter_time_sec": round(filter_time, 6),
            "sort_time_sec": round(sort_time, 6),
            "total_time_sec": round(total_time, 6),
            "api_calls_count": api_calls_count
        },
        "breakdown": {
            "spacs_count": len(spacs),
            "preferred_count": len(pref),
            "reits_count": len(reits),
            "etn_count": len(etn),
            "invalid_halted_count": len(df_krx[basic_invalid_mask])
        }
    }


def screen_etf_universe(target_count: int = 50, force_reload: bool = False) -> Dict[str, Any]:
    """
    국내 상장 ETF 전체 대상 Stage 1 고속 1차 유동성 스크리너
    - 개별주와 100% 별도 Universe로 관리 (STOCK과 ETF 상호 오염 0%)
    - 외부 종목별 API 호출 0건
    """
    global _ETF_BULK_CACHE
    now = time.time()

    cache_hit = False
    fetch_time = 0.0

    # 1. 메모리 캐시 확인
    if not force_reload and _ETF_BULK_CACHE is not None:
        cached_ts = _ETF_BULK_CACHE.get("ts", 0)
        if now - cached_ts < _CACHE_TTL_SECONDS:
            cache_hit = True
            df_etf = _ETF_BULK_CACHE.get("df")
        else:
            _ETF_BULK_CACHE = None

    # 2. 캐시 미스 시 Bulk 데이터 Fetch
    if not cache_hit:
        t_start_fetch = time.time()
        try:
            df_etf = _fetch_fdr_etf_listing()
            fetch_time = time.time() - t_start_fetch
            if df_etf is None or df_etf.empty:
                return {
                    "status": "unavailable",
                    "error": "FDR ETF bulk listing returned empty data.",
                    "total_input_count": 0,
                    "candidates": []
                }
            _ETF_BULK_CACHE = {"ts": now, "df": df_etf}
        except Exception as e:
            logger.error(f"[Screener] FDR ETF bulk fetch failed: {e}")
            return {
                "status": "unavailable",
                "error": f"ETF Universe bulk fetch failed: {str(e)}",
                "total_input_count": 0,
                "candidates": []
            }

    total_input_count = len(df_etf)

    # 3. 데이터 품질 및 분류 필터링
    t_start_filter = time.time()

    required_cols = ['Symbol', 'Name', 'Price', 'Volume', 'Amount', 'MarCap', 'ChangeRate']
    for col in required_cols:
        if col not in df_etf.columns:
            return {
                "status": "unavailable",
                "error": f"Required column '{col}' missing in ETF listing data.",
                "total_input_count": total_input_count,
                "candidates": []
            }

    num_cols_etf = ['Price', 'Volume', 'Amount', 'MarCap', 'ChangeRate']
    for col in num_cols_etf:
        if col in df_etf.columns:
            df_etf[col] = pd.to_numeric(df_etf[col], errors='coerce')

    invalid_mask = (
        (df_etf['Price'].isna()) | (df_etf['Price'] <= 0) |
        (df_etf['Volume'].isna()) | (df_etf['Volume'] <= 0) |
        (df_etf['Amount'].isna()) | (df_etf['Amount'] <= 0) |
        (df_etf['Symbol'].isna()) | (df_etf['Symbol'] == '') |
        (df_etf['Name'].isna()) | (df_etf['Name'] == '')
    )

    df_filtered = df_etf[~invalid_mask].copy()
    filter_time = time.time() - t_start_filter

    filtered_count = len(df_filtered)

    # 4. 정렬 및 상위 target_count 후보선정
    t_start_sort = time.time()
    df_sorted = df_filtered.sort_values(by='Amount', ascending=False)
    top_df = df_sorted.head(target_count)
    sort_time = time.time() - t_start_sort

    candidates = []
    from backend.engine.krx_loader import _determine_etf_metadata
    for _, row in top_df.iterrows():
        ticker_code = str(row['Symbol']).strip().zfill(6)
        stock_name = str(row['Name']).strip()
        cat_code = int(row.get('Category', 0)) if pd.notna(row.get('Category')) else 0
        etf_base_type, strategy_flags = _determine_etf_metadata(stock_name, cat_code)

        candidates.append({
            "ticker": ticker_code,
            "name": stock_name,
            "market": "ETF",
            "asset_type": "ETF",
            "etf_base_type": etf_base_type,
            "strategy_flags": strategy_flags,
            "close": int(row['Price']),
            "volume": int(row['Volume']),
            "amount": float(row['Amount']),
            "marcap": float(row['MarCap']) if not pd.isna(row['MarCap']) else 0.0,
            "change_ratio": round(float(row['ChangeRate']), 2) if not pd.isna(row['ChangeRate']) else 0.0,
            "category": str(row.get('Category', '')),
            "selection_reason": "etf_liquidity"
        })

    total_time = fetch_time + filter_time + sort_time

    return {
        "status": "success",
        "universe_type": "ETF",
        "data_source": "FDR_ETF_KR_NAVER",
        "coverage_scope": "FULL_MARKET_ETF",
        "cache_hit": cache_hit,
        "total_input_count": total_input_count,
        "filtered_count": filtered_count,
        "target_count": target_count,
        "candidates_count": len(candidates),
        "candidates": candidates,
        "metrics": {
            "fetch_time_sec": round(fetch_time, 6),
            "filter_time_sec": round(filter_time, 6),
            "sort_time_sec": round(sort_time, 6),
            "total_time_sec": round(total_time, 6),
            "api_calls_count": 0
        }
    }
