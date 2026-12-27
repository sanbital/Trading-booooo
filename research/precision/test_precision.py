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
        self.assertEqual(len(c["checklist"]), 23)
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
