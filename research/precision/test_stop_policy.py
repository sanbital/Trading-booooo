import unittest
from stop_policy import structural_stop, reprice_locked
from strategy import plan


class LockedStops(unittest.TestCase):
    def setUp(self):
        f = dict(
            support=96,
            resistance=104,
            previous_extremes=[94, 106],
            fib_retracement={"0.618": 104.5, "0.786": 95.5},
            atr=3,
            close=100,
            channel=[95.9, 104.1],
            ema={20: 97, 50: 103},
            gann_eighths=[97, 103],
            val=96,
            vah=104,
            poc=100,
            anchored_vwap=100,
            closed="confirmed",
            false_breakout=True,
            ema_slope={5: -1},
        )
        self.frames = {k: f.copy() for k in ["4h", "1h", "15m", "5m"]}
        self.sample = dict(training_n=70, adverse_4h_median=0.01)

    def test_new_entry_same_structure_same_stop(self):
        for side, prices in [("SHORT", [98, 100, 102]), ("LONG", [102, 100, 98])]:
            plans = [plan(self.frames, "b", 0.01, side, v, self.sample) for v in prices]
            self.assertEqual(len({p["stop"] for p in plans}), 1)
            self.assertGreater(len({p["entry"] for p in plans}), 1)
            self.assertEqual(plans[0]["stop_evidence"], plans[-1]["stop_evidence"])

    def test_different_basis_recomputes_loss_only(self):
        p = dict(
            side="SHORT",
            stop=104,
            stop_evidence=dict(stop=104),
            targets=[96, 92, 86],
            split=[0.4, 0.35, 0.25],
        )
        a = reprice_locked(p, 100, 20)
        b = reprice_locked(p, 98, 40, loss_budget=100)
        self.assertEqual(a["stop"], b["stop"])
        self.assertEqual(b["loss_quote"], 240)
        self.assertLess(b["rr"], a["rr"])
        self.assertIn("축소", b["action"])
        with self.assertRaises(ValueError):
            reprice_locked({**p, "stop": 101}, 98, 40)

    def test_fractal_and_fibonacci_respected(self):
        short = structural_stop(self.frames, "SHORT", self.sample, lambda _: 0.01)
        self.assertGreater(short["stop"], 104.5)
        long = structural_stop(
            self.frames,
            "LONG",
            dict(self.sample, adverse_4h_median=0.09),
            lambda _: 0.01,
        )
        self.assertLessEqual(long["stop"], 91)
