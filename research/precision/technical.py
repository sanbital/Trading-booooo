"""All indicators use closed candles. Gann uses ATR per bar as price/time unit."""

from elliott import analyze_waves
from client import POLICY, np, pd, kst, STEPS


def ema(x, n):
    return x.ewm(span=n, adjust=False, min_periods=n).mean()


def wilder(x, n=14):
    return x.ewm(alpha=1 / n, adjust=False, min_periods=n).mean()


def series(d):
    prev = d.c.shift()
    tr = pd.concat([d.h - d.l, (d.h - prev).abs(), (d.l - prev).abs()], axis=1).max(
        axis=1
    )
    atr = wilder(tr)
    up = d.h.diff()
    dn = -d.l.diff()
    p = wilder(up.where((up > dn) & (up > 0), 0)) / atr
    m = wilder(dn.where((dn > up) & (dn > 0), 0)) / atr
    adx = 100 * wilder((p - m).abs() / (p + m).replace(0, np.nan))
    rsi = (
        100
        * wilder(d.c.diff().clip(lower=0))
        / wilder(d.c.diff().abs()).replace(0, np.nan)
    )
    return atr, rsi, adx


def slope(x):
    return float(np.polyfit(np.arange(len(x)), x, 1)[0])


def profile(d):
    # Spread volume across each candle's range. This is not tick-by-tick VP.
    edges = np.linspace(d.l.min(), d.h.max(), 65)
    if edges[-1] <= edges[0]:
        raise ValueError("flat range")
    hi = d.h.to_numpy()[:, None]
    lo = d.l.to_numpy()[:, None]
    w = np.maximum(0, np.minimum(hi, edges[1:]) - np.maximum(lo, edges[:-1]))
    flat = (hi == lo).ravel()
    w[flat, np.clip(np.searchsorted(edges, lo[flat, 0]) - 1, 0, 63)] = 1
    v = ((w / w.sum(axis=1)[:, None]) * d.v.to_numpy()[:, None]).sum(axis=0)
    if v.sum() <= 0:
        raise ValueError("empty profile")
    p = int(v.argmax())
    a = b = p
    while v[a : b + 1].sum() < v.sum() * 0.7:
        if b == 63 or (a > 0 and v[a - 1] > v[b + 1]):
            a -= 1
        else:
            b += 1
    mid = (edges[1:] + edges[:-1]) / 2
    return dict(
        poc=mid[p],
        vah=edges[b + 1],
        val=edges[a],
        hvn=mid[np.argsort(-v)[:5]],
        lvn=mid[np.argsort(v)[:5]],
        method="OHLCV estimate, 64 bins, 70% area",
    )


