"""Confirm a structural candidate only with observed fills AND a price reaction."""

import time

from candle_route import CORE
from client import HOUR, M, clean, kst, np
from freeze import digest


def read_tape(client, anchor):
    rows = []
    query = ["btcTape", "BTC", "start", anchor - HOUR]
    for page in range(120):
        if page:
            time.sleep(0.85)
        part = client.data([query])[0]
        if not part or (rows and part[0][0] != rows[-1][0] + 1):
            return None
        rows.extend(part)
        if part[-1][1] >= anchor or len(part) < 1000:
            return [v for v in rows if v[1] < anchor]
        query = ["btcTape", "BTC", "next", part[-1][0] + 1]
    return None


def profile(rows, anchor):
    if not rows:
        return None
    ids, ts, prices, qty, makers = np.asarray(rows, dtype=float).T
    if not (
        np.isfinite([ids, ts, prices, qty]).all()
        and (np.diff(ids) == 1).all()
        and (np.diff(ts) >= 0).all()
        and anchor - HOUR <= ts[0] < anchor - HOUR + M
        and anchor - M <= ts[-1] < anchor
        and (prices > 0).all()
        and (qty > 0).all()
    ):
        return None
    lo = int(prices.min() // 25)
    v = np.bincount((prices // 25).astype(int) - lo, weights=qty)
    bins = [[(lo + i) * 25, float(n)] for i, n in enumerate(v)]
    return {
        "start": int(ts[0]),
        "end": int(ts[-1]),
        "count": len(rows),
        "first": int(ids[0]),
        "last": int(ids[-1]),
        "volume": qty.sum(),
        "aggressive_buy": qty[makers == 0].sum(),
        "bins": bins,
        "poc": bins[int(v.argmax())][0],
        "min": prices.min(),
        "max": prices.max(),
    }


def reaction(rows, price, side, at):
    t, p, q = np.asarray(rows, dtype=float)[:, 1:4].T
    zone = np.abs(p / price - 1) <= 0.001
    res = {"price": price, "volume": q[zone].sum(), "state": "unobserved"}
    if not zone.any():
        return res
    res["state"] = "traded_only"
    sign = 1 if side == "support" else -1
    # First entry from the relevant side. Never infer a bounce from turnover alone.
    entries = np.flatnonzero(zone[1:] & (sign * (p[:-1] / price - 1) > 0.001)) + 1
    if not len(entries):
        return res
    i = entries[0]
    res["entry_ms"] = int(t[i])
    end = min(at, t[i] + 15 * M)
    move = sign * (p[i : np.searchsorted(t, end)] / price - 1)
    hits = np.flatnonzero(np.abs(move) >= 0.002)
    res["state"] = "pending" if end == at else "no_reaction"
    if len(hits):
        j = int(hits[0])
        res.update(state="held" if move[j] > 0 else "broken", reaction_ms=int(t[i + j]))
    return res


def verify(route, conditional, rows):
    at = route["at"]
    f = route["frames"]
    tape = profile(rows, at)
    out = {
        "rule": "fractal-first-1",
        "at": at,
        "target": route["target"],
        "frames": list(CORE),
        "peers": digest([route["train_peers"], route["recent_peers"]]),
        "tape": tape,
        "levels": {},
    }
    for side in ("support", "resistance"):
        selected = conditional[side].get("level")
        if not selected:
            out["levels"][side] = {"state": "no_confluence"}
            continue
        price = selected["price"]
        out["levels"][side] = (
            reaction(rows, price, side, at)
            if tape
            else {"price": price, "state": "missing_tape"}
        )
        out["levels"][side].update(
            frames=selected["frames"], zone=selected["zone"],
            families=selected["families"], model=conditional[side]["model"]["state"]
        )
    out["shape_rule"] = route["shape_selection"]["rule"]
    out["frame_checks"] = {}
    for tf in CORE:
        v = f[tf]
        price = v["close"]
        checks = {}
        for side, sgn in [("support", -1), ("resistance", 1)]:
            fib = [
                x
                for x in [*v["fib_retracement"].values(), *v["fib_extension"].values()]
                if sgn * (x - price) > 0
            ]
            checks[side] = []
            for x in sorted({v[side], *fib}):
                checks[side].append(
                    reaction(rows, x, side, at)
                    if tape
                    else {"price": x, "state": "missing_tape"}
                )
        out["frame_checks"][tf] = {
            "wave": conditional["waves"][tf], "checks": checks,
            "elliott": v["elliott"]["count"],
            "structure": [v["support"], v["resistance"]],
            "estimated_volume": [v["val"], v["poc"], v["vah"]],
            "fib": [v["fib_retracement"], v["fib_extension"]],
        }
    out["blockers"] = blockers(out)
    return clean(out)


def blockers(audit):
    reasons = []
    directions = set()
    for tf in CORE:
        wave = audit["frame_checks"][tf]["wave"]
        if wave["state"] != "pending":
            reasons.append(tf + "/wave")
        else:
            directions.add(wave["direction"])
    if len(directions) > 1:
        reasons.append("wave_conflict")
    for side in ("support", "resistance"):
        z = audit["levels"][side]
        if len(set(z.get("frames", []))) < 2 or len(set(z.get("families", []))) < 2:
            reasons.append(side + "/overlap")
        if z.get("state") not in ("held", "broken"):
            reasons.append(side + "/tape")
        if z.get("model") != "lower_brier":
            reasons.append(side + "/sample")
    return reasons


def gate(wave, audit):
    p = wave["payload"]
    if p["state"] == "verified":
        reasons = list(audit.get("blockers", ["missing_proof"]))
        for side, value in audit["levels"].items():
            if value["state"] not in ("held", "broken"):
                reasons.append(side)
        if reasons:
            p.update(state="unverified", forecast=[], missing_reaction=reasons)
            p.pop("plot_points", None)
            wave["checksum"] = digest(p)
    return wave


def render(wave, analysis):
    d = wave["payload"]
    lines = [
        "### BTC · " + kst(d["at"]) + " → " + kst(d["target"]) + " KST",
        "기술 프랙탈 15분·1시간·4시간·일봉 · " + str(len(d["cases"])) + "건",
    ]
    labels = {"held":"반응 확인", "broken":"돌파 또는 이탈", "missing_tape":"체결 미확인",
              "unobserved":"미도달", "pending":"관찰 중", "traded_only":"체결만 확인",
              "no_reaction":"반응 미확인"}
    for tf, item in analysis["frame_checks"].items():
        w = item["wave"]
        if w["state"] == "pending":
            lines.append(f"{tf} · {w['direction']} 후보 · 목표 {w['target']:,.1f} · 무효화 {w['invalid']:,.1f}")
        else:
            lines.append(f"{tf} · 파동 미확정")
    for side, label in (("support","지지"), ("resistance","저항")):
        z = analysis["levels"][side]
        if "zone" in z:
            lo, hi = z["zone"]
            lines.append(f"{label} {lo:,.1f}~{hi:,.1f} · {' / '.join(z['frames'])} · {labels.get(z['state'], z['state'])}")
        else:
            lines.append(label + " 중첩 구간 없음")
    if d["state"] != "verified":
        return "\n".join(
            lines + ["유력 경로 미확정 · 전체 순서·가격·시간 또는 체결 반응 미검증"]
        )
    pts = d["plot_points"]
    values = [v for _, v, _ in pts]
    low = min(values)
    span = max(values) - low or 1
    lines.append("~~~")
    for t, v, k in pts:
        lines.append(
            f"{kst(t)[5:]} {v:,.1f} " + " " * round(14 * (v - low) / span) + "● " + k
        )
    return "\n".join(lines + ["~~~"])


def enforce_btc(report):
    # The analysis gate never submits or modifies an order.
    pair = report.get("candle_route", {}).get("data", {}).get("pair", {})
    side = pair.get("side")
    plan = next((c.get("plan") or {} for c in report.get("candidates", []) if c["market"] == "b:BTC"), {})
    if ("b:BTC" not in report.get("recommendations", [])
            or (report.get("wave_audit", {}).get("payload", {}).get("state") == "verified"
                and report.get("fractal_first", {}).get("payload", {}).get("blockers") == []
                and side in ("LONG","SHORT") and plan.get("side")==side
                and not report.get("candle_route_error"))):
        return
    for c in report["candidates"]:
        if c["market"] == "b:BTC":
            c["decision"] = "HOLD"
            c["blockers"].append("네 시간봉 교차 검증 미통과")
    report["recommendations"].remove("b:BTC")
    report["summary"] = "BTC 교차 검증 보류" + (" · " + ", ".join(report["recommendations"])
                                             if report["recommendations"] else "")
    from report import render_private
    extra = report.get("markdown", "").partition("### BTC · ")
    report["markdown"] = render_private(report) + ("\n\n" + extra[1] + extra[2] if extra[1] else "")
