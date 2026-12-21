"""Candles for the terminal chart: any market × timeframe, history loaded on demand.

With the Open API client the bars come straight from cTrader (native m1 … w1) and are cached in DATA_DIR/chart.db, a
separate file so the scanner's own tables are never touched. Scrolling back asks for bars `before` a time: missing
history is fetched once and cached; a range that returns nothing twice is marked as the start of the history.
Without the Open API (desktop MCP source, tests) the scanner's stored bars are used and resampled where needed.
"""
from __future__ import annotations

import logging
import sqlite3
import threading
import time
from contextlib import closing
from datetime import datetime, timezone
from zoneinfo import ZoneInfo

log = logging.getLogger("ictscan.chartdata")

NY = ZoneInfo("America/New_York")
TF_SEC = {"m1": 60, "m5": 300, "m15": 900, "m30": 1800, "h1": 3600, "h4": 14400, "d1": 86400, "w1": 604800}
MAX_BARS = 2000
LATEST_TTL = 15  # seconds between refreshes of the newest bars per (symbol, tf)
EMPTY_STOP_S = 180 * 86400  # older-history downloads stop after this long with no candles: the broker's history has begun
# The Open API serves closed candles only; the forming one is built from the closed candles of this lower timeframe
# since it opened plus that timeframe's own forming candle (down to the live minute).
SUB_TF = {"m5": "m1", "m15": "m1", "m30": "m1", "h1": "m1", "h4": "h1", "d1": "h1", "w1": "d1"}

SCHEMA = """
CREATE TABLE IF NOT EXISTS candles (symbol TEXT, tf TEXT, t INTEGER, o REAL, h REAL, l REAL, c REAL, v REAL,
    PRIMARY KEY (symbol, tf, t)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS edges (symbol TEXT, tf TEXT, first_t INTEGER, PRIMARY KEY (symbol, tf));
"""


def server_offset(t):
    """Pepperstone server time = New York + 7 h (DST-aware): its D1 opens 17:00 NY, H4 at 17/21/01/05/09/13 NY."""
    return int(datetime.fromtimestamp(t, timezone.utc).astimezone(NY).utcoffset().total_seconds()) + 7 * 3600


def bucket(t, tf):
    """Open time (unix seconds) of the `tf` candle containing `t`, aligned like the broker's candles."""
    off = server_offset(t)
    st = t + off
    if tf == "w1":
        day = st // 86400
        st = (day - (day + 3) % 7) * 86400  # 1970-01-01 was a Thursday → Monday-based weeks (server time)
    else:
        st = st // TF_SEC[tf] * TF_SEC[tf]
    return st - off


def resample(rows, tf):
    out = []
    for r in rows:
        k = bucket(r["t"], tf)
        if out and out[-1]["t"] == k:
            b = out[-1]
            b["h"], b["l"], b["c"], b["v"] = max(b["h"], r["h"]), min(b["l"], r["l"]), r["c"], b["v"] + (r.get("v") or 0)
        else:
            out.append({"t": k, "o": r["o"], "h": r["h"], "l": r["l"], "c": r["c"], "v": r.get("v") or 0})
    return out


