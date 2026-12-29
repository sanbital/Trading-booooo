"""BTC competing barriers after first touch on the same frozen paths."""

import math
from collections import Counter

from client import clean, np
from freeze import digest

CLASSES = ("up", "down", "unresolved", "ambiguous")
from candle_route import CORE as TF


def level(frames, side):
    base = frames["15m"]["close"]
    pool = []
    projection = waves(frames)
    for tf in TF:
        f = frames[tf]
        wave = projection[tf]
        if wave["state"] == "pending":
            pool.extend((wave[key],tf,"wave") for key in ("invalid","target"))
        for kind, values in {
            "structure": [f[side]],
            "volume": [f["poc"], f["val"], f["vah"], *f["hvn"]],
            "fib": [*f["fib_retracement"].values(), *f["fib_extension"].values()],
        }.items():
            pool.extend((float(p), tf, kind) for p in values)
    sign = 1 if side == "resistance" else -1
    picks = []
    for p in sorted({p for p, _, _ in pool}):
        if not 0.0025 <= sign * (p / base - 1) <= 0.02:
            continue
        near = sorted({v for v in pool if abs(v[0] / p - 1) <= 0.001})
        frames_hit = sorted({tf for _, tf, _ in near})
        if len(frames_hit) < 2:
            continue
        n = len({k for _, _, k in near})
        if n >= 2 and any(k in ("fib","structure") for _,_,k in near):
            picks.append(
                (-len(frames_hit), -n, abs(p / base - 1), p, near)
            )
    if not picks:
        return None
    _, _, _, p, near = min(picks)
    return {
        "price": p, "near": near,
        "frames": [tf for tf in TF if any(v[1] == tf for v in near)],
        "zone": [min(v[0] for v in near), max(v[0] for v in near)],
        "families": sorted({v[2] for v in near}),
    }


def first(mask):
    return int(np.argmax(mask)) if mask.any() else len(mask)


def event(a, price, side):
    h, l, _c = a.T
    touch = first(l <= price if side == "support" else h >= price)
    if touch == len(a):
        return {"label": "miss"}
    u = first(h[touch:] >= price * 1.005)
    d = first(l[touch:] <= price * 0.995)
    label = (
        "unresolved"
        if u == d == len(a) - touch
        else "ambiguous"
        if u == d or min(u, d) == 0
        else "up"
        if u < d
        else "down"
    )
    return {
        "label": label,
        "touch": touch,
        "minute": touch + min(u, d) if label in ("up", "down") else None,
        "low": float(l[touch:].min() / price),
        "high": float(h[touch:].max() / price),
    }


def vector(frames, p):
    base = frames["15m"]["close"]
    x = [abs(p["price"] / base - 1) / 0.02]
    for kind in ["fib", "volume", "structure"]:
        x.extend(int(any(t == tf and k == kind for _, t, k in p["near"])) for tf in TF)
    for tf in TF:
        f = frames[tf]
        w = f["elliott"]["count"]
        x.extend(
            [
                0 if not w else 1 if w["direction"] == "상승" else -1,
                0 if not w else w["legs"] / 5,
                0 if not w else math.tanh((w["reference"] / base - 1) / 0.02),
                math.tanh(math.log(max(f["relative_volume"], 1e-8))),
                2 * f["taker_share"] - 1,
                math.tanh((f["close"] - f["ema"]["20"]) / f["atr"]),
            ]
        )
    return x


def waves(frames, a=None):
    out = {}
    for tf, f in frames.items():
        wave = f["elliott"]
        count = wave["count"]
        if not count or count["legs"] not in (2, 4):
            out[tf] = {"state": "not_applicable"}
            continue
        legs = count["legs"]
        pivots = [p for _, p in wave["pivots"][-legs - 1 :]]
        target = pivots[-1] + (pivots[1] - pivots[0]) * (1.618 if legs == 2 else 1)
        invalid = count["reference"]
        up = count["direction"] == "상승"
        base = frames["15m"]["close"]
        if not (invalid < base < target if up else target < base < invalid):
            state = "outside"
        elif a is None:
            state = "pending"
        else:
            t = first(a[:, 0] >= target if up else a[:, 1] <= target)
            z = first(a[:, 1] <= invalid if up else a[:, 0] >= invalid)
            state = (
                "unresolved"
                if t == z == len(a)
                else "ambiguous"
                if t == z
                else "target"
                if t < z
                else "invalid"
            )
        out[tf] = {
            "state": state,
            "target": target,
            "invalid": invalid,
            "legs": legs,
            "direction": count["direction"],
        }
    return out


