"""
STEP 4B-3A — Forward Test D0 Shadow 메타데이터 독립 저장 모듈
(STRICTLY ISOLATED / FEATURE FLAG DEFAULT OFF / NO AUTO-MIGRATION / NO PRODUCTION WIRING)

설계 원칙:
- Feature Flag(ENABLE_FORWARD_TEST_SHADOW_METADATA)는 기본 False(OFF)입니다.
- 기존 forward_test_engine.py, main.py, Legacy/P0/P1/P2/V2 엔진에 호출 연결하지 않습니다.
- import 시점에 DB 접속이나 DDL(CREATE/ALTER)을 절대 자동 실행하지 않습니다.
- 신규 테이블이 존재하지 않는 환경에서도 기존 앱에 오류를 전파하지 않습니다.
- 입력 객체(df, flow_res, tech_res, legacy_decision_res, p1_res, p2_res, v2_res)를
  제자리(in-place)에서 수정하지 않습니다.
- 향후 STEP 4B-3B 연동 시 Legacy record_signal_snapshot() 커밋 완료 후
  완전히 분리된 트랜잭션/커넥션에서 호출해야 하며, Shadow 저장 실패는
  기존 Legacy 저장을 절대 취소·변경하지 않습니다.
- OHLC 수집 정책: 옵션 A (이미 메모리에 확보된 D0 분석 df.tail(20)만 읽기 전용 재사용,
  별도 실시간 시세 재조회 금지, 미확보 시 NULL 허용).
"""

import json
import logging
import os
import re
from datetime import datetime
from typing import Any, Callable, Dict, List, Optional, Tuple
import pandas as pd

logger = logging.getLogger(__name__)

# 기본 OFF Feature Flag — 사용자 승인 전 실사용 저장 경로 활성화 금지
ENABLE_FORWARD_TEST_SHADOW_METADATA: bool = False

# 스키마 및 정책 상수
SHADOW_METADATA_TABLE_NAME: str = "forward_test_shadow_metadata"
SHADOW_METADATA_SCHEMA_VERSION: str = "d0_shadow_meta_v2"
DEFAULT_SHADOW_ENGINE_VERSION: str = "shadow_v2_a73da36"
DEFAULT_SHADOW_GIT_SHA: str = "a73da36"
OHLC_COLLECTION_POLICY: str = "OPTION_A_REUSE_IN_MEMORY_ONLY"


def is_shadow_metadata_capture_enabled() -> bool:
    """
    D0 Shadow 메타데이터 자동 후행 기록 활성화 여부 (기본 False).
    코드 상수(ENABLE_FORWARD_TEST_SHADOW_METADATA)가 True이거나,
    환경변수 ENABLE_FORWARD_TEST_SHADOW_METADATA가 1/true/yes/on인 경우에만 True.
    """
    if ENABLE_FORWARD_TEST_SHADOW_METADATA:
        return True
    env_val = (os.getenv("ENABLE_FORWARD_TEST_SHADOW_METADATA") or "").strip().lower()
    return env_val in ("1", "true", "yes", "on")

# D0 시점 무결성 구분 (Section 5)
PROVENANCE_CONTEMPORANEOUS: str = "CONTEMPORANEOUS"      # D0 당시 실시간 생성 판단
PROVENANCE_RETROSPECTIVE: str = "RETROSPECTIVE"          # 이후 엔진으로 재평가한 참고 결과 (독립 실시간 성과 집계 제외)
PROVENANCE_DATA_INSUFFICIENT: str = "DATA_INSUFFICIENT"  # 당시 정보 부족
VALID_PROVENANCE_TYPES = (
    PROVENANCE_CONTEMPORANEOUS,
    PROVENANCE_RETROSPECTIVE,
    PROVENANCE_DATA_INSUFFICIENT,
)

# 재현 가능 범위 구분 (Section 3A — 20일 OHLC는 보조 재현 자료, 장기지표 MA60/120은 D0 계산값 보존)
REPRO_FULL_SHORT_WINDOW: str = "FULL_SHORT_WINDOW"        # D0 계산 지표 + 20일 압축 OHLC 모두 확보 (단기 20일 규칙 재계산 가능, 장기지표는 D0 저장값 감사)
REPRO_PARTIAL_DERIVED_ONLY: str = "PARTIAL_DERIVED_ONLY"  # D0 계산 지표만 확보 (20일 OHLC 미확보 → 단기 원자료 재계산 불가)
REPRO_NOT_REPRODUCIBLE: str = "NOT_REPRODUCIBLE"          # 핵심 D0 근거 결측 (재현 불가 / DATA_INSUFFICIENT)
VALID_REPRODUCIBILITY_LEVELS = (
    REPRO_FULL_SHORT_WINDOW,
    REPRO_PARTIAL_DERIVED_ONLY,
    REPRO_NOT_REPRODUCIBLE,
)

VALID_INVESTMENT_PURPOSES = ("TACTICAL_BUY", "DCA", "UNKNOWN")
VALID_ASSET_TYPES = ("STOCK", "ETF")

# 금지된 미래 수익률 키 (D0 메타데이터 레코드 혼입 차단)
FORBIDDEN_FUTURE_KEYS = (
    "price_5d", "ret_5d", "status_5d",
    "price_10d", "ret_10d", "status_10d",
    "price_20d", "ret_20d", "status_20d",
    "max_gain", "max_drawdown",
)

# =============================================================================
# 분리된 DDL 초안 (자동 실행 금지 — 수동 마이그레이션 또는 격리 테스트 전용)
# =============================================================================
SQLITE_CREATE_TABLE_DDL: str = """
CREATE TABLE IF NOT EXISTS forward_test_shadow_metadata (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    signal_id INTEGER NOT NULL,
    ticker TEXT NOT NULL,
    asset_type TEXT NOT NULL,
    signal_date TEXT NOT NULL,
    engine_version TEXT NOT NULL,
    git_sha TEXT,
    schema_version TEXT NOT NULL DEFAULT 'd0_shadow_meta_v2',
    provenance_type TEXT NOT NULL,
    independent_live_eligible INTEGER NOT NULL DEFAULT 0,
    reproducibility_level TEXT NOT NULL,
    d0_evaluated_at TEXT NOT NULL,
    data_collected_at TEXT,
    price_data_as_of TEXT,
    flow_data_as_of TEXT,
    tradability_fetched_at TEXT,
    legacy_action TEXT NOT NULL,
    trend_filter_status TEXT,
    return_rate REAL,
    has_position INTEGER,
    shadow_p1_action TEXT,
    shadow_p2_action TEXT,
    shadow_v2_stock_action TEXT,
    shadow_v2_etf_policy_b TEXT,
    shadow_v2_etf_policy_c TEXT,
    risk_level TEXT,
    rule_applicability TEXT,
    evaluation_status TEXT NOT NULL,
    etf_category TEXT,
    investment_purpose TEXT NOT NULL DEFAULT 'UNKNOWN',
    purpose_inferred INTEGER NOT NULL DEFAULT 0,
    tradability_status TEXT,
    execution_feasibility TEXT,
    tradability_status_source TEXT,
    tradability_status_as_of TEXT,
    tradability_cache_used INTEGER,
    tradability_is_stale INTEGER,
    reason_codes_json TEXT,
    indicators_evidence_json TEXT,
    tradability_detail_json TEXT,
    ohlc_20d_compact_json TEXT,
    legacy_ref_json TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(signal_id, engine_version),
    FOREIGN KEY (signal_id) REFERENCES forward_test_signals(id) ON DELETE CASCADE
)
""".strip()

