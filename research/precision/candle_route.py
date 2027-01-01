"""Standalone BTCUSDT closed-candle research. No account or order API."""

import itertools
import json
import math
import os
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from client import COLS, HOUR, STEPS, M, clean, kst, np, pd
from elliott import complete
from freeze import choose, digest
from neutral import freeze_matches, RULE, ORDER, consensus
from integrated import TECH, technical_values
from technical import analyze

CORE = ("15m", "1h", "4h", "1d")
DAY = 24 * HOUR
N = 360
STEP = 2 * DAY
LIMIT = 1000
ROOT = "https://fapi.binance.com/"
CACHE = Path(os.environ.get("ROUTE_CACHE", "/tmp/candle-route-btc"))
CACHE.mkdir(exist_ok=True, parents=True)


def get(path):
    for i in range(4):
        try:
            with urllib.request.urlopen(ROOT + path, timeout=15) as f:
                return json.load(f)
        except OSError as exc:
            if getattr(exc, "code", 0) in (418, 429):
                raise
            if i == 3:
                raise
            time.sleep(1 + i)


def chunk(job):
    tf, end, n = job
    path = CACHE / f"{tf}-{end}-{n}.json"
    if path.exists():
        rows = json.loads(path.read_text())
    else:
        rows = get(
            f"fapi/v1/klines?symbol=BTCUSDT&interval={tf}&endTime={end - 1}&limit={n}"
        )
    step = STEPS[tf]
    if len(rows) != n or any(
        r[0] != end - (n - i) * step or r[6] != r[0] + step - 1
        for i, r in enumerate(rows)
    ):
        raise ValueError(f"incomplete {job}")
    if not path.exists():
        path.write_text(json.dumps(rows))
    return [[float(r[j]) for j in (0, 1, 2, 3, 4, 5, 7, 9)] for r in rows]


