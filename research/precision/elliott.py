"""Candidate counts on alternating, confirmed swing points. No future bars."""

import math
from client import kst, np, POLICY, clean


def classify(prices):
    # Normalize falling impulses to rising ones. Consider suffixes ending now.
    for legs in (5, 4, 3, 2):
        if len(prices) <= legs:
            continue
        pts = prices[-legs - 1 :]
        sign = 1 if pts[1] > pts[0] else -1
        x = [sign * v for v in pts]
        one = x[1] - x[0]
        if not x[0] < x[2] < x[1]:
            continue
        ratios = {"wave2": (x[1] - x[2]) / one}
        if legs >= 3:
            if x[3] <= x[1]:
                continue
            three = x[3] - x[2]
            ratios["wave3_vs_1"] = three / one
        if legs >= 4:
            if not x[1] < x[4] < x[3]:
                continue
            ratios["wave4"] = (x[3] - x[4]) / three
        if legs == 5:
            if x[5] <= x[3] or three < min(one, x[5] - x[4]):
                continue
            ratios["wave5_vs_1"] = (x[5] - x[4]) / one
        return dict(
            direction="상승" if sign == 1 else "하락",
            legs=legs,
            scenario=f"{legs}파 후보",
            ratios=ratios,
            alternative={2: "AB 조정", 3: "ABC 조정", 4: "복합 조정", 5: "연장파"}[
                legs
            ],
            reference=pts[0] if legs == 2 else pts[1] if legs < 5 else pts[4],
            reference_rule={
                2: "2파 원점 침범",
                3: "4파와 1파 중첩",
                4: "4파와 1파 중첩",
                5: "직전 4파 저점·고점 재돌파 관찰",
            }[legs],
        )
    return None


def analyze_waves(d):
    w = POLICY["elliott"]["pivot_radius"]
    bars = d.tail(200)
    h, l = bars.h.to_numpy(), bars.l.to_numpy()
    if not np.isfinite([h, l]).all() or (h < l).any() or (l <= 0).any():
        return None
    pivots = []
    for i in range(w, len(h) - w):
        top = h[i] == max(h[i - w : i + w + 1]) and h[i] > max(h[i + 1 : i + w + 1])
        bottom = l[i] == min(l[i - w : i + w + 1]) and l[i] < min(l[i + 1 : i + w + 1])
        if top == bottom:  # outside bar has unknowable intrabar ordering
            continue
        side, price = (1, h[i]) if top else (-1, l[i])
        if pivots and pivots[-1][0] == side:
            if side * (price - pivots[-1][1]) <= 0:
                continue
            pivots.pop()
        if pivots and side * (price - pivots[-1][1]) <= 0:
            continue
        pivots.append((side, float(price), i))
    if len(pivots) < 3:
        return None
    pts = pivots[-6:]
    count = classify([p for _, p, _ in pts])
    if count and count["legs"] < 5:
        tail = slice(pts[-1][2] + 1, None)
        limit = count["reference"]
        if (
            min(l[tail]) <= limit
            if count["direction"] == "상승"
            else max(h[tail]) >= limit
        ):
            count = None
    return dict(
        pivots=[[kst(bars.t.iloc[i]), p] for _, p, i in pts],
        count=count,
        state="후보" if count else "판별 유보",
    )


def complete(wave):
    if not isinstance(wave, dict) or wave.get("state") != "후보":
        return False
    pts = wave.get("pivots")
    if not isinstance(pts, list) or not 3 <= len(pts) <= 6:
        return False
    if not all(
        isinstance(p, list)
        and len(p) == 2
        and isinstance(p[0], str)
        and p[0]
        and type(p[1]) in (int, float)
        and math.isfinite(p[1])
        and p[1] > 0
        for p in pts
    ):
        return False
    if any(a[0] >= b[0] for a, b in zip(pts, pts[1:])):
        return False
    expected = classify([p for _, p in pts])
    return bool(expected and clean(wave.get("count")) == clean(expected))
