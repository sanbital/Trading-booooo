"""Collect public context with bounded downloads and explicit time/venue scope."""

from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from email.utils import parsedate_to_datetime
from xml.etree import ElementTree as ET
from zoneinfo import ZoneInfo
from collections import Counter
import json, re, time, urllib.request
import numpy as np
from client import HOUR, kst

URL = {
    "wire": "https://cointelegraph.com/rss",
    "notices": "https://www.binance.com/bapi/composite/v1/public/cms/article/list/query?type=1&pageNo=1&pageSize=20",
    "events": "https://tokenunlocks.org/api/unlocks.json",
    "vesting": "https://coinmarketcap.com/token-unlocks/",
    "ff": "https://nfs.faireconomy.media/ff_calendar_thisweek.json",
    "nq2": "https://query2.finance.yahoo.com/v8/finance/chart/NQ%3DF?interval=1d&range=5d",
    "dx2": "https://query2.finance.yahoo.com/v8/finance/chart/DX-Y.NYB?interval=1d&range=5d",
    "searchboard": "https://web3.binance.com/bapi/defi/v1/public/wallet-direct/buw/wallet/market/token/pulse/unified/rank/list/ai",
}


def direct(key, arg=""):
    data = None
    headers = {
        "User-Agent": "Mozilla/5.0 (compatible; MarketResearch/1.0)",
        "Accept-Encoding": "identity",
    }
    url = URL.get(key)
    if key == "vesting" and arg != "1":
        url += "?page=" + arg
    if key == "gatefills":
        if not re.fullmatch("[A-Z0-9]{1,20}_[0-9]{10}", arg):
            raise ValueError("invalid_contract")
        symbol, end = arg.split("_")
        url = f"https://api.gateio.ws/api/v4/futures/usdt/liq_orders?contract={symbol}_USDT&from={int(end) - 3600}&to={end}&limit=100"
    if key == "okliq":
        url = (
            "https://www.okx.com/api/v5/public/liquidation-orders?instType=SWAP&state=filled&instFamily="
            + arg
            + "-USDT&limit=100"
        )
    if key == "ids":
        url = (
            "https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&symbols="
            + arg
            + "&order=market_cap_desc"
        )
    if key == "community_page":
        if not re.fullmatch("[a-z0-9-]{1,70}", arg):
            raise ValueError("coin_id")
        url = "https://coinmarketcap.com/currencies/" + arg + "/"
    if key == "coin":
        if not re.fullmatch("[a-z0-9-]{1,70}", arg):
            raise ValueError("coin_id")
        url = (
            "https://api.coingecko.com/api/v3/coins/"
            + arg
            + "?localization=false&tickers=false&market_data=false&community_data=true&developer_data=false"
        )
    if key == "searchboard":
        data = json.dumps(dict(rankType=11, chainId=arg, page=1, size=100)).encode()
        headers.update(
            {
                "User-Agent": "binance-web3/3.0 (Skill)",
                "Content-Type": "application/json",
            }
        )
    req = urllib.request.Request(url, data=data, headers=headers)
    with urllib.request.urlopen(req, timeout=9) as f:
        raw = f.read(2000001)
        if len(raw) > 2000000:
            raise ValueError("size")
        return raw.decode("utf-8-sig")


def stamp(value):
    return int(datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp() * 1000)


def quote(raw, symbol, at):
    m = raw["chart"]["result"][0]["meta"]
    t = m["regularMarketTime"] * 1000
    local = datetime.fromtimestamp(at / 1000, ZoneInfo("America/New_York"))
    closed = (
        local.weekday() == 5
        or (local.weekday() == 6 and local.hour < 18)
        or (local.weekday() == 4 and local.hour >= 17)
    )
    if (
        m["symbol"] != symbol
        or not 0 < m["regularMarketPrice"]
        or not -120000 <= at - t <= (96 if closed else 1) * HOUR
    ):
        raise ValueError("stale_or_wrong_instrument")
    return dict(
        price=m["regularMarketPrice"],
        kst=kst(t),
        session="weekend_last_close" if closed else "recent_quote",
    )


