from unittest import TestCase
from unittest.mock import Mock

from candle_route import checkpoints
from client import HOUR
from traded_profile import gate, profile, reaction, read_tape


class Checks(TestCase):
    def setUp(self):
        self.rows = [
            [10, 1, 101, 1, False],
            [11, 5, 100, 2, True],
            [12, 7, 100.3, 1, False],
            [13, HOUR - 1, 100, 1, False],
        ]

    def test_tape(self):
        client = Mock()
        client.data.return_value = [self.rows]
        self.assertEqual(read_tape(client, HOUR), self.rows)
        self.assertEqual(profile(self.rows, HOUR)["volume"], 5)
        self.assertIsNone(profile(self.rows[::2], HOUR))
        self.assertIsNone(profile(self.rows, HOUR - 1))

    def test_side(self):
        self.assertEqual(reaction(self.rows, 100, "support", HOUR)["state"], "held")
        self.assertEqual(
            reaction(self.rows, 100, "resistance", HOUR)["state"], "traded_only"
        )
        self.assertEqual(
            reaction(self.rows, 98, "support", HOUR)["state"], "unobserved"
        )
        self.rows[2][2] = 99
        self.assertEqual(reaction(self.rows, 100, "support", HOUR)["state"], "broken")

    def test_no_promotion(self):
        w = {"payload": {"state": "verified", "forecast": [1], "plot_points": [1]}}
        gate(w, {"levels": {"support": {"state": "unobserved"}}})
        self.assertFalse(w["payload"]["forecast"])
        self.assertNotIn("plot_points", w["payload"])

    def test_window(self):
        self.assertEqual(checkpoints(1798461000000), [90, 690, 1530])

    def test_cross_frame_blockers(self):
        from traded_profile import CORE, blockers
        z = dict(frames=["1h","4h"], families=["fib","volume"], state="held", model="lower_brier")
        a = dict(levels={"resistance":z, "support":dict(z)}, frame_checks={
            tf:dict(wave={"direction":"상승","state":"pending"}) for tf in CORE})
        self.assertEqual(blockers(a), [])
        a["frame_checks"]["4h"]["wave"]["direction"]="하락"
        a["levels"]["support"]["frames"]=["1h","1h"]
        self.assertEqual(blockers(a), ["wave_conflict","support/overlap"])
        a["frame_checks"]["15m"]["wave"]["state"]="not_applicable"
        self.assertIn("15m/wave",blockers(a))

    def test_no_btc_signal_without_proof(self):
        from traded_profile import enforce_btc
        from unittest.mock import patch
        report = dict(recommendations=["b:BTC","b:ALT"], candidates=[
            dict(market="b:BTC",decision="PASS",blockers=[])])
        with patch("report.render_private", return_value="hold"):
            enforce_btc(report)
        self.assertEqual(report["recommendations"], ["b:ALT"])
        self.assertEqual(report["candidates"][0]["decision"], "HOLD")
