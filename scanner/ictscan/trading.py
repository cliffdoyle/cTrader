"""Order placement on ONE cTrader account that the admin connects on the Automation page.

Kept apart from the market-data connection (openapi.py stays view-only): its own OAuth token with the "trading" scope
(DATA_DIR/openapi-trade-tokens.json), its own WebSocket and account. Every order goes through TradeDesk, which enforces:
trading switched on, a demo account unless ICTSCAN_TRADE_ALLOW_LIVE=1, a stop loss on every order, the risk of the order
at the stop ≤ the per-trade cap (% of balance), a daily loss limit (equity vs the start of the New York trading day,
17:00 → 17:00; reaching it halts new orders until the next day), a maximum number of open positions + pending orders and
one order per client id. Everything is written to the trade log (platform.db).
"""
from __future__ import annotations

import json
import logging
import os
import re
import secrets
import sqlite3
import threading
import time
from contextlib import closing
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from .config import DATA_DIR
from .mcp import MCPError, MCPUnavailable
from .openapi import (ALLOWED_REQUESTS, ASSETS_REQ, ASSETS_RES, SYMBOL_BY_ID, SYMBOL_BY_ID_RES, Credentials, OpenAPIClient,
                      OpenAPIError)

log = logging.getLogger("ictscan.trading")

NY = ZoneInfo("America/New_York")
TRADE_TOKEN_FILE = DATA_DIR / "openapi-trade-tokens.json"
ALLOW_LIVE = os.environ.get("ICTSCAN_TRADE_ALLOW_LIVE") == "1"

NEW_ORDER, CANCEL_ORDER, AMEND_SLTP, CLOSE_POSITION = 2106, 2108, 2110, 2111
TRADER_REQ, TRADER_RES, TRADER_UPDATE = 2121, 2122, 2123
RECONCILE_REQ, RECONCILE_RES = 2124, 2125
EXECUTION_EVENT, ORDER_ERROR_EVENT = 2126, 2132
PNL_REQ, PNL_RES = 2187, 2188
ACCOUNT_DISCONNECT = 2164
MARKET, LIMIT, STOP = 1, 2, 3
BUY, SELL = 1, 2
GTC = 2
ORDER_TYPES = {MARKET: "market", LIMIT: "limit", STOP: "stop", 4: "sl/tp", 5: "market range", 6: "stop limit"}
EXEC = {2: "accepted", 3: "filled", 4: "replaced", 5: "cancelled", 6: "expired", 7: "rejected", 8: "cancel rejected",
        9: "swap", 10: "deposit/withdrawal", 11: "partially filled", 12: "bonus"}
LIMITS = {"max_risk_pct": (0.1, 5.0), "daily_loss_pct": (0.5, 10.0), "max_positions": (1, 10), "default_risk_pct": (0.1, 5.0)}
DEFAULTS = {"enabled": False, "account": "", "max_risk_pct": 3.0, "daily_loss_pct": 6.0, "max_positions": 3,
            "default_risk_pct": 1.0, "signals": "approve"}

SCHEMA = """
CREATE TABLE IF NOT EXISTS trade_kv (k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE IF NOT EXISTS trade_log (id INTEGER PRIMARY KEY AUTOINCREMENT, t TEXT, user_id INTEGER, kind TEXT, symbol TEXT,
    side TEXT, status TEXT, message TEXT, client_id TEXT UNIQUE, data TEXT);
CREATE TABLE IF NOT EXISTS trade_days (day INTEGER PRIMARY KEY, start_equity REAL, halted INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS trade_signals (id TEXT PRIMARY KEY, strategy TEXT, symbol TEXT, dir TEXT, t_entry INTEGER,
    entry REAL, stop REAL, target REAL, created_at TEXT, expires_at INTEGER, status TEXT, message TEXT, data TEXT);
"""


class TradeError(Exception):
    """A refused or failed order, with a message for the trader."""


class OrderUnknown(TradeError):
    """The order was sent but cTrader's answer was lost and the account shows no trace of it (yet)."""


def trading_day(t=None):
    """Unix start of the New York trading day (17:00 → 17:00) containing t."""
    local = datetime.fromtimestamp(t if t is not None else time.time(), NY)
    start = local.replace(hour=17, minute=0, second=0, microsecond=0)
    if local < start:
        start = (local - timedelta(days=1)).replace(hour=17, minute=0, second=0, microsecond=0)
    return int(start.timestamp())


def lots_of(volume, detail):
    return round(volume / 100 / detail["lot_units"], 4) if detail and detail["lot_units"] else None


def ticks(value, digits):
    """A price distance in the protocol's 1/100000 units, on the symbol's price grid."""
    unit = 10 ** max(0, 5 - digits)
    return int(round(value * 100000 / unit)) * unit


