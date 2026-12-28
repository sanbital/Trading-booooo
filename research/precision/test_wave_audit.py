import unittest

import numpy as np

from wave_audit import matches, measure, summarize


class TestWave(unittest.TestCase):
    def setUp(self):
        self.a = np.array(
            [[102, 98, 100], [101, 97, 99], [100, 96, 99], [104, 98, 101]], float
        )
        self.r = measure(self.a, [2, 4], 100)

    def test_sequence(self):
        self.assertEqual(self.r["code"], "DHL/ULH")
        self.assertEqual(self.r["whole"]["low_min"], 2)
        self.assertAlmostEqual(self.r["whole"]["rebound"], 104 / 96 - 1)
        self.assertAlmostEqual(self.r["whole"]["drawdown"], 96 / 102 - 1)
        self.assertAlmostEqual(self.r["whole"]["runup"], 104 / 96 - 1)

    def test_ambiguous(self):
        self.a[0, 1] = 95
        a = measure(self.a, [2, 4], 100)
        self.assertIn("?", a["code"])
        self.assertFalse(matches(a, a, [2, 4]))
        with self.assertRaises(ValueError):
            measure(self.a[:-1], [2, 4], 100)

    def test_joint(self):
        self.a[0, 0] = 107
        b = measure(self.a, [2, 4], 100)
        self.assertEqual(b["code"], self.r["code"])
        self.assertFalse(matches(b, self.r, [2, 4]))
        route = {
            "at": 0,
            "target": 240000,
            "minutes": [2, 4],
            "train_peers": [0] * 30,
            "frames": {},
            "route": "DU",
        }
        cases = [dict(self.r, start=i, base=100) for i in range(40)]
        x = summarize(route, cases)
        self.assertEqual(x["state"], "verified")
        self.assertEqual(x["joint"], [30, 10])
        self.assertEqual(x, summarize(route, cases))
        self.assertFalse(summarize(route, cases[:30] + [b] * 10)["forecast"])
        self.assertFalse(summarize(route, cases[:39])["forecast"])

    def test_redraw(self):
        from wave_audit import plot_points

        p = dict(
            at=2000000,
            minutes=[2, 4],
            state="unverified",
            example=1000,
            cases=[dict(self.r, start=1000, base=100, historical_base=50)],
        )
        points = plot_points(p)
        self.assertEqual(points[0], (1000, 50, "start"))
        self.assertEqual(
            [x[2] for x in points[1:]], ["high", "low", "close", "low", "high", "close"]
        )
        p.update(state="verified", forecast=self.r["parts"])
        self.assertEqual(plot_points(p)[0], (2000000, 100, "start"))
