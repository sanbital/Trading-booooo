from client import np, pd, HOUR, kst
from strategy import krw_tick


def markets(client, at):
    keys = [
        "b_all",
        "b_info",
        "u_all",
        "u_info",
        "global",
        "trending",
        "fear",
        "nq",
        "dxy",
        "calendar",
        "sectors",
    ]
    vals = dict(zip(keys, client.data([[k] for k in keys])))
    markets = {"b": {}, "u": {}}
    info = dict(vals["b_info"] or [])
    for r in vals["b_all"] or []:
        sym = r["symbol"]
        if sym not in info or not sym.endswith("USDT"):
            continue
        filters = {v["filterType"]: v for v in info[sym]}
        markets["b"][sym[:-4]] = dict(
            price=float(r["lastPrice"]),
            q=float(r["quoteVolume"]),
            change=float(r["priceChangePercent"]) / 100,
            ts=r["closeTime"],
            tick=float(filters["PRICE_FILTER"]["tickSize"]),
            lot=float(filters["LOT_SIZE"]["stepSize"]),
            minimum=float(filters.get("MIN_NOTIONAL", {}).get("notional", 0)),
        )
    eligible = {
        r["market"]
        for r in vals["u_info"] or []
        if not r.get("market_event", {}).get("warning", False)
    }
    for r in vals["u_all"] or []:
        sym = r["market"]
        if sym not in eligible or not sym.startswith("KRW-"):
            continue
        markets["u"][sym[4:]] = dict(
            price=r["trade_price"],
            q=r["acc_trade_price_24h"],
            ts=r["trade_timestamp"],
            change=None,
            tick=krw_tick(r["trade_price"]),
            lot=1e-8,
            minimum=5000,
        )
    for v, ms in markets.items():
        for rank, s in enumerate(sorted(ms, key=lambda k: -ms[k]["q"]), 1):
            ms[s]["rank"] = rank
    m = {}
    if all("BTC" in ms and len(ms) >= 10 for ms in markets.values()):
        m["universe"] = {v: len(ms) for v, ms in markets.items()}
    g = (vals["global"] or {}).get("data", {})
    if g and abs(g.get("updated_at", 0) - at / 1000) < 7200:
        cap = g["total_market_cap"]["usd"]
        w = g["market_cap_percentage"]
        m.update(
            btc_dominance=w["btc"],
            usdt_dominance=w["usdt"],
            total2=cap * (1 - w["btc"] / 100),
            total3=cap * (1 - (w["btc"] + w["eth"]) / 100),
        )
    if all(s in markets["b"] for s in ["ETH", "BTC"]):
        m["eth_btc"] = markets["b"]["ETH"]["price"] / markets["b"]["BTC"]["price"]
    if vals["fear"] and vals["fear"].get("data"):
        fear = vals["fear"]["data"][0]
        if abs(int(fear["timestamp"]) - at / 1000) < 36 * 3600:
            m["fear_greed"] = int(fear["value"])
    if vals["trending"]:
        m["community_trending_proxy"] = [
            c["item"]["symbol"] for c in vals["trending"]["coins"]
        ]
    m["sector_volume_proxy"] = vals["sectors"]
    for code, name in [("nq", "nasdaq_futures"), ("dxy", "dxy")]:
        try:
            q = vals[code]["chart"]["result"][0]["meta"]
            if abs(q["regularMarketTime"] - at / 1000) < 86400:
                m[name] = q["regularMarketPrice"]
        except (KeyError, IndexError, TypeError):
            pass
    if vals["calendar"]:
        events = [
            r
            for r in vals["calendar"]
            if r["country"] == "USD"
            and 0 <= pd.Timestamp(r["date"]).timestamp() - at / 1000 <= 2 * 86400
        ]
        if events:
            m["us_calendar"] = events
    return markets, m


def candidates(markets, focus):
    stable = {"USDT", "USDC", "USDE", "USD1", "DAI", "TUSD", "FDUSD", "USDS", "BUSD"}
    result = []
    for v, ms in markets.items():
        if "BTC" not in ms:
            continue
        pool = [
            s
            for s in ms
            if s not in stable | {"BTC"}
            and ms[s]["rank"] <= 30
            and s.isascii()
            and s.isalnum()
            and ms[s]["q"] > 0
            and abs(ms[s]["change"] or 0) < 0.15
        ]
        if v == "b":
            pool.sort(key=lambda s: ms[s]["change"])
            picks = pool[:1] + pool[-1:]
        else:
            picks = sorted(pool, key=lambda s: ms[s]["rank"])[:1]
        for s in dict.fromkeys(["BTC"] + picks + [s for s in focus if s in ms]):
            result.append((v, s))
    return result


