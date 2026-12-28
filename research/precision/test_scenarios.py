import unittest
from scenarios import describe, verified, window_replay, directional_paths, np
from report import scenario_lines


class ScenarioTests(unittest.TestCase):
    def test_disjoint_hits(self):
        r = window_replay(
            [[[105, 99, 102], [99, 98, 99]], [[105, 102, 105], [110, 108, 109]]],
            [(1, 100, 101, "min"), (2, 108, 110, "max")],
        )
        self.assertEqual([v["individual"] for v in r["touch"]], [1, 1])
        self.assertEqual(r["touch"][-1]["cumulative"], 0)
        self.assertEqual(r["extrema"][0]["cumulative"], 0)
        self.assertEqual(r["close"][0]["cumulative"], 0)

    def test_holdout_cannot_select(self):
        s = describe({"UDUD": 16, "DDDD": 14}, {"DDDD": 10})
        self.assertEqual(s["candidate"], "UDUD")
        self.assertEqual(s["holdout"]["full"], 0)
        self.assertIsNone(s["holdout"]["steps"][1]["conditional"])
        r = dict(n=40, scenario=s)
        self.assertTrue(verified(r))
        self.assertIn("0/10", str(scenario_lines(r)))
        s["all"]["steps"][1]["cumulative"] = 40
        self.assertFalse(verified(r))

    def test_repeated_path_counts_and_bad_data(self):
        x = np.zeros((40, 8))
        x[:, [1, 3, 5, 6]] = [0.05, 0.02, 0.03, 0.01]
        self.assertEqual(directional_paths(x, 30)["candidate"], "UDUD")
        x[0, 1] = np.nan
        self.assertIsNone(directional_paths(x, 30))
        self.assertIsNone(describe({"DDDD": 29}, {"UUUU": 10}))
        with self.assertRaises(ValueError):
            window_replay([[[1, 1, 1]]], [(2, 1, 2, "min")])
