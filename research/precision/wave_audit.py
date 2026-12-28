"""Minute-level, ordered extrema. Never reselect peers from their outcomes."""

from collections import Counter
from concurrent.futures import ThreadPoolExecutor

from client import M, clean, np
from freeze import digest

RULE = "wave-audit-1"


def segment(bars, offset, base):
    h, l, c = bars.T
    i, j = int(np.argmax(h)), int(np.argmin(l))
    hi, lo = h[i], l[j]
    # A new intraminute extreme cannot be ordered against the other wick.
    peak = np.maximum.accumulate(np.r_[base, h])[:-1]
    trough = np.minimum.accumulate(np.r_[base, l])[:-1]
    rebound = max(c[j], max(h[j + 1 :], default=lo)) / lo - 1
    return {
        "high": hi,
        "low": lo,
        "close": c[-1],
        "high_min": offset + i,
        "low_min": offset + j,
        "order": "HL" if i < j else "LH" if j < i else "?",
        "direction": "U"
        if c[-1] / base - 1 > 0.0008
        else "D"
        if c[-1] / base - 1 < -0.0008
        else "F",
        "adverse": min(0.0, lo / base - 1),
        "favorable": max(0.0, hi / base - 1),
        "drawdown": min(0.0, float(np.min(l / peak - 1)), float(np.min(c / h - 1))),
        "runup": max(0.0, float(np.max(h / trough - 1)), float(np.max(c / l - 1))),
        "rebound": rebound,
    }


def measure(a, minutes, base):
    if (
        a.shape != (minutes[-1], 3)
        or not np.isfinite(a).all()
        or (a <= 0).any()
        or (a[:, 0] < a[:, 2]).any()
        or (a[:, 1] > a[:, 2]).any()
    ):
        raise ValueError("bad minute path")
    start = 0
    parts = []
    for end in minutes:
        parts.append(
            segment(a[start:end], start, base if not start else a[start - 1, 2])
        )
        start = end
    return clean(
        {
            "parts": parts,
            "whole": segment(a, 0, base),
            "code": "/".join(p["direction"] + p["order"] for p in parts),
        }
    )


def stats(rows):
    def quant(series):
        return {
            k: np.quantile([p[k] for p in series], [0.1, 0.25, 0.5, 0.75, 0.9])
            for k, v in series[0].items()
            if isinstance(v, (float, int))
        }

    return clean(
        {
            "n": len(rows),
            "counts": dict(sorted(Counter(r["code"] for r in rows).items())),
            "whole": quant([r["whole"] for r in rows]),
            "parts": [quant(s) for s in zip(*(r["parts"] for r in rows), strict=True)],
        }
    )


def overlap(frames, price):
    out = []
    for tf, f in frames.items():
        levels = {
            "fib": list(f["fib_retracement"].values())
            + list(f["fib_extension"].values()),
            "structure": [f["support"], f["resistance"]],
            "volume": [f["poc"], f["val"], f["vah"], *f["hvn"]],
        }
        for kind, prices in levels.items():
            nearest = min(prices, key=lambda p: abs(p - price))
            if abs(nearest - price) <= price * 0.001:
                out.append([tf, kind, nearest])
    return out


def modes(counts):
    return sorted(k for k, v in counts.items() if v == max(counts.values()))


def matches(sample, rep, minutes):
    """Joint tolerance for every extreme, time, order and close on the same row."""
    if sample["code"] != rep["code"] or "?" in sample["code"]:
        return False
    for a, b, end, start in zip(
        sample["parts"], rep["parts"], minutes, [0, *minutes[:-1]], strict=True
    ):
        if any(abs(a[k] / b[k] - 1) > 0.005 for k in ["low", "high", "close"]):
            return False
        if any(
            abs(a[k] - b[k]) > 0.25 * (end - start) for k in ["low_min", "high_min"]
        ):
            return False
    return True


