"""Read-only 1h analysis. No score, account, plan or order inputs."""

import json
from pathlib import Path

import numpy as np

from comparison import compare, describe
from candle_route import DAY, cost, features, groups
from client import HOUR, clean, kst
from neutral import consensus, freeze_matches, frequencies

RULE = json.loads(Path(__file__).with_name("hourly_rule.json").read_text())["rule"]
HORIZONS = (1, 4, 12, 24)


def lock(d, at):
    if len(d) < 250 or d.t.iloc[-1] + HOUR != at or not (np.diff(d.t) == HOUR).all():
        raise ValueError("1h history gap")
    c = d.c.to_numpy()
    if not np.isfinite(c).all() or min(c) <= 0:
        raise ValueError("price")
    lag = np.array([1, 3, 6, 12, 24, 48, 72])
    ids = np.arange(249, len(c))
    vol = np.maximum(
        1e-6,
        np.diff(np.log(c[ids[:, None] - np.arange(72, -1, -1)]), axis=1).std(
            axis=1, ddof=1
        ),
    )
    z = np.log(c[ids, None] / c[ids[:, None] - lag]) / (vol[:, None] * np.sqrt(lag))
    errors = np.sqrt(((z - z[-1]) ** 2).mean(1))
    pool = []
    for i, e in zip(ids, errors):
        t = int(d.t.iloc[i]) + HOUR
        if e <= 1.75 and (
            2 * DAY <= at - t <= 90 * DAY or 92 * DAY <= at - t <= 720 * DAY
        ):
            pool.append((t, float(e)))
    return freeze_matches(pool, at, scalar=True)


def cohorts(d, at):
    locked = lock(d, at)

    def frame(t):
        return features({"1h": d}, t, ("1h",))

    now = frame(at)
    include_taker = not d.buy.isna().all()
    g = groups(now, include_taker=include_taker)
    kept = []
    for batch in locked:
        accepted = []
        for _, t in batch:
            try:
                if cost(g, groups(frame(t), include_taker=include_taker)) <= 1.75:
                    accepted.append(t)
            except (ValueError, TypeError, ArithmeticError, KeyError):
                continue
        kept.append(accepted)
    return now["1h"], locked, kept


def wave(f):
    info = f["elliott"] or {}
    p = info.get("pivots", [])
    n = info.get("count")
    if n:
        m = n["legs"]
        pts = p[-m - 1 :]
        label = n["direction"] + (
            " " + str(m + 1) + "파 진행 후보" if m < 5 else " 5파 종료 후 A파 후보"
        )
        alt = n["alternative"]
        limit = n["reference"] if m < 5 else pts[-1][1]
    elif len(p) >= 4:
        pts = p[-4:]
        a, b, c, e = [r[1] for r in pts]
        sign = 1 if b > a else -1
        valid = sign * (c - a) > 0 and sign * (e - b) > 0
        label = (
            ("상승" if sign == 1 else "하락") + " ABC 종료 후 반대 방향 첫 파동 후보"
            if valid
            else "파동 번호 유보"
        )
        alt = "기존 C파 연장 가능" if valid else "범위 내 조정 가능"
        limit = e
    else:
        return dict(label="판별 유보", points=p)
    sign = 1 if pts[-1][1] > pts[-2][1] else -1
    names = (
        list(range(len(pts))) if n else (["0", "A", "B", "C"] if valid else ["?"] * 4)
    )
    return dict(
        label=label,
        points=pts,
        names=names,
        alternative=alt,
        limit=limit,
        alternative_limit=pts[-2][1],
        last_sign=sign,
        raw=n,
    )