SQLITE_CREATE_INDEXES_DDL: Tuple[str, ...] = (
    "CREATE INDEX IF NOT EXISTS idx_ft_shadow_signal_id ON forward_test_shadow_metadata(signal_id)",
    "CREATE INDEX IF NOT EXISTS idx_ft_shadow_ticker_date ON forward_test_shadow_metadata(ticker, signal_date)",
    "CREATE INDEX IF NOT EXISTS idx_ft_shadow_engine_ver ON forward_test_shadow_metadata(engine_version)",
    "CREATE INDEX IF NOT EXISTS idx_ft_shadow_provenance ON forward_test_shadow_metadata(provenance_type, independent_live_eligible)",
)

POSTGRESQL_CREATE_TABLE_DDL: str = """
CREATE TABLE IF NOT EXISTS forward_test_shadow_metadata (
    id SERIAL PRIMARY KEY,
    signal_id INTEGER NOT NULL REFERENCES forward_test_signals(id) ON DELETE CASCADE,
    ticker VARCHAR(50) NOT NULL,
    asset_type VARCHAR(20) NOT NULL,
    signal_date VARCHAR(20) NOT NULL,
    engine_version VARCHAR(64) NOT NULL,
    git_sha VARCHAR(40),
    schema_version VARCHAR(40) NOT NULL DEFAULT 'd0_shadow_meta_v2',
    provenance_type VARCHAR(30) NOT NULL,
    independent_live_eligible INTEGER NOT NULL DEFAULT 0,
    reproducibility_level VARCHAR(30) NOT NULL,
    d0_evaluated_at VARCHAR(40) NOT NULL,
    data_collected_at VARCHAR(40),
    price_data_as_of VARCHAR(40),
    flow_data_as_of VARCHAR(40),
    tradability_fetched_at VARCHAR(40),
    legacy_action VARCHAR(30) NOT NULL,
    trend_filter_status VARCHAR(40),
    return_rate DOUBLE PRECISION,
    has_position INTEGER,
    shadow_p1_action VARCHAR(40),
    shadow_p2_action VARCHAR(40),
    shadow_v2_stock_action VARCHAR(40),
    shadow_v2_etf_policy_b VARCHAR(40),
    shadow_v2_etf_policy_c VARCHAR(40),
    risk_level VARCHAR(40),
    rule_applicability VARCHAR(40),
    evaluation_status VARCHAR(40) NOT NULL,
    etf_category VARCHAR(50),
    investment_purpose VARCHAR(30) NOT NULL DEFAULT 'UNKNOWN',
    purpose_inferred INTEGER NOT NULL DEFAULT 0,
    tradability_status VARCHAR(40),
    execution_feasibility VARCHAR(40),
    tradability_status_source VARCHAR(120),
    tradability_status_as_of VARCHAR(50),
    tradability_cache_used INTEGER,
    tradability_is_stale INTEGER,
    reason_codes_json TEXT,
    indicators_evidence_json TEXT,
    tradability_detail_json TEXT,
    ohlc_20d_compact_json TEXT,
    legacy_ref_json TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(signal_id, engine_version)
)
""".strip()

POSTGRESQL_CREATE_INDEXES_DDL: Tuple[str, ...] = (
    "CREATE INDEX IF NOT EXISTS idx_ft_shadow_signal_id ON forward_test_shadow_metadata(signal_id)",
    "CREATE INDEX IF NOT EXISTS idx_ft_shadow_ticker_date ON forward_test_shadow_metadata(ticker, signal_date)",
    "CREATE INDEX IF NOT EXISTS idx_ft_shadow_engine_ver ON forward_test_shadow_metadata(engine_version)",
    "CREATE INDEX IF NOT EXISTS idx_ft_shadow_provenance ON forward_test_shadow_metadata(provenance_type, independent_live_eligible)",
)

# 저장 컬럼 순서 고정 (파라미터 바인딩 SQL 생성용)
INSERT_COLUMNS: Tuple[str, ...] = (
    "signal_id",
    "ticker",
    "asset_type",
    "signal_date",
    "engine_version",
    "git_sha",
    "schema_version",
    "provenance_type",
    "independent_live_eligible",
    "reproducibility_level",
    "d0_evaluated_at",
    "data_collected_at",
    "price_data_as_of",
    "flow_data_as_of",
    "tradability_fetched_at",
    "legacy_action",
    "trend_filter_status",
    "return_rate",
    "has_position",
    "shadow_p1_action",
    "shadow_p2_action",
    "shadow_v2_stock_action",
    "shadow_v2_etf_policy_b",
    "shadow_v2_etf_policy_c",
    "risk_level",
    "rule_applicability",
    "evaluation_status",
    "etf_category",
    "investment_purpose",
    "purpose_inferred",
    "tradability_status",
    "execution_feasibility",
    "tradability_status_source",
    "tradability_status_as_of",
    "tradability_cache_used",
    "tradability_is_stale",
    "reason_codes_json",
    "indicators_evidence_json",
    "tradability_detail_json",
    "ohlc_20d_compact_json",
    "legacy_ref_json",
)


def _extract_iso_date_str(val: Optional[str]) -> Optional[str]:
    """문자열 앞부분에서 YYYY-MM-DD 날짜만 추출 (비교용)."""
    if not val or not isinstance(val, str):
        return None
    m = re.match(r"^\s*(\d{4}-\d{2}-\d{2})", val)
    return m.group(1) if m else None


def _safe_float(val: Any) -> Optional[float]:
    if val is None or isinstance(val, bool):
        return None
    try:
        f = float(val)
        return None if pd.isna(f) else f
    except (TypeError, ValueError):
        return None


def extract_compact_20d_ohlc_option_a(df: Optional[pd.DataFrame]) -> Optional[List[List[Any]]]:
    """
    옵션 A OHLC 정책: 이미 메모리에 확보된 D0 분석용 DataFrame의 최근 20거래일만
    읽기 전용으로 슬라이싱한다.
    - 추가 외부 API 호출 금지.
    - df가 없거나 비어 있으면 NULL(None) 반환.
    - 주의: 20일 OHLC는 MA20/BB20/연속반등일수 등 단기 보조 재현 자료이며,
      MA60/MA120 등 장기 지표는 D0 당시 계산된 indicators_evidence_json에 보존한다.
    """
    if df is None or not isinstance(df, pd.DataFrame) or df.empty:
        return None
    tail = df.tail(20)
    cols = set(tail.columns)
    compact: List[List[Any]] = []
    for _, row in tail.iterrows():
        dt = str(row["date"]) if "date" in cols and pd.notna(row["date"]) else None
        op = _safe_float(row["open_price"]) if "open_price" in cols else None
        hi = _safe_float(row["high_price"]) if "high_price" in cols else None
        lo = _safe_float(row["low_price"]) if "low_price" in cols else None
        cl = _safe_float(row["close_price"]) if "close_price" in cols else None
        vo = _safe_float(row["volume"]) if "volume" in cols else None
        compact.append([dt, op, hi, lo, cl, vo])
    return compact if compact else None


