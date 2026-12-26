import json
import sqlite3
import tempfile
import unittest
from contextlib import closing
from datetime import datetime
from pathlib import Path
from types import SimpleNamespace
from unittest import mock
from zoneinfo import ZoneInfo

from ictscan.mcp import MCPUnavailable
from ictscan.openapi import OpenAPIClient
from ictscan.trading import (CLOSE_POSITION, LIMIT, MARKET, NEW_ORDER, STOP, OrderUnknown, TradeDesk, TradeError, TradingClient,
                             trading_day, ticks)

NY = ZoneInfo("America/New_York")


class FakeClient:
    """Stands in for TradingClient: a demo USD account with NAS100 (USD), GER40 (EUR) and EURUSD."""

    def __init__(self, live=False, balance=10000.0):
        self.creds = SimpleNamespace(access_token="tok", app_ready=True, pinned="", account_login="", reload=lambda: None)
        self.info = {"account": "5550001", "live": live, "broker": "Pepperstone"}
        self.symbols = {"NAS100": 1, "GER40": 2, "EURUSD": 3}
        self.names = {v: k for k, v in self.symbols.items()}
        self.prices = {"NAS100": (20000.0, 20001.0), "GER40": (18000.0, 18002.0), "EURUSD": (1.0999, 1.1001)}
        self.balance, self.positions, self.orders, self.pnl = balance, [], [], {}
        self.sent, self.closed, self.cancelled = [], [], []
        self.on_event = None

    def request_reconnect(self):
        pass

    def ensure_connected(self):
        pass

    def detail(self, sym):
        return {"id": self.symbols[sym], "digits": 1 if sym != "EURUSD" else 5, "lot_units": 1.0 if sym != "EURUSD" else 100000.0,
                "min": 10, "max": 1_000_000, "step": 10, "quote": {"NAS100": "USD", "GER40": "EUR", "EURUSD": "USD"}[sym]}

    def price(self, sym):
        return self.prices[sym]

    def trader(self):
        return {"login": self.info["account"], "balance": self.balance, "currency": "USD", "leverage": 100, "live": self.info["live"],
                "broker": "Pepperstone"}

    def reconcile(self):
        return {"position": self.positions, "order": self.orders}

    def unrealised(self):
        return self.pnl

    def order(self, payload):
        self.sent.append(payload)
        return {"executionType": 2, "order": {"orderId": 900 + len(self.sent)}, "position": {"positionId": 700 + len(self.sent)}}

    def close_position(self, pid, volume):
        self.closed.append((pid, volume))
        return {"executionType": 3}

    def cancel_order(self, oid):
        self.cancelled.append(oid)
        return {"executionType": 5}

    def authorised_accounts(self):
        return [{"login": "5550001", "live": False}]


def position(pid, sym_id=1, side=1, volume=200):
    return {"positionId": pid, "tradeData": {"symbolId": sym_id, "tradeSide": side, "volume": volume}, "price": 20000.0, "stopLoss": 19950.0}


class DeskTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.client = FakeClient()
        self.notes = []
        self.desk = TradeDesk(str(Path(self.tmp.name) / "p.db"), lambda title, sym=None: self.notes.append(title), client=self.client)
        self.desk.save_settings(1, {"account": "5550001"})
        self.desk.save_settings(1, {"enabled": True})

    def tearDown(self):
        self.tmp.cleanup()

    def test_market_order_is_sized_from_risk_with_relative_sl_tp_on_the_price_grid(self):
        res = self.desk.place(1, {"symbol": "NAS100", "side": "buy", "type": "market", "sl": 19951.0, "tp": 20101.03, "risk_pct": 1})
        p = self.client.sent[-1]
        # ask 20001 − SL 19951 = 50 points; 1 % of 10,000 = 100 USD → 2 units = 2.0 lots (volume 200)
        self.assertEqual((p["orderType"], p["tradeSide"], p["volume"]), (MARKET, 1, 200))
        self.assertEqual((p["relativeStopLoss"], p["relativeTakeProfit"]), (5_000_000, 10_000_000))  # 50.0 and 100.0 on a 0.1 grid
        self.assertNotIn("stopLoss", p)
        self.assertEqual((res["lots"], res["risk"], res["status"]), (2.0, 100.0, "accepted"))

    def test_pending_orders_pick_limit_or_stop_from_the_entry_side(self):
        self.desk.place(1, {"symbol": "NAS100", "side": "buy", "type": "pending", "entry": 19900, "sl": 19850, "tp": 20100})
        self.desk.place(1, {"symbol": "NAS100", "side": "sell", "type": "pending", "entry": 19900, "sl": 19950})
        a, b = self.client.sent
        self.assertEqual((a["orderType"], a["limitPrice"], a["stopLoss"], a["takeProfit"]), (LIMIT, 19900, 19850, 20100))
        self.assertEqual((b["orderType"], b["stopPrice"], b["stopLoss"]), (STOP, 19900, 19950))
        self.assertNotIn("takeProfit", b)

    def test_every_guard_refuses(self):
        cases = [
            ({"sl": None}, "stop loss"),
            ({"sl": 20050}, "below the entry"),
            ({"tp": 19000}, "above the entry"),
            ({"risk_pct": 4}, "above the cap"),
            ({"lots": 10, "risk_pct": None}, "above the cap"),  # 10 lots × 50 points = 500 USD > 3 % of 10,000
        ]
        for extra, msg in cases:
            req = {"symbol": "NAS100", "side": "buy", "type": "market", "sl": 19951, "tp": 20200, "risk_pct": 1, **extra}
            with self.assertRaisesRegex(TradeError, msg):
                self.desk.place(1, req)
        self.desk.save_settings(1, {"enabled": False})
        with self.assertRaisesRegex(TradeError, "switched off"):
            self.desk.place(1, {"symbol": "NAS100", "side": "buy", "sl": 19951})
        self.assertEqual(self.client.sent, [])

    def test_max_positions_and_duplicate_client_ids(self):
        r1 = self.desk.place(1, {"symbol": "NAS100", "side": "buy", "sl": 19951, "client_id": "abc"})
        r2 = self.desk.place(1, {"symbol": "NAS100", "side": "buy", "sl": 19951, "client_id": "abc"})
        self.assertEqual(len(self.client.sent), 1)
        self.assertTrue(r2["duplicate"])
        self.assertEqual(r2["lots"], r1["lots"])
        self.client.positions = [position(1), position(2), position(3)]
        self.desk._state = (0.0, None)
        with self.assertRaisesRegex(TradeError, "max 3"):
            self.desk.place(1, {"symbol": "NAS100", "side": "buy", "sl": 19951})

    def test_daily_loss_limit_halts_until_the_next_trading_day(self):
        self.assertFalse(self.desk.state()["day"]["halted"])  # start equity 10,000 recorded
        self.client.positions, self.client.pnl = [position(5)], {5: -650.0}  # −6.5 % ≥ the 6 % limit
        st = self.desk.state(max_age=0)
        self.assertTrue(st["day"]["halted"])
        self.assertEqual(st["day"]["pct"], -6.5)
        self.client.pnl = {5: 0.0}  # recovering does not lift the halt the same day
        self.assertTrue(self.desk.state(max_age=0)["day"]["halted"])
        with self.assertRaisesRegex(TradeError, "halted"):
            self.desk.place(1, {"symbol": "NAS100", "side": "buy", "sl": 19951})
        self.assertTrue(any("halted" in n for n in self.notes))

    def test_risk_in_a_foreign_quote_currency_is_converted(self):
        pv = self.desk.preview({"symbol": "GER40", "side": "sell", "sl": 18050.0, "risk_pct": 1})
        # bid 18000 → SL 18050 = 50 EUR per unit × 1.1 USD = 55 USD per unit; 100 USD → 1.8 units → volume 180
        self.assertEqual(pv["volume"], 180)
        self.assertAlmostEqual(pv["risk"], 99.0, places=6)
        del self.client.symbols["EURUSD"]
        with self.assertRaisesRegex(TradeError, "conversion"):
            self.desk.preview({"symbol": "GER40", "side": "sell", "sl": 18050.0})

    def test_live_accounts_are_blocked(self):
        self.client.info["live"] = True
        self.desk._state = (0.0, None)
        with self.assertRaisesRegex(TradeError, "Live accounts are blocked"):
            self.desk.place(1, {"symbol": "NAS100", "side": "buy", "sl": 19951})
        self.desk.save_settings(1, {"enabled": False})
        with self.assertRaisesRegex(TradeError, "Live accounts are blocked"):
            self.desk.save_settings(1, {"enabled": True})

    def test_kill_switch_turns_trading_off_and_flattens(self):
        self.client.positions = [position(5, volume=300)]
        self.client.orders = [{"orderId": 77, "orderType": LIMIT, "tradeData": {"symbolId": 1, "tradeSide": 1, "volume": 100},
                               "limitPrice": 19900.0}]
        self.desk._state = (0.0, None)
        res = self.desk.kill(1)
        self.assertEqual((self.client.cancelled, self.client.closed, res["errors"]), ([77], [(5, 300)], []))
        self.assertFalse(self.desk.settings()["enabled"])

    def test_signal_approval_places_the_trade_or_expires_when_price_ran(self):
        base = {"strategy": "ifvg", "symbol": "NAS100", "t_entry": 1, "expires_at": 2 ** 40, "target": 20200.0}
        self.desk.add_signal({**base, "id": "s1", "dir": "long", "entry": 19990.0, "stop": 19940.0})
        self.assertFalse(self.desk.add_signal({**base, "id": "s1", "dir": "long", "entry": 19990.0, "stop": 19940.0}))
        res = self.desk.approve(1, "s1")  # ask 20001 is 11 points (0.22R) above the entry: still fine
        self.assertEqual(self.client.sent[-1]["relativeStopLoss"], 6_100_000)  # stop kept at the signal's 19940
        self.assertEqual(res["status"], "accepted")
        self.desk.add_signal({**base, "id": "s2", "dir": "long", "entry": 19960.0, "stop": 19940.0})
        with self.assertRaisesRegex(TradeError, "0.5R"):
            self.desk.approve(1, "s2")  # 41 points above a 20-point risk
        self.assertEqual({s["id"]: s["status"] for s in self.desk.signals()}, {"s1": "approved", "s2": "expired"})

    def test_fills_and_closes_from_the_broker_are_logged_and_notified(self):
        self.desk._on_event(2126, {"executionType": 3, "order": {"orderId": 1, "tradeData": {"symbolId": 1, "tradeSide": 1}},
                                   "deal": {"executionPrice": 20001.0, "closePositionDetail": {"grossProfit": -5012, "swap": 0,
                                                                                               "commission": -100, "moneyDigits": 2}}})
        self.assertIn("NAS100 buy filled @ 20001.0 · closed -51.12", self.notes)
        self.assertEqual(self.desk.entries(1)[0]["status"], "filled")

    def test_the_journal_follows_a_signal_trade_from_fill_to_close(self):
        ev = {"grade": "A+", "zone": {"tf": "h4", "lo": 19900.0, "hi": 19950.0, "formed": 1, "tap_t": 2}}
        self.desk.add_signal({"strategy": "ifvg", "symbol": "NAS100", "t_entry": 1, "expires_at": 2 ** 40, "id": "s1", "dir": "long",
                              "entry": 19990.0, "stop": 19940.0, "target": 20200.0, "data": ev})
        self.desk.approve(1, "s1")  # → position 701
        fill = {"executionType": 3, "order": {"orderId": 901, "tradeData": {"symbolId": 1, "tradeSide": 1}},
                "position": {"positionId": 701}, "deal": {"executionPrice": 20002.0}}
        self.desk._on_event(2126, fill)
        self.client.positions = [{**position(701), "price": 20002.0, "stopLoss": 19940.0, "takeProfit": 20200.0}]
        self.client.pnl = {701: 12.5}
        t = self.desk.trades()[0]
        self.assertEqual((t["id"], t["status"], t["source"], t["entry"], t["sl"], t["tp"], t["pnl"]), (701, "open", "signal", 20002.0, 19940.0, 20200.0, 12.5))
        self.assertEqual((t["ev"]["grade"], t["signal"]["entry"]), ("A+", 19990.0))
        self.assertAlmostEqual(t["r"], round((20000.0 - 20002.0) / (20002.0 - 19940.0), 2))  # bid vs fill over the planned stop
        self.client.positions, self.desk._state = [], (0.0, None)
        part = {"executionPrice": 20100.0, "closePositionDetail": {"grossProfit": 9800, "moneyDigits": 2}}
        self.desk._on_event(2126, {**fill, "deal": part})  # a partial close, then the rest at the target
        self.desk._on_event(2126, {**fill, "deal": {"executionPrice": 20199.0, "closePositionDetail": {"grossProfit": 29600, "moneyDigits": 2}}})
        t = self.desk.trade(701)
        self.assertEqual((t["status"], t["exit"], t["pnl"], t["outcome"]), ("closed", 20199.0, 394.0, "target"))
        self.assertAlmostEqual(t["r"], round((20199.0 - 20002.0) / (20002.0 - 19940.0), 2))
        self.assertIsNotNone(t["closed"])

    def test_a_lost_answer_is_never_reported_as_failed(self):
        def lost(payload):
            self.client.sent.append(payload)
            if "#found" in payload["comment"]:  # the order did reach the account
                self.client.positions = [{**position(9), "tradeData": {**position(9)["tradeData"], "comment": payload["comment"]}}]
            raise MCPUnavailable("no response")
        self.client.order = lost
        res = self.desk.place(1, {"symbol": "NAS100", "side": "buy", "sl": 19951, "client_id": "found"})
        self.assertEqual((res["status"], res["position_id"]), ("confirmed", 9))
        self.client.positions = []
        with self.assertRaises(OrderUnknown):
            self.desk.place(1, {"symbol": "NAS100", "side": "buy", "sl": 19951, "client_id": "gone"})
        again = self.desk.place(1, {"symbol": "NAS100", "side": "buy", "sl": 19951, "client_id": "gone"})
        self.assertEqual((again["status"], again["duplicate"], len(self.client.sent)), ("unknown", True, 2))  # not resent

    def test_a_refused_order_may_be_retried_with_the_same_client_id(self):
        self.client.order = mock.Mock(side_effect=[TradeError("Order refused: NOT_ENOUGH_MONEY"),
                                                   {"executionType": 2, "order": {"orderId": 5}}])
        with self.assertRaisesRegex(TradeError, "NOT_ENOUGH_MONEY"):
            self.desk.place(1, {"symbol": "NAS100", "side": "buy", "sl": 19951, "client_id": "x1"})
        self.assertEqual(self.desk.place(1, {"symbol": "NAS100", "side": "buy", "sl": 19951, "client_id": "x1"})["status"], "accepted")


