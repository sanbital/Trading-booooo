"""Point-in-time matching. Never read trade results or forward returns to select peers."""

import math
from collections import Counter
from datetime import datetime

from client import HOUR, POLICY, STEPS, clean, kst, np
from elliott import complete
from neutral import RULE, FRAMES as CORE, rank

CFG = POLICY["matching"]
FRAMES = POLICY["frames"]
TECH = {
    "fib": "fib_retracement fib_extension fib_time",
    "gann": "gann_fan gann_eighths gann_time",
    "profile": "poc vah val hvn lvn vwap anchored_vwap",
    "structure": "support resistance previous_extremes swing_structure",
    "pattern": "trendline channel reversal breakout false_breakout patterns candles volume_breakout",
    "momentum": "ema ema_slope ema_distance rsi macd bollinger atr adx stoch_rsi obv divergence",
    "volume": "volume turnover relative_volume turnover_growth",
    "wave": "elliott",
    "path": "trajectory",
}
PRICE = set(
    "fib_retracement fib_extension gann_fan gann_eighths poc vah val hvn lvn vwap anchored_vwap support resistance previous_extremes channel ema bollinger".split()
)
BOOK = "liquidity stop_clusters liquidations depth imbalance slippage".split()
FLOW = POLICY["checklist"]["11_선물수급"]
ENV = POLICY["checklist"]["12_시장환경"]
REL = POLICY["checklist"]["13_상대강도"]


def numeric(x):
    if type(x) not in (bool, int, float) or not math.isfinite(x):
        raise ValueError("invalid number")
    return float(x)


def flat(x):
    if isinstance(x, dict) and x:
        return [y for k in sorted(x, key=str) for y in flat(x[k])]
    if isinstance(x, list) and x:
        return [y for item in x for y in flat(item)]
    return [numeric(x)]


def slog(x):
    return math.copysign(math.log1p(abs(x)), x)


def technical_values(k, f, tf):
    v = f[k]
    c, atr = numeric(f["close"]), numeric(f["atr"])
    if c <= 0 or atr <= 0:
        raise ValueError("price")
    if k == "trajectory":
        return flat(v)
    if k == "elliott":
        if not complete(v):
            raise ValueError("unresolved")
        w = v["count"]
        r = w["ratios"]
        return [
            1 if w["direction"] == "상승" else -1,
            w["legs"] / 2,
            (w["reference"] - c) / atr,
            r["wave2"] * 2,
            r.get("wave3_vs_1", 0),
            2 * r.get("wave4", 0),
            r.get("wave5_vs_1", 0),
        ]
    if k in ("fib_time", "gann_time"):
        # Compare offsets to each observation, never calendar dates.
        stamp = lambda x: datetime.strptime(x, "%Y-%m-%d %H:%M")
        bars = [
            (stamp(t) - stamp(f["closed"])).total_seconds() * 1000 / STEPS[tf]
            for t in v
        ]
        if len(bars) != 3:
            raise ValueError("cycles")
        return [slog(x) for x in bars]
    if k in ("candles", "patterns") and set(v) != set(POLICY[k]):
        raise ValueError(k)
    if k in ("ema", "ema_slope", "ema_distance") and set(map(int, v)) != set(
        POLICY["required_ema"]
    ):
        raise ValueError(k)
    if k == "candles":
        return [
            numeric(v[x]) / atr if x.endswith("_wick") else numeric(v[x]) * 2
            for x in POLICY[k]
        ]
    vals = flat(v)
    if k in PRICE:
        return [slog((x - c) / atr) for x in vals]
    if k in ("macd", "ema_slope", "trendline"):
        return [x / atr for x in vals]
    if k == "ema_distance":
        return [slog(x * c / atr) for x in vals]
    if k == "atr":
        return [math.log(atr / c)]
    if k in ("rsi", "adx"):
        return [x / 25 for x in vals]
    if k == "obv":
        return [slog(vals[0] / max(numeric(f["volume"]), 1e-12))]
    if k in ("volume", "turnover", "relative_volume", "turnover_growth"):
        return list(map(slog, vals))
    return [2 * x for x in vals]


