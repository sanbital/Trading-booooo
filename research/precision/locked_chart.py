"""Build offline charts exclusively from an archived selection."""

from pathlib import Path

from client import HOUR, kst
from locked_paths import RULE


def chart(lock, h):
    if lock["rule"] != RULE or not lock["manual_only"]:
        raise ValueError("not a selection")
    r = lock[str(h)]
    at = lock["at"]
    p = r["selected"]
    if p is None:
        return None
    n = r["remaining"]
    if not (
        1 <= n <= h
        and len(p["hlc"]) == h
        and at + n * HOUR == r["until"] == p["start"] + h * HOUR
        and r["at"] == at
    ):
        raise ValueError("chart horizon")
    bars = lock["bars"]
    if len(bars) != 100:
        raise ValueError("chart history")
    future = []
    price = bars[-1][-1]
    for hi, lo, c in p["hlc"][-n:]:
        future.append([price, hi, lo, c])
        price = c

    def panel(rows, start, width):
        # Include gaps between the last observation and the retained forecast.
        high = max(max(row) for row in rows)
        low = min(min(row) for row in rows)

        def y(v):
            return round(28 + 286 * (high - v) / max(1, high - low), 2)

        step = (width - 123) / len(rows)
        parts = [
            f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {width} 365" role="img" style="font:18px sans-serif;fill:#b8c9e0;background:#151f31">'
        ]
        for k in range(5):
            val = low + (high - low) * k / 4
            parts.append(
                f'<path stroke="#33435b" d="M12 {y(val)}H{width - 110}"/><text x="{width - 100}" y="{y(val) + 6}">{val:,.1f}</text>'
            )
        for i, (o, hi, lo, c) in enumerate(rows):
            x = round(12 + step * (i + 0.5), 2)
            color = "#42d7bd" if c >= o else "#ff7385"
            parts.append(
                f'<path stroke="{color}" stroke-width="1.6" d="M{x} {y(hi)}V{y(lo)}"/><path stroke="{color}" stroke-width="{min(12, step * 0.7):.1f}" d="M{x} {y(o)}V{y(c) if y(o) != y(c) else y(c) + 1}"/>'
            )
        for k in range(min(3, len(rows)) + 1):
            offset = round(k * len(rows) / min(3, len(rows)))
            x = 12 + step * offset
            align = "start" if not k else "end" if offset == len(rows) else "middle"
            parts.append(
                f'<text text-anchor="{align}" x="{x}" y="350">{kst(start + offset * HOUR)[5:13]}시</text>'
            )
        return "".join(parts) + "</svg>"

    high = max(range(n), key=lambda i: future[i][1])
    low = min(range(n), key=lambda i: future[i][2])

    def stamp(i):
        return kst(at + i * HOUR)[5:13] + "시 봉"

    state = {
        "initial": "최초 기준",
        "keep": "기존 유지",
        "switch": "검증 후 변경",
        "expired": "만료 후 새 기준",
    }[r["reason"]]
    warning = (
        "기존 예측의 시간별 종가 오차가 이미 0.5%를 넘었습니다."
        if r.get("missed")
        else ""
    )
    return f"""<!doctype html><html lang="ko"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><title>BTCUSDT · {h}시간 시나리오</title>
<style>body{{background:#0e1420;color:#edf4ff;font:16px/1.6 system-ui;max-width:900px;margin:auto;padding:14px}}h1{{font-size:23px}}h2{{font-size:18px}}svg{{width:100%;border-radius:10px}}b{{color:#ffcc77}}p{{color:#b8c9e0;font-size:14px}}</style>
<h1>BTCUSDT · {h}시간 · {state}</h1>
<p>바이낸스 무기한 선물 · USDT · 한국 시간<br>원래 기한 {kst(p["start"])} ~ {kst(r["until"])}</p>
<h2>실측 100봉 · {kst(at)} 종가 {bars[-1][-1]:,.1f}</h2>
{panel(bars, at - 100 * HOUR, 720)}
<h2><b>잔여 {n}시간 예상 · 가격축 확대</b></h2>
{panel(future, at, 600)}
<div>{stamp(high)} 고가 <b>{future[high][1]:,.1f}</b><br>{stamp(low)} 저가 <b>{future[low][2]:,.1f}</b><br>만기 예상 종가 <b>{price:,.1f}</b></div>
<p>잔여 경로 재현 {r["hits"]}/{r["samples"]} · 최근 {r["recent"]}/{r["recent_n"]} · 표본 내 빈도이며 실제 적중 확률은 미확인입니다. {warning}</p>
<p>예상 시가는 직전 종가와 연결했습니다. 기준 시각 이후 실시간으로 갱신되지 않습니다.</p></html>"""


def export(lock, directory):
    directory = Path(directory)
    directory.mkdir(exist_ok=True, parents=True)
    for h in (24, 48):
        path = directory / f"btc-{h}.html"
        html = chart(lock, h)
        if html is None:
            path.unlink(missing_ok=True)
        else:
            path.write_text(html, encoding="utf-8")
