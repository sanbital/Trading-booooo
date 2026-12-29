import concurrent.futures as cf
from tempfile import TemporaryDirectory

from calibrate import END, MARKETS
from calibration_replay import labels, profiles
from candle_route import DAY
from client import COLS, HOUR, STEPS, Path, http, json, np, pd, time
from pair import aggregate


def grab(path):
    for i in range(5):
        try:
            with http.urlopen(
                "https://fapi.binance.com/fapi/v1/" + path, timeout=15
            ) as r:
                return json.load(r)
        except Exception:
            if i == 4:
                raise
            time.sleep(1 + i)


def load(job):
    s, tf, end, n = job
    path = cache / f"{s}-{tf}-{end}-{n}"
    if not path.exists():
        x = grab(f"klines?symbol={s}USDT&interval={tf}&endTime={end - 1}&limit={n}")
        assert len(x) == n, (job, len(x))
        path.write_text(json.dumps(x))
    return [
        [float(r[j]) for j in [0, 1, 2, 3, 4, 5, 7, 9]]
        for r in json.loads(path.read_text())
    ]


def build(s):
    with cf.ThreadPoolExecutor(5) as pool:
        x = {}
        for tf in ["15m", "1h", "4h", "1d"]:
            st = STEPS[tf]
            end = END // st * st
            n = (730 + (720 if tf != "1d" else 0)) * DAY // st + 550
            jobs = [(s, tf, end - i * st, min(1000, n - i)) for i in range(0, n, 1000)]
            f = (
                pd.DataFrame(
                    [r for batch in pool.map(load, jobs) for r in batch], columns=COLS
                )
                .sort_values("t")
                .reset_index(drop=True)
            )
            assert (np.diff(f.t) == st).all() and f.t.iloc[-1] + st == end
            x[tf] = f
        x["30m"] = aggregate(x["15m"])
        f = []
        start = END - 730 * DAY
        while start < END:
            a = grab(
                f"fundingRate?symbol={s}USDT&startTime={start}&endTime={END - 1}&limit=1000"
            )
            f.extend(a)
            if len(a) < 1000:
                break
            start = a[-1]["fundingTime"] + 1
        print(s, len(f), flush=True)
        assert len(f) >= 2189
        return x, f


if __name__ == "__main__":
    times = END - np.arange(1450)[:, None] * DAY - np.arange(2, 25, 2) * HOUR
    with TemporaryDirectory() as tmp:
        cache = Path(tmp)
        for s in MARKETS:
            d, f = build(s)
            arrays = {tf: profiles(d, tf, times) for tf in ("4h", "30m")}
            rows = labels(s, times, d, f, arrays)
            Path(s + ".labels.json").write_text(json.dumps(rows))