class TradingClient(OpenAPIClient):
    """Open API connection allowed to trade (orders, SL/TP, closes, cancels) on the pinned account."""
    allowed = ALLOWED_REQUESTS | {NEW_ORDER, CANCEL_ORDER, AMEND_SLTP, CLOSE_POSITION, TRADER_REQ, RECONCILE_REQ, PNL_REQ}

    def __init__(self, creds=None, on_event=None, timeout=20):
        super().__init__(creds or Credentials(token_file=TRADE_TOKEN_FILE, scope="trading",
                                              account_key="CTRADER_TRADE_ACCOUNT_ID", env_tokens=False), timeout)
        self.on_event = on_event
        self.details = {}
        self.assets = {}

    def _on_message(self, t, p):
        if t == ACCOUNT_DISCONNECT:
            self.broken = MCPUnavailable("cTrader ended the trading account session")
        if t in (EXECUTION_EVENT, ORDER_ERROR_EVENT, TRADER_UPDATE, ACCOUNT_DISCONNECT) and self.on_event:
            self.on_event(t, p)

    def authorised_accounts(self):
        """Accounts the trading token may use: [{login, live, broker}] (opens a short connection of its own)."""
        with self.conn_lock:
            self.close()
            c = self.creds
            c.reload()
            if not c.app_ready or not c.access_token:
                raise MCPUnavailable("Connect the trading account first")
            try:
                self._open(False)
                self._authorise_app()
                res = self._accounts()
            finally:
                self.close()
                self.reconnect_requested = True
        return [{"login": str(a.get("traderLogin")), "live": bool(a.get("isLive")), "broker": a.get("brokerTitleShort")}
                for a in res.get("ctidTraderAccount") or []]

    def _req(self, pt, payload, expect):
        self.ensure_connected()
        return self._rpc(pt, {"ctidTraderAccountId": self.account_id, **payload}, expect)

    def asset(self, aid):
        if not self.assets:
            self.assets = {int(a["assetId"]): a.get("name") for a in self._req(ASSETS_REQ, {}, ASSETS_RES).get("asset", [])}
        return self.assets.get(int(aid or 0))

    def trader(self):
        t = self._req(TRADER_REQ, {}, TRADER_RES)["trader"]
        d = 10 ** int(t.get("moneyDigits") or 2)
        return {"login": str(t.get("traderLogin") or self.info.get("account")), "balance": int(t.get("balance") or 0) / d,
                "currency": self.asset(t.get("depositAssetId")), "leverage": int(t.get("leverageInCents") or 0) / 100,
                "live": bool(self.info.get("live")), "broker": self.info.get("broker") or t.get("brokerName")}

    def reconcile(self):
        return self._req(RECONCILE_REQ, {}, RECONCILE_RES)

    def unrealised(self):
        res = self._req(PNL_REQ, {}, PNL_RES)
        d = 10 ** int(res.get("moneyDigits") or 2)
        return {int(x["positionId"]): int(x.get("netUnrealizedPnL") or 0) / d for x in res.get("positionUnrealizedPnL") or []}

    def detail(self, symbol):
        """Contract details on THIS account's server (symbol ids differ between demo and live)."""
        if symbol not in self.details:
            sid = self.symbol_id(symbol)
            s = (self._req(SYMBOL_BY_ID, {"symbolId": [sid]}, SYMBOL_BY_ID_RES).get("symbol") or [{}])[0]
            light = self.light.get(symbol) or {}
            self.details[symbol] = {
                "id": sid, "digits": int(s.get("digits") or 5), "lot_units": int(s.get("lotSize") or 0) / 100,
                "min": int(s.get("minVolume") or 0), "max": int(s.get("maxVolume") or 0), "step": int(s.get("stepVolume") or 1),
                "base": self.asset(light.get("baseAssetId")), "quote": self.asset(light.get("quoteAssetId"))}
        return self.details[symbol]

    def price(self, symbol, wait=4.0):
        """Latest (bid, ask) on this account, subscribing to the market's quotes if needed."""
        self.ensure_connected()
        if symbol not in self.subscribed:
            self.spot_symbols.add(symbol)
            self._subscribe({symbol})
        end = time.time() + wait
        while True:
            q = self.quote(symbol)
            if q and q.get("bid") and q.get("ask"):
                return q["bid"], q["ask"]
            if time.time() > end:
                raise TradeError(f"No price for {symbol} on the trading account (market closed?)")
            time.sleep(0.05)

    def _exec(self, pt, payload, what):
        try:
            p = self._req(pt, payload, (EXECUTION_EVENT, ORDER_ERROR_EVENT))
        except OpenAPIError as e:
            raise TradeError(f"{what} refused: {e}") from None
        if "executionType" not in p or int(p.get("executionType") or 0) == 7:
            raise TradeError(f"{what} refused: {p.get('errorCode') or 'rejected'} {p.get('description') or ''}".strip())
        return p

    def order(self, payload):
        """Sends an order request; returns the execution event or raises TradeError with the broker's reason."""
        return self._exec(NEW_ORDER, payload, "Order")

    def close_position(self, pid, volume):
        return self._exec(CLOSE_POSITION, {"positionId": int(pid), "volume": int(volume)}, "Close")

    def cancel_order(self, oid):
        return self._exec(CANCEL_ORDER, {"orderId": int(oid)}, "Cancel")

    def amend(self, pid, sl, tp):
        payload = {"positionId": int(pid), "stopLoss": sl}
        if tp is not None:
            payload["takeProfit"] = tp
        return self._exec(AMEND_SLTP, payload, "Amend")


