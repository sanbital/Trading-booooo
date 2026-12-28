import unittest
from client import POLICY, clean, np
from gates import audit
from strategy import replay

P = dict(
    side="SHORT", entry=100, stop=103, targets=[97, 94, 90], split=POLICY["split"], rr=2
)
F = (0, 0, 0)


def run(*candles, **kw):
    return replay([(i, *x) for i, x in enumerate(candles)], P, F, **kw)


class ReplayTests(unittest.TestCase):
    def test_miss_and_touch(self):
        r = run((100, 95, 97))
        self.assertEqual(r["tag"], "unfilled")
        self.assertEqual(r["net"], 0)

    def test_stop_first(self):
        r = run((101, 99, 100), (104, 89, 99))
        self.assertEqual(r["tag"], "stop_after_0")
        self.assertAlmostEqual(r["net"], -0.03)

    def test_tp1_stop(self):
        r = run((101, 99, 100), (101, 96, 98), (104, 98, 103))
        self.assertEqual(r["tag"], "stop_after_1")
        self.assertAlmostEqual(r["net"], 0.4 * 0.03 - 0.6 * 0.03)

    def test_two_targets(self):
        r = run((101, 99, 100), (100, 93, 95), (105, 94, 103))
        self.assertEqual(r["tag"], "stop_after_2")
        self.assertAlmostEqual(r["net"], 0.4 * 0.03 + 0.35 * 0.06 - 0.25 * 0.03)

    def test_three(self):
        r = run((101, 99, 100), (99, 89, 91))
        self.assertEqual(r["tag"], "all_tp")
        self.assertAlmostEqual(r["net"], 0.4 * 0.03 + 0.35 * 0.06 + 0.25 * 0.10)

    def test_expire(self):
        r = run((99, 96, 98), (101, 99, 100), (100, 93, 94))
        self.assertEqual(r["expired"], [0])
        self.assertEqual(r["tp"], [1])
        self.assertEqual(r["tag"], "time_exit")

    def test_partial(self):
        r = run((101, 99, 100), (99, 89, 90), partial=0.5)
        self.assertAlmostEqual(r["net"], 0.4 * 0.03 + 0.1 * 0.06)

    def test_long(self):
        p = {**P, "side": "LONG", "stop": 97, "targets": [103, 106, 110]}
        r = replay([(0, 101, 99, 100), (1, 104, 99, 102), (2, 100, 96, 97)], p, F)
        self.assertAlmostEqual(r["net"], 0.4 * 0.03 - 0.6 * 0.03)

    def test_fees_and_funding(self):
        r = replay(
            [(0, 101, 99, 100), (1, 101, 99, 100)],
            P,
            (0.001, 0.002, 0.003),
            [(1, 0.0001)],
        )
        self.assertAlmostEqual(r["net"], -0.0059)

    def test_missing_is_not_success(self):
        c = {"market": "b:BTC", "errors": []}
        audit(c, {}, {})
        self.assertEqual(len(c["checklist"]), 26)
        self.assertEqual(c["decision"], "HOLD")
        self.assertTrue(c["checklist"]["20_순기대수익"]["missing"])
        self.assertEqual(clean(np.nan), None)

    def test_no_auto(self):
        self.assertFalse(POLICY["authority"]["automatic_orders"])
        self.assertEqual(POLICY["authority"]["execution"], "manual_only")
        self.assertAlmostEqual(sum(POLICY["split"]), 1)

    def test_reject_negative(self):
        c = {
            "market": "b:T",
            "replay": {"ev": -0.01, "exclusive_outcomes": {}},
            "metrics": {},
        }
        audit(c, {}, {})
        self.assertIn("기대값 또는 안정성 미달", c["blockers"])
        self.assertEqual(c["decision"], "HOLD")