def build_d0_shadow_metadata_record(
    *,
    signal_id: Optional[int],
    ticker: str,
    name: str,
    asset_type: str,
    signal_date: str,
    engine_version: str,
    git_sha: Optional[str],
    d0_evaluated_at: str,
    data_collected_at: Optional[str],
    price_data_as_of: Optional[str],
    flow_data_as_of: Optional[str],
    tradability_fetched_at: Optional[str],
    df: Optional[pd.DataFrame],
    flow_res: Dict[str, Any],
    tech_res: Dict[str, Any],
    legacy_decision_res: Dict[str, Any],
    p1_res: Dict[str, Any],
    p2_res: Dict[str, Any],
    v2_res: Dict[str, Any],
    return_rate: Optional[float] = None,
    has_position: Optional[bool] = None,
    provenance_type: str = PROVENANCE_CONTEMPORANEOUS,
) -> Dict[str, Any]:
    """
    신규 D0 Shadow 메타데이터 레코드 조립 (순수 읽기 전용, 입력 무변형).
    - 결측값은 절대 0/50/NORMAL/DCA/TRADABLE로 대체하지 않고 None 유지.
    - 미래 수익률 컬럼을 포함하지 않음.
    """
    asset_upper = str(asset_type or "STOCK").upper()
    is_etf = asset_upper == "ETF"

    risk = tech_res.get("risk_analysis") or {}
    trend = tech_res.get("trend_analysis") or {}
    rs = tech_res.get("relative_strength_analysis") or {}
    vol = tech_res.get("volume_analysis") or {}
    p1_diag = p1_res.get("diagnostics") or {}
    boll = p1_diag.get("bollinger") or {}
    tf = legacy_decision_res.get("trend_filter") or {}

    tv2 = v2_res.get("tradability_v2") or {}
    stock_v2 = v2_res.get("stock_policy_c_v2")
    etf_v2 = v2_res.get("etf_policy_bc_v2")

    # 옵션 A: 메모리 df만 읽기 전용 슬라이싱 (미확보 시 None)
    ohlc_20d = extract_compact_20d_ohlc_option_a(df)

    # 사유 코드 취합 (중복 제거 순서 유지)
    reason_codes: List[str] = []
    reason_codes.extend(p2_res.get("reason_codes") or [])
    reason_codes.extend(tv2.get("safety_flags") or [])
    if stock_v2:
        reason_codes.extend(stock_v2.get("guard_reason_codes") or [])
    reason_codes = list(dict.fromkeys(reason_codes))

    # 평가 상태 판정
    if tv2.get("v2_execution_status") == "EXECUTION_BLOCKED":
        eval_status = "EXECUTION_BLOCKED"
    elif tv2.get("v2_execution_status") == "DATA_INVALID":
        eval_status = "DATA_INVALID"
    elif is_etf and etf_v2 and etf_v2.get("rule_applicability") == "NOT_APPLICABLE":
        eval_status = "NOT_APPLICABLE"
    elif stock_v2 and stock_v2.get("data_completeness") == "DATA_INSUFFICIENT":
        eval_status = "DATA_INSUFFICIENT"
    elif stock_v2 and stock_v2.get("data_completeness") == "PARTIAL_MISSING":
        eval_status = "PARTIAL_MISSING"
    elif is_etf and etf_v2 and etf_v2.get("missing_metrics"):
        eval_status = "PARTIAL_MISSING"
    else:
        eval_status = "EVALUATED"

    # 재현 범위 판정 (20일 OHLC는 단기 보조 재현 자료, 장기 지표는 D0 저장 근거 보존)
    has_core_derived = (
        tech_res.get("ma20") is not None
        and trend.get("trend_state") is not None
        and risk.get("drawdown_from_high_pct") is not None
    )
    if eval_status == "DATA_INSUFFICIENT" or not has_core_derived:
        repro_level = REPRO_NOT_REPRODUCIBLE
    elif ohlc_20d is not None and len(ohlc_20d) >= 20:
        repro_level = REPRO_FULL_SHORT_WINDOW
    else:
        repro_level = REPRO_PARTIAL_DERIVED_ONLY

    # 시점 무결성 구분 및 독립 실시간 성과 집계 가능 여부
    prov = str(provenance_type or PROVENANCE_DATA_INSUFFICIENT).upper()
    if eval_status == "DATA_INSUFFICIENT":
        prov = PROVENANCE_DATA_INSUFFICIENT
    independent_live_eligible = 1 if (prov == PROVENANCE_CONTEMPORANEOUS and eval_status != "DATA_INSUFFICIENT") else 0

    indicators_evidence: Dict[str, Any] = {
        "reproducibility_note": (
            "MA60/MA120 등 장기지표는 D0 당시 계산값을 그대로 보존. "
            "20일 OHLC는 MA20/BB20/연속반등일수 등 단기 보조 재현 자료임."
        ),
        "ohlc_policy": OHLC_COLLECTION_POLICY,
        "momentum": {
            "rsi": _safe_float(tech_res.get("rsi")),
            "rmi": _safe_float(tech_res.get("rmi")),
            "mfi": _safe_float(tech_res.get("mfi")),
        },
        "moving_averages": {
            "ma20": _safe_float(tech_res.get("ma20")),
            "ma60": _safe_float(tech_res.get("ma60")),
            "ma120": _safe_float(tech_res.get("ma120")),
            "trend_state": trend.get("trend_state"),
        },
        "bollinger": {
            "percent_b": _safe_float(boll.get("percent_b")),
            "bandwidth": _safe_float(boll.get("bandwidth")),
            "bandwidth_change_pct": _safe_float(boll.get("bandwidth_change_pct")),
            "bandwidth_expanding": boll.get("bandwidth_expanding"),
            "state": boll.get("state"),
        },
        "risk": {
            "atr_pct": _safe_float(risk.get("atr_pct")),
            "risk_state": risk.get("risk_state"),
            "drawdown_from_high_pct": _safe_float(risk.get("drawdown_from_high_pct")),
        },
        "volume": {
            "volume_ratio": _safe_float(vol.get("volume_ratio")),
            "volume_state": vol.get("volume_state"),
            "trading_value": _safe_float(vol.get("trading_value")),
        },
        "relative_strength": {
            "available": rs.get("available"),
            "rs_20d": _safe_float(rs.get("rs_20d")),
            "rs_state": rs.get("rs_state"),
            "benchmark": rs.get("benchmark"),
        },
        "flow": {
            "fcs_score": _safe_float(flow_res.get("fcs_score")),
            "ffcs_score": _safe_float(flow_res.get("ffcs_score")),
            "concurrency_code": (flow_res.get("concurrency") or {}).get("code"),
            "institution_direction": flow_res.get("institution_direction"),
        },
        "v2_specific": {
            "consecutive_up_days": (stock_v2.get("preconditions") or {}).get("consecutive_up_days") if stock_v2 else None,
            "rebound_classification": stock_v2.get("rebound_classification") if stock_v2 else None,
            "counter_signals": list(stock_v2.get("counter_signals") or []) if stock_v2 else None,
            "missing_counter_signals": list(stock_v2.get("missing_counter_signals") or []) if stock_v2 else None,
        },
    }

    tradability_detail: Dict[str, Any] = {
        "raw_tradability_status": tv2.get("raw_tradability_status"),
        "v2_tradability_status": tv2.get("v2_tradability_status"),
        "v2_execution_status": tv2.get("v2_execution_status"),
        "execution_allowed": tv2.get("execution_allowed"),
        "data_anomaly": tv2.get("data_anomaly"),
        "data_age_sec": _safe_float(tv2.get("data_age_sec")),
        "cache_age_sec": _safe_float(tv2.get("cache_age_sec")),
        "cache_ttl_sec": _safe_float(tv2.get("cache_ttl_sec")),
        "is_data_stale": tv2.get("is_data_stale"),
        "is_cache_expired": tv2.get("is_cache_expired"),
        "safety_flags": list(tv2.get("safety_flags") or []),
    }

    legacy_ref: Dict[str, Any] = {
        "source_of_truth": "forward_test_signals",
        "name": name,
        "buy_score": _safe_float(legacy_decision_res.get("buy_score")),
        "sell_score": _safe_float(legacy_decision_res.get("sell_score")),
        "watering_score": _safe_float(legacy_decision_res.get("watering_score")),
        "original_decision": legacy_decision_res.get("original_decision"),
    }

    return {
        "signal_id": signal_id,
        "ticker": str(ticker or "").strip().upper(),
        "asset_type": asset_upper,
        "signal_date": str(signal_date or "").strip(),
        "engine_version": str(engine_version or "").strip(),
        "git_sha": str(git_sha).strip() if git_sha else None,
        "schema_version": SHADOW_METADATA_SCHEMA_VERSION,
        "provenance_type": prov,
        "independent_live_eligible": independent_live_eligible,
        "reproducibility_level": repro_level,
        "d0_evaluated_at": str(d0_evaluated_at or "").strip(),
        "data_collected_at": data_collected_at,
        "price_data_as_of": price_data_as_of,
        "flow_data_as_of": flow_data_as_of,
        "tradability_fetched_at": tradability_fetched_at,
        "legacy_action": legacy_decision_res.get("decision"),
        "trend_filter_status": tf.get("status"),
        "return_rate": _safe_float(return_rate),
        "has_position": (1 if has_position else 0) if has_position is not None else None,
        "shadow_p1_action": p1_res.get("shadow_action"),
        "shadow_p2_action": p2_res.get("shadow_action"),
        "shadow_v2_stock_action": stock_v2.get("v2_action") if stock_v2 else None,
        "shadow_v2_etf_policy_b": (etf_v2.get("policy_b_low_vol_relaxed") or {}).get("candidate_action") if etf_v2 else None,
        "shadow_v2_etf_policy_c": (etf_v2.get("policy_c_conservative_tactical") or {}).get("candidate_action") if etf_v2 else None,
        "risk_level": p2_res.get("risk_grade"),
        "rule_applicability": (etf_v2.get("rule_applicability") if etf_v2 else p2_res.get("rule_applicability")),
        "evaluation_status": eval_status,
        "etf_category": (etf_v2.get("etf_category") if etf_v2 else "STOCK"),
        "investment_purpose": (etf_v2.get("investment_purpose") if etf_v2 else "UNKNOWN"),
        "purpose_inferred": 1 if (etf_v2 and etf_v2.get("purpose_inferred")) else 0,
        "tradability_status": tv2.get("v2_tradability_status"),
        "execution_feasibility": tv2.get("v2_execution_status"),
        "tradability_status_source": tv2.get("status_source"),
        "tradability_status_as_of": tv2.get("status_as_of"),
        "tradability_cache_used": (1 if tv2.get("cache_used") else 0) if tv2.get("cache_used") is not None else None,
        "tradability_is_stale": (
            1 if (tv2.get("is_data_stale") or tv2.get("is_cache_expired")) else 0
        ) if (tv2.get("is_data_stale") is not None or tv2.get("is_cache_expired") is not None) else None,
        "reason_codes": reason_codes,
        "indicators_evidence": indicators_evidence,
        "tradability_detail": tradability_detail,
        "ohlc_20d_compact": ohlc_20d,
        "legacy_ref": legacy_ref,
    }


