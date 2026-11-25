"""
STEP 2 (P1) — 독립 Shadow 위험 통제 판단 엔진 (READ-ONLY / NON-INTRUSIVE)

설계 원칙:
- 기존 실사용 엔진(decision_engine, technical_engine, timing_engine, flow_engine,
  portfolio_engine, recommendation_analysis_engine)의 계산식/가중치/임계값/Action을
  일체 변경하지 않습니다.
- Feature Flag(ENABLE_P1_SHADOW)는 기본 False(OFF)이며, 명시적 Shadow 검증/비교
  호출에서만 동작합니다.
- 입력 데이터(df, flow_res, tech_res, timing_res, decision_res)를 제자리(in-place)에서
  수정하지 않습니다.
- 필수 데이터 결측 시 임의의 정상값을 생성하지 않고 결측 사유를 기록하며,
  결측 필드는 절대 매수 허용(예외 해제)의 근거로 사용하지 않습니다.
"""

from typing import Dict, Any, List, Optional
import pandas as pd
import numpy as np

# 기본 OFF Feature Flag — 사용자 승인 전 실사용 경로 연결 금지
ENABLE_P1_SHADOW: bool = False


def _extract_close_series(df: Optional[pd.DataFrame]) -> Optional[pd.Series]:
    if df is None or not isinstance(df, pd.DataFrame) or df.empty:
        return None
    for col in ("close_price", "Close", "종가"):
        if col in df.columns:
            s = pd.to_numeric(df[col], errors="coerce").dropna()
            return s if len(s) > 0 else None
    return None


def _compute_rsi_series_readonly(close: pd.Series, window: int = 14) -> pd.Series:
    """technical_engine.py와 동일한 SMA 기반 14일 RSI 시계열 (읽기 전용)."""
    delta = close.diff()
    gain = delta.where(delta > 0, 0.0).rolling(window=window, min_periods=1).mean()
    loss = (-delta.where(delta < 0, 0.0)).rolling(window=window, min_periods=1).mean()
    rs = gain / loss.replace(0, np.nan)
    return (100.0 - (100.0 / (1.0 + rs))).fillna(50.0)


