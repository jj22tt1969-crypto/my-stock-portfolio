"""
STEP 3B — P2 기술지표·ETF 유형별 위험 통제 및 실제 거래정지 가드레일 Shadow 엔진
(STRICTLY ISOLATED / READ-ONLY / NON-INTRUSIVE)

설계 원칙:
- Feature Flag(ENABLE_P2_SHADOW)는 기본 False(OFF)입니다.
- 기존 실사용 엔진(decision_engine, decision_shadow_p1_engine, technical_engine,
  timing_engine, flow_engine, portfolio_engine, recommendation_analysis_engine,
  qna_llm_engine) 및 DB/API 응답 구조를 일체 변경하지 않습니다.
- 입력 객체(df, flow_res, tech_res, timing_res, legacy_decision_res, p1_shadow_res)를
  제자리(in-place)에서 수정하지 않습니다.
- 동일 입력에 대해 항상 동일 결과를 반환하는 결정론적 로직을 적용합니다.
- 거래정지 종목은 영구 하드코딩하지 않으며, 공식 거래 상태 조회 결과(또는 외부 주입된
  특정 시점의 공식 거래 상태)를 최우선으로 판정합니다.
"""

import time
from datetime import datetime
from typing import Dict, Any, List, Optional, Tuple
import pandas as pd
import numpy as np

from backend.engine.decision_shadow_p1_engine import (
    evaluate_p1_shadow_decision,
    analyze_bollinger_shadow,
    analyze_new_low_support_shadow,
    analyze_rsi_rebound_shadow,
)
from backend.engine.recommendation_analysis_engine import classify_etf_type

# 기본 OFF Feature Flag — 사용자 승인 전 실사용 경로 연결 금지
ENABLE_P2_SHADOW: bool = False

# 공식 거래 가능 상태 상수
TRADABILITY_TRADABLE = "TRADABLE"
TRADABILITY_HALTED = "TRADING_HALTED"
TRADABILITY_UNVERIFIED = "TRADABILITY_UNVERIFIED"
TRADABILITY_DATA_INVALID = "MARKET_DATA_INVALID"

# 실행 가능성 상수
EXEC_EXECUTABLE = "EXECUTABLE"
EXEC_BLOCKED = "BLOCKED"
EXEC_UNVERIFIED = "UNVERIFIED"
EXEC_DATA_INVALID = "RESTRICTED_DATA_INVALID"

# 5분 TTL 메모리 캐시 (중복 외부 조회 최소화)
_TRADABILITY_CACHE: Dict[str, Tuple[float, Dict[str, Any]]] = {}
_TRADABILITY_CACHE_TTL = 300.0