class TradingApiTests(unittest.TestCase):
    def app(self, password_set=True, session=True):
        from fastapi import APIRouter, FastAPI
        from ictscan.web.trading_api import add_trading_routes
        admin = {"id": 1, "role": "admin"}
        self.desk = mock.Mock()
        self.desk.kill.return_value = {"errors": []}
        r = APIRouter(prefix="/api/v2")
        add_trading_routes(r, lambda req, admin_only=False, **k: admin, self.desk, session_user=lambda req: admin if session else None,
                           password_set=password_set)
        app = FastAPI()
        app.include_router(r)
        return app

    def test_posts_need_the_terminal_header_a_same_host_origin_a_session_and_a_password(self):
        from test_smt import asgi
        ok = {"x-requested-with": "nova", "host": "scanner.example", "origin": "https://scanner.example"}
        self.assertEqual(asgi(self.app(), "POST", "/api/v2/trade/kill", {"host": "scanner.example"})["status"], 403)  # plain form post
        self.assertEqual(asgi(self.app(), "POST", "/api/v2/trade/kill", {**ok, "origin": "https://evil.example"})["status"], 403)
        self.assertEqual(asgi(self.app(session=False), "POST", "/api/v2/trade/kill", ok)["status"], 403)  # Basic auth only
        self.assertEqual(asgi(self.app(password_set=False), "POST", "/api/v2/trade/kill", ok)["status"], 403)
        self.desk.kill.assert_not_called()
        self.assertEqual(asgi(self.app(), "POST", "/api/v2/trade/kill", ok)["status"], 200)
        self.desk.kill.assert_called_once()


