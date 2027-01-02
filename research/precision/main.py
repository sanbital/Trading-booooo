"""Analysis only. No exchange secret, signed trade interface or order dispatch."""

import re
import traceback
from report import render_private
from client import POLICY, M, HOUR, np, pd, iso, kst, Client, clean, os, time
from gates import audit
from sources import Feeds, aggressive, add_risk
from markets import markets, candidates, flow
from technical import analyze, relative
from integrated import signature, select_history
from neutral import infer
from strategy import plan, simulate, benchmark_paths
from stop_policy import adverse_sample

VER = POLICY["version"]


def datasets(client, v, s, at):
    return {
        frame: client.bars(
            v, s, frame, 9000 if frame == "1h" else 500 if frame == "15m" else 250, at
        )
        for frame in POLICY["frames"]
    }


def prepare(client, v, s, ms, at, btc, bench, common, feeds, venue_btc):
    c = {"market": v + ":" + s, "metrics": {}, "errors": [], "frames": {}}
    try:
        ref = ms[v][s]
        dsets = datasets(client, v, s, at)
        d = dsets["1h"]
        if len(d) < 2200:
            raise ValueError("history_under_90_days")
        f = c["frames"]
        for frame, series in dsets.items():
            f[frame] = analyze(series, frame)
        m = c["metrics"]
        live = ref["price"]
        if v == "u":
            ref["change"] = live / d.c.iloc[-24] - 1
        m.update(
            live=live,
            tick_lot=[ref["tick"], ref["lot"], ref["minimum"]],
            freshness=abs(at - ref["ts"]) < 5 * M,
            turnover_rank=ref["rank"],
            history_hours=len(d),
            historical_gaps=int((d.t.diff().dropna() != HOUR).sum()),
        )
        if s != "BTC":
            m.update(relative(dsets, bench))
        orderflow, fund = flow(client, v, s, ref, at, ms["b"].get(s))
        m.update(orderflow)
        m["stop_clusters"] = {
            "estimated": [
                f["1h"]["support"] - 0.2 * f["1h"]["atr"],
                f["1h"]["resistance"] + 0.2 * f["1h"]["atr"],
            ]
        }
        m.update(feeds.values.get(s, {}))
        enrich(c, client, at)
        obs = c["observation"] = signature(c["market"], f, {**common, **m}, at)
        reference = obs if s == "BTC" else venue_btc
        ids, cut, fractal = select_history(client, d, obs, reference)
        m.update(fractal)
        proof = m["integrated"]
        if proof["state"] != "ready":
            c["errors"].append(
                "통합 표본 · "
                + ("필수 관측 미완료" if proof["missing"] else "이력 축적 중")
                + f" · 학습 {cut}건 · 최근 검증 {len(ids) - cut}건"
            )
            return dict(c, bias="WAIT")
        if ids:
            try:
                flow_data = d
                flow_ids = ids
                if v == "u":
                    flow_data = client.bars("b", s, "1h", 9000, at)
                    flow_ids = list(pd.Index(flow_data.t).get_indexer(d.iloc[ids].t))
                    if min(flow_ids) < 0:
                        raise ValueError("history")
                m["historical_orderflow"] = aggressive(flow_data, flow_ids)
                c.setdefault("sources", {})["historical_orderflow"] = [
                    "Binance USD-M taker share at each analogue close",
                    kst(at),
                ]
            except Exception:
                client.errors["historical_orderflow/" + c["market"]] = "incomplete"
        m["shape_24h_training"] = (
            float(np.median([d.c.iloc[k + 24] / d.c.iloc[k] - 1 for k in ids[:cut]]))
            if cut
            else None
        )
        side, m["neutral_direction"] = infer(d, ids, cut, 24)
        c["bias"] = side
        if side == "WAIT" or (v == "u" and side != "LONG"):
            c["errors"].append("방향 미확정 또는 현물 매수 조건 미충족")
            return dict(c, bias="WAIT")
        if btc and side != btc["bias"]:
            c["errors"].append("시장 방향 충돌")
            return dict(c, bias="WAIT")
        try:
            p = plan(f, v, ref["tick"], side, live, adverse_sample(d, ids[:cut], side))
        except ValueError as exc:
            if v == "b" and s == "BTC" and str(exc) == "고정 손절 안쪽 진입 근거 부족":
                c["benchmark"] = benchmark_paths(client, d, ids, cut, m["slippage"])
            raise
        c["plan"] = p
        p["valid_until"] = kst(at + 65 * M)
        if (
            s != "BTC"
            and (1 if side == "LONG" else -1) * m["relative_returns"][240] <= 0
        ):
            c["errors"].append("4시간 상대강도 불일치")
        fees = (
            (0.0002, 0.0005, max(0.0001, m.get("slippage", 0)))
            if v == "b"
            else (0.0005, 0.0005, max(0.0002, m.get("slippage", 0)))
        )
        m["cost_model"] = fees
        r = simulate(client, v, s, d, ids, cut, p, fees, fund if v == "b" else [])
        c["replay"] = r
        if v == "b" and (
            not fund
            or not ids
            or fund[0][0] > d.t.iloc[min(ids)] + 12 * HOUR
            or np.diff(np.array(fund)[:, 0]).max() > 12 * HOUR
            or "funding" not in m
        ):
            r["funding_cost"] = None
            c["errors"].append("펀딩 이력 누락")
        if r["successful_mae"] is None or abs(r["successful_mae"]) >= r["stop_loss"]:
            c["errors"].append("성공 사례 역행폭 검증 미달")
    except Exception as ex:
        c["errors"].append(
            str(ex)[:100] if isinstance(ex, ValueError) else type(ex).__name__
        )
        print(
            c["market"],
            type(ex).__name__,
            traceback.extract_tb(ex.__traceback__)[-1].lineno,
            flush=True,
        )
    c.setdefault("bias", "WAIT")
    return c