def calendar(rows, at):
    usd = [r for r in rows if r["country"] == "USD"]
    if (
        not usd
        or max(stamp(v["date"]) for v in rows) < at
        or min(stamp(v["date"]) for v in rows) > at + 24 * HOUR
    ):
        raise ValueError("calendar_window")
    upcoming = [
        (r["title"], r["date"], r["impact"])
        for r in usd
        if at <= stamp(r["date"]) <= at + 48 * HOUR
    ]
    key = [
        v
        for v in upcoming
        if re.search(
            r"FOMC|Fed Funds|Interest Rate|Powell|CPI|Payroll|Employment|Jobless|Unemployment|Non-Farm|JOLTS|PCE",
            v[0],
            re.I,
        )
    ]
    if max(stamp(v["date"]) for v in rows) < at + 24 * HOUR:
        raise ValueError("short_calendar")
    return [
        dict(hours=24, scheduled=len(v), events=v or "no matching release in feed")
        for v in [
            [item for item in a if stamp(item[1]) <= at + 24 * HOUR]
            for a in (upcoming, key)
        ]
    ]


def headlines(text, at):
    root = ET.fromstring(text)
    times = lambda item: int(
        parsedate_to_datetime(item.findtext("pubDate")).timestamp() * 1000
    )
    rows = [
        (times(i), str(i.findtext("title") or "")[:170])
        for i in root.findall("./channel/item")
    ]
    current = [(kst(t), v) for t, v in rows if at - 36 * HOUR <= t <= at and v]
    if not current:
        raise ValueError("no_recent_news")
    return current[:8]


def unlock_page(raw, page, at):
    data = json.loads(
        re.search(r'<script id="__NEXT_DATA__"[^>]*>(.*?)</script>', raw, re.S)[1]
    )["props"]
    if data["pageProps"]["initialPagination"]["pageNum"] != page:
        raise ValueError("page")
    q = next(
        q["state"]
        for q in data["dehydratedState"]["queries"]
        if "tokenUnlockList" in (q["state"].get("data") or {})
    )
    if not -10 * 60000 <= at - q["dataUpdatedAt"] <= 6 * HOUR:
        raise ValueError("old_unlock_calendar")
    rows = q["data"]["tokenUnlockList"]
    dates = [r["nextUnlocked"]["date"] for r in rows]
    if not dates or dates != sorted(dates):
        raise ValueError("not_chronological")
    return rows, dates[-1]


def liquidations(d, s, at):
    if d.get("code") != "0":
        raise ValueError("liquidation_feed")
    rows = [
        x
        for i in d["data"]
        if i["instId"] == s + "-USDT-SWAP"
        for x in i["details"]
        if 0 <= at - int(x["ts"]) <= 24 * HOUR
        and float(x["bkPx"]) > 0
        and float(x["sz"]) > 0
    ]
    if not rows:
        raise ValueError("no_recent_liquidation_sample")
    bins = Counter()
    for x in rows:
        # Bucket actual forced liquidation bankruptcy prices to roughly 10bp.
        step = 10 ** (int(np.floor(np.log10(float(x["bkPx"])))) - 3)
        bins[round(float(x["bkPx"]) / step) * step] += float(x["sz"])
    return dict(
        scope="OKX USDT SWAP, recent observed bankruptcy prices only",
        n=len(rows),
        latest=kst(max(int(x["ts"]) for x in rows)),
        peak_prices_by_contracts=bins.most_common(3),
        longs=sum(x["posSide"] == "long" for x in rows),
    )


