"""Read-only BTC scenario challengers. Match all frames at the same historical hour."""

import numpy as np

import storyboard
from client import HOUR, clean, kst
from fractal100 import HISTORY, P, cluster, frame_distances, lock_days, replay

RULE = "btc-scenario-picks-1"
HORIZONS = (24, 48)
BLOCKS = ("flow", "swing", "regime", "pressure")


def features(b, idx):
    # Most recent first. None of the following windows crosses its anchor.
    j = idx[:, None] - np.arange(100)
    c, h, lows, v = [b[col].to_numpy()[j] for col in ("c", "h", "l", "v")]
    ret = c[:, :-1] - c[:, 1:]
    true_range = np.maximum(h[:, :-1], c[:, 1:]) - np.minimum(lows[:, :-1], c[:, 1:])
    atr = true_range[:, :14].mean(1)
    if min(atr) <= 0:
        raise ValueError("zero ATR")

    def ema(span):
        w = (1 - 2 / (span + 1)) ** np.arange(100)
        return (c * w).sum(1) / w.sum()

    bias = ret[:, :14].sum(1) / np.maximum(np.abs(ret[:, :14]).sum(1), 1e-9)
    now = c[:, 0]
    flow = [ret[:, 0] / atr, (now - c[:, 6]) / atr, bias, (ema(8) - ema(21)) / atr]
    # Match distance and age of swing extremes, including the move into them.
    high = h[:, :24].max(1)
    low = lows[:, :24].min(1)
    swing = [
        (high - now) / atr,
        (now - low) / atr,
        h[:, :24].argmax(1) / 24,
        lows[:, :24].argmin(1) / 24,
        (now - low) / np.maximum(high - low, 1e-9),
    ]
    regime = [
        atr / now,
        atr / np.maximum(true_range.mean(1), 1e-9),
        np.abs(now - c[:, 24]) / np.maximum(np.abs(ret[:, :24]).sum(1), 1e-9),
    ]
    # Volume and failed breaches are OHLCV proxies, not observable stop orders.
    volume = v[:, :24]
    share = volume / np.maximum(volume.sum(1, keepdims=True), 1e-9)
    location = (2 * c[:, :24] - h[:, :24] - lows[:, :24]) / np.maximum(
        h[:, :24] - lows[:, :24], 1e-9
    )
    pressure = [
        share[:, 0] * 24,
        (share * location).sum(1),
        (h[:, 0] - h[:, 1:24].max(1)) / atr,
        (lows[:, 1:24].min(1) - lows[:, 0]) / atr,
        (now - (share * c[:, :24]).sum(1)) / atr,
    ]
    return dict(flow=flow, swing=swing, regime=regime, pressure=pressure)


def distance(columns):
    x = np.column_stack(columns)
    # Robust training-only scaling and log distance (Lorentzian-style).
    q = np.percentile(x[92:], [25, 75], axis=0)
    return np.log1p(np.abs(x - x[0]) / np.maximum(q[1] - q[0], 1e-9)).mean(1)


def peers(d, at):
    base = {}
    blocks = {k: [] for k in BLOCKS}
    scales = []
    shapes = []
    story = []
    for name, f in P["frames"].items():
        b, idx, scale, dist = frame_distances(d, at, f)
        days, split = lock_days(dist)
        base[name] = (days, split, scale)
        shapes.append(dist)
        story.append(storyboard.match_distance(b, idx, dist))
        scales.append(scale)
        for k, cols in features(b, idx).items():
            blocks[k].append(distance(cols))
    eligible = np.max(shapes, axis=0) <= 1.75
    shape = np.mean(shapes, axis=0)
    extra = {k: np.mean(v, axis=0) for k, v in blocks.items()}
    scale = np.exp(np.mean(np.log(scales), axis=0))
    variants = dict(
        joint=shape,
        storyboard=np.mean(story, axis=0),
        **{k: shape + v for k, v in extra.items()},
        combined=shape + np.mean(list(extra.values()), axis=0),
    )
    for name, dist in variants.items():
        days, split = lock_days(dist, eligible)
        base[name] = (days, split, scale)
    return base


