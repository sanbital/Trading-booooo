"""Fixed public-data requests. Only GitHub OIDC is available to the job."""

import datetime as dt
import json
import math
import os
from pathlib import Path
import time
import urllib.request as http
from functools import lru_cache
import pandas as pd
import numpy as np

POLICY = json.loads(Path(__file__).with_name("policy.json").read_text())
ENDPOINT = "https://etaajwpernzrcdrifdnw.supabase.co/functions/v1/precision-analysis"
HOUR = 3600000
M = 60000
STEPS = {
    "1m": M,
    "5m": 5 * M,
    "15m": 15 * M,
    "30m": 30 * M,
    "1h": HOUR,
    "4h": 4 * HOUR,
    "1d": 24 * HOUR,
}
COLS = ["t", "o", "h", "l", "c", "v", "q", "buy"]


def clean(obj):
    if isinstance(obj, (np.bool_, bool)):
        return bool(obj)
    if isinstance(obj, (np.integer, int)):
        return int(obj)
    if isinstance(obj, (np.floating, float)):
        return round(float(obj), 12) if math.isfinite(obj) else None
    if isinstance(obj, dict):
        return {str(k): clean(v) for k, v in obj.items()}
    if isinstance(obj, (list, tuple, np.ndarray)):
        return [clean(v) for v in obj]
    return obj


def iso(ms):
    return dt.datetime.fromtimestamp(ms / 1000, dt.timezone.utc).isoformat()


def kst(ms):
    return dt.datetime.fromtimestamp(
        ms / 1000, dt.timezone(dt.timedelta(hours=9))
    ).strftime("%Y-%m-%d %H:%M")


class Client:
    def __init__(self):
        self.token = None
        self.expiry = 0
        self.errors = {}
        self.extra = []
        self.requests = 0
        self.upbit_at = 0

    def post(self, **body):
        if time.time() >= self.expiry:
            url = (
                os.environ["ACTIONS_ID_TOKEN_REQUEST_URL"]
                + "&audience=precision-analysis-v1"
            )
            r = http.Request(
                url,
                headers={
                    "Authorization": "Bearer "
                    + os.environ["ACTIONS_ID_TOKEN_REQUEST_TOKEN"]
                },
            )
            with http.urlopen(r, timeout=15) as f:
                self.token = json.load(f)["value"]
            self.expiry = time.time() + 180
        req = http.Request(
            ENDPOINT,
            data=json.dumps(clean(body), ensure_ascii=False, allow_nan=False).encode(),
            headers={
                "Content-Type": "application/json",
                "x-precision-id": self.token,
                "x-region": "ap-northeast-1",
            },
        )
        with http.urlopen(req, timeout=35) as f:
            return json.load(f)

    def context(self):
        cfg = self.post(op="context")
        if cfg["policy"] != POLICY:
            raise RuntimeError("POLICY_MISMATCH")
        self.extra = cfg["extra"]

    def data(self, queries):
        values = []
        for idx in range(0, len(queries), 6):
            chunk = queries[idx : idx + 6]
            if any(q[0] == "u" for q in chunk):
                time.sleep(max(0, self.upbit_at - time.monotonic()))
                self.upbit_at = time.monotonic() + 1.08
            self.requests += len(chunk)
            try:
                results = self.post(op="data", queries=chunk)
                if len(results) != len(chunk):
                    raise ValueError("batch")
            except Exception as exc:
                results = [{"error": type(exc).__name__} for _ in chunk]
            for q, v in zip(chunk, results):
                if isinstance(v, dict) and "error" in v:
                    self.errors["/".join(map(str, q[:3]))] = v["error"]
                    v = None
                values.append(v)
        return values

    @lru_cache(maxsize=100)
    def bars(self, venue, symbol, frame, n, asof):
        step = STEPS[frame]
        end = (asof // step) * step
        size = 200 if venue == "u" else 1000
        qs = [
            [venue, symbol, frame, end - i * step, min(n - i, size)]
            for i in range(0, n, size)
        ]
        groups = self.data(qs)
        rows = [r for g in reversed(groups) if g for r in g]
        if not rows:
            raise ValueError("missing_" + frame)
        d = (
            pd.DataFrame(rows, columns=COLS, dtype=float)
            .sort_values("t")
            .drop_duplicates("t")
        )
        if (
            d.t.iloc[-1] + step != end
            or not d.t.tail(205 if frame == "1h" else len(d))
            .diff()
            .dropna()
            .eq(step)
            .all()
        ):
            raise ValueError("stale_or_gap_" + frame)
        if not (
            np.isfinite(d[COLS[:-1]]).all().all()
            and (d.l > 0).all()
            and (d.h >= d[["o", "c"]].max(axis=1)).all()
            and (d.l <= d[["o", "c"]].min(axis=1)).all()
        ):
            raise ValueError("malformed_" + frame)
        return d.reset_index(drop=True)
