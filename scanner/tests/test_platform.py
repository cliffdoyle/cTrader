import asyncio
import json
import tempfile
import threading
import time
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest import mock

from test_smt import asgi


class AccountTests(unittest.TestCase):
    def setUp(self):
        from ictscan.accounts import Accounts
        self.tmp = tempfile.TemporaryDirectory()
        self.acc = Accounts(Path(self.tmp.name) / "p.db")

    def tearDown(self):
        self.tmp.cleanup()

    def test_login_session_and_expiry(self):
        from ictscan.accounts import AccountError
        self.acc.ensure_admin("admin", "pw")  # existing dashboard password kept even if short
        self.acc.ensure_admin("other", "ignored-second-time")
        self.assertEqual([u["login"] for u in self.acc.list()], ["admin"])
        token, user = self.acc.login("ADMIN", "pw")
        self.assertEqual(self.acc.user_for(token)["role"], "admin")
        with self.assertRaises(AccountError):
            self.acc.login("admin", "wrong")
        past = (datetime.now(timezone.utc) - timedelta(days=1)).isoformat()
        m = self.acc.create("friend", "longenough", expires_at=past)
        with self.assertRaises(AccountError):  # membership ended
            self.acc.login("friend", "longenough")
        self.acc.update(m["id"], expires_at=None)
        t2, _ = self.acc.login("friend", "longenough")
        self.acc.update(m["id"], status="disabled")  # disabling ends existing sessions
        self.assertIsNone(self.acc.user_for(t2))


