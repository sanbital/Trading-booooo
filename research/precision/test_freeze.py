import json
from unittest import TestCase

from freeze import choose, seal, redraw, attach
from test_integrated import install_proof
from scenarios import directional_paths
from strategy import route_rows
import numpy as np


class FreezeTests(TestCase):
    def test_full_path_and_redraw(self):
        x = np.zeros((100, 8))
        x[:, [1, 3, 5, 6]] = [0.01, -0.02, 0.01, -0.04]
        c = dict(
            market="b:BTC",
            replay=dict(
                n=100, scenario=directional_paths(x, 70), route_rows=route_rows(x)
            ),
        )
        install_proof(c)
        c["metrics"]["live"] = 100.0
        report = dict(candidates=[c])
        attach(report)
        lock = c["route_lock"]
        self.assertEqual(lock["route"], "UDUD")
        svg = redraw(lock)
        for _ in range(10):
            attach(report)
            self.assertEqual(
                redraw(json.loads(json.dumps(c["route_lock"], sort_keys=True))), svg
            )
        lock["points"][1][1] = 101.1
        with self.assertRaises(ValueError):
            redraw(lock)

    def test_tie_or_recent_reversal(self):
        a, b = [1.05, 0.99], [0.99, 1.05]
        for sample in (
            [a, b] * 15 + [b] * 10,
            [a] * 30 + [b] * 10,
            [a] * 30 + [a, b] * 5,
        ):
            result = choose(sample, 30, [10, 20], 100)
            self.assertEqual(result["points"], [])
            with self.assertRaises(ValueError):
                redraw(seal({"market": "b:BTC"}, [10, 20], result))

    def test_order_and_representative(self):
        a, b = [1.05, 0.99], [1.04, 0.98]
        sample = [a, b] * 15
        f = lambda s: choose(s + [b] * 10, 30, [10, 20], 100)
        self.assertEqual(f(sample), f(sample[::-1]))
        self.assertEqual(f(sample)["points"], [[0, 100], [10, 104], [20, 98]])

    def test_missing(self):
        c = {"market": "b:BTC"}
        attach(dict(candidates=[c]))
        self.assertEqual(c["route_lock"]["state"], "insufficient")
