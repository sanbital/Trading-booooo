from unittest import TestCase
from unittest.mock import Mock
from client import HOUR, POLICY, np, pd, STEPS
from integrated import select_history, admitted, match, CFG, signature
from scenarios import directional_paths
from technical import analyze
from elliott import classify

AT = 1798452000000


def install_proof(c):
    market = c["market"]
    times = [AT - (9000 - 48 * i) * HOUR for i in range(70)] + [
        AT - (2000 - 48 * i) * HOUR for i in range(30)
    ]
    c.setdefault("metrics", {})["integrated"] = dict(
        method=CFG["method"],
        market=market,
        frames=POLICY["frames"],
        seen=100,
        split=AT - 90 * 24 * HOUR,
        train=70,
        holdout=30,
        runs=list(map(str, range(100))),
        starts=times,
        max_group=[0.5] * 100,
        state="ready",
        missing=[],
    )
    c["observation"] = dict(method=CFG["method"], market=market, at=AT, missing=[])
    c["replay"]["observations"] = times.copy()


def observation(market, t):
    return dict(
        method=CFG["method"],
        market=market,
        at=t,
        missing=[],
        groups={
            tf + "/" + k: {k: [0.1]}
            for tf in POLICY["frames"]
            for k in [
                "path",
                "wave",
                "profile",
                "fib",
                "momentum",
                "structure",
                "volume",
                "gann",
                "pattern",
            ]
        }
        | {k: {k: [0.2]} for k in ["book", "flow", "environment", "relative"]},
    )


def row(i, h):
    t = AT - h * HOUR
    return dict(
        id=i,
        run_id=str(i),
        saved_ms=t - 10000,
        asset=observation("b:ETH", t - 20000),
        btc=observation("b:BTC", t - 20000),
    )


