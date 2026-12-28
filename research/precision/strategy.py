from scenarios import directional_paths
from technical import series
from stop_policy import structural_stop, reprice_locked
from client import POLICY, np, pd, HOUR, M, kst


def near(d, btc):
    def features(x):
        f = {}
        z = np.log(x.c)
        vol = z.diff().rolling(72).std().clip(lower=1e-6)
        for k in (1, 3, 6, 12, 24, 48, 72):
            f[str(k)] = (z - z.shift(k)) / (vol * np.sqrt(k))
        high = x.h.rolling(48).max()
        low = x.l.rolling(48).min()
        atr, rsi, adx = series(x)
        f["fib"] = (x.c - low) / (high - low) * 3
        f["atr"] = np.log(atr / x.c)
        f["rsi"] = rsi / 25
        f["macd"] = (x.c.ewm(span=12).mean() - x.c.ewm(span=26).mean()) / atr
        f["wick"] = (x.h + x.l - x.c - x.o) / atr
        f["body"] = (x.c - x.o) / atr
        f["trend"] = (x.c - x.c.ewm(span=50).mean()) / atr / 3
        f["structure"] = (low - low.shift(12)) / atr / 3
        f["pressure"] = (x.c - high.shift()) / atr / 3
        f["turnover"] = np.log(x.q.rolling(6).mean() / x.q.rolling(72).mean())
        f["volume"] = np.log(x.v.rolling(6).mean() / x.v.rolling(72).mean())
        f["volume_price"] = (
            (x.c - x.q.rolling(48).sum() / x.v.rolling(48).sum()) / atr / 3
        )
        f["regime"] = adx / 30
        return pd.DataFrame(f, index=x.index).set_axis(x.t)

    a = features(d)
    b = features(btc).reindex(a.index)
    dif = a - a.iloc[-1]
    db = b - b.iloc[-1]
    dist = np.sqrt(
        (
            dif.pow(2).mean(axis=1, skipna=False)
            + 0.45 * db.pow(2).mean(axis=1, skipna=False)
        )
        / 1.45
    )
    valid = d.t.shift(-48) - d.t.shift(100) == 148 * HOUR
    split = int(d.t.iloc[-1]) - 90 * 24 * HOUR
    groups = [[], []]
    for k in np.argsort(dist.to_numpy()):
        if (
            not valid.iloc[k]
            or k >= len(d) - 120
            or not dist.iloc[k] <= POLICY["thresholds"]["max_distance"]
        ):
            continue
        if d.t.iloc[k] < split <= d.t.iloc[k + 48]:
            continue
        g = int(d.t.iloc[k] >= split)
        ids = groups[g]
        if len(ids) >= (70, 30)[g]:
            continue
        if all(
            abs(d.t.iloc[k] - d.t.iloc[j]) >= 48 * HOUR for j in groups[0] + groups[1]
        ):
            ids.append(int(k))
    ids = groups[0] + groups[1]
    return (
        ids,
        len(groups[0]),
        dict(
            features=list(a.columns) + ["BTC"],
            distance=[dist.iloc[i] for i in ids],
            differences=dif.iloc[ids].abs().mean().to_dict(),
            regimes={
                "up": sum(a["24"].iloc[i] > 0.5 for i in ids),
                "down": sum(a["24"].iloc[i] < -0.5 for i in ids),
                "flat": sum(abs(a["24"].iloc[i]) <= 0.5 for i in ids),
                "high_vol": sum(a.atr.iloc[i] > a.atr.iloc[-1] for i in ids),
            },
            split=kst(split),
        ),
    )


def krw_tick(price):
    for threshold, tick in [
        (1000000, 1000),
        (500000, 500),
        (100000, 100),
        (50000, 50),
        (10000, 10),
        (5000, 5),
        (1000, 1),
        (100, 1),
        (10, 0.1),
        (1, 0.01),
        (0.1, 0.001),
        (0.01, 0.0001),
        (0.001, 0.00001),
        (0.0001, 0.000001),
    ]:
        if price >= threshold:
            return tick
    return 0.00000001