def levels(f, w):
    c = f["close"]
    a = f["atr"]
    pts = w["points"]
    marks = []

    def add(kind, name, x):
        if x > 0:
            marks.append((x, kind, name))

    for k in ["support", "resistance"]:
        add("구조", k, f[k])
    for t, x in pts:
        add("구조", t, x)
    for i, x in enumerate(f["channel"]):
        add("추세선", str(i), x)
    for x in [f["val"], f["vah"], f["poc"], *f["hvn"]]:
        add("봉 매물대", "VP", x)
    for key in ["fib_extension", "fib_retracement"]:
        for k, x in f[key].items():
            add("피보나치", "48h " + k, x)
    anchors = []
    for i in sorted(set([0, len(pts) - 2])):
        if len(pts) < 2:
            continue
        start, end = pts[i][1], pts[-1][1]
        if start == end:
            continue
        anchors.append([start, end])
        for k in [0.236, 0.382, 0.5, 0.618, 0.786, 1.272, 1.618]:
            add("피보나치", f"{i}→끝 {k}", end - k * (end - start))
    active = [r for r in marks if abs(r[0] - c) <= 0.12 * a]
    zones = {}
    for side, name in [(-1, "support"), (1, "resistance")]:
        rows = sorted(
            [r for r in marks if side * (r[0] - c) > 0.12 * a],
            key=lambda r: side * r[0],
        )
        buckets = []
        for r in rows:
            if not buckets or abs(r[0] - buckets[-1][0][0]) > 0.35 * a:
                buckets.append([])
            buckets[-1].append(r)
        zones[name] = []
        for b in buckets:
            kinds = sorted({r[1] for r in b})
            if (
                len(kinds) < 2
                and "구조" not in kinds
                and not any(name.startswith("0→") for _, _, name in b)
            ):
                continue
            prices = [r[0] for r in b]
            zones[name].append(
                dict(
                    low=min(prices),
                    high=max(prices),
                    target=prices[0],
                    sources=b,
                    confluence=len(kinds),
                )
            )
            if len(zones[name]) == 3:
                break
    return dict(
        active=active,
        zones=zones,
        anchors=anchors,
        extremes=f["previous_extremes"],
        fib=f["fib_retracement"],
        extensions=f["fib_extension"],
        poc=f["poc"],
        hvn=f["hvn"],
        slopes=f["trendline"],
        channel=f["channel"],
    )


def hits(paths, c, target):
    return paths[:, :, 0] >= target / c if target > c else paths[:, :, 1] <= target / c


def sequence(masks):
    # Count strict first touches only. Same-bar ambiguity never counts as success.
    first = np.stack(
        [np.where(x.any(1), x.argmax(1), x.shape[1]) for x in masks], axis=1
    )
    return (np.diff(first, axis=1) > 0).all(1) & (first[:, -1] < masks[0].shape[1])


def summarize(mask, at):
    n = len(mask)
    first = np.flatnonzero(mask.any(1))
    hours = mask[first].argmax(1) + 1 if len(first) else []
    window = None
    if len(first) >= 5:
        lo, hi = np.quantile(hours, [0.25, 0.75], method="nearest")
        window = [kst(at + (int(lo) - 1) * HOUR), kst(at + int(hi) * HOUR)]
    return dict(
        n=n,
        counts={str(h): int(mask[:, :h].any(1).sum()) for h in HORIZONS},
        window=window,
    )


def turns(paths, c, atr, sign, at):
    """First three alternating swings. Confirmation on a later close only."""
    events = [[], [], []]
    for path in paths:
        direction = sign
        start = c
        i = 0
        for group in events:
            extreme = start
            peak = None
            while i < len(path):
                hi, lo, close = path[i] * c
                j = i
                i += 1
                v = hi if direction == 1 else lo
                if direction * (v - extreme) > 0:
                    extreme = v
                    peak = j
                if (
                    peak is not None
                    and peak < j
                    and direction * (extreme - start) >= 0.25 * atr
                    and direction * (extreme - close) >= 0.5 * atr
                ):
                    group.append((peak, extreme))
                    direction = -direction
                    start = extreme
                    break
            else:
                break
    rows = []
    for group in events:
        row = dict(n=len(group))
        if len(group) >= 10:
            (lo, a), (hi, b) = np.quantile(
                group, [0.25, 0.75], axis=0, method="nearest"
            )
            row.update(
                window=[kst(at + int(lo) * HOUR), kst(at + (int(hi) + 1) * HOUR)],
                prices=sorted([a, b]),
            )
        rows.append(row)
    return rows


