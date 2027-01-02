import unittest

import numpy as np

from client import HOUR, clean
from locked_chart import chart
from locked_paths import MODELS, RULE, SEED, build, compare, decide, independent


class PathTests(unittest.TestCase):
    def setUp(self):
        self.at = SEED["start"] + 3 * HOUR
        self.obs = np.array([46859.3, 46902.4, 46771.8])
        self.new = np.column_stack(
            [np.arange(48) + 47200, np.arange(48) + 47000, np.arange(48) + 47100]
        )
        self.f = dict(
            at=self.at,
            price=self.obs[-1],
            models={k: {"48": dict(day=99, hlc=self.new)} for k in MODELS[:-1]},
            storyboard={"48": dict(status="weak")},
        )
        self.paths = np.tile(self.new, (100, 1, 1))
        self.paths[1:, :, 2] = 45000

    def choose(self, prior=None):
        return clean(decide(self.f, 48, prior, self.paths, 70, [], self.obs))

    def test_frozen_until(self):
        r = self.choose()
        self.assertEqual(r["reason"], "keep")
        self.assertEqual(r["remaining"], 45)
        self.assertEqual(r["selected"], SEED)
        self.assertEqual(len(r["tests"]), 11)
        self.assertEqual(r["tests"]["storyboard"]["status"], "weak")
        lock = dict(
            at=self.at,
            rule=RULE,
            manual_only=True,
            bars=[[47000, 47100, 46500, 46771.8]] * 100,
        )
        lock["48"] = r
        self.assertIn("46,998.2", chart(lock, 48))
        self.assertNotIn("47,147.0", chart(lock, 48))
        self.assertIs(
            build(self.f, None, dict(locks=[dict(selection=lock)], trials=[])), lock
        )

    def test_invalid_no_flip(self):
        self.obs[1] = 46300
        r = self.choose()
        self.assertIsNone(r["selected"])
        self.assertEqual(r["ended"], self.at - HOUR)

    def test_expiry(self):
        self.f["at"] = SEED["start"] + 48 * HOUR
        r = self.choose(SEED)
        self.assertEqual(r["reason"], "expired")
        self.assertEqual(r["remaining"], 48)

    def test_paired_and_prefix(self):
        self.paths[:] = self.new
        r = self.choose()
        self.assertEqual(r["reason"], "switch")
        self.assertEqual(r["selected"]["hlc"][:3], SEED["hlc"][:3])
        self.assertEqual(r["selected"]["hlc"][-1], self.new[44].tolist())
        self.assertEqual(r["until"], SEED["start"] + 48 * HOUR)
        self.assertFalse(compare([False] * 100, [True] * 70 + [False] * 30, 70)["pass"])
        self.assertFalse(
            compare([False] * 100, [False] * 69 + [True] + [False] * 29 + [True], 70)[
                "pass"
            ]
        )

    def test_live_gate(self):
        self.paths[:] = self.new
        self.f["models"]["1h"]["48"]["hlc"] = np.full((48, 3), 45000)
        self.assertEqual(self.choose()["reason"], "keep")
        rows = [
            dict(
                anchor_ms=self.at - i * 48 * HOUR,
                hours=48,
                hits={"1h": False, "seasonal": True},
            )
            for i in range(62)
        ]
        trial = independent(rows + rows, self.at, 48, "seasonal")
        self.assertEqual(trial["n"], 61)
        self.assertTrue(trial["pass"])
        r = decide(self.f, 48, None, self.paths, 70, rows, self.obs)
        self.assertEqual(r["selected"]["model"], "seasonal")

    def test_missing_lock(self):
        with self.assertRaises(KeyError):
            build(self.f, None, {})