def analyze(d, frame):
    if len(d) < 202:
        raise ValueError("short history " + frame)
    d = d.reset_index(drop=True)
    x, y = d.iloc[-1], d.iloc[-2]
    c = x.c
    atr, rsi, adx = series(d)
    a = atr.iloc[-1]
    if not a > 0:
        raise ValueError("invalid ATR")
    z = d.tail(48)
    hi, lo = z.h.max(), z.l.min()
    rising = z.h.idxmax() > z.l.idxmin()
    start, end = (lo, hi) if rising else (hi, lo)
    anchor = z.l.idxmin() if rising else z.h.idxmax()
    age = len(d) - 1 - anchor
    tv = (d.h + d.l + d.c) * d.v / 3
    av = tv.loc[anchor:].sum() / d.v.loc[anchor:].sum()
    vp = profile(d.tail(200))
    fib = {str(k): end + (start - end) * k for k in [0.236, 0.382, 0.5, 0.618, 0.786]}
    ext = {str(k): start + (end - start) * k for k in [1.272, 1.618, 2, 2.618]}

    def cycles(cy):
        return [kst(d.t[anchor] + i * STEPS[frame]) for i in cy if i > age][:3]

    means = {n: ema(d.c, n) for n in POLICY["required_ema"]}
    macd = ema(d.c, 12) - ema(d.c, 26)
    signal = ema(macd, 9)
    ma = d.c.tail(20).mean()
    sd = d.c.tail(20).std(ddof=0)
    stoch = (rsi - rsi.rolling(14).min()) / (
        rsi.rolling(14).max() - rsi.rolling(14).min()
    ).replace(0, np.nan)
    last = d.iloc[-21:-1]
    res, sup = last.h.max(), last.l.min()
    rel = x.v / last.v.mean()
    breakout = 1 if c > res else -1 if c < sup else 0
    sh, sl = slope(last.h), slope(last.l)
    prev = d.iloc[-41:-21]
    struct = lambda v: np.sign(v.h.max() - prev.h.max()) + np.sign(
        v.l.min() - prev.l.min()
    )
    trend = struct(last)
    hh = d.h[d.h.eq(d.h.rolling(5, center=True).max())].tail(3)
    ll = d.l[d.l.eq(d.l.rolling(5, center=True).min())].tail(3)

    def triple(s, sign):
        return (
            len(s) == 3
            and abs(s.iloc[-1] - s.iloc[0]) < a
            and sign * (s.iloc[1] - s.iloc[-1]) > a
        )

    def double(s):
        return (
            len(s) > 1
            and abs(s.iloc[-1] - s.iloc[-2]) < 0.5 * a
            and s.index[-1] - s.index[-2] >= 4
        )

    necklo = last.l.min() if len(hh) < 3 else d.l.loc[hh.index[0] : hh.index[-1]].min()
    neckhi = last.h.max() if len(ll) < 3 else d.h.loc[ll.index[0] : ll.index[-1]].max()
    pole = d.c.iloc[-21] - d.c.iloc[-31]
    pats = [
        triple(hh, 1) and c < necklo,
        triple(ll, -1) and c > neckhi,
        double(ll) and c > last.h.max(),
        double(hh) and c < last.l.min(),
        sh < 0 < sl,
        0 < sh < sl,
        sh < sl < 0,
        pole > 3 * a and sh < 0 and sup > d.c.iloc[-31],
        pole < -3 * a and sl > 0 and res < d.c.iloc[-31],
        abs(sh) + abs(sl) < 0.12 * a and res - sup < 5 * a,
        z.c.iloc[13:32].min() < min(z.c.iloc[0], z.c.iloc[-10]) - 3 * a
        and abs(z.c.iloc[0] - z.c.iloc[-10]) < a
        and c > res,
        sup < prev.l.min() and c > prev.h.max() and rel > 1.5,
        res > prev.h.max() and c < prev.l.min() and rel > 1.5,
    ]
    body = abs(c - x.o)
    upper = x.h - max(c, x.o)
    lower = min(c, x.o) - x.l
    hammer = lower >= 2 * body and upper < max(body, 0.05 * a) and lower > 0.3 * a
    candles = [
        c - x.o > a,
        x.o - c > a,
        hammer and trend < 0,
        hammer and trend > 0,
        body <= 0.1 * (x.h - x.l),
        y.o > y.c and x.o <= y.c and c >= y.o,
        y.o < y.c and x.o >= y.c and c <= y.o,
        upper,
        lower,
    ]

    def divergence(sw, sign):
        return (
            len(sw) >= 2
            and sign * sw.diff().iloc[-1] > 0
            and sign * rsi.loc[sw.index].diff().iloc[-1] < 0
        )

    volatility=max(1e-6,float(np.log(d.c.tail(73)).diff().std()))
    return dict(
        elliott=analyze_waves(d),
        trajectory=[np.log(c/d.c.iloc[-1-n])/(volatility*np.sqrt(n))
                    for n in (1,3,6,12,24,48,72)],
        taker_share=(x.buy/x.v if x.v>0 and 0<=x.buy<=x.v else None),
        close=c,
        closed=kst(x.t + STEPS[frame]),
        fib_retracement=fib,
        fib_extension=ext,
        fib_time=cycles([3, 5, 8, 13, 21, 34, 55, 89, 144]),
        gann_fan={
            str(k): start + np.sign(end - start) * k * age * a for k in [0.5, 1, 2]
        },
        gann_eighths=np.linspace(lo, hi, 9),
        gann_time=cycles([8, 16, 24, 32, 45, 60, 90, 120]),
        support=sup,
        resistance=res,
        previous_extremes=[lo, hi],
        swing_structure=trend,
        trendline=[sl, sh],
        channel=[last.l.mean() + 10.5 * sl, last.h.mean() + 10.5 * sh],
        reversal=bool(trend * slope(z.c.tail(6)) < 0),
        breakout=breakout,
        false_breakout=bool((x.h > res and c < res) or (x.l < sup and c > sup)),
        volume_breakout=bool(breakout and rel > 1.5),
        patterns=dict(zip(POLICY["patterns"], pats)),
        candles=dict(zip(POLICY["candles"], candles)),
        ema={n: m.iloc[-1] for n, m in means.items()},
        ema_slope={n: m.diff().iloc[-1] for n, m in means.items()},
        ema_distance={n: c / m.iloc[-1] - 1 for n, m in means.items()},
        rsi=rsi.iloc[-1],
        macd=[macd.iloc[-1], signal.iloc[-1], (macd - signal).iloc[-1]],
        bollinger=[ma - 2 * sd, ma, ma + 2 * sd],
        atr=a,
        adx=adx.iloc[-1],
        stoch_rsi=stoch.iloc[-1],
        obv=(np.sign(d.c.diff()) * d.v).sum(),
        divergence={"bear": divergence(hh, 1), "bull": divergence(ll, -1)},
        volume=x.v,
        turnover=x.q,
        relative_volume=rel,
        turnover_growth=x.q / last.q.mean() - 1,
        vwap=tv.tail(48).sum() / z.v.sum(),
        anchored_vwap=av,
        **vp,
    )


def relative(ds, bench):
    a, b = ds["1h"], bench["1h"]
    z = (
        a.set_index("t")
        .c.to_frame("a")
        .join(b.set_index("t").c.rename("b"), how="inner")
        .tail(721)
    )
    r = z.pct_change().dropna()
    rr = {}
    for minutes in POLICY["relative_minutes"]:
        f = "15m" if minutes < 60 else "1h"
        n = max(1, minutes // 60)
        rr[minutes] = ds[f].c.pct_change(n).iloc[-1] - bench[f].c.pct_change(n).iloc[-1]
    return dict(
        relative_returns=rr,
        up_capture=r.a[r.b > 0.001].mean() / r.b[r.b > 0.001].mean(),
        down_capture=r.a[r.b < -0.001].mean() / r.b[r.b < -0.001].mean(),
        flat_alpha=r.a[r.b.abs() <= 0.001].mean(),
        correlation=r.a.corr(r.b),
        beta=r.a.cov(r.b) / r.b.var(),
        ratio_trend=slope(np.log((z.a / z.b).tail(48))),
    )
