"""Reproduce a recent archived snapshot. No new price inputs or trading signals."""
import re
from client import POLICY, HOUR, M, clean, kst, np, pd, time
from technical import analyze
from integrated import select_history,signature
from strategy import plan, simulate, benchmark_paths
from stop_policy import adverse_sample
from gates import audit


def replay_snapshot(client, source, focus, datasets):
    if not re.fullmatch(r"[0-9]+-[0-9]+", source) or len(focus) != 1:
        raise ValueError("one archived market required")
    client.context()
    symbol = focus[0]
    report = client.post(op="snapshot", source=source, symbol=symbol)
    at = round(pd.Timestamp(report["as_of"]).timestamp()*1000)
    if (report["version"] != POLICY["version"] or not report["error"]
            or not 0 <= time.time()*1000-at < POLICY["thresholds"]["max_age_minutes"]*M):
        raise ValueError("stale or wrong source")
    rows = {c["market"]: c for c in report["candidates"]}
    btc, alt = rows["b:BTC"], rows["b:"+symbol]
    reason = "고정 손절 안쪽 진입 근거 부족"
    if (btc.get("plan") or reason not in btc["errors"] or "BTC 검증 불가" not in alt["errors"]
            or not alt["replay"]["minute_replay"] or alt["replay"]["funding_cost"] is None):
        raise ValueError("unsupported source error")
    bench = datasets(client, "b", "BTC", at)
    for s, c in [("BTC", btc), (symbol, alt)]:
        ds = bench if s == "BTC" else datasets(client, "b", s, at)
        d, m = ds["1h"], c["metrics"]
        if not m["freshness"] or len(d) != m["history_hours"] or len(d)<2200:
            raise ValueError("history mismatch")
        frames = {tf:analyze(data, tf) for tf,data in ds.items()}
        obs=signature(c["market"],frames,{**report["market_context"],**m},at)
        if obs!=c["observation"]:
            raise ValueError("changed historical observation")
        ids, cut, features = select_history(client,d,obs,btc["observation"])
        if features["integrated"]!=m["integrated"] or features["integrated"]["state"]!="ready":
            raise ValueError("changed historical cohort")
        edge = np.median([d.c.iloc[i+24]/d.c.iloc[i]-1 for i in ids[:cut]])
        if (not np.isclose(edge, m["shape_24h_training"], atol=1e-10)
                or not np.allclose(features["distance"], m["distance"], atol=1e-9)):
            raise ValueError("analogue mismatch")
        from neutral import infer
        side, proof = infer(d, ids, cut, 24)
        if side == "WAIT" or proof != m.get("neutral_direction"):
            raise ValueError("unverified historical direction")
        sample = adverse_sample(d, ids[:cut], side)
        c["frames"] = frames
        if s == "BTC":
            c["benchmark"] = benchmark_paths(client, d, ids, cut, m["slippage"])
            continue
        p = plan(frames, "b", m["tick_lot"][0], side, m["live"], sample)
        for key in ("entry","targets","stop","side","stop_evidence","split","price"):
            if clean(p[key]) != c["plan"][key]:
                raise ValueError("structure mismatch: "+key)
        # Rebuild historical settlements, never use a current rate for a past window.
        funding, end = [], at
        start = int(d.t.iloc[min(ids)])
        for _ in range(19):
            part = client.data([["funding", s, "", end]])[0]
            if not part or part[-1]["fundingTime"] > end:
                raise ValueError("funding unavailable")
            funding = [(x["fundingTime"],float(x["fundingRate"])) for x in part]+funding
            end = funding[0][0]-1
            if end <= start:
                break
        gaps = np.diff([t for t,_ in funding])
        if end>start or gaps.min()<=0 or gaps.max()>12*HOUR or at-funding[-1][0]>12*HOUR:
            raise ValueError("funding gaps")
        replay = simulate(client,"b",s,d,ids,cut,p,m["cost_model"],funding)
        old = c["replay"]
        if (not replay["minute_replay"] or replay["n"]!=old["n"]
                or replay["entries"]!=old["entries"] or not np.isclose(replay["ev"],old["ev"],atol=1e-9)
                or not np.allclose(replay["tp_given_fill"],old["tp_given_fill"])):
            raise ValueError("replay mismatch")
        c["replay"] = replay
    for c in [btc,alt]:
        c["errors"] = [e for e in c["errors"] if e!="BTC 검증 불가"]
        c["errors"].append("과거 시점 재검증 · 신규 진입 금지")
        audit(c,btc,report["market_context"])
        if c["decision"]!="HOLD":
            raise ValueError("unexpected recommendation")
    report.update(candidates=[btc,alt], recommendations=[], error=False, source_run=source,
                  rechecked_at=kst(time.time()*1000),summary="보류 · 원시점 BTC 방향 및 종목 구조 재검증")
    report["coverage"]["analyzed"]=2
    return clean(report)
