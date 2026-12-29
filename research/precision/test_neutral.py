import unittest
from unittest.mock import patch
from neutral import consensus, freeze_matches, FRAMES
from candle_route import DAY, peers, replay, pd


class Neutral(unittest.TestCase):
    def test_no_forced_direction(self):
        for a, b in [
            ([0] * 30, [0] * 10),
            ([1] * 30, [-1] * 10),
            ([1] * 29, [1] * 10),
            ([-1] * 30, [1, -1] * 5),
        ]:
            self.assertFalse(consensus(a, b)["direction"])
        for x in (-1, 1):
            self.assertEqual(consensus([x] * 30, [x] * 10)["direction"], x)

    def test_price_only(self):
        a, b = [(-j * DAY, dict.fromkeys(FRAMES, j / 100)) for j in [2, 3]]
        self.assertEqual(freeze_matches([b, a], 0), freeze_matches([a, b], 0))
        with self.assertRaises(ValueError):
            freeze_matches([(-DAY, a[1])], 0)
        with (
            patch("candle_route.shape_pool", return_value=([b, a], 0)),
            patch("candle_route.features", return_value={}),
            patch("candle_route.groups", return_value={"x": {"y": [1]}}),
            patch("candle_route.cost", return_value=2.0),
        ):
            _, v, _, proof = peers({}, 0)
            self.assertEqual(v, ([], []))
            self.assertEqual(proof["rejected"], [a[0]])

    def test_future_changes_outcome_only(self):
        pool = [(-j * DAY, dict.fromkeys(FRAMES, 0.1)) for j in range(2, 22, 2)]
        rows = [(t + m * 60000, p) for t, _ in pool for m, p in ((-15, 100), (45, 101))]
        df = pd.DataFrame(rows, columns=["t", "c"])
        with (
            patch("candle_route.shape_pool", return_value=(pool, 0)),
            patch("candle_route.features", return_value={}),
            patch("candle_route.groups", return_value={"x": {"y": [1]}}),
        ):
            a = replay({"15m": df}, 0)
            df.loc[df.c == 101, "c"] = 98
            b = replay({"15m": df}, 0)
            self.assertEqual(a["shape_selection"], b["shape_selection"])
            self.assertNotEqual(a["hourly"], b["hourly"])
