"""
STEP 4B-1 — P2 개선 정책 Shadow V2 후보 엔진
(STRICTLY ISOLATED / READ-ONLY / NON-INTRUSIVE / FEATURE FLAG DEFAULT OFF)

설계 원칙:
- Feature Flag(ENABLE_P2_SHADOW_V2)는 기본 False(OFF)입니다.
- 기존 실사용 엔진(decision_engine, decision_shadow_p1_engine, decision_shadow_p2_engine,
  technical_engine, timing_engine, flow_engine, portfolio_engine,
  recommendation_analysis_engine, qna_llm_engine) 및 DB/API/UI를 일체 수정하거나 호출 연결하지 않습니다.
- 입력 객체(df, flow_res, tech_res, timing_res, legacy_decision_res, p1_shadow_res,
  p2_shadow_res, tradability_info)를 제자리(in-place)에서 수정하지 않습니다.
- 기존 P2 결과와 신규 Shadow V2 후보 결과(개별주식 Policy C / ETF Policy B·C 병렬 /
  거래가능·정보최신성 V2 안전계층)를 함께 반환합니다.
- 모든 임계값은 검증 대상인 잠정 규칙(provisional)으로 명시하며, 결측 데이터는
  임의로 정상(safe) 처리하지 않습니다.
"""

from datetime import datetime, timezone
from typing import Dict, Any, List, Optional, Tuple
import pandas as pd

from backend.engine.decision_shadow_p1_engine import (
    evaluate_p1_shadow_decision,
    analyze_bollinger_shadow,
    analyze_rsi_rebound_shadow,
)
from backend.engine.decision_shadow_p2_engine import (
    TRADABILITY_TRADABLE,
    TRADABILITY_HALTED,
    TRADABILITY_UNVERIFIED,
    TRADABILITY_DATA_INVALID,
    EXEC_EXECUTABLE,
    EXEC_BLOCKED,
    EXEC_UNVERIFIED,
    EXEC_DATA_INVALID,
    _TRADABILITY_CACHE_TTL,
    classify_etf_p2_profile,
    evaluate_p2_shadow_decision,
)

# 기본 OFF Feature Flag — 사용자 승인 전 실사용 API/UI/DB 연결 금지
ENABLE_P2_SHADOW_V2: bool = False

# 투자 목적 상수 (앱에 목적 데이터가 없으면 추정하지 않고 UNKNOWN 유지)
PURPOSE_TACTICAL_BUY = "TACTICAL_BUY"
PURPOSE_DCA = "DCA"
PURPOSE_UNKNOWN = "UNKNOWN"
VALID_INVESTMENT_PURPOSES = (PURPOSE_TACTICAL_BUY, PURPOSE_DCA, PURPOSE_UNKNOWN)

# Shadow V2 실행 상태 상수 (기존 5개 Action과 분리)
V2_EXEC_EXECUTABLE = "EXECUTABLE"
V2_EXEC_BLOCKED = "EXECUTION_BLOCKED"
V2_EXEC_UNVERIFIED = "EXECUTION_UNVERIFIED"
V2_EXEC_DATA_INVALID = "DATA_INVALID"

# 잠정(Provisional) 임계값 상수 — 추후 독립 표본 검증으로 조정 대상
PROVISIONAL_STOCK_EXTREME_MDD_PCT: float = -50.0
PROVISIONAL_STOCK_COUNTER_SIGNAL_MIN: int = 2
PROVISIONAL_STOCK_VOL_RATIO_LOW: float = 1.0
PROVISIONAL_ETF_LOW_VOL_ATR_MAX: float = 2.0
PROVISIONAL_ETF_LOW_VOL_MDD_FLOOR: float = -25.0
PROVISIONAL_ETF_SELL_SCORE_MAX: float = 40.0
PROVISIONAL_TRADABILITY_MAX_DATA_AGE_SEC: float = 86400.0  # 공식 상태 기준시각 최대 허용 경과(24시간, 잠정)
PROVISIONAL_TRADABILITY_CACHE_TTL_SEC: float = float(_TRADABILITY_CACHE_TTL)  # 기존 5분(300초) TTL 구분

# 향후 공식 보조 출처(KRX KIND / KOSCOM) 연동 시 필요한 인터페이스 사양 (이번 단계 미구현)
SECONDARY_TRADABILITY_SOURCE_INTERFACE: Dict[str, Any] = {
    "implemented": False,
    "planned_primary_source": "KRX 실시간 종목상태 (Naver Stock Basic API)",
    "planned_secondary_source": "KRX KIND 매매거래정지/재개 공식 공시 또는 KRX 데이터마켓 종목상태",
    "required_input_fields": ["ticker", "timeout_sec", "reference_time_iso"],
    "required_output_fields": [
        "tradability_status",     # TRADABLE | TRADING_HALTED | TRADABILITY_UNVERIFIED
        "is_halted",              # True | False | None
        "status_source",          # 공식 출처명
        "status_as_of",           # 공식 기준시각 (ISO-8601)
        "fetched_at",             # 캐시 적재 시각 (ISO-8601, 5분 TTL 계산용)
        "halt_disclosure_title",  # 거래정지/재개 공시명
        "halt_disclosure_date",   # 공시 기준시각
    ],
    "failover_policy": (
        "1차 출처 실패·타임아웃·상태코드 미식별 또는 기준시각 만료 시에만 2차 공식 출처 조회. "
        "1·2차 출처가 불일치(한쪽 TRADING_HALTED)하면 보수적으로 TRADING_HALTED(EXECUTION_BLOCKED) 우선. "
        "모든 출처 실패 시 TRADABILITY_UNVERIFIED 유지(임의 TRADABLE 승격 금지)."
    ),
}


def _safe_float(val: Any) -> Optional[float]:
    if val is None or isinstance(val, bool):
        return None
    try:
        f = float(val)
        if pd.isna(f):
            return None
        return f
    except (TypeError, ValueError):
        return None