def fetch_official_tradability_status(
    ticker: str,
    use_cache: bool = True,
    timeout: float = 3.5,
) -> Dict[str, Any]:
    """
    공식 KRX 실시간 종목 상태(기존 collector 경로의 Naver Stock Basic API 동기화) 및
    거래정지 확인 시 KOSCOM/KRX 공시(disclosure API)를 조회해 거래 가능 상태를 반환합니다.

    - 영구 하드코딩 없음: 거래재개 시 최신 상태에 따라 즉시 TRADABLE로 전환됩니다.
    - 조회 실패 시 임의로 거래정지 또는 정상 거래로 단정하지 않고 TRADABILITY_UNVERIFIED 반환.
    """
    now_ts = time.time()
    now_iso = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    clean_ticker = str(ticker or "").strip().upper()
    if not clean_ticker:
        return {
            "tradability_status": TRADABILITY_UNVERIFIED,
            "is_halted": None,
            "is_management": None,
            "raw_code": None,
            "raw_text": None,
            "halt_disclosure_title": None,
            "halt_disclosure_date": None,
            "status_source": "NONE",
            "status_as_of": now_iso,
            "reason": "종목코드 누락으로 거래 가능 여부 미확인",
        }

    if use_cache and clean_ticker in _TRADABILITY_CACHE:
        cached_ts, cached_res = _TRADABILITY_CACHE[clean_ticker]
        if now_ts - cached_ts < _TRADABILITY_CACHE_TTL:
            return dict(cached_res)

    try:
        from backend.data.collector import get_ssl_ca_bundle_path, http_session

        ca_path = get_ssl_ca_bundle_path()
        headers = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)"}
        basic_url = f"https://m.stock.naver.com/api/stock/{clean_ticker}/basic"
        resp = http_session.get(basic_url, headers=headers, timeout=timeout, verify=ca_path)
        if resp.status_code != 200:
            return {
                "tradability_status": TRADABILITY_UNVERIFIED,
                "is_halted": None,
                "is_management": None,
                "raw_code": None,
                "raw_text": f"HTTP {resp.status_code}",
                "halt_disclosure_title": None,
                "halt_disclosure_date": None,
                "status_source": "KRX/Naver Basic API (조회 실패)",
                "status_as_of": now_iso,
                "reason": f"공식 거래 상태 조회 실패 (HTTP {resp.status_code})",
            }

        data = resp.json()
        stop_type = data.get("tradeStopType") or {}
        stop_name = str(stop_type.get("name", "")).upper()
        stop_code = str(stop_type.get("code", ""))
        stop_text = str(stop_type.get("text", ""))
        tradable_str = str(data.get("tradableStatus", "")).lower()
        tradable_code = str(data.get("tradableStatusCode", ""))
        updated_at = str(data.get("tradableStatusUpdatedAt") or now_iso)
        is_mgmt = bool(data.get("isManagement", False))

        is_halted = (
            stop_name == "HALTED"
            or stop_code == "2"
            or tradable_str == "halt"
            or "정지" in stop_text
        )
        is_trading = (
            stop_name == "TRADING"
            or stop_code == "1"
            or tradable_str == "tradable"
        )

        halt_disc_title = None
        halt_disc_date = None
        source_label = "KRX 실시간 종목상태 (Naver Stock Basic API)"

        # 거래정지 확인 시에만 공식 KOSCOM/KRX 공시(매매거래정지) 보조 확인
        if is_halted:
            try:
                disc_url = f"https://m.stock.naver.com/api/stock/{clean_ticker}/disclosure?page=1&pageSize=10"
                d_resp = http_session.get(disc_url, headers=headers, timeout=timeout, verify=ca_path)
                if d_resp.status_code == 200:
                    d_items = d_resp.json()
                    if isinstance(d_items, list):
                        # 1순위: 매매거래정지/거래정지 직접 공시, 2순위: 상장적격성 관련 공시
                        chosen = None
                        for item in d_items:
                            title = str(item.get("title", ""))
                            if any(k in title for k in ("매매거래정지", "거래정지")):
                                chosen = item
                                break
                        if chosen is None:
                            for item in d_items:
                                title = str(item.get("title", ""))
                                if "상장적격성" in title:
                                    chosen = item
                                    break
                        if chosen is not None:
                            halt_disc_title = str(chosen.get("title", ""))
                            halt_disc_date = str(chosen.get("datetime", ""))
                            author = str(chosen.get("author", "KRX/KOSCOM"))
                            source_label = f"KRX 실시간 종목상태 + {author} 공식 공시"
            except Exception:
                pass

            res = {
                "tradability_status": TRADABILITY_HALTED,
                "is_halted": True,
                "is_management": is_mgmt,
                "raw_code": tradable_code or stop_code,
                "raw_text": stop_text or stop_name,
                "halt_disclosure_title": halt_disc_title,
                "halt_disclosure_date": halt_disc_date,
                "status_source": source_label,
                "status_as_of": updated_at,
                "reason": (
                    f"공식 매매거래정지 확인 ({stop_text or stop_name}, code={tradable_code or stop_code}"
                    + (f", 공시: {halt_disc_title} [{halt_disc_date}]" if halt_disc_title else "")
                    + ")"
                ),
            }
        elif is_trading:
            res = {
                "tradability_status": TRADABILITY_TRADABLE,
                "is_halted": False,
                "is_management": is_mgmt,
                "raw_code": tradable_code or stop_code,
                "raw_text": stop_text or stop_name,
                "halt_disclosure_title": None,
                "halt_disclosure_date": None,
                "status_source": source_label,
                "status_as_of": updated_at,
                "reason": f"공식 거래 가능 확인 ({stop_text or stop_name})",
            }
        else:
            res = {
                "tradability_status": TRADABILITY_UNVERIFIED,
                "is_halted": None,
                "is_management": is_mgmt,
                "raw_code": tradable_code or stop_code or None,
                "raw_text": stop_text or stop_name or None,
                "halt_disclosure_title": None,
                "halt_disclosure_date": None,
                "status_source": source_label,
                "status_as_of": updated_at,
                "reason": "거래소 상태 코드 미식별 — 거래 가능 여부 미확인",
            }

        if use_cache:
            _TRADABILITY_CACHE[clean_ticker] = (now_ts, dict(res))
        return res
    except Exception as e:
        return {
            "tradability_status": TRADABILITY_UNVERIFIED,
            "is_halted": None,
            "is_management": None,
            "raw_code": None,
            "raw_text": None,
            "halt_disclosure_title": None,
            "halt_disclosure_date": None,
            "status_source": "KRX/Naver Basic API (예외 발생)",
            "status_as_of": now_iso,
            "reason": f"공식 거래 상태 조회 오류({type(e).__name__}) — 거래 가능 여부 미확인",
        }