def validate_d0_shadow_metadata_record(record: Dict[str, Any]) -> Dict[str, Any]:
    """
    D0 Shadow 메타데이터 유효성 및 Look-ahead Bias 방지 검증.
    반환: {"valid": bool, "error_code": Optional[str], "errors": List[str]}
    """
    errors: List[str] = []
    if not isinstance(record, dict):
        return {"valid": False, "error_code": "INVALID_RECORD_TYPE", "errors": ["record must be dict"]}

    # 1. 미래 수익률 키 혼입 금지
    leaked_future = [k for k in FORBIDDEN_FUTURE_KEYS if k in record]
    if leaked_future:
        return {
            "valid": False,
            "error_code": "REJECTED_LOOKAHEAD_VIOLATION",
            "errors": [f"미래 성과 컬럼 혼입 금지: {', '.join(leaked_future)}"],
        }

    # 2. 필수 필드 확인
    sig_id = record.get("signal_id")
    if sig_id is None or not isinstance(sig_id, int) or isinstance(sig_id, bool) or sig_id <= 0:
        errors.append("signal_id must be positive int")

    for req_str in ("ticker", "signal_date", "engine_version", "d0_evaluated_at", "legacy_action", "evaluation_status"):
        val = record.get(req_str)
        if not val or not isinstance(val, str) or not val.strip():
            errors.append(f"missing required field: {req_str}")

    if record.get("asset_type") not in VALID_ASSET_TYPES:
        errors.append(f"invalid asset_type: {record.get('asset_type')}")

    prov = record.get("provenance_type")
    if prov not in VALID_PROVENANCE_TYPES:
        errors.append(f"invalid provenance_type: {prov}")

    repro = record.get("reproducibility_level")
    if repro not in VALID_REPRODUCIBILITY_LEVELS:
        errors.append(f"invalid reproducibility_level: {repro}")

    if record.get("investment_purpose") not in VALID_INVESTMENT_PURPOSES:
        errors.append(f"invalid investment_purpose: {record.get('investment_purpose')}")

    # 사후 재평가(RETROSPECTIVE)나 DATA_INSUFFICIENT는 절대 독립 실시간 성과 집계 대상이 될 수 없음
    if prov in (PROVENANCE_RETROSPECTIVE, PROVENANCE_DATA_INSUFFICIENT) and record.get("independent_live_eligible") == 1:
        errors.append(f"{prov} record cannot have independent_live_eligible=1")

    if errors:
        return {"valid": False, "error_code": "VALIDATION_FAILED", "errors": errors}

    # 3. 시점 정합성 및 Look-ahead Bias 방지 검증
    sig_date = _extract_iso_date_str(record.get("signal_date"))
    eval_date = _extract_iso_date_str(record.get("d0_evaluated_at"))
    price_date = _extract_iso_date_str(record.get("price_data_as_of"))
    flow_date = _extract_iso_date_str(record.get("flow_data_as_of"))
    trad_date = _extract_iso_date_str(record.get("tradability_status_as_of"))

    if not sig_date:
        return {"valid": False, "error_code": "VALIDATION_FAILED", "errors": ["invalid signal_date format (YYYY-MM-DD required)"]}
    if not eval_date:
        return {"valid": False, "error_code": "VALIDATION_FAILED", "errors": ["invalid d0_evaluated_at format"]}

    lookahead_errors: List[str] = []
    # CONTEMPORANEOUS 주장 시, 평가일이 과거 D0 기준일보다 미래일 수 없음
    if prov == PROVENANCE_CONTEMPORANEOUS and eval_date != sig_date:
        lookahead_errors.append(
            f"CONTEMPORANEOUS 위반: d0_evaluated_at({eval_date}) != signal_date({sig_date}) — 사후 재평가는 RETROSPECTIVE로 구분해야 함"
        )
    # 가격·수급·거래가능 기준시각이 D0 기준일보다 미래일 수 없음 (과거 D0에 현재 시세/거래정지 소급 주입 차단)
    if price_date and price_date > sig_date:
        lookahead_errors.append(f"미래 시세 유입 차단: price_data_as_of({price_date}) > signal_date({sig_date})")
    if flow_date and flow_date > sig_date:
        lookahead_errors.append(f"미래 수급 유입 차단: flow_data_as_of({flow_date}) > signal_date({sig_date})")
    if trad_date and trad_date > sig_date:
        lookahead_errors.append(f"미래 거래상태/공시 유입 차단: tradability_status_as_of({trad_date}) > signal_date({sig_date})")

    # 20일 압축 OHLC 내부 날짜에도 signal_date 이후 날짜 유입 금지
    ohlc_list = record.get("ohlc_20d_compact")
    if isinstance(ohlc_list, list):
        for bar in ohlc_list:
            if isinstance(bar, (list, tuple)) and len(bar) > 0:
                bar_dt = _extract_iso_date_str(bar[0])
                if bar_dt and bar_dt > sig_date:
                    lookahead_errors.append(f"미래 OHLC 유입 차단: bar_date({bar_dt}) > signal_date({sig_date})")
                    break

    if lookahead_errors:
        return {"valid": False, "error_code": "REJECTED_LOOKAHEAD_VIOLATION", "errors": lookahead_errors}

    return {"valid": True, "error_code": None, "errors": []}