def build(d, at):
    d = d[d.t < at].reset_index(drop=True)
    f, locked, kept = cohorts(d, at)
    c = f["close"]
    # Never read a subsequent outcome during matching.
    ids = [int(d.t.searchsorted(t)) for batch in kept for t in batch]
    paths = np.array(
        [d.iloc[i : i + 24][["h", "l", "c"]].to_numpy() / d.c.iloc[i - 1] for i in ids]
    ).reshape(-1, 24, 3)
    trend = {}
    for h in HORIZONS:
        r = paths[:, h - 1, 2] - 1
        trend[str(h)] = dict(
            until=kst(at + h * HOUR),
            total=frequencies(r)[0],
            **consensus(r[: len(kept[0])], r[len(kept[0]) :]),
        )
    w = wave(f)
    structure = levels(f, w)
    zones = structure["zones"]
    paths_order = {}
    for key, rows in zones.items():
        for z in rows:
            z["reach"] = summarize(hits(paths, c, z["target"]), at)
            z["distance_pct"] = 100 * (z["target"] / c - 1)
    for k, other in [("support", "resistance"), ("resistance", "support")]:
        if len(zones[k]) < 2 or not zones[other] or not ids:
            continue
        targets = [
            zones[k][0]["target"],
            zones[other][0]["target"],
            zones[k][1]["target"],
        ]
        masks = [hits(paths, c, t) for t in targets]
        paths_order[k] = dict(
            targets=targets,
            two={
                str(h): int(sequence([m[:, :h] for m in masks[:2]]).sum())
                for h in HORIZONS
            },
            counts={
                str(h): int(sequence([m[:, :h] for m in masks]).sum()) for h in HORIZONS
            },
        )
    return clean(
        dict(
            rule=RULE,
            at=at,
            closed=c,
            n=len(ids),
            locked=locked,
            accepted=kept,
            trend=trend,
            wave=w,
            structure=structure,
            ordered=paths_order,
            swings=turns(paths, c, f["atr"], -w["last_sign"], at)
            if "last_sign" in w
            else [],
            taker_used=not d.buy.isna().all(),
            atr=f["atr"],
            manual_only=True,
        )
    )


def rate(k, n):
    return f"{k}/{n} ({k / n:.1%})" if n else "산출 불가"


def chart(points):
    if not points:
        return "가격 자료 부족"
    lo = min(p for _, p in points)
    span = max(p for _, p in points) - lo or 1
    out = []
    for i, (label, p) in enumerate(points):
        glyph = (
            "●"
            if not i
            else "↗"
            if p > points[i - 1][1]
            else "↘"
            if p < points[i - 1][1]
            else "→"
        )
        out.append(
            f"{label:<23} " + " " * round((p - lo) / span * 16) + glyph + f" {p:.8g}"
        )
    return "\n".join(out)


def render(market, r):
    if "error" in r:
        return f"### {market} 1시간봉 분석 불가 · {r['error']}"
    n = r["n"]
    w = r["wave"]
    s = r["structure"]
    z = s["zones"]
    fmt = lambda x: f"{x:.8g}"
    lead = {1: "상승", 0: "횡보", -1: "하락", None: "방향 유보"}
    market_name = (
        "바이낸스 USDⓈ-M " + market[2:] + "USDT"
        if market.startswith("b:")
        else "업비트 " + market[2:] + "KRW"
    )
    trend = " · ".join(f"{h}시간 {lead[t['direction']]}" for h, t in r["trend"].items())
    out = [
        f"### {market_name} · {trend}",
        f"{kst(r['at'])} KST 확정 · {w['label']} · {n}건 · ±0.08% 횡보",
        "기한 KST | 상승 | 횡보 | 하락",
        "---|---|---|---",
    ]
    if not r["taker_used"]:
        out.insert(2, "공격 매수 비중 미제공 · 현재와 과거 비교에서 모두 제외")
    for item in r["trend"].values():
        out.append(
            item["until"] + " | " + " | ".join(rate(k, n) for k in item["total"])
        )
    obs = [
        (t[5:] + " " + str(name), p)
        for (t, p), name in zip(w["points"], w.get("names", ["?"] * 6))
    ]
    obs.append((kst(r["at"])[5:] + " 확정", r["closed"]))
    if r.get("live"):
        obs.append((kst(r["live_at"])[5:] + " 진행", r["live"]))
    out += ["", "관측 파동 · 전환점은 봉 시작 시각", "```text", chart(obs), "```"]
    if "limit" in w:
        out.append(
            f"주 해석 무효 기준 {fmt(w['limit'])} · 대안 {w['alternative']} · 대안 무효화 관찰선 {fmt(w['alternative_limit'])}"
        )
    out += [
        "피보나치 기준 "
        + str(s["anchors"])
        + " · 48시간 저점·고점 "
        + str(s["extremes"]),
        "종가 주변 " + ", ".join(f"{name} {fmt(p)}" for p, _, name in s["active"]),
        "회귀 추세선 "
        + ", ".join(map(fmt, s["channel"]))
        + " · 200봉 추정 최대 매물대 "
        + fmt(s["poc"])
        + " · 실제 체결 반응 미검증",
        "",
        "후보 | 가격 구간 | 근거 | 4시간 도달 | 24시간 도달 | 첫 도달 중간 50% KST",
        "---|---|---|---|---|---",
    ]
    for key, name in [("support", "매수 관찰"), ("resistance", "매도 관찰")]:
        for i, a in enumerate(z[key]):
            v = a["reach"]
            kinds = "·".join(sorted({b[1] for b in a["sources"]}))
            out.append(
                f"{name} {i + 1} | {fmt(a['low'])}~{fmt(a['high'])} | {kinds} | {rate(v['counts']['4'], n)} | {rate(v['counts']['24'], n)} | {'~'.join(v['window'] or ['자료 부족'])}"
            )
    out += [
        "",
        "확정 종가 대비 동일 등락률로 구간 입구 첫 도달을 집계한다. 도달 시간은 도달한 사례만의 분포다.",
    ]
    if r["swings"]:
        out.append(
            "직전 파동 반대 방향의 움직임을 먼저 탐색한 조건부 전환 분포 · 24시간 내 0.25 ATR 이상 진행 후 후속 종가 0.5 ATR 반전 · 중간 50% 범위"
        )
        for name, row in zip(["진행파 종료", "다음 조정", "후속 진행"], r["swings"]):
            detail = "자료 부족"
            if "window" in row:
                detail = (
                    "~".join(map(fmt, row["prices"])) + " · " + "~".join(row["window"])
                )
            out.append(f"- {name} {detail} · {rate(row['n'], n)}")
    for key, other, side in [
        ("support", "resistance", "하락"),
        ("resistance", "support", "상승"),
    ]:
        if not z[key] or not z[other]:
            continue
        a = z[key][0]
        b = z[other][0]
        boundary = a["low"] if key == "support" else a["high"]
        out.append(
            f"{side} 시 첫 구간까지 {a['distance_pct']:+.2f}% · 반전 관찰 목표 {fmt(b['target'])} · 1시간 종가가 {fmt(boundary)} 바깥으로 이탈하면 해당 반전 가설 무효"
        )
    out.insert(1, describe(r.get("comparison"))+"\n")
    out.append("후보 구간은 분석용이다. 진입은 사용자 판단이며 주문하지 않는다.")
    return "\n".join(out)