def classify_etf_p2_profile(name: str, asset_type: str = "STOCK") -> Dict[str, Any]:
    """
    기존 classify_etf_type()을 수정하지 않고 P2 내부에서 ETF 유형 및 적용 적합성을 보정합니다.
    """
    if str(asset_type).upper() != "ETF":
        return {
            "is_etf": False,
            "legacy_etf_type": None,
            "p2_etf_category": "STOCK",
            "is_overseas": False,
            "rule_applicability": "APPLICABLE",
            "flow_trust_level": "PRIMARY",
            "etf_rs_status": "NOT_ETF",
            "note": "개별 주식 표준 P1+P2 규칙 적용",
        }

    legacy_type = classify_etf_type(name or "")
    u = (name or "").upper()
    is_overseas = any(
        k in u for k in ("미국", "S&P", "나스닥", "NASDAQ", "차이나", "글로벌", "일본", "인도", "중국", "MSCI")
    )

    # 1. 레버리지 / 인버스
    if legacy_type in ("LEVERAGED", "INVERSE") or any(k in u for k in ("레버리지", "인버스", "2X", "곱버스")):
        return {
            "is_etf": True,
            "legacy_etf_type": legacy_type,
            "p2_etf_category": "LEVERAGED_INVERSE",
            "is_overseas": is_overseas,
            "rule_applicability": "RESTRICTED_DERIVATIVE",
            "flow_trust_level": "LOW_LP_DISTORTED",
            "etf_rs_status": "DEFERRED_NO_BENCHMARK",
            "note": "파생 배수/역방향 ETF — 물타기 원칙적 억제",
        }

    # 2. 금리 / 현금성 (MMF)
    if legacy_type == "MONEY_MARKET" or any(k in u for k in ("MMF", "KOFR", "SOFR", "CD금리", "파킹")):
        return {
            "is_etf": True,
            "legacy_etf_type": legacy_type,
            "p2_etf_category": "MONEY_MARKET",
            "is_overseas": is_overseas,
            "rule_applicability": "NOT_APPLICABLE",
            "flow_trust_level": "NONE",
            "etf_rs_status": "DEFERRED_NO_BENCHMARK",
            "note": "단기금리·현금성 ETF — 주식형 위험 규칙 미적용",
        }

    # 3. 주식·채권혼합형 (RISE 삼성전자SK하이닉스채권혼합50, SOL 미국배당미국채혼합50 등)
    if any(k in (name or "") for k in ("혼합", "채권혼합", "미국채혼합", "TDF")):
        return {
            "is_etf": True,
            "legacy_etf_type": legacy_type,
            "p2_etf_category": "MIXED_BOND_EQUITY",
            "is_overseas": is_overseas,
            "rule_applicability": "NOT_APPLICABLE",
            "flow_trust_level": "NONE",
            "etf_rs_status": "DEFERRED_NO_BENCHMARK",
            "note": "주식·채권혼합형 ETF — 주식형 P1/P2 일괄 적용 제외 (Legacy 유지)",
        }

    # 4. 순수 채권형
    if legacy_type == "BOND_RATE" or any(k in u for k in ("채권", "국채", "국고채", "회사채", "미국30년", "미국채")):
        return {
            "is_etf": True,
            "legacy_etf_type": legacy_type,
            "p2_etf_category": "PURE_BOND_RATE",
            "is_overseas": is_overseas,
            "rule_applicability": "NOT_APPLICABLE",
            "flow_trust_level": "NONE",
            "etf_rs_status": "DEFERRED_NO_BENCHMARK",
            "note": "순수 채권형 ETF — 주식형 위험 규칙 미적용",
        }

    # 5. 업종·테마형 (국내 vs 해외)
    is_sector_theme = (
        legacy_type == "SECTOR_THEME"
        or any(
            k in u
            for k in (
                "배터리", "음극재", "로봇", "반도체", "바이오", "2차전지", "지주회사",
                "신재생", "우주항공", "인공지능", "AI", "조선", "방산", "헬스케어",
                "성장기업", "전력", "자동차",
            )
        )
    )
    if is_sector_theme:
        cat = "OVERSEAS_SECTOR_THEME" if is_overseas else "DOMESTIC_SECTOR_THEME"
        return {
            "is_etf": True,
            "legacy_etf_type": legacy_type,
            "p2_etf_category": cat,
            "is_overseas": is_overseas,
            "rule_applicability": "ETF_CALIBRATED",
            "flow_trust_level": "NONE_OVERSEAS" if is_overseas else "AUXILIARY_LP_MIXED",
            "etf_rs_status": "DEFERRED_NO_BENCHMARK",
            "note": (
                "해외 업종·테마 ETF — 가격·추세·낙폭 우선, 국내 수급 예외 차단"
                if is_overseas
                else "국내 업종·테마 ETF — 가격·ATR·MDD·볼린저 중심, LP 수급 단독 예외 차단"
            ),
        }

    # 6. 대표지수형 / 배당지수형 (국내 vs 해외)
    is_index = (
        legacy_type == "PLAIN_EQUITY"
        or any(k in u for k in ("200", "150", "S&P500", "나스닥", "배당다우존스", "KOSPI", "KOSDAQ", "MSCI"))
    )
    if is_index:
        cat = "OVERSEAS_EQUITY_INDEX" if is_overseas else "DOMESTIC_EQUITY_INDEX"
        return {
            "is_etf": True,
            "legacy_etf_type": legacy_type,
            "p2_etf_category": cat,
            "is_overseas": is_overseas,
            "rule_applicability": "ETF_CALIBRATED",
            "flow_trust_level": "NONE_OVERSEAS" if is_overseas else "AUXILIARY_LP_MIXED",
            "etf_rs_status": "DEFERRED_NO_BENCHMARK",
            "note": (
                "해외 대표지수형 ETF — 국내 수급 제외, 저변동 대표지수 과도 차단 완화"
                if is_overseas
                else "국내 대표지수형 ETF — 가격·추세·변동성 중심, LP 수급 보조화"
            ),
        }

    return {
        "is_etf": True,
        "legacy_etf_type": legacy_type,
        "p2_etf_category": "OTHER_ETF",
        "is_overseas": is_overseas,
        "rule_applicability": "NOT_APPLICABLE",
        "flow_trust_level": "NONE",
        "etf_rs_status": "DEFERRED_NO_BENCHMARK",
        "note": "기타 미분류 ETF — 주식형 규칙 미적용",
    }