def analyze_bollinger_shadow(
    df: Optional[pd.DataFrame],
    window: int = 20,
    num_std: float = 2.0,
) -> Dict[str, Any]:
    """
    P1-4: 기존 볼린저밴드(20일, 2.0σ) 공식을 유지하면서
    %B, 밴드폭 변화, 하단 이탈, 연속 하단 밴드워크, 이탈 후 내부 복귀, MA20 기울기를 분석합니다.
    """
    close = _extract_close_series(df)
    if close is None or len(close) < window:
        return {
            "available": False,
            "reason": "볼린저밴드 Shadow 분석을 위한 가격 데이터 부족 (최소 20일 필요)",
            "percent_b": None,
            "bandwidth": None,
            "bandwidth_change_pct": None,
            "bandwidth_expanding": None,
            "is_below_lower": None,
            "consecutive_lower_breaks": 0,
            "band_walk_down": False,
            "reentered_from_below": False,
            "ma20_slope_pct": None,
            "state": "DATA_INSUFFICIENT",
        }

    mb = close.rolling(window=window, min_periods=window).mean()
    std = close.rolling(window=window, min_periods=window).std()
    ub = mb + (num_std * std)
    lb = mb - (num_std * std)

    latest_c = float(close.iloc[-1])
    latest_mb = float(mb.iloc[-1])
    latest_ub = float(ub.iloc[-1])
    latest_lb = float(lb.iloc[-1])

    band_span = latest_ub - latest_lb
    percent_b = round((latest_c - latest_lb) / band_span, 4) if band_span > 0 else None
    bandwidth_series = ((ub - lb) / mb.replace(0, np.nan)) * 100.0
    latest_bw = float(bandwidth_series.iloc[-1]) if not pd.isna(bandwidth_series.iloc[-1]) else None

    bw_change_pct = None
    bw_expanding = None
    if latest_bw is not None and len(bandwidth_series.dropna()) >= 6:
        prev_bw = float(bandwidth_series.iloc[-6])
        if not pd.isna(prev_bw) and prev_bw > 0:
            bw_change_pct = round(((latest_bw - prev_bw) / prev_bw) * 100.0, 2)
            bw_expanding = bw_change_pct >= 10.0

    # MA20 5거래일 기울기
    ma20_slope_pct = None
    if len(mb.dropna()) >= 6:
        prev_mb = float(mb.iloc[-6])
        if not pd.isna(prev_mb) and prev_mb > 0:
            ma20_slope_pct = round(((latest_mb - prev_mb) / prev_mb) * 100.0, 2)

    is_below_lower = bool(latest_c < latest_lb) if not pd.isna(latest_lb) else None

    # 최근 연속 하단 이탈 일수 (Band Walking)
    consec_breaks = 0
    for idx in range(len(close) - 1, -1, -1):
        lb_v = lb.iloc[idx]
        if pd.isna(lb_v):
            break
        if float(close.iloc[idx]) < float(lb_v):
            consec_breaks += 1
        else:
            break
    band_walk_down = consec_breaks >= 2

    # 직전 1~3일 내 하단 이탈 후 당일 밴드 내부 복귀 + 가격 반등 여부
    reentered_from_below = False
    if len(close) >= 2 and not is_below_lower:
        prev_c = float(close.iloc[-2])
        lookback_start = max(0, len(close) - 4)
        had_recent_break = any(
            (not pd.isna(lb.iloc[i])) and (float(close.iloc[i]) < float(lb.iloc[i]))
            for i in range(lookback_start, len(close) - 1)
        )
        if had_recent_break and latest_c > prev_c:
            reentered_from_below = True

    # 위험 통제 상태 판정
    ma20_down = ma20_slope_pct is not None and ma20_slope_pct < -0.3
    if band_walk_down or (is_below_lower and (bw_expanding is True) and ma20_down):
        state = "WATERING_SUPPRESS"
    elif reentered_from_below:
        state = "REBOUND_CONFIRMED"
    elif is_below_lower:
        state = "LOWER_BREAK_WATCH"
    elif percent_b is not None and percent_b <= 0.15:
        state = "LOWER_TOUCH"
    elif percent_b is not None and percent_b >= 0.95:
        state = "UPPER_TOUCH"
    else:
        state = "NORMAL"

    return {
        "available": True,
        "percent_b": percent_b,
        "bandwidth": round(latest_bw, 2) if latest_bw is not None else None,
        "bandwidth_change_pct": bw_change_pct,
        "bandwidth_expanding": bw_expanding,
        "is_below_lower": is_below_lower,
        "consecutive_lower_breaks": consec_breaks,
        "band_walk_down": band_walk_down,
        "reentered_from_below": reentered_from_below,
        "ma20_slope_pct": ma20_slope_pct,
        "state": state,
    }