def enrich(c, client, at):
    # External evidence cannot replace calculated indicators or overwrite gates.
    permitted = {
        "liquidations",
        "exchange_search",
        "community",
        "sector_flow",
        "news",
        "nasdaq_futures",
        "dxy",
        "us_calendar",
        "fomc_rates_cpi_jobs",
        "unlocks",
        "listing_project_events",
        "sector_rank",
    }
    for e in client.extra:
        k = e["metric"]
        if k in c["metrics"]:
            continue
        if e["scope"] not in ("global", c["market"]) or k not in permitted:
            continue
        if e["scope"] == "global" and k not in (
            "nasdaq_futures",
            "dxy",
            "us_calendar",
            "fomc_rates_cpi_jobs",
            "news",
        ):
            continue
        t = pd.Timestamp(e["observed_at"]).timestamp() * 1000
        if (
            not 0 <= at - t <= 65 * M
            or pd.Timestamp(e["valid_until"]).timestamp() * 1000 <= at
        ):
            continue
        c["metrics"][k] = e["value"]
        c.setdefault("sources", {})[k] = [e["source"], e["observed_at"]]


def run(client, at, focus=()):
    client.context()
    ms, common = markets(client, at)
    picks = candidates(ms, focus)
    if os.getenv("FUTURES_ONLY") == "true":
        picks = [q for q in picks if q[0] == "b"]
    feeds = Feeds(client, at)
    try:
        feeds.collect([s for v, s in picks], ms["b"])
    except Exception as ex:
        feeds.errors["collect"] = type(ex).__name__
    client.errors.update(feeds.errors)
    common.update(feeds.values.get("*", {}))
    rows = []
    btc = {}
    baselines = {}
    signatures = {}
    for v, s in picks:
        print("Research", v, s, flush=True)
        try:
            if v not in baselines:
                baselines[v] = datasets(client, v, "BTC", at)
            c = prepare(
                client,
                v,
                s,
                ms,
                at,
                btc,
                baselines[v],
                common,
                feeds,
                signatures.get(v, {}),
            )
            if s == "BTC":
                signatures[v] = c.get("observation", {})
        except Exception as e:
            c = {
                "market": v + ":" + s,
                "bias": "WAIT",
                "metrics": {},
                "errors": ["benchmark:" + str(e)[:70]],
            }
        if v == "b" and s == "BTC":
            btc = c
        c["metrics"].update(feeds.values.get(s, {}))
        for k, source in {
            **feeds.sources.get("*", {}),
            **feeds.sources.get(s, {}),
        }.items():
            c.setdefault("sources", {})[k] = [source, kst(at)]
        enrich(c, client, at)
        rows.append(c)
    if not btc:
        btc = {"bias": "WAIT"}
    reference = btc.get("replay") or btc.get("benchmark")
    for c in rows:
        try:
            add_risk(c, client)
        except Exception as ex:
            client.errors["risk/" + c["market"]] = type(ex).__name__
        if not reference or not reference.get("minute_replay"):
            c["errors"].append("BTC 검증 불가")
        if btc.get("benchmark"):
            c["errors"].append("BTC 기준 경로만 확인 · 진입 보류")
        audit(c, btc, common)
    rows.sort(
        key=lambda c: (c["decision"] == "PASS", c.get("replay", {}).get("ev", -100)),
        reverse=True,
    )
    recs = [c["market"] for c in rows if c["decision"] == "PASS"]
    summary = (
        "관망 · 추천 기준 통과 종목 없음"
        if not recs
        else "조건 충족 · " + ", ".join(recs)
    )
    if btc.get("benchmark"):
        summary = "보류 · BTC 방향 검증 완료, 유효한 BTC 진입 구간 없음"
    collecting = bool(
        btc.get("metrics", {}).get("integrated", {}).get("state")
        in ("collecting", "incomplete")
    )
    if collecting:
        summary = "보류 · BTC 통합 표본 또는 필수 관측 미충족"
    elif not rows or not reference:
        summary = "보류 · 시장 데이터 또는 BTC 분석 불완전"
    return clean(
        dict(
            version=VER,
            as_of=iso(at),
            kst=kst(at),
            summary=summary,
            btc_direction=btc["bias"],
            coverage={
                "universe": {v: len(w) for v, w in ms.items()},
                "analyzed": len(rows),
                "matching": {
                    x["market"]: {
                        k: v
                        for k, v in x.get("metrics", {}).get("integrated", {}).items()
                        if k
                        in ("state", "train", "holdout", "seen", "missing", "rejected")
                    }
                    for x in rows
                },
                "requests": client.requests,
                "failures": client.errors,
            },
            market_context=common,
            hourly_ticks={v+":"+s: ms[v][s].get("ts") for v,s in picks},
            candidates=rows,
            recommendations=recs,
            collection_version="3",
            error=not rows or (not reference and not collecting),
            execution="manual_only",
        )
    )


