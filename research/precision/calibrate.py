"""Fit one pooled ranking model on the earliest 550 days. No test-period selection."""

import itertools
import json
from pathlib import Path

import numpy as np
import pandas as pd

from candle_route import DAY
from empirical import KEYS, calculate

END = 1798538400000
START = END - 730 * DAY
SPLIT = END - 180 * DAY
MARKETS = ["BTC", "ETH", "SOL"]


def grid():
    return np.array(
        [
            (*a, 100 - sum(a))
            for a in itertools.product(range(5, 41, 5), repeat=5)
            if 5 <= 100 - sum(a) <= 40
        ]
    )


def fit(train):
    if train.empty or train.t.max() >= SPLIT or train.t.min() < START:
        raise ValueError("training dates")
    weights = grid()
    raw = train[list(KEYS)].to_numpy()
    scale = np.maximum(np.quantile(raw, 0.90, axis=0), 0.01)
    norm = np.minimum(raw / scale, 1)
    correlations = []
    # Give each market and time block equal influence. Bound extreme hourly labels.
    for s in MARKETS:
        for b in range(5):
            mask = (train.symbol == s) & ((train.t - START) // (110 * DAY) == b)
            if mask.sum() < 10:
                raise ValueError("sparse fold")
            x = norm[mask]
            x = x - x.mean(0)
            y = train.net[mask].clip(-2, 2).to_numpy()
            y = y - y.mean()
            denom = np.sqrt(((weights @ (x.T @ x)) * weights).sum(1) * (y @ y))
            correlations.append(weights @ (x.T @ y) / np.maximum(denom, 1e-12))
    cor = np.array(correlations)
    objective = cor.mean(0) - cor.std(0) / np.sqrt(len(cor))
    best = weights[objective.argmax()]
    cutoff = round(float(np.quantile(norm @ best, 0.75)), 5)
    return dict(
        rule="empirical-fractal-1",
        mode="shadow_only",
        bands=dict(B=80, C=70, D=60),
        markets=["b:" + s for s in MARKETS],
        weights=dict(zip(KEYS, best.tolist())),
        scale=dict(zip(KEYS, scale.tolist())),
        cutoff=cutoff,
        grid=len(weights),
        train_start=START,
        holdout_start=SPLIT,
        end_exclusive=END,
        manual_only=True,
        live_threshold=None,
    )


def stats(frame):
    if frame.empty:
        return dict(n=0)
    r = frame.net.to_numpy()
    # Each trade is assigned the same fixed notional. Aggregate simultaneous P&L.
    curve = np.r_[0, frame.groupby("t").net.sum().cumsum().to_numpy()]
    return dict(
        n=len(r),
        wins=int((r > 0).sum()),
        win_pct=round(float((r > 0).mean() * 100), 2),
        ev_pct=round(float(r.mean()), 5),
        drawdown_per_notional=round(
            float(np.max(np.maximum.accumulate(curve) - curve)), 4
        ),
        losing_hours=max(
            (
                len(list(g))
                for k, g in itertools.groupby(frame.groupby("t").net.sum() < 0)
                if k
            ),
            default=0,
        ),
    )


def intervals(test):
    # Paired moving blocks of days, preserving simultaneous cross-market moves.
    r = []
    for flag in ("old", "new"):
        sub = test[test[flag]]
        g = (
            sub.groupby((sub.t - SPLIT) // DAY)
            .net.agg(["sum", "size"])
            .reindex(range(180), fill_value=0)
        )
        r.append(g.to_numpy())
    rng = np.random.default_rng(20261229)
    idx = ((rng.integers(0, 180, (5000, 26, 1)) + np.arange(7)) % 180).reshape(
        5000, -1
    )[:, :180]

    def ev(a):
        net, n = a[idx].sum(1).T
        return net / np.where(n > 0, n, np.nan)

    a, b = map(ev, r)
    return {
        k: np.round(np.nanquantile(y, [0.025, 0.975]), 5).tolist()
        for k, y in [("new_ev", b), ("new_minus_old", b - a)]
    }


def audit(rows):
    df = pd.DataFrame(rows, columns=["t", "symbol", "side", *KEYS, "net"]).sort_values(
        ["t", "symbol"]
    )
    if (
        df.duplicated(["t", "symbol"]).any()
        or df.t.max() >= END
        or df.isna().any().any()
    ):
        raise ValueError("invalid replay")
    train = df.t < SPLIT
    model = fit(df[train])
    x = df[list(KEYS)].to_numpy()
    old = 35 + x[:, 1:] @ np.array([15, 15, 15, 10, 10])
    model["old_cutoff"] = round(float(np.quantile(old[train], 0.75)), 5)
    df["old"] = np.round(old, 5) >= model["old_cutoff"]
    df["new"] = [calculate(a, model)["upper_quartile"] for a in x]
    test = df[~train]
    result = {"bootstrap_pct": intervals(test)}
    for label, part in [("train", df[train]), ("holdout", test)] + [
        (s, test[test.symbol == s]) for s in MARKETS
    ]:
        result[label] = {
            "all": stats(part),
            **{k: stats(part[part[k]]) for k in ("old", "new")},
        }
    return model, result


if __name__ == "__main__":
    import sys

    rows = [row for path in sys.argv[1:] for row in json.loads(Path(path).read_text())]
    model, audit_result = audit(rows)
    for name, obj in [("calibration", model), ("calibration_audit", audit_result)]:
        Path(name + ".json").write_text(json.dumps(obj, indent=2) + "\n")
