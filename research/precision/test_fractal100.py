import unittest
from unittest.mock import Mock
import numpy as np
import pandas as pd
from fractal100 import HISTORY, HOUR, build, attach, replay, cluster


class Fractal100(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        n = HISTORY + 1
        p = np.exp(np.random.default_rng(7).normal(0, 0.003, n).cumsum()) * 100
        cls.at = 1798808400000
        cls.data = pd.DataFrame(
            dict(
                t=cls.at + np.arange(-HISTORY, 1) * HOUR,
                o=p,
                c=p,
                h=p * 1.001,
                l=p * 0.999,
                v=10,
            )
        )
        cls.r = build(cls.data, cls.at)

    def test_windows(self):
        for f, x in zip([1, 4, 24], self.r["frames"].values()):
            self.assertEqual(x["bars"], 100)
            self.assertEqual(x["last_close_at"], self.at // (HOUR * f) * (HOUR * f))
            self.assertEqual(len(x["path"]), 24)
            self.assertTrue(all(2 <= d <= 720 for d in x["days"]))
            self.assertTrue(min(np.diff(sorted(x["days"]))) >= 2)
            self.assertLess(x["groups"][0]["index"], x["train"])
        self.assertEqual(self.r, build(self.data.iloc[:-1], self.at))
        with self.assertRaises(ValueError):
            build(self.data.drop(3000), self.at)

    def test_no_holdout_fit(self):
        paths = np.random.default_rng(13).normal(size=(100, 24))
        old = cluster(paths, 70)
        paths[70:] = 500
        self.assertEqual(
            [g["index"] for g in old], [g["index"] for g in cluster(paths, 70)]
        )

    def test_order(self):
        x = np.array([100.0, 100.1, 100.2, 100.3])
        self.assertEqual(
            replay(np.array([x, x[::-1], x * 1.02]), x), [True, False, False]
        )

    def test_previous(self):
        updated = build(self.data, self.at + HOUR, self.r)
        for x in updated["frames"].values():
            self.assertEqual(x["audit"]["remaining"], 23)
            self.assertIn("original_full", x["audit"])
        client = Mock()
        client.post.return_value = [dict(anchor_ms=self.at, analysis=self.r)]
        report = {"recommendations": []}
        attach(report, client, self.at + 100)
        self.assertEqual(report["fractal100"], self.r)
        self.assertEqual(report["recommendations"], [])
        client.bars.assert_not_called()
        client.post.side_effect = TimeoutError
        report = {}
        attach(report, client, self.at)
        self.assertIn("fractal100_error", report)
        client.bars.assert_not_called()