def _parse_iso_datetime(ts_str: Optional[str]) -> Optional[datetime]:
    """ISO-8601 또는 'YYYY-MM-DD[ HH:MM:SS]' 문자열을 timezone-aware 또는 naive datetime으로 파싱."""
    if not ts_str or not isinstance(ts_str, str):
        return None
    s = ts_str.strip()
    if not s:
        return None
    try:
        # Python 3.11+ fromisoformat handles +09:00 and Z; fallback for Z on older versions
        if s.endswith("Z"):
            s = s[:-1] + "+00:00"
        return datetime.fromisoformat(s)
    except ValueError:
        pass
    for fmt in ("%Y-%m-%d %H:%M:%S", "%Y-%m-%d %H:%M", "%Y-%m-%d"):
        try:
            return datetime.strptime(s, fmt)
        except ValueError:
            continue
    return None


def _compute_age_seconds(
    ts_str: Optional[str],
    now_dt: datetime,
) -> Optional[float]:
    """ts_str로부터 now_dt까지의 경과 초 계산 (timezone 혼용 시 안전 정규화)."""
    parsed = _parse_iso_datetime(ts_str)
    if parsed is None:
        return None
    ref = now_dt
    if parsed.tzinfo is not None and ref.tzinfo is None:
        ref = ref.replace(tzinfo=parsed.tzinfo)
    elif parsed.tzinfo is None and ref.tzinfo is not None:
        parsed = parsed.replace(tzinfo=ref.tzinfo)
    elif parsed.tzinfo is not None and ref.tzinfo is not None:
        parsed = parsed.astimezone(timezone.utc)
        ref = ref.astimezone(timezone.utc)
    return round((ref - parsed).total_seconds(), 2)


def _compute_consecutive_up_days(df: Optional[pd.DataFrame]) -> Optional[int]:
    """df['close_price']를 읽기 전용으로 확인해 최근 연속 상승 거래일 수를 계산."""
    if df is None or not isinstance(df, pd.DataFrame) or df.empty or "close_price" not in df.columns:
        return None
    closes = pd.to_numeric(df["close_price"], errors="coerce").dropna()
    if len(closes) < 2:
        return None
    up_days = 0
    for idx in range(len(closes) - 1, 0, -1):
        if float(closes.iloc[idx]) > float(closes.iloc[idx - 1]):
            up_days += 1
        else:
            break
    return up_days


