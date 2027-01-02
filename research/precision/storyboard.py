"""Ordered pullback/extension challenger. No execution or promotion authority."""

from itertools import pairwise

import numpy as np

from fractal100 import structure

VERSION = "storyboard-1"


def match_distance(b, idx, shape):
    j = idx[:, None] - np.arange(100)
    vol = np.log1p(b.v.to_numpy()[j])
    prev = b.c.to_numpy()[j - 1]
    tr = np.maximum(b.h.to_numpy()[j], prev) - np.minimum(b.l.to_numpy()[j], prev)

    def diff(x):
        z = (x - x.mean(1, keepdims=True)) / np.maximum(x.std(1, keepdims=True), 1e-9)
        return np.sqrt(((z - z[0]) ** 2).mean(1))

    return 0.65 * shape + 0.20 * diff(vol) + 0.15 * diff(tr / prev)


def context(b, price, atr):
    s = structure(b, price)
    # Confirm local pivots only after two more complete bars. Collapse repeated sides.
    c = b.c.to_numpy()
    piv = []
    for i in range(2, len(c) - 2):
        w = c[i - 2 : i + 3]
        side = int(w.argmax() == 2) - int(w.argmin() == 2)
        if not side:
            continue
        if piv and piv[-1][1] == side:
            if side * (c[i] - c[piv[-1][0]]) > 0:
                piv[-1] = (i, side)
        else:
            piv.append((i, side))
    legs = [(j - i, abs(c[j] - c[i]) / atr) for (i, _), (j, _) in pairwise(piv)][-8:]
    levels = dict(
        fib=list(s["fib"].values()),
        volume=s["hvn"],
        trend=s["lines"],
        wave=[v for _, v in s["wave"]["points"]],
        swing=[c[i] for i, _ in piv[-9:]],
    )
    return dict(
        legs=legs,
        elapsed=len(c) - 1 - piv[-1][0] if piv else 0,
        levels=levels,
        wave=s["wave"]["label"],
    )


def events(path, plan):
    side = plan["side"]
    low, high = plan["zone"]
    turn = None
    for hour, (hi, lo, close) in enumerate(path, 1):
        reached = hi >= plan["target"] if side == 1 else lo <= plan["target"]
        if side * (close - plan["off"]) < 0:
            return "invalid"
        if reached:
            if turn is None:
                return "unordered"
            return (
                "hit"
                if abs(hour - plan["end_hour"]) <= 2
                and abs(turn - plan["turn_hour"]) <= 2
                else "untimed"
            )
        if turn is None and hi >= low and lo <= high:
            turn = hour
    return "expired"


def plan(paths, days, price, atr, ctx):
    # Training only. One vote per analogue, no filtering by eventual success.
    paths = paths[:10]
    moves = (paths[:, :, 2] - price) / atr
    ends = np.abs(moves).argmax(1)
    peak = moves[np.arange(len(paths)), ends]
    side = int(np.sign(np.sign(peak).sum()))
    n = int((side * peak > 0).sum())
    out = dict(votes=n, side=side, days=days[:10], status="weak")
    if n < 7 or np.median(side * peak) < 0.8:
        return out
    turns = []
    for i, end in enumerate(ends):
        if side * peak[i] <= 0 or end == 0:
            continue
        t = (side * moves[i, :end]).argmin()
        if side * moves[i, t] < 0:
            turns.append((i, t, moves[i, t]))
    out["status"] = "no_cluster"
    options = []
    for i, t, x in turns:
        group = [k for k, u, y in turns if abs(y - x) <= 0.45 and abs(u - t) <= 2]
        if len(group) < 3:
            continue
        z = price + x * atr
        off = z - side * 0.72 * atr
        p = dict(
            side=side,
            turn_hour=t + 1,
            end_hour=ends[i] + 1,
            zone=[z - 0.12 * atr, z + 0.12 * atr],
            target=price + peak[i] * atr,
            off=off,
        )
        if events(paths[i], p) != "hit":
            continue
        evidence = {}
        for key, level in (("turn", z), ("end", p["target"])):
            evidence[key] = [
                k
                for k, vs in ctx["levels"].items()
                if any(abs(v - level) <= 0.45 * atr for v in vs)
            ]
        duration = ends[i] - t
        size = abs(peak[i] - x)
        time_votes = sum(
            any(abs(duration - a * r) <= 2 for r in (0.618, 1, 1.618))
            for a, _ in ctx["legs"]
        )
        size_votes = sum(abs(size - b) <= 0.45 for _, b in ctx["legs"])
        rank = (
            len(group),
            sum(map(len, evidence.values())),
            time_votes,
            size_votes,
            -i,
        )
        options.append(
            (
                rank,
                dict(
                    **p,
                    day=days[i],
                    hlc=paths[i],
                    confluence=evidence,
                    time_votes=time_votes,
                    size_votes=size_votes,
                    cluster=len(group),
                ),
            )
        )
    if options:
        out.update(max(options, key=lambda pair: pair[0])[1], status="issued")
    return out


def seasonal_paths(data, days, paths):
    """Scale hourly returns by typical weekly range, excluding recent validation."""
    sample = data[-90 * 24 - 100 * 168 : -90 * 24]
    ranges = np.log(sample[:, 0] / sample[:, 1]).reshape(100, 168)
    # Sample starts at forecast hour minus 90 days and 100 whole weeks.
    profile = np.maximum(np.median(ranges, axis=0), 1e-9)
    slots = (90 * 24 + np.arange(48)) % 168
    past = (slots - np.array(days)[:, None] * 24) % 168
    ratio = np.clip(profile[slots] / profile[past], 0.5, 2)
    origin = data[-1, 2]
    prev = np.column_stack([np.full(len(days), origin), paths[:, :-1, 2]])
    changes = np.log(paths / prev[:, :, None]) * ratio[:, :, None]
    before = np.column_stack(
        [np.zeros(len(days)), np.cumsum(changes[:, :-1, 2], axis=1)]
    )
    return origin * np.exp(changes + before[:, :, None])


def consensus(paths, atr):
    """Minimum mean loss over real analogues, including order and timing."""
    hi = paths[:, :, 0].argmax(1)
    lo = paths[:, :, 1].argmin(1)

    def delta(x):
        return np.abs(x[:, None] - x[None, :])

    loss = delta(paths[:, :, 2]).mean(2) / atr
    loss += (delta(hi) + delta(lo)) / paths.shape[1]
    order = np.sign(hi - lo)
    loss += (delta(order) != 0) | (order[:, None] == 0)
    return int(loss.mean(1).argmin())