def load(at, client=None, *, symbol="BTC", screen=False):
    if symbol != "BTC" and client is None:
        raise ValueError("symbol requires data client")
    jobs = [("1m", at, 250), ("5m", at, 250)]
    if screen:
        jobs = []
    days = 764
    if screen and symbol != "BTC":
        end = at // DAY * DAY
        daily = client.data([["b", symbol, "1d", end, 765]])[0]
        if not daily or len(daily) < 250:
            raise ValueError("insufficient_daily_history")
        if any(row[0] != end - (len(daily)-i)*DAY for i,row in enumerate(daily)):
            raise ValueError("daily_gap")
        # Exclude the first, potentially partial listing day.
        days = len(daily) - 1
    for tf, step in STEPS.items():
        if tf not in CORE:
            continue
        end = at // step * step
        count = N * STEP // step + (504 if tf == "15m" else 250)
        if screen:
            count = 250 if tf == "1d" else min(count, days * DAY // step)
        for i in range(0, count, LIMIT):
            jobs.append((tf, end - i * step, min(LIMIT, count - i)))
    data = {k: [] for k in STEPS}
    with ThreadPoolExecutor(5) as pool:
        for i, (job, rows) in enumerate(
            zip(
                jobs,
                fetch_batches(client, jobs, symbol) if client else pool.map(chunk, jobs),
                strict=True,
            )
        ):
            if i % 100 == 0:
                print(i, len(jobs), flush=True)
            data[job[0]].extend(rows)
    return {
        k: pd.DataFrame(v, columns=COLS).sort_values("t").reset_index(drop=True)
        for k, v in data.items()
    }


def features(data, at, frames_used=CORE):
    frames = {}
    for tf in frames_used:
        step=STEPS[tf]
        d = data[tf]
        end = at // step * step
        pos = d.t.searchsorted(end)
        n = 500 if tf == "15m" else 250
        sample = d.iloc[pos - n : pos]
        if len(sample) != n or not np.array_equal(
            sample.t.to_numpy(), end - step * np.arange(n, 0, -1)
        ):
            raise ValueError("gap")
        frames[tf] = clean(analyze(sample, tf))
    return frames


def groups(frames, *, include_taker=True):
    result = {}
    for tf, frame in frames.items():
        for family, keys in TECH.items():
            g = {}
            for key in keys.split():
                if key == "elliott":
                    wave = frame[key]
                    if wave["state"] == "판별 유보" and wave["count"] is None:
                        g[key] = [0.0]
                        continue
                    if not complete(wave):
                        raise ValueError("invalid wave")
                g[key] = technical_values(key, frame, tf)
            if family == "volume" and include_taker:
                g["taker_share"] = [float(frame["taker_share"]) * 4]
            result[tf + "/" + family] = g
    return result


def cost(current, old):
    from integrated import distance

    if current.keys() != old.keys():
        raise ValueError("missing group")
    costs = []
    for name in sorted(current):
        if name.endswith("/wave"):
            a = current[name]["elliott"]
            b = old[name]["elliott"]
            if len(a) == 1 or len(b) == 1:
                costs.append(0.0 if a == b else 2.0)
                continue
        costs.append(distance({name: current[name]}, {name: old[name]})[name])
    return math.sqrt(math.fsum(v * v for v in costs) / len(costs))


def checkpoints(at):
    midnight = (at + 9 * HOUR) // DAY * DAY - 9 * HOUR
    return [
        (midnight + h * HOUR - at) // M
        for h in (23, 33, 47)
        if midnight + h * HOUR > at
    ]


def shape(data, at, frames=CORE):
    """Only trailing prices enter the first pass, even for the live anchor."""
    out = {}
    for tf in frames:
        step = STEPS[tf]
        end = at // step * step
        frame = data[tf]
        pos = frame.t.searchsorted(end)
        sample = frame.iloc[max(0, pos - 73):pos]
        if not np.array_equal(sample.t.to_numpy(), end - np.arange(73, 0, -1) * step):
            raise ValueError("shape gap")
        close = sample.c.to_numpy(dtype=float)
        if not (np.isfinite(close).all() and (close > 0).all()):
            raise ValueError("shape price")
        lag = np.array([1, 3, 6, 12, 24, 48, 72])
        vol = max(1e-6, np.diff(np.log(close)).std(ddof=1))
        out[tf] = np.log(close[-1] / close[-1 - lag]) / (vol * np.sqrt(lag))
    return out


def shape_pool(data, at):
    now = shape(data, at)
    candidates = []
    missing = 0
    for j in range(2, 2 * N + 1):
        t = at - j * DAY
        if t < at - 90 * DAY < t + STEP:
            continue
        try:
            old = shape(data, t)
            errors = {tf: float(np.sqrt(np.mean((now[tf] - old[tf]) ** 2))) for tf in CORE}
        except (ValueError, KeyError, ArithmeticError):
            missing += 1
            continue
        if all(v <= 1.75 for v in errors.values()):
            candidates.append((t, errors))
    return tuple(candidates), missing


def peers(data, at):
    pool, skipped = shape_pool(data, at)
    locked = freeze_matches(pool,at)
    current = features(data, at)
    now = groups(current)
    distances = dict(pool)
    train, recent = [], []
    rejected = []
    for cohort, accepted in zip(locked,(train,recent)):
        for score,t in cohort:
            try:
                technical = cost(now, groups(features(data, t)))
            except (ValueError, TypeError, KeyError, ArithmeticError):
                skipped += 1
                technical = None
            if technical is not None and technical <= 1.75:
                accepted.append((score, t))
            else:
                rejected.append(t)
    proof = dict(rule="shape-overlap-1", count=len(pool), checksum=digest(pool),
                 protocol=RULE, order=ORDER, locked=locked, lock_digest=digest(locked),
                 rejected=rejected, peer_digest=digest([train,recent]),
                 selected=[dict(at=t, rmse=distances[t]) for _,t in train+recent])
    return current, (train, recent), skipped, proof


def replay(data, at):
    minutes = checkpoints(at)
    current, (train, recent), skipped, proof = peers(data, at)
    result = {
        "rule": "fractal-first-1",
        "market": "b:BTC",
        "at": at,
        "minutes": minutes,
        "target": at + minutes[-1] * M,
        "frames": current,
        "train_peers": train,
        "recent_peers": recent,
        "skipped": skipped,
        "shape_selection": proof,
        "state": "insufficient",
        "route": None,
        "points": [],
    }
    if train or recent:
        c = data["15m"].set_index("t").c
        if proof.get("protocol") == RULE:
            outcomes = [float(c.loc[t+45*M]/c.loc[t-15*M]-1) for _,t in train+recent]
            result["hourly"] = consensus(outcomes[:len(train)], outcomes[len(train):])
    if len(train) >= 30 and len(recent) >= 10:
        d = data["15m"].set_index("t").c
        paths = []
        for _, t in train + recent:
            prices = [d.loc[t + m * M - 15 * M] for m in [0, *minutes]]
            paths.append([p / prices[0] for p in prices[1:]])
        result["ratios"] = paths
        result.update(
            choose(np.round(paths, 12), len(train), minutes, current["15m"]["close"])
        )
    return clean(result)


def fetch_batches(client, jobs, symbol="BTC"):
    for start in range(0, len(jobs), 6):
        begin = time.monotonic()
        batch = jobs[start : start + 6]
        queries = [["b", symbol, tf, end, n] for tf, end, n in batch]
        values = client.data(queries)
        for q, rows in zip(queries, values, strict=True):
            if not rows:
                rows = client.data([q])[0]
            _, _, tf, end, n = q
            if (
                not rows
                or len(rows) != n
                or any(r[0] != end - (n - i) * STEPS[tf] for i, r in enumerate(rows))
            ):
                raise ValueError("missing Binance history " + tf)
            yield rows
        weight = sum(2 if n < 500 else 5 for _, _, n in batch)
        time.sleep(max(0, weight / 30 - (time.monotonic() - begin)))


def archive(report, client, at):
    # Keep research separate from the underlying execution gates.
    anchor = at // (15 * M) * (15 * M)
    from wave_audit import build, trailing, get_paths
    from conditional import validate
    from traded_profile import verify, read_tape, gate, render
    original = client.post(op="candle_baseline", at=anchor)
    if original is not None:
        if original["candle_route"]["data"]["at"] != anchor:
            raise ValueError("wrong 15m baseline")
        for key in ("candle_route", "wave_audit", "conditional", "fractal_first",
                    "wave_actuals", "weighted", "candle_baseline_run"):
            report[key] = original[key]
        return
    data=load(anchor,client)
    from pair import evaluate
    pair = evaluate(data,anchor)
    from weighted import review
    report["weighted"] = {"b:BTC": review(data, pair)}
    route=replay(data,anchor)
    route["pair"] = pair
    route["aux_frames"]=features(data,anchor,("1m","5m"))
    paths=list(get_paths(route,client))
    report["wave_audit"]=build(route,data,client,paths)
    report["conditional"]=validate(route,data,paths)
    check = verify(route,report["conditional"]["payload"],read_tape(client,anchor))
    if pair["side"] == "WAIT":
        check["blockers"].append("pair/no_consensus")
    report["fractal_first"]=dict(payload=check,checksum=digest(check))
    gate(report["wave_audit"],check)
    report["wave_actuals"]=trailing(client,anchor)
    btc = next((x for x in report["candidates"] if x["market"] == "b:BTC"), {})
    fields = [
        "depth",
        "imbalance",
        "book_at",
        "funding",
        "oi",
        "oi_price",
        "long_short",
        "top_accounts",
        "top_positions",
        "taker_ratio",
        "basis",
        "live",
    ]
    aux = {k: btc.get("metrics", {}).get(k) for k in fields}
    report["candle_route"] = {
        "data": route,
        "checksum": digest(route),
        "auxiliary": aux,
    }
    report["markdown"]+="\n\n"+render(report["wave_audit"],check)+"\n"
    report["markdown"] += f"\n4시간·30분 독립 프랙탈 · {kst(pair['at'])} 기준 다음 1시간 · {pair['side']} (후보)\n"
    print(
        "fractal-first-1",
        kst(anchor),
        route["state"],
        len(route["train_peers"]),
        len(route["recent_peers"]),
        flush=True,
    )


def spaced(batch, cap):
    keep = []
    for score, t in sorted(batch):
        if all(abs(t - s) >= STEP for _, s in keep):
            keep.append((score, t))
            if len(keep) == cap:
                break
    return keep


def historical_example(payload):
    """One past training member. Never assign this example to future dates."""
    if not payload.get("train"):
        raise ValueError("no training set")
    counts = payload["train"]
    winners = [s for s, n in counts.items() if n == max(counts.values())]
    if len(winners) != 1:
        raise ValueError("no unique training mode")
    code = winners[0]
    members = []
    for (_, t), row in zip(payload["train_peers"], payload["ratios"]):
        p = [1.0, *row]
        observed = "".join(
            "U" if y / x - 1 > 0.0008 else "D" if y / x - 1 < -0.0008 else "F"
            for x, y in itertools.pairwise(p)
        )
        if observed == code:
            members.append((row, t))
    if len(members) != counts[code]:
        raise ValueError("inconsistent archive")
    row, t = min(
        members,
        key=lambda item: (
            math.fsum(
                abs(a - b) for other, _ in members for a, b in zip(item[0], other)
            ),
            item,
        ),
    )
    return code, t, row