def evaluate_tradability_freshness_v2(
    tradability_info: Optional[Dict[str, Any]],
    p2_result: Dict[str, Any],
    reference_time: Optional[datetime] = None,
    max_data_age_sec: float = PROVISIONAL_TRADABILITY_MAX_DATA_AGE_SEC,
    cache_ttl_sec: float = PROVISIONAL_TRADABILITY_CACHE_TTL_SEC,
) -> Dict[str, Any]:
    """
    Shadow V2 거래 가능 여부 및 정보 최신성 안전 계층 (기존 P2 거래정지 로직 무수정).

    검증 규칙:
    1. TRADING_HALTED -> EXECUTION_BLOCKED (매수·물타기·매도 실행 불가, 오래되어도 TRADABLE 자동 승격 금지)
    2. MARKET_DATA_INVALID -> DATA_INVALID (거래정지와 별도 구분, 실행 불가)
    3. TRADABILITY_UNVERIFIED -> EXECUTION_UNVERIFIED (거래 실행 가능으로 간주 금지)
    4. TRADABLE -> 5분 TTL 캐시 경과(cache_age_sec)와 공식 기준시각 경과(data_age_sec)를 분리 점검.
       기준시각 누락/파싱불가 또는 허용 경과 초과 또는 만료 캐시인 경우 TRADABILITY_UNVERIFIED로 보수적 강등.
    5. 거래재개 전환 시 최신 공식 TRADABLE 상태가 확인되면 즉시 EXECUTABLE로 전환(영구 하드코딩 없음).
    """
    now_dt = reference_time if reference_time is not None else datetime.now()
    t_detail = dict(tradability_info) if isinstance(tradability_info, dict) else dict(p2_result.get("tradability_detail") or {})

    raw_status = str(
        p2_result.get("tradability_status")
        or t_detail.get("tradability_status")
        or TRADABILITY_UNVERIFIED
    )
    status_source = str(
        t_detail.get("status_source")
        or p2_result.get("status_source")
        or "UNKNOWN"
    )
    status_as_of = t_detail.get("status_as_of") or p2_result.get("status_as_of")
    cache_fetched_at = t_detail.get("cache_fetched_at") or t_detail.get("fetched_at")
    cache_used = bool(t_detail.get("cache_used", False))

    # 명시적 경과 초 주입 또는 기준시각 기반 계산 (5분 캐시 TTL vs 실제 데이터 기준시각 분리)
    data_age_sec = _safe_float(t_detail.get("data_age_sec"))
    if data_age_sec is None:
        data_age_sec = _compute_age_seconds(status_as_of, now_dt)

    cache_age_sec = _safe_float(t_detail.get("cache_age_sec"))
    if cache_age_sec is None and cache_fetched_at:
        cache_age_sec = _compute_age_seconds(cache_fetched_at, now_dt)

    is_data_stale = (data_age_sec is None) or (data_age_sec > max_data_age_sec) or (data_age_sec < -300.0)
    is_cache_expired = (cache_age_sec is not None) and (cache_age_sec > cache_ttl_sec)

    flags: List[str] = []
    notes: List[str] = []

    if raw_status == TRADABILITY_HALTED:
        flags.append("V2_TRADING_HALTED_EXECUTION_BLOCKED")
        if is_data_stale:
            flags.append("V2_STALE_HALT_STATUS_RECHECK_REQUIRED")
            notes.append(
                f"거래정지 상태 기준시각({status_as_of}) 경과 확인 필요 — 단, 최신 재개 공시 확인 전까지 TRADABLE 자동 승격 금지(EXECUTION_BLOCKED 유지)"
            )
        else:
            notes.append(f"공식 거래정지 확인({status_source}, 기준시각={status_as_of}) → EXECUTION_BLOCKED")
        return {
            "raw_tradability_status": raw_status,
            "v2_tradability_status": TRADABILITY_HALTED,
            "v2_execution_status": V2_EXEC_BLOCKED,
            "execution_allowed": False,
            "data_anomaly": False,
            "status_source": status_source,
            "status_as_of": status_as_of,
            "data_age_sec": data_age_sec,
            "cache_used": cache_used,
            "cache_age_sec": cache_age_sec,
            "cache_ttl_sec": cache_ttl_sec,
            "max_data_age_sec": max_data_age_sec,
            "is_data_stale": is_data_stale,
            "is_cache_expired": is_cache_expired,
            "safety_flags": flags,
            "notes": notes,
        }

    if raw_status == TRADABILITY_DATA_INVALID:
        flags.append("V2_MARKET_DATA_INVALID_SEPARATED")
        notes.append("필수 시세 데이터 이상(MARKET_DATA_INVALID) — 거래정지와 별도 구분하며 매매 실행 불가 처리")
        return {
            "raw_tradability_status": raw_status,
            "v2_tradability_status": TRADABILITY_DATA_INVALID,
            "v2_execution_status": V2_EXEC_DATA_INVALID,
            "execution_allowed": False,
            "data_anomaly": True,
            "status_source": status_source,
            "status_as_of": status_as_of,
            "data_age_sec": data_age_sec,
            "cache_used": cache_used,
            "cache_age_sec": cache_age_sec,
            "cache_ttl_sec": cache_ttl_sec,
            "max_data_age_sec": max_data_age_sec,
            "is_data_stale": is_data_stale,
            "is_cache_expired": is_cache_expired,
            "safety_flags": flags,
            "notes": notes,
        }

    if raw_status == TRADABILITY_UNVERIFIED:
        flags.append("V2_TRADABILITY_UNVERIFIED_NOT_EXECUTABLE")
        notes.append(f"거래 가능 여부 미확인({status_source}) — 거래 실행 가능(TRADABLE)으로 간주 금지")
        return {
            "raw_tradability_status": raw_status,
            "v2_tradability_status": TRADABILITY_UNVERIFIED,
            "v2_execution_status": V2_EXEC_UNVERIFIED,
            "execution_allowed": False,
            "data_anomaly": False,
            "status_source": status_source,
            "status_as_of": status_as_of,
            "data_age_sec": data_age_sec,
            "cache_used": cache_used,
            "cache_age_sec": cache_age_sec,
            "cache_ttl_sec": cache_ttl_sec,
            "max_data_age_sec": max_data_age_sec,
            "is_data_stale": is_data_stale,
            "is_cache_expired": is_cache_expired,
            "safety_flags": flags,
            "notes": notes,
        }

    # raw_status == TRADABILITY_TRADABLE 인 경우 최신성·캐시 검증
    if is_data_stale or is_cache_expired:
        if is_data_stale:
            flags.append("V2_STALE_DATA_TIMESTAMP_DOWNGRADED")
            notes.append(
                f"공식 거래상태 기준시각({status_as_of}, 경과={data_age_sec}s > {max_data_age_sec}s 또는 누락) 만료 — TRADABLE 자동 유지 금지 → TRADABILITY_UNVERIFIED"
            )
        if is_cache_expired:
            flags.append("V2_CACHE_TTL_EXPIRED_DOWNGRADED")
            notes.append(
                f"메모리 캐시 TTL({cache_ttl_sec}s) 초과(경과={cache_age_sec}s) — 재조회 전 TRADABLE 자동 승격 금지 → TRADABILITY_UNVERIFIED"
            )
        return {
            "raw_tradability_status": raw_status,
            "v2_tradability_status": TRADABILITY_UNVERIFIED,
            "v2_execution_status": V2_EXEC_UNVERIFIED,
            "execution_allowed": False,
            "data_anomaly": False,
            "status_source": status_source,
            "status_as_of": status_as_of,
            "data_age_sec": data_age_sec,
            "cache_used": cache_used,
            "cache_age_sec": cache_age_sec,
            "cache_ttl_sec": cache_ttl_sec,
            "max_data_age_sec": max_data_age_sec,
            "is_data_stale": is_data_stale,
            "is_cache_expired": is_cache_expired,
            "safety_flags": flags,
            "notes": notes,
        }

    flags.append("V2_TRADABLE_FRESH_VERIFIED")
    notes.append(
        f"공식 거래 가능 확인({status_source}, 기준시각={status_as_of}, 데이터경과={data_age_sec}s, 캐시경과={cache_age_sec}s)"
    )
    return {
        "raw_tradability_status": raw_status,
        "v2_tradability_status": TRADABILITY_TRADABLE,
        "v2_execution_status": V2_EXEC_EXECUTABLE,
        "execution_allowed": True,
        "data_anomaly": False,
        "status_source": status_source,
        "status_as_of": status_as_of,
        "data_age_sec": data_age_sec,
        "cache_used": cache_used,
        "cache_age_sec": cache_age_sec,
        "cache_ttl_sec": cache_ttl_sec,
        "max_data_age_sec": max_data_age_sec,
        "is_data_stale": False,
        "is_cache_expired": False,
        "safety_flags": flags,
        "notes": notes,
    }