class CandleAlignmentTests(unittest.TestCase):
    def test_broker_aligned_buckets(self):
        from ictscan.chartdata import bucket, resample
        ts = lambda s: int(datetime.fromisoformat(s).timestamp())  # noqa: E731
        # winter (EST): H4 candles open 17/21/01/05/09/13 NY → 10:30 NY is in the 09:00 NY (14:00 UTC) candle
        self.assertEqual(bucket(ts("2026-12-14T15:30:00+00:00"), "h4"), ts("2026-12-14T14:00:00+00:00"))
        # summer (EDT): same NY hours → 13:00 UTC
        self.assertEqual(bucket(ts("2026-07-14T14:30:00+00:00"), "h4"), ts("2026-07-14T13:00:00+00:00"))
        # D1 opens 17:00 NY; the week opens Sunday 17:00 NY
        self.assertEqual(bucket(ts("2026-12-16T23:00:00+00:00"), "d1"), ts("2026-12-16T22:00:00+00:00"))
        self.assertEqual(bucket(ts("2026-12-16T12:00:00+00:00"), "w1"), ts("2026-12-13T22:00:00+00:00"))
        rows = [{"t": ts("2026-12-14T14:00:00+00:00") + i * 3600, "o": i, "h": i + 2, "l": i - 1, "c": i + 1} for i in range(5)]
        out = resample(rows, "h4")
        self.assertEqual([(b["o"], b["h"], b["l"], b["c"]) for b in out], [(0, 5, -1, 4), (4, 6, 3, 5)])

    def test_the_newest_bars_end_with_the_forming_candle(self):
        """The Open API serves closed candles only: the chart's forming 4H / D candle is built from the closed 1H and
        1m candles since it opened plus the live minute, so it opens where it really opened."""
        from ictscan.chartdata import TF_SEC, ChartData, bucket, resample
        now = int(datetime.fromisoformat("2026-12-21T12:42:05+00:00").timestamp())  # Mon 07:42:05 NY
        t0 = now - 20 * 3600
        m1 = [{"t": t, "o": 1 + k * 1e-4, "h": 1 + k * 1e-4 + (3e-4 if k % 7 else 9e-4), "l": 1 + k * 1e-4 - 2e-4,
               "c": 1 + (k + 1) * 1e-4, "v": 1} for k, t in enumerate(range(t0 // 60 * 60, now // 60 * 60 + 60, 60))]
        m1[-2]["h"] = 9.0  # the minute that closes between two requests 15 s apart
        clock = [now - 10]

        class Client:
            def ensure_connected(self):
                pass

            def trendbars(self, sym, tf, start, end):
                closed = [b for b in resample([r for r in m1 if r["t"] + 60 <= clock[0]], tf) if b["t"] + TF_SEC[tf] <= clock[0]]
                return [{"timestamp": datetime.fromtimestamp(b["t"], timezone.utc).isoformat(), "open": b["o"], "high": b["h"],
                         "low": b["l"], "close": b["c"], "volume": b["v"]}
                        for b in closed if start.timestamp() <= b["t"] <= end.timestamp()]

            def forming_m1(self, sym):
                return next(dict(r) for r in m1 if r["t"] == clock[0] // 60 * 60)

        with tempfile.TemporaryDirectory() as d, mock.patch("ictscan.chartdata.time.time", side_effect=lambda: clock[0]):
            charts = ChartData(Path(d) / "chart.db", store=None, client=Client())
            charts.bars("EURCAD", "h1", n=5)  # 12:41:55: the 1m cache now ends at 12:40
            clock[0] = now
            for tf in ("h1", "h4", "d1", "m5"):
                want = [b for b in resample(m1, tf) if b["t"] == bucket(now, tf)][0]
                got = charts.bars("EURCAD", tf, n=5)
                self.assertEqual(got[-1]["t"], want["t"], tf)
                for k in "ohlc":
                    self.assertAlmostEqual(got[-1][k], want[k], places=9, msg=f"{tf} {k}")
                self.assertEqual(got[-2]["t"], want["t"] - TF_SEC[tf], tf)  # the closed candle before it, from the broker
            self.assertIsNone(charts.forming("EURCAD", "h4", now + 4 * 86400))  # nothing traded in that candle

    def test_an_interrupted_history_download_leaves_no_hole_and_resumes(self):
        """Older history is fetched newest first: a download cut off half way (restart, lost connection) still joins the
        cached candles, and the next backtest fetches only what is missing."""
        from ictscan.chartdata import ChartData
        t_end = 1797292800  # 2026-12-15
        hours = list(range(t_end - 200_000 * 3600, t_end, 3600))  # 10 chunks of 20,000 1H candles
        calls, fail = [], [False]

        class Client:
            def ensure_connected(self):
                pass

            def trendbars(self, sym, tf, start, end):
                a, b = int(start.timestamp()), int(end.timestamp())
                if fail[0] and len(calls) == 3:
                    raise ConnectionError("broker gone")
                calls.append((a, b))
                return [{"timestamp": datetime.fromtimestamp(t, timezone.utc).isoformat(), "open": 1, "high": 1, "low": 1,
                         "close": 1, "volume": 1} for t in hours if a <= t <= b]

        with tempfile.TemporaryDirectory() as d:
            charts = ChartData(Path(d) / "chart.db", store=None, client=Client())
            list(charts.history_batches("EURUSD", "h1", t_end - 10 * 3600, t_end))  # the recent candles are cached
            calls.clear()
            fail[0] = True
            with self.assertRaises(ConnectionError):
                list(charts.history_batches("EURUSD", "h1", hours[0], t_end))
            got = [r[0] for b in charts.history_batches("EURUSD", "h1", hours[-1] - 30_000 * 3600, t_end) for r in b]
            self.assertEqual(got, hours[-30_000 - 1:])  # contiguous: no hole between what was saved and the cache
            fail[0] = False
            calls.clear()
            rows = [r[0] for b in charts.history_batches("EURUSD", "h1", hours[0], t_end) for r in b]
            self.assertEqual(rows, hours)
            self.assertLess(calls[0][1], t_end - 40_000 * 3600)  # resumed below what the cut-off run saved

    def test_older_history_stops_where_the_brokers_history_begins_and_remembers_it(self):
        from ictscan.chartdata import ChartData
        t_end = 1797292800
        first = t_end - 30_000 * 3600  # the broker has 1H candles from here on
        calls = []

        class Client:
            def ensure_connected(self):
                pass

            def trendbars(self, sym, tf, start, end):
                a, b = int(start.timestamp()), int(end.timestamp())
                calls.append(a)
                return [{"timestamp": datetime.fromtimestamp(t, timezone.utc).isoformat(), "open": 1, "high": 1, "low": 1,
                         "close": 1, "volume": 1} for t in range(max(a, first), min(b, t_end - 1) + 1, 3600)]

        with tempfile.TemporaryDirectory() as d:
            charts = ChartData(Path(d) / "chart.db", store=None, client=Client())
            list(charts.history_batches("EURUSD", "h1", t_end - 10 * 3600, t_end))
            calls.clear()
            rows = [r[0] for b in charts.history_batches("EURUSD", "h1", t_end - 400_000 * 3600, t_end) for r in b]  # 20 chunks back
            self.assertEqual(rows[0], first)
            self.assertLessEqual(len(calls), 3)  # 2 chunks with data + 1 empty (20,000 h ≥ 180 days), not all 20
            calls.clear()
            list(charts.history_batches("EURUSD", "h1", t_end - 400_000 * 3600, t_end))
            self.assertEqual(calls, [])  # the start of the broker's history is remembered
            # a cache that already starts where the broker's history starts: 180 empty days, then it stops
            with mock.patch("ictscan.chartdata.EMPTY_STOP_S", 50_000 * 3600):
                charts2 = ChartData(Path(d) / "chart2.db", store=None, client=Client())
                list(charts2.history_batches("EURUSD", "h1", first, t_end))
                calls.clear()
                list(charts2.history_batches("EURUSD", "h1", t_end - 400_000 * 3600, t_end))
                self.assertEqual(len(calls), 3)  # 3 empty chunks ≥ 50,000 h, not 19
            # an empty weekend in front of the cache is not the start of the broker's history
            charts3 = ChartData(Path(d) / "chart3.db", store=None, client=Client())
            list(charts3.history_batches("EURUSD", "h1", first, t_end))
            list(charts3.history_batches("EURUSD", "h1", first - 48 * 3600, t_end))  # 2 days with nothing in front
            calls.clear()
            list(charts3.history_batches("EURUSD", "h1", t_end - 400_000 * 3600, t_end))
            self.assertTrue(calls)  # still asks for older candles: no "history starts here" from a weekend


class AlertAndBacktestTests(unittest.TestCase):
    def test_alert_conditions(self):
        from ictscan.alerts import crossed
        self.assertEqual(crossed("above", 1.1, 1.1001, None), (True, 1))
        self.assertEqual(crossed("below", 1.1, 1.1001, None)[0], False)
        self.assertEqual(crossed("cross", 1.1, 1.1001, None), (False, 1))  # first quote only sets the side
        self.assertEqual(crossed("cross", 1.1, 1.0999, 1), (True, -1))
        self.assertEqual(crossed("cross", 1.1, 1.0998, -1), (False, -1))

    def test_alert_fires_once_and_lands_in_the_feed(self):
        from ictscan.accounts import Accounts
        from ictscan.alerts import AlertWatcher
        with tempfile.TemporaryDirectory() as d:
            acc = Accounts(Path(d) / "p.db")
            u = acc.create("trader", "longenough")
            acc.add_alert(u["id"], "EURUSD", "above", 1.1, "breakout")
            quotes = {"EURUSD": {"bid": 1.0990}}
            w = AlertWatcher(acc, mock.Mock(live=lambda: quotes), {"EURUSD": 5})
            w.tick()
            self.assertEqual(acc.alert_events(u["id"]), [])
            quotes["EURUSD"] = {"bid": 1.10012}
            w.tick()
            w.tick()
            ev = acc.alert_events(u["id"])
            self.assertEqual([e["title"] for e in ev], ["EURUSD rose to 1.10000"])
            self.assertEqual(acc.alerts(u["id"])[0]["active"], 0)

    def test_backtest_job_runs_the_rust_engine(self):
        from ictscan.accounts import Accounts
        from ictscan.backtests import Backtests, find_engine
        if not find_engine():
            self.skipTest("nova-bt not built (cargo build --release in scanner/backtester)")
        # the engine's own unit-test path: leg 8 → 16, buy limit at 10, target 16 → +3R
        path = [(10, 11, 9, 10), (10, 12, 10, 11), (11, 11.5, 9.5, 10), (10, 10.5, 8, 9), (9, 13, 9, 12.8), (12.8, 16, 12.5, 15.5),
                (15.5, 15.8, 14, 14.5), (14.5, 14.6, 11, 11.5), (11.5, 11.6, 9.8, 10.2), (10.2, 16.5, 10, 16.2)]
        t0 = 1767225600
        rows = [(t0 + i * 3600, *b, 1.0) for i, b in enumerate(path)]
        charts = mock.Mock(history_batches=lambda sym, tf, a, b: iter([rows[:4], rows[4:]]))
        with tempfile.TemporaryDirectory() as d:
            acc = Accounts(Path(d) / "p.db")
            bt = Backtests(acc, charts)
            bid = bt.submit(1, {"symbols": ["EURUSD"], "tf": "h1", "start": "2026-01-01", "end": "2026-01-02", "mc_runs": 0,
                                "params": {"swing_n": 1, "require_fvg": False, "min_range_atr": 0, "atr_len": 1, "direction": "long"}})
            for _ in range(100):
                job = acc.backtest(bid)
                if job["status"] in ("done", "error"):
                    break
                time.sleep(0.05)
            self.assertEqual(job["status"], "done", job["message"])
            self.assertEqual(job["summary"]["trades"], 1)
            t = job["result"]["trades"][0]
            self.assertEqual((t["entry"], t["exit"], t["outcome"]), (10.0, 16.0, "target"))
            self.assertAlmostEqual(t["r"], (6 - 0.00017) / (2 + 0.00002), places=9)  # stop = range low − spread; minus round-trip cost

    def test_engine_failing_on_an_early_market_reports_its_own_error(self):
        """The engine runs each market as it reads it: if it dies on one, the next write breaks — the job must show the
        engine's message, not "Broken pipe"."""
        from ictscan.accounts import Accounts
        from ictscan import backtests

        class Proc:
            returncode = None

            def __init__(self, *a, **k):
                self.writes = 0
                self.stdin = mock.Mock(write=self.write)

            def write(self, b):
                self.writes += 1
                if self.writes > 6:  # head + the first market written, then the engine is gone
                    self.returncode = 101
                    raise BrokenPipeError(32, "Broken pipe")

            def wait(self, timeout=None):
                return self.returncode

            def kill(self):
                pass

            def communicate(self, timeout=None):
                return b"", b"thread 'main' panicked at src/ifvg.rs:1: index out of bounds"

        rows = [(1767225600 + i * 3600, 1.1, 1.2, 1.0, 1.1, 1.0) for i in range(10)]
        with tempfile.TemporaryDirectory() as d, mock.patch.object(backtests, "find_engine", return_value="nova-bt"), \
                mock.patch.object(backtests.subprocess, "Popen", Proc):
            acc = Accounts(Path(d) / "p.db")
            bid = backtests.Backtests(acc, mock.Mock(history_batches=lambda *a: iter([rows]))).submit(
                1, {"symbols": ["EURUSD", "GBPUSD", "USDJPY"], "tf": "h1", "start": "2026-01-01", "end": "2026-01-02", "mc_runs": 0})
            for _ in range(100):
                job = acc.backtest(bid)
                if job["status"] in ("done", "error"):
                    break
                time.sleep(0.05)
        self.assertEqual(job["status"], "error")
        self.assertIn("engine error: thread 'main' panicked", job["message"])

    def test_strategy_lab_measures_trades_and_keeps_the_lock_year_out(self):
        from ictscan.lab import Lab
        t0 = 1609459200  # 2021-01-01

        def ev(t, win):
            return {"window": "ny", "ws": t - 1800, "we": t + 9000, "bias_t": t - 86400, "stop": "leg", "target": "liquidity",
                    "liq_t": None, "zone": {"tf": "h1", "lo": 90.0, "hi": 100.0, "formed": t - 7200, "tap_t": t - 3600},
                    "sweep": {"kind": "equal" if win else "previous day", "side": "low", "level": 99.0, "t": t - 600},
                    "leg": {"t0": t - 1200, "p0": 104.0, "t1": t - 300, "p1": 98.0},
                    "gap": {"tf_secs": 300, "lo": 100.5, "hi": 101.5, "t0": t - 900, "t1": t - 600},
                    "inv": {"tf_secs": 300, "t0": t - 300, "t1": t}}
        trades = []
        for k in range(500):
            t, win = t0 + k * 86400 * 4, k % 2 == 0  # spans 2021 → 2026
            trades.append({"symbol": "NAS100", "dir": "long", "t_entry": t, "t_exit": t + 3600, "entry": 102.0, "stop": 97.0,
                           "target": 112.0, "exit": 112.0 if win else 97.0, "r": 2.0 if win else -1.0, "ev": ev(t, win)})

        def batches(sym, tf, a, b):
            sec = 3600 if tf == "h1" else 86400
            return iter([[(x, 100.0, 105.0, 95.0, 100.0, 1.0) for x in range(a - a % sec, b, sec)]])
        res = Lab(mock.Mock(history_batches=batches)).analyze({"result": {"trades": trades}})
        n_lock = sum(1 for t in trades if t["t_entry"] >= 1767225600)
        self.assertEqual(res["baseline"]["lock"]["n"], n_lock)
        self.assertEqual(res["baseline"]["tune"]["n"] + res["baseline"]["validate"]["n"] + n_lock, len(trades))
        sweep = next(f for f in res["features"] if f["name"] == "Swept level")
        eq = next(b for b in sweep["buckets"] if b["label"] == "equal")
        self.assertEqual((eq["tune"]["avg"], eq["tune"]["win"]), (2.0, 100.0))
        self.assertTrue(all(trades[i]["t_entry"] < 1767225600 for b in sweep["buckets"] for i in b["idx"]))  # lock never listed
        entry_vs_zone = next(f for f in res["features"] if f["name"] == "Entry above zone (×ATR)")
        filled = [b["label"] for b in entry_vs_zone["buckets"] if b["idx"]]
        self.assertEqual(filled, ["≥ 0.20"])  # (102 − 100) / ATR 10
        rule = next(r for r in res["rules"] if r["rule"] == "Swept level = equal")
        self.assertEqual((rule["tune"]["avg"], rule["holds"]), (2.0, True))

    def test_ifvg_one_minute_filter_keeps_only_the_windows_and_their_lead_in(self):
        from ictscan.backtests import near_ifvg_window
        dec = 1797292800  # 2026-12-15 00:00 UTC (New York = UTC−5)
        self.assertTrue(near_ifvg_window(dec + 10 * 3600 + 30 * 60))       # 05:30 NY: 3 h before the 08:30 window
        self.assertFalse(near_ifvg_window(dec + 10 * 3600 + 29 * 60))      # 05:29 NY
        self.assertFalse(near_ifvg_window(dec + 17 * 3600))                # 12:00 NY: window over
        self.assertTrue(near_ifvg_window(dec + 22 * 3600))                 # 17:00 NY: 3 h before the Asian window
        self.assertFalse(near_ifvg_window(dec + 21 * 3600 + 59 * 60))      # 16:59 NY
        self.assertTrue(near_ifvg_window(1783987200 + 12 * 3600))          # 14 Jul 2026 08:00 EDT (UTC−4)

    def test_multi_timeframe_job_loads_each_timeframe_with_warm_up(self):
        from ictscan.accounts import Accounts
        from ictscan.backtests import Backtests, find_engine, validate
        if not find_engine():
            self.skipTest("nova-bt not built (cargo build --release in scanner/backtester)")
        with self.assertRaises(ValueError):
            validate({"strategy": "m4h", "symbols": ["EURUSD"], "params": {"entry": "E1", "target": "candle_end"}})
        blank = validate({"strategy": "pbtheory", "symbols": ["NAS100"], "params": {"window_h1": None, "window_h4": ""}})
        self.assertEqual((blank["params"]["window_h1"], blank["params"]["window_h4"]), (24, 48))
        with self.assertRaises(ValueError):
            validate({"strategy": "pbtheory", "symbols": ["NAS100"], "params": {"window_h1": "abc"}})
        start, day = 1767225600, 86400
        calls = []

        def history(sym, tf, a, b):
            calls.append((sym, tf, (start - a) // day))
            sec = {"d1": day, "h4": 14400, "m30": 1800}[tf]
            rows = [(a + i * sec, 1.1, 1.101, 1.099, 1.1, 1.0) for i in range(40)]
            return iter([rows[:25], rows[25:]])
        with tempfile.TemporaryDirectory() as d:
            acc = Accounts(Path(d) / "p.db")
            bid = Backtests(acc, mock.Mock(history_batches=history)).submit(1, {"strategy": "m4h", "symbols": ["EURUSD"], "tf": "h1",
                                                                        "start": "2026-01-01", "end": "2026-01-02", "mc_runs": 0})
            for _ in range(100):
                job = acc.backtest(bid)
                if job["status"] in ("done", "error"):
                    break
                time.sleep(0.05)
            self.assertEqual(job["status"], "done", job["message"])
            self.assertEqual(calls, [("EURUSD", "d1", 400), ("EURUSD", "h4", 120), ("EURUSD", "m30", 0)])
            self.assertEqual((job["settings"]["tf"], job["result"]["bars"], job["summary"]["trades"]), ("m30", 120, 0))

    def test_trade_screenshot_request_draws_the_evidence_in_two_panels(self):
        from ictscan.shots import Shots, find_shot
        t0 = 1797341400  # Tue 15 Dec 2026 08:30 NY
        ev = {"window": "ny", "ws": t0, "we": t0 + 12600, "bias_t": t0 - 86400, "stop": "leg", "target": "liquidity",
              "liq_t": t0 - 7200, "zone": {"tf": "h1", "lo": 100.0, "hi": 102.0, "formed": t0 - 18000, "tap_t": t0 - 3600},
              "sweep": {"kind": "previous day", "side": "low", "level": 99.0, "t": t0 + 600},
              "leg": {"t0": t0 - 600, "p0": 104.0, "t1": t0 + 900, "p1": 98.5},
              "gap": {"tf_secs": 120, "lo": 100.5, "hi": 101.5, "t0": t0 + 360, "t1": t0 + 720},
              "inv": {"tf_secs": 120, "t0": t0 + 1080, "t1": t0 + 1200}}
        trade = {"symbol": "NAS100", "dir": "long", "t_entry": t0 + 1200, "t_exit": t0 + 4800, "entry": 101.8, "stop": 98.0,
                 "target": 108.0, "exit": 108.0, "r": 1.6, "outcome": "target", "ev": ev}
        seen = []

        def batches(sym, tf, a, b):
            seen.append(tf)
            sec = {"m1": 60, "m5": 300, "h1": 3600, "h4": 14400}[tf]
            hi = 100.8 if tf == "m5" else 101.0  # the 5m candles before the entry are lower than the full 1H candle
            s0 = a + (-a) % sec  # candles open on the clock, like real data
            return iter([[(s0 + k * sec, 100.0, hi, 99.0, 100.5, 1.0) for k in range((b - s0) // sec + 1)]])
        req = Shots(mock.Mock(history_batches=batches)).request({"result": {"tf": "m5", "trades": [trade]}}, 0)
        ctx, exe = req["panels"]
        self.assertEqual(seen, ["m1", "h1", "m5"])  # 2m gap → execution on 1m; 1H zone → 1H context; 5m → the entry candle
        labels = [o.get("label") for o in exe["overlays"]]
        self.assertIn("2m FVG → inversed", labels)
        self.assertIn("Swept: previous day low", labels)
        self.assertIn("TP 1H liquidity", labels)
        self.assertIn("1H bullish FVG · 2.0 pts (tapped)", labels)
        self.assertTrue(any(o["kind"] == "rect" and o["p0"] == 100.0 and o["p1"] == 102.0 for o in ctx["overlays"]))  # the 1H FVG
        # the context candle holding the entry shows only what had printed by then; later candles are faded
        k = next(j for j, b in enumerate(ctx["bars"]) if b[0] <= trade["t_entry"] < b[0] + 3600)
        self.assertEqual((ctx["bars"][k][2], ctx["fade_after"]), (100.8, ctx["bars"][k][0] + 3600))
        self.assertEqual(ctx["bars"][k + 1][2], 101.0)
        self.assertIn("+1.60R", req["header_right"])
        if find_shot():  # the Rust renderer turns it into a PNG
            png = Shots(mock.Mock(history_batches=batches)).png({"result": {"tf": "m5", "trades": [trade]}}, 0, "thumb")
            self.assertEqual(png[:8], b"\x89PNG\r\n\x1a\n")


class TerminalApiTests(unittest.TestCase):
    def test_login_flow_and_analysis(self):
        from ictscan.store import Store
        from ictscan.web import app as appmod
        from ictscan.web import platform as plat
        with tempfile.TemporaryDirectory() as d, mock.patch.object(appmod, "DASH_PASSWORD", "pw"), \
                mock.patch.object(plat, "DASH_PASSWORD", "pw"):
            store = Store(Path(d) / "t.db")
            app = appmod.create_app(store)
            self.assertEqual(asgi(app, "GET", "/api/v2/symbols")["status"], 401)
            page = asgi(app, "GET", "/swing", {"Accept": "text/html"})
            self.assertEqual((page["status"], page["headers"]["location"]), (307, "/app/#/login?next=/swing"))
            bad = asgi(app, "POST", "/api/v2/auth/login", {"content-type": "application/json"},
                       json.dumps({"login": "admin", "password": "nope"}).encode())
            self.assertEqual(bad["status"], 401)
            ok = asgi(app, "POST", "/api/v2/auth/login", {"content-type": "application/json"},
                      json.dumps({"login": "admin", "password": "pw"}).encode())
            self.assertEqual(ok["status"], 200)
            cookie = ok["headers"]["set-cookie"].split(";")[0]
            self.assertIn("httponly", ok["headers"]["set-cookie"].lower())
            syms = json.loads(asgi(app, "GET", "/api/v2/symbols", {"cookie": cookie})["body"])["symbols"]
            eu = next(s for s in syms if s["symbol"] == "EURUSD")
            self.assertEqual((eu["spec"]["lot_units"], eu["spec"]["quote"], eu["spec_source"]), (100000, "USD", "estimate"))
            a = json.loads(asgi(app, "GET", "/api/v2/analysis/EURUSD", {"cookie": cookie})["body"])
            self.assertEqual((a["checklist"], a["score"]), ([], None))  # no Open API here: the live IFVG engine is off
            old = asgi(app, "GET", "/swing", {"cookie": cookie, "Accept": "text/html"})
            self.assertEqual((old["status"], old["headers"]["location"]), (307, "/app/"))  # old pages lead to the terminal
            members = asgi(app, "POST", "/api/v2/admin/users", {"cookie": cookie, "content-type": "application/json"},
                           json.dumps({"login": "friend", "password": "longenough"}).encode())
            self.assertEqual(members["status"], 200)
            ai = asgi(app, "POST", "/api/v2/ai/review", {"cookie": cookie, "content-type": "application/json"},
                      json.dumps({"symbol": "EURUSD", "tf": "h1"}).encode())
            self.assertEqual(ai["status"], 503)  # no provider configured yet
            board = json.loads(asgi(app, "GET", "/api/v2/scanner", {"cookie": cookie})["body"])["rows"]
            self.assertEqual(board, [])
            v = asgi(app, "POST", "/api/v2/votes/EURUSD", {"cookie": cookie, "content-type": "application/json"},
                     json.dumps({"vote": "take"}).encode())
            self.assertEqual(json.loads(v["body"]), {"take": 1, "skip": 0, "mine": "take"})

    def test_backtests_can_be_deleted_in_bulk_but_members_only_delete_their_own(self):
        from ictscan.accounts import Accounts
        from ictscan.store import Store
        from ictscan.web import app as appmod
        from ictscan.web import platform as plat
        with tempfile.TemporaryDirectory() as d, mock.patch.object(appmod, "DASH_PASSWORD", "pw"), \
                mock.patch.object(plat, "DASH_PASSWORD", "pw"):
            app = appmod.create_app(Store(Path(d) / "t.db"))
            js = {"content-type": "application/json"}
            login = lambda u, p: asgi(app, "POST", "/api/v2/auth/login", js, json.dumps({"login": u, "password": p}).encode())[  # noqa: E731
                "headers"]["set-cookie"].split(";")[0]
            admin = login("admin", "pw")
            asgi(app, "POST", "/api/v2/admin/users", {"cookie": admin, **js}, json.dumps({"login": "friend", "password": "longenough"}).encode())
            friend = login("friend", "longenough")
            acc = Accounts(Path(d) / "platform.db")
            ids = {u["login"]: u["id"] for u in acc.list()}
            for bid, who in (("a1", "admin"), ("a2", "admin"), ("a3", "admin"), ("f1", "friend"), ("f2", "friend")):
                acc.save_backtest(bid, ids[who], bid, {"strategy": "ifvg", "symbols": ["NAS100"]})
            post = lambda c, body: json.loads(asgi(app, "POST", "/api/v2/backtests/delete", {"cookie": c, **js},  # noqa: E731
                                                   json.dumps(body).encode())["body"])
            self.assertEqual(post(friend, {"ids": ["a1", "f1"]}), {"deleted": 1})  # someone else's backtest is left alone
            self.assertEqual(post(friend, {"all": True}), {"deleted": 1})
            self.assertEqual(acc.backtest_ids(), {"a1", "a2", "a3"})
            self.assertEqual(post(admin, {"ids": ["a1"]}), {"deleted": 1})
            self.assertEqual(post(admin, {"all": True}), {"deleted": 2})
            self.assertEqual(acc.backtest_ids(), set())

    def test_deleting_a_running_backtest_stops_it(self):
        from ictscan.accounts import Accounts
        from ictscan import backtests
        started, release = threading.Event(), threading.Event()
        rows = [(1767225600 + i * 3600, 1.1, 1.2, 1.0, 1.1, 1.0) for i in range(10)]

        def batches(*a):
            for _ in range(50):
                started.set()
                release.wait(5)
                yield rows
        procs = []

        class Proc:
            returncode = 0

            def __init__(self, *a, **k):
                self.stdin = mock.Mock()
                procs.append(self)

            def kill(self):
                self.killed = True

            def communicate(self, timeout=None):
                return b"{}", b""
        with tempfile.TemporaryDirectory() as d, mock.patch.object(backtests, "find_engine", return_value="nova-bt"), \
                mock.patch.object(backtests.subprocess, "Popen", Proc):
            acc = Accounts(Path(d) / "p.db")
            bt = backtests.Backtests(acc, mock.Mock(history_batches=batches))
            bid = bt.submit(1, {"symbols": ["EURUSD"], "tf": "h1", "start": "2026-01-01", "end": "2026-01-02", "mc_runs": 0})
            queued = bt.submit(1, {"symbols": ["EURUSD"], "tf": "h1", "start": "2026-01-01", "end": "2026-01-02", "mc_runs": 0})
            self.assertTrue(started.wait(5))
            for b in (bid, queued):
                bt.cancel(b)
                acc.delete_backtest(b)
            release.set()
            for _ in range(100):
                if not bt.cancelled and bt.q.empty():
                    break
                time.sleep(0.05)
            self.assertEqual(len(procs), 1)  # the queued one never started
            self.assertTrue(getattr(procs[0], "killed", False))  # the running one was stopped
            self.assertEqual(acc.backtest_ids(), set())

    def test_quote_stream_pushes_new_ticks_and_stops_on_disconnect(self):
        from types import SimpleNamespace
        from ictscan.store import Store
        from ictscan.web import app as appmod
        ticks = iter(range(10**6))

        class Client:  # pushes: every read of the quote is followed by the next tick
            cb = None

            def watch(self, sym, cb):
                Client.cb = cb
                return lambda: setattr(Client, "cb", None)

            def quote(self, sym):
                k = next(ticks)
                if Client.cb:
                    threading.Timer(0.01, Client.cb).start()  # from another thread, like the Open API reader
                return {"bid": 100.0 + k, "ask": 100.5 + k, "t": f"2026-12-20T21:00:{k % 60:02d}.{k:06d}+00:00",
                        "m1": {"time": 1797800400, "open": 100.0, "high": 100.0 + k, "low": 99.0, "close": 100.0 + k}}

        from ictscan.web import platform as plat
        with tempfile.TemporaryDirectory() as d, mock.patch.object(appmod, "DASH_PASSWORD", ""), mock.patch.object(plat, "DASH_PASSWORD", ""):
            app = appmod.create_app(Store(Path(d) / "t.db"), SimpleNamespace(client=Client()))
            out = {"status": None, "headers": {}, "body": b""}
            enough = asyncio.Event()
            scope = {"type": "http", "asgi": {"version": "3.0"}, "http_version": "1.1", "method": "GET", "scheme": "http",
                     "path": "/api/v2/stream/EURUSD", "raw_path": b"/api/v2/stream/EURUSD", "query_string": b"", "root_path": "",
                     "server": ("127.0.0.1", 8765), "client": ("127.0.0.1", 5000), "headers": []}
            first = [True]

            async def receive():
                if first[0]:
                    first[0] = False
                    return {"type": "http.request", "body": b"", "more_body": False}
                await enough.wait()
                return {"type": "http.disconnect"}

            async def send(m):
                if m["type"] == "http.response.start":
                    out["status"] = m["status"]
                    out["headers"] = {k.decode().lower(): v.decode() for k, v in m["headers"]}
                elif m["type"] == "http.response.body":
                    out["body"] += m.get("body", b"")
                    if out["body"].count(b"data: ") >= 3:
                        enough.set()

            t0 = time.monotonic()
            asyncio.run(asyncio.wait_for(app(scope, receive, send), 10))  # returns only if the disconnect ends the stream
            self.assertLess(time.monotonic() - t0, 0.5)  # pushed on each tick (the fallback poll would need ≥ 3 s)
            self.assertIsNone(Client.cb)  # unwatched when the stream ended
            self.assertEqual(out["status"], 200)
            self.assertTrue(out["headers"]["content-type"].startswith("text/event-stream"))
            events = [json.loads(x[6:]) for x in out["body"].decode().split("\n\n") if x.startswith("data: ")]
            self.assertGreaterEqual(len(events), 3)
            self.assertEqual((events[0]["bid"], events[1]["bid"]), (100.0, 101.0))
            self.assertEqual(events[1]["m1"]["high"], 101.0)
            self.assertEqual(asgi(app, "GET", "/api/v2/stream/NOPE")["status"], 404)


if __name__ == "__main__":
    unittest.main()
