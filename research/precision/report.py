"""Private, reproducible Korean report. The public runner prints no account context."""


def pct(x):
    return "—" if x is None else f"{x:.2%}"


def render_private(report):
    out = [
        "# " + report["summary"],
        report["kst"] + " KST · BTC " + report["btc_direction"] + " · 자동주문 없음",
        "",
        "## 후보 순위와 검증 상태",
        "|후보|판정|체결 후 승률|목표 손익비|24시간 명목 순기대수익률|",
        "|---|---|---:|---:|---:|",
    ]
    for c in report["candidates"]:
        r = c.get("replay", {})
        out.append(
            f"|{c['market']}|{c['decision']}|{pct(r.get('net_win'))}|{(c.get('plan', {}).get('rr') or 0):.2f}|{pct(r.get('ev'))}|"
        )
    out += ["", "보류 수치는 진단용입니다. 진입 지시가 아닙니다.", ""]
    for c in sorted(report["candidates"], key=lambda c: c["market"] != "b:BTC"):
        out += ["## " + c["market"] + " · " + c["decision"], ", ".join(c["blockers"])]
        proof=c.get("metrics",{}).get("integrated",{})
        out.append(f"통합 비교 · 조회 {proof.get('seen',0)}건 · 학습 {proof.get('train',0)}건 · 최근 {proof.get('holdout',0)}건")
        if proof.get("missing"):
            out.append("누락 및 판별 유보 · "+", ".join(proof["missing"]))
        out.append("### 엘리엇 파동 · 확정봉 기준 가설")
        for tf, frame in c.get("frames", {}).items():
            wave = frame.get("elliott") or {}
            count = wave.get("count")
            if not count:
                out.append(f"- {tf} · " + wave.get("state", "자료 부족"))
                continue
            ratios = " / ".join(f"{k} {v:.3f}" for k,v in count["ratios"].items())
            out.append(f"- {tf} · {count['direction']} {count['scenario']} · 대안 {count['alternative']} "
                       f"· {ratios} · {count['reference_rule']} {count['reference']:.8g}")
        r = c.get("replay")
        ref = r or c.get("benchmark") or {}
        out.extend(scenario_lines(ref))
        if lock := c.get("route_lock"):
            out.append(f"- 경로 고정 {lock['checksum'][:16]} · {lock['state']} · 무효화 조건 {lock['invalidation']}")
            if lock["points"]:
                out.append("비교 표본 좌표 · " + " → ".join(f"{t}분 {p:.8g}" for t,p in lock["points"]))
        if r:
            try:
                out.extend(details(c, r))
            except (KeyError, TypeError, ValueError, IndexError):
                out.append("세부 수치 불완전 · 원본 데이터와 누락 점검 참조")
        out += ["", "### 누락 점검"]
        for name, item in c["checklist"].items():
            out.append(
                "- " + name + " · " + item["state"] + " " + ", ".join(item["missing"])
            )
        out += [""]
    return "\n".join(out)



def scenario_lines(ref):
    from scenarios import verified
    if not verified(ref):
        return ["전체 경로 미검증 · 경로 판단 보류"]
    s = ref["scenario"]
    labels = {"U":"상승", "D":"하락", "F":"횡보"}
    route = " → ".join(labels[k] for k in s["candidate"])
    lines = ["### 전체 경로 검증 · 예측 순위 없음",
             f"학습 표본 비교 경로 {route} · 구간별 종가 변화, 횡보 ±0.08%"]
    for key, label in [("all","전체"),("holdout","최근 검증")]:
        a=s[key]
        lines.append(f"- {label} 재현 {a['full']}/{a['n']}건 ({pct(a['frequency'])})")
    a=s["all"]
    for t,v in zip(s["minutes"],a["steps"]):
        lines.append(f"- {t}분 · 개별 {v['individual']}/{a['n']} · 누적 {v['cumulative']}/{a['n']} · 조건부 {v['cumulative']}/{v['eligible']} ({pct(v['conditional'])})"
                     if v['eligible'] else f"- {t}분 · 개별 {v['individual']}/{a['n']} · 누적 0 · 조건부 표본 없음")
    return lines