def forced_fills(windows, s, at):
    # Gate reports liquidation orders by UTC hour. Require a nonzero fill, never
    # treat an empty book as evidence that liquidation risk is zero.
    rows = []
    bins = Counter()
    for lo, hi, events in windows:
        for row in events:
            ts = int(row["time"])
            if not (
                lo <= ts < hi
                and at - 24 * HOUR <= ts * 1000 <= at
                and row["contract"] == s + "_USDT"
            ):
                continue
            n = abs(float(row["order_size"])) - abs(float(row["left"]))
            price = float(row["fill_price"])
            if n <= 0 or price <= 0:
                continue
            step = 10 ** (int(np.floor(np.log10(price))) - 3)
            bins[round(price / step) * step] += n
            rows.append(row)
    if not rows:
        raise ValueError("no_forced_fills")
    return dict(
        scope="Gate USDT SWAP, recent observed liquidation fills only",
        n=len(rows),
        latest=kst(1000 * max(int(x["time"]) for x in rows)),
        peak_prices_by_contracts=bins.most_common(3),
        longs=sum(float(x["order_size"]) < 0 for x in rows),
    )


def audience(row, s, at):
    if (
        row["symbol"].upper() != s
        or not -600000 <= at - stamp(row["last_updated"]) <= 6 * HOUR
    ):
        raise ValueError("stale_community")
    up, down = (
        row.get("sentiment_votes_up_percentage"),
        row.get("sentiment_votes_down_percentage"),
    )
    if (
        all(type(v) in (float, int) and 0 <= v <= 100 for v in [up, down])
        and abs(up + down - 100) <= 0.2
    ):
        return dict(
            id=row["id"],
            vote_up_pct=up,
            vote_down_pct=down,
            updated=row["last_updated"],
        )
    count = row.get("watchlist_portfolio_users")
    if type(count) == int and count > 0:
        return dict(
            id=row["id"],
            watchlist_users=count,
            updated=row["last_updated"],
            scope="watchlist only, sentiment unavailable",
        )
    raise ValueError("missing_community")


def watchlist_page(text, symbol, at):
    data = json.loads(
        re.search(r'<script id="__NEXT_DATA__"[^>]*>(.*?)</script>', text, re.S)[1]
    )
    row = data["props"]["pageProps"]["detailRes"]["detail"]
    if (
        row["symbol"] != symbol
        or int(row["watchCount"]) <= 0
        or not -600000 <= at - stamp(row["latestUpdateTime"]) <= 6 * HOUR
    ):
        raise ValueError("unverified_watchlist")
    return dict(
        id=row["slug"],
        watchlist_users=int(row["watchCount"]),
        updated=row["latestUpdateTime"],
        scope="watchlist only, sentiment unavailable",
    )


def aggressive(d, ids):
    # Only information already known at the close of each matching historical bar.
    if not ids:
        raise ValueError("no_cases")
    a = d.iloc[ids]
    if not (a.v.gt(0) & a.buy.ge(0) & a.buy.le(a.v)).all():
        raise ValueError("missing_taker_volume")
    return dict(
        n=len(a), taker_buy_share=list(a.buy / a.v), net_buy_base=list(2 * a.buy - a.v)
    )


def sector(client, markets, symbols, at):
    tags = {
        s[:-4]: t[0]
        for s, t in (client.data([["taxonomy"]])[0] or [])
        if t and s.endswith("USDT")
    }
    out = {}
    for sector_name in sorted({tags[s] for s in symbols if s in tags}):
        group = sorted(
            [
                s
                for s in markets
                if tags.get(s) == sector_name and re.fullmatch("[A-Z0-9]+", s)
            ],
            key=lambda s: -markets[s]["q"],
        )
        # Include every target plus the ten most liquid contracts in that sector.
        pool = list(dict.fromkeys(group[:10] + [s for s in symbols if s in group]))
        end = at // HOUR * HOUR
        raw = client.data([["b", s, "1h", end, 24] for s in pool])
        valid = [
            arr
            for arr in raw
            if arr
            and len(arr) == 24
            and all(
                r[0] == end - HOUR * (24 - j) and 0 <= r[7] <= r[5] and r[5] > 0
                for j, r in enumerate(arr)
            )
        ]
        if len(valid) != len(pool):
            continue
        # Binance taker buy base amount times candle VWAP estimates aggressive notional.
        delta = sum((2 * r[7] / r[5] - 1) * r[6] for a in valid for r in a)
        for s in symbols:
            if s not in group:
                continue
            out[s] = dict(
                sector_flow=dict(
                    sector=sector_name,
                    contracts=pool,
                    estimated_24h_taker_delta_usdt=delta,
                ),
                sector_rank=dict(
                    venue="Binance futures by turnover",
                    rank=group.index(s) + 1,
                    total=len(group),
                ),
            )
    return out


