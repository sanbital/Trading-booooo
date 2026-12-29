"""No hypothesis input. Rank closed price paths, lock, validate, then read outcomes."""

import math
from collections import Counter

RULE = "neutral-fractal-1"
ORDER = (
    "closed_prices",
    "freeze_matches",
    "technical_validation",
    "freeze_peers",
    "read_outcomes",
    "infer_direction",
    "risk_gates",
)
FRAMES = ("15m", "1h", "4h", "1d")


def rank(errors):
    if not all(0 <= errors[k] <= 1.75 for k in FRAMES):
        raise ValueError("invalid shape")
    return math.sqrt(math.fsum(errors[k] ** 2 for k in FRAMES) / len(FRAMES))


def freeze_matches(pool, at, *, scalar=False):
    day = 86400000
    batches = [[], []]
    for t, errors in pool:
        if not 2 * day <= at - t <= 720 * day or 90 * day < at - t < 92 * day:
            raise ValueError("unsafe window")
        score = float(errors) if scalar else rank(errors)
        if not 0 <= score <= 1.75:
            raise ValueError("invalid shape")
        batches[int(t >= at - 90 * day)].append((score, t))
    locked = []
    for batch, cap in zip(batches, (70, 30)):
        keep = []
        for score, t in sorted(batch):
            if all(abs(t - u) >= 2 * day for _, u in keep):
                keep.append((score, t))
            if len(keep) == cap:
                break
        locked.append(tuple(keep))
    return tuple(locked)


def frequencies(returns):
    if not all(math.isfinite(x) for x in returns):
        raise ValueError("invalid return")
    counts = Counter(1 if x > 0.0008 else -1 if x < -0.0008 else 0 for x in returns)
    values = [counts[k] for k in (1, 0, -1)]
    winner = 1 - values.index(max(values)) if values.count(max(values)) == 1 else None
    return values, winner


def consensus(train, recent):
    a, x = frequencies(train)
    b, y = frequencies(recent)
    direction = x if len(train) >= 30 and len(recent) >= 10 and x == y else None
    return dict(rule=RULE, train=a, recent=b, direction=direction)


def infer(d, ids, cut, hours):
    outcomes = [float(d.c.iloc[i + hours] / d.c.iloc[i] - 1) for i in ids]
    proof = consensus(outcomes[:cut], outcomes[cut:])
    side = {1: "LONG", -1: "SHORT"}.get(proof["direction"], "WAIT")
    return side, proof