def evaluate_stock_policy_c_v2(
    df: Optional[pd.DataFrame],
    flow_res: Dict[str, Any],
    tech_res: Dict[str, Any],
    legacy_decision_res: Dict[str, Any],
    p1_res: Dict[str, Any],
    p2_res: Dict[str, Any],
    tradability_v2: Dict[str, Any],
) -> Dict[str, Any]:
    """
    Shadow V2 개별 주식 후보 — 정책 C: 극단 낙폭 복합 반증 가드 (잠정 규칙).

    적용 전제 (Provisional):
    - STRONG_DOWN
    - MDD <= -50%
    - MA20 하회 (latest_close < ma20)
    - 단기 반등 등으로 P1/P2에서 BUY 또는 AVERAGE가 허용된 상태

    검토 반증 4개 (Provisional, 결측 시 임의 정상 처리 금지):
    1. ATR HIGH 이상 (risk_state in HIGH/VERY_HIGH/EXTREME)
    2. RS WEAK 또는 시장 대비 약세 (rs_state in WEAK/UNDERPERFORM)
    3. 거래량비 1.0 미만 (volume_ratio < 1.0)
    4. 기관 순매도 (institution_direction == '매도' 또는 concurrency in FRGN_BUY_INST_SELL/BOTH_SELL/INST_SELL)

    규칙:
    - 전제 충족 + 확인된 반증 >= 2개이면 Shadow V2에서 HOLD로 제한.
    - 기존 Legacy 또는 P1이 HOLD이면 V2는 절대로 새 BUY를 생성하지 않음.
    - 거래정지(EXECUTION_BLOCKED) / 데이터이상(DATA_INVALID)은 안전 계층 결과 우선.
    """
    legacy_action = str(legacy_decision_res.get("decision", "HOLD"))
    p1_action = str(p1_res.get("shadow_action", legacy_action))
    base_p2_action = str(p2_res.get("shadow_action", p1_action))

    provisional_thresholds = {
        "provisional": True,
        "mdd_pct_lte": PROVISIONAL_STOCK_EXTREME_MDD_PCT,
        "counter_signal_min": PROVISIONAL_STOCK_COUNTER_SIGNAL_MIN,
        "vol_ratio_lt": PROVISIONAL_STOCK_VOL_RATIO_LOW,
        "requires_below_ma20": True,
        "requires_strong_down": True,
    }

    # 거래정지·데이터이상 우선 처리
    if tradability_v2["v2_execution_status"] == V2_EXEC_BLOCKED:
        return {
            "applicable": True,
            "policy_name": "STOCK_POLICY_C_EXTREME_DRAWDOWN_GUARD",
            "provisional_thresholds": provisional_thresholds,
            "legacy_action": legacy_action,
            "p1_action": p1_action,
            "p2_action": base_p2_action,
            "v2_action": V2_EXEC_BLOCKED,
            "triggered": False,
            "guard_reason_codes": ["V2_TRADING_HALTED_OVERRIDE"],
            "reasons": ["실제 거래정지(EXECUTION_BLOCKED) 최우선 적용 — 정책 C 평가 보류"],
            "preconditions": {},
            "rebound_classification": "HALTED",
            "counter_signals": [],
            "missing_counter_signals": [],
            "data_completeness": "HALTED",
            "no_new_buy_from_hold_verified": True,
        }

    if tradability_v2["v2_execution_status"] == V2_EXEC_DATA_INVALID:
        v2_act = "HOLD" if base_p2_action in ("BUY", "AVERAGE") else base_p2_action
        return {
            "applicable": True,
            "policy_name": "STOCK_POLICY_C_EXTREME_DRAWDOWN_GUARD",
            "provisional_thresholds": provisional_thresholds,
            "legacy_action": legacy_action,
            "p1_action": p1_action,
            "p2_action": base_p2_action,
            "v2_action": v2_act,
            "triggered": False,
            "guard_reason_codes": ["V2_MARKET_DATA_INVALID_GUARD"],
            "reasons": ["시세 데이터 이상(DATA_INVALID)으로 매수·물타기 보류"],
            "preconditions": {},
            "rebound_classification": "DATA_INVALID",
            "counter_signals": [],
            "missing_counter_signals": [],
            "data_completeness": "DATA_INVALID",
            "no_new_buy_from_hold_verified": not (legacy_action == "HOLD" and v2_act == "BUY"),
        }

    risk = tech_res.get("risk_analysis") or {}
    trend = tech_res.get("trend_analysis") or {}
    rs = tech_res.get("relative_strength_analysis") or {}
    vol = tech_res.get("volume_analysis") or {}
    p1_diag = p1_res.get("diagnostics") or {}
    boll = p1_diag.get("bollinger") or {}
    rsi_reb = p1_diag.get("rsi_rebound") or {}

    trend_state = trend.get("trend_state")
    mdd = _safe_float(risk.get("drawdown_from_high_pct"))
    risk_state = risk.get("risk_state")
    atr_pct = _safe_float(risk.get("atr_pct"))
    rs_state = rs.get("rs_state")
    rs_20d = _safe_float(rs.get("rs_20d"))
    vol_ratio = _safe_float(vol.get("volume_ratio"))
    latest_close = _safe_float(tech_res.get("latest_close"))
    ma20 = _safe_float(tech_res.get("ma20"))
    conc_code = str((flow_res.get("concurrency") or {}).get("code") or "").strip()
    inst_dir = str(flow_res.get("institution_direction") or "").strip()
    inst_net_5d = _safe_float(flow_res.get("institution_5d_net"))
    bb_state = str(boll.get("state") or "")
    rsi_reb_exc = bool(rsi_reb.get("rsi_rebound_exception", False))
    tf_active = bool((legacy_decision_res.get("trend_filter") or {}).get("active", False))

    # 단기 1일 반등 vs 지속적 추세 회복 구분
    consec_up_days = _compute_consecutive_up_days(df)
    above_ma20: Optional[bool] = (
        (latest_close >= ma20) if (latest_close is not None and ma20 is not None and ma20 > 0) else None
    )
    below_ma20: Optional[bool] = (not above_ma20) if above_ma20 is not None else None

    if above_ma20 is True and trend_state != "STRONG_DOWN":
        rebound_type = "SUSTAINED_TREND_RECOVERY"
    elif above_ma20 is True and trend_state == "STRONG_DOWN":
        rebound_type = "MA20_RECLAIMED_IN_DOWNTREND"
    elif consec_up_days is None:
        rebound_type = "REBOUND_DAYS_UNAVAILABLE"
    elif consec_up_days == 1 and below_ma20 is True:
        rebound_type = "SHORT_TERM_1D_REBOUND"
    elif consec_up_days >= 2 and below_ma20 is True:
        rebound_type = "MULTI_DAY_SUB_MA20_BOUNCE"
    else:
        rebound_type = "NO_REBOUND"

    # 필수 전제 필드 결측 점검 (결측 시 임의 정상 처리 금지)
    missing_core_fields: List[str] = []
    if not trend_state:
        missing_core_fields.append("trend_state")
    if mdd is None:
        missing_core_fields.append("drawdown_from_high_pct")
    if latest_close is None or ma20 is None or ma20 <= 0:
        missing_core_fields.append("ma20_or_close")

    is_strong_down = trend_state == "STRONG_DOWN"
    is_extreme_mdd = (mdd is not None) and (mdd <= PROVISIONAL_STOCK_EXTREME_MDD_PCT)
    is_rebound_exception_context = bool(
        rsi_reb_exc
        or bb_state == "REBOUND_CONFIRMED"
        or tf_active
        or (consec_up_days is not None and consec_up_days >= 1)
    )

    preconditions = {
        "strong_down": is_strong_down,
        "extreme_mdd_lte_50": is_extreme_mdd,
        "mdd_pct": mdd,
        "below_ma20": below_ma20,
        "latest_close": latest_close,
        "ma20": ma20,
        "consecutive_up_days": consec_up_days,
        "short_term_rebound_context": is_rebound_exception_context,
        "base_p2_buy_or_average": base_p2_action in ("BUY", "AVERAGE"),
        "missing_core_fields": missing_core_fields,
    }

    # 반증 4개 점검 (결측 데이터는 missing_counter_signals에 별도 기록 — 임의 정상 처리 금지)
    counter_signals: List[str] = []
    missing_counter_signals: List[str] = []

    # 1) ATR HIGH 이상
    if risk_state is None and atr_pct is None:
        missing_counter_signals.append("ATR_RISK_MISSING")
    elif risk_state in ("HIGH", "VERY_HIGH", "EXTREME"):
        counter_signals.append(f"ATR_{risk_state}")

    # 2) RS WEAK 또는 시장 대비 약세
    if rs_state is None and rs_20d is None:
        missing_counter_signals.append("RS_MISSING")
    elif rs_state in ("WEAK", "UNDERPERFORM"):
        counter_signals.append(f"RS_{rs_state}")
    elif rs_state is None and rs_20d is not None and rs_20d < 0:
        counter_signals.append(f"RS_NEG({rs_20d:.2f}%)")

    # 3) 거래량비 1.0 미만
    if vol_ratio is None:
        missing_counter_signals.append("VOLUME_RATIO_MISSING")
    elif vol_ratio < PROVISIONAL_STOCK_VOL_RATIO_LOW:
        counter_signals.append(f"VOL_LOW({vol_ratio:.2f})")

    # 4) 기관 순매도
    if not inst_dir and not conc_code and inst_net_5d is None:
        missing_counter_signals.append("INST_FLOW_MISSING")
    elif (
        inst_dir == "매도"
        or conc_code in ("FRGN_BUY_INST_SELL", "BOTH_SELL", "INST_SELL")
        or (inst_net_5d is not None and inst_net_5d < 0)
    ):
        tag = conc_code or inst_dir or "INST_NET_NEG"
        counter_signals.append(f"INST_SELL({tag})")

    if missing_core_fields:
        data_completeness = "DATA_INSUFFICIENT"
    elif missing_counter_signals:
        data_completeness = "PARTIAL_MISSING"
    else:
        data_completeness = "COMPLETE"

    v2_action = base_p2_action
    triggered = False
    reason_codes: List[str] = []
    reasons: List[str] = []

    # 핵심 불변 조건: 기존 Legacy 또는 P1이 HOLD이면 V2는 새 BUY 생성 금지
    if (legacy_action == "HOLD" or p1_action == "HOLD") and v2_action == "BUY":
        v2_action = "HOLD"
        reason_codes.append("V2_HOLD_INVARIANT_NO_NEW_BUY")
        reasons.append("기존 Legacy/P1이 HOLD 상태이므로 V2는 신규 BUY를 생성하지 않음")

    if missing_core_fields:
        reason_codes.append("V2_STOCK_POLICY_C_DATA_INSUFFICIENT")
        reasons.append(
            f"극단낙폭 전제 필수 필드 결측({', '.join(missing_core_fields)}) — 임의 정상 처리 금지(DATA_INSUFFICIENT)"
        )
    elif (
        v2_action in ("BUY", "AVERAGE")
        and is_strong_down
        and is_extreme_mdd
        and below_ma20 is True
    ):
        if len(counter_signals) >= PROVISIONAL_STOCK_COUNTER_SIGNAL_MIN:
            v2_action = "HOLD"
            triggered = True
            reason_codes.append("V2_STOCK_POLICY_C_EXTREME_DRAWDOWN_HOLD")
            reasons.append(
                f"극단낙폭(MDD {mdd:.2f}%)+STRONG_DOWN+MA20({ma20:,.0f}) 하회 구간에서 "
                f"위험 반증 {len(counter_signals)}건({', '.join(counter_signals)}) 확인 "
                f"[{rebound_type}] → 단기 반등 {base_p2_action} 억제(HOLD, 잠정 규칙)"
            )
            if missing_counter_signals:
                reason_codes.append("V2_STOCK_POLICY_C_PARTIAL_MISSING_COUNTER_DATA")
                reasons.append(
                    f"미확인 반증 항목 존재({', '.join(missing_counter_signals)}) — 결측 항목은 정상 처리하지 않음"
                )
        elif missing_counter_signals:
            # 반증 결측이 있어 2개 미만으로 보일 뿐 안전 확인 불가 — 결측 주의 명시
            reason_codes.append("V2_STOCK_POLICY_C_MISSING_COUNTER_CAUTION")
            reasons.append(
                f"극단낙폭+MA20 하회 구간이나 반증 데이터 결측({', '.join(missing_counter_signals)})으로 "
                f"안전 단정 불가(확인 반증 {len(counter_signals)}건, 결측 {len(missing_counter_signals)}건)"
            )
        else:
            reasons.append(
                f"극단낙폭 구간이나 반증 {len(counter_signals)}건(<{PROVISIONAL_STOCK_COUNTER_SIGNAL_MIN})으로 기존 판단({v2_action}) 유지"
            )
    else:
        reasons.append(f"극단낙폭 복합 반증 가드 미해당 — 기존 P2 판단({v2_action}) 유지")

    no_new_buy_ok = not ((legacy_action == "HOLD" or p1_action == "HOLD") and v2_action == "BUY")

    return {
        "applicable": True,
        "policy_name": "STOCK_POLICY_C_EXTREME_DRAWDOWN_GUARD",
        "provisional_thresholds": provisional_thresholds,
        "legacy_action": legacy_action,
        "p1_action": p1_action,
        "p2_action": base_p2_action,
        "v2_action": v2_action,
        "triggered": triggered,
        "guard_reason_codes": reason_codes,
        "reasons": reasons,
        "preconditions": preconditions,
        "rebound_classification": rebound_type,
        "counter_signals": counter_signals,
        "missing_counter_signals": missing_counter_signals,
        "data_completeness": data_completeness,
        "no_new_buy_from_hold_verified": no_new_buy_ok,
    }


