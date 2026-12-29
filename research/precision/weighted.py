"""Technical screening. Pair disagreement can only demote a decision."""

import json
from fractions import Fraction
from pathlib import Path

from client import HOUR
from pair import aggregate, evaluate

POLICY = json.loads(Path(__file__).with_name("score_policy.json").read_text())
FRAMES = POLICY["frames"]


def evidence(f, s):
    c, a = f["close"], f["atr"]
    if not c or not a or c <= 0 or a <= 0:
        raise ValueError("invalid bar")

    def near(levels):
        return any(x is not None and 0 <= s * (c - x) <= a for x in levels)

    wave = f.get("elliott") or {}
    count = wave.get("count") or {}
    up = s == 1
    candles = f.get("candles") or {}
    names = (
        ("long_bull", "hammer", "bull_engulf")
        if up
        else ("long_bear", "hanging_man", "bear_engulf")
    )
    share = f.get("taker_share")
    ema = (f.get("ema") or {}).get("20")
    slopes = f.get("trendline") or []
    return {
        "elliott": [
            wave.get("state") == "후보"
            and count.get("direction") == ("상승" if up else "하락")
        ],
        "fib": [
            near(
                x
                for key in ("fib_retracement", "fib_extension")
                for x in (f.get(key) or {}).values()
            )
        ],
        "structure": [
            near([f.get("support" if up else "resistance")]),
            near([f.get("poc"), f.get("val"), f.get("vah"), *(f.get("hvn") or [])]),
        ],
        "flow": [
            (f.get("relative_volume") or 0) >= 1
            and share is not None
            and 0 <= share <= 1
            and s * (share - 0.5) > 0
        ],
        "trend": [
            len(slopes) == 2 and all((x or 0) * s > 0 for x in slopes),
            ema is not None
            and (c - ema) * s > 0
            and ((f.get("ema_slope") or {}).get("20") or 0) * s > 0,
            any(candles.get(k) is True for k in names),
        ],
    }


def score(frames, side):
    s = {"LONG": 1, "SHORT": -1}[side]
    checks = {tf: evidence(frames[tf], s) for tf in FRAMES}
    weights = POLICY["weights"]
    points = {"fractal": weights["fractal"]}
    for key in checks[FRAMES[0]]:
        bits = [x for row in checks.values() for x in row[key]]
        points[key] = Fraction(weights[key] * sum(bits), len(bits))
    total = sum(points.values())
    return dict(
        points={k: round(float(v), 4) for k, v in points.items()},
        checks=checks,
        score=round(float(total), 4),
        bands={k: total >= v for k, v in POLICY["bands"].items()},
    )


def review(data, pair, market="b:BTC"):
    from candle_route import features
    from empirical import apply_model

    side = pair["side"]
    row = dict(
        rule=POLICY["rule"],
        at=pair["at"],
        side=side,
        score=None,
        bands={},
        research_only=True,
    )
    if side == "WAIT":
        return apply_model(
            market, dict(row, reason="no_consensus"), pair.get("frames", {})
        )
    s = {"LONG": 1, "SHORT": -1}[side]
    if any(pair["frames"][tf]["direction"] != s for tf in ("4h", "30m")):
        raise ValueError("pair mismatch")
    sample = {**data, "30m": aggregate(data["15m"])}
    row.update(score(features(sample, pair["at"], FRAMES), side))
    return apply_model(market, row, pair["frames"])


def attach(report, client, now):
    from candle_route import load

    reviews = report.setdefault("weighted", {})
    anchor = now // HOUR * HOUR
    for item in report["candidates"]:
        market = item["market"]
        if not market.startswith("b:"):
            continue
        if market not in reviews:
            try:
                data = load(anchor, client, symbol=market[2:], screen=True)
                pair = evaluate(data, anchor, listed_only=market != "b:BTC")
                reviews[market] = dict(review(data, pair, market), pair=pair)
            except Exception as exc:
                reviews[market] = dict(
                    rule=POLICY["rule"],
                    at=anchor,
                    side="WAIT",
                    score=None,
                    bands={},
                    research_only=True,
                    reason=str(exc)
                    if isinstance(exc, ValueError)
                    and str(exc)
                    in {
                        "insufficient_daily_history",
                        "daily_gap",
                        "gap",
                        "shape gap",
                        "missing Binance history 15m",
                        "missing Binance history 1h",
                        "missing Binance history 4h",
                        "missing Binance history 1d",
                    }
                    else type(exc).__name__,
                )
        row = reviews[market]
        row["A"] = item.get("decision") == "PASS"
        result = (
            row.get("reason")
            or f"{row['score']}점 · {','.join(k for k, v in row['bands'].items() if v) or '기준 미달'}"
        )
        if row.get("empirical", {}).get("score") is not None:
            result += f" · 검증 미통과 비교용 {row['empirical']['score']}점"
        report["markdown"] += (
            f"\n{market} 기술 평가 전용 · {row['rule']} · {row['side']} · {result}\n"
        )


def enforce_pair(report):
    """Pair agreement is mandatory even when the strict model passes."""
    blocked = []
    for item in report["candidates"]:
        market = item["market"]
        if not market.startswith("b:") or item.get("decision") != "PASS":
            continue
        side = report["weighted"].get(market, {}).get("side")
        if side in ("LONG", "SHORT") and side == (item.get("plan") or {}).get("side"):
            continue
        item["decision"] = "HOLD"
        item.setdefault("blockers", []).append("4시간·30분 프랙탈 방향 확인 실패")
        blocked.append(market)
    if blocked:
        from report import render_private

        report["recommendations"] = [
            x for x in report["recommendations"] if x not in blocked
        ]
        report["summary"] = "프랙탈 방향 검증 보류 · " + ", ".join(blocked)
        report["markdown"] = (
            render_private(report)
            + "\n"
            + "\n".join(
                line
                for line in report["markdown"].splitlines()
                if "기술 평가 전용" in line
            )
        )