def paths_for(data, locked):
    days, _, scale = locked
    i = len(data) - 1 - np.array(days) * 24
    if min(i) < 0 or max(i) + 48 >= len(data):
        raise ValueError("outcome leakage")
    moves = np.log(data[i[:, None] + np.arange(1, 49)] / data[i, None, 2, None])
    projected = data[-1, 2] * np.exp(moves * (scale[0] / scale[days])[:, None, None])
    return projected


def first_touch(values, price, atr):
    # 0=upper first, 1=lower first, 2=neither, 3=intrabar order unknown.
    hours = np.arange(values.shape[1])
    upper = np.where(values[:, :, 0] >= price + atr, hours, len(hours)).min(1)
    lower = np.where(values[:, :, 1] <= price - atr, hours, len(hours)).min(1)
    return np.where(
        upper < lower,
        0,
        np.where(lower < upper, 1, np.where(upper == len(hours), 2, 3)),
    )


def forecast(d, at, models=None):
    d = d[d.t < at].tail(HISTORY)
    if len(d) != HISTORY or not np.array_equal(
        d.t, at - HOUR * np.arange(HISTORY, 0, -1)
    ):
        raise ValueError("history gap")
    data = d[["h", "l", "c"]].to_numpy()
    if (
        not np.isfinite(data).all()
        or data.min() <= 0
        or (data[:, 0] < data[:, 1]).any()
    ):
        raise ValueError("bad candle")
    tr = np.maximum(data[-14:, 0], data[-15:-1, 2]) - np.minimum(
        data[-14:, 1], data[-15:-1, 2]
    )
    atr = float(tr.mean())
    matches = peers(d, at)
    story = None
    if not models or {"storyboard", "seasonal"}.intersection(models):
        locked = matches.pop("storyboard")
        days, split, _ = locked
        price = data[-1, 2]
        ctx = storyboard.context(d.tail(100).reset_index(drop=True), price, atr)
        paths = paths_for(data, locked)
        story = dict(version=storyboard.VERSION, context=ctx)
        for h in HORIZONS:
            sub = paths[:, :h]
            p = storyboard.plan(sub[:split], days[:split], price, atr, ctx)
            if p["status"] == "issued":
                p["touch"] = np.bincount(first_touch(sub[:10], price, atr), minlength=4)
                p["recent"] = [storyboard.events(x, p) for x in sub[split:]]
            story[str(h)] = p
    result = {}
    if not models or "seasonal" in models:
        days, split, _ = locked
        adjusted = storyboard.seasonal_paths(data, days, paths)
        result["seasonal"] = dict(days=days, split=split)
        for h in HORIZONS:
            sub = adjusted[:, :h]
            idx = storyboard.consensus(sub[:split], atr)
            result["seasonal"][str(h)] = dict(
                day=days[idx],
                hlc=sub[idx],
                touch=np.bincount(first_touch(sub[:split], price, atr), minlength=4),
            )
    for name, locked in matches.items():
        if models and name not in models:
            continue
        days, split, _ = locked
        values = paths_for(data, locked)
        result[name] = dict(days=days, split=split)
        for h in HORIZONS:
            path = values[:, :h]
            logs = np.log(path[:, :, 2] / data[-1, 2])
            groups = cluster(logs, split)
            g = groups[0]
            tally = np.bincount(first_touch(path, data[-1, 2], atr), minlength=4)
            representative = path[g["index"]]
            result[name][str(h)] = dict(
                day=days[g["index"]],
                hlc=representative,
                touch=tally,
                group_train=g["train"],
                group_recent=g["recent"],
            )
    return dict(
        rule=RULE,
        at=at,
        price=data[-1, 2],
        atr=atr,
        models=result,
        storyboard=story,
        manual_only=True,
    )