def summarize(route, rows):
    cut = len(route["train_peers"])
    minutes = route["minutes"]
    result = {
        "rule": RULE,
        "at": route["at"],
        "target": route["target"],
        "minutes": minutes,
        "state": "insufficient",
        "forecast": [],
        "cases": rows,
        "quantiles": [0.1, 0.25, 0.5, 0.75, 0.9],
    }
    if cut < 30 or len(rows) - cut < 10:
        return result
    train, recent = rows[:cut], rows[cut:]
    result.update(train=stats(train), recent=stats(recent), all=stats(rows))
    top = modes(result["train"]["counts"])
    fresh = modes(result["recent"]["counts"])
    result.update(state="unverified", leaders=top, recent_leaders=fresh)
    if len(top) != 1 or "?" in top[0]:
        return result
    pool = [r for r in train if r["code"] == top[0]]

    def vector(r):
        return [
            z
            for p, s, e in zip(r["parts"], [0, *minutes[:-1]], minutes, strict=True)
            for z in (
                p["low"] / r["base"],
                p["high"] / r["base"],
                p["close"] / r["base"],
                0.01 * (p["low_min"] - s) / (e - s),
                0.01 * (p["high_min"] - s) / (e - s),
            )
        ]

    v = np.array(list(map(vector, pool)))
    idx = min(range(len(v)), key=lambda i: (np.abs(v - v[i]).sum(), pool[i]["start"]))
    rep = pool[idx]
    joint = [
        sum(matches(r, rep, minutes) for r in sample) for sample in (train, recent)
    ]
    result.update(
        example=rep["start"],
        joint=joint,
        example_levels=[
            {k: overlap(route["frames"], p[k]) for k in ("low", "high", "close")}
            for p in rep["parts"]
        ],
    )
    # Do not promote a training medoid on direction alone.
    if (
        top == fresh
        and route.get("route") == "".join(p["direction"] for p in rep["parts"])
        and joint[1] > 0
    ):
        result.update(
            state="verified",
            forecast=rep["parts"],
            confluence=[
                {k: overlap(route["frames"], p[k]) for k in ("low", "high", "close")}
                for p in rep["parts"]
            ],
        )
    return clean(result)


def get_paths(route, client=None):
    from candle_route import chunk, fetch_batches

    end = route["minutes"][-1]
    peers = route["train_peers"] + route["recent_peers"]
    jobs = [
        ("1m", t + (end - i) * M, min(1000, end - i))
        for _, t in peers
        for i in range(0, end, 1000)
    ]
    size = (end + 999) // 1000
    with ThreadPoolExecutor(4) as pool:
        batches = list(fetch_batches(client, jobs) if client else pool.map(chunk, jobs))
    for i, (_, t) in enumerate(peers):
        data = np.vstack(batches[i * size : (i + 1) * size][::-1])
        if not np.array_equal(data[:, 0], t + M * np.arange(end)):
            raise ValueError("minute gap")
        yield data[:, 2:5]


def build(route, data, client=None, paths=None):
    starts = route["train_peers"] + route["recent_peers"]
    base = route["frames"]["15m"]["close"]
    close = data["15m"].set_index("t").c
    rows = []
    for idx, ((_, t), a) in enumerate(
        zip(starts, get_paths(route, client) if paths is None else paths, strict=True)
    ):
        prior = close.loc[t - 15 * M]
        if "ratios" in route and not np.allclose(
            a[np.array(route["minutes"]) - 1, 2] / prior,
            route["ratios"][idx],
            rtol=0,
            atol=1e-10,
        ):
            raise ValueError("1m and 15m mismatch")
        row = measure(a * base / prior, route["minutes"], base)
        row.update(start=t, base=base, historical_base=prior)
        rows.append(row)
    out = summarize(route, rows)
    if out.get("example"):
        out["plot_points"] = clean(plot_points(out))
    return {"payload": out, "checksum": digest(out)}


def trailing(client, anchor):
    from candle_route import fetch_batches

    jobs = [("1m", anchor - i * M, 1000) for i in range(0, 5000, 1000)]
    return np.vstack(list(fetch_batches(client, jobs))[::-1])[:, [0, 2, 3, 4]].tolist()


def plot_points(payload):
    """Only a verified forecast uses the current anchor and USDT level."""
    if not payload.get("example"):
        raise ValueError("no unique historical example")
    case = next(r for r in payload["cases"] if r["start"] == payload["example"])
    forward = payload["state"] == "verified"
    anchor = payload["at"] if forward else case["start"]
    scale = 1 if forward else case["historical_base"] / case["base"]
    points = [(anchor, case["base"] * scale, "start")]
    for p, end in zip(
        payload["forecast"] if forward else case["parts"],
        payload["minutes"],
        strict=True,
    ):
        if p["order"] == "?":
            raise ValueError("unresolved order")
        for key in sorted(("low", "high"), key=lambda k: p[k + "_min"]):
            points.append((anchor + p[key + "_min"] * M, p[key] * scale, key))
        points.append((anchor + end * M, p["close"] * scale, "close"))
    return points