def analyze_new_low_support_shadow(
    df: Optional[pd.DataFrame],
    flow_res: Dict[str, Any],
    tech_res: Dict[str, Any],
) -> Dict[str, Any]:
    """
    P1-2: support_level = min(20일 최저종가, MA20) 근접이
    실제 지지 확인인지 하락 중인 신저가 오인인지 판별합니다.
    """
    close = _extract_close_series(df)
    dist_supp = tech_res.get("dist_to_support")
    if close is None or len(close) < 20 or dist_supp is None:
        return {
            "available": False,
            "is_falling_knife_support": False,
            "reason": "신저가 지지 판별용 가격/지지선 데이터 부족",
        }

    recent_20 = close.iloc[-20:]
    min_20 = float(recent_20.min())
    latest_c = float(close.iloc[-1])
    prev_c = float(close.iloc[-2])

    # 최근 20일 최저점 갱신/밀착(1% 이내) + 당일 반등 미확인
    is_making_new_low = (latest_c <= min_20 * 1.01) and (latest_c <= prev_c)

    # 직전 5일 저점 대비 +1.5% 이상 회복 + 전일 대비 상승
    recent_5_min = float(close.iloc[-5:].min())
    recovered_after_low = (
        recent_5_min > 0
        and ((latest_c - recent_5_min) / recent_5_min * 100.0 >= 1.5)
        and (latest_c > prev_c)
    )

    ma20 = close.rolling(20, min_periods=20).mean()
    ma20_down = False
    if len(ma20.dropna()) >= 6:
        ma20_down = float(ma20.iloc[-1]) < float(ma20.iloc[-6]) * 0.997

    ma60_slope = (tech_res.get("trend_analysis") or {}).get("ma60_slope")
    ma60_down = (ma60_slope is not None and ma60_slope < -0.1) or bool(tech_res.get("is_aligned_bearish", False))

    rsi_series = _compute_rsi_series_readonly(close, window=14)
    rsi_rebounding = len(rsi_series) >= 2 and (float(rsi_series.iloc[-1]) > float(rsi_series.iloc[-2]) + 0.5)

    conc_code = (flow_res.get("concurrency") or {}).get("code", "")
    ffcs = float(flow_res.get("ffcs_score", 50.0) or 50.0)
    f_dir = flow_res.get("foreign_direction", "")
    flow_improving = (conc_code == "BOTH_BUY") or (ffcs >= 55.0 and f_dir == "매수")

    is_falling_knife_support = bool(
        float(dist_supp) <= 4.0
        and is_making_new_low
        and (not recovered_after_low)
        and (not rsi_rebounding)
        and (not flow_improving)
        and (ma20_down or ma60_down)
    )

    return {
        "available": True,
        "is_making_new_low": is_making_new_low,
        "recovered_after_low": recovered_after_low,
        "ma20_down": ma20_down,
        "ma60_down": ma60_down,
        "rsi_rebounding": rsi_rebounding,
        "flow_improving": flow_improving,
        "is_falling_knife_support": is_falling_knife_support,
        "reason": (
            "20일 신저가 진행 중(반등·수급 개선 미확인)으로 지지선 근접 가산 오인 위험"
            if is_falling_knife_support
            else "신저가 착시 매수 위험 없음"
        ),
    }


def analyze_rsi_rebound_shadow(
    df: Optional[pd.DataFrame],
    flow_res: Dict[str, Any],
    tech_res: Dict[str, Any],
    boll_shadow: Dict[str, Any],
) -> Dict[str, Any]:
    """
    P1-3: MA60/120 역배열 하락추세에서 단순 RSI<=38과
    실제 반등 전환(RSI 상승 전환 + 가격 회복 + 수급 비악화)을 구분합니다.
    """
    rsi_val = tech_res.get("rsi")
    close = _extract_close_series(df)
    conc_code = (flow_res.get("concurrency") or {}).get("code", "")
    ffcs = float(flow_res.get("ffcs_score", 50.0) or 50.0)

    if rsi_val is None:
        return {
            "available": False,
            "rsi_turning_up": False,
            "price_recovering": False,
            "strong_both_buy": False,
            "exception_allowed": False,
            "reason": "RSI 결측으로 역배열 예외 판정 불가 (매수 허용 금지)",
        }

    # 강한 외국인·기관 동반 순매수 + 볼린저 하락 가속 아님 (진성 반등 예외 보존)
    strong_both_buy = bool(
        conc_code == "BOTH_BUY"
        and ffcs >= 55.0
        and boll_shadow.get("state") != "WATERING_SUPPRESS"
    )

    rsi_turning_up = False
    price_recovering = False
    if close is not None and len(close) >= 16:
        rsi_series = _compute_rsi_series_readonly(close, window=14)
        curr_rsi = float(rsi_series.iloc[-1])
        prev_rsi = float(rsi_series.iloc[-2])
        rsi_turning_up = (curr_rsi > prev_rsi + 1.0) or (
            len(rsi_series) >= 3 and curr_rsi > prev_rsi > float(rsi_series.iloc[-3])
        )
        price_recovering = bool(
            float(close.iloc[-1]) > float(close.iloc[-2])
            or boll_shadow.get("reentered_from_below", False)
        )

    flow_not_deteriorating = (conc_code != "BOTH_SELL") and (
        conc_code == "BOTH_BUY" or ffcs >= 50.0
    )

    rsi_rebound_exception = bool(
        float(rsi_val) <= 38.0
        and rsi_turning_up
        and price_recovering
        and flow_not_deteriorating
        and boll_shadow.get("state") != "WATERING_SUPPRESS"
    )

    exception_allowed = strong_both_buy or rsi_rebound_exception
    if strong_both_buy:
        reason = f"외국인·기관 동반 순매수 및 FFCS({ffcs:.1f}) 우위로 역배열 예외 허용"
    elif rsi_rebound_exception:
        reason = f"RSI({float(rsi_val):.1f}) 저점 반등 전환 + 가격 회복 + 수급 안정 확인으로 예외 허용"
    else:
        reason = f"RSI({float(rsi_val):.1f}) 단순 과매도/하락 진행 또는 수급·반등 미확인으로 예외 차단"

    return {
        "available": True,
        "rsi_turning_up": rsi_turning_up,
        "price_recovering": price_recovering,
        "flow_not_deteriorating": flow_not_deteriorating,
        "strong_both_buy": strong_both_buy,
        "rsi_rebound_exception": rsi_rebound_exception,
        "exception_allowed": exception_allowed,
        "reason": reason,
    }


