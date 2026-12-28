"""Reproduce a route from one archived cohort. No network or clock."""

import hashlib
import json
import math
from client import POLICY, clean, np

RULE = "route-lock-1"
INVALID = (
    "학습 또는 최근 검증에서 전체 순서 단독 1위 상실, 필수 자료 누락 또는 기한 만료"
)


def digest(x):
    return hashlib.sha256(
        json.dumps(
            clean(x), sort_keys=True, separators=(",", ":"), allow_nan=False
        ).encode()
    ).hexdigest()


def choose(prices, cut, minutes, live):
    from collections import Counter

    prices = np.asarray(prices, float)
    if (
        not math.isfinite(live)
        or live <= 0
        or prices.ndim != 2
        or prices.shape[1] != len(minutes)
        or not minutes
        or any(type(m) is not int or m <= 0 for m in minutes)
        or minutes != sorted(set(minutes))
        or not np.isfinite(prices).all()
        or (prices <= 0).any()
    ):
        raise ValueError("invalid route")
    if cut < POLICY["thresholds"]["minimum_cases"] or len(prices) - cut < 10:
        raise ValueError("insufficient cohort")
    prev = np.column_stack((np.ones(len(prices)), prices[:, :-1]))
    delta = prices / prev - 1
    band = POLICY["scenario"]["flat_band"]
    rows = [
        "".join(r)
        for r in np.where(delta > band, "U", np.where(delta < -band, "D", "F"))
    ]
    train, recent = Counter(rows[:cut]), Counter(rows[cut:])
    top = min(train, key=lambda s: (-train[s], s))
    result = dict(
        minutes=minutes,
        train=dict(sorted(train.items())),
        recent=dict(sorted(recent.items())),
        state="no_unique_lead",
        points=[],
        route=None,
    )
    if any(
        c[top] <= max((v for k, v in c.items() if k != top), default=0)
        for c in (train, recent)
    ):
        return result
    # One observed whole path, never interpolate marginal quantiles.
    pool = sorted(
        tuple(row) for row, code in zip(prices[:cut], rows[:cut]) if code == top
    )
    center = min(
        pool,
        key=lambda row: math.fsum(
            abs(a - b) for other in pool for a, b in zip(row, other)
        ),
    )
    result.update(
        state="comparison",
        route=top,
        points=[[0, live]] + [[m, float(v) * live] for m, v in zip(minutes, center)],
    )
    return clean(result)


def seal(c, minutes, result=None):
    evidence = c.get("metrics", {}).get("integrated", {})
    lock = dict(
        rule=RULE,
        market=c["market"],
        minutes=minutes,
        invalidation=INVALID,
        state="insufficient",
        points=[],
        route=None,
        cohort=digest(evidence),
    )
    if result:
        lock.update(result)
    return dict(lock, checksum=digest(lock))


def attach(report):
    from integrated import admitted
    from scenarios import verified

    minutes = POLICY["scenario"]["minutes"]
    for c in report["candidates"]:
        ref = c.get("replay") or c.get("benchmark") or {}
        result = None
        if admitted(c) and verified(ref):
            result = choose(
                ref["route_rows"],
                ref["scenario"]["train"]["n"],
                minutes,
                c["metrics"]["live"],
            )
            s = ref["scenario"]
            if (
                result["train"] != s["train"]["counts"]
                or result["recent"] != s["holdout"]["counts"]
            ):
                raise ValueError("changed cohort")
        c["route_lock"] = seal(c, minutes, result)


def redraw(lock):
    """Only saved coordinates. Never fetch prices, reselect or smooth."""
    data = dict(lock)
    if data.pop("checksum") != digest(data) or data["rule"] != RULE:
        raise ValueError("changed archive")
    if data["state"] != "comparison":
        raise ValueError("no verified comparison")
    points = data["points"]
    lo, hi = min(p for t, p in points), max(p for t, p in points)
    coords = " ".join(
        f"{40 + 720 * t / points[-1][0]:.3f},{160 - 110 * (p - lo) / (hi - lo or 1):.3f}"
        for t, p in points
    )
    return (
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 210">'
        '<text x="20" y="25">전체 경로 비교 표본 · 예측 확률 아님</text>'
        f'<polyline points="{coords}" fill="none" stroke="teal" stroke-width="3"/>'
        '<text x="20" y="195" font-size="12">'
        + " / ".join(f"{t}분 {p:.7g}" for t, p in points)
        + "</text></svg>"
    )


if __name__ == "__main__":
    import sys

    with open(sys.argv[1]) as file:
        print(redraw(json.load(file)))
