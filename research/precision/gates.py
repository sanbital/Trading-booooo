from integrated import admitted
from scenarios import verified
from elliott import complete
from client import POLICY, clean


def present(v):
    if v is None:
        return False
    if isinstance(v, str):
        return bool(v.strip())
    if isinstance(v, (list, tuple, dict)):
        return bool(v) and all(
            present(i) for i in (v.values() if isinstance(v, dict) else v)
        )
    return True


def valid_outcomes(rows):
    if not rows or not isinstance(rows, dict):
        return False
    probabilities = [v.get("probability") for v in rows.values() if isinstance(v, dict)]
    return (
        len(probabilities) == len(rows)
        and all(type(v) in (int, float) and 0 <= v <= 1 for v in probabilities)
        and abs(sum(probabilities) - 1) <= 1e-8
    )


def audit(c, btc, common):
    f = c.get("frames", {})
    p = c.get("plan", {})
    r = c.get("replay", {})
    na = set()
    if c["market"].endswith(":BTC"):
        na.update(POLICY["checklist"]["13_상대강도"])
    if c["market"].startswith("u:"):
        na.update(["liquidation_buffer", "liquidations"])
    data = {**common, **c.get("metrics", {}), **p, **r}
    data.update(
        {
            "btc_direction": btc.get("bias"),
            "btc_paths": (btc.get("replay") or btc.get("benchmark") or {}).get("horizons"),
            "sample": r.get("n"),
            "tp_probabilities": r.get("tp_given_fill"),
            "direct_stop": r.get("direct_stop_given_fill"),
        }
    )
    for frame in POLICY["frames"]:
        if f.get(frame):
            data[frame] = True
    for key, frames in [("elliott", f), ("btc_elliott", btc.get("frames", {}))]:
        data[key] = True if all(complete(frames.get(tf, {}).get("elliott"))
                                for tf in POLICY["frames"]) else None
    for key, source in [("scenario",r or c.get("benchmark")),
                        ("btc_scenario",btc.get("replay") or btc.get("benchmark"))]:
        data[key] = True if verified(source) else None
    data["integrated_history"]=True if admitted(c) else None
    data["btc_integrated_history"]=True if admitted(btc) else None
    core = set(
        "fib_retracement fib_extension fib_time gann_fan gann_eighths gann_time poc vah val hvn lvn vwap anchored_vwap support resistance previous_extremes swing_structure trendline channel reversal breakout false_breakout patterns candles volume_breakout ema ema_slope ema_distance rsi macd bollinger atr adx stoch_rsi obv divergence volume turnover relative_volume turnover_growth".split()
    )
    for key in core:
        data[key] = [f.get(fr, {}).get(key) for fr in POLICY["frames"]]
    if len(r.get("horizons") or {}) != len(POLICY["horizons_minutes"]):
        data["horizons"] = None
    if len(data.get("btc_paths") or {}) != len(POLICY["horizons_minutes"]):
        data["btc_paths"] = None
    for fr in f.values():
        for name in ["patterns", "candles"]:
            if set(fr.get(name) or {}) != set(POLICY[name]):
                data[name] = None
        if set(map(int, fr.get("ema") or {})) != set(POLICY["required_ema"]):
            data["ema"] = None
    data = clean(data)
    checklist = {}
    for name, keys in POLICY["checklist"].items():
        missing = [k for k in keys if k not in na and not present(data.get(k))]
        nope = [k for k in keys if k in na]
        checklist[name] = dict(
            state="데이터 없음"
            if missing
            else "해당 없음"
            if len(nope) == len(keys)
            else "완료",
            missing=missing,
            na=nope,
        )
    blockers = list(c.get("errors", []))
    if data.get("minute_replay") is False:
        checklist["18_실주문경로"]["state"] = "미완료"
    if data.get("freshness") is False:
        checklist["01_최신실시간데이터"]["state"] = "미완료"
    if len(data.get("horizons") or {}) != len(POLICY["horizons_minutes"]) or any(
        h.get("n") != r.get("n") for h in (data.get("horizons") or {}).values()
    ):
        blockers.append("경로 표본 누락")
    for k in [
        "freshness",
        "minute_replay",
        "signal_confirmed",
        "liquidity_check",
        "account_permissions",
        "duplicate_check",
        "exit_support",
        "liquidation_buffer",
    ]:
        if k not in na and data.get(k) is not True:
            blockers.append(k)
    t = POLICY["thresholds"]
    evidence = p.get("stop_evidence")
    if not (isinstance(evidence, dict) and present(evidence)
            and evidence.get("method") == POLICY["stop_lock"]["method"]
            and evidence.get("stop") == p.get("stop")
            and evidence.get("pivot") == p.get("invalidation")
            and (evidence.get("training_n") or 0) >= t["minimum_cases"]
            and all(k in evidence for k in ("fib","anchor","trend","volume","atr",
                                            "adverse_4h_median","reference_close","candle"))):
        blockers.append("손절 고정 근거 누락 또는 불일치")
    if (
        (r.get("n") or 0) < t["minimum_cases"]
        or (r.get("entries") or 0) < 10
        or (r.get("holdout_n") or 0) < 10
    ):
        blockers.append("유효 표본 부족")
    if len(set(p.get("confluence") or [])) < t["min_independent_reasons"]:
        blockers.append("독립 근거 부족")
    if (p.get("rr") or 0) < t["min_reward_risk"]:
        blockers.append("손익비 미달")
    tp = data.get("tp_probabilities")
    if not isinstance(tp, list) or len(tp) != 3 or any(
        type(v) not in (int, float) or not 0 <= v <= 1 for v in tp
    ):
        blockers.append("분할 익절 확률 누락 또는 오류")
    elif tp[0] < t["min_tp1_given_fill"]:
        blockers.append("1차 익절률 미달")
    if (
        r.get("direct_stop_given_fill") is None
        or r["direct_stop_given_fill"] > t["max_direct_stop_given_fill"]
    ):
        blockers.append("직접 손절 위험")
    if not all(
        (r.get(k) or 0) > 0 for k in ["ev", "conditional_ev", "holdout"]
    ) or not r.get("stable"):
        blockers.append("기대값 또는 안정성 미달")
    if data.get("split") != POLICY["split"]:
        blockers.append("분할 비중 불일치")
    if btc.get("bias") != p.get("side") or btc.get("bias") not in ["LONG", "SHORT"]:
        blockers.append("BTC 방향 불일치 또는 관망")
    if any(v["missing"] for v in checklist.values()):
        blockers.append("필수 데이터 미확인")
    if r and not valid_outcomes(data.get("exclusive_outcomes")):
        blockers.append("시나리오 확률 오류")
    c.update(
        checklist=checklist, blockers=blockers, decision="HOLD" if blockers else "PASS"
    )