def evaluate_p1_shadow_decision(
    df: Optional[pd.DataFrame],
    flow_res: Dict[str, Any],
    tech_res: Dict[str, Any],
    timing_res: Optional[Dict[str, Any]],
    legacy_decision_res: Dict[str, Any],
    return_rate: Optional[float] = None,
    has_position: bool = False,
) -> Dict[str, Any]:
    """
    P1-1 ~ P1-4 통합 Shadow 위험 통제 판단 함수 (Legacy 무변경, 독립 실행).

    우선순위:
    1) 보유 포지션 손실·수급 악화 / 고수익 익절 리스크 관리
    2) P1-1 매수·매도 점수 상대 우위 충돌 해결 (매도 우세 시 BUY/AVERAGE 차단)
    3) P1-4 볼린저 하단 이탈 + 밴드폭 확대/밴드워크 시 매수·물타기 억제
    4) P1-2 신저가 진행 중 지지선 근접 가산 오인 억제
    5) P1-3 MA60/120 역배열 단순 RSI 과매도 예외 차단 & 극단 변동성 하락추세 억제
    """
    legacy_action = legacy_decision_res.get("decision", "HOLD")
    buy_score = float(legacy_decision_res.get("buy_score", 0.0) or 0.0)
    sell_score = float(legacy_decision_res.get("sell_score", 0.0) or 0.0)
    watering_score = float(legacy_decision_res.get("watering_score", 50.0) or 50.0)
    watering_action = legacy_decision_res.get("watering_action", "")

    conc_code = (flow_res.get("concurrency") or {}).get("code", "")
    trend_info = tech_res.get("trend_analysis") or {}
    trend_state = trend_info.get("trend_state")
    risk_info = tech_res.get("risk_analysis") or {}
    risk_state = risk_info.get("risk_state")
    tf_info = legacy_decision_res.get("trend_filter") or {}
    is_ma_downtrend = bool(tf_info.get("active", False))

    missing_fields: List[str] = []
    if df is None or (isinstance(df, pd.DataFrame) and len(df) < 20):
        missing_fields.append("price_history_20d")
    if risk_state is None:
        missing_fields.append("risk_state_atr")
    if not trend_info.get("available", False) and trend_state is None:
        missing_fields.append("trend_analysis_125d")

    # 보조 Shadow 진단 실행 (읽기 전용)
    boll_shadow = analyze_bollinger_shadow(df)
    new_low_shadow = analyze_new_low_support_shadow(df, flow_res, tech_res)
    rsi_rebound_shadow = analyze_rsi_rebound_shadow(df, flow_res, tech_res, boll_shadow)

    shadow_action = legacy_action
    triggered_rules: List[str] = []
    reasons: List[str] = []

    is_downtrend_state = is_ma_downtrend or (trend_state in ("DOWN", "STRONG_DOWN"))
    is_high_risk = risk_state in ("HIGH", "VERY_HIGH")

    # [우선순위 1] 보유 포지션 리스크 관리
    if has_position and return_rate is not None:
        if return_rate >= 15.0 and sell_score >= 50.0:
            shadow_action = "TAKE_PROFIT"
            triggered_rules.append("P1_POSITION_TAKE_PROFIT")
            reasons.append(f"보유 수익률 {return_rate:.1f}% 및 Sell Score {sell_score:.1f}점으로 익절 우선")
        elif return_rate <= -10.0 and (
            watering_action in ("추가매수 금지", "비중축소")
            or (conc_code == "BOTH_SELL" and sell_score >= 40.0)
        ):
            shadow_action = "REDUCE"
            triggered_rules.append("P1_POSITION_LOSS_REDUCE")
            reasons.append(f"보유 손실률 {return_rate:.1f}% 및 수급/물타기 악화로 비중축소 유지")

    # [우선순위 2] P1-1 매수·매도 점수 충돌 해결 (상대 우위 비교)
    if not triggered_rules and shadow_action in ("BUY", "AVERAGE"):
        if sell_score >= buy_score + 15.0 and sell_score >= 45.0:
            triggered_rules.append("P1_1_BUY_SELL_CONFLICT")
            if has_position and return_rate is not None and return_rate >= 15.0:
                shadow_action = "TAKE_PROFIT"
                reasons.append(
                    f"매도 우세 충돌(Sell {sell_score:.1f} vs Buy {buy_score:.1f}) + 보유 수익 구간 → TAKE_PROFIT"
                )
            elif (has_position and ((return_rate is not None and return_rate < 0) or sell_score >= 70.0 or is_downtrend_state or is_high_risk)) or (
                sell_score >= 75.0 and (is_downtrend_state or is_high_risk or conc_code == "BOTH_SELL")
            ):
                shadow_action = "REDUCE"
                reasons.append(
                    f"매도 신호 현저 우세(Sell {sell_score:.1f} vs Buy {buy_score:.1f}) 및 추세/위험 고려 → REDUCE"
                )
            else:
                shadow_action = "HOLD"
                reasons.append(
                    f"매도 신호 우세(Sell {sell_score:.1f} vs Buy {buy_score:.1f})로 {legacy_action} 차단 → HOLD"
                )
        elif conc_code == "BOTH_SELL" and sell_score >= buy_score:
            triggered_rules.append("P1_1_BOTH_SELL_BLOCK")
            if has_position and return_rate is not None and return_rate <= -10.0:
                shadow_action = "REDUCE"
            else:
                shadow_action = "HOLD"
            reasons.append(
                f"외국인·기관 동반 순매도 및 Sell({sell_score:.1f})>=Buy({buy_score:.1f})로 매수 억제 → {shadow_action}"
            )

    # [우선순위 3] P1-4 볼린저밴드 하단 이탈 + 밴드폭 확대/밴드워크 물타기 억제
    if not triggered_rules and shadow_action in ("BUY", "AVERAGE"):
        if boll_shadow.get("state") == "WATERING_SUPPRESS":
            triggered_rules.append("P1_4_BOLLINGER_LOWER_SUPPRESS")
            if has_position and return_rate is not None and return_rate <= -15.0 and conc_code == "BOTH_SELL":
                shadow_action = "REDUCE"
            else:
                shadow_action = "HOLD"
            reasons.append(
                f"볼린저 하단 이탈(%B={boll_shadow.get('percent_b')}, 연속이탈={boll_shadow.get('consecutive_lower_breaks')}일, "
                f"밴드폭변화={boll_shadow.get('bandwidth_change_pct')}%) 하락 가속으로 {legacy_action} 억제 → {shadow_action}"
            )

    # [우선순위 4] P1-2 신저가 지지선 오인 방지
    if not triggered_rules and shadow_action in ("BUY", "AVERAGE"):
        if new_low_shadow.get("is_falling_knife_support", False):
            dist_supp = float(tech_res.get("dist_to_support", 10.0) or 10.0)
            support_bonus = 20.0 if dist_supp <= 3.0 else (10.0 if dist_supp <= 7.0 else 0.0)
            effective_buy = max(0.0, buy_score - support_bonus)
            if effective_buy < 40.0 or sell_score >= effective_buy:
                triggered_rules.append("P1_2_NEW_LOW_SUPPORT_GUARD")
                shadow_action = "HOLD"
                reasons.append(
                    f"20일 신저가 진행 중 지지선 착시 가산({support_bonus:.0f}점) 제외 시 실질 Buy={effective_buy:.1f}점으로 {legacy_action} 억제 → HOLD"
                )

    # [우선순위 5] P1-3 MA60/120 역배열 단순 과매도 예외 차단 & 극단 변동성 하락추세 억제
    if not triggered_rules and shadow_action in ("BUY", "AVERAGE"):
        if is_ma_downtrend and not rsi_rebound_shadow.get("exception_allowed", False):
            triggered_rules.append("P1_3_DOWNTREND_RSI_GUARD")
            shadow_action = "HOLD"
            reasons.append(f"MA60/120 역배열 하락추세: {rsi_rebound_shadow.get('reason')} → HOLD")
        elif risk_state == "VERY_HIGH" and is_downtrend_state and conc_code != "BOTH_BUY":
            triggered_rules.append("P1_EXTREME_RISK_DOWNTREND_GUARD")
            shadow_action = "HOLD"
            reasons.append(
                f"초고위험 변동성(VERY_HIGH) + 하락추세({trend_state}) + 동반매수 부재로 {legacy_action} 억제 → HOLD"
            )

    if not reasons:
        reasons.append(f"위험 억제 조건 미해당 — 기존 Legacy 판단({legacy_action}) 유지")

    return {
        "shadow_mode": True,
        "feature_flag_enabled": ENABLE_P1_SHADOW,
        "legacy_action": legacy_action,
        "shadow_action": shadow_action,
        "action_changed": shadow_action != legacy_action,
        "triggered_rules": triggered_rules,
        "reasons": reasons,
        "missing_fields": missing_fields,
        "diagnostics": {
            "bollinger": boll_shadow,
            "new_low_support": new_low_shadow,
            "rsi_rebound": rsi_rebound_shadow,
            "scores": {
                "buy_score": buy_score,
                "sell_score": sell_score,
                "watering_score": watering_score,
            },
            "context": {
                "has_position": has_position,
                "return_rate": return_rate,
                "is_ma_downtrend": is_ma_downtrend,
                "trend_state": trend_state,
                "risk_state": risk_state,
                "concurrency_code": conc_code,
            },
        },
    }