def score(pred, real, price):
    # Preserve the original close-path test; report intrabar extremes separately.
    if pred.shape != real.shape or len(pred) not in HORIZONS:
        raise ValueError("incomplete horizon")

    def extrema(x):
        return np.array([x[:, 0].argmax(), x[:, 1].argmin()])

    i, j = extrema(pred), extrema(real)
    ph, pl = pred[i[0], 0], pred[i[1], 1]
    rh, rl = real[j[0], 0], real[j[1], 1]
    timing = abs(i - j)
    order = np.sign(i[0] - i[1]) == np.sign(j[0] - j[1]) and i[0] != i[1]
    hit = replay(real[None, :, 2], pred[:, 2])[0]
    return dict(
        full=hit,
        wick_full=bool(
            hit
            and order
            and max(timing) <= 2
            and max(abs(ph / rh - 1), abs(pl / rl - 1)) <= P["hourly_tolerance"]
        ),
        direction=np.sign(pred[-1, 2] - price) == np.sign(real[-1, 2] - price),
        order=bool(order),
        high_hours=timing[0],
        low_hours=timing[1],
        high_error=100 * abs(ph / rh - 1),
        low_error=100 * abs(pl / rl - 1),
        amplitude_error=100 * abs((ph - pl) - (rh - rl)) / price,
        close_mae=100 * np.mean(abs(pred[:, 2] / real[:, 2] - 1)),
        end_error=100 * abs(pred[-1, 2] / real[-1, 2] - 1),
    )


def evaluate(frozen, d, h):
    at = frozen["at"]
    rows = d[(d.t >= at) & (d.t < at + h * HOUR)]
    if not np.array_equal(rows.t, at + HOUR * np.arange(h)):
        raise ValueError("outcome gap")
    real = rows[["h", "l", "c"]].to_numpy()
    actual = int(first_touch(real[None], frozen["price"], frozen["atr"])[0])
    result = {}
    models = dict(frozen["models"])
    story = frozen.get("storyboard")
    if story and story[str(h)]["status"] == "issued":
        models["storyboard"] = story
    for k, v in models.items():
        guess = v[str(h)]
        metrics = score(np.asarray(guess["hlc"]), real, frozen["price"])
        prob = np.array(guess["touch"]) / sum(guess["touch"])
        metrics["touch_brier"] = np.sum((prob - np.eye(4)[actual]) ** 2)
        if k == "storyboard":
            metrics["event"] = storyboard.events(real, guess)
        result[k] = metrics
    return result


def attach(report, client, now):
    """Capture predictions and evaluate matured forecasts without changing any decision."""
    at = now // HOUR * HOUR
    try:
        history = client.post(op="scenario_picks", at=at)
        if not isinstance(history, dict) or not isinstance(history.get("due"), list):
            raise TypeError("invalid history")
        d = client.bars("b", "BTC", "1h", HISTORY, now)
        current = history["current"]
        if current is None:
            current = forecast(d, at)
        if current["at"] != at or current["rule"] != RULE or not current["manual_only"]:
            raise ValueError("invalid snapshot")
        report["scenario_picks"] = clean(current)
        scored = []
        for item in history["due"]:
            prev, h = item["forecast"], item["hours"]
            if prev["rule"] != RULE or h not in HORIZONS or prev["at"] + h * HOUR > at:
                raise ValueError("premature evaluation")
            scored.append(
                dict(
                    origin=item["run_id"],
                    hours=h,
                    at=prev["at"],
                    scores=evaluate(prev, d, h),
                )
            )
        report["scenario_scores"] = clean(scored)
        from locked_paths import build, render

        lock = build(current, d.tail(HISTORY), history)
        msg = (
            f"BTC · {kst(at)} KST · 분석 차트 · 만기 검증 {len(scored)}건\n\n"
            + render(lock)
        )
        report["locked_paths"] = lock
    except Exception as exc:  # noqa: BLE001 - isolate optional research
        msg = "시나리오 비교 불가 · " + type(exc).__name__
        report["scenario_error"] = msg
        print(msg, flush=True)
    report["route_report"] = msg + "\n\n" + report.get("route_report", "")