def plan(frames, venue, tick, side, live, sample):
    locked = structural_stop(frames, side, sample, krw_tick if venue == "u" else lambda _: tick)
    pivot, stop = locked["pivot"], locked["stop"]
    x = frames["1h"]
    q = frames["15m"]
    a = x["atr"]
    sign = 1 if side == "LONG" else -1
    levels = {}
    for f in [frames["4h"], x, q]:
        for label, ls in [
            ("structure", [f["support"], f["resistance"], *f["previous_extremes"]]),
            ("volume", [f["poc"], f["vah"], f["val"], f["anchored_vwap"]]),
            ("trend", [f["ema"][20], f["ema"][50], *f["channel"]]),
            ("geometry", [*f["fib_retracement"].values(), *f["gann_eighths"]]),
        ]:
            for y in ls:
                levels.setdefault(float(y), set()).add(label)

    def reasons(p):
        return sorted({g for v in levels if abs(p - v) <= 0.18 * a for g in levels[v]})

    def rnd(y):
        step = krw_tick(y) if venue == "u" else tick
        return round(round(y / step) * step, 10)

    choices = [v for v in levels if 0.4 * a <= sign * (live - v) <= 1.8 * a
               and sign * (rnd(v) - stop) > 0]
    if not choices:
        raise ValueError("고정 손절 안쪽 진입 근거 부족")
    entry = rnd(max(choices, key=lambda v: (len(reasons(v)), -abs(abs(live - v) - a))))
    risk = abs(stop - entry)
    targets = []
    for m in [1, 2, 3.5]:
        pool = [v for v in levels if abs((v - entry) * sign / risk - m) <= 0.35]
        if not pool:
            pool = [entry + sign * risk * m]
        targets.append(rnd(min(pool, key=lambda v: abs(v - entry - sign * risk * m))))
    if not (
        min(targets + [entry, stop]) > 0
        and sign * (entry - stop) > 0
        and sign * (live - entry) > 0
        and all(sign * (b - a) > 0 for a, b in zip([entry] + targets, targets))
    ):
        raise ValueError("invalid_ladder")
    risk_check = reprice_locked(dict(side=side, stop=stop, stop_evidence=locked,
                                targets=targets, split=POLICY["split"]), entry, 1)
    return dict(
        side=side,
        entry=entry,
        stop=stop,
        targets=targets,
        split=POLICY["split"],
        rr=risk_check["rr"],
        stop_evidence=locked,
        confluence=reasons(entry),
        invalidation=pivot,
        atr=a,
        price=live,
        unit="return_per_notional",
        timing="15m rejection and 5m confirmation, then retest",
        signal_confirmed=bool(
            sign * (q["close"] - q["ema"][20]) > 0
            and sign * frames["5m"]["ema_slope"][5] > 0
            and (
                q["false_breakout"]
                or q["candles"]["bull_engulf" if sign == 1 else "bear_engulf"]
                or q["candles"]["lower_wick" if sign == 1 else "upper_wick"]
                > 0.4 * q["atr"]
            )
        ),
    )


def minute_hours(client, venue, s, d, ids, p):
    # Only the first hour and hours containing multiple possible events need
    # finer bars. The remaining OHLC bars cannot change the event ordering.
    levels = np.array([p["entry"], p["stop"], *p["targets"]]) / p["price"]
    hours = set()
    for i in ids:
        window = d.iloc[i + 1 : i + 25]
        cut = levels * d.c.iloc[i]
        touches = (
            (window.h.to_numpy()[:, None] >= cut)
            & (window.l.to_numpy()[:, None] <= cut)
        ).sum(axis=1)
        hours.add(int(window.t.iloc[0]))
        hours.update(map(int, window.t[touches >= 2]))
    ts = sorted(hours)
    batches = client.data([[venue, s, "1m", t + HOUR, 60] for t in ts])
    return {
        t: np.array(r, dtype=float)
        for t, r in zip(ts, batches)
        if r and len(r) == 60 and all(row[0] == t + j * M for j, row in enumerate(r))
    }