def basis_observation(symbol, at, perp, index, series):
    # Futures versus its constituent index is available even without a spot listing.
    if not perp or abs(perp["ts"] - at) > 300000:
        return None
    pair = symbol + "USDT"
    if (
        index
        and index.get("symbol") == pair
        and 0 < float(index.get("indexPrice", 0))
        and abs(int(index.get("time", 0)) - perp["ts"]) <= 300000
    ):
        return {
            "basis": perp["price"] / float(index["indexPrice"]) - 1,
            "basis_source": "Binance USD-M contract / constituent index",
            "basis_kst": kst(index["time"]),
        }
    for row in reversed(series or []):
        if (
            row.get("pair") == pair
            and row.get("contractType") == "PERPETUAL"
            and 0 <= at - row["timestamp"] < 600000
            and float(row["indexPrice"]) > 0
            and float(row["futuresPrice"]) > 0
        ):
            return {
                "basis": float(row["futuresPrice"]) / float(row["indexPrice"]) - 1,
                "basis_source": "Binance 5m perpetual basis",
                "basis_kst": kst(row["timestamp"]),
            }
    return None


def flow(client, v, s, ref, at, perp):
    keys = [
        "depth" if v == "b" else "book",
        "perpindex",
        "basis5m",
        "oi",
        "ratio",
        "top",
        "pos",
        "taker",
        "funding",
    ]
    z = dict(zip(keys, client.data([[k, s] for k in keys])))
    m = {}
    try:
        if v == "b":
            book = z["depth"]
            bid, ask = [np.array(book[side], dtype=float) for side in ["bids", "asks"]]
            ts = book["T"]
        else:
            book = z["book"][0]
            ts = book["timestamp"]
            bid, ask = [
                np.array(
                    [[r[k + "_price"], r[k + "_size"]] for r in book["orderbook_units"]]
                )
                for k in ["bid", "ask"]
            ]
        if abs(ts - at) < 900000:
            mid = (ask[0, 0] + bid[0, 0]) / 2
            bq, aq = [np.prod(side, axis=1).sum() for side in [bid, ask]]
            m.update(
                depth=[bq, aq],
                imbalance=(bq - aq) / (bq + aq),
                liquidity=[bid[0, 0], ask[0, 0]],
                slippage=(ask[0, 0] - bid[0, 0]) / (2 * mid),
                liquidity_check=bool(0 < ask[0, 0] - bid[0, 0] < 0.001 * mid),
                book_at=kst(ts),
            )
    except (TypeError, ValueError, IndexError, KeyError):
        pass
    for key, metric, field in [
        ("oi", "oi", "sumOpenInterest"),
        ("ratio", "long_short", "longShortRatio"),
        ("top", "top_accounts", "longShortRatio"),
        ("pos", "top_positions", "longShortRatio"),
        ("taker", "taker_ratio", "buySellRatio"),
    ]:
        if z[key] and len(z[key]) > 1 and abs(z[key][-1]["timestamp"] - at) < 2 * HOUR:
            m[metric] = float(z[key][-1][field])
    if "oi" in m and len(z["oi"]) >= 25:
        m["oi_price"] = {
            "oi_change": m["oi"] / float(z["oi"][-25]["sumOpenInterest"]) - 1,
            "price_change": ref.get("change"),
        }
    basis = basis_observation(s, at, perp, z["perpindex"], z["basis5m"])
    if basis:
        m.update(basis)
    elif perp and abs(perp["ts"] - at) < 300000:
        spot = client.data([["spot", s]])[0]
        if spot and spot.get("symbol") == s + "USDT" and float(spot["price"]) > 0:
            m.update(
                basis=perp["price"] / float(spot["price"]) - 1,
                basis_source="Binance USDT spot fallback",
                basis_kst=kst(perp["ts"]),
            )
    if z["taker"] and "taker_ratio" in m:
        m["cvd"] = sum(
            float(r["buyVol"]) - float(r["sellVol"]) for r in z["taker"][-24:]
        )
    fund = []
    if z["funding"]:
        recent = z["funding"]
        if abs(recent[-1]["fundingTime"] - at) < 12 * HOUR:
            m["funding"] = float(recent[-1]["fundingRate"])
        # Up to 9,000 hourly funding settlements in the history window.
        for _ in range(18):
            if len(recent) < 500 or recent[0]["fundingTime"] < at - 9000 * HOUR:
                break
            extra = client.data([["funding", s, "", recent[0]["fundingTime"] - 1]])[0]
            if not extra or extra[-1]["fundingTime"] >= recent[0]["fundingTime"]:
                break
            recent = extra + recent
        fund = [(item["fundingTime"], float(item["fundingRate"])) for item in recent]
    if "funding" in m and "long_short" in m and "oi_price" in m:
        m["squeeze"] = (
            "short risk"
            if m["funding"] < 0 and m["long_short"] < 1
            else "long risk"
            if m["funding"] > 0 and m["long_short"] > 1
            else "mixed"
        )
    return m, fund
