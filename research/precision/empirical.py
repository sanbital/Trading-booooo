"""Direction-neutral research scores, never used to authorize an order."""

import json
from pathlib import Path

KEYS = ("fractal", "elliott", "fib", "structure", "flow", "trend")


def inputs(checks, stats):
    margins = []
    for tf in ("4h", "30m"):
        for batch in ("train", "recent"):
            a, b, _ = sorted(stats[tf][batch], reverse=True)
            margins.append((a - b) / sum(stats[tf][batch]))
    x = [sum(margins) / 4]
    for key in KEYS[1:]:
        bits = [v for f in checks.values() for v in f[key]]
        x.append(sum(bits) / len(bits))
    return x


def calculate(x, model):
    contributions = {
        k: round(min(1, v / model["scale"][k]) * model["weights"][k], 8)
        for k, v in zip(KEYS, x, strict=True)
    }
    total = round(sum(contributions.values()), 5)
    return dict(
        points=contributions,
        score=total,
        upper_quartile=total >= model["cutoff"],
        rule=model["rule"],
        research_only=True,
    )


def apply_model(market, row, stats):
    model = json.loads(Path(__file__).with_name("calibration.json").read_text())
    if market not in model["markets"] or row["at"] < model["end_exclusive"]:
        return row
    if row["side"] == "WAIT":
        return dict(
            row, empirical=dict(rule=model["rule"], score=None, research_only=True)
        )
    result = calculate(inputs(row["checks"], stats), model)
    result["bands"] = {k: result["score"] >= v for k, v in model["bands"].items()}
    return dict(row, empirical=result)