def serialize_metadata_record(record: Dict[str, Any]) -> Dict[str, Any]:
    """구조화된 레코드를 DB INSERT 파라미터용 평탄화 딕셔너리로 직렬화 (입력 무변형)."""
    out: Dict[str, Any] = {}
    for col in INSERT_COLUMNS:
        if col == "reason_codes_json":
            val = record.get("reason_codes_json")
            if val is None and "reason_codes" in record and record["reason_codes"] is not None:
                val = json.dumps(record["reason_codes"], ensure_ascii=False)
            out[col] = val
        elif col == "indicators_evidence_json":
            val = record.get("indicators_evidence_json")
            if val is None and "indicators_evidence" in record and record["indicators_evidence"] is not None:
                val = json.dumps(record["indicators_evidence"], ensure_ascii=False)
            out[col] = val
        elif col == "tradability_detail_json":
            val = record.get("tradability_detail_json")
            if val is None and "tradability_detail" in record and record["tradability_detail"] is not None:
                val = json.dumps(record["tradability_detail"], ensure_ascii=False)
            out[col] = val
        elif col == "ohlc_20d_compact_json":
            val = record.get("ohlc_20d_compact_json")
            if val is None and "ohlc_20d_compact" in record and record["ohlc_20d_compact"] is not None:
                val = json.dumps(record["ohlc_20d_compact"], ensure_ascii=False)
            out[col] = val
        elif col == "legacy_ref_json":
            val = record.get("legacy_ref_json")
            if val is None and "legacy_ref" in record and record["legacy_ref"] is not None:
                val = json.dumps(record["legacy_ref"], ensure_ascii=False)
            out[col] = val
        else:
            out[col] = record.get(col)
    return out


def deserialize_metadata_row(row_dict: Dict[str, Any]) -> Dict[str, Any]:
    """DB 조회 행을 Python 구조화 딕셔너리로 역직렬화 (결측 NULL 보존)."""
    res = dict(row_dict)
    json_map = (
        ("reason_codes_json", "reason_codes"),
        ("indicators_evidence_json", "indicators_evidence"),
        ("tradability_detail_json", "tradability_detail"),
        ("ohlc_20d_compact_json", "ohlc_20d_compact"),
        ("legacy_ref_json", "legacy_ref"),
    )
    for raw_key, parsed_key in json_map:
        raw_val = res.get(raw_key)
        if raw_val is None:
            res[parsed_key] = None
        elif isinstance(raw_val, str):
            try:
                res[parsed_key] = json.loads(raw_val)
            except json.JSONDecodeError:
                res[parsed_key] = None
                res[f"{parsed_key}_parse_error"] = True
        else:
            res[parsed_key] = raw_val
    return res


def check_shadow_table_exists(conn: Any, db_type: str = "SQLITE") -> bool:
    """신규 테이블 부재 환경에서 기존 앱에 예외를 전파하지 않기 위한 존재 여부 확인."""
    try:
        cur = conn.cursor()
        if str(db_type).upper() == "POSTGRESQL":
            cur.execute(
                "SELECT 1 FROM information_schema.tables WHERE table_name = %s LIMIT 1",
                (SHADOW_METADATA_TABLE_NAME,),
            )
        else:
            cur.execute(
                "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1",
                (SHADOW_METADATA_TABLE_NAME,),
            )
        return cur.fetchone() is not None
    except Exception:
        return False