def evaluate_etf_policy_bc_v2(
    etf_profile: Dict[str, Any],
    flow_res: Dict[str, Any],
    tech_res: Dict[str, Any],
    legacy_decision_res: Dict[str, Any],
    p1_res: Dict[str, Any],
    p2_res: Dict[str, Any],
    tradability_v2: Dict[str, Any],
    investment_purpose: str = PURPOSE_UNKNOWN,
) -> Dict[str, Any]:
    """
    Shadow V2 ETF 후보 — 정책 B(저변동 대표·배당지수 완화)와 정책 C(보수적 일시 신규매수 억제) 병렬 비교.

    원칙:
    - ETF 정책을 하나로 확정하지 않고 policy_b / policy_c를 병렬 반환.
    - investment_purpose: TACTICAL_BUY | DCA | UNKNOWN (앱에 목적 데이터 없으면 추정 금지 → UNKNOWN).
    - 주식·채권혼합형 등 NOT_APPLICABLE ETF는 NOT_APPLICABLE을 유지하며,
      '매수 안전'이나 'HOLD 권고'로 표현하지 않음.
    - 하락 위험이 큰 대표지수(예: KODEX 200)와 고변동 테마 ETF는 정책 B에서도 완화 금지.
    """
    purpose = (
        str(investment_purpose).upper()
        if str(investment_purpose).upper() in VALID_INVESTMENT_PURPOSES
        else PURPOSE_UNKNOWN
    )
    legacy_action = str(legacy_decision_res.get("decision", "HOLD"))
    p1_action = str(p1_res.get("shadow_action", legacy_action))
    base_p2_action = str(p2_res.get("shadow_action", p1_action))
    etf_cat = str(etf_profile.get("p2_etf_category", "OTHER_ETF"))
    rule_app = str(etf_profile.get("rule_applicability", "NOT_APPLICABLE"))

    provisional_thresholds = {
        "provisional": True,
        "low_vol_atr_lt": PROVISIONAL_ETF_LOW_VOL_ATR_MAX,
        "low_vol_mdd_gt": PROVISIONAL_ETF_LOW_VOL_MDD_FLOOR,
        "sell_score_lt": PROVISIONAL_ETF_SELL_SCORE_MAX,
    }

    # 거래정지·데이터이상 우선
    if tradability_v2["v2_execution_status"] == V2_EXEC_BLOCKED:
        return {
            "applicable": True,
            "etf_category": etf_cat,
            "rule_applicability": "HALTED_OVERRIDE",
            "investment_purpose": purpose,
            "purpose_inferred": False,
            "provisional_thresholds": provisional_thresholds,
            "legacy_action": legacy_action,
            "p1_action": p1_action,
            "p2_action": base_p2_action,
            "policy_b_low_vol_relaxed": {
                "candidate_action": V2_EXEC_BLOCKED,
                "changed_vs_p2": False,
                "reason": "실제 거래정지(EXECUTION_BLOCKED) 최우선 적용",
            },
            "policy_c_conservative_tactical": {
                "candidate_action": V2_EXEC_BLOCKED,
                "changed_vs_p2": False,
                "overblock_suspected": False,
                "reason": "실제 거래정지(EXECUTION_BLOCKED) 최우선 적용",
            },
            "parallel_reference_only": True,
            "applicability_notice": "거래정지 종목 — 매매 실행 불가",
        }

    if tradability_v2["v2_execution_status"] == V2_EXEC_DATA_INVALID:
        inv_act = "HOLD" if base_p2_action in ("BUY", "AVERAGE") else base_p2_action
        return {
            "applicable": True,
            "etf_category": etf_cat,
            "rule_applicability": "DATA_INVALID",
            "investment_purpose": purpose,
            "purpose_inferred": False,
            "provisional_thresholds": provisional_thresholds,
            "legacy_action": legacy_action,
            "p1_action": p1_action,
            "p2_action": base_p2_action,
            "policy_b_low_vol_relaxed": {
                "candidate_action": inv_act,
                "changed_vs_p2": False,
                "reason": "시세 데이터 이상(DATA_INVALID)으로 매수·물타기 보류",
            },
            "policy_c_conservative_tactical": {
                "candidate_action": inv_act,
                "changed_vs_p2": False,
                "overblock_suspected": False,
                "reason": "시세 데이터 이상(DATA_INVALID)으로 매수·물타기 보류",
            },
            "parallel_reference_only": True,
            "applicability_notice": "시세 데이터 이상 — 별도 점검 필요",
        }

    # NOT_APPLICABLE (주식·채권혼합형, 순수채권형, 금리·현금성 등) — 매수 안전/HOLD 권고로 표현 금지
    if rule_app == "NOT_APPLICABLE":
        neutral_msg = (
            f"주식형 위험 규칙 미적용(NOT_APPLICABLE, 유형={etf_cat}): "
            f"매수 안전 보장이나 HOLD 권고가 아니며 전용 자산배분 규칙 검토 대상 "
            f"(참고 Legacy={legacy_action})"
        )
        return {
            "applicable": False,
            "etf_category": etf_cat,
            "rule_applicability": "NOT_APPLICABLE",
            "investment_purpose": purpose,
            "purpose_inferred": False,
            "provisional_thresholds": provisional_thresholds,
            "legacy_action": legacy_action,
            "p1_action": p1_action,
            "p2_action": base_p2_action,
            "policy_b_low_vol_relaxed": {
                "candidate_action": "NOT_APPLICABLE",
                "legacy_reference_action": legacy_action,
                "changed_vs_p2": False,
                "reason": neutral_msg,
            },
            "policy_c_conservative_tactical": {
                "candidate_action": "NOT_APPLICABLE",
                "legacy_reference_action": legacy_action,
                "changed_vs_p2": False,
                "overblock_suspected": False,
                "reason": neutral_msg,
            },
            "parallel_reference_only": True,
            "applicability_notice": neutral_msg,
        }

    # 지표 추출 (결측 시 임의 안전 처리 금지)
    risk = tech_res.get("risk_analysis") or {}
    trend = tech_res.get("trend_analysis") or {}
    p1_diag = p1_res.get("diagnostics") or {}
    boll = p1_diag.get("bollinger") or {}

    risk_state = risk.get("risk_state")
    atr_pct = _safe_float(risk.get("atr_pct"))
    mdd_pct = _safe_float(risk.get("drawdown_from_high_pct"))
    trend_state = trend.get("trend_state")
    boll_state = str(boll.get("state") or "")
    sell_score = _safe_float(legacy_decision_res.get("sell_score"))
    conc_code = str((flow_res.get("concurrency") or {}).get("code") or "").strip()

    missing_metrics: List[str] = []
    if risk_state is None:
        missing_metrics.append("risk_state")
    if atr_pct is None:
        missing_metrics.append("atr_pct")
    if mdd_pct is None:
        missing_metrics.append("drawdown_from_high_pct")
    if sell_score is None:
        missing_metrics.append("sell_score")

    is_broad_index_or_dividend = etf_cat in ("DOMESTIC_EQUITY_INDEX", "OVERSEAS_EQUITY_INDEX")
    is_low_vol_controlled_risk = (
        is_broad_index_or_dividend
        and not missing_metrics
        and risk_state == "LOW"
        and (atr_pct is not None and atr_pct < PROVISIONAL_ETF_LOW_VOL_ATR_MAX)
        and (mdd_pct is not None and mdd_pct > PROVISIONAL_ETF_LOW_VOL_MDD_FLOOR)
        and boll_state != "WATERING_SUPPRESS"
        and (sell_score is not None and sell_score < PROVISIONAL_ETF_SELL_SCORE_MAX)
        and conc_code != "BOTH_SELL"
        and legacy_action not in ("REDUCE", "TAKE_PROFIT")
    )

    # -----------------------------------------------------------------
    # 정책 B: 저변동 대표지수·배당 ETF 일관 완화 후보 (국내·해외 동일 기준)
    # -----------------------------------------------------------------
    pol_b_action = base_p2_action
    pol_b_reasons: List[str] = []

    if is_low_vol_controlled_risk and legacy_action in ("BUY", "AVERAGE") and p1_action == "HOLD":
        pol_b_action = legacy_action
        if pol_b_action != base_p2_action:
            pol_b_reasons.append(
                f"저변동 대표·배당지수({etf_cat}, ATR {atr_pct}%, MDD {mdd_pct}%, Sell {sell_score}) — "
                f"해외 대표지수와 일관된 기준 적용으로 과도 차단 완화({base_p2_action} → {pol_b_action})"
            )
        else:
            pol_b_reasons.append(
                f"저변동 대표·배당지수({etf_cat}, ATR {atr_pct}%, MDD {mdd_pct}%) — 기존 P2 완화 판단({pol_b_action}) 일관 유지"
            )
        if purpose == PURPOSE_TACTICAL_BUY:
            pol_b_reasons.append("일시 신규매수(TACTICAL_BUY) 시 단기 역배열 추세 점검 병행 권고")
        elif purpose == PURPOSE_DCA:
            pol_b_reasons.append("장기 정기적립(DCA) 목적과 정합적")
        else:
            pol_b_reasons.append("투자 목적 미확인(UNKNOWN) — 참고용 병렬 후보로만 제시")
    elif is_broad_index_or_dividend and missing_metrics:
        pol_b_reasons.append(
            f"필수 위험지표 결측({', '.join(missing_metrics)}) — 완화 적용 금지, 기존 P2({base_p2_action}) 유지"
        )
    elif is_broad_index_or_dividend and (
        (mdd_pct is not None and mdd_pct <= PROVISIONAL_ETF_LOW_VOL_MDD_FLOOR)
        or (atr_pct is not None and atr_pct >= PROVISIONAL_ETF_LOW_VOL_ATR_MAX)
        or legacy_action in ("REDUCE", "TAKE_PROFIT")
    ):
        pol_b_reasons.append(
            f"대표지수형이나 하락·변동성 위험(ATR {atr_pct}%, MDD {mdd_pct}%, Legacy {legacy_action}) 존재 — 완화 미적용, 기존 P2({base_p2_action}) 유지"
        )
    else:
        pol_b_reasons.append(f"{etf_cat} 유형 — 기존 P2 위험 억제({base_p2_action}) 유지")

    # -----------------------------------------------------------------
    # 정책 C: 보수적 일시 신규매수 판단 후보 (추세 악화 시 대표지수도 일관 억제)
    # -----------------------------------------------------------------
    pol_c_action = base_p2_action
    pol_c_reasons: List[str] = []
    overblock_suspected = False

    if is_broad_index_or_dividend and p1_action == "HOLD" and base_p2_action in ("BUY", "AVERAGE"):
        # 기존 P2가 해외 대표지수만 완화해 BUY/AVERAGE로 열어둔 경우, 보수적 일시 신규매수 기준에서는 HOLD로 일관 억제
        pol_c_action = "HOLD"
        pol_c_reasons.append(
            f"보수적 일시 신규매수 기준({etf_cat}, 추세={trend_state}): P1 역배열/추세 경계에 따라 신규 매수 억제({base_p2_action} → HOLD)"
        )
    elif is_broad_index_or_dividend and p1_action == "HOLD" and base_p2_action == "HOLD":
        pol_c_reasons.append(
            f"보수적 일시 신규매수 기준({etf_cat}, 추세={trend_state}): 기존 P2 억제(HOLD) 일관 유지"
        )
    else:
        pol_c_reasons.append(f"{etf_cat} 유형 — 기존 P2 위험 억제({base_p2_action}) 유지")

    if is_low_vol_controlled_risk and legacy_action in ("BUY", "AVERAGE") and pol_c_action == "HOLD":
        overblock_suspected = True
        pol_c_reasons.append(
            f"저변동·제한적 낙폭(ATR {atr_pct}%, MDD {mdd_pct}%) 구간으로 장기 적립식(DCA) 관점에서는 과도 차단 가능성 있음"
        )

    purpose_note = {
        PURPOSE_TACTICAL_BUY: "투자 목적=TACTICAL_BUY(일시 신규매수): 보수적 정책 C 기준 우선 참고",
        PURPOSE_DCA: "투자 목적=DCA(장기 정기적립): 저변동 대표·배당지수 정책 B 기준 참고(단, 고변동 테마·급락 지수는 여전히 억제)",
        PURPOSE_UNKNOWN: "투자 목적=UNKNOWN(미확인): 목적을 추정하지 않고 정책 B/C를 참고용으로 병렬 출력(실사용 Action 무변경)",
    }[purpose]

    return {
        "applicable": True,
        "etf_category": etf_cat,
        "rule_applicability": rule_app,
        "investment_purpose": purpose,
        "purpose_inferred": False,
        "provisional_thresholds": provisional_thresholds,
        "missing_metrics": missing_metrics,
        "low_vol_controlled_risk": is_low_vol_controlled_risk,
        "legacy_action": legacy_action,
        "p1_action": p1_action,
        "p2_action": base_p2_action,
        "policy_b_low_vol_relaxed": {
            "candidate_action": pol_b_action,
            "changed_vs_p2": pol_b_action != base_p2_action,
            "reason": " | ".join(pol_b_reasons),
        },
        "policy_c_conservative_tactical": {
            "candidate_action": pol_c_action,
            "changed_vs_p2": pol_c_action != base_p2_action,
            "overblock_suspected": overblock_suspected,
            "reason": " | ".join(pol_c_reasons),
        },
        "policy_b_vs_c_diverged": pol_b_action != pol_c_action,
        "parallel_reference_only": (purpose == PURPOSE_UNKNOWN),
        "applicability_notice": purpose_note,
    }


