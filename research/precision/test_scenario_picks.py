import unittest
from unittest.mock import Mock
import numpy as np
import pandas as pd
from scenario_picks import (
    HISTORY,
    HOUR,
    attach,
    clean,
    forecast,
    evaluate,
    score,
    first_touch,
)
from fractal100 import build


class Scenarios(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.at = 1798808400000
        p = 50000 * np.exp(
            np.random.default_rng(772).normal(0, 0.002, HISTORY + 48).cumsum()
        )
        cls.data = pd.DataFrame(
            dict(
                t=cls.at + HOUR * np.arange(-HISTORY, 48),
                o=p,
                h=p + 10,
                l=p - 10,
                c=p,
                v=np.arange(len(p)) + 1,
            )
        )
        cls.frozen = clean(forecast(cls.data, cls.at))

    def test_closed_only_and_same_baselines(self):
        changed = self.data.copy()
        changed.loc[changed.t >= self.at, ["h", "l", "c", "v"]] *= 2
        self.assertEqual(self.frozen, clean(forecast(changed, self.at)))
        orig = build(self.data, self.at)
        for f, x in orig["frames"].items():
            model = self.frozen["models"][f]
            self.assertEqual(x["days"], model["days"])
            np.testing.assert_allclose(x["path"], np.array(model["24"]["hlc"])[:, 2])
        for m in self.frozen["models"].values():
            self.assertTrue(min(m["days"]) >= 2)
            self.assertGreaterEqual(min(np.diff(sorted(m["days"]))), 2)
            for h in (24, 48):
                self.assertIn(m[str(h)]["day"], m["days"][: m["split"]])
                self.assertEqual(len(m[str(h)]["hlc"]), h)

    def test_first_touch(self):
        bars = np.array(
            [
                [[103, 99, 100], [101, 96, 100]],
                [[101, 96, 100], [103, 99, 100]],
                [[101, 99, 100], [101, 99, 100]],
                [[104, 96, 100], [101, 99, 100]],
            ]
        )
        np.testing.assert_array_equal(first_touch(bars, 100, 2), [0, 1, 2, 3])

    def test_separate_wicks_and_time(self):
        x = np.array(self.frozen["models"]["combined"]["24"]["hlc"])
        self.assertTrue(score(x, x, 50000)["full"])
        y = x.copy()
        y[0, 0] *= 1.5
        self.assertFalse(score(x, y, 50000)["wick_full"])
        y[1, 2] *= 1.02
        self.assertFalse(score(x, y, 50000)["full"])
        with self.assertRaises(ValueError):
            evaluate(self.frozen, self.data.iloc[:-1], 48)
        self.assertEqual(len(evaluate(self.frozen, self.data, 48)), 9)

    def test_reuse_and_maturity(self):
        client = Mock()
        client.bars.return_value = self.data
        client.post.return_value = dict(current=self.frozen, due=[])
        report = dict(recommendations=[])
        attach(report, client, self.at + 1)
        self.assertEqual(report["scenario_picks"], self.frozen)
        client.post.return_value = dict(
            current=None, due=[dict(run_id="first", hours=48, forecast=self.frozen)]
        )
        attach(report, client, self.at + 48 * HOUR)
        self.assertEqual(report["scenario_scores"][0]["origin"], "first")
        self.assertEqual(report["recommendations"], [])
        client.post.side_effect = TimeoutError
        missing = {}
        attach(missing, client, self.at)
        self.assertNotIn("scenario_picks", missing)
        self.assertIn("scenario_error", missing)
