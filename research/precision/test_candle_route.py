from unittest import TestCase
from unittest.mock import patch

from candle_route import DAY, HOUR, STEP, M, checkpoints, cost, pd, replay, spaced


class CandleRouteTests(TestCase):
    def test_times(self):
        self.assertEqual(checkpoints(1798457400000), [150, 750, 1590])
        self.assertEqual(checkpoints(1798457400000 + 3 * HOUR), [570, 1410])

    def test_wave_state(self):
        a = {"1h/wave": {"elliott": [0.0]}}
        b = {"1h/wave": {"elliott": [1.0, 2.0, 3.0]}}
        self.assertEqual(cost(a, a), 0)
        self.assertEqual(cost(a, b), 2)
        with self.assertRaises(ValueError):
            cost(a, {})

    def test_non_overlap(self):
        pool = [(1, 0), (0.5, DAY), (2, 2 * DAY), (1, 3 * DAY)]
        self.assertEqual(spaced(pool, 30), [(0.5, DAY), (1, 3 * DAY)])
        self.assertEqual(spaced(pool[::-1], 30), spaced(pool, 30))

    def test_frozen_selection(self):
        t = 1798457400000
        train = [(1, t - i * STEP) for i in range(50, 80)]
        recent = [(1, t - i * STEP) for i in range(1, 11)]
        rows = [
            (s + (m - 15) * M, p)
            for _, s in train + recent
            for m, p in zip([0, *checkpoints(t)], [100, 102, 99, 101])
        ]
        d = {"15m": pd.DataFrame(rows, columns=["t", "c"])}
        with (
            patch("candle_route.features", return_value={"15m": {"close": 100}}),
            patch("candle_route.groups", return_value={}),
            patch("candle_route.peers", return_value=({"15m": {"close": 100}}, [train, recent], 0, {})),
        ):
            x = replay(d, t)
            self.assertEqual(x["route"], "UDU")
            self.assertEqual(x["points"][-1], [1590, 101])
            self.assertEqual(x, replay(d, t))
            d["15m"].loc[121::4, "c"] = 98
            self.assertEqual(replay(d, t)["points"], [])

    def test_shape_is_point_in_time_and_all_four_are_required(self):
        import numpy as np
        from candle_route import CORE, STEPS, shape
        at = 200 * 86400000
        data = {tf: pd.DataFrame(dict(
            t=at + np.arange(-73, 1) * STEPS[tf],
            c=100 + np.sin(np.arange(74))
        )) for tf in CORE}
        before = shape(data, at)
        self.assertEqual(set(before), set(CORE))
        for tf in CORE:
            data[tf].loc[73, "c"] = 100000
            np.testing.assert_array_equal(before[tf], shape(data, at)[tf])
        data["4h"] = data["4h"].drop(index=30)
        with self.assertRaises(ValueError):
            shape(data, at)

    def test_one_bad_timeframe_cannot_hide_in_average(self):
        import numpy as np
        from candle_route import CORE, shape_pool
        a = {tf: np.zeros(7) for tf in CORE}
        b = dict(a, **{"1d":np.full(7, 1.76)})
        with patch("candle_route.N", 1), patch("candle_route.shape", side_effect=[a,b]):
            self.assertEqual(shape_pool({}, 0), ((), 0))
