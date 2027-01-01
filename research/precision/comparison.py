"""Paired replays. Neither the prompt nor live ticks are inputs."""

import json
from math import comb
from pathlib import Path
from client import HOUR, clean, kst

POLICY = json.loads(Path(__file__).with_name("comparison.json").read_text())
RULE = POLICY["rule"]


def observe(plan, bars, step=0):
    side, (a, b, c), boundary = plan
    sign = 1 if side == "resistance" else -1
    for i, (high, low, close) in enumerate(bars, 1):
        near, far = (high, -low) if sign == 1 else (-low, high)
        first, reverse, last = near >= sign * a, far >= -sign * b, near >= sign * c
        if step == 0 and reverse:
            return -1, i, "동일 봉 순서 불명" if first else "반대 목표 선도달"
        if step == 0 and first:
            step = 1
        if step == 1:
            if reverse:
                if last:
                    return -1, i, "동일 봉 순서 불명"
                step = 2
            elif sign * (close - boundary) > 0:
                return -1, i, "반전 전 종가 무효선 이탈"
        elif step == 2 and last:
            return 3, i, "세 단계 완료"
    return step, None, "진행"


def interval(hits, n):
    if not n:
        return None
    z = 1.96
    p = hits / n
    middle = p + z * z / (2 * n)
    half = z * (p * (1 - p) / n + z * z / (4 * n * n)) ** 0.5
    return [100 * max(0, x) / (1 + z * z / n) for x in (middle - half, middle + half)]


def paired(a, b, split):
    new = sum(y and not x for x, y in zip(a, b))
    old = sum(x and not y for x, y in zip(a, b))
    m = new + old
    p = min(1, 2 * sum(comb(m, i) for i in range(min(new, old) + 1)) / 2**m)
    return dict(
        old_only=old,
        new_only=new,
        p=p,
        consistent=sum(b[:split]) > sum(a[:split]) and sum(b[split:]) > sum(a[split:]),
        gap_pp=100 * (new - old) / len(a) if a else None,
    )


def decide(r, prior, actual, futures):
    at = r["at"]
    prev = prior["comparison"] if prior else {}
    if prior and (
        prev["rule"] != RULE or prev["at"] != prior["anchor_ms"] or prev["at"] >= at
    ):
        raise ValueError("invalid prior")
    n = r["n"]
    split = len(r["accepted"][0])
    if n != len(futures) or n != sum(map(len, r["accepted"])):
        raise ValueError("cohort mismatch")
    old = prev.get("selected")
    start = prev["start"] if old else at
    elapsed = (at - start) // HOUR
    if elapsed < 0 or len(actual) != min(24, elapsed):
        raise ValueError("missing observed candles")
    left = max(0, 24 - elapsed)
    result = dict(
        rule=RULE,
        at=at,
        prior_run=prior and prior["run_id"],
        prior_at=prev.get("at"),
        start=start,
        until=start + 24 * HOUR,
        remaining=left,
        n=n,
        train=split,
        rows=[],
        tests=[],
        selected=None,
    )
    plans = [old] if old else []
    phase = observe(old, actual)[0] if old else 0
    for side, o in sorted(r["ordered"].items()):
        z = r["structure"]["zones"][side][0]
        plan = [side, o["targets"], z["low" if side == "support" else "high"]]
        # A new proposal cannot claim a past hit. Preserve the observed prefix.
        if phase in (1, 2):
            if side != old[0]:
                continue
            levels = old[1][:phase] + plan[1][phase:]
            a, b, c = levels
            if not (c < a < b if side == "support" else c > a > b):
                continue
            plan = [side, levels, old[2]]
        if phase in (-1, 3) or not left:
            break
        if plan in plans or (actual and observe(plan, actual)[0] != phase):
            continue
        plans.append(plan)
    masks = []
    for plan in plans:
        step, h, why = observe(plan, actual)
        mask = [
            step == 3 or (step >= 0 and observe(plan, path[:left], step)[0] == 3)
            for path in futures
        ]
        masks.append(mask)
        before = next((x for x in prev.get("rows", []) if x["plan"] == plan), None)
        terminal = step in (-1, 3) or not left
        pct = 100 * sum(mask) / n if n and not terminal else None
        last = before and before["pct"]
        result["rows"].append(
            dict(
                plan=plan,
                step=step,
                event=start + h * HOUR if h else None,
                why=why,
                hits=sum(mask) if not terminal else None,
                ci=interval(sum(mask), n) if not terminal else None,
                train_hits=sum(mask[:split]),
                pct=pct,
                previous_pct=last,
                previous_hits=before and before["hits"],
                previous_n=before and prev["n"],
                delta_pp=pct - last if pct is not None and last is not None else None,
            )
        )
    action = "유지" if old else "선정 보류"
    selected = old
    if old and (phase in (-1, 3) or not left):
        action = {-1: "무효", 3: "완료"}.get(phase, "만료")
        selected = None
        reason = result["rows"][0]["why"] if phase in (-1, 3) else "최초 24시간 종료"
    elif len(plans) < 2:
        reason = "동일 조건 비교 후보 부족"
    else:
        # All pairs, including the two challengers. Never select by raw rank alone.
        count = comb(len(plans), 2)
        wins = [0] * len(plans)
        for i in range(len(plans)):
            for j in range(i + 1, len(plans)):
                better, worse = (j, i) if sum(masks[j]) > sum(masks[i]) else (i, j)
                test = paired(masks[worse], masks[better], split)
                if test["consistent"] and test["p"] * count <= POLICY["alpha"]:
                    wins[better] += 1
                result["tests"].append(
                    dict(
                        base=worse,
                        candidate=better,
                        adjusted=min(1, test["p"] * count),
                        **test,
                    )
                )
        if split < POLICY["min_train"] or n - split < POLICY["min_recent"]:
            reason = "학습 또는 최근 표본 부족"
        elif len(plans) - 1 in wins:
            selected = plans[wins.index(len(plans) - 1)]
            action = ("유지" if selected == old else "변경") if old else "최초 선정"
            reason = "학습·최근 모두 우세 및 모든 쌍 보정 p≤0.05"
        else:
            reason = "두 구간 일치 및 모든 쌍의 통계적 우세 미입증"
    return clean(
        dict(result, action=action, reason=reason, selected=selected, incumbent=old)
    )