def resolve_signal_id_for_d0(
    conn: Any,
    db_type: str,
    ticker: str,
    signal_date: str,
    legacy_save_ok: bool,
    expected_price: Optional[float] = None,
    expected_decision: Optional[str] = None,
) -> Dict[str, Any]:
    """
    기존 record_signal_snapshot()의 bool 반환형과 API 응답을 변경하지 않고
    안전하게 D0 부모 signal_id를 검증·조회하는 연결 로직.

    4대 케이스 처리:
    1. legacy_save_ok=False -> SKIPPED_LEGACY_SAVE_FAILED (저장 건너뜀)
    2. 부모 행 미발견 -> SKIPPED_SIGNAL_ID_NOT_FOUND (저장 건너뜀)
    3. 기존 동일 (ticker, signal_date) 행과 가격/판단 불일치 (당일 재요청·INSERT 무시 상황) ->
       SKIPPED_EXISTING_D0_MISMATCH (기존 D0에 후속 장중 시세 혼입 방지)
    4. 정상 일치 -> RESOLVED (signal_id 반환)
    """
    if not legacy_save_ok:
        return {
            "status": "SKIPPED_LEGACY_SAVE_FAILED",
            "signal_id": None,
            "reason": "Legacy record_signal_snapshot() 실패(False) — Shadow 메타데이터 저장 건너뜀",
        }

    clean_ticker = str(ticker or "").strip().upper()
    clean_date = _extract_iso_date_str(signal_date)
    if not clean_ticker or not clean_date:
        return {
            "status": "SKIPPED_INVALID_LOOKUP_KEY",
            "signal_id": None,
            "reason": "ticker 또는 signal_date 누락/형식 오류",
        }

    ph = "%s" if str(db_type).upper() == "POSTGRESQL" else "?"
    try:
        cur = conn.cursor()
        cur.execute(
            f"SELECT id, ticker, signal_date, price, final_decision "
            f"FROM forward_test_signals WHERE ticker = {ph} AND signal_date = {ph} LIMIT 2",
            (clean_ticker, clean_date),
        )
        rows = cur.fetchall()
        if not rows:
            return {
                "status": "SKIPPED_SIGNAL_ID_NOT_FOUND",
                "signal_id": None,
                "reason": f"forward_test_signals에서 ({clean_ticker}, {clean_date}) 미발견",
            }
        if len(rows) > 1:
            return {
                "status": "SKIPPED_AMBIGUOUS_SIGNAL_ID",
                "signal_id": None,
                "reason": f"중복 부모 행 발견({len(rows)}건) — 모호한 연결 차단",
            }

        row = rows[0]
        row_id = int(row["id"] if isinstance(row, dict) or hasattr(row, "keys") else row[0])
        row_price = _safe_float(row["price"] if isinstance(row, dict) or hasattr(row, "keys") else row[3])
        row_dec = str(row["final_decision"] if isinstance(row, dict) or hasattr(row, "keys") else row[4])

        # 기존 동일 날짜 행이 이미 존재해 INSERT가 무시되었고, 현재 요청의 가격/판단과 다른 경우 오염 방지
        if expected_decision is not None and row_dec != str(expected_decision):
            return {
                "status": "SKIPPED_EXISTING_D0_MISMATCH",
                "signal_id": row_id,
                "reason": f"기존 D0 판단({row_dec})과 현재 요청({expected_decision}) 불일치 — 기존 D0 오염 방지",
            }
        if expected_price is not None and row_price is not None and abs(row_price - float(expected_price)) > 1e-6:
            return {
                "status": "SKIPPED_EXISTING_D0_MISMATCH",
                "signal_id": row_id,
                "reason": f"기존 D0 기준가({row_price})와 현재 요청({expected_price}) 불일치 — 기존 D0 오염 방지",
            }

        return {
            "status": "RESOLVED",
            "signal_id": row_id,
            "reason": "부모 forward_test_signals(id) 일치 검증 완료",
        }
    except Exception as e:
        return {
            "status": "SKIPPED_LOOKUP_ERROR",
            "signal_id": None,
            "reason": f"signal_id 조회 중 오류({type(e).__name__}): {e}",
        }


def build_insert_sql(db_type: str = "SQLITE") -> str:
    """SQLite / PostgreSQL 파라미터 바인딩 INSERT SQL 생성."""
    cols_sql = ", ".join(INSERT_COLUMNS)
    if str(db_type).upper() == "POSTGRESQL":
        ph_sql = ", ".join(["%s"] * len(INSERT_COLUMNS))
        return (
            f"INSERT INTO {SHADOW_METADATA_TABLE_NAME} ({cols_sql}) "
            f"VALUES ({ph_sql}) ON CONFLICT (signal_id, engine_version) DO NOTHING"
        )
    ph_sql = ", ".join(["?"] * len(INSERT_COLUMNS))
    return f"INSERT OR IGNORE INTO {SHADOW_METADATA_TABLE_NAME} ({cols_sql}) VALUES ({ph_sql})"


def save_d0_shadow_metadata(
    conn: Any,
    db_type: str,
    record: Dict[str, Any],
    *,
    enabled_override: Optional[bool] = None,
) -> Dict[str, Any]:
    """
    격리된 트랜잭션에서 D0 Shadow 메타데이터 저장 (Fail-safe, 예외 미전파).

    주의:
    - 기본 Feature Flag(ENABLE_FORWARD_TEST_SHADOW_METADATA=False)가 OFF이면 즉시 차단 반환.
      (테스트 환경에서만 enabled_override=True를 명시 주입해 격리 DB 테스트 가능)
    - 향후 실사용 연동 시 반드시 Legacy record_signal_snapshot() 커밋 완료 후
      별도 커넥션/트랜잭션에서 호출해야 한다.
    """
    is_enabled = ENABLE_FORWARD_TEST_SHADOW_METADATA if enabled_override is None else bool(enabled_override)
    if not is_enabled:
        return {
            "saved": False,
            "status": "DISABLED_FLAG_OFF",
            "signal_id": record.get("signal_id") if isinstance(record, dict) else None,
            "errors": ["ENABLE_FORWARD_TEST_SHADOW_METADATA is False (OFF)"],
        }

    # 1. 유효성 및 Look-ahead 검증
    val_res = validate_d0_shadow_metadata_record(record)
    if not val_res["valid"]:
        return {
            "saved": False,
            "status": val_res["error_code"],
            "signal_id": record.get("signal_id") if isinstance(record, dict) else None,
            "errors": val_res["errors"],
        }

    # 2. 테이블 존재 여부 확인 (미생성 환경에서 기존 앱 영향 0)
    if not check_shadow_table_exists(conn, db_type):
        return {
            "saved": False,
            "status": "TABLE_NOT_FOUND",
            "signal_id": record.get("signal_id"),
            "errors": [f"{SHADOW_METADATA_TABLE_NAME} 테이블 미존재 — 자동 생성 금지 정책에 따라 저장 건너뜀"],
        }

    # 3. 부모 signal_id 존재 여부 확인 (FK 활성화/비활성화 양쪽 모두 안전 보장)
    ph = "%s" if str(db_type).upper() == "POSTGRESQL" else "?"
    try:
        cur = conn.cursor()
        cur.execute(
            f"SELECT id, ticker, signal_date FROM forward_test_signals WHERE id = {ph} LIMIT 1",
            (record["signal_id"],),
        )
        parent = cur.fetchone()
        if parent is None:
            return {
                "saved": False,
                "status": "SIGNAL_ID_NOT_FOUND",
                "signal_id": record["signal_id"],
                "errors": [f"부모 forward_test_signals.id={record['signal_id']} 미존재"],
            }
        p_ticker = str(parent["ticker"] if isinstance(parent, dict) or hasattr(parent, "keys") else parent[1]).upper()
        p_date = str(parent["signal_date"] if isinstance(parent, dict) or hasattr(parent, "keys") else parent[2])
        if p_ticker != record["ticker"] or _extract_iso_date_str(p_date) != _extract_iso_date_str(record["signal_date"]):
            return {
                "saved": False,
                "status": "SIGNAL_ID_KEY_MISMATCH",
                "signal_id": record["signal_id"],
                "errors": [f"부모 키({p_ticker},{p_date})와 레코드({record['ticker']},{record['signal_date']}) 불일치"],
            }

        # 4. 직렬화 및 파라미터 바인딩 INSERT (동일 signal_id + engine_version 중복 무시)
        flat = serialize_metadata_record(record)
        sql = build_insert_sql(db_type)
        params = tuple(flat[c] for c in INSERT_COLUMNS)
        cur.execute(sql, params)
        inserted = (cur.rowcount is not None and cur.rowcount > 0)
        conn.commit()
        return {
            "saved": inserted,
            "status": "SAVED" if inserted else "DUPLICATE_IGNORED",
            "signal_id": record["signal_id"],
            "engine_version": record["engine_version"],
            "errors": [],
        }
    except Exception as e:
        try:
            conn.rollback()
        except Exception:
            pass
        logger.warning(f"[ForwardTestShadowMeta] save failed safely (isolated): {type(e).__name__}: {e}")
        return {
            "saved": False,
            "status": "DB_ERROR",
            "signal_id": record.get("signal_id"),
            "errors": [f"{type(e).__name__}: {e}"],
        }


