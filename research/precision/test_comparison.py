import unittest
from comparison import decide, describe, observe, HOUR

A = ["support", [99, 101, 98], 98.5]
B = ["resistance", [101, 99, 102], 101.5]
down = [[100, 99, 99], [101, 100, 100], [100, 98, 99]]
up = [[101, 100, 101], [100, 99, 99], [102, 100, 101]]
quiet = [[100, 100, 100]]


def run(paths, prev=None, actual=None):
    t = 100 * HOUR
    prior = None
    if prev:
        t = prev["at"] + len(actual) * HOUR
        prior = dict(comparison=prev, anchor_ms=prev["at"], run_id="test")
    r = dict(
        at=t,
        accepted=[paths[:30], paths[30:]],
        n=len(paths),
        ordered={x[0]: dict(targets=x[1]) for x in (A, B)},
        structure=dict(
            zones=dict(support=[dict(low=A[2])], resistance=[dict(high=B[2])])
        ),
    )
    return decide(r, prior, actual or [], [p + quiet * (24 - len(p)) for p in paths])


class TestComparison(unittest.TestCase):
    def test_change(self):
        prev = run([down] * 40)
        self.assertEqual(prev["selected"], A)
        c = run([up] * 40, prev, quiet)
        self.assertEqual(
            (c["action"], c["selected"], c["until"]), ("변경", B, prev["until"])
        )
        self.assertEqual(c["rows"][0]["delta_pp"], -100)
        self.assertIn("+100.00%p", describe(c))
        self.assertEqual(c, run([up] * 40, prev, quiet))

    def test_hold(self):
        prev = run([down] * 40)
        for paths in (
            [up] * 39,
            [up] * 30 + [down] * 10,
            [up] * 16 + [down] * 14 + [up] * 6 + [down] * 4,
        ):
            self.assertEqual(run(paths, prev, quiet)["selected"], A)

    def test_failures_in_denominator(self):
        c = run([down] * 40 + [[[101, 99, 100]], quiet, [[100, 98, 98]]])
        self.assertEqual((c["rows"][1]["hits"], c["n"]), (40, 43))
        self.assertEqual(observe(A, [down[0], [101, 98, 100]])[0], -1)

    def test_terminal_never_flips(self):
        prev = run([down] * 40)
        for actual, status in (
            (up, "무효"),
            (down, "완료"),
            (quiet * 24, "만료"),
            ([[100, 98, 98]], "무효"),
        ):
            c = run([up] * 40, prev, actual)
            self.assertEqual((c["action"], c["selected"]), (status, None))

    def test_no_reset(self):
        prev = run([down] * 40)
        c = run([down] * 40, prev, quiet * 22)
        self.assertEqual(c["rows"][0]["hits"], 0)
        self.assertEqual(run([down[1:]] * 40, prev, down[:1])["rows"][0]["hits"], 40)

    def test_research_summary_is_independent_of_recommendations(self):
        from main import render

        current = run([up] * 40, run([down] * 40), quiet)
        report = dict(
            summary="관망",
            kst="09:00",
            candidates=[],
            markdown="관망",
            route_report=describe(current),
        )
        self.assertIn("전체 경로 변경", render(report))
        self.assertIn("+100.00%p", render(report))
        self.assertIn(current["reason"], render(report))

    def test_candle_reuse_is_analysis_only(self):
        from unittest.mock import Mock
        from candle_route import archive

        client = Mock()
        client.post.return_value = dict(
            candle_route={"data": {"at": HOUR}},
            wave_audit={},
            conditional={},
            fractal_first={},
            wave_actuals=[],
            weighted={},
            candle_baseline_run="first",
            recommendations=["unsafe"],
        )
        report = {"recommendations": []}
        archive(report, client, HOUR + 1)
        client.post.assert_called_once_with(op="candle_baseline", at=HOUR)
        self.assertEqual(report["candle_baseline_run"], "first")
        self.assertEqual(report["recommendations"], [])
        with self.assertRaises(ValueError):
            archive(report, client, 2 * HOUR)
