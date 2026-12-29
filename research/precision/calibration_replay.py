"""Offline 1h screen labels. Use contiguous Binance frames, no order API."""

import math
import multiprocessing as mp

import numpy as np

from candle_route import DAY, features, groups, shape
from client import HOUR, STEPS
from empirical import inputs
from neutral import consensus, freeze_matches
from pair import resolve
from weighted import FRAMES, score


def init(frames):
    global data
    data = frames


def vector(job):
    tf, t = job
    current = groups(features(data, t, [tf]))
    row = []
    for k, v in sorted(current.items()):
        if k.endswith("/wave"):
            wave = v["elliott"]
            continue
        for name, a in sorted(v.items()):
            den = math.sqrt(len(v) * len(a))
            row.extend(x / den for x in a)
    return shape(data, t, [tf])[tf], row, wave if len(wave) > 1 else [0] * 7


def profiles(frames, tf, times):
    step = STEPS[tf]
    anchors, ix = np.unique(times // step * step, return_inverse=True)
    with mp.Pool(4, initializer=init, initargs=(frames,)) as pool:
        rows = pool.map(vector, [(tf, int(t)) for t in anchors], chunksize=32)
    return tuple(np.asarray(r)[ix.reshape(times.shape)] for r in zip(*rows))


def infer(times, arrays, prices):
    z, x, w = arrays
    result = {}
    for j in range(len(times) - 720):
        past = slice(j + 2, j + 721)
        err = np.sqrt(((z[past] - z[j]) ** 2).mean(2))
        for i, t in enumerate(times[j]):
            pool = [
                (int(t) - int(k + 2) * DAY, float(err[k, i]))
                for k in np.flatnonzero(err[:, i] <= 1.75)
                if k != 89
            ]
            locked = freeze_matches(pool, int(t), scalar=True)
            cohorts = []
            for batch in locked:
                ids = np.array([j + (int(t) - u) // DAY for _, u in batch], dtype=int)
                b = w[ids, i]
                wave = np.where(
                    (b[:, 0] == 0) ^ (w[j, i, 0] == 0), 4, ((b - w[j, i]) ** 2).mean(1)
                )
                dist = np.sqrt((((x[ids, i] - x[j, i]) ** 2).sum(1) + wave) / 9)
                cohorts.append([u for (_, u), d in zip(batch, dist) if d <= 1.75])
            result[int(t)] = consensus(
                *[
                    [prices[u + HOUR] / prices[u] - 1 for u in batch]
                    for batch in cohorts
                ]
            )
    return result


def measure(job):
    t, side = job
    f = features(data, t, FRAMES)
    return score(f, side)["checks"]


def labels(s, times, d, f, arrays):
    closes = {int(t) + HOUR: v for t, v in zip(d["1h"].t, d["1h"].c)}
    h = d["1h"].set_index("t")
    stats = {tf: infer(times, arrays[tf], closes) for tf in ["4h", "30m"]}
    jobs = []
    for t in sorted(stats["4h"]):
        side = resolve(*(stats[tf][t]["direction"] for tf in stats))
        if side != "WAIT":
            jobs.append((t, side))
    with mp.Pool(4, initializer=init, initargs=(d,)) as pool:
        checks = pool.map(measure, jobs, chunksize=8)
    rows = []
    for (t, side), bits in zip(jobs, checks):
        x = inputs(bits, {tf: stats[tf][t] for tf in stats})
        p, q = h.loc[t, ["o", "c"]]
        sign = 1 if side == "LONG" else -1
        funding = sum(
            float(r["fundingRate"]) * float(r["markPrice"])
            for r in f
            if t <= r["fundingTime"] < t + HOUR
        )
        net = 100 * (sign * (q - p - funding) - 0.0006 * (p + q)) / p
        rows.append([t, s, side, *x, float(net)])
    return rows