def render(report):
    lines = [
        "# " + report["summary"],
        report["kst"] + " KST · 분석 전용 · 자동주문 없음",
        "",
        "|종목|판정|유사 사례|순기대수익률¹|미확인 항목 수|",
        "|---|---|---:|---:|---:|",
    ]
    for c in report["candidates"]:
        r = c.get("replay", {})
        ev = "{:+.3%}".format(r["ev"]) if r.get("ev") is not None else "—"
        proof = c.get("metrics", {}).get("integrated", {})
        print(
            c["market"],
            "integrated",
            proof.get("state"),
            "train",
            proof.get("train"),
            "recent",
            proof.get("holdout"),
            "missing",
            proof.get("missing"),
        )
        count = sum(len(k["missing"]) for k in c["checklist"].values())
        lines.append(f"|{c['market']}|{c['decision']}|{r.get('n', 0)}|{ev}|{count}|")
    lines += [
        "",
        "¹ 24시간 명목금액 기준 모의 손익. 보류 종목은 검증 전 가설이며 주문 신호가 아닙니다.",
    ]
    if report.get("route_report"):
        lines.extend(["", "## 전체 경로 비교 · 분석 전용", report["route_report"]])
    return "\n".join(lines)


if __name__ == "__main__":
    client = Client()
    now = int(time.time() * 1000)
    maximum = 7 if os.getenv("FUTURES_ONLY") == "true" else 5
    focus = list(
        dict.fromkeys(
            s
            for s in os.getenv("FOCUS", "").upper().split(",")
            if re.fullmatch("[A-Z0-9]{1,20}", s)
        )
    )[:maximum]
    try:
        source = os.getenv("RECHECK_RUN")
        if source:
            from revalidate import replay_snapshot

            report = replay_snapshot(client, source, focus, datasets)
        else:
            report = run(client, now, focus)
    except Exception as e:
        report = dict(
            version=VER,
            as_of=iso(now),
            kst=kst(now),
            summary="보류 · 분석 실패",
            error=type(e).__name__,
            candidates=[],
            recommendations=[],
            coverage={"failures": client.errors},
        )
        print("Failure", type(e).__name__, getattr(e, "code", None), flush=True)
    if not report["error"]:
        from freeze import attach
        attach(report)
        report["markdown"] = render_private(report)
        if not source and ("BTC" in focus or os.getenv("GITHUB_EVENT_NAME") == "schedule"):
            from candle_route import archive
            try:
                archive(report,client,now)
            except Exception as exc:
                report["candle_route_error"] = type(exc).__name__
                print("Candle route failed",type(exc).__name__,str(exc)[:65],flush=True)
    from traded_profile import enforce_btc
    enforce_btc(report)
    if not source and not report["error"]:
        from weighted import attach as attach_scores, enforce_pair
        attach_scores(report, client, now)
        enforce_pair(report)
    if not source:
        from hourly_wave import attach as attach_hourly
        attach_hourly(report,client,now)
        if any(c["market"] == "b:BTC" for c in report["candidates"]):
            from fractal100 import attach as attach_100
            attach_100(report, client, now)
            from scenario_picks import attach as attach_scenarios
            attach_scenarios(report, client, now)
    receipt = client.post(op="store", report=report)
    if "scenario_error" in report:
        raise RuntimeError("BTC chart selection unavailable")
    if "locked_paths" in report:
        from locked_chart import export
        lock = report["locked_paths"]
        saved = client.post(op="scenario_picks",at=lock["at"])["locks"]
        if not saved or saved[0]["selection"] != lock:
            raise RuntimeError("BTC selection archive mismatch")
        if os.getenv("BTC_CHART_DIR"):
            export(lock,os.environ["BTC_CHART_DIR"])
    if "candle_route_error" in report:
        raise RuntimeError("BTC historical route unavailable")
    print(
        receipt["run_id"], report["summary"], report["coverage"]["failures"], flush=True
    )
    if "GITHUB_STEP_SUMMARY" in os.environ:
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a") as fp:
            fp.write(render(report))
    if report["error"]:
        raise SystemExit(1)
