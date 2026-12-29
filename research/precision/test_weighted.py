import json
from pathlib import Path
from unittest import TestCase
from unittest.mock import patch
from weighted import FRAMES, POLICY, enforce_pair, review, score


class Weighted(TestCase):
    def test_both_directions(self):
        for s, side in [(1, "LONG"), (-1, "SHORT")]:
            f = dict(
                close=100,
                atr=2,
                elliott=dict(state="판별 유보"),
                fib_retracement={"a": 100 - s},
                support=99,
                resistance=101,
                poc=100 - s,
                relative_volume=1,
                taker_share=0.5 + 0.1 * s,
                trendline=[s, s],
                ema={"20": 100 - s},
                ema_slope={"20": s},
                candles={"long_bull": s > 0, "long_bear": s < 0},
            )
            frames = dict.fromkeys(FRAMES, f)
            result = score(frames, side)
            self.assertEqual(result["score"], 85)
            self.assertTrue(all(result["bands"].values()))
            f["taker_share"] = None
            self.assertEqual(
                score(frames, side)["bands"], {"B": False, "C": True, "D": True}
            )
            f["fib_retracement"] = {}
            self.assertEqual(
                score(frames, side)["bands"], {"B": False, "C": False, "D": True}
            )
            f["poc"] = None
            self.assertFalse(any(score(frames, side)["bands"].values()))

    def test_wait(self):
        self.assertIsNone(review({}, dict(at=0, side="WAIT"))["score"])
        with self.assertRaises(ValueError):
            review(
                {},
                dict(
                    at=0,
                    side="LONG",
                    frames={"4h": dict(direction=1), "30m": dict(direction=-1)},
                ),
            )

    @patch("report.render_private", return_value="")
    def test_no_promotion(self, _):
        row = dict(market="b:ETH", decision="HOLD", plan=dict(side="LONG"))
        r = dict(
            candidates=[row],
            weighted={"b:ETH": dict(side="SHORT", score=100)},
            recommendations=[],
            markdown="",
        )
        enforce_pair(r)
        self.assertEqual(row["decision"], "HOLD")
        row["decision"] = "PASS"
        r["recommendations"] = ["b:ETH"]
        enforce_pair(r)
        self.assertEqual(r["recommendations"], [])
        self.assertEqual(row["decision"], "HOLD")

    def test_policy(self):
        path = (
            Path(__file__).resolve().parents[2]
            / "supabase/migrations/20261229095234_weighted_review.sql"
        )
        self.assertEqual(json.loads(path.read_text().split("$policy$")[1]), POLICY)
        self.assertEqual(sum(POLICY["weights"].values()), 100)
        self.assertIsNone(POLICY["live_threshold"])

    def test_short_history(self):
        from candle_route import load, DAY, STEPS
        from unittest.mock import Mock, patch
        from pair import evaluate

        at = 20000 * DAY
        client = Mock()

        def bars(batch):
            return [
                [
                    [end - i * STEPS[tf], 1, 2, 1, 2, 1, 2, 1]
                    for i in range(min(n, 300 if tf == "1d" else n), 0, -1)
                ]
                for _, _, tf, end, n in batch
            ]

        client.data.side_effect = bars
        with patch("candle_route.time.sleep"):
            data = load(at, client, symbol="ALT", screen=True)
        with (
            patch("pair.lock", return_value=((), ())),
            patch("pair.validate", return_value=([], [])),
        ):
            row = evaluate(data, at, listed_only=True)
        self.assertEqual(row["lookback_days"], {"30m": 297, "4h": 286})
        self.assertEqual(row["side"], "WAIT")
        client.data.side_effect = lambda batch: [bars(batch)[0][-249:]]
        with self.assertRaisesRegex(ValueError, "insufficient_daily_history"):
            load(at, client, symbol="ALT", screen=True)