def evaluate_p2_shadow_policy_v2(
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
    p2_shadow_res: Optional[Dict[str, Any]] = None,
    tradability_info: Optional[Dict[str, Any]] = None,
    investment_purpose: str = PURPOSE_UNKNOWN,
    reference_time: Optional[datetime] = None,
    allow_live_tradability_fetch: bool = False,
) -> Dict[str, Any]:
    """
    Shadow V2 통합 후보 평가 진입점 (READ-ONLY, 기존 Legacy/P1/P2 무수정).

    기존 P2 결과(`existing_p2_result`)와 신규 Shadow V2 후보 결과(`v2_candidates`)를
    모두 반환하며, 입력 객체는 제자리에서 수정하지 않습니다.
    """
    asset_upper = str(asset_type or "STOCK").upper()

    # 1. 기존 P1 / P2 결과 읽기 전용 확보 (미전달 시 기존 엔진을 그대로 호출)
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

    if p2_shadow_res is None:
        p2_res = evaluate_p2_shadow_decision(
            ticker=ticker,
            name=name,
            df=df,
            flow_res=flow_res,
            tech_res=tech_res,
            timing_res=timing_res,
            legacy_decision_res=legacy_decision_res,
            asset_type=asset_upper,
            return_rate=return_rate,
            has_position=has_position,
            p1_shadow_res=p1_res,
            tradability_info=tradability_info,
            allow_live_tradability_fetch=allow_live_tradability_fetch,
        )
    else:
        p2_res = p2_shadow_res

    etf_profile = p2_res.get("etf_profile") or classify_etf_p2_profile(name=name, asset_type=asset_upper)

    # 2. 거래 가능 여부·최신성 V2 안전 계층 평가
    tradability_v2 = evaluate_tradability_freshness_v2(
        tradability_info=tradability_info,
        p2_result=p2_res,
        reference_time=reference_time,
    )

    # 3. 자산 유형별 V2 후보 평가 (개별주식 Policy C vs ETF Policy B/C 병렬)
    if etf_profile.get("is_etf"):
        stock_v2 = None
        etf_v2 = evaluate_etf_policy_bc_v2(
            etf_profile=etf_profile,
            flow_res=flow_res,
            tech_res=tech_res,
            legacy_decision_res=legacy_decision_res,
            p1_res=p1_res,
            p2_res=p2_res,
            tradability_v2=tradability_v2,
            investment_purpose=investment_purpose,
        )
        v2_summary_action = {
            "policy_b": etf_v2["policy_b_low_vol_relaxed"]["candidate_action"],
            "policy_c": etf_v2["policy_c_conservative_tactical"]["candidate_action"],
            "investment_purpose": etf_v2["investment_purpose"],
        }
    else:
        stock_v2 = evaluate_stock_policy_c_v2(
            df=df,
            flow_res=flow_res,
            tech_res=tech_res,
            legacy_decision_res=legacy_decision_res,
            p1_res=p1_res,
            p2_res=p2_res,
            tradability_v2=tradability_v2,
        )
        etf_v2 = None
        v2_summary_action = {
            "stock_policy_c": stock_v2["v2_action"],
        }

    return {
        "shadow_v2_mode": True,
        "feature_flag_enabled": ENABLE_P2_SHADOW_V2,
        "ticker": ticker,
        "name": name,
        "asset_type": asset_upper,
        "legacy_action": legacy_decision_res.get("decision", "HOLD"),
        "p1_shadow_action": p1_res.get("shadow_action", legacy_decision_res.get("decision", "HOLD")),
        "existing_p2_action": p2_res.get("shadow_action"),
        "existing_p2_result": dict(p2_res),
        "tradability_v2": tradability_v2,
        "stock_policy_c_v2": stock_v2,
        "etf_policy_bc_v2": etf_v2,
        "v2_candidate_summary": v2_summary_action,
        "secondary_source_interface_defined": True,
    }