def fetch_d0_shadow_metadata_by_signal_id(
    conn: Any,
    db_type: str,
    signal_id: int,
    engine_version: Optional[str] = None,
) -> List[Dict[str, Any]]:
    """signal_id 기준 Shadow 메타데이터 읽기 전용 조회 및 역직렬화."""
    if not check_shadow_table_exists(conn, db_type):
        return []
    ph = "%s" if str(db_type).upper() == "POSTGRESQL" else "?"
    cur = conn.cursor()
    if engine_version is not None:
        cur.execute(
            f"SELECT * FROM {SHADOW_METADATA_TABLE_NAME} WHERE signal_id = {ph} AND engine_version = {ph} ORDER BY id",
            (signal_id, engine_version),
        )
    else:
        cur.execute(
            f"SELECT * FROM {SHADOW_METADATA_TABLE_NAME} WHERE signal_id = {ph} ORDER BY id",
            (signal_id,),
        )
    rows = cur.fetchall()
    col_names = [d[0] for d in cur.description] if cur.description else []
    results: List[Dict[str, Any]] = []
    for r in rows:
        row_d = dict(r) if isinstance(r, dict) or hasattr(r, "keys") else dict(zip(col_names, r))
        results.append(deserialize_metadata_row(row_d))
    return results


def validate_migration_sql_static() -> Dict[str, Any]:
    """
    PostgreSQL 실제 서버에 접속하지 않고 SQLite/PostgreSQL DDL 및 INSERT SQL을 정적 검증.
    """
    issues: List[str] = []

    for label, ddl in (("SQLITE", SQLITE_CREATE_TABLE_DDL), ("POSTGRESQL", POSTGRESQL_CREATE_TABLE_DDL)):
        u = ddl.upper()
        if "CREATE TABLE IF NOT EXISTS FORWARD_TEST_SHADOW_METADATA" not in u:
            issues.append(f"{label}: missing idempotent CREATE TABLE IF NOT EXISTS")
        if "UNIQUE(SIGNAL_ID, ENGINE_VERSION)" not in u:
            issues.append(f"{label}: missing UNIQUE(signal_id, engine_version)")
        if "REFERENCES FORWARD_TEST_SIGNALS(ID)" not in u:
            issues.append(f"{label}: missing FK reference to forward_test_signals(id)")
        if any(bad in u for bad in ("DROP TABLE", "TRUNCATE", "ALTER TABLE FORWARD_TEST_SIGNALS", "DELETE FROM")):
            issues.append(f"{label}: destructive or legacy-altering DDL detected")
        if ddl.count("(") != ddl.count(")"):
            issues.append(f"{label}: unbalanced parentheses")
        for col in INSERT_COLUMNS:
            if not re.search(rf"\b{re.escape(col)}\b", ddl):
                issues.append(f"{label}: DDL missing column '{col}'")

    # SQLite / PostgreSQL 파라미터 바인딩 개수 일치 확인
    sql_lite = build_insert_sql("SQLITE")
    sql_pg = build_insert_sql("POSTGRESQL")
    if sql_lite.count("?") != len(INSERT_COLUMNS):
        issues.append(f"SQLITE INSERT placeholder count mismatch: {sql_lite.count('?')} != {len(INSERT_COLUMNS)}")
    if sql_pg.count("%s") != len(INSERT_COLUMNS):
        issues.append(f"POSTGRESQL INSERT placeholder count mismatch: {sql_pg.count('%s')} != {len(INSERT_COLUMNS)}")
    if "ON CONFLICT (signal_id, engine_version) DO NOTHING" not in sql_pg:
        issues.append("POSTGRESQL INSERT missing ON CONFLICT DO NOTHING")
    if "INSERT OR IGNORE" not in sql_lite:
        issues.append("SQLITE INSERT missing INSERT OR IGNORE")

    return {
        "valid": len(issues) == 0,
        "column_count": len(INSERT_COLUMNS),
        "sqlite_index_count": len(SQLITE_CREATE_INDEXES_DDL),
        "postgresql_index_count": len(POSTGRESQL_CREATE_INDEXES_DDL),
        "issues": issues,
    }


