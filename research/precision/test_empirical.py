import json
import unittest
from pathlib import Path

import pandas as pd

from calibrate import END, MARKETS, SPLIT, fit, grid
from empirical import KEYS, apply_model, calculate, inputs

ROOT = Path(__file__).parent


class Calibration(unittest.TestCase):
    def test_split(self):
        with self.assertRaises(ValueError):
            fit(pd.DataFrame({"t": [SPLIT]}))
        self.assertEqual(len(grid()), 8856)

    def test_margin(self):
        checks = {"1h": {k: [False] for k in KEYS[1:]}}
        stats = dict.fromkeys(
            ["4h", "30m"], {"train": [40, 5, 25], "recent": [4, 1, 5]}
        )
        self.assertAlmostEqual(inputs(checks, stats)[0], (15 / 70 + 1 / 10) / 2)
        self.assertEqual(inputs(checks, stats)[1:], [0] * 5)

    def test_policy(self):
        model = json.loads((ROOT / "calibration.json").read_text())
        self.assertEqual(sum(model["weights"].values()), 100)
        self.assertTrue(all(5 <= v <= 40 for v in model["weights"].values()))
        self.assertIsNone(model["live_threshold"])
        self.assertEqual(model["markets"], ["b:" + s for s in MARKETS])
        self.assertEqual(calculate([1] * 6, model)["score"], 100)
        self.assertEqual(calculate([0] * 6, model)["score"], 0)
        self.assertEqual(model["holdout_start"], SPLIT)

    def test_scope(self):
        row = {"at": END, "rule": "old", "side": "WAIT", "score": None}
        self.assertEqual(apply_model("b:XRP", row, {}), row)
        self.assertEqual(apply_model("b:ETH", dict(row, at=END - 1), {})["rule"], "old")
        self.assertIsNone(apply_model("b:BTC", row, {})["score"])
        for side in ("LONG", "SHORT"):
            stats = dict.fromkeys(
                ["4h", "30m"], {"train": [40, 5, 25], "recent": [6, 1, 3]}
            )
            checks = {"1h": {k: [True] for k in KEYS[1:]}}
            actual = apply_model(
                "b:SOL",
                dict(row, side=side, score=85, points={}, bands={}, checks=checks),
                stats,
            )
            self.assertTrue(actual["empirical"]["research_only"])
            self.assertEqual(actual["side"], side)
            self.assertEqual(actual["score"], 85)
            self.assertLessEqual(actual["empirical"]["score"], 100)
            self.assertEqual(actual["empirical"]["rule"], "empirical-fractal-1")
