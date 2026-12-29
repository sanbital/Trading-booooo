"""BTC pair research only. Two independently frozen price cohorts."""

from client import HOUR, STEPS, clean, np
from neutral import consensus, freeze_matches
from freeze import digest

RULE = "btc-pair-4h-30m-1"
PAIR = ("4h", "30m")


def aggregate(frame):
    step = STEPS["30m"]
    if not np.all(np.diff(frame.t) == STEPS["15m"]) or (frame.t % STEPS["15m"]).any():
        raise ValueError("non-contiguous 15m bars")
    grouped = frame.groupby(frame.t // step)
    bars = grouped.agg(
        dict(
            t="min", o="first", h="max", l="min", c="last", v="sum", q="sum", buy="sum"
        )
    )
    return bars[grouped.size() == 2].reset_index(drop=True)


def lock(data, at, tf, days=720):
    from candle_route import shape, DAY

    current = shape(data, at, (tf,))[tf]
    pool = []
    for days in range(2, days + 1):
        if days == 91:
            continue
        t = at - days * DAY
        past = shape(data, t, (tf,))[tf]
        error = float(np.sqrt(np.mean((current - past) ** 2)))
        if error <= 1.75:
            pool.append((t, error))
    return freeze_matches(pool, at, scalar=True)


def validate(data, at, tf, locked):
    from candle_route import features, groups, cost

    def profile(t):
        return groups(features(data, t, (tf,)))

    now = profile(at)
    accepted = [[], []]
    for batch, keep in zip(locked, accepted):
        for _, t in batch:
            try:
                if cost(now, profile(t)) <= 1.75:
                    keep.append(t)
            except (ValueError, TypeError, ArithmeticError, KeyError):
                continue
    return accepted


def resolve(a, b):
    return {1: "LONG", -1: "SHORT"}.get(a, "WAIT") if a == b else "WAIT"


def evaluate(data, anchor, *, listed_only=False):
    at = anchor // HOUR * HOUR
    sample = {**data, "30m": aggregate(data["15m"])}
    if listed_only:
        from candle_route import DAY

        windows = {
            tf: min(720, (len(sample[tf]) - 73) * STEPS[tf] // DAY) for tf in PAIR
        }
        locked = {tf: lock(sample, at, tf, windows[tf]) for tf in PAIR}
    else:
        locked = {tf: lock(sample, at, tf) for tf in PAIR}
    cohorts = {tf: validate(sample, at, tf, locked[tf]) for tf in PAIR}
    closes = data["1h"].set_index("t").c
    results = {}
    for tf in PAIR:
        batches = cohorts[tf]
        stats = consensus(
            *[
                [float(closes.loc[t] / closes.loc[t - HOUR] - 1) for t in batch]
                for batch in batches
            ]
        )
        stats.update(locked=digest(locked[tf]), starts=batches)
        results[tf] = stats
    side = resolve(*(results[tf]["direction"] for tf in PAIR))
    result = dict(rule=RULE, at=at, minutes=60, frames=results, side=side)
    if listed_only:
        result["lookback_days"] = windows
    return clean(result)