class OmissionTests(unittest.TestCase):
    def test_every_required_field_fails_closed(self):
        # Isolated synthetic positive control. Nothing is sent to storage.
        from copy import deepcopy

        keys = [k for fields in POLICY["checklist"].values() for k in fields]
        self.assertEqual(len(keys), 152)
        core = {
            k: 1 for name, fields in POLICY["checklist"].items()
            if 4 <= int(name[:2]) <= 10 for k in fields
        }
        for k in ("liquidity", "stop_clusters", "liquidations", "depth", "imbalance", "slippage"):
            core.pop(k)
        for group in ("patterns", "candles"):
            core[group] = dict.fromkeys(POLICY[group], False)
        core["ema"] = dict.fromkeys(POLICY["required_ema"], 1)
        paths = {m: {"n": 100} for m in POLICY["horizons_minutes"]}
        bench = {"bias": "SHORT", "replay": {"horizons": paths}}
        evidence = dict(method="structure_first_v1", stop=103, pivot=102, training_n=70,
                        fib=102, anchor=102, trend=102, volume=102, atr=2.5,
                        adverse_4h_median=.01, reference_close=99, candle="confirmed")
        plan = dict(P, stop_evidence=evidence, invalidation=102, confluence=["volume", "trend", "structure"], signal_confirmed=True)
        replay_data = dict(
            n=100, entries=80, holdout_n=30, horizons=paths, stable=True,
            tp_given_fill=[.7, .4, .25], direct_stop_given_fill=.25,
            minute_replay=True, ev=.01, conditional_ev=.0125, holdout=.01,
            exclusive_outcomes={"a": {"probability": .6}, "b": {"probability": .4}},
        )
        alias = dict(sample="n", tp_probabilities="tp_given_fill", direct_stop="direct_stop_given_fill")
        base = {
            "market": "b:TEST",
            "frames": {f: core.copy() for f in POLICY["frames"]},
            "metrics": {k: True for k in keys if k not in POLICY["frames"]
                        and k not in core and k not in plan and k not in replay_data
                        and k not in alias and k not in ("btc_direction", "btc_paths", "scenario", "btc_scenario")},
            "plan": plan, "replay": replay_data,
        }
        from elliott import classify
        for frame in base["frames"].values():
            frame["elliott"] = dict(state="후보", pivots=[["a",10],["b",20],["c",15]],
                                    count=classify([10,20,15]))
        bench["frames"] = deepcopy(base["frames"])
        from scenarios import describe
        replay_data["scenario"]=describe({"UUUU":70},{"DDDD":30})
        bench["replay"].update(n=100,scenario=deepcopy(replay_data["scenario"]))
        from test_integrated import install_proof
        bench["market"]="b:BTC"
        for item in (base,bench):
            install_proof(item)
        audit(base, bench, {})
        self.assertEqual(base["decision"], "PASS", base["blockers"])
        for owner in ("asset", "btc"):
            for tf in POLICY["frames"]:
                with self.subTest(owner=owner, frame=tf):
                    c, btc = deepcopy((base, bench))
                    (c if owner=="asset" else btc)["frames"][tf]["elliott"]["count"] = None
                    audit(c, btc, {})
                    self.assertEqual(c["decision"], "HOLD")
        for key in keys:
            with self.subTest(key=key):
                c, btc = deepcopy((base, bench))
                if key == "btc_direction":
                    del btc["bias"]
                elif key in ("integrated_history","btc_integrated_history"):
                    del (btc if key=="btc_integrated_history" else c)["metrics"]["integrated"]
                elif key=="btc_scenario":
                    del btc["replay"]["scenario"]
                elif key == "btc_paths":
                    del btc["replay"]["horizons"]
                elif key in ("elliott","btc_elliott"):
                    del (btc if key=="btc_elliott" else c)["frames"]["1h"]["elliott"]
                elif key in POLICY["frames"]:
                    del c["frames"][key]
                elif key in core:
                    del c["frames"]["1h"][key]
                else:
                    field = alias.get(key, key)
                    section = next(d for d in ("metrics", "plan", "replay") if field in c[d])
                    del c[section][field]
                audit(c, btc, {})
                self.assertEqual(c["decision"], "HOLD")
                self.assertTrue(any(key in row["missing"] for row in c["checklist"].values()))

    def test_inconsistent_probabilities(self):
        from gates import valid_outcomes
        for bad in [None, {}, {"a": {}}, {"a": {"probability": .8}},
                    {"a": {"probability": 1.1}, "b": {"probability": -.1}}]:
            self.assertFalse(valid_outcomes(bad))
