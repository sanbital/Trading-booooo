"""Keep whole paths together. Never derive a route by multiplying marginals."""

from collections import Counter
from client import POLICY, np, clean


def stages(matches):
    hits = np.asarray(matches, dtype=bool)
    prefix = np.logical_and.accumulate(hits, axis=1).sum(axis=0)
    n = len(hits)
    return [
        dict(
            individual=int(i),
            cumulative=int(c),
            eligible=int(e),
            conditional=float(c / e) if e else None,
        )
        for i, c, e in zip(hits.sum(axis=0), prefix, [n, *prefix[:-1]], strict=True)
    ]


def describe(train, holdout):
    size = len(POLICY["scenario"]["minutes"])
    for counts in (train, holdout):
        if (
            not isinstance(counts, dict)
            or not counts
            or not all(
                isinstance(s, str)
                and len(s) == size
                and set(s) <= set("UDF")
                and type(v) is int
                and v > 0
                for s, v in counts.items()
            )
        ):
            return None
    if (
        sum(train.values()) < POLICY["thresholds"]["minimum_cases"]
        or sum(holdout.values()) < 10
    ):
        return None
    # Select on training only, then measure exactly that sequence on unseen rows.
    top = min(train, key=lambda s: (-train[s], s))
    result = dict(
        minutes=POLICY["scenario"]["minutes"],
        candidate=top,
        basis="interval_close",
        forecast="unranked",
    )
    for key, counts in [
        ("train", train),
        ("holdout", holdout),
        ("all", Counter(train) + Counter(holdout)),
    ]:
        rows = [list(s) for s, n in counts.items() for _ in range(n)]
        result[key] = dict(
            n=len(rows),
            counts=dict(sorted(counts.items())),
            steps=stages(np.array(rows) == list(top)),
            full=counts.get(top, 0),
            frequency=counts.get(top, 0) / len(rows),
        )
    return result


def directional_paths(paths, cut):
    # Returns from the original anchor, one row per nonoverlapping analogue.
    idx = [POLICY["horizons_minutes"].index(t) for t in POLICY["scenario"]["minutes"]]
    prices = np.round(1 + np.asarray(paths)[:, idx], 12)
    if not np.isfinite(prices).all() or (prices <= 0).any():
        return None
    delta = prices / np.column_stack((np.ones(len(prices)), prices[:, :-1])) - 1
    band = POLICY["scenario"]["flat_band"]
    rows = [
        "".join(x)
        for x in np.where(delta > band, "U", np.where(delta < -band, "D", "F"))
    ]
    return describe(Counter(rows[:cut]), Counter(rows[cut:]))


def verified(r):
    try:
        s = r["scenario"]
        expected = describe(s["train"]["counts"], s["holdout"]["counts"])
        return bool(
            expected and expected["all"]["n"] == r["n"] and clean(s) == clean(expected)
        )
    except (KeyError, TypeError, ValueError, IndexError):
        return False


def window_replay(hlc, windows):
    """Fixed consecutive windows (end minute, low, high, min/max).
    Inputs are contiguous minute high/low/close rebased to the forecast anchor.
    Touch and extrema are evaluated separately on the same paths.
    """
    x = np.asarray(hlc, dtype=float)
    if (
        x.ndim != 3
        or x.shape[2] != 3
        or not len(x)
        or not windows
        or not np.isfinite(x).all()
        or (x <= 0).any()
        or (x[:, :, 0] < x[:, :, 2]).any()
        or (x[:, :, 1] > x[:, :, 2]).any()
    ):
        raise ValueError("invalid paths")
    start = 0
    touch = []
    extremes = []
    closes = []
    for end, lo, hi, kind in windows:
        if not (
            type(end) is int
            and start < end <= x.shape[1]
            and 0 < lo <= hi < np.inf
            and kind in ("min", "max")
        ):
            raise ValueError("invalid window")
        h, l, c = x[:, start:end, :].transpose(2, 0, 1)
        touch.append(((h >= lo) & (l <= hi)).any(axis=1))
        level = l.min(axis=1) if kind == "min" else h.max(axis=1)
        extremes.append((level >= lo) & (level <= hi))
        closes.append((c[:, -1] >= lo) & (c[:, -1] <= hi))
        start = end
    return dict(
        n=len(x),
        windows=windows,
        touch=stages(np.array(touch).T),
        extrema=stages(np.array(extremes).T),
        close=stages(np.array(closes).T),
        forecast="unranked",
    )
