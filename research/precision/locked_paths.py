"""Single decision boundary for BTC chart candidates. No order inputs."""

import json
from pathlib import Path

import numpy as np

from client import HOUR, clean, kst
from comparison import paired
from fractal100 import P, replay

RULE = "locked-paths-1"
SEED = json.loads(Path(__file__).with_name("published_14.json").read_text())
MODELS = (
    "1h",
    "4h",
    "1d",
    "joint",
    "flow",
    "swing",
    "regime",
    "pressure",
    "combined",
    "seasonal",
    "storyboard",
)


def compare(base, other, split):
    test = paired(base, other, split)
    test.update(
        n=len(base),
        old=sum(base),
        new=sum(other),
        train=sum(other[:split]),
        recent=sum(other[split:]),
        split=split,
        adjusted=min(1, test["p"] * 2 * len(MODELS)),
    )
    test["pass"] = (
        split >= 30
        and len(base) - split >= 10
        and test["consistent"]
        and test["adjusted"] <= 0.05
    )
    return test


def independent(trials, at, h, name):
    # Start at the latest matured observation and skip overlapping outcome windows.
    end = at
    rows = []
    for r in sorted(trials, key=lambda r: -r["anchor_ms"]):
        hits = r["hits"]
        if r["hours"] != h or r["anchor_ms"] + h * HOUR > end:
            continue
        if not all(isinstance(hits.get(k), bool) for k in ("1h", name)):
            continue
        rows.append(hits)
        end = r["anchor_ms"]
    rows.reverse()
    return compare([x["1h"] for x in rows], [x[name] for x in rows], len(rows) // 2)


def candidate(f, name, h):
    row = (
        (f.get("storyboard") or {}).get(str(h), {})
        if name == "storyboard"
        else f["models"][name][str(h)]
    )
    if name == "storyboard" and row.get("status") != "issued":
        return None
    a = np.asarray(row["hlc"])
    if a.shape != (h, 3) or not np.isfinite(a).all() or a.min() <= 0:
        raise ValueError("invalid chart")
    plan = dict(
        start=f["at"], price=f["price"], model=name, day=row["day"], hlc=row["hlc"]
    )
    if name == "storyboard":
        plan.update(off=row["off"], side=row["side"])
    return plan


def decide(f, h, prior, paths, split, trials, actual):
    at = f["at"]
    if prior is None and h == 48 and SEED["start"] <= at < SEED["start"] + 48 * HOUR:
        prior = SEED
    old = prior
    elapsed = 0
    reason = "initial"
    if old:
        elapsed, rem = divmod(at - old["start"], HOUR)
        if rem or elapsed < 0 or len(old["hlc"]) != h:
            raise ValueError("bad origin")
        if elapsed >= h:
            old = None
            elapsed = 0
            reason = "expired"
    n = h - elapsed
    raw = candidate(f, "1h", h)
    anchor = old or raw

    def flags(plan, offset):
        return replay(paths[:, :n, 2], np.asarray(plan["hlc"])[offset : offset + n, 2])

    base = flags(anchor, elapsed)
    report = dict(
        at=at,
        until=anchor["start"] + h * HOUR,
        remaining=n,
        previous=anchor["model"],
        previous_day=anchor["day"],
        raw_day=raw["day"],
        tests={},
        reason=reason,
        old_hits=sum(base),
        old_recent=sum(base[split:]),
        samples=len(base),
        recent_n=len(base) - split,
    )
    if elapsed:
        observed = actual[-elapsed:]
        expected = np.asarray(old["hlc"])[:elapsed, 2]
        report["max_error_pct"] = 100 * max(abs(expected / observed - 1))
        report["missed"] = report["max_error_pct"] > 100 * P["hourly_tolerance"]
        invalid = np.zeros(elapsed, dtype=bool)
        if "support" in old:
            invalid = observed < old["support"]
        if "off" in old:
            invalid = old["side"] * (observed - old["off"]) < 0
            invalid[: (old.get("adopted", old["start"]) - old["start"]) // HOUR] = False
        if invalid.any():
            return dict(
                report,
                reason="invalid",
                ended=old["start"] + (int(np.argmax(invalid)) + 1) * HOUR,
                selected=None,
            )
    winners = []
    for name in MODELS:
        p = candidate(f, name, h)
        if not p:
            report["tests"][name] = dict(
                status=(f.get("storyboard") or {})
                .get(str(h), {})
                .get("status", "missing")
            )
            continue
        test = compare(base, flags(p, 0), split)
        report["tests"][name] = test
        if name != "1h":
            test["live"] = independent(trials, at, h, name)
            if not test["live"]["pass"]:
                continue
        if name == "storyboard" and f["storyboard"][str(h)]["end_hour"] > n:
            test["status"] = "target_after_expiry"
            continue
        if test["pass"]:
            winners.append((test["new"], test["recent"], -MODELS.index(name), name, p))
    if old:
        report["reason"] = "keep"
    # A replacement inherits the original price, completed segment and expiry.
    if winners:
        _, _, _, name, p = max(winners)
        anchor = dict(
            p,
            start=anchor["start"],
            price=anchor["price"],
            hlc=list(anchor["hlc"][:elapsed]) + list(p["hlc"][:n]),
            adopted=at,
        )
        report["reason"] = "switch"
    result = flags(anchor, elapsed)
    return dict(report, selected=anchor, hits=sum(result), recent=sum(result[split:]))


def build(f, d, history):
    from scenario_picks import paths_for, peers

    at = f["at"]
    rows = history["locks"]
    if not isinstance(rows, list) or not isinstance(history["trials"], list):
        raise ValueError("missing history")
    previous = rows[0]["selection"] if rows else None
    if rows and (previous["rule"] != RULE or previous["at"] > at):
        raise ValueError("invalid history")
    if previous and previous["at"] == at:
        return previous
    d = d[d.t < at]
    if d.t.iloc[-1] + HOUR != at or d.c.iloc[-1] != f["price"]:
        raise ValueError("anchor mismatch")
    lock = peers(d, at)["1h"]
    if lock[0] != f["models"]["1h"]["days"]:
        raise ValueError("peer mismatch")
    paths = paths_for(d[["h", "l", "c"]].to_numpy(), lock)
    result = dict(
        rule=RULE,
        at=at,
        manual_only=True,
        bars=d.tail(100)[["o", "h", "l", "c"]].to_numpy(),
    )
    for h in (24, 48):
        k = str(h)
        prior = previous[k]["selected"] if previous else None
        if previous and prior is None and at < previous[k]["until"]:
            result[k] = dict(
                previous[k], at=at, remaining=(previous[k]["until"] - at) // HOUR
            )
            continue
        r = decide(f, h, prior, paths, lock[1], history["trials"], d.c.to_numpy())
        if previous and at >= previous[k]["until"]:
            from scenario_picks import score

            finished = previous[k]
            outcome = dict(until=finished["until"], status="invalid", full=False)
            if prior:
                real = d[(d.t >= prior["start"]) & (d.t < finished["until"])]
                outcome = dict(until=finished["until"], status="unavailable")
                if np.array_equal(real.t, prior["start"] + np.arange(h) * HOUR):
                    actual = real[["h", "l", "c"]].to_numpy()
                    metrics = score(np.array(prior["hlc"]), actual, prior["price"])
                    invalid = (
                        "support" in prior and min(actual[:, 2]) < prior["support"]
                    )
                    if "off" in prior:
                        offset = (
                            prior.get("adopted", prior["start"]) - prior["start"]
                        ) // HOUR
                        invalid = (
                            min(prior["side"] * (actual[offset:, 2] - prior["off"])) < 0
                        )
                    outcome = dict(
                        until=finished["until"],
                        status="invalid" if invalid else "scored",
                        full=metrics["full"] and not invalid,
                        metrics=metrics,
                    )
            r["matured"] = outcome
        if (
            previous
            and previous[k].get("hits") is not None
            and at < previous[k]["until"]
        ):
            prev = previous[k]
            r["prior_hits"] = prev["hits"]
            r["prior_samples"] = prev["samples"]
            r["delta_pp"] = 100 * (
                r["old_hits"] / r["samples"] - prev["hits"] / prev["samples"]
            )
        result[k] = r
    return clean(result)


def render(lock):
    lines = []
    for h in ("24", "48"):
        r = lock[h]
        p = r["selected"]
        if not p:
            lines.append(f"{h}시간 · {kst(r['ended'])} 무효 종료 · 대체 경로 없음")
            continue
        action = {
            "keep": "우위 미확인 · 유지",
            "initial": "최초 기준",
            "expired": "만료 후 새 기준",
            "switch": "교체 검정 통과",
        }[r["reason"]]
        challenger = p["model"] if r["reason"] == "switch" else "1h"
        t = r["tests"][challenger]
        a = np.asarray(p["hlc"])[-r["remaining"] :]
        msg = f"{h}시간 · {action} · {p['model']} · {kst(p['start'])}~{kst(r['until'])} KST · 잔여 {len(a)}시간 고가 {a[:, 0].max():,.1f} 저가 {a[:, 1].min():,.1f} 종가 {a[-1, 2]:,.1f}"
        msg += f" · 공통 표본 {t['n']}건 기준 기존 {t['old']}건 / {challenger} 신규 {t['new']}건 ({t['gap_pp']:+.2f}%p, 보정 p={t['adjusted']:.3g}) · 선정 경로 최근 {r['recent']}/{r['recent_n']}"
        msg += f" · 대표 사례 {r['previous_day']}일 전 → 선정 {p['day']}일 전 · 신규 1h {r['raw_day']}일 전"
        if "delta_pp" in r:
            msg += f" · 직전 {r['prior_hits']}/{r['prior_samples']} 대비 기존 {r['delta_pp']:+.2f}%p"
        if "matured" in r:
            outcome = r["matured"]
            msg += " · 직전 만기 " + (
                "미채점"
                if "full" not in outcome
                else "전체 적중"
                if outcome["full"]
                else "전체 실패"
            )
        if r.get("missed"):
            msg += " · 이미 종가 허용 오차 초과"
        lines.append(msg)
    return "  \n".join(lines)