def context_values(k, m):
    v = m[k]
    if v is None or v == {} or v == [] or v == "":
        raise ValueError(k)
    if k in ("liquidity", "stop_clusters"):
        return [100 * (x / m["live"] - 1) for x in flat(v)]
    if k == "liquidations":
        return [
            float(v["scope"].startswith("OKX")),
            slog(v["n"]),
            v["longs"] / v["n"],
            100 * (v["peak_prices_by_contracts"][0][0] / m["live"] - 1),
        ]
    if k == "squeeze":
        return [{"long risk": 1, "short risk": -1, "mixed": 0}[v]]
    if k in ("nasdaq_futures", "dxy"):
        return [20 * math.log(numeric(v["price"] if isinstance(v, dict) else v))]
    if k in ("us_calendar", "fomc_rates_cpi_jobs"):
        events = v["events"] if isinstance(v, dict) else v
        if isinstance(events, str) and v["scheduled"] == 0:
            return [0, 0]
        return [
            slog(len(events)),
            sum(
                (e.get("impact") if isinstance(e, dict) else e[2]) == "High"
                for e in events
            ),
        ]
    if k == "news":
        text = " ".join(item[1].lower() for item in v)
        return [
            len(v) / 4,
            *[
                text.count(s)
                for s in (
                    "bitcoin",
                    "etf",
                    "fed",
                    "inflation",
                    "hack",
                    "liquidat",
                    "rally",
                    "crash",
                )
            ],
        ]
    if k == "exchange_search":
        return [
            0 if v["rank"][s] == "outside_board" else 2 / math.sqrt(v["rank"][s])
            for s in ("1", "56", "8453", "CT_501")
        ]
    if k == "community":
        if "vote_up_pct" in v:
            return [1, v["vote_up_pct"] / 25, 0]
        return [0, 0, slog(v["watchlist_users"]) / 5]
    if k == "sector_flow":
        return [slog(v["estimated_24h_taker_delta_usdt"]) / 5]
    if k == "unlocks":
        listed = v["listed"]
        return [
            len(listed) if isinstance(listed, list) else 0,
            v["supplementary_count"],
        ]
    if k == "listing_project_events":
        matches = v["matches"]
        return [len(matches) if isinstance(matches, list) else 0]
    if k == "sector_rank":
        return [v["rank"] / v["total"]]
    if k == "oi_price":
        return [v["oi_change"] * 20, v["price_change"] * 20]
    if k == "relative_returns" and set(map(int, v)) != set(POLICY["relative_minutes"]):
        raise ValueError(k)
    if k in ("depth", "oi", "total2", "total3", "cvd"):
        return [slog(x) for x in flat(v)]
    scale = {
        "btc_dominance": 0.2,
        "usdt_dominance": 0.5,
        "fear_greed": 0.04,
        "funding": 10000,
        "basis": 1000,
        "slippage": 10000,
        "relative_returns": 20,
        "ratio_trend": 1000,
        "eth_btc": 100,
    }
    return [scale.get(k, 1) * x for x in flat(v)]