class HelperTests(unittest.TestCase):
    def test_trade_advice_sends_the_trade_its_setup_and_the_question_and_parses_the_reply(self):
        from ictscan import trade_review
        t0 = 1797800000
        rows = [(t0 + 60 * i, 100.0 + i, 101.0 + i, 99.0 + i, 100.5 + i, 1) for i in range(30)]
        charts = SimpleNamespace(history_batches=lambda s, tf, a, b: iter([rows]),
                                 bars=lambda s, tf, n: [{"t": r[0], "o": r[1], "h": r[2], "l": r[3], "c": r[4]} for r in rows[-n:]])
        t = {"symbol": "NAS100", "dir": "long", "lots": 1.0, "status": "open", "source": "signal", "opened": t0, "entry": 110.0, "sl": 105.0,
             "tp": 125.0, "price": 112.0, "r": 0.4, "pnl": 20.0, "closed": None, "plan": {"sl": 105.0},
             "ev": {"grade": "A+", "window": "ny", "ws": t0, "we": t0 + 12600, "zone": {"tf": "h4", "lo": 100.0, "hi": 104.0, "formed": t0 - 86400, "tap_t": t0 - 600},
                    "sweep": {"kind": "Asian session", "side": "low", "level": 99.5, "t": t0 - 300}, "leg": {"t0": t0 - 900, "p0": 108, "t1": t0 - 300, "p1": 99},
                    "gap": {"tf_secs": 180, "lo": 106.0, "hi": 107.0}, "rule": "reaction", "zone_hold": True, "inv": {"t1": t0},
                    "bias": {"o": 90.0, "c": 99.0, "h": 100.0, "l": 89.0, "prev_c": 95.0, "body": 0.82},
                    "stop_rule": {"leg": 98.9, "floored": True, "min_atr": 2.0, "rr": 3.0, "min_rr": 2.0}}}
        reply = '{"action": "protect", "summary": "Held the zone.", "points": ["a", "b"], "stop": "110", "answer": "yes"}'
        with mock.patch("ictscan.ai.complete", return_value=reply) as c:
            out = trade_review.advice(charts, t, "break-even?")
        msg, system = c.call_args[0][0][0]["content"], c.call_args[1]["system"]
        self.assertIs(system, trade_review.ADVISOR)
        for part in ("NAS100 long", "grade A+", "H4 bullish FVG 100.0–104.0", "Asian session low 99.5", "best +4.00R",
                     "met: 1 · Bias: daily close 99.0 above the prior close 95.0 (body 82%", "met: 4 · Zone held: no 5m close below 100.0",
                     "met: 7 · Stop 105.0: beyond the leg's low (98.9 incl. spread), widened to 2× the 5m ATR",
                     "met: 8 · Target 125.0: nearest untaken 1H liquidity, 3.0R (minimum 2R)",
                     "Trader's question: break-even?"):
            self.assertIn(part, msg)
        self.assertEqual((out["action"], out["stop"], out["points"]), ("protect", 110.0, ["a", "b"]))
        self.assertEqual(trade_review.parse("not json")["action"], "hold")
        # a ticket trade without a take-profit still gets a chart
        from ictscan.shots import Shots
        rows_l = [list(r) for r in rows]
        shots = Shots(SimpleNamespace(history_batches=lambda s, tf, a, b: iter([[r for r in rows_l if a <= r[0] <= b]])))
        bare = {**t, "tp": None, "plan": {"sl": 105.0, "tp": None}, "ev": None}
        req = shots.request({"result": {"trades": [trade_review.as_shot_trade(bare)], "tf": "m5"}}, 0)
        self.assertFalse(any((o.get("label") or "").startswith("TP") for p in req["panels"] for o in p["overlays"]))
    def test_trading_day_starts_at_17_new_york(self):
        def at(*a):
            return int(datetime(*a, tzinfo=NY).timestamp())
        self.assertEqual(trading_day(at(2026, 12, 21, 16, 59)), at(2026, 12, 20, 17, 0))
        self.assertEqual(trading_day(at(2026, 12, 21, 17, 0)), at(2026, 12, 21, 17, 0))

    def test_relative_distances_sit_on_the_symbols_price_grid(self):
        self.assertEqual(ticks(50.04, 1), 5_000_000)
        self.assertEqual(ticks(0.001234, 5), 123)

    def test_only_the_trading_connection_may_send_orders(self):
        self.assertIn(NEW_ORDER, TradingClient.allowed)
        self.assertIn(CLOSE_POSITION, TradingClient.allowed)
        self.assertNotIn(NEW_ORDER, OpenAPIClient.allowed)
        self.assertNotIn(CLOSE_POSITION, OpenAPIClient.allowed)


