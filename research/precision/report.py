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
            f"|{c['market']}|{c['decision']}|{pct(r.get('net_win'))}|{c.get('plan', {}).get('rr', 0):.2f}|{pct(r.get('ev'))}|"
        )
    out += ["", "보류 수치는 진단용입니다. 진입 지시가 아닙니다.", ""]
    for c in sorted(report["candidates"], key=lambda c: c["market"] != "b:BTC"):
        out += ["## " + c["market"] + " · " + c["decision"], ", ".join(c["blockers"])]
        r = c.get("replay")
        if r:
            p = c["plan"]
            out += [
                "",
                "|시간|상승|횡보|하락|수익률 중앙값|가격 중앙값|25~75% 가격|",
                "|---|---:|---:|---:|---:|---:|---:|",
            ]
            med = []
            for k, h in r["horizons"].items():
                if h["median"] is None:
                    continue
                live = p["price"]
                med.append(h["median"])
                out.append(
                    f"|{k}분|{pct(h['up'])}|{pct(h['flat'])}|{pct(h['down'])}|{pct(h['median'])}|{live * (1 + h['median']):.7g}|{live * (1 + h['q25']):.7g}~{live * (1 + h['q75']):.7g}|"
                )
            if med:
                out.append(
                    "경로 중앙값 "
                    + " ".join(
                        "▁▂▃▄▅▆▇█"[
                            round((x - min(med)) * 7 / max(max(med) - min(med), 1e-12))
                        ]
                        for x in med
                    )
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
        out += ["", "### 누락 점검"]
        for name, item in c["checklist"].items():
            out.append(
                "- " + name + " · " + item["state"] + " " + ", ".join(item["missing"])
            )
        out += [""]
    return "\n".join(out)
