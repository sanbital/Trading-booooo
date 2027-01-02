"""BTC research only. Match before reading outcomes. No order or account inputs."""

import json
from pathlib import Path
import numpy as np
from client import HOUR, clean, kst
from comparison import paired
from elliott import analyze_waves
from hourly_wave import wave
from technical import profile

P = json.loads(Path(__file__).with_name("fractal100.json").read_text())
N = P["bars"]
HISTORY = 21000


def frame_distances(d, at, f):
    # Align with Binance UTC boundaries, dropping the unfinished higher candle.
    lag = (at // HOUR) % f
    end = len(d) - lag
    g = d.iloc[end - end // f * f : end].copy()
    b = g.groupby(np.arange(len(g)) // f).agg(
        dict(t="first", o="first", h="max", l="min", c="last", v="sum")
    )
    days = np.arange(P["days"] + 1)
    idx = len(b) - 1 - days * 24 // f
    if idx.min() < N:
        raise ValueError("short history")
    j = idx[:, None] - np.arange(N)
    c = b.c.to_numpy()
    ret = np.log(c[j] / c[j - 1])
    vol = np.sqrt(np.mean(ret**2, axis=1, keepdims=True))
    if not np.all(vol > 0):
        raise ValueError("zero volatility")
    scale = vol[:, 0] * np.sqrt(24 / f)
    hourly = len(d) - 1 - days * 24
    offset = np.log(d.c.to_numpy()[hourly] / c[idx]) / scale
    x = np.column_stack(
        [
            np.log(c[j] / c[idx, None]) / np.sqrt(np.arange(1, N + 1)) / vol,
            ret / vol,
            np.log(b.h.to_numpy()[j] / c[j]) / vol,
            np.log(c[j] / b.l.to_numpy()[j]) / vol,
            np.tile(offset[:, None], (1, 6)),
        ]
    )
    dist = np.sqrt(np.mean((x - x[0]) ** 2, axis=1))
    return b, idx, scale, dist


def lock_days(dist, eligible=None):
    ranked = np.argsort(dist, kind="stable")

    def choose(recent, cap):
        chosen = []
        for i in ranked:
            if eligible is not None and not eligible[i]:
                continue
            if (
                i < 2
                or i == 91
                or (i <= 90) != recent
                or (eligible is None and dist[i] > 1.75)
            ):
                continue
            if all(abs(i - k) >= 2 for k in chosen):
                chosen.append(int(i))
            if len(chosen) == cap:
                break
        return chosen

    train, recent = choose(False, 70), choose(True, 30)
    if len(train) < 30 or len(recent) < 10:
        raise ValueError("insufficient matches")
    return train + recent, len(train)


def sample(d, at, f):
    b, _, scale, dist = frame_distances(d, at, f)
    locked, split = lock_days(dist)
    hourly = len(d) - 1 - np.arange(P["days"] + 1) * 24
    i = hourly[locked]
    price = d.c.to_numpy()
    paths = (
        np.log(price[i[:, None] + np.arange(1, 25)] / price[i, None])
        * scale[0]
        / scale[locked, None]
    )
    return b.tail(N).reset_index(drop=True), locked, split, paths


def cluster(paths, split):
    # Deterministic farthest-first initialization, then within-cluster medoids.
    D = np.sqrt(np.mean((paths[:, None] - paths[None, :split]) ** 2, axis=2))
    centers = [int(D[:split].sum(axis=0).argmin())]
    for _ in range(P["clusters"] - 1):
        nearest = D[:split, centers].min(axis=1)
        if nearest.max() == 0:
            raise ValueError("degenerate clusters")
        centers.append(int(nearest.argmax()))
    for _ in range(30):
        label = D[:, centers].argmin(axis=1)
        updated = []
        for k in range(len(centers)):
            ids = np.flatnonzero(label[:split] == k)
            updated.append(int(ids[D[np.ix_(ids, ids)].sum(axis=0).argmin()]))
        if centers == updated:
            break
        centers = updated
    else:
        raise ValueError("unstable clusters")
    groups = [
        dict(
            index=i,
            train=int(sum(label[:split] == k)),
            recent=int(sum(label[split:] == k)),
        )
        for k, i in enumerate(centers)
    ]
    return sorted(groups, key=lambda g: (-g["train"], g["index"]))


def structure(b, price):
    w = wave(dict(elliott=analyze_waves(b)))
    vp = profile(b)
    points = w["points"]
    if len(points) >= 2:
        a, z = [v for _, v in points[-2:]]
    else:
        a, z = b.l.min(), b.h.max()
        if b.l.idxmin() > b.h.idxmax():
            a, z = z, a
    fib = {
        str(k): z + (a - z) * k for k in (0.236, 0.382, 0.5, 0.618, 0.786, 1.272, 1.618)
    }
    x = np.arange(20)
    lines = [np.polyval(np.polyfit(x, s.tail(20), 1), 19) for s in (b.l, b.h)]
    marks = [(v, "파동") for _, v in points] + [
        (v, "피보나치 " + k) for k, v in fib.items()
    ]
    marks += [(v, "매물대") for v in vp["hvn"]] + [(v, "추세선") for v in lines]
    return dict(
        wave=w,
        anchors=[a, z],
        fib=fib,
        poc=vp["poc"],
        hvn=vp["hvn"],
        lines=lines,
        support=sorted([x for x in marks if x[0] < price], reverse=True)[:3],
        resistance=sorted([x for x in marks if x[0] > price])[:3],
    )


def replay(values, target):
    # Count complete 1h close paths, not individual target hits.
    lo, hi = values.argmin(1), values.argmax(1)
    low_at, high_at = target.argmin(), target.argmax()
    return (
        (np.abs(values / target - 1) <= P["hourly_tolerance"]).all(axis=1)
        & (np.sign(hi - lo) == np.sign(high_at - low_at))
        & (abs(lo - low_at) <= P["extrema_hours"])
        & (abs(hi - high_at) <= P["extrema_hours"])
    ).tolist()


def study(d, at, f, prev):
    b, days, split, paths = sample(d, at, f)
    groups = cluster(paths, split)
    idx = groups[0]["index"]
    price = d.c.iloc[-1]
    values = price * np.exp(paths)
    target = values[idx]
    hits = replay(values, target)
    # The medoid belongs to training. Report the unseen recent set separately.
    result = dict(
        bars=len(b),
        last_close_at=int(b.t.iloc[-1] + f * HOUR),
        days=days,
        train=split,
        groups=groups,
        origin_day=days[idx],
        path=target,
        up=sum(values[:, -1] > price),
        recent_up=sum(values[split:, -1] > price),
        hits=sum(hits),
        recent_hits=sum(hits[split:]),
        structure=structure(b, price),
        audit=dict(reason="동일 규칙 직전 사례 없음"),
    )
    if prev:
        age = (at - prev["at"]) // HOUR
        old = prev["frames"][{1: "1h", 4: "4h", 24: "1d"}[f]]
        if age >= 24:
            result["audit"] = dict(reason="직전 경로 만료")
        elif age <= 0:
            raise ValueError("invalid prior")
        else:
            left = 24 - age
            before = replay(values[:, :left], np.asarray(old["path"][age:]))
            after = replay(values[:, :left], target[:left])
            # Also score the original 24h forecast without erasing missed hours.
            actual = d.c.to_numpy()[-age:]
            realized = np.broadcast_to(actual, (len(values), age))
            original = replay(
                np.column_stack([realized, values[:, :left]]), np.asarray(old["path"])
            )
            test = paired(before, after, split)
            result["audit"] = dict(
                previous_at=prev["at"],
                remaining=left,
                old=sum(before),
                new=sum(after),
                original_full=sum(original),
                change_pp=100
                * (sum(original) / len(days) - old["hits"] / len(old["days"])),
                previous_hits=old["hits"],
                previous_n=len(old["days"]),
                **test,
                reason="공통 잔여 구간 비교 전용 · 주 경로 교체 없음",
            )
    return result


def build(d, at, prev=None):
    d = d[d.t < at].tail(HISTORY).reset_index(drop=True)
    if (
        at % HOUR
        or len(d) != HISTORY
        or not np.array_equal(d.t, at - HOUR * np.arange(HISTORY, 0, -1))
    ):
        raise ValueError("hourly gap")
    if not np.isfinite(d[["o", "h", "l", "c", "v"]]).all().all() or min(d.l) <= 0:
        raise ValueError("bad data")
    return clean(
        dict(
            rule=P["rule"],
            at=at,
            until=at + 24 * HOUR,
            price=d.c.iloc[-1],
            manual_only=True,
            frames={name: study(d, at, f, prev) for name, f in P["frames"].items()},
        )
    )


def render(r):
    lines = [
        f"BTC · {kst(r['at'])} KST · 100개 확정봉 · 군집 대표 사례는 주문 신호가 아님"
    ]
    for name, x in r["frames"].items():
        n = len(x["days"])
        g = x["groups"][0]
        s = x["structure"]
        a = x["audit"]
        lines.append(
            f"{name} · 종가 상승 {x['up']}/{n} · 최대 군집 {g['train'] + g['recent']}/{n} · 전체 경로 {x['hits']}/{n} (대표 포함) · 최근 검증 {x['recent_hits']}/{n - x['train']} · {s['wave']['label']} · 봉 추정 POC {s['poc']:.1f}"
        )
        lines.append(
            f"피보나치 기준 {s['anchors']} · 지지 {s['support']} · 저항 {s['resistance']}"
        )
        lines.append(a["reason"])
        if "remaining" in a:
            lines.append(
                f"기존 24시간 경로 실측 반영 {a['previous_hits']}/{a['previous_n']} → {a['original_full']}/{n} ({a['change_pp']:+.2f}%p)"
            )
            lines.append(
                f"{a['remaining']}시간 기존 {a['old']}/{n} → 신규 {a['new']}/{n} · {a['gap_pp']:+.2f}%p · p={a['p']:.4g}"
            )
    return "  \n".join(lines)


def attach(report, client, now):
    at = now // HOUR * HOUR
    try:
        prior = client.post(op="fractal100", at=at)
        if not isinstance(prior, list):
            raise ValueError("missing baseline")
        prev = prior[0]["analysis"] if prior else None
        if prev and (prev["rule"] != P["rule"] or prev["at"] != prior[0]["anchor_ms"]):
            raise ValueError("bad baseline")
        if prev and prev["at"] == at:
            r = prev
        else:
            r = build(client.bars("b", "BTC", "1h", HISTORY, now), at, prev)
        summary = render(r)
        report["fractal100"] = r
    except Exception as exc:
        summary = "BTC 100봉 분석 불가 · " + type(exc).__name__
        report["fractal100_error"] = summary
        print(summary, str(exc)[:60], flush=True)
    report["route_report"] = summary + "\n\n" + report.get("route_report", "")