def attach(report, client, now):
    at = now // HOUR * HOUR
    rows = {}
    sections = []
    previous = None
    try:
        stored = client.post(op="hourly_baseline", at=at)
        if not isinstance(stored, list):
            raise ValueError("invalid baseline response")
        snapshots = {x["market"]: x for x in stored}
    except Exception:
        snapshots = None
    for c in sorted(report.get("candidates", []), key=lambda c: c["market"] != "b:BTC"):
        m = c["market"]
        v, s = m.split(":")
        try:
            if snapshots is None:
                raise RuntimeError("baseline unavailable")
            if m in snapshots:
                original = snapshots[m]
                r = dict(original["analysis"])
                if (
                    r["at"] != at
                    or not r["manual_only"]
                    or r["n"] != sum(map(len, r["accepted"]))
                ):
                    raise ValueError("invalid baseline")
                r["baseline_run_id"] = original["run_id"]
            else:
                if previous is None:
                    history = client.post(op="route_previous", at=at)
                    if not isinstance(history, list) or len(history) >= 1000:
                        raise ValueError("incomplete comparison history")
                    previous = {}
                    for row in history:
                        previous.setdefault(row["market"], row)
                bars = client.bars(v, s, "1h", 9000, now)
                r = build(bars, at)
                r["comparison"] = compare(bars, r, previous.get(m))
            live = c.get("metrics", {}).get("live")
            ts = report.get("hourly_ticks", {}).get(m)
            if ts and live and at <= ts < at + HOUR and abs(ts - now) < 5 * 60000:
                r.update(live=live, live_at=ts)
            section = render(m, r)
        except Exception as exc:
            r = dict(rule=RULE, at=at, error=type(exc).__name__, manual_only=True)
            print(
                "hourly unavailable", m, type(exc).__name__, str(exc)[:60], flush=True
            )
            section = render(m, r)
        rows[m] = r
        sections.append(section)
    report["hourly_wave"] = rows
    # The database deliberately replaces recommendation markdown on HOLD.
    # Preserve a separate research-only report, including cached anchors.
    report["route_report"] = "\n\n".join(
        f"### {market} · {kst(at)} KST · 경로 검증\n"
        + (describe(row.get("comparison")) if "error" not in row else "분석 오류 · 변경 불가")
        for market, row in rows.items()
    ) or "분석 대상 없음 · 변경 불가"
    report["markdown"] = "\n\n".join(sections + [report.get("markdown", "")])