WS = 1797427800  # the NY window of 16 Dec 2026 (08:30 → 12:00 New York)


def scan_result(now, tap_t=None, sweep=False, trades=(), ready=False):
    side = {"bias": True, "bias_t": now - 86400, "tap": {"tf": "h4", "lo": 100.0, "hi": 110.0, "t": tap_t, "formed": 0} if tap_t else None,
            "sweep": {"kind": "Asian session", "side": "low", "level": 95.0, "t": now - 60} if sweep else None,
            "ready": {"grade": "A+", "zone": {"tf": "h4", "lo": 100.0, "hi": 110.0, "formed": 7, "tap_t": now - 600},
                      "leg": {"t0": now - 1800, "p0": 118.0, "t1": now - 300, "p1": 104.0},
                      "sweep": {"kind": "Asian session", "side": "low", "level": 106.0}} if ready else None}
    side["setup"] = {**side["ready"], "held": True} if ready else None
    return {"status": {"window": {"name": "ny", "ws": WS, "we": WS + 12600, "active": True},
                       "levels": {"high": {"price": 120.0, "kind": "previous day"}, "low": {"price": 95.0, "kind": "Asian session"}},
                       "long": side, "short": {"bias": False, "bias_t": 0, "tap": None, "sweep": None}},
            "trades": list(trades)}