def _check_market_data_validity(
    df: Optional[pd.DataFrame],
    tech_res: Dict[str, Any],
    boll_shadow: Dict[str, Any],
    tradability_status: str,
) -> Tuple[bool, List[str]]:
    """
    2단계: 가격·거래량 등 필수 데이터 이상 여부를 확인합니다.
    (주의: 공식 거래정지가 확인되지 않았는데 장기 무변동/이상치인 경우 MARKET_DATA_INVALID로 구분)
    """
    issues: List[str] = []
    latest_close = tech_res.get("latest_close")
    if latest_close is None or float(latest_close) <= 0:
        issues.append("INVALID_CLOSE_PRICE")

    if df is not None and isinstance(df, pd.DataFrame) and not df.empty:
        if "close_price" in df.columns:
            c_series = pd.to_numeric(df["close_price"], errors="coerce").dropna()
            if len(c_series) >= 20:
                # 최근 20거래일 종가가 완전히 동일하고 볼린저 폭 0% (거래정지 미확인 상태의 비정상 무변동)
                if float(c_series.tail(20).nunique()) <= 1 and (boll_shadow.get("bandwidth") == 0.0):
                    issues.append("FLAT_PRICE_20D_BW_ZERO")
        if "volume" in df.columns:
            v_series = pd.to_numeric(df["volume"], errors="coerce").dropna()
            if len(v_series) >= 5 and (v_series.tail(5) <= 0).all():
                issues.append("ZERO_VOLUME_5D")

    if issues and tradability_status != TRADABILITY_HALTED:
        return False, issues
    return True, issues


def evaluate_p2_overheat_guard(
    flow_res: Dict[str, Any],
    tech_res: Dict[str, Any],
    boll_shadow: Dict[str, Any],
    legacy_decision_res: Dict[str, Any],
) -> Dict[str, Any]:
    """
    P2-1: 과열 구간 추격매수 위험 종합 평가.
    - 단순 RSI 과열 또는 볼린저 상단 돌파 단독으로 BUY를 억제하지 않음.
    - 복수의 위험 신호가 동시에 발생한 경우에만 추격매수 위험으로 판정.
    """
    rsi = tech_res.get("rsi")
    rmi = tech_res.get("rmi")
    mfi = tech_res.get("mfi")
    risk_info = tech_res.get("risk_analysis") or {}
    risk_state = risk_info.get("risk_state")
    vol_info = tech_res.get("volume_analysis") or {}
    vol_ratio = vol_info.get("volume_ratio")
    rs_info = tech_res.get("relative_strength_analysis") or {}
    rs_state = rs_info.get("rs_state")
    conc_code = (flow_res.get("concurrency") or {}).get("code", "")
    ffcs = float(flow_res.get("ffcs_score", 50.0) or 50.0)
    sell_score = float(legacy_decision_res.get("sell_score", 0.0) or 0.0)

    percent_b = boll_shadow.get("percent_b")
    bw_chg = boll_shadow.get("bandwidth_change_pct")

    signals: List[str] = []

    if rsi is not None and float(rsi) >= 75.0:
        signals.append(f"RSI_EXTREME_OVERHEAT({float(rsi):.1f})")
    elif rsi is not None and float(rsi) >= 70.0 and rmi is not None and float(rmi) >= 70.0:
        signals.append(f"RSI_RMI_DUAL_OVERHEAT({float(rsi):.1f}/{float(rmi):.1f})")

    if (mfi is not None and float(mfi) >= 78.0) or (rmi is not None and float(rmi) >= 75.0):
        signals.append(f"MOMENTUM_FLOW_OVERHEAT(RMI={rmi},MFI={mfi})")

    if percent_b is not None and float(percent_b) >= 1.0:
        if (bw_chg is not None and float(bw_chg) >= 15.0) or (vol_ratio is not None and float(vol_ratio) < 0.8):
            signals.append(f"BOLLINGER_UPPER_STRETCH(%B={percent_b:.2f},bw_chg={bw_chg})")

    if risk_state == "VERY_HIGH":
        signals.append("ATR_VERY_HIGH")
    elif risk_state == "HIGH" and rsi is not None and float(rsi) >= 75.0:
        signals.append("ATR_HIGH_WITH_EXTREME_RSI")

    if sell_score >= 35.0 or conc_code == "BOTH_SELL" or ffcs < 45.0:
        signals.append(f"SELL_PRESSURE_OR_WEAK_FLOW(sell={sell_score:.0f},ffcs={ffcs:.1f})")

    if rs_state == "WEAK" and rsi is not None and float(rsi) >= 70.0:
        signals.append("WEAK_RS_OVERHEAT")

    # 복수 위험 신호 판정:
    # (A) 극단 RSI>=75 + VERY_HIGH 변동성 + 매도/수급 경계 (HLB글로벌 유형: RSI 78.6 + VERY_HIGH + Sell 40)
    # (B) 독립 과열·위험 신호 3개 이상 동시 발생 (단순 RSI 70~74 정상 돌파 + 저변동 + BOTH_BUY는 차단 금지)
    has_extreme_rsi = rsi is not None and float(rsi) >= 75.0
    is_healthy_breakout = (
        not has_extreme_rsi
        and conc_code == "BOTH_BUY"
        and ffcs >= 60.0
        and risk_state in ("LOW", "NORMAL")
        and sell_score < 35.0
    )

    suppress = (not is_healthy_breakout) and (
        (has_extreme_rsi and risk_state == "VERY_HIGH" and sell_score >= 35.0)
        or (len(signals) >= 3)
    )

    return {
        "suppress_chasing": suppress,
        "signal_count": len(signals),
        "signals": signals,
        "healthy_breakout_protected": is_healthy_breakout,
    }


