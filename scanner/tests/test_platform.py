import json
import tempfile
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


class TerminalApiTests(unittest.TestCase):
    def test_login_flow_and_analysis(self):
        from ictscan.store import Store
        from ictscan.web import app as appmod
        from ictscan.web import platform as plat
        with tempfile.TemporaryDirectory() as d, mock.patch.object(appmod, "DASH_PASSWORD", "pw"), \
                mock.patch.object(plat, "DASH_PASSWORD", "pw"):
            store = Store(Path(d) / "t.db")
            store.set_meta("pds_board", {"t": "2026-12-18T10:00:00+00:00", "rows": [
                {"symbol": "EURUSD", "d1": "bearish", "h4": "bearish", "pdh": 1.1, "pdl": 1.09,
                 "sides": {"high": {"state": "swept", "level": 1.1, "extreme": 1.102}}}]})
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
            self.assertEqual({i["id"]: i["status"] for i in a["checklist"]}, {"trend": "pass", "liquidity": "pass"})
            self.assertEqual((a["score"], a["bias"]), (100, "bearish"))
            self.assertEqual(asgi(app, "GET", "/swing", {"cookie": cookie, "Accept": "text/html"})["status"], 200)
            members = asgi(app, "POST", "/api/v2/admin/users", {"cookie": cookie, "content-type": "application/json"},
                           json.dumps({"login": "friend", "password": "longenough"}).encode())
            self.assertEqual(members["status"], 200)
            ai = asgi(app, "POST", "/api/v2/ai/review", {"cookie": cookie, "content-type": "application/json"},
                      json.dumps({"symbol": "EURUSD", "tf": "h1"}).encode())
            self.assertEqual(ai["status"], 503)  # no provider configured yet
            board = json.loads(asgi(app, "GET", "/api/v2/scanner", {"cookie": cookie})["body"])["rows"]
            self.assertEqual(next(r for r in board if r["symbol"] == "EURUSD")["score"], 100)
            v = asgi(app, "POST", "/api/v2/votes/EURUSD", {"cookie": cookie, "content-type": "application/json"},
                     json.dumps({"vote": "take"}).encode())
            self.assertEqual(json.loads(v["body"]), {"take": 1, "skip": 0, "mine": "take"})


if __name__ == "__main__":
    unittest.main()