class FakeEngine:
    def __init__(self):
        self.results, self.calls = {}, []

    def call(self, obj):
        self.calls.append(obj)
        if obj["op"] == "scan":
            return {"op": "scan", "ms": 1.0, "markets": {s: self.results[s] for s in obj["symbols"] if s in self.results}}
        return {"op": "ok"}


class LiveIFVGTests(unittest.TestCase):
    def setUp(self):
        from ictscan.ifvg_live import LiveIFVG
        self.tmp = tempfile.TemporaryDirectory()
        self.events = []
        self.desk = mock.Mock()
        self.desk.settings.return_value = {"signals": "auto"}
        self.desk.add_signal.return_value = True
        self.live = LiveIFVG(str(Path(self.tmp.name) / "p.db"), mock.Mock(), mock.Mock(), self.desk, self.events.append,
                             markets=["NAS100", "EURUSD"], engine_path="nova-bt")
        self.live.engine = FakeEngine()

    def tearDown(self):
        self.tmp.cleanup()

    def scan(self, sym, res, now):
        self.live.engine.results[sym] = res
        self.live._scan([sym], now)

    def test_only_the_a_plus_setup_ready_and_the_entry_alert(self):
        now = 1797431100
        self.scan("NAS100", scan_result(now, tap_t=now - 7200), now)  # after a restart: today's bias + tap are not re-alerted
        self.assertEqual(self.events, [])
        self.scan("NAS100", scan_result(now + 60, tap_t=now - 7200, sweep=True), now + 60)  # a sweep alone: recorded silently
        self.scan("NAS100", scan_result(now + 120, tap_t=now - 7200, sweep=True, ready=True), now + 120)
        self.scan("NAS100", scan_result(now + 120, tap_t=now - 7200, sweep=True, ready=True), now + 180)  # nothing new
        self.assertEqual([e["stage"] for e in self.events], ["ready"])
        self.assertIn("NAS100 · A+ long setup ready — wait for the IFVG", self.events[0]["title"])
        self.assertIn("H4 bullish FVG 100–110 first touched", self.events[0]["body"])
        self.assertEqual([e["stage"] for e in self.live.events()], ["ready"])  # quiet ones stay out of the feed
        setups = self.live.setups()
        self.assertEqual([(x["kind"], x["symbol"], x["side"], x["grade"]) for x in setups], [("ready", "NAS100", "long", "A+")])
        self.scan("NAS100", scan_result(now + 240, tap_t=now - 7200, sweep=True), now + 240)  # invalidated (e.g. the zone broke)
        self.assertEqual(self.live.setups(), [])
        tr = {"dir": "long", "t_entry": now + 240, "entry": 105.0, "stop": 100.0, "target": 115.0, "outcome": "open", "r": 0, "exit": 105.0,
              "t_exit": 0, "ev": {}}
        self.live.state.clear()
        self.scan("EURUSD", scan_result(now + 240, trades=[tr], ready=True), now + 270)  # taken: no "ready" for it any more
        self.assertNotIn("ready", [e["stage"] for e in self.events if e["symbol"] == "EURUSD"])
        done = {**tr, "outcome": "stop", "t_exit": now + 600, "r": -1.0, "exit": 100.0}
        self.scan("EURUSD", scan_result(now + 700, trades=[done], ready=True), now + 700)  # one loss: the engine may trade it again
        self.assertEqual(next(b["stage"] for b in self.live.board() if b["symbol"] == "EURUSD"), "ready")
        won = {**tr, "outcome": "target", "t_exit": now + 600, "r": 2.0, "exit": 115.0}
        self.scan("EURUSD", scan_result(now + 700, trades=[won], ready=True), now + 760)  # a win ends the day: not "ready" again
        self.assertEqual(next(b["stage"] for b in self.live.board() if b["symbol"] == "EURUSD"), "bias")

    def test_an_entry_alerts_and_goes_to_the_desk_in_auto_mode_and_exits_follow(self):
        now = 1797431100
        tr = {"dir": "long", "t_entry": now, "entry": 105.0, "stop": 100.0, "target": 115.0, "outcome": "open", "r": 0, "exit": 105.0,
              "t_exit": 0, "ev": {}}
        self.scan("EURUSD", scan_result(now, trades=[tr]), now + 30)
        self.assertEqual([e["stage"] for e in self.events], ["entry"])  # an entry alerts even on a first scan
        sig = self.desk.add_signal.call_args.args[0]
        self.assertEqual((sig["id"], sig["stop"], sig["target"]), (f"ifvg:EURUSD:long:{now}", 100.0, 115.0))
        self.assertEqual(self.live.executor.get_nowait(), sig["id"])
        self.scan("EURUSD", scan_result(now, trades=[{**tr, "outcome": "target", "t_exit": now + 600, "r": 1.9, "exit": 115.0}]), now + 660)
        self.assertEqual([e["stage"] for e in self.events], ["entry"])  # the engine's exit is recorded silently
        old = {**tr, "t_entry": now - 3600}  # an entry the engine only finds late is not traded
        self.scan("EURUSD", scan_result(now, trades=[old]), now + 30)
        self.assertEqual(self.desk.add_signal.call_count, 1)

    def test_old_stage_alerts_and_other_rules_entries_leave_the_feed(self):
        from ictscan.ifvg_live import LiveIFVG
        rows = [("sweep", {}), ("tap", {}), ("entry", {"ev": {}}), ("entry", {"ev": {"rule": "reaction"}}), ("entry", {"ev": {"rule": "playbook"}}),
                ("ready", {})]
        with closing(sqlite3.connect(self.live.db_path)) as c, c:
            for k, (stage, data) in enumerate(rows):
                c.execute("INSERT INTO ifvg_events (t, symbol, stage, side, key, title, body, data, quiet) VALUES ('t','NAS100',?,'long',?,'x','y',?,0)",
                          (stage, f"k{k}", json.dumps(data)))
        live = LiveIFVG(self.live.db_path, mock.Mock(), mock.Mock(), markets=["NAS100"], engine_path="nova-bt")
        self.assertEqual(sorted(e["stage"] for e in live.events()), ["entry", "ready"])

    def test_signals_off_still_alerts_but_sends_nothing_to_the_desk(self):
        self.desk.settings.return_value = {"signals": "off"}
        now = 1797431100
        tr = {"dir": "short", "t_entry": now, "entry": 105.0, "stop": 110.0, "target": 95.0, "outcome": "open", "r": 0, "exit": 0, "t_exit": 0}
        self.scan("NAS100", scan_result(now, trades=[tr]), now + 30)
        self.assertEqual(len(self.events), 1)
        self.desk.add_signal.assert_not_called()

    def test_setup_card_and_board_reaction_rule(self):
        from ictscan import ifvg_live
        now = 1797431100
        ev = {"rule": "reaction", "grade": "A+", "zone": {"tf": "h4", "lo": 100.0, "hi": 110.0, "formed": 7, "tap_t": now - 600, "size_atr": 1.3},
              "leg": {"t0": now - 1800, "p0": 118.0, "t1": now - 300, "p1": 104.0}, "sweep": {"kind": "Asian session", "side": "low", "level": 106.0},
              "gap": {"tf_secs": 180, "lo": 104.5, "hi": 104.9}}
        tr = {"dir": "long", "t_entry": now, "entry": 105.0, "stop": 100.0, "target": 115.0, "outcome": "open", "r": 0, "exit": 0, "t_exit": 0, "ev": ev}
        self.scan("NAS100", scan_result(now, tap_t=now - 7200, sweep=True, trades=[tr]), now + 30)
        self.scan("EURUSD", scan_result(now, tap_t=now - 60, ready=True), now + 30)
        with mock.patch.dict(ifvg_live.PARAMS, {"entry_rule": "reaction", "zone_min_atr": 1.0, "min_stop_atr": 2.0, "min_rr": 2.0}):
            a = self.live.analysis("NAS100")  # the trade runs: all eight rules met
            b = self.live.analysis("EURUSD")  # ready: 1–5 met, waiting for the IFVG; 7–8 are set at the entry
        self.assertEqual(([i["status"] for i in a["checklist"]], a["bias"], a["score"], a["stage"]), (["pass"] * 8, "bullish", 100, "trade running"))
        self.assertEqual(a["checklist"][1]["highlight"], {"type": "zone", "low": 100.0, "high": 110.0, "dir": "bullish", "label": "H4 FVG"})
        self.assertIn("1.3× ATR", a["checklist"][1]["detail"])
        self.assertEqual(a["checklist"][5]["highlight"]["type"], "position")
        self.assertEqual([i["status"] for i in b["checklist"]], ["pass"] * 5 + ["fail", "info", "info"])
        self.assertEqual(b["stage"], "A+ ready — wait for the IFVG")
        self.assertEqual([(r["symbol"], r["stage"]) for r in self.live.board()], [("NAS100", "entry"), ("EURUSD", "ready")])

    def test_setup_card_playbook_rule_and_day_limits(self):
        now = 1797431100
        zone = {"tf": "h4", "lo": 100.0, "hi": 110.0, "formed": now - 5 * 86400, "tap_t": now - 600}
        swept = {"kind": "Asian session", "side": "low", "level": 98.0, "t": now - 300}
        res = scan_result(now, tap_t=now - 600, sweep=True)
        res["status"]["long"]["ready"] = {"grade": "A+", "zone": zone, "leg": None, "sweep": swept, "held": True}
        res["status"]["long"]["setup"] = res["status"]["long"]["ready"]
        self.scan("EURUSD", scan_result(now, tap_t=now - 600), now)  # the first scan after a start only records
        self.scan("EURUSD", res, now + 30)
        b = self.live.analysis("EURUSD")  # ready: 1–4 met, waiting for the IFVG; 6–8 are checked at the entry
        self.assertEqual([i["id"] for i in b["checklist"]], ["bias", "zone", "hold", "sweep", "trigger", "dist", "stop", "target", "limits"])
        self.assertEqual([i["status"] for i in b["checklist"]], ["pass"] * 4 + ["fail", "info", "info", "info", "pass"])
        self.assertEqual(b["stage"], "A+ ready — wait for the IFVG")
        self.assertIn("Asian session low 98 swept", b["checklist"][3]["detail"])
        self.assertIn("A+ long setup ready", self.events[-1]["title"])
        self.assertIn("first touched", self.events[-1]["body"])
        self.assertIn("within 2× the 1H ATR", self.events[-1]["body"])
        # a win earlier today (Asian window) ends the day: the NY setup is no longer "ready"
        won = {"dir": "long", "t_entry": WS - 10 * 3600, "entry": 105.0, "stop": 100.0, "target": 115.0, "outcome": "target", "r": 1.8,
               "exit": 115.0, "t_exit": WS - 9 * 3600}
        res["trades"] = [won]
        self.scan("EURUSD", res, now + 90)
        c = self.live.analysis("EURUSD")
        self.assertEqual((c["stage"], c["checklist"][-1]["status"]), (None, "fail"))
        self.assertIn("1 trade, 1 win", c["checklist"][-1]["detail"])
        self.assertEqual(self.live.setups(), [])
        self.assertEqual(next(r["stage"] for r in self.live.board() if r["symbol"] == "EURUSD"), "sweep")

    def test_the_day_open_is_the_first_minute_after_17_new_york(self):
        from ictscan.trading import trading_day
        ds = trading_day(1797431100)
        self.live._day_tick("NAS100", {"t": ds - 60, "o": 1.0})
        self.assertNotEqual(self.live.day_t["NAS100"], ds)  # a minute of the previous trading day
        self.live._day_tick("NAS100", {"t": ds + 120, "o": 2.0})
        self.live._day_tick("NAS100", {"t": ds + 180, "o": 3.0})
        self.assertEqual(self.live.day_open["NAS100"], 2.0)

    def test_the_rust_daemon_answers(self):
        from ictscan.backtests import find_engine
        from ictscan.ifvg_live import PARAMS, Engine
        path = find_engine()
        if not path:
            self.skipTest("nova-bt not built")
        e = Engine(path)
        e.start()
        try:
            self.assertEqual(e.call({"op": "config", "params": PARAMS, "events": [], "markets": {"X": {"spread": 0, "cost": 0}}})["op"], "ok")
            e.call({"op": "bars", "symbol": "X", "tf": "m1", "rows": [[0, 1, 2, 0.5, 1.5, 1]]})
            self.assertEqual(e.call({"op": "scan", "symbols": ["X"], "now": 60})["markets"]["X"]["bars"]["m1"], 0)
            with self.assertRaises(RuntimeError):
                e.call({"op": "nope"})
        finally:
            e.stop()

if __name__ == "__main__":
    unittest.main()