def freq(labels):
    c = Counter(labels)
    hits = sum(c[k] for k in CLASSES)
    return {
        "n": len(labels),
        "hits": hits,
        "counts": dict(sorted(c.items())),
        "rates": {k: c[k] / hits if hits else None for k in CLASSES},
    }


def estimate(train, x, weighted=True):
    counts = np.ones(len(CLASSES))
    for y, label in train:
        d = np.mean((np.array(x) - np.array(y)) ** 2)
        counts[CLASSES.index(label)] += math.exp(-4 * d) if weighted else 1.0
    return counts / counts.sum()


def evaluate(train, recent, current):
    if not train:
        return {"state": "insufficient"}

    def score(weighted):
        losses = []
        for x, k in recent:
            p = estimate(train, x, weighted)
            losses.append(float(np.sum((p - np.eye(4)[CLASSES.index(k)]) ** 2)))
        return np.mean(losses) if losses else None

    brier, baseline = score(True), score(False)
    ok = len(train) >= 30 and len(recent) >= 10 and brier < baseline
    return {
        "state": "lower_brier" if ok else "not_established",
        "train_hits": len(train),
        "recent_hits": len(recent),
        "brier": brier,
        "baseline": baseline,
        "estimate": dict(zip(CLASSES, estimate(train, current), strict=True))
        if ok
        else None,
    }


def validate(route, data, paths):
    from candle_route import features

    ref = route["frames"]
    base = ref["15m"]["close"]
    cut = len(route["train_peers"])
    peers = route["train_peers"] + route["recent_peers"]
    selected = {k: level(ref, k) for k in ("support", "resistance")}
    records = []
    for (_, t), a in zip(peers, paths, strict=True):
        f = features(data, t)
        prior = f["15m"]["close"]
        row = {"start": t, "wave": waves(f, a)}
        for side, p in selected.items():
            local = level(f, side)
            row[side] = {
                "fixed": event(a, p["price"] * prior / base, side) if p else None,
                "native": event(a, local["price"], side) if local else None,
                "x": vector(f, local) if local else None,
            }
        records.append(row)
    current = waves(ref)
    for tf, v in current.items():
        if "legs" not in v:
            continue
        for name, part in [("train", records[:cut]), ("recent", records[cut:])]:
            v[name] = dict(
                Counter(
                    z["state"]
                    for r in part
                    if (z := r["wave"][tf]).get("legs") == v["legs"]
                    and z["direction"] == v["direction"]
                )
            )
    result = {
        "rule": "conditional-1",
        "at": route["at"],
        "target": route["target"],
        "waves": current,
    }
    for side, p in selected.items():
        if not p:
            result[side] = {"state": "no_confluence"}
            continue
        stats = {}
        folds = []
        for name, part in [
            ("train", records[:cut]),
            ("recent", records[cut:]),
            ("all", records),
        ]:
            fixed = [r[side]["fixed"] for r in part]
            stats[name] = freq([z["label"] for z in fixed])
            failures = [
                z["low" if side == "support" else "high"]
                for z in fixed
                if z["label"] == ("down" if side == "support" else "up")
            ]
            stats[name]["failure_median"] = (
                p["price"] * np.median(failures) if failures else None
            )
            folds.append(
                [
                    (z["x"], z["native"]["label"])
                    for r in part
                    if (z := r[side])["native"] and z["native"]["label"] in CLASSES
                ]
            )
        result[side] = {
            "level": p,
            "fixed": stats,
            "model": evaluate(folds[0], folds[1], vector(ref, p)),
            "events": [dict(start=r["start"], **r[side]["fixed"]) for r in records],
        }
    result = clean(result)
    return {"payload": result, "checksum": digest(result)}