def evaluate_forward_test_d0_shadow(row: Dict[str, Any]) -> Dict[str, Any]:
    """
    Forward Test D0 스냅샷 레코드 전용 Look-ahead Bias 0% Shadow 평가.
    D0 시점에 DB에 기록된 컬럼만 사용하며, 미래 D+5/10/20 수익률은 절대 참조하지 않습니다.
    """
    buy_score = float(row.get("buy_score") or 0.0)
    sell_score = float(row.get("sell_score") or 0.0)
    watering_score = float(row.get("watering_score") or 50.0)
    ffcs = float(row.get("ffcs_score") or 50.0)
    rsi = row.get("rsi")
    conc_code = row.get("concurrency_code") or "NEUTRAL"
    is_ma_downtrend = bool(row.get("is_ma_downtrend"))
    trend_state = row.get("trend_state")
    risk_state = row.get("risk_state")
    legacy_action = row.get("final_decision") or row.get("original_decision") or "HOLD"

    if watering_score >= 60.0:
        water_action = "분할매수"
    elif watering_score >= 40.0:
        water_action = "관망"
    elif watering_score >= 25.0:
        water_action = "추가매수 금지"
    else:
        water_action = "비중축소"

    flow_res = {
        "ffcs_score": ffcs,
        "concurrency": {"code": conc_code},
    }
    tech_res = {
        "rsi": rsi,
        "trend_analysis": {"available": trend_state is not None, "trend_state": trend_state},
        "risk_analysis": {"available": risk_state is not None, "risk_state": risk_state},
    }
    legacy_decision_res = {
        "decision": legacy_action,
        "buy_score": buy_score,
        "sell_score": sell_score,
        "watering_score": watering_score,
        "watering_action": water_action,
        "trend_filter": {"active": is_ma_downtrend},
    }

    # D0 시점에는 과거 일봉 df가 별도 저장되어 있지 않으므로 결측 처리 원칙 준수 (df=None)
    # -> RSI 반등 여부 미확인 시 단순 과매도 예외는 허용하지 않고, BOTH_BUY + FFCS>=55 등 D0 확정 수급만 예외 인정
    res = evaluate_p1_shadow_decision(
        df=None,
        flow_res=flow_res,
        tech_res=tech_res,
        timing_res=None,
        legacy_decision_res=legacy_decision_res,
        return_rate=None,
        has_position=False,
    )
    return {
        "id": row.get("id"),
        "ticker": row.get("ticker"),
        "name": row.get("name"),
        "signal_date": row.get("signal_date"),
        "legacy_action": legacy_action,
        "shadow_action": res["shadow_action"],
        "action_changed": res["action_changed"],
        "triggered_rules": res["triggered_rules"],
        "reasons": res["reasons"],
        "missing_fields": res["missing_fields"],
    }