class TradeDesk:
    """The only way orders are placed: settings, risk guards, the trade log, signals awaiting approval."""

    def __init__(self, db_path, notify=None, client=None):
        self.db_path = db_path
        self.notify = notify or (lambda *a, **k: None)
        self.lock = threading.RLock()
        self.oauth_states = {}
        self._state = (0.0, None)
        with closing(self._conn()) as c, c:
            c.executescript(SCHEMA)
        self.client = client or TradingClient()
        self.client.on_event = self._on_event
        self._pin()

    def _conn(self):
        c = sqlite3.connect(self.db_path, timeout=30)
        c.row_factory = sqlite3.Row
        return c

    def start_watch(self, every=60):
        """While trading is on: look at the account every minute so the day's start equity and the daily-loss halt are
        recorded even when nobody has the Automation page open."""
        def loop():
            while True:
                time.sleep(every)
                try:
                    if self.settings()["enabled"] and self.connected():
                        self.state(max_age=0)
                except Exception as e:  # noqa: BLE001 — a dropped connection is retried next minute
                    log.warning("trade watch: %s", e)
        threading.Thread(target=loop, name="trade-watch", daemon=True).start()

    # --- settings ---
    def settings(self):
        with closing(self._conn()) as c:
            row = c.execute("SELECT v FROM trade_kv WHERE k='settings'").fetchone()
        return {**DEFAULTS, **(json.loads(row["v"]) if row else {})}

    def _store(self, s):
        with closing(self._conn()) as c, c:
            c.execute("INSERT OR REPLACE INTO trade_kv VALUES ('settings', ?)", (json.dumps(s),))
        self._state = (0.0, None)

    def save_settings(self, uid, changes):
        with self.lock:
            cur = self.settings()
            new = dict(cur)
            for k, v in (changes or {}).items():
                if k not in DEFAULTS:
                    continue
                if k in LIMITS:
                    lo, hi = LIMITS[k]
                    try:
                        v = float(v)
                    except (TypeError, ValueError):
                        raise TradeError(f"{k.replace('_', ' ')}: enter a number") from None
                    if not lo <= v <= hi:
                        raise TradeError(f"{k.replace('_', ' ')} must be between {lo:g} and {hi:g}")
                    v = int(v) if k == "max_positions" else v
                elif k == "enabled":
                    v = bool(v)
                elif k == "signals":
                    v = v if v in ("auto", "approve", "off") else "approve"
                else:
                    v = str(v).strip()
                new[k] = v
            if new["default_risk_pct"] > new["max_risk_pct"]:
                raise TradeError("The default risk can't be above the per-trade cap")
            if new["account"] != cur["account"]:
                new["enabled"] = False  # a new account starts switched off
            if new["enabled"] and not cur["enabled"]:
                if not new["account"]:
                    raise TradeError("Choose the trading account first")
                if self._account_live(new["account"]) and not ALLOW_LIVE:
                    raise TradeError("Live accounts are blocked: trading runs on a demo account (ICTSCAN_TRADE_ALLOW_LIVE=1 lifts it)")
            self._store(new)
            if new["account"] != cur["account"]:
                self._pin()
            diff = {k: new[k] for k in new if new[k] != cur[k]}
            if diff:
                self.log(uid, "settings", status="saved", message=", ".join(f"{k}={v}" for k, v in diff.items()))
            return new

    def _pin(self):
        self.client.creds.pinned = self.settings()["account"]
        self.client.creds.account_login = self.client.creds.pinned or self.client.creds.account_login
        self.client.request_reconnect()
        self.client.details = {}
        self._state = (0.0, None)

    def _account_live(self, login):
        """Connects to `login` and tells whether it is a live account."""
        c = self.client
        c.creds.pinned = c.creds.account_login = login
        c.request_reconnect()
        c.ensure_connected()
        return bool(c.info.get("live"))

    # --- OAuth for the trading token ---
    def oauth_url(self, uid):
        c = self.client.creds
        c.reload()
        if not c.app_ready:
            raise TradeError("The cTrader Open API app is not configured on the server")
        now = time.time()
        self.oauth_states = {k: v for k, v in self.oauth_states.items() if v[1] > now}
        state = "trade." + secrets.token_urlsafe(16)
        self.oauth_states[state] = (uid, now + 600)
        return c.authorize_url(state)

    def oauth_done(self, state, code):
        uid, exp = self.oauth_states.pop(state, (None, 0))
        if uid is None or exp < time.time():
            raise TradeError("This connection link expired: start again from the Automation page")
        self.client.creds.exchange_code(code)
        self._pin()
        self.log(uid, "connect", status="ok", message="Trading access granted")
        return uid

    def connected(self):
        """True once the trading token exists (the admin granted access)."""
        c = self.client.creds
        if not c.access_token:
            c.reload()
        return bool(c.access_token)

    def accounts(self):
        with self.lock:  # it reconnects: never in the middle of an order
            return self.client.authorised_accounts()

    # --- log ---
    def log(self, uid, kind, symbol=None, side=None, status="", message="", client_id=None, data=None):
        with closing(self._conn()) as c, c:
            return c.execute("INSERT INTO trade_log (t, user_id, kind, symbol, side, status, message, client_id, data) "
                             "VALUES (?,?,?,?,?,?,?,?,?)", (datetime.now(timezone.utc).isoformat(), uid, kind, symbol, side, status,
                                                           message, client_id, json.dumps(data) if data is not None else None)).lastrowid

    def _update_log(self, lid, status, message, data=None):
        with closing(self._conn()) as c, c:
            c.execute("UPDATE trade_log SET status=?, message=?, data=COALESCE(?, data) WHERE id=?",
                      (status, message, json.dumps(data) if data is not None else None, lid))

    def entries(self, limit=60):
        with closing(self._conn()) as c:
            return [dict(r) for r in c.execute("SELECT id, t, kind, symbol, side, status, message FROM trade_log ORDER BY id DESC LIMIT ?",
                                               (limit,))]

    def _on_event(self, t, p):
        """Broker events (fills, SL/TP hits, rejections) from the trading connection's reader thread."""
        self._state = (0.0, None)
        if t == ORDER_ERROR_EVENT:
            self.log(None, "event", status="error", message=f"{p.get('errorCode')}: {p.get('description') or ''}")
            return
        if t != EXECUTION_EVENT:
            return
        kind = EXEC.get(int(p.get("executionType") or 0), str(p.get("executionType")))
        if kind in ("accepted", "swap"):
            return
        order, deal = p.get("order") or {}, p.get("deal") or {}
        td = order.get("tradeData") or (p.get("position") or {}).get("tradeData") or {}
        sym = self.client.names.get(int(td.get("symbolId") or 0))
        side = {BUY: "buy", SELL: "sell"}.get(int(td.get("tradeSide") or 0))
        msg = kind
        if deal.get("executionPrice"):
            msg += f" @ {deal['executionPrice']}"
        cpd = deal.get("closePositionDetail")
        if cpd:
            d = 10 ** int(cpd.get("moneyDigits") or 2)
            pnl = (int(cpd.get("grossProfit") or 0) + int(cpd.get("swap") or 0) + int(cpd.get("commission") or 0)) / d
            msg += f" · closed {pnl:+.2f}"
        if p.get("isServerEvent"):
            msg += " (server)"
        self.log(None, "event", sym, side, status=kind, message=msg,
                 data={"position": (p.get("position") or {}).get("positionId"), "order": order.get("orderId")})
        if kind == "filled" or cpd:
            self.notify(f"{sym or ''} {side or ''} {msg}".strip(), sym)

    # --- account state ---
    def state(self, max_age=1.0):
        """Account, today's result vs the daily limit, positions, pending orders (cached ~1 s)."""
        at, st = self._state
        if st is not None and time.time() - at < max_age:
            return st
        with self.lock:
            s = self.settings()
            if not self.connected():
                st = {"connected": False}
            elif not s["account"]:
                st = {"connected": True, "account": None}
            else:
                c = self.client
                tr = c.trader()
                rec = c.reconcile()
                pnl = c.unrealised() if rec.get("position") else {}
                positions = [self._position(x, pnl) for x in rec.get("position") or []]
                orders = [self._order(x) for x in rec.get("order") or [] if int(x.get("orderType") or 0) in (LIMIT, STOP, 6)]
                equity = tr["balance"] + sum(x["pnl"] for x in positions)
                st = {"connected": True, "account": {**tr, "equity": round(equity, 2)}, "positions": positions, "orders": orders,
                      "day": self._day(equity, s)}
            self._state = (time.time(), st)
            return st

    def _position(self, x, pnl):
        td = x.get("tradeData") or {}
        sym = self.client.names.get(int(td.get("symbolId") or 0))
        det = self.client.detail(sym) if sym else None
        vol = int(td.get("volume") or 0)
        return {"id": int(x["positionId"]), "symbol": sym, "side": "buy" if int(td.get("tradeSide") or 0) == BUY else "sell",
                "volume": vol, "lots": lots_of(vol, det), "entry": x.get("price"), "sl": x.get("stopLoss"), "tp": x.get("takeProfit"),
                "opened": int(td.get("openTimestamp") or 0) // 1000, "pnl": round(pnl.get(int(x["positionId"]), 0.0), 2),
                "comment": td.get("comment")}

    def _order(self, x):
        td = x.get("tradeData") or {}
        sym = self.client.names.get(int(td.get("symbolId") or 0))
        det = self.client.detail(sym) if sym else None
        vol = int(td.get("volume") or 0)
        return {"id": int(x["orderId"]), "symbol": sym, "side": "buy" if int(td.get("tradeSide") or 0) == BUY else "sell",
                "type": ORDER_TYPES.get(int(x.get("orderType") or 0), "?"), "volume": vol, "lots": lots_of(vol, det),
                "price": x.get("limitPrice") or x.get("stopPrice"), "sl": x.get("stopLoss"), "tp": x.get("takeProfit"),
                "created": int(td.get("openTimestamp") or 0) // 1000}

    def _day(self, equity, s):
        """Today's start equity (first look after 17:00 NY), result, and the halt once the daily loss limit is reached."""
        day = trading_day()
        newly = False
        with closing(self._conn()) as c, c:
            row = c.execute("SELECT start_equity, halted FROM trade_days WHERE day=?", (day,)).fetchone()
            if row is None:
                c.execute("INSERT INTO trade_days (day, start_equity) VALUES (?, ?)", (day, equity))
                start, halted = equity, 0
            else:
                start, halted = row["start_equity"], row["halted"]
            pct = (equity - start) / start * 100 if start else 0.0
            if not halted and pct <= -s["daily_loss_pct"]:
                halted, newly = 1, True
                c.execute("UPDATE trade_days SET halted=1 WHERE day=?", (day,))
        if newly:
            self.log(None, "halt", status="halted", message=f"Daily loss limit reached ({pct:.2f}%): no new orders until 17:00 New York")
            self.notify(f"Trading halted: daily loss {pct:.2f}% (limit {s['daily_loss_pct']}%)", None)
        return {"start": day, "start_equity": round(start, 2), "pnl": round(equity - start, 2), "pct": round(pct, 2),
                "limit_pct": s["daily_loss_pct"], "halted": bool(halted)}

    # --- orders ---
    def _conversion(self, quote, deposit):
        """Price of one unit of `quote` in the deposit currency, from this account's quotes."""
        if not quote or not deposit or quote == deposit:
            return 1.0
        c = self.client
        for sym, inverse in ((f"{quote}{deposit}", False), (f"{deposit}{quote}", True)):
            if sym in c.symbols:
                bid, ask = c.price(sym)
                mid = (bid + ask) / 2
                return 1 / mid if inverse else mid
        raise TradeError(f"No conversion rate {quote} → {deposit}: can't measure the risk, order refused")

    def preview(self, req):
        """Checks an order request and sizes it; returns everything the ticket shows (no order is sent)."""
        s = self.settings()
        sym = str(req.get("symbol") or "")
        side = str(req.get("side") or "")
        kind = str(req.get("type") or "market")
        if side not in ("buy", "sell") or kind not in ("market", "pending"):
            raise TradeError("Bad order: side must be buy/sell and type market/pending")
        st = self.state(max_age=2.0)
        if not st.get("connected") or not st.get("account"):
            raise TradeError("Connect a trading account on the Automation page first")
        acc = st["account"]
        if acc["live"] and not ALLOW_LIVE:
            raise TradeError("Live accounts are blocked: trading runs on a demo account")
        c = self.client
        if sym not in c.symbols:
            raise TradeError(f"{sym} is not available on this account")
        det = c.detail(sym)
        dg = det["digits"]
        bid, ask = c.price(sym)
        try:
            sl = float(req["sl"])
        except (KeyError, TypeError, ValueError):
            raise TradeError("Every order needs a stop loss") from None
        tp = None if req.get("tp") in (None, "") else float(req["tp"])
        if kind == "market":
            ref, otype = (ask if side == "buy" else bid), MARKET
        else:
            try:
                ref = float(req["entry"])
            except (KeyError, TypeError, ValueError):
                raise TradeError("A pending order needs an entry price") from None
            market = ask if side == "buy" else bid
            otype = (LIMIT if ref < market else STOP) if side == "buy" else (LIMIT if ref > market else STOP)
        sign = 1 if side == "buy" else -1
        if (ref - sl) * sign <= 0:
            raise TradeError(f"The stop must be {'below' if side == 'buy' else 'above'} the entry ({ref})")
        if tp is not None and (tp - ref) * sign <= 0:
            raise TradeError(f"The target must be {'above' if side == 'buy' else 'below'} the entry ({ref})")
        conv = self._conversion(det["quote"], acc["currency"])
        dist = abs(ref - sl)
        per_volume = dist * conv / 100  # loss at the stop per protocol volume unit (0.01 of a unit), deposit currency
        balance = acc["balance"]
        cap = balance * s["max_risk_pct"] / 100
        if req.get("lots") not in (None, ""):
            risk_pct = None
            volume = int(round(float(req["lots"]) * det["lot_units"] * 100 / det["step"])) * det["step"]
        else:
            risk_pct = float(req.get("risk_pct") or s["default_risk_pct"])
            if risk_pct > s["max_risk_pct"]:
                raise TradeError(f"Risk {risk_pct}% is above the cap of {s['max_risk_pct']}% per trade")
            volume = int(balance * risk_pct / 100 / per_volume // det["step"]) * det["step"]
        if volume < max(det["min"], 1):
            raise TradeError(f"Below the minimum size ({lots_of(det['min'], det)} lots): the stop is too wide for this risk")
        if det["max"] and volume > det["max"]:
            volume = det["max"]
        risk = volume * per_volume
        reasons = []
        if risk > cap * 1.0001:
            reasons.append(f"Risk {risk:.2f} {acc['currency']} is above the cap of {s['max_risk_pct']}% ({cap:.2f})")
        if not s["enabled"]:
            reasons.append("Trading is switched off (Automation page)")
        if st["day"]["halted"]:
            reasons.append("Daily loss limit reached: trading is halted until 17:00 New York")
        busy = len(st["positions"]) + len(st["orders"])
        if busy >= s["max_positions"]:
            reasons.append(f"Already {busy} positions/orders open (max {s['max_positions']})")
        return {"symbol": sym, "side": side, "type": ORDER_TYPES[otype], "order_type": otype, "entry": round(ref, dg),
                "sl": round(sl, dg), "tp": round(tp, dg) if tp is not None else None, "volume": volume,
                "lots": lots_of(volume, det), "risk": round(risk, 2), "risk_pct": round(risk / balance * 100, 3) if balance else None,
                "risk_req": risk_pct,
                "reward": round(abs(tp - ref) * conv * volume / 100, 2) if tp is not None else None,
                "rr": round(abs(tp - ref) / dist, 2) if tp is not None else None, "currency": acc["currency"],
                "bid": bid, "ask": ask, "digits": dg, "ok": not reasons, "reasons": reasons, "account": acc["login"]}

    def place(self, uid, req, source="manual"):
        """Sends one order after every check in `preview`; idempotent per client_id."""
        cid = str(req.get("client_id") or "")[:50] or None
        with self.lock:
            old = None
            if cid:
                with closing(self._conn()) as c:
                    old = c.execute("SELECT id, status, message, data FROM trade_log WHERE client_id=?", (cid,)).fetchone()
                if old and old["status"] != "failed":  # sent before (or its outcome is unknown): never send it twice
                    return {**json.loads(old["data"] or "{}"), "duplicate": True, "status": old["status"], "message": old["message"]}
            pv = self.preview(req)
            if not pv["ok"]:
                raise TradeError("; ".join(pv["reasons"]))
            det = self.client.detail(pv["symbol"])
            comment = str(req.get("comment") or source)[:80] + (f" #{cid}" if cid else "")  # the id finds the trade again
            payload = {"symbolId": det["id"], "orderType": pv["order_type"], "tradeSide": BUY if pv["side"] == "buy" else SELL,
                       "volume": pv["volume"], "label": "nova", "comment": comment}
            if cid:
                payload["clientOrderId"] = cid
            if pv["order_type"] == MARKET:
                # market orders take relative SL/TP, measured from the price the risk was sized on
                payload["relativeStopLoss"] = ticks(abs(pv["entry"] - pv["sl"]), pv["digits"])
                if pv["tp"] is not None:
                    payload["relativeTakeProfit"] = ticks(abs(pv["tp"] - pv["entry"]), pv["digits"])
            else:
                payload["limitPrice" if pv["order_type"] == LIMIT else "stopPrice"] = pv["entry"]
                payload["stopLoss"] = pv["sl"]
                if pv["tp"] is not None:
                    payload["takeProfit"] = pv["tp"]
                payload["timeInForce"] = GTC
            summary = {k: pv[k] for k in ("symbol", "side", "type", "entry", "sl", "tp", "lots", "risk", "risk_pct", "rr", "currency", "account")}
            text = f"{pv['type']} {pv['lots']} lots, SL {pv['sl']}, TP {pv['tp']}, risk {pv['risk']} {pv['currency']}"
            if old:  # a retry of a refused order keeps its log row (client ids are unique)
                lid = old["id"]
                self._update_log(lid, "sending", text, summary)
            else:
                lid = self.log(uid, source, pv["symbol"], pv["side"], status="sending", message=text, client_id=cid, data=summary)
            try:
                ev = self.client.order(payload)
            except TradeError as e:  # the broker answered: refused
                self._update_log(lid, "failed", str(e))
                raise
            except MCPError as e:  # sent, but no answer: it may have been filled
                found = self._find_sent(cid) if cid else None
                self._state = (0.0, None)
                if found:
                    self._update_log(lid, "confirmed", f"{pv['type']} {pv['lots']} lots on the account (answer lost: {e})", {**summary, **found})
                    return {**summary, **found, "status": "confirmed"}
                self._update_log(lid, "unknown", f"no answer from cTrader ({e}): check the account before trading again")
                raise OrderUnknown(f"No answer from cTrader ({e}). The order may have gone through: check the positions before "
                                   "sending it again.") from None
            self._state = (0.0, None)
            kind = EXEC.get(int(ev.get("executionType") or 0), "sent")
            ids = {"order_id": (ev.get("order") or {}).get("orderId"), "position_id": (ev.get("position") or {}).get("positionId")}
            self._update_log(lid, kind, f"{pv['type']} {pv['lots']} lots {kind}", {**summary, **ids})
            return {**summary, **ids, "status": kind}

    def _find_sent(self, cid):
        """After a lost answer: the position or pending order this client id created, if it exists."""
        try:
            self.client.request_reconnect()
            rec = self.client.reconcile()
        except MCPError:
            return None
        for o in rec.get("order") or []:
            if o.get("clientOrderId") == cid or f"#{cid}" in str((o.get("tradeData") or {}).get("comment") or ""):
                return {"order_id": o.get("orderId"), "position_id": o.get("positionId")}
        for p in rec.get("position") or []:
            if f"#{cid}" in str((p.get("tradeData") or {}).get("comment") or ""):
                return {"position_id": p.get("positionId")}
        return None

    def _find(self, key, pid):
        found = next((p for p in self.state(max_age=0).get(key) or [] if p["id"] == int(pid)), None)
        if found is None:
            raise TradeError("Not found (already closed?)")
        return found

    def close(self, uid, pid):
        with self.lock:
            pos = self._find("positions", pid)
            self.client.close_position(pid, pos["volume"])
            self._state = (0.0, None)
            self.log(uid, "close", pos["symbol"], pos["side"], status="sent", message=f"close {pos['lots']} lots (P/L {pos['pnl']:+.2f})")

    def cancel(self, uid, oid):
        with self.lock:
            o = self._find("orders", oid)
            self.client.cancel_order(oid)
            self._state = (0.0, None)
            self.log(uid, "cancel", o["symbol"], o["side"], status="sent", message=f"cancel {o['type']} {o['lots']} lots @ {o['price']}")

    def amend(self, uid, pid, sl, tp=None):
        with self.lock:
            pos = self._find("positions", pid)
            sign = 1 if pos["side"] == "buy" else -1
            bid, ask = self.client.price(pos["symbol"])
            try:
                sl = float(sl)
            except (TypeError, ValueError):
                raise TradeError("A position always keeps a stop loss") from None
            if ((bid if sign > 0 else ask) - sl) * sign <= 0:
                raise TradeError("The stop must stay on the losing side of the current price")
            dg = self.client.detail(pos["symbol"])["digits"]
            self.client.amend(pid, round(sl, dg), round(float(tp), dg) if tp not in (None, "") else None)
            self._state = (0.0, None)
            self.log(uid, "amend", pos["symbol"], pos["side"], status="sent", message=f"SL {sl} TP {tp}")

    def kill(self, uid):
        """Switch trading off, cancel every pending order and close every position."""
        with self.lock:
            s = self.settings()
            s["enabled"] = False
            self._store(s)
            errors = []
            st = self.state(max_age=0)
            for o in st.get("orders") or []:
                try:
                    self.client.cancel_order(o["id"])
                except (TradeError, MCPError) as e:
                    errors.append(str(e))
            for p in st.get("positions") or []:
                try:
                    self.client.close_position(p["id"], p["volume"])
                except (TradeError, MCPError) as e:
                    errors.append(str(e))
            self._state = (0.0, None)
            n_o, n_p = len(st.get("orders") or []), len(st.get("positions") or [])
            self.log(uid, "kill", status="done" if not errors else "partial",
                     message=f"Kill switch: trading off, {n_o} orders cancelled, {n_p} positions closed"
                             + (f"; errors: {'; '.join(errors)}" if errors else ""))
            return {"errors": errors, "orders": n_o, "positions": n_p}

    # --- signals (semi-automatic) ---
    def add_signal(self, sig):
        """Stores a new strategy signal once (id = strategy:symbol:dir:t_entry); returns True if it is new."""
        with closing(self._conn()) as c, c:
            try:
                c.execute("INSERT INTO trade_signals VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
                          (sig["id"], sig["strategy"], sig["symbol"], sig["dir"], sig["t_entry"], sig["entry"], sig["stop"], sig["target"],
                           datetime.now(timezone.utc).isoformat(), sig["expires_at"], "pending", "", json.dumps(sig.get("data") or {})))
            except sqlite3.IntegrityError:
                return False
        self.log(None, "signal", sig["symbol"], "buy" if sig["dir"] == "long" else "sell", status="pending",
                 message=f"{sig['strategy']} {sig['dir']} entry {sig['entry']} SL {sig['stop']} TP {sig['target']}")
        return True

    def signals(self, limit=20):
        now = int(time.time())
        with closing(self._conn()) as c, c:
            c.execute("UPDATE trade_signals SET status='expired', message='not approved in time' WHERE status='pending' AND expires_at<?",
                      (now,))
            return [dict(r) for r in c.execute("SELECT id, strategy, symbol, dir, t_entry, entry, stop, target, created_at, expires_at, "
                                               "status, message FROM trade_signals ORDER BY created_at DESC LIMIT ?", (limit,))]

    def _set_signal(self, sid, status, message):
        with closing(self._conn()) as c, c:
            c.execute("UPDATE trade_signals SET status=?, message=? WHERE id=?", (status, message, sid))

    def approve(self, uid, sid):
        """Places the signal's trade at the market with its stop and target, at the default risk."""
        with self.lock:
            sig = next((x for x in self.signals(200) if x["id"] == sid), None)
            if sig is None or sig["status"] != "pending":
                raise TradeError("This signal is no longer pending")
            side = "buy" if sig["dir"] == "long" else "sell"
            bid, ask = self.client.price(sig["symbol"])
            px = ask if side == "buy" else bid
            sign = 1 if side == "buy" else -1
            if (px - sig["stop"]) * sign <= 0 or (sig["target"] - px) * sign <= 0:
                self._set_signal(sid, "expired", f"price {px} already past the stop or target")
                raise TradeError(f"Too late: price {px} is already past the stop or the target")
            if (px - sig["entry"]) * sign > 0.5 * abs(sig["entry"] - sig["stop"]):
                self._set_signal(sid, "expired", f"price {px} ran more than 0.5R from the entry")
                raise TradeError(f"Too late: price {px} ran more than 0.5R from the signal's entry {sig['entry']}")
            try:
                res = self.place(uid, {"symbol": sig["symbol"], "side": side, "type": "market", "sl": sig["stop"], "tp": sig["target"],
                                       "client_id": f"sig-{sid}"[:50], "comment": f"{sig['strategy']} signal"}, source="signal")
            except OrderUnknown as e:
                self._set_signal(sid, "unknown", str(e))
                raise
            except TradeError as e:
                self._set_signal(sid, "failed", str(e))
                raise
            self._set_signal(sid, "approved", f"{res['status']} {res['lots']} lots")
            return res

    def reject(self, uid, sid):
        self._set_signal(sid, "rejected", "rejected")
        self.log(uid, "signal", status="rejected", message=f"signal {sid} rejected")

    # --- trade journal: the order rows carry the broker's position id; its fill and close come as broker events ---
    def trades(self, limit=50):
        """Executed trades, newest first: plan (signal / ticket), fill, current or final stop and target, close, P/L, R."""
        with closing(self._conn()) as c:
            opens = [dict(r) for r in c.execute("SELECT id, t, kind, symbol, side, status, message, client_id, data FROM trade_log "
                                                "WHERE kind IN ('signal', 'manual') AND data LIKE '%\"position_id\": %' "
                                                "ORDER BY id DESC LIMIT ?", (limit,))]
            evs = [dict(r) for r in c.execute("SELECT t, status, message, data FROM trade_log WHERE kind='event' AND data LIKE '%\"position\": %' "
                                              "ORDER BY id")]
            sigs = {r["id"]: dict(r) for r in c.execute("SELECT id, t_entry, entry, stop, target, data FROM trade_signals")}
        by_pos = {}
        for e in evs:
            pid = (json.loads(e["data"] or "{}")).get("position")
            if pid:
                by_pos.setdefault(int(pid), []).append(e)
        live = {}
        try:
            st = self.state(max_age=3.0)
            live = {p["id"]: p for p in st.get("positions") or []}
        except (TradeError, MCPError):
            pass
        out = []
        for r in opens:
            d = json.loads(r["data"] or "{}")
            if not d.get("position_id"):
                continue
            out.append(self._trade(int(d["position_id"]), r, d, by_pos.get(int(d["position_id"]), []), sigs, live))
        return out

    def trade(self, pid):
        t = next((x for x in self.trades(500) if x["id"] == int(pid)), None)
        if t is None:
            raise TradeError("No such trade in the journal")
        return t

    @staticmethod
    def _iso(s):
        return int(datetime.fromisoformat(s).timestamp())

    def _trade(self, pid, r, d, evs, sigs, live):
        price = lambda m: float(m.group(1)) if m else None  # noqa: E731
        fill = next((e for e in evs if e["status"] == "filled" and "closed" not in e["message"]), None)
        closes = [e for e in evs if "closed" in e["message"]]  # partial closes each log one; the last one ends the trade
        close = closes[-1] if closes else None
        sid = r["client_id"][4:] if (r["client_id"] or "").startswith("sig-") else None
        sig = sigs.get(sid) if sid else None
        lp = live.get(pid)
        entry = (lp or {}).get("entry") or (price(re.search(r"@ ([0-9.]+)", fill["message"])) if fill else None) or d.get("entry")
        sl = (lp or {}).get("sl") if lp else d.get("sl")
        tp = (lp or {}).get("tp") if lp else d.get("tp")
        plan_sl = d.get("sl")
        t = {"id": pid, "symbol": r["symbol"], "side": r["side"], "dir": "long" if r["side"] == "buy" else "short", "lots": d.get("lots"),
             "source": "signal" if sid else r["kind"], "signal_id": sid, "opened": self._iso(fill["t"]) if fill else self._iso(r["t"]),
             "entry": entry, "sl": sl, "tp": tp, "plan": {"entry": d.get("entry"), "sl": plan_sl, "tp": d.get("tp"), "risk": d.get("risk"),
                                                          "risk_pct": d.get("risk_pct"), "currency": d.get("currency")},
             "status": "open" if lp else ("closed" if close else "unknown"), "closed": None, "exit": None, "pnl": None, "r": None,
             "outcome": None, "ev": json.loads(sig["data"]) if sig and sig.get("data") else None,
             "signal": {k: sig[k] for k in ("t_entry", "entry", "stop", "target")} if sig else None}
        sign = 1 if t["dir"] == "long" else -1
        risk = abs(entry - plan_sl) if entry is not None and plan_sl is not None else None
        if lp:
            t["pnl"] = lp.get("pnl")
            try:
                bid, ask = self.client.price(r["symbol"])
                t["price"] = bid if sign > 0 else ask
                t["r"] = round((t["price"] - entry) * sign / risk, 2) if risk else None
            except (TradeError, MCPError, KeyError, TypeError):
                pass
        elif close:
            t["closed"] = self._iso(close["t"])
            t["exit"] = price(re.search(r"@ ([0-9.]+)", close["message"]))
            pnls = [m for e in closes if (m := re.search(r"closed ([+-][0-9.]+)", e["message"]))]
            t["pnl"] = round(sum(float(m.group(1)) for m in pnls), 2) if pnls else None
            if t["exit"] is not None and risk:
                t["r"] = round((t["exit"] - entry) * sign / risk, 2)
                near = lambda a, b: a is not None and abs(a - b) <= 0.15 * risk  # noqa: E731
                t["outcome"] = "target" if near(tp, t["exit"]) else "stop" if near(sl, t["exit"]) else "closed"
        return t
