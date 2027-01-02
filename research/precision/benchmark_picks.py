"""Offline walk-forward audit. Input CSV columns: t,o,h,l,c,v (UTC ms)."""

import sys
import json
import hashlib
import pandas as pd
import numpy as np
from comparison import paired
from scenario_picks import forecast, evaluate, HOUR, HISTORY, HORIZONS, RULE, clean


def benchmark(d):
    if len(d) != 30000 or not np.all(np.diff(d.t) == HOUR):
        raise ValueError("expected 30000 contiguous hours")
    scores = []
    for step in reversed(range(180)):
        pos = len(d) - 48 - step * 49
        at = int(d.t.iloc[pos])
        frozen = forecast(d.iloc[pos - HISTORY : pos], at)
        for h in HORIZONS:
            results = evaluate(frozen, d.iloc[pos : pos + h], h)
            for name, m in results.items():
                scores.append(
                    dict(
                        at=at,
                        period="early" if step >= 90 else "late",
                        hours=h,
                        model=name,
                        **m,
                    )
                )
    return pd.DataFrame(scores)


def summary(scores):
    result = {}
    for h in HORIZONS:
        rows = scores[scores.hours == h]
        group = rows.groupby("model")
        stats = (
            group.mean(numeric_only=True).drop(columns=["at", "hours"]).to_dict("index")
        )
        target = rows.pivot(index="at", columns="model", values="full")
        for name, entry in stats.items():
            flags = target[name].tolist()
            test = paired(target["1h"].tolist(), flags, 90)
            entry.update(
                early_hits=sum(flags[:90]),
                late_hits=sum(flags[90:]),
                p_adjusted=min(1, test["p"] * 12),
                gap_pp=test["gap_pp"],
            )
        result[str(h)] = stats
    return result


if __name__ == "__main__":
    d = pd.read_csv(sys.argv[1])
    scores = benchmark(d)
    scores.to_csv(sys.argv[2], index=False)
    result = dict(
        rule=RULE,
        samples=180,
        first_ms=int(scores.at[0, "at"]),
        last_ms=int(scores.iloc[-1]["at"]),
        input_sha256=hashlib.sha256(open(sys.argv[1], "rb").read()).hexdigest(),
        stats=summary(scores),
    )
    with open(sys.argv[3], "w") as fp:
        json.dump(clean(result), fp, indent=2, sort_keys=True)
    print(
        scores.groupby(["hours", "model"]).agg(
            {
                "full": "sum",
                "wick_full": "sum",
                "direction": "mean",
                "order": "mean",
                "close_mae": "mean",
                "end_error": "mean",
            }
        )
    )
