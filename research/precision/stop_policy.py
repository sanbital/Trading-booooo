"""New scenarios use closed candles only. Repricing never reselects a stop."""

import math
import numpy as np
from client import POLICY


def adverse_sample(d, training, side):
    """Absolute adverse excursion over the next four hours, training set only."""
    values = []
    for i in training:
        window = d.iloc[i + 1 : i + 5]
        if len(window) == 4:
            base = d.c.iloc[i]
            high = window.h.max() / base - 1
            low = 1 - window.l.min() / base
            values.append(max(0.0, low if side == "LONG" else high))
    if (
        len(values) < POLICY["thresholds"]["minimum_cases"]
        or not np.isfinite(values).all()
    ):
        raise ValueError("손절 근거용 프랙탈 학습 표본 부족")
    return {"training_n": len(values), "adverse_4h_median": float(np.median(values))}


def structural_stop(frames, side, sample, step_at):
    """No proposed entry, account, quantity, target or reward ratio as inputs."""
    sign = 1 if side == "LONG" else -1
    key = "support" if sign == 1 else "resistance"
    close = float(frames["15m"]["close"])
    atr = float(frames["1h"]["atr"])
    cfg = POLICY["stop_lock"]

    # In adverse-distance coordinates, positive is beyond the confirmed close.
    def distance(level):
        return sign * (close - float(level))

    candidates = []
    for tf in ("15m", "1h", "4h"):
        f = frames[tf]
        for level in (f[key], f["previous_extremes"][0 if sign == 1 else 1]):
            if distance(level) > 0:
                candidates.append(float(level))
    if not candidates or not atr > 0:
        raise ValueError("확정 지지·저항 부족")
    anchor = min(candidates, key=distance)
    band = cfg["cluster_atr"] * atr
    nearby = [v for v in candidates if abs(v - anchor) <= band]
    evidence = {}
    for name in ("fib", "trend", "volume"):
        levels = []
        for tf in ("15m", "1h", "4h"):
            f = frames[tf]
            levels.extend(
                {
                    "fib": list(f["fib_retracement"].values()),
                    "trend": [*f["channel"], f["ema"][20], f["ema"][50]],
                    "volume": [f["val"], f["vah"], f["poc"]],
                }[name]
            )
        level = float(min(levels, key=lambda x: abs(x - anchor)))
        evidence[name] = level
        if abs(level - anchor) <= band:
            nearby.append(level)
    pivot = max(nearby, key=distance)
    excursion = close * sample["adverse_4h_median"]
    offset = max(distance(pivot) + cfg["buffer_atr"] * atr, excursion)
    raw = close - sign * offset
    step = step_at(raw)
    units = math.floor(raw / step) if sign == 1 else math.ceil(raw / step)
    stop = round(units * step, 12)
    if not stop > 0 or distance(stop) <= distance(pivot):
        raise ValueError("손절 가격 검증 실패")
    return dict(
        method=cfg["method"],
        anchor=anchor,
        **evidence,
        **sample,
        pivot=pivot,
        stop=stop,
        reference_close=close,
        atr=atr,
        invalidation_side=key,
        candle=frames["15m"]["closed"],
    )


def reprice_locked(plan, basis, quantity, loss_budget=None):
    """Gross quote risk for an existing scenario. Never alters its stop or targets."""
    sign = 1 if plan["side"] == "LONG" else -1
    stop = plan["stop"]
    if stop != plan["stop_evidence"]["stop"]:
        raise ValueError("고정 손절가 변경 금지")
    if not all(math.isfinite(x) and x > 0 for x in (basis, quantity, stop)):
        raise ValueError("평단 또는 수량 오류")
    risk = sign * (basis - stop)
    rewards = [sign * (v - basis) for v in plan["targets"]]
    if risk <= 0 or min(rewards) <= 0:
        raise ValueError("기존 가격 구간 이탈 · 추가 진입 보류")
    rr = sum(w * r for w, r in zip(plan["split"], rewards, strict=True)) / risk
    loss = quantity * risk
    action = (
        "추가 진입 보류"
        if rr < POLICY["thresholds"]["min_reward_risk"]
        else "위험 재검토"
    )
    if loss_budget is not None and loss > loss_budget:
        action = "수량 축소 제안 또는 진입 보류"
    return dict(stop=stop, rr=rr, loss_quote=loss, action=action)
