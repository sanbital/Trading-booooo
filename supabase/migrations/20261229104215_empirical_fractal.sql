insert into public.precision_route_rules(rule,policy) values ('empirical-fractal-1',$policy${
  "rule": "empirical-fractal-1",
  "mode": "shadow_only",
  "bands": {
    "B": 80,
    "C": 70,
    "D": 60
  },
  "markets": [
    "b:BTC",
    "b:ETH",
    "b:SOL"
  ],
  "weights": {
    "fractal": 40,
    "elliott": 5,
    "fib": 5,
    "structure": 40,
    "flow": 5,
    "trend": 5
  },
  "scale": {
    "fractal": 0.2809771996705807,
    "elliott": 0.6,
    "fib": 1.0,
    "structure": 0.5,
    "flow": 0.4,
    "trend": 0.5333333333333333
  },
  "cutoff": 66.6272,
  "grid": 8856,
  "train_start": 1735466400000,
  "holdout_start": 1782986400000,
  "end_exclusive": 1798538400000,
  "manual_only": true,
  "live_threshold": null,
  "old_cutoff": 60.33333,
  "audit": {
    "bootstrap_pct": {
      "new_ev": [
        -0.37119,
        -0.06269
      ],
      "new_minus_old": [
        -0.31482,
        -0.01193
      ]
    },
    "train": {
      "all": {
        "n": 2324,
        "wins": 980,
        "win_pct": 42.17,
        "ev_pct": -0.10868,
        "drawdown_per_notional": 263.493,
        "losing_hours": 13
      },
      "old": {
        "n": 592,
        "wins": 230,
        "win_pct": 38.85,
        "ev_pct": -0.10114,
        "drawdown_per_notional": 64.9709,
        "losing_hours": 10
      },
      "new": {
        "n": 581,
        "wins": 261,
        "win_pct": 44.92,
        "ev_pct": -0.06496,
        "drawdown_per_notional": 50.4838,
        "losing_hours": 8
      }
    },
    "holdout": {
      "all": {
        "n": 563,
        "wins": 207,
        "win_pct": 36.77,
        "ev_pct": -0.12231,
        "drawdown_per_notional": 69.9681,
        "losing_hours": 11
      },
      "old": {
        "n": 155,
        "wins": 62,
        "win_pct": 40.0,
        "ev_pct": -0.0578,
        "drawdown_per_notional": 8.9972,
        "losing_hours": 18
      },
      "new": {
        "n": 109,
        "wins": 37,
        "win_pct": 33.94,
        "ev_pct": -0.21249,
        "drawdown_per_notional": 23.1614,
        "losing_hours": 7
      }
    },
    "BTC": {
      "all": {
        "n": 137,
        "wins": 49,
        "win_pct": 35.77,
        "ev_pct": -0.06011,
        "drawdown_per_notional": 10.1821,
        "losing_hours": 11
      },
      "old": {
        "n": 40,
        "wins": 18,
        "win_pct": 45.0,
        "ev_pct": 0.05953,
        "drawdown_per_notional": 3.0365,
        "losing_hours": 6
      },
      "new": {
        "n": 29,
        "wins": 14,
        "win_pct": 48.28,
        "ev_pct": -0.01914,
        "drawdown_per_notional": 2.5158,
        "losing_hours": 5
      }
    },
    "ETH": {
      "all": {
        "n": 180,
        "wins": 63,
        "win_pct": 35.0,
        "ev_pct": -0.11229,
        "drawdown_per_notional": 21.9165,
        "losing_hours": 8
      },
      "old": {
        "n": 53,
        "wins": 22,
        "win_pct": 41.51,
        "ev_pct": -0.03795,
        "drawdown_per_notional": 3.6007,
        "losing_hours": 5
      },
      "new": {
        "n": 29,
        "wins": 11,
        "win_pct": 37.93,
        "ev_pct": 0.02682,
        "drawdown_per_notional": 2.3668,
        "losing_hours": 7
      }
    },
    "SOL": {
      "all": {
        "n": 246,
        "wins": 95,
        "win_pct": 38.62,
        "ev_pct": -0.16429,
        "drawdown_per_notional": 41.3594,
        "losing_hours": 9
      },
      "old": {
        "n": 62,
        "wins": 22,
        "win_pct": 35.48,
        "ev_pct": -0.15046,
        "drawdown_per_notional": 9.3349,
        "losing_hours": 13
      },
      "new": {
        "n": 51,
        "wins": 12,
        "win_pct": 23.53,
        "ev_pct": -0.45851,
        "drawdown_per_notional": 23.3839,
        "losing_hours": 9
      }
    }
  },
  "rules_ko": [
    "BTC·ETH·SOL 바이낸스 선물 후보의 4시간·30분 프랙탈 방향 일치와 기존 필수 검증을 유지한다. 이 세 시장에 한해 기존 평가와 데이터 기반 실험 점수를 병행 기록한다. 다른 종목에 외삽하지 않는다.",
    "실험 배점은 프랙탈 우세 폭 40, 엘리엇 5, 피보나치 5, 지지저항·매물대 40, 거래량·수급 5, 추세·이평·캔들 5점이다. 항목별 학습 90백분위로 정규화한다.",
    "180일 검증에서 기존 상위권 평균 순수익률 −0.05780%, 실험 상위권 −0.21249%로 채택을 기각했다. 실험 배점은 비교 전용이며 추천·주문 승인에 사용할 수 없다. 재설계 시 별도의 미사용 구간에서 재검증한다. 손절 고정·비용 차감 후 양의 기대값·수동 주문 원칙을 유지한다."
  ]
}$policy$::jsonb);
