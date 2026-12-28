import unittest

import numpy as np

from conditional import TF, evaluate, event, freq, level, waves


class Tests(unittest.TestCase):
    def test_barriers(self):
        a = np.array(
            [
                [101, 100.5, 100.7],
                [100.1, 99.9, 100],
                [100.6, 99.8, 100.6],
                [100, 99, 99.5],
            ]
        )
        self.assertEqual(event(a, 100, "support")["label"], "up")
        self.assertEqual(event(a, 98, "support")["label"], "miss")
        self.assertEqual(event(a[:2], 100, "support")["label"], "unresolved")
        a[2, 1] = 99
        self.assertEqual(event(a, 100, "support")["label"], "ambiguous")
        self.assertEqual(event(a[1:][[0, 2]], 100, "resistance")["label"], "down")
        self.assertEqual(event(a[2:], 100, "resistance")["label"], "ambiguous")

    def test_denominator(self):
        self.assertEqual(
            freq(["up", "down", "ambiguous", "unresolved", "miss"])["rates"]["up"], 0.25
        )
        self.assertIsNone(freq(["miss"])["rates"]["up"])

    def test_recent_not_fit(self):
        cases = [([0], "down"), ([1], "up")]
        self.assertIsNone(evaluate(cases * 15, cases, [1])["estimate"])
        best = evaluate(cases * 15, cases * 5, [1])
        self.assertGreater(best["estimate"]["up"], 0.5)
        self.assertIsNone(evaluate(cases * 15, [([1], "down")] * 10, [1])["estimate"])

    def test_levels(self):
        f = {
            "close": 100,
            "support": 99,
            "elliott": {"count":None},
            "poc": 99.01,
            "val": 95,
            "vah": 110,
            "hvn": [],
            "fib_retracement": {"a": 99.02},
            "fib_extension": {},
        }
        frames = dict.fromkeys(TF, f)
        self.assertEqual(level(frames, "support")["price"], 99.02)

    def test_wave(self):
        f = {
            "close": 100,
            "elliott": {
                "count": {"legs": 2, "direction": "상승", "reference": 95},
                "pivots": [[1, 95], [2, 102], [3, 99]],
            },
        }
        a = np.array([[112, 99, 100], [100, 94, 100]])
        self.assertEqual(waves({"15m": f}, a)["15m"]["state"], "target")
        self.assertEqual(waves({"15m": f}, a[::-1])["15m"]["state"], "invalid")

    def test_serialized_features(self):
        from conditional import vector

        f = dict(
            close=100,
            ema={"20": 101},
            atr=1,
            relative_volume=1,
            taker_share=0.45,
            elliott={"count": None},
        )
        self.assertEqual(len(vector(dict.fromkeys(TF, f), dict(price=99, near=[]))), 37)