def checked_body(pair, body, at):
    # Some providers return an HTML notice with status 200. Treat the content
    # as unavailable and use the other transport before selecting a metric.
    k, arg = pair
    if k == "wire":
        headlines(body, at)
    elif k == "vesting":
        unlock_page(body, int(arg), at)
    elif k == "community_page":
        if "__NEXT_DATA__" not in body:
            raise ValueError("no_details")
    else:
        obj = json.loads(body)
        if k == "events":
            if (
                not -600000 <= at - stamp(obj["updated"]) < 36 * HOUR
                or not obj["events"]
            ):
                raise ValueError("old_events")
            for r in obj["events"]:
                stamp(r["date"] + "T00:00:00Z")
                if not r["symbol"] or not isinstance(r["amount"], (int, float)):
                    raise ValueError("malformed_event")
        if k == "ids" and (not isinstance(obj, list) or not obj):
            raise ValueError("no_ids")
        if k == "coin" and not obj.get("id"):
            raise ValueError("no_details")
    return body


class Feeds:
    def __init__(self, client, at):
        self.client, self.at = client, at
        self.raw = {}
        self.errors = {}
        self.values = {}
        self.sources = {}

    def request(self, pairs):
        def get(pair):
            try:
                return checked_body(pair, direct(*pair), self.at)
            except Exception:
                return None

        with ThreadPoolExecutor(5) as executor:
            for pair, res in zip(pairs, executor.map(get, pairs)):
                if res:
                    self.raw[pair] = res
        missing = [q for q in pairs if q not in self.raw]
        if missing:
            for q, v in zip(missing, self.client.data([["feed", *p] for p in missing])):
                try:
                    self.raw[q] = checked_body(q, v["body"], self.at)
                except Exception as ex:
                    self.errors["/".join(q)] = (
                        type(ex).__name__ if v else "source_unavailable"
                    )
                    if q[0] == "vesting":
                        # Retry this page individually. The supplemental calendar
                        # must never clear the primary coverage requirement.
                        try:
                            self.raw[q] = checked_body(q, direct(*q), self.at)
                        except Exception:
                            pass

    def read(self, k, a=""):
        return json.loads(self.raw[k, a])

    def put(self, s, k, value, source):
        self.values.setdefault(s, {})[k] = value
        self.sources.setdefault(s, {})[k] = source

    def collect(self, symbols, markets):
        at = self.at
        syms = sorted(set(symbols))
        ids = ",".join(s.lower() for s in syms)
        chains = ["56", "1", "8453", "CT_501"]
        self.request(
            [(k, "") for k in ("wire", "notices", "ff", "nq2", "dx2", "events")]
            + [("ids", ids)]
            + [("searchboard", a) for a in chains]
            + [("okliq", s) for s in syms]
            + [("vesting", str(i)) for i in range(1, 4)]
        )

        def attempt(name, fn):
            try:
                return fn()
            except Exception as ex:
                self.errors[name] = (
                    str(ex)[:48]
                    if type(ex) == ValueError and re.fullmatch("[a-z_]+", str(ex))
                    else type(ex).__name__
                )

        for code, k, tick in [
            ("nq2", "nasdaq_futures", "NQ=F"),
            ("dx2", "dxy", "DX-Y.NYB"),
        ]:
            attempt(
                k,
                lambda: self.put(
                    "*", k, quote(self.read(code), tick, at), "Yahoo Finance " + tick
                ),
            )

        def cal():
            e, m = calendar(self.read("ff"), at)
            self.put("*", "us_calendar", e, "Forex Factory weekly USD calendar")
            self.put(
                "*", "fomc_rates_cpi_jobs", m, "Forex Factory key releases next 24h"
            )

        attempt("calendar", cal)
        attempt(
            "wire",
            lambda: self.put(
                "*", "news", headlines(self.raw["wire", ""], at), "Cointelegraph RSS"
            ),
        )

        def notices():
            rows = [
                v
                for c in self.read("notices")["data"]["catalogs"]
                for v in c["articles"]
                if 0 <= at - v["releaseDate"] < 7 * 24 * HOUR
            ]
            if not rows:
                raise ValueError("stale_notices")
            for s in syms:
                titles = [
                    x["title"][:160]
                    for x in rows
                    if re.search(r"\b" + s + r"(?:USDT)?\b", x["title"], re.I)
                ]
                self.put(
                    s,
                    "listing_project_events",
                    dict(
                        scanned=len(rows),
                        matches=titles or "no ticker match in recent announcements",
                    ),
                    "Binance announcements, past 7 days",
                )

        attempt("notices", notices)

        def unlocks():
            combined = []
            for page in range(1, 9):
                if page > 3:
                    self.request([("vesting", str(page))])
                rows, end = unlock_page(self.raw["vesting", str(page)], page, at)
                combined.extend(rows)
                if end >= at + 48 * HOUR:
                    break
            if end < at + 48 * HOUR:
                raise ValueError("incomplete_calendar")
            extra = []
            if ("events", "") in self.raw:
                feed = self.read("events")
                if -600000 <= at - stamp(feed["updated"]) < 36 * HOUR:
                    extra = feed["events"]
            for s in syms:
                hits = [
                    (kst(r["nextUnlocked"]["date"]), r["nextUnlocked"]["tokenAmount"])
                    for r in combined
                    if r["symbol"] == s
                    and at <= r["nextUnlocked"]["date"] <= at + 48 * HOUR
                ]
                other = [
                    (r["date"], r["amount"])
                    for r in extra
                    if r["symbol"] == s
                    and at - 24 * HOUR
                    <= stamp(r["date"] + "T00:00:00Z")
                    <= at + 48 * HOUR
                ]
                self.put(
                    s,
                    "unlocks",
                    dict(
                        calendar_hours=48,
                        listed=hits or "no listed match in calendar window",
                        supplementary_available=bool(extra),
                        supplementary_count=len(other),
                        supplementary_events=other
                        or ("none reported" if extra else "supplement unavailable"),
                        scanned=len(combined),
                    ),
                    "CoinMarketCap unlock calendar"
                    + (" + tokenunlocks.org" if extra else ""),
                )

        attempt("unlocks", unlocks)

        def searches():
            boards = {}
            for chain in chains:
                q = self.read("searchboard", chain)
                if q["code"] != "000000" or len(q["data"]["tokens"]) < 10:
                    raise ValueError("thin_board")
                boards[chain] = [str(x["symbol"]).upper() for x in q["data"]["tokens"]]
            for s in syms:
                self.put(
                    s,
                    "exchange_search",
                    dict(
                        venue="Binance Web3 TopSearch, ticker only",
                        counts={k: len(a) for k, a in boards.items()},
                        rank={
                            k: (a.index(s) + 1 if s in a else "outside_board")
                            for k, a in boards.items()
                        },
                    ),
                    "Binance Web3 rankType 11, not futures search volume",
                )

        attempt("searchboard", searches)

        def community():
            rows = self.read("ids", ids)
            coins = {
                s: next((r["id"] for r in rows if r["symbol"].upper() == s), None)
                for s in syms
            }
            self.request([("coin", name) for name in coins.values() if name])
            for s, name in coins.items():

                def sentiment():
                    row = self.read("coin", name)
                    value = audience(row, s, at)
                    self.put(
                        s,
                        "community",
                        value,
                        "CoinGecko community votes"
                        if "vote_up_pct" in value
                        else "CoinGecko watchlist users",
                    )

                attempt("community/" + s, sentiment)

            need = [
                (s, name)
                for s, name in coins.items()
                if name and "community" not in self.values.get(s, {})
            ]
            self.request([("community_page", name) for s, name in need])
            for s, name in need:
                attempt(
                    "watchlist/" + s,
                    lambda: self.put(
                        s,
                        "community",
                        watchlist_page(self.raw["community_page", name], s, at),
                        "CoinMarketCap watchlist users",
                    ),
                )

        attempt("community", community)
        for s in syms:
            attempt(
                "liquidations/" + s,
                lambda: self.put(
                    s,
                    "liquidations",
                    liquidations(self.read("okliq", s), s, at),
                    "OKX observed SWAP liquidations, not predicted clusters",
                ),
            )

        def fallback(s):
            # Use the most recent non-empty four-hour block, up to a day old.
            for first in range(0, 24, 4):
                ends = [at // 1000 - i * 3600 for i in range(first, first + 4)]
                keys = [("gatefills", s + "_" + str(end)) for end in ends]
                self.request(keys)
                windows = [
                    (end - 3600, end, self.read(*key))
                    for end, key in zip(ends, keys)
                    if key in self.raw
                ]
                if not windows:
                    break
                try:
                    value = forced_fills(windows, s, at)
                except ValueError:
                    continue
                self.put(
                    s,
                    "liquidations",
                    value,
                    "Gate forced fill prices, no forward heatmap",
                )
                return
            raise ValueError("no_gate_fills")

        for symbol in syms:
            if "liquidations" not in self.values.get(symbol, {}):
                attempt("gate/" + symbol, lambda: fallback(symbol))

        def groups():
            for s, values in sector(self.client, markets, syms, at).items():
                for key, value in values.items():
                    self.put(
                        s,
                        key,
                        value,
                        "Binance USD-M sector classification and taker trades",
                    )

        attempt("sector", groups)


def add_risk(c, client):
    if not c.get("replay") or not c.get("plan"):
        return
    venue, symbol = c["market"].split(":")
    p = c["plan"]
    result = client.post(
        op="risk",
        scenario=dict(
            venue=venue,
            symbol=symbol,
            **{k: p[k] for k in ["side", "entry", "stop", "targets"]},
        ),
    )
    if result.get("error"):
        client.errors["risk/" + c["market"]] = result["error"]
        return
    observed = result.get("observed_at")
    if not observed or abs(time.time() * 1000 - observed) > 60000:
        raise ValueError("risk_age")
    portfolio = result["portfolio_risk"]
    ratio = portfolio["notional_per_equity"]
    if (
        type(ratio) not in (int, float)
        or not 0 <= ratio <= 50
        or not 0 <= portfolio["margin_fraction"] <= 0.4
        or type(portfolio["feasible"]) != bool
    ):
        raise ValueError("risk_fields")
    keys = ["account_permissions", "duplicate_check", "exit_support"] + (
        ["liquidation_buffer"] if venue == "b" else []
    )
    if "account_permissions" not in result:
        keys.remove("account_permissions")
        client.errors["account_permissions/" + c["market"]] = (
            "api_permission_unavailable"
        )
    if not all(type(result.get(k)) == bool for k in keys):
        raise ValueError("risk_flags")
    m = c["metrics"]
    m.update({k: result[k] for k in keys})
    m.update(
        portfolio_risk=portfolio,
        account_ev=ratio * c["replay"]["ev"],
        account_loss=ratio * (c["replay"]["stop_loss"] + sum(m["cost_model"])),
    )
    for k in keys + ["portfolio_risk", "account_ev", "account_loss"]:
        c.setdefault("sources", {})[k] = [
            "signed account read and simulated 40% budget",
            kst(observed),
        ]
    if not portfolio["feasible"] or ratio <= 0:
        reasons = [
            label
            for key, label in [
                ("budget_available", "가용 증거금 부족"),
                ("valid_lots", "분할 주문 단위 미달"),
                ("within_bracket", "레버리지 구간 초과"),
            ]
            if portfolio.get(key) is False
        ]
        c["errors"].extend(reasons or ["증거금·주문 단위·동시 손실 검증 미달"])
