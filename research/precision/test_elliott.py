import unittest
from client import pd, clean
from elliott import analyze_waves, classify, complete


class WaveTest(unittest.TestCase):
    def test_normal_impulses(self):
        for sign in (1, -1):
            points = [100 + sign * x for x in [0, 10, 4, 20, 14, 27]]
            count = classify(points)
            self.assertEqual(count["legs"], 5)
            self.assertEqual(count["direction"], "상승" if sign == 1 else "하락")
            self.assertEqual(count["ratios"]["wave2"], 0.6)
            self.assertEqual(classify(points[:-2])["alternative"], "ABC 조정")

    def test_invalid_impulses(self):
        for pts in [
            [10, 20, 9, 30, 24, 40],
            [10, 20, 14, 30, 20, 40],
            [10, 20, 15, 22, 21, 31],
        ]:
            self.assertNotEqual((classify(pts) or {}).get("legs"), 5)

    def test_right_confirmation(self):
        vals = [15, 14, 13, 10, 12, 14, 17, 20, 19, 18, 17, 14, 15, 16, 17]
        d = pd.DataFrame(dict(h=vals, l=vals, t=[60000 * i for i in range(len(vals))]))
        self.assertIsNone(analyze_waves(d.iloc[:-1]))
        self.assertTrue(complete(clean(analyze_waves(d))))
        d.loc[len(d)] = [10, 9, len(d) * 60000]
        self.assertFalse(complete(analyze_waves(d)))