def capture_d0_shadow_metadata_after_legacy_commit(
    *,
    ticker: str,
    name: str,
    asset_type: str,
    signal_date: str,
    price: float,
    analysis_data: Dict[str, Any],
    legacy_save_ok: bool,
    df: Optional[pd.DataFrame] = None,
    return_rate: Optional[float] = None,
    has_position: Optional[bool] = None,
    engine_version: str = DEFAULT_SHADOW_ENGINE_VERSION,
    git_sha: str = DEFAULT_SHADOW_GIT_SHA,
    allow_live_tradability_fetch: bool = False,
    conn_factory: Optional[Callable[[], Tuple[Any, str]]] = None,
    enabled_override: Optional[bool] = None,
) -> Dict[str, Any]:
    """
    Legacy record_signal_snapshot() 커밋 완료 직후 별도 트랜잭션/커넥션에서 실행되는
    장애 분리 D0 Shadow 메타데이터 후행 기록 오케스트레이터 (Fail-safe, 예외 미전파).

    원칙:
    - Feature Flag OFF 시 DB 연결·Shadow 연산 없이 즉시 DISABLED_FLAG_OFF 반환.
    - 신규 테이블이 없는 환경(예: 미마이그레이션 Supabase)에서도 TABLE_NOT_FOUND로 무해 스킵.
    - 옵션 A OHLC 정책: 별도 외부 시세 재조회 금지, 호출부에서 전달된 메모리 df만 읽기 전용 사용.
    - 입력 객체(analysis_data, df)를 절대 변형하지 않음.
    - 어떤 예외가 발생해도 호출부(record_signal_snapshot)로 예외를 전파하지 않음.
    """
    is_enabled = is_shadow_metadata_capture_enabled() if enabled_override is None else bool(enabled_override)
    if not is_enabled:
        return {"saved": False, "status": "DISABLED_FLAG_OFF", "signal_id": None, "errors": []}

    if not legacy_save_ok:
        return {"saved": False, "status": "SKIPPED_LEGACY_SAVE_FAILED", "signal_id": None, "errors": []}

    conn = None
    try:
        # 1. 독립 DB 커넥션/트랜잭션 확보 (Legacy 커넥션과 완전 분리)
        if conn_factory is not None:
            conn, db_type = conn_factory()
        else:
            from backend.engine.forward_test_engine import get_connection
            conn, db_type = get_connection()

        if str(db_type).upper() == "SQLITE":
            try:
                conn.execute("PRAGMA foreign_keys = ON")
            except Exception:
                pass

        # 2. 테이블 존재 여부 선확인 (운영 Supabase 등 미생성 환경 보호)
        if not check_shadow_table_exists(conn, db_type):
            return {
                "saved": False,
                "status": "TABLE_NOT_FOUND",
                "signal_id": None,
                "errors": [f"{SHADOW_METADATA_TABLE_NAME} table does not exist"],
            }

        # 3. 입력 읽기 전용 추출 (변형 금지)
        a_data = analysis_data if isinstance(analysis_data, dict) else {}
        dec = a_data.get("decision") if isinstance(a_data.get("decision"), dict) else {}
        flow = a_data.get("flow_analysis") if isinstance(a_data.get("flow_analysis"), dict) else {}
        tech = a_data.get("technical_analysis") if isinstance(a_data.get("technical_analysis"), dict) else {}
        timing = a_data.get("timing_analysis") if isinstance(a_data.get("timing_analysis"), dict) else None
        meta = a_data.get("metadata") if isinstance(a_data.get("metadata"), dict) else {}

        final_dec = str(dec.get("decision") or "HOLD")
        eff_df = df if df is not None else (a_data.get("_df") if isinstance(a_data.get("_df"), pd.DataFrame) else None)
        eff_ret = return_rate if return_rate is not None else _safe_float(a_data.get("return_rate"))
        eff_pos = has_position if has_position is not None else a_data.get("has_position")
        if eff_pos is not None:
            eff_pos = bool(eff_pos)

        # 4. 부모 signal_id 안전 검증 (기존 당일 신호와 가격/판단 불일치 시 오염 차단)
        res_id = resolve_signal_id_for_d0(
            conn=conn,
            db_type=db_type,
            ticker=ticker,
            signal_date=signal_date,
            legacy_save_ok=True,
            expected_price=float(price),
            expected_decision=final_dec,
        )
        if res_id["status"] != "RESOLVED" or not res_id.get("signal_id"):
            return {
                "saved": False,
                "status": res_id["status"],
                "signal_id": res_id.get("signal_id"),
                "errors": [res_id.get("reason", "signal_id unresolved")],
            }
        signal_id = int(res_id["signal_id"])

        # 5. P1 / P2 / V2 Shadow 독립 평가 (읽기 전용, 실사용 Action 무변경)
        from backend.engine.decision_shadow_p1_engine import evaluate_p1_shadow_decision
        from backend.engine.decision_shadow_p2_engine import evaluate_p2_shadow_decision
        from backend.engine.decision_shadow_p2_policy_v2 import (
            PURPOSE_UNKNOWN,
            evaluate_p2_shadow_policy_v2,
        )

        # latest_close 보강 복사본 (원본 tech 무수정)
        tech_eval = dict(tech)
        if tech_eval.get("latest_close") is None and price and float(price) > 0:
            tech_eval["latest_close"] = float(price)

        now_dt = datetime.now()
        now_iso = now_dt.strftime("%Y-%m-%d %H:%M:%S")
        # 평가 시각은 D0 기준일 기준(당일 기록 시 today==signal_date)
        eval_ts = now_iso if _extract_iso_date_str(now_iso) == _extract_iso_date_str(signal_date) else f"{signal_date} 15:30:00"
        data_as_of = a_data.get("data_as_of") or meta.get("updated_at") or flow.get("last_updated")
        price_as_of = _extract_iso_date_str(str(data_as_of)) if data_as_of else signal_date
        flow_as_of = price_as_of

        t_info = a_data.get("tradability_info") if isinstance(a_data.get("tradability_info"), dict) else None
        p1_res = evaluate_p1_shadow_decision(
            df=eff_df,
            flow_res=flow,
            tech_res=tech_eval,
            timing_res=timing,
            legacy_decision_res=dec,
            return_rate=eff_ret,
            has_position=bool(eff_pos) if eff_pos is not None else False,
        )
        p2_res = evaluate_p2_shadow_decision(
            ticker=ticker,
            name=name,
            df=eff_df,
            flow_res=flow,
            tech_res=tech_eval,
            timing_res=timing,
            legacy_decision_res=dec,
            asset_type=asset_type or "STOCK",
            return_rate=eff_ret,
            has_position=bool(eff_pos) if eff_pos is not None else False,
            p1_shadow_res=p1_res,
            tradability_info=t_info,
            allow_live_tradability_fetch=allow_live_tradability_fetch,
        )
        v2_res = evaluate_p2_shadow_policy_v2(
            ticker=ticker,
            name=name,
            df=eff_df,
            flow_res=flow,
            tech_res=tech_eval,
            timing_res=timing,
            legacy_decision_res=dec,
            asset_type=asset_type or "STOCK",
            return_rate=eff_ret,
            has_position=bool(eff_pos) if eff_pos is not None else False,
            p1_shadow_res=p1_res,
            p2_shadow_res=p2_res,
            tradability_info=t_info,
            investment_purpose=PURPOSE_UNKNOWN,
            reference_time=now_dt,
            allow_live_tradability_fetch=False,
        )

        # 6. D0 레코드 조립 및 독립 트랜잭션 저장
        record = build_d0_shadow_metadata_record(
            signal_id=signal_id,
            ticker=ticker,
            name=name,
            asset_type=asset_type or "STOCK",
            signal_date=signal_date,
            engine_version=engine_version,
            git_sha=git_sha,
            d0_evaluated_at=eval_ts,
            data_collected_at=str(data_as_of) if data_as_of else now_iso,
            price_data_as_of=price_as_of,
            flow_data_as_of=flow_as_of,
            tradability_fetched_at=now_iso if (t_info is not None or allow_live_tradability_fetch) else None,
            df=eff_df,
            flow_res=flow,
            tech_res=tech_eval,
            legacy_decision_res=dec,
            p1_res=p1_res,
            p2_res=p2_res,
            v2_res=v2_res,
            return_rate=eff_ret,
            has_position=eff_pos,
            provenance_type=PROVENANCE_CONTEMPORANEOUS,
        )
        return save_d0_shadow_metadata(conn, db_type, record, enabled_override=True)
    except Exception as e:
        logger.warning(f"[ForwardTestShadowMeta] post-commit capture failed safely for {ticker}: {type(e).__name__}: {e}")
        return {
            "saved": False,
            "status": "CAPTURE_EXCEPTION_ISOLATED",
            "signal_id": None,
            "errors": [f"{type(e).__name__}: {e}"],
        }
    finally:
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass

