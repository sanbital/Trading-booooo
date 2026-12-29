from unittest import TestCase
from unittest.mock import patch
from client import M, pd
from pair import resolve, aggregate
from traded_profile import enforce_btc


class PairTests(TestCase):
    def test_side(self):
        for a in [None, 0, 1, -1]:
            for b in [None, 0, 1, -1]:
                expected = {(1, 1): "LONG", (-1, -1): "SHORT"}.get((a, b), "WAIT")
                self.assertEqual(resolve(a, b), expected)

    def test_closed_bars(self):
        f = pd.DataFrame(
            [[i * 15 * M, 1, 3, 1, i + 1, 2, 2, 1] for i in range(3)],
            columns="t o h l c v q buy".split(),
        )
        x = aggregate(f)
        self.assertEqual(list(x.c), [2])
        self.assertEqual(list(x.v), [4])
        with self.assertRaises(ValueError):
            aggregate(f.iloc[[0, 2]])

    def test_conflict_overrides_verified(self):
        for side in ["WAIT", "SHORT", "LONG"]:
            r = dict(
                recommendations=["b:BTC"],
                candidates=[dict(market="b:BTC", plan=dict(side="LONG"), blockers=[])],
                wave_audit=dict(payload=dict(state="verified")),
                fractal_first=dict(payload=dict(blockers=[])),
                candle_route=dict(data=dict(pair=dict(side=side))),
            )
            with patch("report.render_private", return_value=""):
                enforce_btc(r)
            self.assertEqual(bool(r["recommendations"]), side == "LONG")