def compare_recommendation_vs_detail_shadow(
    ticker: str,
    name: str,
    df: pd.DataFrame,
    detail_zero_res: Dict[str, Any],
    detail_pos_res: Optional[Dict[str, Any]],
    rec_res: Dict[str, Any],
    return_rate: Optional[float] = None,
) -> Dict[str, Any]:
    """
    P1-5: 추천 엔진(`recommendation_analysis_engine`)과 종목 상세(`/api/decision/analyze`)의
    Action 불일치 원인을 Shadow 방식으로 분해 비교합니다. (실사용 추천 엔진 무수정)
    """
    from backend.engine.decision_engine import apply_conditional_trend_filter

    rec_action = rec_res.get("today_action", "HOLD")
    detail_zero_action = detail_zero_res.get("decision", {}).get("decision", "HOLD")
    detail_pos_action = (
        detail_pos_res.get("decision", {}).get("decision", "HOLD")
        if detail_pos_res
        else detail_zero_action
    )

    # 1) 추천 Action에 추세필터만 적용한 Shadow
    rec_tf_shadow = apply_conditional_trend_filter(
        df,
        {"decision": rec_action, "decision_desc": rec_res.get("today_action_desc", "")},
        detail_zero_res.get("flow_analysis", {}),
        detail_zero_res.get("technical_analysis", {}),
        detail_zero_res.get("timing_analysis", {}),
    )["final_decision"]

    # 2) 상세(미보유 0%)에 P1 Shadow 적용
    detail_zero_p1 = evaluate_p1_shadow_decision(
        df=df,
        flow_res=detail_zero_res.get("flow_analysis", {}),
        tech_res=detail_zero_res.get("technical_analysis", {}),
        timing_res=detail_zero_res.get("timing_analysis", {}),
        legacy_decision_res=detail_zero_res.get("decision", {}),
        return_rate=0.0,
        has_position=False,
    )

    # 3) 상세(보유 수익률)에 P1 Shadow 적용
    detail_pos_p1 = (
        evaluate_p1_shadow_decision(
            df=df,
            flow_res=detail_pos_res.get("flow_analysis", {}),
            tech_res=detail_pos_res.get("technical_analysis", {}),
            timing_res=detail_pos_res.get("timing_analysis", {}),
            legacy_decision_res=detail_pos_res.get("decision", {}),
            return_rate=return_rate,
            has_position=return_rate is not None,
        )
        if detail_pos_res
        else detail_zero_p1
    )

    diff_causes: List[str] = []
    if rec_action != rec_tf_shadow:
        diff_causes.append("추세필터 미적용 차이")
    if rec_tf_shadow != detail_zero_action:
        diff_causes.append("수급 필드 누락(concurrency/cycle/divergence) 또는 입력 시계열 차이")
    if detail_zero_action != detail_pos_action:
        diff_causes.append(f"보유 수익률({return_rate:.2f}%)에 따른 정당한 포지션 판단 차이")

    return {
        "ticker": ticker,
        "name": name,
        "rec_legacy_action": rec_action,
        "rec_plus_trend_filter_shadow": rec_tf_shadow,
        "detail_zero_legacy_action": detail_zero_action,
        "detail_zero_p1_shadow": detail_zero_p1["shadow_action"],
        "detail_pos_legacy_action": detail_pos_action,
        "detail_pos_p1_shadow": detail_pos_p1["shadow_action"],
        "p1_triggered_rules": detail_pos_p1["triggered_rules"],
        "diff_causes": diff_causes or ["일치"],
    }