def replay(rows, plan, fees, funding=(), partial=1.0, expire=True):
    # Prices are already rebased on the live quote. Fractions are of notional.
    sign = 1 if plan["side"] == "LONG" else -1
    e, stop = plan["entry"], plan["stop"]
    volume = 0.0
    expired = set()
    filled = set()
    entry_at = None
    cost = carry = gross = slip = 0.0
    stopped = False
    entry_fee, exit_fee, slip_rate = fees
    last = 0
    resolved = None

    def close(price, qty, market):
        nonlocal gross, cost, slip, volume
        gross += sign * (price / e - 1) * qty
        cost += exit_fee * qty * price / e
        if market:
            slip += slip_rate * qty * price / e
        volume = max(0, volume - qty)

    for t, h, l, c in rows:
        favorable, adverse = (h, l) if sign == 1 else (l, h)
        if volume:
            for ft, fr in funding:
                if last < ft <= t:
                    carry -= sign * fr * volume
        last = t
        reached = {
            j for j, p in enumerate(plan["targets"]) if sign * (favorable - p) >= 0
        }
        new = entry_at is None
        if new:
            if expire:
                expired.update(reached)
            if sign * (adverse - e) >= 0:
                continue  # no assumed fill on a mere touch
            entry_at = t
            volume = partial
            cost += entry_fee * volume
        if sign * (adverse - stop) <= 0:
            resolved = t
            stopped = True
            close(
                min(stop, c)
                if sign == 1 and h < stop
                else max(stop, c)
                if sign < 0 and l > stop
                else stop,
                volume,
                True,
            )
            break
        if not new:
            for j in sorted(reached - filled - expired):
                if sign * (favorable - plan["targets"][j]) <= 0:
                    continue
                close(plan["targets"][j], min(volume, plan["split"][j]), False)
                filled.add(j)
                if volume < 1e-9:
                    break
        if volume < 1e-9:
            resolved = t
            break
    entered = entry_at is not None
    left = volume > 1e-9
    if left:
        close(rows[-1][3], volume, True)
    tag = (
        "unfilled"
        if not entered
        else "stop_after_" + str(len(filled))
        if stopped
        else "time_exit"
        if left
        else "all_tp"
        if len(filled) == 3
        else "partial_size_exit"
    )
    return dict(
        entered=entered,
        entry_at=entry_at,
        resolved=resolved,
        expired=sorted(expired),
        tp=sorted(filled),
        stop=stopped,
        tag=tag,
        gross=gross,
        cost=cost,
        slip=slip,
        carry=carry,
        net=gross - cost - slip + carry,
    )