class ChartData:
    def __init__(self, path, store, client=None, hist=None):
        self.path, self.store, self.client, self.hist = path, store, client, hist
        self.locks = {}
        self.locks_guard = threading.Lock()
        self.fresh = {}
        with closing(self._conn()) as c, c:
            c.executescript(SCHEMA)
        with closing(self._conn()) as c:
            # readers (charts, backtests) never wait for a download's writes, and writes don't wait for long reads
            c.execute("PRAGMA journal_mode=WAL")

    def _conn(self):
        c = sqlite3.connect(self.path, timeout=30)
        c.row_factory = sqlite3.Row
        return c

    @property
    def online(self):
        return self.client is not None and hasattr(self.client, "trendbars") and hasattr(self.client, "ensure_connected")

    def _lock(self, sym, tf):
        with self.locks_guard:
            return self.locks.setdefault((sym, tf), threading.Lock())

    # --- public ---
    def synced(self, sym, tf):
        """Unix time of the last Open API refresh of the newest candles (None offline): bars closed by then are final."""
        return int(self.fresh[(sym, tf)]) if self.online and (sym, tf) in self.fresh else None

    def bars(self, sym, tf, n=500, before=None):
        """Up to `n` candles (oldest first) opening before `before` (unix seconds; None = newest, with the candle
        forming now)."""
        n = max(1, min(int(n), MAX_BARS))
        if self.online:
            try:
                with self._lock(sym, tf):
                    if before is None:
                        self._sync_latest(sym, tf, n)
                    self._sync_older(sym, tf, n, before)
                rows = self._cached(sym, tf, n, before)
                if before is None and (cur := self.forming(sym, tf)):
                    if rows and rows[-1]["t"] == cur["t"]:
                        rows[-1] = cur
                    elif not rows or rows[-1]["t"] < cur["t"]:
                        rows = rows[-(n - 1):] + [cur] if n > 1 else [cur]
                return rows
            except Exception as e:  # noqa: BLE001 — fall back to the scanner's stored bars
                log.warning("chart history %s %s: %s", sym, tf, e)
                rows = self._cached(sym, tf, n, before)
                if rows:
                    return rows
        rows = self._from_store(sym, tf, n, before)
        if not rows and self.hist is not None:
            rows = self._from_store(sym, tf, n, before, self.hist)
        return rows

    def forming(self, sym, tf, now=None):
        """The `tf` candle forming now ({t, o, h, l, c, v}; None when nothing traded in it yet): the closed candles of
        the next lower timeframe since it opened plus that timeframe's forming candle, down to the live minute."""
        now = int(now or time.time())
        start = bucket(now, tf)
        if tf == "m1":
            get = getattr(self.client, "forming_m1", None)
            b = get(sym) if get else None
            return dict(b) if b and b["t"] == start else None
        sub = SUB_TF[tf]
        sub_start = bucket(now, sub)
        if sub_start > start:
            with self._lock(sym, sub):
                with closing(self._conn()) as c:
                    last = c.execute("SELECT MAX(t) FROM candles WHERE symbol=? AND tf=?", (sym, sub)).fetchone()[0]
                # the sub-candle that just closed must be in: refetch sooner than the usual TTL until it is
                behind = last is None or last < sub_start - TF_SEC[sub]
                self._sync_latest(sym, sub, (sub_start - start) // TF_SEC[sub] + 2, ttl=2 if behind else LATEST_TTL)
            with closing(self._conn()) as c:
                parts = [dict(r) for r in c.execute("SELECT t,o,h,l,c,v FROM candles WHERE symbol=? AND tf=? AND t>=? AND t<? ORDER BY t",
                                                    (sym, sub, start, sub_start))]
        else:
            parts = []
        if (cur := self.forming(sym, sub, now)) and cur["t"] >= start:
            parts.append(cur)
        if not parts:
            return None
        return {"t": start, "o": parts[0]["o"], "h": max(p["h"] for p in parts), "l": min(p["l"] for p in parts),
                "c": parts[-1]["c"], "v": sum(p.get("v") or 0 for p in parts)}

    # --- Open API cache ---
    def _cached(self, sym, tf, n, before):
        with closing(self._conn()) as c:
            rows = c.execute("SELECT t,o,h,l,c,v FROM candles WHERE symbol=? AND tf=? AND t<? ORDER BY t DESC LIMIT ?",
                             (sym, tf, before or 2 ** 62, n)).fetchall()
        return [dict(r) for r in reversed(rows)]

    def _save(self, sym, tf, bars):
        rows = []
        for b in bars:
            t = int(datetime.fromisoformat(b["timestamp"].replace("Z", "+00:00")).timestamp())
            rows.append((sym, tf, t, b["open"], b["high"], b["low"], b["close"], b.get("volume") or 0))
        with closing(self._conn()) as c, c:
            c.executemany("INSERT OR REPLACE INTO candles VALUES (?,?,?,?,?,?,?,?)", rows)
        return len(rows)

    def _fetch(self, sym, tf, start, end):
        self.client.ensure_connected()
        return self._save(sym, tf, self.client.trendbars(sym, tf, datetime.fromtimestamp(start, timezone.utc),
                                                          datetime.fromtimestamp(end, timezone.utc)))

    @staticmethod
    def _span(tf, count):
        """Calendar seconds that hold about `count` candles (markets close at weekends; padded)."""
        sec = TF_SEC[tf]
        return int(count * sec * (1.0 if tf in ("d1", "w1") else 1.45) * (1.5 if tf == "d1" else 1)) + 4 * 86400

    def _sync_latest(self, sym, tf, n, ttl=LATEST_TTL):
        if time.time() - self.fresh.get((sym, tf), 0) < ttl:
            return
        now = int(time.time())
        with closing(self._conn()) as c:
            last = c.execute("SELECT MAX(t) FROM candles WHERE symbol=? AND tf=?", (sym, tf)).fetchone()[0]
        self._fetch(sym, tf, last if last else now - self._span(tf, n), now)
        self.fresh[(sym, tf)] = time.time()

    def _sync_older(self, sym, tf, n, before):
        with closing(self._conn()) as c:
            have = c.execute("SELECT COUNT(*), MIN(t) FROM candles WHERE symbol=? AND tf=? AND t<?",
                             (sym, tf, before or 2 ** 62)).fetchone()
            edge = c.execute("SELECT first_t FROM edges WHERE symbol=? AND tf=?", (sym, tf)).fetchone()
        count, oldest = have[0], have[1]
        if count >= n or (edge and oldest is not None and oldest <= edge[0]):
            return
        end = (oldest if oldest is not None else (before or int(time.time()))) - 1
        for factor in (1, 4):
            if self._fetch(sym, tf, end - self._span(tf, n - count) * factor, end):
                return
        if oldest is not None:  # nothing older exists: remember where the history starts
            with closing(self._conn()) as c, c:
                c.execute("INSERT OR REPLACE INTO edges VALUES (?,?,?)", (sym, tf, oldest))

    # --- long history for backtests ---
    def coverage(self, sym, tf):
        """(first, last) cached candle open time (unix s) or (None, None); None when candles don't come from the cache."""
        if not self.online:
            return None
        with closing(self._conn()) as c:
            return tuple(c.execute("SELECT MIN(t), MAX(t) FROM candles WHERE symbol=? AND tf=?", (sym, tf)).fetchone())

    def history_batches(self, sym, tf, start, end, size=20_000):
        """All candles with open time in [start, end] (unix s), oldest first, as lists of at most `size` (t,o,h,l,c,v)
        rows read lazily — backtests stream years of 5m candles without holding them all. With the Open API, missing
        history before the cached range (and new candles after it) is fetched once and cached; otherwise the scanner's
        stored bars are used."""
        if self.online:
            with self._lock(sym, tf):
                with closing(self._conn()) as c:
                    lo, hi = c.execute("SELECT MIN(t), MAX(t) FROM candles WHERE symbol=? AND tf=?", (sym, tf)).fetchone()
                    edge = c.execute("SELECT first_t FROM edges WHERE symbol=? AND tf=?", (sym, tf)).fetchone()
                if lo is None:
                    self._fetch_range(sym, tf, start, end)
                else:
                    # older history is fetched newest first: if a fetch is cut off (restart, lost connection) what was
                    # saved still joins the cached range, so the cache never has a hole and the next run resumes
                    if start < lo and not (edge and lo <= edge[0]):
                        if self._fetch_older(sym, tf, start, lo - 1):  # the broker's history starts here
                            with closing(self._conn()) as c, c:
                                first = c.execute("SELECT MIN(t) FROM candles WHERE symbol=? AND tf=?", (sym, tf)).fetchone()[0]
                                c.execute("INSERT OR REPLACE INTO edges VALUES (?,?,?)", (sym, tf, first))
                    if end > hi + TF_SEC[tf]:
                        self._fetch_range(sym, tf, hi, end)
            with closing(self._conn()) as c:
                cur = c.execute("SELECT t,o,h,l,c,v FROM candles WHERE symbol=? AND tf=? AND t>=? AND t<=? ORDER BY t",
                                (sym, tf, start, end))
                while rows := cur.fetchmany(size):
                    yield [tuple(r) for r in rows]
            return
        for src in (self.hist, self.store):
            if src is None:
                continue
            rows = self._from_store(sym, tf, MAX_BARS * 100, None, src)
            rows = [(r["t"], r["o"], r["h"], r["l"], r["c"], r.get("v") or 0) for r in rows if start <= r["t"] <= end]
            if rows:
                for i in range(0, len(rows), size):
                    yield rows[i:i + size]
                return

    def _fetch_range(self, sym, tf, a, b):
        """Fetch [a, b] in chunks of about 20,000 candles so a multi-year request never holds them all in memory."""
        step = 20000 * TF_SEC[tf]
        return sum(self._fetch(sym, tf, t, min(b, t + step - 1)) for t in range(a, b + 1, step))

    def _fetch_older(self, sym, tf, a, b):
        """Fetch [a, b] newest chunk first. True when the broker's history has ended: nothing for EMPTY_STOP_S in a row
        (then the rest is not requested — a broker whose 1m history starts in 2021 would otherwise be asked for every
        empty minute back to the requested start, on every run), or the oldest 30+ days requested were empty."""
        step = 20000 * TF_SEC[tf]
        total = empty = 0
        for x in reversed(range(a, b + 1, step)):
            got = self._fetch(sym, tf, x, min(b, x + step - 1))
            total += got
            empty = 0 if got else empty + min(step, b + 1 - x)
            if empty >= EMPTY_STOP_S:
                return True
        return empty >= 30 * 86400  # a short empty stretch (a weekend, a holiday) proves nothing

    # --- scanner store fallback ---
    def _from_store(self, sym, tf, n, before, store=None):
        store = store or self.store
        sec = TF_SEC[tf]
        for src in ("m1", "m5", "m15", "m30", "h1", "h4", "d1", "w1")[::-1]:
            ssec = TF_SEC[src]
            if ssec > sec or (sec % ssec and tf != "w1"):
                continue
            need = n * max(1, sec // ssec) + sec // ssec
            limit = 400000 if n > MAX_BARS else (20000 if before else min(need, 20000))
            rows = store.load_bars(sym, src, limit) if store.count_bars(sym, src) else []
            if not rows:
                continue
            if before:
                rows = [r for r in rows if r["t"] < before]
            out = rows if src == tf else resample(rows, tf)
            if out:
                return [{**r, "v": r.get("v") or 0} for r in out[-n:]]
        return []