class JointTests(TestCase):
    def setUp(self):
        self.client = Mock()
        self.d = pd.DataFrame(dict(t=AT - HOUR * np.arange(9000, 0, -1)))
        self.live = observation("b:ETH", AT)
        self.btc = observation("b:BTC", AT)
        self.rows = [row(i + 1, 8800 - i * 48) for i in range(30)] + [
            row(i + 31, 1400 - i * 48) for i in range(10)
        ]

    def test_full_path_and_lineage(self):
        self.client.post.return_value = self.rows
        ids, cut, m = select_history(self.client, self.d, self.live, self.btc)
        self.assertEqual((len(ids), cut), (40, 30))
        self.assertEqual(m["integrated"]["state"], "ready")
        c = dict(
            market="b:ETH",
            observation=self.live,
            metrics=m,
            replay=dict(
                n=40,
                scenario=directional_paths(np.zeros((40, 8)), cut),
                observations=[int(self.d.t.iloc[i]) + HOUR for i in ids],
            ),
        )
        self.assertTrue(admitted(c))
        c["replay"]["observations"].reverse()
        self.assertFalse(admitted(c))

    def test_failures(self):
        for source in ["asset", "btc"]:
            for family in self.live["groups"]:
                r = row(1, 500)
                first = next(iter(r[source]["groups"][family]))
                r[source]["groups"][family][first] = [3]
                self.assertEqual(match(self.d, AT, self.live, self.btc, [r])[0], [])
                del r[source]["groups"][family]
                self.assertEqual(match(self.d, AT, self.live, self.btc, [r])[0], [])
        self.btc["missing"] = ["1m/wave/elliott"]
        self.assertEqual(
            select_history(self.client, self.d, self.live, self.btc)[2]["integrated"][
                "state"
            ],
            "incomplete",
        )
        self.client.post.assert_not_called()

    def test_no_lookahead_overlap_cross_split_or_gaps(self):
        rows = [
            row(i, h) for i, h in enumerate([500, 500, 501, 47, 2161, 700, 900, 1000])
        ]
        rows[-1]["asset"]["at"] = AT
        rows[-2]["btc"]["missing"] = ["news"]
        self.d = self.d[self.d.t != AT - 690 * HOUR]
        ids, cut, m = match(self.d, AT, self.live, self.btc, rows)
        self.assertEqual(len(ids), 1)
        self.assertEqual(cut, 0)
        self.assertEqual(m["integrated"]["starts"], [AT - 501 * HOUR])

    def test_real_indicator_shapes(self):
        rng = np.random.default_rng(5)
        frames = {}
        for tf, step in STEPS.items():
            c = 100 + np.cumsum(rng.normal(size=250))
            d = pd.DataFrame(
                dict(
                    t=(AT // step - np.arange(250, 0, -1)) * step,
                    o=c - 0.1,
                    c=c,
                    h=c + 1,
                    l=c - 1,
                    v=10.0,
                    buy=4.0,
                    q=c * 10,
                )
            )
            f = frames[tf] = analyze(d, tf)
            f["elliott"] = dict(
                pivots=[["a", 80], ["b", 100], ["c", 90]],
                state="후보",
                count=classify([80, 100, 90]),
            )
        sig = signature("b:BTC", frames, {}, AT)
        self.assertFalse([k for k in sig["missing"] if k.split("/")[0] in STEPS])
        frames["1m"]["closed"] = "future"
        frames["4h"]["elliott"] = None
        del frames["1d"]["poc"]
        sig = signature("b:BTC", frames, {}, AT)
        for key in [
            "1m/closed",
            "4h/wave/elliott",
            "1d/profile/poc",
            "flow/oi",
            "environment/news",
        ]:
            self.assertIn(key, sig["missing"])

    def test_short_history_does_not_fall_back(self):
        self.client.post.return_value = self.rows[:-1]
        self.assertEqual(
            select_history(self.client, self.d, self.live, self.btc)[2]["integrated"][
                "state"
            ],
            "collecting",
        )

    def test_reject_lookahead_during_full_replay(self):
        from strategy import benchmark_paths

        d = self.d.assign(o=100.0, c=100.0, l=99.0, h=101.0)
        self.client.post.return_value = self.rows
        ids, cut, m = select_history(self.client, d, self.live, self.btc)
        self.client.data.return_value = [
            [
                [int(d.t.iloc[i]) + HOUR + j * 60000, 100, 101, 99, 100, 1, 100, 1]
                for j in range(60)
            ]
            for i in ids
        ]
        b = benchmark_paths(self.client, d, ids, cut, 0.0001)
        c = dict(market="b:ETH", metrics=m, observation=self.live, benchmark=b)
        self.assertTrue(admitted(c))
        self.assertEqual(b["scenario"]["all"]["full"], 40)
        d.loc[ids[0] + 1, "c"] = 99.9
        self.assertEqual(select_history(self.client, d, self.live, self.btc)[0], ids)
        self.assertRaises(ValueError, benchmark_paths, self.client, d, ids, cut, 0.0001)

    def test_minute_path_requires_original_cohort(self):
        from integrated import matched_windows

        c = dict(
            market="b:BTC",
            replay=dict(n=100, scenario=directional_paths(np.zeros((100, 8)), 70)),
        )
        install_proof(c)
        c["metrics"]["live"] = 100
        minutes = {
            t: (100, [[t, 102, 99, 100], [t + 60000, 104, 99, 103]])
            for t in c["replay"]["observations"]
        }
        windows = [(1, 99, 100, "min"), (2, 103, 104, "max")]
        out = matched_windows(c, minutes, windows)
        self.assertEqual(out["route_lock"]["route"], "FU")
        self.assertEqual(out["route_lock"], matched_windows(c, dict(reversed(list(minutes.items()))), windows)["route_lock"])
        self.assertEqual(out["holdout"]["extrema"][-1]["cumulative"], 30)
        minutes[next(iter(minutes))][1][0][0] += 1
        with self.assertRaises(ValueError):
            matched_windows(c, minutes, windows)
        minutes.popitem()
        with self.assertRaises(ValueError):
            matched_windows(c, minutes, windows)
