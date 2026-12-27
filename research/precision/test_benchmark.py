import unittest
from unittest.mock import Mock
from client import HOUR,M,pd
from strategy import benchmark_paths
from revalidate import replay_snapshot


class BenchmarkTest(unittest.TestCase):
    def setUp(self):
        self.client=Mock()
        self.d=pd.DataFrame([dict(t=i*HOUR,o=100,h=101,l=99,c=100) for i in range(2000)])
        self.ids=list(range(0,1920,48))
        self.rows=[[[HOUR*(i+1)+j*M,100,101,99,100,1,100,1] for j in range(60)] for i in self.ids]
        self.client.data.return_value=self.rows

    def test_direction_only(self):
        r=benchmark_paths(self.client,self.d,self.ids,30,.0001)
        self.assertEqual(len(r["horizons"]),8)
        self.assertEqual(r["horizons"][15]["flat"],1)
        self.assertNotIn("ev",r)

    def test_gap_or_bad_ohlc(self):
        for col in (0,2,4):
            with self.subTest(col=col):
                self.rows[0][-1][col]+=2
                with self.assertRaises(ValueError):
                    benchmark_paths(self.client,self.d,self.ids,30,.0001)
                self.rows[0][-1][col]-=2

    def test_bad_source(self):
        with self.assertRaises(ValueError):
            replay_snapshot(self.client,"not-a-source",["TEST"],None)
        self.client.post.assert_not_called()
