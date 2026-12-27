import unittest
from sources import liquidations, calendar, stamp, quote, aggressive, add_risk, HOUR
import pandas as pd


class Evidence(unittest.TestCase):
    def test_weekend_last_close_and_stale(self):
        t = stamp("2026-12-27T11:00:00Z")
        data = {
            "chart": {
                "result": [
                    {
                        "meta": {
                            "symbol": "NQ=F",
                            "regularMarketTime": (t - 70 * HOUR) / 1000,
                            "regularMarketPrice": 100,
                        }
                    }
                ]
            }
        }
        self.assertEqual(quote(data, "NQ=F", t)["session"], "weekend_last_close")
        with self.assertRaises(ValueError):
            quote(data, "NQ=F", t + 24 * HOUR)

    def test_calendars_need_coverage(self):
        t = stamp("2026-12-27T11:00:00Z")
        event = lambda n: {
            "country": "USD",
            "date": f"2026-12-{n}T16:00:00Z",
            "title": "FOMC",
            "impact": "High",
        }
        with self.assertRaises(ValueError):
            calendar([event(27)], t)
        self.assertEqual(calendar([event(27), event(28)], t)[1]["scheduled"], 1)

    def test_only_matching_forced_prints(self):
        at = 100 * HOUR
        resp = {
            "code": "0",
            "data": [
                {
                    "instId": "BTC-USDT-SWAP",
                    "details": [
                        {"ts": at - 1000, "bkPx": "123", "sz": "1", "posSide": "long"}
                    ],
                }
            ],
        }
        self.assertEqual(liquidations(resp, "BTC", at)["n"], 1)
        for token, ts in [("BTC", at + 25 * HOUR), ("ETH", at)]:
            with self.assertRaises(ValueError):
                liquidations(resp, token, ts)

    def test_historical_trade_sides_at_matching_close_only(self):
        d = pd.DataFrame(dict(v=[4, 8, 6], buy=[1, 5, 10]))
        self.assertEqual(aggressive(d, [0, 1])["net_buy_base"], [-2, 2])
        with self.assertRaises(ValueError):
            aggressive(d, [2])

    def test_risk_no_implicit_permission(self):
        class Client:
            errors = {}

            def post(self, **kw):
                assert kw["op"] == "risk"
                return {"error": "gateway_503"}

        c = {
            "market": "b:BTC",
            "metrics": {},
            "replay": {"ev": 1},
            "plan": dict(entry=1, stop=2, side="SHORT", targets=[0.9, 0.8, 0.7]),
        }
        add_risk(c, Client())
        self.assertNotIn("account_permissions", c["metrics"])

    def test_index_basis_without_spot(self):
        from markets import basis_observation

        now = 1800000000000
        perp = {"price": 101, "ts": now}
        index = {"symbol": "ABCUSDT", "time": now, "indexPrice": "100"}
        rate = basis_observation("ABC", now, perp, index, None)
        self.assertAlmostEqual(rate["basis"], 0.01)
        self.assertIsNone(basis_observation("XYZ", now, perp, index, None))
        index["time"] -= 310000
        self.assertIsNone(basis_observation("ABC", now, perp, index, None))
        series = [
            dict(
                pair="ABCUSDT",
                contractType="PERPETUAL",
                futuresPrice=99,
                indexPrice=100,
                timestamp=now - 320000,
            )
        ]
        rate = basis_observation("ABC", now, perp, index, series)
        self.assertAlmostEqual(rate["basis"], -0.01)

    def test_gate_requires_a_real_fill_and_correct_contract_and_hour(self):
        from sources import forced_fills

        row = dict(
            time=4800,
            contract="TEST_USDT",
            order_size="-13",
            left="4",
            fill_price="1.1",
        )
        w = [(3600, 7200, [row])]
        self.assertEqual(forced_fills(w, "TEST", 7200000)["longs"], 1)
        with self.assertRaises(ValueError):
            forced_fills(w, "OTHER", 7200000)
        row["left"] = "13"
        with self.assertRaises(ValueError):
            forced_fills(w, "TEST", 7200000)
        row.update(left="0", time=7200)
        with self.assertRaises(ValueError):
            forced_fills(w, "TEST", 7200000)

    def test_watchlist_is_not_sentiment(self):
        from sources import audience

        at = "2026-12-27T11:00:00Z"
        row = dict(
            id="bitcoin", symbol="btc", last_updated=at, watchlist_portfolio_users=1830
        )
        value = audience(row, "BTC", stamp(at))
        self.assertNotIn("vote_up_pct", value)
        self.assertEqual(value["watchlist_users"], 1830)
        with self.assertRaises(ValueError):
            audience(row, "BTC", stamp(at) + 7 * HOUR)

    def test_malformed_success_response_uses_second_transport(self):
        from unittest.mock import patch
        from sources import Feeds

        class Mirror:
            def data(self, queries):
                return [
                    {
                        "body": '{"updated":"2026-12-27T11:00:00Z","events":[{"date":"2026-12-29","symbol":"A","amount":30}]}'
                    }
                ]

        feeds = Feeds(Mirror(), stamp("2026-12-27T11:10:00Z"))
        with patch("sources.direct", return_value="<html>retry later</html>"):
            feeds.request([("events", "")])
        self.assertEqual(feeds.read("events")["events"][0]["amount"], 30)

    def test_bad_optional_feed_kept_out_of_calendar(self):
        from unittest.mock import patch
        from sources import Feeds

        class Mirror:
            def data(self, queries):
                return [{"body": "<html>not json</html>"}]

        feeds = Feeds(Mirror(), stamp("2026-12-27T11:10:00Z"))
        with patch("sources.direct", return_value="bad"):
            feeds.request([("events", "")])
        self.assertNotIn(("events", ""), feeds.raw)
        self.assertTrue(feeds.errors)