def simulate(client, v, s, d, ids, cut, p, fees, funding):
    minute = minute_hours(client, v, s, d, ids, p)
    output = []
    future = []
    missing = 0
    for i in ids:
        base = d.c.iloc[i]
        at = int(d.t.iloc[i]) + HOUR
        w = d.iloc[i + 1 : i + 49]
        init = minute.get(at)
        if init is None:
            missing += 1
        future.append(
            [init[14, 4] / base - 1 if init is not None else np.nan]
            + [w.c.iloc[k // 60 - 1] / base - 1 for k in POLICY["horizons_minutes"][1:]]
        )
        path = []
        prices = np.array([p["entry"], p["stop"], *p["targets"]]) * base / p["price"]
        for row in w.iloc[:24].itertuples():
            t = int(row.t)
            if t in minute:
                rr = minute[t]
                if not (
                    np.isclose(rr[-1, 4], row.c)
                    and np.isclose(rr[:, 2].max(), row.h)
                    and np.isclose(rr[:, 3].min(), row.l)
                ):
                    missing += 1
                path.extend(rr[:, [0, 2, 3, 4]].tolist())
            else:
                if ((prices >= row.l) & (prices <= row.h)).sum() >= 2:
                    missing += 1
                path.append([t, row.h, row.l, row.c])
        arr = np.array(path)
        arr[:, 1:] *= p["price"] / base
        fund = [(t, r) for t, r in funding if at <= t < at + 24 * HOUR]
        result = replay(arr, p, fees, fund)
        result["partial_net"] = replay(arr, p, fees, fund, partial=0.5)["net"]
        result["maintained_net"] = replay(arr, p, fees, fund, expire=False)["net"]
        result["at"] = kst(at)
        result["entry_delay_min"] = (
            (result["entry_at"] - at) / M if result["entered"] else None
        )
        result["hi_min"] = (arr[arr[:, 1].argmax(), 0] - at) / M
        result["lo_min"] = (arr[arr[:, 2].argmin(), 0] - at) / M
        result["pre_high"] = arr[:, 1].max() / p["price"] - 1
        result["pre_low"] = arr[:, 2].min() / p["price"] - 1
        if result["entered"]:
            leg = arr[
                (arr[:, 0] >= result["entry_at"])
                & (arr[:, 0] <= (result["resolved"] or arr[-1, 0]))
            ]
            ret = leg[:, 1:3] / p["entry"] - 1
            if p["side"] == "SHORT":
                ret = -ret
            result.update(mae=ret.min(), mfe=ret.max())
        output.append(result)
    summary = summarize(output, cut, np.array(future), missing, p, fees)
    summary["path_examples"] = {
        case["at"]: future[j]
        for j, case in enumerate(output)
        if case["at"] in summary["success_failure"]
    }
    return summary


def summarize(cases, cut, paths, missing, p, fees):
    from collections import Counter

    n = len(cases)
    if not n:
        raise ValueError("no_analogues")
    mean = lambda v: float(np.mean(v)) if len(v) else None
    med = lambda v: float(np.median(v)) if len(v) else None
    net = np.array([r["net"] for r in cases])
    fills = [r for r in cases if r["entered"]]
    wins = [r for r in fills if r["net"] > 0]
    losses = [r for r in fills if r["net"] < 0]
    freq = lambda pred: mean([pred(r) for r in fills])
    ordered = sorted(cases, key=lambda r: r["at"])
    curve = np.r_[1, np.cumprod([1 + r["net"] for r in ordered])]
    streak = maximum = 0
    for r in ordered:
        if r["entered"]:
            streak = streak + 1 if r["net"] < 0 else 0
        maximum = max(maximum, streak)
    counts = Counter(r["tag"] for r in cases)
    scenarios = {
        tag: dict(
            count=num,
            probability=num / n,
            contribution=sum(r["net"] for r in cases if r["tag"] == tag) / n,
        )
        for tag, num in counts.items()
    }
    if not np.isclose(sum(r["contribution"] for r in scenarios.values()), net.mean()):
        raise ValueError("EV mismatch")
    horizons = directional_stats(paths, fees)
    sizes = {j: mean(net[:cut][:j]) for j in [20, 30, 50, 70] if cut >= j}
    train = mean(net[:cut])
    hold = mean(net[cut:])
    stable = (
        len(sizes) >= 2
        and train > 0
        and n - cut >= 10
        and hold > 0
        and min(sizes.values()) > 0
    )
    avgwin = mean([r["net"] for r in wins])
    avgloss = mean([-r["net"] for r in losses])
    ev_se = float(net.std(ddof=1) / np.sqrt(n)) if n > 1 else None

    def extreme(v, fn):
        return fn(v, key=lambda r: r["net"])["at"] if v else None

    return dict(
        n=n,
        entries=len(fills),
        entry_probability=len(fills) / n,
        no_entry=1 - len(fills) / n,
        pre_entry_target=[mean([i in r["expired"] for r in cases]) for i in range(3)],
        tp_given_fill=[freq(lambda r: i in r["tp"]) for i in range(3)],
        all_tp=freq(lambda r: len(r["tp"]) == 3),
        stop_probability=freq(lambda r: r["stop"]),
        direct_stop_given_fill=freq(lambda r: r["tag"] == "stop_after_0"),
        tp_then_stop=[
            freq(lambda r: r["tag"] == "stop_after_" + str(i)) for i in [1, 2]
        ],
        time_exit=freq(lambda r: r["tag"] == "time_exit"),
        net_win=freq(lambda r: r["net"] > 0),
        exclusive_outcomes=scenarios,
        ev=mean(net),
        conditional_ev=mean([r["net"] for r in fills]),
        fees=mean([r["cost"] for r in cases]),
        slippage_cost=mean([r["slip"] for r in cases]),
        funding_cost=-mean([r["carry"] for r in cases]),
        partial_fills=mean([r["partial_net"] for r in cases]),
        order_expiry=mean([r["maintained_net"] for r in cases]),
        sample_sensitivity=sizes,
        period_sensitivity={"training": train, "recent_90d": hold},
        holdout=hold,
        holdout_n=n - cut,
        stable=stable,
        loss_streak=maximum,
        drawdown=min(curve / np.maximum.accumulate(curve) - 1),
        gross_target=p["rr"] * abs(p["entry"] - p["stop"]) / p["entry"],
        stop_loss=abs(p["entry"] - p["stop"]) / p["entry"],
        break_even=avgloss / (avgwin + avgloss) if avgwin and avgloss else None,
        uncertainty=[net.mean() - 1.96 * ev_se, net.mean() + 1.96 * ev_se]
        if ev_se != None
        else None,
        time_to_extremes={k: med([r[k] for r in cases]) for k in ["hi_min", "lo_min"]},
        excursions={
            k: med([r[k] for r in fills])
            for k in ["mae", "mfe", "pre_low", "pre_high", "entry_delay_min"]
        },
        successful_mae=med([r["mae"] for r in wins]),
        success_failure=[extreme(wins, max), extreme(losses, min)],
        minute_replay=missing == 0,
        same_bar_policy="stop first; entry and TP require trade through",
        unresolved_minutes=missing,
        horizons=horizons,
        scenario=directional_paths(paths, cut),
        cases=cases,
    )


def directional_stats(paths, fees):
    horizons = {}
    for minutes, values in zip(POLICY["horizons_minutes"], paths.T):
        valid = values[np.isfinite(values)]
        if not len(valid):
            continue
        # Fixed round-trip cost band, chosen before classification.
        band = fees[0] + fees[1] + fees[2]
        horizons[minutes] = dict(
            n=len(valid),
            up=float(np.mean(valid > band)),
            flat=float(np.mean(abs(valid) <= band)),
            down=float(np.mean(valid < -band)),
            q25=np.quantile(valid, 0.25),
            median=float(np.median(valid)),
            q75=np.quantile(valid, 0.75),
        )
    return horizons


def benchmark_paths(client, d, ids, cut, slippage):
    """Price direction without a hypothetical entry. Never produce trade outcomes."""
    if (cut < POLICY["thresholds"]["minimum_cases"] or len(ids)-cut < 10
            or not np.isfinite(slippage) or slippage < 0):
        raise ValueError("benchmark_sample")
    times = [int(d.t.iloc[i]) + HOUR for i in ids]
    groups = client.data([["b", "BTC", "1m", t + HOUR, 60] for t in times])
    paths = []
    for i, t, rows in zip(ids, times, groups, strict=True):
        z = np.asarray(rows, dtype=float)
        w = d.iloc[i + 1:i + 49]
        if (len(w) != 48 or not np.array_equal(w.t, t + HOUR*np.arange(48))
                or z.shape != (60, 8) or not np.array_equal(z[:, 0], t + M*np.arange(60))
                or not np.isfinite(z[:, :5]).all() or not (z[:, 1:5] > 0).all()
                or not np.allclose([z[0, 1], z[:, 2].max(), z[:, 3].min(), z[-1, 4]],
                                    w.iloc[0][["o", "h", "l", "c"]], rtol=1e-10, atol=1e-9)):
            raise ValueError("benchmark_gap")
        prices = [z[14, 4]] + [w.c.iloc[k//60-1] for k in POLICY["horizons_minutes"][1:]]
        paths.append(np.array(prices) / d.c.iloc[i] - 1)
    if not np.isfinite(paths).all():
        raise ValueError("benchmark_prices")
    stats = directional_stats(np.asarray(paths), (.0002, .0005, max(.0001, slippage)))
    return dict(n=len(ids), minute_replay=True, horizons=stats, observations=times, scenario=directional_paths(paths, cut))