def compare(d, r, prior):
    at = r["at"]
    d = d[d.t < at].reset_index(drop=True)
    prev = prior and prior["comparison"]
    start = prev["start"] if prev and prev["selected"] else at
    data = d[["h", "l", "c"]].to_numpy()
    actual = data[d.t.searchsorted(start) :][:24].tolist()
    paths = []
    for batch in r["accepted"]:
        for t in batch:
            i = d.t.searchsorted(t)
            if not 0 < i <= len(d) - 24 or d.t.iloc[i] != t:
                raise ValueError("invalid sample")
            paths.append((data[i : i + 24] / data[i - 1, 2] * r["closed"]).tolist())
    return decide(r, prior, actual, paths)


def describe(c):
    if not c:
        return "전체 경로 비교 이력 없음 · 변경 불가"
    lines = [
        f"전체 경로 {c['action']} · {c['reason']} · {kst(c['start'])}~{kst(c['until'])} KST · 잔여 {c['remaining']}시간",
        f"학습 {c['train']}건 · 최근 {c['n'] - c['train']}건 · 직전 {kst(c['prior_at']) if c['prior_at'] else '기록 없음'} · 과거 재현율이며 실전 승률 아님",
    ]
    if not c["incumbent"]:
        lines.append("이전 채택 경로 없음 · 신규 후보 간 비교")
    for i, row in enumerate(c["rows"], 1):
        side, targets, boundary = row["plan"]
        tag = "기존" if row["plan"] == c["incumbent"] else "후보"
        if row["plan"] == c["selected"]:
            tag += " 채택"
        rate = (
            f"{row['hits']}/{c['n']} ({row['pct']:.2f}%)"
            if row["pct"] is not None
            else "미산출"
        )
        if row.get("ci"):
            lo, hi = row["ci"]
            rate += f" · 95% Wilson {lo:.1f}~{hi:.1f}%"
        before = (
            f"{row['previous_hits']}/{row['previous_n']} ({row['previous_pct']:.2f}%)"
            if row["previous_pct"] is not None
            else "이력 없음"
        )
        delta = (
            f"{row['delta_pp']:+.2f}%p"
            if row["delta_pp"] is not None
            else "변화 미산출"
        )
        event = kst(row["event"]) if row["event"] else f"{row['step']}/3단계"
        lines.append(
            f"{i} {tag} "
            + " → ".join(f"{p:.8g}" for p in targets)
            + f" · 반전 전 종가 {'<' if side == 'support' else '>'}{boundary:.8g} 무효 · {event} {row['why']} · {before} → {rate} ({delta})"
        )
    for t in c["tests"]:
        if t["gap_pp"] is None:
            continue
        lines.append(
            f"{t['candidate'] + 1}번 − {t['base'] + 1}번 {t['gap_pp']:+.2f}%p · 각 단독 성공 {t['new_only']}/{t['old_only']}건 · McNemar 보정 p={t['adjusted']:.4g} · 구간 우세 일치 {'예' if t['consistent'] else '아니오'}"
        )
    lines.append(
        "실제 경과 + 동일 표본 잔여 구간 · 세 단계 순서 필수 · 같은 봉 순서 불명과 미도달 포함 · 개별 도달률과 구분"
    )
    return "  \n".join(lines)
