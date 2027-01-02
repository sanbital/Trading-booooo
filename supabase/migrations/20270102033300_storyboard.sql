insert into public.precision_route_rules(rule,policy) values ('storyboard-1','{
 "rule":"storyboard-1","parent":"btc-scenario-picks-1","mode":"shadow","market":"b:BTC",
 "manual_only":true,"horizons":[24,48],"models":["storyboard","seasonal"],
 "rules_ko":[
 "1시간·4시간·일봉 확정 100봉 거리 조건을 먼저 통과한 과거 시점에서 가격 65%, 거래량 20%, 상대 진폭 15%로 미래 조회 전에 순위를 고정한다.",
 "학습 상위 10건 중 최대 종가 변위 방향 7건 일치 및 부호 조정 중앙 변위 0.8 ATR 이상, 선행 역방향 극점 3건 이상이 중심 ±0.45 ATR 및 ±2시간에 모여야 한다. 부족하면 미생성으로 집계한다.",
 "반전대 ±0.12 ATR 접촉 후 다른 봉에서 목표 도달, 각 시각 ±2시간으로 평가한다. 중심에서 0.72 ATR 역방향 종가 이탈은 무효다. 같은 봉에서 첫 접촉과 목표 발생은 실패다.",
 "요일·시간대 변동성 보정 경로도 독립 기록한다. 기한별 생성률과 같은 시점 1시간 대조군 대비 결과를 확인한다. 전체 경로 기준은 유지하고 여덟 후보와 두 기한을 보정한다. 기존 주 경로와 주문은 변경하지 않는다."
 ]}'::jsonb);