def evaluate_p2_shadow_decision(
    ticker: str,
    name: str,
    df: Optional[pd.DataFrame],
    flow_res: Dict[str, Any],
    tech_res: Dict[str, Any],
    timing_res: Optional[Dict[str, Any]],
    legacy_decision_res: Dict[str, Any],
    asset_type: str = "STOCK",
    return_rate: Optional[float] = None,
    has_position: bool = False,
    p1_shadow_res: Optional[Dict[str, Any]] = None,
    tradability_info: Optional[Dict[str, Any]] = None,
    allow_live_tradability_fetch: bool = False,
) -> Dict[str, Any]:
    """
    P1 + P2 통합 Shadow 판단 함수 (READ-ONLY, Legacy/P1 무변경).

    우선순위:
    1. 실제 거래 가능 여부 확인 (TRADING_HALTED 최우선 차단)
    2. 데이터 유효성 및 결측 확인 (MARKET_DATA_INVALID 차단)
    3. ETF 유형 및 위험 규칙 적용 적합성 (혼합형/채권형 NOT_APPLICABLE 분리)
    4. 기존 P1 하락·물타기 위험 통제 (+ ETF 유형별 보정)
    5. P2-1 과열·추격매수 위험 평가 (복수 위험 동시 충족 시만 억제)
    6. P2-2 ATR·RS 고위험 물타기 억제 & P2-4 거래량·볼린저 하락 투매 점검
    7. 정상 상승·반등 신호 보존
    8. P1+P2 Shadow 최종 의견 구조화 반환
    """
    now_iso = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    legacy_action = legacy_decision_res.get("decision", "HOLD")
    buy_score = float(legacy_decision_res.get("buy_score", 0.0) or 0.0)
    sell_score = float(legacy_decision_res.get("sell_score", 0.0) or 0.0)
    watering_score = float(legacy_decision_res.get("watering_score", 50.0) or 50.0)

    # P1 Shadow 결과 확보 (읽기 전용, 미전달 시 독립 실행)
    if p1_shadow_res is None:
        p1_res = evaluate_p1_shadow_decision(
            df=df,
            flow_res=flow_res,
            tech_res=tech_res,
            timing_res=timing_res,
            legacy_decision_res=legacy_decision_res,
            return_rate=return_rate,
            has_position=has_position,
        )
    else:
        p1_res = p1_shadow_res

    p1_action = p1_res.get("shadow_action", legacy_action)
    boll_shadow = (p1_res.get("diagnostics") or {}).get("bollinger") or analyze_bollinger_shadow(df)
    rsi_reb_shadow = (p1_res.get("diagnostics") or {}).get("rsi_rebound") or analyze_rsi_rebound_shadow(
        df, flow_res, tech_res, boll_shadow
    )

    etf_profile = classify_etf_p2_profile(name=name, asset_type=asset_type)
    risk_info = tech_res.get("risk_analysis") or {}
    risk_state = risk_info.get("risk_state")
    atr_pct = risk_info.get("atr_pct")
    drawdown_pct = risk_info.get("drawdown_from_high_pct")
    trend_info = tech_res.get("trend_analysis") or {}
    trend_state = trend_info.get("trend_state")
    rs_info = tech_res.get("relative_strength_analysis") or {}
    rs_state = rs_info.get("rs_state")
    rs_20d = rs_info.get("rs_20d")
    vol_info = tech_res.get("volume_analysis") or {}
    vol_ratio = vol_info.get("volume_ratio")
    conc_code = (flow_res.get("concurrency") or {}).get("code", "")
    ffcs = float(flow_res.get("ffcs_score", 50.0) or 50.0)
    tf_active = bool((legacy_decision_res.get("trend_filter") or {}).get("active", False))

    # =========================================================================
    # [1단계] 실제 거래 가능 여부 확인 (최우선)
    # =========================================================================
    if tradability_info is not None:
        t_info = dict(tradability_info)
    elif allow_live_tradability_fetch:
        t_info = fetch_official_tradability_status(ticker)
    else:
        t_info = {
            "tradability_status": TRADABILITY_UNVERIFIED,
            "status_source": "NOT_QUERIED (Offline/D0 Mode)",
            "status_as_of": now_iso,
            "reason": "공식 거래 상태 미조회 (Look-ahead 방지 또는 오프라인 모드)",
        }

    tradability_status = t_info.get("tradability_status", TRADABILITY_UNVERIFIED)
    status_source = t_info.get("status_source", "UNKNOWN")
    status_as_of = t_info.get("status_as_of", now_iso)

    reason_codes: List[str] = []
    reasons: List[str] = []

    if tradability_status == TRADABILITY_HALTED:
        reason_codes.append("P2_TRADING_HALTED_BLOCKED")
        reasons.append(
            f"실제 거래정지 확인({t_info.get('reason', 'HALTED')}): 신규 매수·물타기 전면 금지 및 실제 매도 실행도 불가 (보유 포지션 유지, 기술지표 참고용)"
        )
        return {
            "shadow_mode": True,
            "feature_flag_enabled": ENABLE_P2_SHADOW,
            "ticker": ticker,
            "name": name,
            "asset_type": str(asset_type).upper(),
            "legacy_action": legacy_action,
            "p1_shadow_action": p1_action,
            "shadow_action": "EXECUTION_BLOCKED",
            "tradability_status": TRADABILITY_HALTED,
            "execution_feasibility": EXEC_BLOCKED,
            "rule_applicability": "HALTED_OVERRIDE",
            "risk_grade": "CRITICAL_HALTED",
            "p2_opinion": "신규 매수·물타기 금지, 거래정지로 매도 실행도 불가 (거래재개 공시 확인 전 매매 제한)",
            "reason_codes": reason_codes,
            "reasons": reasons,
            "status_source": status_source,
            "status_as_of": status_as_of,
            "tradability_detail": t_info,
            "etf_profile": etf_profile,
        }

    # =========================================================================
    # [2단계] 데이터 유효성 및 결측 확인 (거래정지와 명확히 구분)
    # =========================================================================
    data_valid, data_issues = _check_market_data_validity(df, tech_res, boll_shadow, tradability_status)
    if not data_valid:
        reason_codes.append("P2_MARKET_DATA_INVALID")
        reason_codes.extend(data_issues)
        reasons.append(
            f"필수 시세 데이터 이상({', '.join(data_issues)}) 확인 — 거래정지 단정 없이 매수·물타기 보류 및 데이터 점검 필요"
        )
        shadow_act = "HOLD" if legacy_action in ("BUY", "AVERAGE") else legacy_action
        return {
            "shadow_mode": True,
            "feature_flag_enabled": ENABLE_P2_SHADOW,
            "ticker": ticker,
            "name": name,
            "asset_type": str(asset_type).upper(),
            "legacy_action": legacy_action,
            "p1_shadow_action": p1_action,
            "shadow_action": shadow_act,
            "tradability_status": TRADABILITY_DATA_INVALID,
            "execution_feasibility": EXEC_DATA_INVALID,
            "rule_applicability": "DATA_INVALID",
            "risk_grade": "DATA_INVALID",
            "p2_opinion": "시세 데이터 이상으로 매수·물타기 보류 (거래정지 여부 및 데이터 정합성 확인 필요)",
            "reason_codes": reason_codes,
            "reasons": reasons,
            "status_source": status_source,
            "status_as_of": status_as_of,
            "tradability_detail": t_info,
            "etf_profile": etf_profile,
        }

    exec_feasibility = (
        EXEC_EXECUTABLE if tradability_status == TRADABILITY_TRADABLE else EXEC_UNVERIFIED
    )
    if tradability_status == TRADABILITY_UNVERIFIED:
        reason_codes.append("P2_TRADABILITY_UNVERIFIED")

    # =========================================================================
    # [3단계] ETF 유형 및 위험 규칙 적용 적합성 (혼합형/채권형 NOT_APPLICABLE 분리)
    # =========================================================================
    if etf_profile["rule_applicability"] == "NOT_APPLICABLE":
        reason_codes.append("P2_ETF_NOT_APPLICABLE")
        reasons.append(f"{etf_profile['note']} — 기존 Legacy Action({legacy_action}) 유지")
        return {
            "shadow_mode": True,
            "feature_flag_enabled": ENABLE_P2_SHADOW,
            "ticker": ticker,
            "name": name,
            "asset_type": "ETF",
            "legacy_action": legacy_action,
            "p1_shadow_action": p1_action,
            "shadow_action": legacy_action,
            "tradability_status": tradability_status,
            "execution_feasibility": exec_feasibility,
            "rule_applicability": "NOT_APPLICABLE",
            "risk_grade": risk_state or "UNKNOWN",
            "p2_opinion": f"주식형 P1/P2 위험 규칙 미적용 대상({etf_profile['p2_etf_category']}) — 기존 Legacy({legacy_action}) 유지",
            "reason_codes": reason_codes,
            "reasons": reasons,
            "status_source": status_source,
            "status_as_of": status_as_of,
            "tradability_detail": t_info,
            "etf_profile": etf_profile,
        }

    # =========================================================================
    # [4단계] 기존 P1 하락·물타기 위험 통제 + ETF 유형별 보정
    # =========================================================================
    current_action = p1_action
    p1_rules = list(p1_res.get("triggered_rules") or [])
    if p1_rules:
        reason_codes.extend(p1_rules)
        reasons.extend(p1_res.get("reasons") or [])

    etf_cat = etf_profile["p2_etf_category"]

    if etf_profile["is_etf"]:
        # A. 레버리지·인버스: 물타기 원칙적 억제
        if etf_cat == "LEVERAGED_INVERSE" and current_action == "AVERAGE":
            current_action = "HOLD"
            reason_codes.append("P2_ETF_LEVERAGED_NO_WATERING")
            reasons.append("레버리지·인버스 ETF는 음의 복리 위험으로 물타기(AVERAGE) 억제 → HOLD")

        # B. 해외 대표지수형 (예: TIGER 미국S&P500): 저변동 대표지수 과도 차단 완화
        elif etf_cat == "OVERSEAS_EQUITY_INDEX":
            is_low_vol_index = (
                risk_state == "LOW"
                and (atr_pct is not None and float(atr_pct) < 2.0)
                and (drawdown_pct is not None and float(drawdown_pct) > -25.0)
                and boll_shadow.get("state") != "WATERING_SUPPRESS"
            )
            if (
                legacy_action in ("BUY", "AVERAGE")
                and current_action == "HOLD"
                and "P1_3_DOWNTREND_RSI_GUARD" in p1_rules
                and is_low_vol_index
            ):
                # 국내 수급 기반 역배열 차단이 저변동 해외 대표지수를 과도 차단한 경우 완화 복원
                current_action = legacy_action
                reason_codes.append("P2_ETF_OVERSEAS_INDEX_OVERBLOCK_RELAXED")
                reasons.append(
                    f"해외 저변동 대표지수(ATR {atr_pct}%, MDD {drawdown_pct}%) — 국내 수급 기반 과도 차단 완화하여 {legacy_action} 유지"
                )

        # C. 국내 대표지수 / 국내·해외 업종·테마형: ETF 수급(BOTH_BUY)만으로 강한 하락 역배열 예외 차단
        elif etf_cat in ("DOMESTIC_EQUITY_INDEX", "DOMESTIC_SECTOR_THEME", "OVERSEAS_SECTOR_THEME"):
            is_severe_etf_downtrend = (
                (tf_active or trend_state == "STRONG_DOWN")
                and (drawdown_pct is not None and float(drawdown_pct) <= -40.0)
                and not rsi_reb_shadow.get("rsi_rebound_exception", False)
            )
            if current_action in ("BUY", "AVERAGE") and is_severe_etf_downtrend and conc_code == "BOTH_BUY":
                current_action = "HOLD"
                code_tag = (
                    "P2_ETF_OVERSEAS_FLOW_EXCEPTION_BLOCKED"
                    if etf_profile["is_overseas"]
                    else "P2_ETF_LP_FLOW_EXCEPTION_BLOCKED"
                )
                reason_codes.append(code_tag)
                reasons.append(
                    f"{etf_profile['note']} — 강한 역배열·큰 낙폭(MDD {drawdown_pct}%)에서 국내 ETF 수급(BOTH_BUY) 단독 예외 차단 → HOLD"
                )

    # =========================================================================
    # [5단계] P2-1 과열·추격매수 위험 평가 (복수 위험 동시 충족 시만 억제)
    # =========================================================================
    overheat = evaluate_p2_overheat_guard(flow_res, tech_res, boll_shadow, legacy_decision_res)
    if current_action in ("BUY", "AVERAGE") and overheat["suppress_chasing"]:
        current_action = "HOLD"
        reason_codes.append("P2_1_OVERHEAT_CHASING_GUARD")
        reasons.append(
            f"복합 과열·추격매수 위험({', '.join(overheat['signals'])})으로 {legacy_action} 억제 → HOLD"
        )

    # =========================================================================
    # [6단계] P2-2 ATR·RS 고위험 물타기 억제 & P2-4 거래량·볼린저 투매 점검
    # =========================================================================
    is_rebound_verified = bool(
        boll_shadow.get("state") == "REBOUND_CONFIRMED"
        or rsi_reb_shadow.get("rsi_rebound_exception", False)
    )

    if current_action in ("BUY", "AVERAGE"):
        # P2-2A: 초고변동(VERY_HIGH) + 시장하회 RS(WEAK/UNDERPERFORM) + 하락 추세 + 큰 낙폭 (아톤 유형: BOTH_BUY여도 반등 미확인 시 억제)
        if (
            not etf_profile["is_etf"]
            and risk_state == "VERY_HIGH"
            and rs_state in ("WEAK", "UNDERPERFORM")
            and trend_state in ("DOWN", "STRONG_DOWN")
            and (drawdown_pct is not None and float(drawdown_pct) <= -45.0)
            and not is_rebound_verified
        ):
            current_action = "HOLD"
            reason_codes.append("P2_2_HIGH_VOL_WEAK_RS_WATERING_GUARD")
            reasons.append(
                f"초고변동성(ATR {atr_pct}%)+시장하회 RS({rs_20d}%,{rs_state})+하락추세({trend_state})+큰 낙폭({drawdown_pct}%)·반등 미확인으로 {legacy_action} 억제 → HOLD"
            )

        # P2-2B: 극단 ATR(>=10%) + 강한 약세 RS(<=-15%) + 큰 낙폭 + 저신뢰 매수/물타기 (샌즈랩 유형)
        elif (
            not etf_profile["is_etf"]
            and risk_state == "VERY_HIGH"
            and (atr_pct is not None and float(atr_pct) >= 10.0)
            and rs_state == "WEAK"
            and (rs_20d is not None and float(rs_20d) <= -15.0)
            and (drawdown_pct is not None and float(drawdown_pct) <= -35.0)
            and (buy_score < 40.0 or watering_score <= 50.0 or conc_code != "BOTH_BUY")
            and not is_rebound_verified
        ):
            current_action = "HOLD"
            reason_codes.append("P2_2_EXTREME_ATR_WEAK_RS_GUARD")
            reasons.append(
                f"극단 변동성(ATR {atr_pct}%)+약세 RS({rs_20d}%)+낙폭({drawdown_pct}%)+저신뢰 매수력(Buy {buy_score})으로 물타기 억제 → HOLD"
            )

        # P2-4: 하락 + 거래량 급증 투매 + 볼린저 하단 이탈/밴드폭 확대 (저거래량 단독 차단은 금지)
        elif (
            df is not None
            and isinstance(df, pd.DataFrame)
            and len(df) >= 2
            and "close_price" in df.columns
            and float(df["close_price"].iloc[-1]) < float(df["close_price"].iloc[-2])
            and (vol_ratio is not None and float(vol_ratio) >= 1.8)
            and (boll_shadow.get("percent_b") is not None and float(boll_shadow["percent_b"]) <= 0.15)
            and (boll_shadow.get("bandwidth_expanding") is True)
        ):
            current_action = "HOLD"
            reason_codes.append("P2_4_VOLUME_CAPITULATION_GUARD")
            reasons.append(
                f"하락 중 거래량 급증({vol_ratio}배)+볼린저 하단 압박(%B={boll_shadow.get('percent_b')}) 투매 위험으로 억제 → HOLD"
            )

    # =========================================================================
    # [7~8단계] 최종 위험등급 및 P1+P2 의견 조립
    # =========================================================================
    if not reasons:
        reasons.append(f"P1+P2 위험 통제 미해당 — 기존 판단({current_action}) 보존")

    if current_action != legacy_action:
        p2_opinion = f"P1+P2 위험 통제 적용: {legacy_action} → {current_action} ({reasons[-1]})"
    else:
        p2_opinion = f"기존 판단({current_action}) 유지"

    if tradability_status == TRADABILITY_UNVERIFIED:
        p2_opinion += " [거래 가능 여부 미확인]"

    computed_risk_grade = risk_state or "UNKNOWN"
    if "P2_1_OVERHEAT_CHASING_GUARD" in reason_codes:
        computed_risk_grade = "OVERHEAT_HIGH"
    elif any(c.startswith("P2_2_") for c in reason_codes):
        computed_risk_grade = "EXTREME_VOL_WEAK"

    return {
        "shadow_mode": True,
        "feature_flag_enabled": ENABLE_P2_SHADOW,
        "ticker": ticker,
        "name": name,
        "asset_type": str(asset_type).upper(),
        "legacy_action": legacy_action,
        "p1_shadow_action": p1_action,
        "shadow_action": current_action,
        "action_changed_vs_legacy": current_action != legacy_action,
        "action_changed_vs_p1": current_action != p1_action,
        "tradability_status": tradability_status,
        "execution_feasibility": exec_feasibility,
        "rule_applicability": etf_profile["rule_applicability"],
        "risk_grade": computed_risk_grade,
        "p2_opinion": p2_opinion,
        "reason_codes": list(dict.fromkeys(reason_codes)),
        "reasons": list(dict.fromkeys(reasons)),
        "status_source": status_source,
        "status_as_of": status_as_of,
        "tradability_detail": t_info,
        "etf_profile": etf_profile,
        "diagnostics": {
            "overheat": overheat,
            "bollinger": boll_shadow,
            "p1_triggered_rules": p1_rules,
        },
    }
