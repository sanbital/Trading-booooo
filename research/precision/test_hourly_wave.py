import unittest
from unittest.mock import patch

import numpy as np
import pandas as pd

from hourly_wave import HOUR, attach, build, lock, sequence, turns, wave


class HourlyWave(unittest.TestCase):
    def test_only_distinct_first_hits(self):
        a = np.array([[1, 0, 0], [1, 0, 0], [0, 0, 0], [0, 1, 0]], bool)
        b = np.array([[0, 1, 0], [1, 1, 0], [0, 1, 0], [1, 0, 1]], bool)
        self.assertEqual(sequence([a, b]).tolist(), [True, False, False, False])

    def test_gap(self):
        with self.assertRaises(ValueError):
            lock(pd.DataFrame({"t": list(range(250))}), 250 * HOUR)

    def test_no_same_bar_reversal(self):
        one = np.array([[[1.1, 0.9, 1.0]]])
        self.assertEqual(turns(one, 100, 1, 1, 0)[0]["n"], 0)
        self.assertEqual(turns(np.repeat(one, 2, axis=1), 100, 1, 1, 0)[0]["n"], 1)

    def test_abc(self):
        info = wave({"elliott": {"pivots": list(enumerate([5, 10, 7, 12]))}})
        self.assertEqual(info["names"], ["0", "A", "B", "C"])
        self.assertEqual(info["limit"], 12)

    def test_closed_only(self):
        from client import COLS

        rng = np.random.default_rng(9)
        p = np.exp(rng.normal(0, 0.002, 500).cumsum()) * 100
        d = pd.DataFrame(
            dict(
                t=np.arange(500) * HOUR,
                o=p,
                c=p,
                h=p + 1,
                l=p - 1,
                v=10,
                q=p * 10,
                buy=5,
            )
        )[COLS]
        a = build(d, 499 * HOUR)
        d.loc[499, "c"] = 1000000
        self.assertEqual(a, build(d, 499 * HOUR))
        self.assertTrue(all(t <= 451 * HOUR for batch in a["accepted"] for t in batch))
        self.assertEqual(sum(a["trend"]["24"]["total"]), a["n"])

    @patch("hourly_wave.render", return_value="report")
    @patch("hourly_wave.build", return_value={"manual_only": True})
    def test_no_score_gate(self, compute, render):
        from unittest.mock import Mock

        r = {
            "candidates": [{"market": "b:BTC", "decision": "HOLD"}],
            "recommendations": [],
        }
        attach(r, Mock(), 500 * HOUR)
        self.assertTrue(compute.called)
        self.assertEqual(r["recommendations"], [])
        self.assertEqual(r["candidates"][0]["decision"], "HOLD")