def signature(market, frames, metrics, at):
    """The same encoder supplies the live query and future historical records."""
    groups = {}
    missing = []

    def add(name, keys, fn):
        values = {}
        for key in keys:
            try:
                vals = fn(key)
                values[key] = [round(numeric(x), 7) for x in vals]
            except (
                KeyError,
                ValueError,
                TypeError,
                ArithmeticError,
                IndexError,
                AttributeError,
            ):
                missing.append(name + "/" + key)
        groups[name] = values

    for tf in FRAMES:
        f = clean(frames.get(tf, {}))
        if f.get("closed") != kst(at // STEPS[tf] * STEPS[tf]):
            missing.append(tf + "/closed")
        for name, keys in TECH.items():
            if name == "volume" and market.startswith("b:"):
                keys += " taker_share"
            add(tf + "/" + name, keys.split(), lambda k: technical_values(k, f, tf))
    m = clean(metrics)
    if m.get("freshness") is not True:
        missing.append("freshness")
    for name, keys in [
        ("book", BOOK),
        ("flow", FLOW),
        ("environment", ENV),
        ("relative", REL),
    ]:
        if market.startswith("u:"):
            keys = [k for k in keys if k != "liquidations"]
        if name == "relative" and market.endswith(":BTC"):
            continue
        add(name, keys, lambda k: context_values(k, m))
    return dict(
        method=CFG["method"], market=market, at=at, missing=missing, groups=groups
    )


def distance(now, old):
    # Equal weight per indicator inside a family, then per family and frame.
    if now.keys() != old.keys():
        raise ValueError("groups")
    result = {}
    for name, values in sorted(now.items()):
        prev = old[name]
        if not values or values.keys() != prev.keys():
            raise ValueError("fields")
        costs = []
        for k, a in sorted(values.items()):
            b = prev[k]
            if not a or len(a) != len(b):
                raise ValueError("shape")
            costs.append(
                sum((numeric(x) - numeric(y)) ** 2 for x, y in zip(a, b)) / len(a)
            )
        result[name] = math.sqrt(math.fsum(costs) / len(costs))
    return result


def archive(client, market, at):
    cursor = 0
    while True:
        rows = client.post(op="analogues", market=market, until=int(at), cursor=cursor)
        if not isinstance(rows, list):
            raise ValueError("archive response")
        if not rows:
            return
        for row in rows:
            if row["id"] <= cursor:
                raise ValueError("archive cursor")
            cursor = row["id"]
            yield row
        if len(rows) < 100:
            return


def match(d, at, current, benchmark, rows):
    if (
        current.get("missing")
        or benchmark.get("missing")
        or current.get("at") != at
        or benchmark.get("at") != at
        or current.get("method") != CFG["method"]
        or benchmark.get("method") != CFG["method"]
        or benchmark.get("market") != current["market"][:2] + "BTC"
    ):
        rows = ()
    threshold = POLICY["thresholds"]
    split = at - CFG["holdout_days"] * 24 * HOUR
    market = current["market"]
    lookup = {int(t) + HOUR: i for i, t in enumerate(d.t)}
    rejected = Counter()
    pool = []
    seen = 0
    for row in rows:
        seen += 1
        try:
            saved = row["saved_ms"]
            start = ((saved + HOUR - 1) // HOUR) * HOUR
            before = row["asset"]
            btc = row["btc"]
            if (
                not 0 <= saved - before["at"] <= threshold["max_age_minutes"] * 60000
                or btc["at"] != before["at"]
            ):
                raise ValueError("timestamp")
            if any(
                old["method"] != CFG["method"]
                or old["missing"]
                or old["market"] != live["market"]
                for live, old in [(current, before), (benchmark, btc)]
            ):
                raise ValueError("source")
            i = lookup.get(start)
            if (
                i is None
                or i + 48 >= len(d)
                or start + 120 * HOUR > at
                or start < split <= start + 48 * HOUR
            ):
                rejected["window"] += 1
                continue
            if not np.array_equal(
                d.t.iloc[i : i + 49].to_numpy(), start - HOUR + np.arange(49) * HOUR
            ):
                rejected["gap"] += 1
                continue
            if market == benchmark["market"] and before != btc:
                raise ValueError("benchmark mismatch")
            paths = [tf + "/path" for tf in CORE]
            def path_score(live, old):
                a,b = [{k:x["groups"][k] for k in paths} for x in (live,old)]
                return rank({k.split("/")[0]:v for k,v in distance(a,b).items()})
            score = max(path_score(current,before),path_score(benchmark,btc))
            pool.append((score, start, i, row["run_id"], before, btc))
        except (KeyError, ValueError, TypeError, ArithmeticError, AttributeError):
            rejected["invalid"] += 1
    groups = [[], []]
    for item in sorted(pool, key=lambda x: x[:4]):
        group = int(item[1] >= split)
        if len(groups[group]) >= CFG["caps"][group]:
            continue
        if any(
            abs(x[1] - item[1]) < threshold["min_gap_hours"] * HOUR
            for x in groups[0] + groups[1]
        ):
            rejected["overlap"] += 1
            continue
        groups[group].append(item)
    locked_runs = [item[3] for batch in groups for item in batch]
    validated = [[], []]
    for batch, accepted in zip(groups, validated):
        for score,start,i,run_id,before,btc in batch:
            try:
                costs = distance(current["groups"], before["groups"])
                if market != benchmark["market"]:
                    costs.update({"btc:"+k:v for k,v in
                                  distance(benchmark["groups"], btc["groups"]).items()})
                if max(costs.values()) > threshold["max_distance"]:
                    rejected["distance"] += 1
                    continue
                accepted.append((score,start,i,run_id,costs))
            except (KeyError, ValueError, TypeError, ArithmeticError, AttributeError):
                rejected["invalid"] += 1
    groups = validated
    chosen = groups[0] + groups[1]
    indices = [x[2] for x in chosen]
    proof = dict(
        method=CFG["method"],
        market=market,
        frames=FRAMES,
        seen=seen,
        protocol=RULE, locked_runs=locked_runs,
        rejected=dict(rejected),
        split=split,
        train=len(groups[0]),
        holdout=len(groups[1]),
        runs=[x[3] for x in chosen],
        starts=[x[1] for x in chosen],
        max_group=[max(x[4].values()) for x in chosen],
    )
    return (
        indices,
        len(groups[0]),
        dict(
            integrated=proof,
            features=list(chosen[0][4]) if chosen else [],
            distance=[x[0] for x in chosen],
            differences={
                k: float(np.mean([x[4][k] for x in chosen])) for k in chosen[0][4]
            }
            if chosen
            else {},
            regimes=dict(
                train=proof["train"],
                recent=proof["holdout"],
                up_24h=sum(
                    d.c.iloc[i - 1] > d.c.iloc[i - 25] for i in indices if i >= 25
                )
                if "c" in d
                else 0,
                down_24h=sum(
                    d.c.iloc[i - 1] < d.c.iloc[i - 25] for i in indices if i >= 25
                )
                if "c" in d
                else 0,
            ),
            split=kst(split),
        ),
    )


def ready(proof, market, at):
    try:
        n = proof["train"] + proof["holdout"]
        train = proof["train"]
        starts = proof["starts"]
        split = at - CFG["holdout_days"] * 24 * HOUR
        return (
            proof["method"] == CFG["method"]
            and proof["market"] == market
            and proof["frames"] == FRAMES
            and proof["split"] == split
            and proof["seen"] >= n
            and POLICY["thresholds"]["minimum_cases"] <= train <= CFG["caps"][0]
            and 10 <= proof["holdout"] <= CFG["caps"][1]
            and len(starts)
            == len(proof["runs"])
            == len(set(proof["runs"]))
            == len(proof["max_group"])
            == n
            and all(
                type(x) is int and x % HOUR == 0 and x + 120 * HOUR <= at
                for x in starts
            )
            and all(x + 48 * HOUR < split for x in starts[:train])
            and all(x >= split for x in starts[train:])
            and all(
                y - x >= POLICY["thresholds"]["min_gap_hours"] * HOUR
                for x, y in zip(sorted(starts), sorted(starts)[1:])
            )
            and all(
                0 <= numeric(v) <= POLICY["thresholds"]["max_distance"]
                for v in proof["max_group"]
            )
        )
    except (KeyError, TypeError, ValueError):
        return False


def select_history(client, d, current, benchmark):
    market = current["market"]
    at = current["at"]
    missing = list(current["missing"])
    if market != benchmark.get("market"):
        missing += ["BTC/" + x for x in benchmark.get("missing", ["unavailable"])]
    if (
        current["at"] != benchmark.get("at")
        or benchmark.get("market") != market[:2] + "BTC"
    ):
        missing.append("BTC/as_of")
    rows = () if missing else archive(client, market, at)
    ids, cut, m = match(d, at, current, benchmark, rows)
    m["integrated"]["missing"] = sorted(set(missing))
    m["integrated"]["state"] = (
        "incomplete"
        if missing
        else "ready"
        if ready(m["integrated"], market, at)
        else "collecting"
    )
    return ids, cut, m


def admitted(c):
    try:
        ref = c.get("replay") or c.get("benchmark")
        proof = c["metrics"]["integrated"]
        sig = c["observation"]
        return bool(
            sig["method"] == CFG["method"]
            and sig["market"] == c["market"]
            and sig["missing"] == []
            and proof["state"] == "ready"
            and proof["missing"] == []
            and ready(proof, c["market"], sig["at"])
            and ref["observations"] == proof["starts"]
            and ref["n"] == len(proof["starts"])
            and ref["scenario"]["train"]["n"] == proof["train"]
            and ref["scenario"]["holdout"]["n"] == proof["holdout"]
        )
    except (KeyError, TypeError):
        return False


def matched_windows(c, minute_rows, windows):
    """Run user-defined minute windows only on the selected, ordered cohort.

    minute_rows maps a proof start (UTC ms) to (last closed reference price,
    chronological [open time, high, low, close] rows). Windows end in elapsed
    minutes from that start, max 48h. No dropping failed rows or resampling.
    """
    from scenarios import window_replay

    if not admitted(c) or not windows:
        raise ValueError("unverified sample")
    proof = c["metrics"]["integrated"]
    starts = proof["starts"]
    end = windows[-1][0]
    if (
        type(end) is not int
        or not 0 < end <= 48 * 60
        or set(minute_rows) != set(starts)
    ):
        raise ValueError("cohort mismatch")
    live = numeric(c["metrics"]["live"])
    paths = []
    for start in starts:
        base, rows = minute_rows[start]
        rows = np.asarray(rows, float)
        if (
            numeric(base) <= 0
            or rows.shape != (end, 4)
            or not np.array_equal(rows[:, 0], start + 60000 * np.arange(end))
        ):
            raise ValueError("minute gap")
        paths.append(rows[:, 1:] * live / base)
    cut = proof["train"]
    from freeze import choose, seal, digest
    minutes = [w[0] for w in windows]
    replay = window_replay(paths, windows)
    ratios = np.round(np.asarray(paths)[:, np.array(minutes)-1, 2] / live, 12)
    result = choose(ratios, cut, minutes, live)
    result["windows"] = windows
    result["minute_data"] = digest(paths)
    return dict(
        route_lock=seal(c, minutes, result),
        starts=starts,
        all=replay,
        train=window_replay(paths[:cut], windows),
        holdout=window_replay(paths[cut:], windows),
    )