def details(c, r):
    out = []
    p = c["plan"]
    e = p["stop_evidence"]
    out.extend([
        f"신규 시나리오 무효화선 {e['pivot']:.8g} · 손절 {p['stop']:.8g} · 확정봉 {e['candle']}",
        f"지지·저항 {e['anchor']:.8g} · 인접 피보나치 {e['fib']:.8g} · 추세 {e['trend']:.8g} · 매물대 {e['volume']:.8g}",
        f"1시간 ATR {e['atr']:.6g} · 과거 {e['training_n']}건의 4시간 역행폭 중앙값 {pct(e['adverse_4h_median'])}",
        "기존 손절가는 고정합니다. 평단과 수량이 바뀌면 손실과 손익비를 재계산하고 위험 초과 시 수량 축소를 제안하거나 진입을 보류합니다.",
        "시장 구조 변화와 변경 근거를 제시하고 가격별 명시 승인을 받기 전에는 손절을 옮길 수 없습니다.",
    ])
    out += [
        "",
        "|시간|상승|횡보|하락|수익률 중앙값|가격 중앙값|25~75% 가격|",
        "|---|---:|---:|---:|---:|---:|---:|",
    ]
    for k, h in r["horizons"].items():
        if h["median"] is None:
            continue
        live = p["price"]
        out.append(
            f"|{k}분|{pct(h['up'])}|{pct(h['flat'])}|{pct(h['down'])}|{pct(h['median'])}|{live * (1 + h['median']):.7g}|{live * (1 + h['q25']):.7g}~{live * (1 + h['q75']):.7g}|"
        )
    out += [
        "",
        "|봉|종가|저항|지지|POC|EMA20|RSI|거래량 배수|",
        "|---|---:|---:|---:|---:|---:|---:|---:|",
    ]
    for fr, z in c["frames"].items():
        out.append(
            "|"
            + fr
            + "|"
            + "|".join(
                "—" if v is None else f"{v:.6g}"
                for v in [
                    z["close"],
                    z["resistance"],
                    z["support"],
                    z["poc"],
                    z["ema"]["20"],
                    z["rsi"],
                    z["relative_volume"],
                ]
            )
            + "|"
        )
    out += [
        "",
        f"유사 {r['n']}건 · 진입 {r['entries']}건 · 검증 기간 {r['holdout_n']}건",
        f"최선·최악 사례 {r['success_failure']} · MAE {pct(r['excursions']['mae'])} · MFE {pct(r['excursions']['mfe'])}",
        f"진단 가설 {p['side']} · 진입 {p['entry']} · 진입률 {pct(r['entry_probability'])} · {p['valid_until']} KST 만료",
        f"손절 {p['stop']} · 즉시 손절 {pct(r['direct_stop_given_fill'])} · 잔량 포함 손절 {pct(r['stop_probability'])}",
        "|차수|목표|비중|체결 후 도달·체결 추정|",
        "|---|---:|---:|---:|",
    ]
    for j, (v, w, pr) in enumerate(
        zip(p["targets"], p["split"], r["tp_given_fill"]), 1
    ):
        out.append(f"|{j}|{v}|{pct(w)}|{pct(pr)}|")
    out += [
        f"전량 목표 {pct(r['gross_target'])} · 예정 손실 {pct(r['stop_loss'])} · 체결 조건부 기대값 {pct(r['conditional_ev'])} · 별도 기간 {pct(r['holdout'])}",
        f"반액 체결 가정 {pct(r['partial_fills'])} · 익절 유지 가정 {pct(r['order_expiry'])} · 최대 낙폭 {pct(r['drawdown'])}",
    ]
    return out
