"""Live IFVG engine: the playbook watched on every market, in Rust.

All markets' candles live inside the Rust engine (`nova-bt --serve`, the backtest code itself). The broker's live 1m
candles stream in (Open API live trend bars); after each closed minute the markets that changed are re-scanned and the
engine reports where the playbook stands (`ifvg::status`: window, levels, per side bias / HTF FVG tap / sweep) and its
trades (an entry on the newest candle = "open"). Every new stage becomes one event (alert feed, phone push):

  bias   the trading window opened and yesterday's daily candle gives the bias
  tap    an HTF FVG in the bias direction was tapped since the trading day began
  sweep  a marked level (Asian / previous day / prior NY session / equal highs-lows) was swept inside the window
  entry  the inversion trigger fired: a trade (→ TradeDesk signal; placed at once in "auto" mode, else awaiting Approve)
  exit   the engine's trade reached its target or stop

Parameters and markets: see PARAMS / MARKETS below (since 2026-12-26 the playbook rule "B · 4H only · entry cap 2.0",
chosen by the user; backtested on NAS100, XAUUSD, US30, US500, forex untested) — the automation runs on demo as a
forward test.
"""
from __future__ import annotations

import json
import logging
import queue
import sqlite3
import subprocess
import threading
import time
from contextlib import closing
from datetime import datetime, timezone

from . import news
from .backtests import find_engine
from .config import M4H_SYMBOLS
from .trading import trading_day

log = logging.getLogger("ictscan.ifvg")

# Live rule since 2026-12-26 (the user's choice, from an AI-lab study): daily bias → the first touch of an untouched 4H FVG
# (≤ 20 days old) since 17:00 NY, the zone holds (no 5m close through its far side) → in the Asian or NY window a marked
# level is swept → a 1–5m candle closes through the leg's newest FVG; entry at most 2× the 1H ATR beyond the zone; stop
# beyond the leg (≥ 1× the 5m ATR); target the nearest 1H swing ≥ 1.5R; 2 trades a day, stop after 2 losses or a win,
# no entries 30 min after CPI/NFP. Backtest 2020-01 → 2026-12 (server, 2026-12-26): NAS100 201 tr, 33.8 % wins, +0.32 R,
# max DD 26 R, 2026 alone −0.52 R (NY +0.40, Asian −0.15); XAUUSD/US30/US500 592 tr −0.20 R (every market negative).
# The AI-lab figure (172 tr, +0.46 R, DD 10 R) stopped at 2026-01-01. The previous live rule ("reaction", until
# 2026-12-26): 94 tr, +0.61 R on the 4 markets — README.
PARAMS = {"windows": "both", "bias": "daily", "bias_body": 0.3, "levels": "h4", "entry_rule": "playbook", "min_grade": "A",
          "h1_trend": False, "zone_min_atr": 0.0, "require_sweep": False, "zone_hold": True, "tap_since": "day",
          "zone_age_days": 20.0,  # the engine keeps 30 days of 5m live (serve.rs KEEP), so a 20-day zone's touches are known
          "zone_max_atr": 2.0,  # entry at most 2× the 1H ATR beyond the 4H FVG
          "sweep_asian": True, "sweep_pd": True, "sweep_ny": True, "sweep_eq": True, "sweep_side": "any", "eq_tol_atr": 0.1,
          "trigger_tf": "auto", "stop": "leg", "min_stop_atr": 1.0, "target": "liquidity", "min_rr": 1.5, "tp_on": "body",
          "max_trades_day": 2, "max_losses_day": 2, "stop_after_win": True, "news": True, "asian_cost_mult": 2.0, "live": True}
HISTORY_DAYS = {"d1": 160, "h4": 90, "h1": 48, "m5": 30, "m1": 3}  # loaded at start (the engine keeps about this much)
# The markets the user trades (2026-12-21): the three US indices, gold and every forex pair.
MARKETS = ["NAS100", "US500", "US30", "XAUUSD", *(s for s, c in M4H_SYMBOLS.items() if c["class"] == "fx")]
REFRESH_DAYS = {"d1": 3, "h4": 2, "h1": 1, "m5": 1}  # re-read from the broker every hour (and after a reconnect)
STAGES = ("bias", "tap", "sweep", "ready", "entry", "exit")
ALERT_STAGES = ("ready", "entry")  # what reaches the alert feed and phones (user, 2026-12-21)
FRESH_S = 300    # an entry is only acted on this soon after its candle closed (a 5m trigger is seen when its 5m closes)
EXPIRE_S = 600   # signals awaiting approval expire
SIDE = {"long": "buy", "short": "sell"}

SCHEMA = """
CREATE TABLE IF NOT EXISTS ifvg_events (id INTEGER PRIMARY KEY AUTOINCREMENT, t TEXT, symbol TEXT, stage TEXT, side TEXT,
    key TEXT UNIQUE, title TEXT, body TEXT, data TEXT, quiet INTEGER DEFAULT 0);
"""


class EngineDown(RuntimeError):
    pass


class Engine:
    """The Rust daemon: one JSON line in, one out."""

    def __init__(self, path):
        self.path, self.proc, self.lock = path, None, threading.Lock()

    def start(self):
        self.proc = subprocess.Popen([self.path, "--serve"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, bufsize=1)

    def call(self, obj):
        with self.lock:
            if self.proc is None or self.proc.poll() is not None:
                raise EngineDown("IFVG engine is not running")
            try:
                self.proc.stdin.write(json.dumps(obj, separators=(",", ":")) + "\n")
                self.proc.stdin.flush()
                line = self.proc.stdout.readline()
            except (OSError, ValueError) as e:
                raise EngineDown(str(e)) from e
            if not line:
                raise EngineDown("IFVG engine stopped")
            res = json.loads(line)
            if res.get("op") == "error":
                raise RuntimeError(res.get("error"))
            return res

    def stop(self):
        if self.proc is not None:
            try:
                self.proc.kill()
            except OSError:
                pass


def fmt(x):
    return f"{x:,.5f}".rstrip("0").rstrip(".") if abs(x) < 10 else f"{x:,.2f}".rstrip("0").rstrip(".")


def ny(t):
    return datetime.fromtimestamp(t, news.NY).strftime("%H:%M")


def taken(res, side, w):
    """No new entry is possible now, exactly as the engine's account rules decide (`ifvg::run`): a trade is running (one
    position per market) or the trading day's limits are reached (trades, losses, a win). After one loss the same setup
    can still trigger again."""
    trs = res.get("trades") or []
    if any(t["outcome"] == "open" for t in trs):
        return True
    day = [t for t in trs if t["t_entry"] >= trading_day(w.get("ws", 0))]
    wins = sum(1 for t in day if t["r"] > 0)
    return (len(day) >= PARAMS["max_trades_day"] or len(day) - wins >= PARAMS["max_losses_day"]
            or (PARAMS["stop_after_win"] and wins > 0))


def ready_text(sym, side, rd):
    """Title and body of an A+ setup waiting for its IFVG."""
    z, leg, swp = rd["zone"], rd.get("leg"), rd.get("sweep")
    zname = f"{z['tf'].upper()} {'bullish' if side == 'long' else 'bearish'} FVG {fmt(z['lo'])}–{fmt(z['hi'])}"
    if leg:  # reaction rule: the manipulation leg made the touch
        return (f"{sym} · {rd['grade']} {side} setup ready — wait for the IFVG",
                f"{zname} first touched {ny(z['tap_t'])} NY by the leg {fmt(leg['p0'])} → {fmt(leg['p1'])}; zone holding"
                + (f"; swept {swp['kind']} {swp['side']} {fmt(swp['level'])}" if swp else "")
                + f". Watch 1–5m for the inversion; stop beyond {fmt(leg['p1'])}.")
    cap = PARAMS.get("zone_max_atr") or 0
    return (f"{sym} · {rd['grade']} {side} setup ready — wait for the IFVG",
            f"{zname} first touched {ny(z['tap_t'])} NY; zone holding"
            + (f"; swept {swp['kind']} {swp['side']} {fmt(swp['level'])} at {ny(swp['t'])} NY" if swp else "")
            + ". Watch 1–5m for a close through the leg's newest FVG"
            + (f" (entry within {cap:g}× the 1H ATR of the zone)" if cap else "")
            + f"; stop beyond the leg's {'low' if side == 'long' else 'high'}.")


def derive(sym, res, now):
    """The events (dicts with a unique key) in one market's scan result."""
    out = []
    st = res.get("status") or {}
    w = st.get("window") or {}
    wname = {"ny": "NY", "asian": "Asian", "day": "Trading-day"}.get(w.get("name"), w.get("name"))
    for side in ("long", "short"):
        s = st.get(side) or {}
        if not s.get("bias") or not w:
            continue
        k = f"{sym}|{w['ws']}|{side}"
        if w.get("active"):
            out.append({"key": f"{k}|bias", "stage": "bias", "side": side, "title": f"{sym} · {wname} window: {side} bias",
                        "body": f"Yesterday's daily candle favours {side}s; watching for the tap, sweep and inversion until {ny(w['we'])} NY."})
        tap = s.get("tap")
        if tap:
            out.append({"key": f"{k}|tap|{tap['t']}", "stage": "tap", "side": side,
                        "title": f"{sym} · {tap['tf'].upper()} FVG tapped ({side})",
                        "body": f"Price reached the {tap['tf'].upper()} FVG {fmt(tap['lo'])}–{fmt(tap['hi'])} at {ny(tap['t'])} NY.",
                        "data": tap})
        sw = s.get("sweep")
        if sw and sw.get("kind"):
            out.append({"key": f"{k}|sweep", "stage": "sweep", "side": side,
                        "title": f"{sym} · {sw['kind']} {sw['side']} swept ({side})",
                        "body": f"{sw['kind'].capitalize()} {sw['side']} {fmt(sw['level'])} taken by the candle closing {ny(sw['t'])} NY — now the inversion trigger.",
                        "data": sw})
        rd = s.get("ready")
        if rd and w.get("active") and not taken(res, side, w):
            z = rd["zone"]
            title, body = ready_text(sym, side, rd)
            out.append({"key": f"{k}|ready|{z['tf']}|{z['formed']}", "stage": "ready", "side": side, "title": title, "body": body,
                        "data": rd})
    for tr in res.get("trades") or []:
        k = f"{sym}|{tr['dir']}|{tr['t_entry']}"
        rr = abs(tr["target"] - tr["entry"]) / max(abs(tr["entry"] - tr["stop"]), 1e-12)
        if tr["outcome"] == "open":
            if tr["t_entry"] >= now - FRESH_S:
                out.append({"key": f"{k}|entry", "stage": "entry", "side": tr["dir"],
                            "title": f"{sym} · IFVG {tr['dir']} entry",
                            "body": f"{SIDE[tr['dir']].capitalize()} at {fmt(tr['entry'])}, stop {fmt(tr['stop'])}, target {fmt(tr['target'])} ({rr:.1f}R).",
                            "data": tr})
        elif tr.get("t_exit") and tr["t_exit"] >= now - FRESH_S:
            won = tr["outcome"] == "target"
            out.append({"key": f"{k}|exit", "stage": "exit", "side": tr["dir"],
                        "title": f"{sym} · IFVG {tr['dir']} {'target hit' if won else 'stopped'} ({tr['r']:+.2f}R)",
                        "body": f"Entry {fmt(tr['entry'])} at {ny(tr['t_entry'])} NY → {fmt(tr['exit'])}.", "data": tr})
    return out


class LiveIFVG:
    def __init__(self, db_path, charts, client, desk=None, on_event=None, markets=None, engine_path=None):
        self.db_path, self.charts, self.client, self.desk = db_path, charts, client, desk
        self.on_event = on_event or (lambda ev: None)
        self.markets = list(markets or MARKETS)
        self.engine_path = engine_path or find_engine()
        self.engine = None
        self.q = queue.Queue()
        self.state = {}        # symbol → latest scan result (+ "t")
        self.day_open = {}     # symbol → today's open (first minute after 17:00 New York)
        self.day_t = {}        # symbol → the trading day day_open belongs to
        self.last_close = {}   # symbol → last closed 1m close
        self.scanned = set()   # markets scanned since start (their first scan only records, it does not alert)
        self.info = {"status": "starting", "loaded": 0, "markets": len(self.markets), "last_scan": None, "scan_ms": None, "error": None}
        self.refresh_at, self.connects = {}, None
        self.executor = queue.Queue()
        self.ready_since = {}  # (symbol, side, zone tf, zone formed) → first seen ready (unix)
        self.ready_lock = threading.Lock()
        with closing(self._conn()) as c, c:
            c.executescript(SCHEMA)
            # the feed only carries the live rule's A+ setups: earlier stage alerts and other rules' entries go silent
            c.execute(f"UPDATE ifvg_events SET quiet=1 WHERE quiet=0 AND stage NOT IN ({','.join('?' * len(ALERT_STAGES))})", ALERT_STAGES)
            for r in c.execute("SELECT id, data FROM ifvg_events WHERE quiet=0 AND stage='entry'").fetchall():
                if ((json.loads(r["data"] or "{}") or {}).get("ev") or {}).get("rule") != PARAMS["entry_rule"]:
                    c.execute("UPDATE ifvg_events SET quiet=1 WHERE id=?", (r["id"],))

    def _conn(self):
        c = sqlite3.connect(self.db_path, timeout=30)
        c.row_factory = sqlite3.Row
        return c

    # --- lifecycle ---
    def start(self):
        if not self.engine_path:
            self.info.update(status="off", error="backtest engine (nova-bt) not installed")
            log.warning("IFVG live engine off: nova-bt not installed")
            return
        threading.Thread(target=self._run, name="ifvg-live", daemon=True).start()
        threading.Thread(target=self._orders, name="ifvg-orders", daemon=True).start()

    def _run(self):
        backoff = 5
        while True:
            try:
                self._boot()
                self._loop()
            except Exception as e:  # noqa: BLE001 — restart the engine and reload; the status shows the reason
                log.exception("IFVG live engine failed")
                self.info.update(status="error", error=str(e)[:200])
                if self.engine:
                    self.engine.stop()
                time.sleep(backoff)
                backoff = min(backoff * 2, 300)

    def _boot(self):
        self.info.update(status="loading", loaded=0, error=None)
        while True:
            try:
                self.client.ensure_connected()
                break
            except Exception as e:  # noqa: BLE001
                self.info.update(status="waiting for cTrader", error=str(e)[:200])
                time.sleep(10)
        self.engine = Engine(self.engine_path)
        self.engine.start()
        self.engine.call({"op": "config", "params": PARAMS, "events": news.events(int(time.time()) - 86400 * 200),
                          "markets": {s: {"spread": M4H_SYMBOLS[s]["spread"], "cost": M4H_SYMBOLS[s]["cost"]} for s in self.markets
                                      if s in M4H_SYMBOLS}})
        if self._on_bar not in self.client.bar_listeners:
            self.client.watch_m1(self.markets, self._on_bar)
        self.scanned = set()
        now = int(time.time())
        for i, sym in enumerate(self.markets):
            for tf, days in HISTORY_DAYS.items():
                self._send_history(sym, tf, now - days * 86400, now)
            self.info["loaded"] = i + 1
        self.connects = self.client.connects
        self.info.update(status="live", error=None)
        self._scan(self.markets, int(time.time()) // 60 * 60)
        log.info("IFVG live engine ready: %d markets", len(self.markets))

    def _send_history(self, sym, tf, start, end):
        rows = []
        for batch in self.charts.history_batches(sym, tf, start, end):
            rows += [list(r) for r in batch]
        if not rows:
            return
        self.engine.call({"op": "bars", "symbol": sym, "tf": tf, "rows": rows})
        if tf == "m1":
            self.last_close[sym] = rows[-1][4]
            ds = trading_day()
            first = next((r for r in rows if r[0] >= ds), None)
            if first and self.day_t.get(sym) != ds:  # the day's open = its first minute (the broker's forming daily candle is
                self.day_open[sym], self.day_t[sym] = first[1], ds  # not always served at the start of the week)

    def _day_tick(self, sym, b):
        ds = trading_day(b["t"])
        if b["t"] >= ds and self.day_t.get(sym) != ds:
            self.day_open[sym], self.day_t[sym] = b["o"], ds

    # --- live loop ---
    def _on_bar(self, sym, bar):
        """Reader thread of the Open API connection: only queue the closed minute."""
        self.q.put((sym, bar))

    def _loop(self):
        refresh_i = 0
        while True:
            try:
                first = self.q.get(timeout=1.0)
            except queue.Empty:
                first = None
            self.client.flush_m1()
            if first is None:
                # one market's history re-read per pass, so every market is refreshed about once an hour
                if self.client.connects != self.connects:
                    self.connects = self.client.connects
                    self._backfill()
                if time.time() >= self.refresh_at.get("next", 0):
                    sym = self.markets[refresh_i % len(self.markets)]
                    refresh_i += 1
                    now = int(time.time())
                    for tf, days in REFRESH_DAYS.items():
                        self._send_history(sym, tf, now - days * 86400, now)
                    self.refresh_at["next"] = time.time() + 3600 / len(self.markets)
                continue
            bars = [first]
            while True:  # every market closing the same minute: one engine round
                try:
                    bars.append(self.q.get_nowait())
                except queue.Empty:
                    break
            syms = []
            for sym, b in bars:
                self.engine.call({"op": "m1", "symbol": sym, "bar": [b["t"], b["o"], b["h"], b["l"], b["c"], b["v"]]})
                self.last_close[sym] = b["c"]
                self._day_tick(sym, b)
                if sym not in syms:
                    syms.append(sym)
            self._scan(syms, max(b["t"] for _, b in bars) + 60)

    def _backfill(self):
        """After a reconnect: re-read the last hours of every market (minutes may have been missed)."""
        now = int(time.time())
        for sym in self.markets:
            for tf in ("m1", "m5", "h1"):
                self._send_history(sym, tf, now - 6 * 3600, now)
        log.info("IFVG live engine: candles re-read after a reconnect")

    def _scan(self, syms, now):
        res = self.engine.call({"op": "scan", "symbols": syms, "now": now, "since": now - 2 * 86400})
        self.info.update(last_scan=now, scan_ms=round(res.get("ms", 0), 1))
        for sym, r in (res.get("markets") or {}).items():
            r["t"] = now
            self.state[sym] = r
            first = sym not in self.scanned
            self.scanned.add(sym)
            for ev in derive(sym, r, now):
                # only the A+ setup waiting for its IFVG and the entry notify; the other stages are recorded silently
                self._event(sym, ev, quiet=ev["stage"] not in ALERT_STAGES or (first and ev["stage"] != "entry"))

    def _event(self, sym, ev, quiet=False):
        with closing(self._conn()) as c, c:
            try:
                eid = c.execute("INSERT INTO ifvg_events (t, symbol, stage, side, key, title, body, data, quiet) VALUES (?,?,?,?,?,?,?,?,?)",
                                (datetime.now(timezone.utc).isoformat(), sym, ev["stage"], ev["side"], ev["key"], ev["title"], ev["body"],
                                 json.dumps(ev.get("data")), int(quiet))).lastrowid
            except sqlite3.IntegrityError:
                return None
        ev = {**ev, "id": eid, "symbol": sym}
        if not quiet:
            try:
                self.on_event(ev)
            except Exception:  # noqa: BLE001
                log.exception("IFVG event handler failed")
        if ev["stage"] == "entry" and self.desk is not None and (mode := self.desk.settings()["signals"]) != "off":
            tr = ev["data"]
            sig = {"id": f"ifvg:{sym}:{tr['dir']}:{tr['t_entry']}", "strategy": "ifvg", "symbol": sym, "dir": tr["dir"],
                   "t_entry": tr["t_entry"], "entry": tr["entry"], "stop": tr["stop"], "target": tr["target"],
                   "expires_at": tr["t_entry"] + EXPIRE_S, "data": tr.get("ev")}
            if self.desk.add_signal(sig) and mode == "auto":
                self.executor.put(sig["id"])
        return eid

    def _orders(self):
        """Auto mode: places new signals one at a time, off the scan thread (an order can take seconds)."""
        while True:
            sid = self.executor.get()
            try:
                res = self.desk.approve(None, sid)
                self.desk.notify(f"Auto-placed {sid.split(':')[1]} {res.get('side')} {res.get('lots')} lots ({res.get('status')})", sid.split(":")[1])
            except Exception as e:  # noqa: BLE001 — the desk already logged the refusal
                self.desk.notify(f"Signal not placed ({sid.split(':')[1]}): {e}", sid.split(":")[1])

    # --- reads ---
    def events(self, after_id=0, limit=60, symbol=None):
        q = "SELECT id, t, symbol, stage, side, title, body, data FROM ifvg_events WHERE id>? AND quiet=0"
        args = [after_id]
        if symbol:
            q += " AND symbol=?"
            args.append(symbol)
        with closing(self._conn()) as c:
            rows = [dict(r) for r in c.execute(q + " ORDER BY id DESC LIMIT ?", (*args, limit))]
        for r in rows:
            r["data"] = json.loads(r["data"]) if r["data"] else None
        return rows

    def analysis(self, sym):
        """The terminal's setup card for one market: the live rule's checks now, numbered as in the trade screenshots."""
        return self._analysis_reaction(sym) if PARAMS["entry_rule"] == "reaction" else self._analysis_playbook(sym)

    def _analysis_playbook(self, sym):
        """The playbook rule's nine checks (the user's if/then list, 2026-12-26); 5–8 are set at the entry."""
        r = self.state.get(sym)
        st = (r or {}).get("status") or {}
        w = st.get("window") or {}
        items = []

        def add(id_, label, status, detail, hl=None, tf=None):
            items.append({"id": id_, "label": label, "status": status, "detail": detail, "highlight": hl, "tf": tf})

        if not r:
            note = "The live IFVG engine is loading this market." if self.info["status"] in ("starting", "loading") else "No data for this market yet."
            return {"symbol": sym, "bias": None, "score": None, "checklist": [], "as_of": None, "note": note}
        wname = {"ny": "NY", "asian": "Asian", "day": "Trading-day"}.get(w.get("name"), "")
        when = f"{wname} window {ny(w['ws'])}–{ny(w['we'])} NY" + (" (open now)" if w.get("active") else " (next)") if w else "—"
        side = next((s for s in ("long", "short") if (st.get(s) or {}).get("bias")), None)
        s = st.get(side) or {} if side else {}
        tr = next((t for t in r.get("trades") or [] if t["outcome"] == "open" and t["dir"] == side), None)
        ev = (tr or {}).get("ev") or {}
        su = s.get("setup") if side else None
        zdir = "bullish" if side == "long" else "bearish"
        low_high = "low" if side != "short" else "high"
        add("bias", "1 · Daily bias", "pass" if side else "fail",
            f"Yesterday's close {'above' if side == 'long' else 'below'} the close before it → {side}s only · {when}" if side
            else f"No bias: yesterday's daily candle is indecision or both ways · {when}", tf="d1")
        z = ev.get("zone") or (su or {}).get("zone") or (s.get("tap") and {**s["tap"], "tap_t": s["tap"]["t"]})
        add("zone", f"2 · First touch of an untouched 4H FVG (≤ {PARAMS['zone_age_days']:g} days old)", "pass" if z else "fail",
            f"{z['tf'].upper()} {zdir} FVG {fmt(z['lo'])}–{fmt(z['hi'])}, formed {ny(z['formed'])}, first touched {ny(z['tap_t'])} NY" if z
            else f"Waiting for price to touch an untouched 4H {zdir} FVG since 17:00 NY",
            {"type": "zone", "low": z["lo"], "high": z["hi"], "dir": zdir, "label": f"{z['tf'].upper()} FVG"} if z else None, "h4")
        held = bool(tr) or bool(su and su.get("held"))
        far = (z["lo"] if side == "long" else z["hi"]) if z else None
        add("hold", "3 · Zone holds", "pass" if held and z else "fail",
            f"No 5m close {'below' if side == 'long' else 'above'} {fmt(far)} since the touch" if held and z
            else (f"A 5m candle closed beyond {fmt(far)}: the zone failed — skip" if su and z else "—"), None, "m5")
        swp = ev.get("sweep") or (su or {}).get("sweep") or (s.get("sweep") if w.get("active") else None)
        add("sweep", "4 · Liquidity swept in the window", "pass" if swp and swp.get("kind") else "fail",
            f"{swp['kind'].capitalize()} {swp['side']} {fmt(swp['level'])} swept" + (f" at {ny(swp['t'])} NY" if swp.get("t") else "")
            if swp and swp.get("kind") else "Waiting for the Asian / previous-day / prior-NY / equal high-low to be swept",
            {"type": "level", "price": swp["level"], "label": f"{swp['kind']} {swp['side']}"} if swp and swp.get("kind") else None, "m5")
        g = ev.get("gap") or {}
        add("trigger", "5 · IFVG entry (1–5m)", "pass" if tr else "fail",
            f"{g.get('tf_secs', 0) // 60}m FVG {fmt(g['lo'])}–{fmt(g['hi'])} closed through → {side} {fmt(tr['entry'])} at {ny(tr['t_entry'])} NY"
            if tr and g.get("lo") is not None else "Waiting for a 1–5m close through the leg's newest FVG",
            {"type": "position", "entry": tr["entry"], "stop": tr["stop"], "target": tr["target"], "dir": tr["dir"]} if tr else None, "m1")
        cap, dist = PARAMS.get("zone_max_atr") or 0, ev.get("dist") or {}
        add("dist", f"6 · Entry within {cap:g}× the 1H ATR of the zone", "pass" if tr else "info",
            f"{dist['atr']:.2f}× the 1H ATR beyond the zone (max {cap:g}×)" if tr and dist.get("atr") is not None
            else f"Checked at the entry: more than {cap:g}× the 1H ATR away from the zone = skip")
        sr, leg = ev.get("stop_rule") or {}, ev.get("leg") or {}
        add("stop", "7 · Stop beyond the sweep leg", "pass" if tr else "info",
            f"{fmt(tr['stop'])} (leg {low_high} {fmt(leg['p1'])} incl. spread" + (f", widened to {PARAMS['min_stop_atr']:g}× the 5m ATR)" if sr.get("floored") else ")")
            if tr and leg.get("p1") is not None else f"Set at the entry: beyond the leg's {low_high}, at least {PARAMS['min_stop_atr']:g}× the 5m ATR")
        rr = abs(tr["target"] - tr["entry"]) / max(abs(tr["entry"] - tr["stop"]), 1e-12) if tr else None
        add("target", "8 · Target 1H liquidity", "pass" if tr else "info",
            f"{fmt(tr['target'])} · {rr:.1f}R" if tr else f"Set at the entry: the nearest untaken 1H swing at least {PARAMS['min_rr']:g}R away")
        day = [t for t in r.get("trades") or [] if w and t["t_entry"] >= trading_day(w["ws"])]
        wins = sum(1 for t in day if t["outcome"] != "open" and t["r"] > 0)
        losses = sum(1 for t in day if t["outcome"] != "open" and t["r"] <= 0)
        blocked = side is not None and w and not tr and taken(r, side, w)
        add("limits", "9 · Day limits", "fail" if blocked else "pass",
            f"Today: {len(day)} trade{'s' if len(day) != 1 else ''}, {wins} win, {losses} loss (max {PARAMS['max_trades_day']} trades, stop after "
            f"{PARAMS['max_losses_day']} losses or a win) · no entries 30 min after CPI/NFP · account stop at the daily loss limit")
        scored = [i for i in items if i["status"] in ("pass", "fail")]
        score = round(100 * sum(i["status"] == "pass" for i in scored) / len(scored)) if scored else None
        ready = s.get("ready") and w.get("active") and not taken(r, side, w)
        stage = "trade running" if tr else "A+ ready — wait for the IFVG" if ready else None
        return {"symbol": sym, "bias": {"long": "bullish", "short": "bearish"}.get(side), "score": score, "checklist": items,
                "as_of": datetime.fromtimestamp(r["t"], timezone.utc).isoformat(), "stage": stage,
                "note": "IFVG playbook rule (4H only, entry cap 2× ATR), live from the Rust engine — the same checks as the alerts and the trade screenshots."}

    def _analysis_reaction(self, sym):
        """The terminal's setup card for one market: the reaction rule's eight checks now (the trade screenshot's numbering);
        steps 7–8 are set at the entry."""
        r = self.state.get(sym)
        st = (r or {}).get("status") or {}
        w = st.get("window") or {}
        items = []

        def add(id_, label, status, detail, hl=None, tf=None):
            items.append({"id": id_, "label": label, "status": status, "detail": detail, "highlight": hl, "tf": tf})

        if not r:
            note = "The live IFVG engine is loading this market." if self.info["status"] in ("starting", "loading") else "No data for this market yet."
            return {"symbol": sym, "bias": None, "score": None, "checklist": [], "as_of": None, "note": note}
        wname = {"ny": "NY", "asian": "Asian", "day": "Trading-day"}.get(w.get("name"), "")
        when = f"{wname} window {ny(w['ws'])}–{ny(w['we'])} NY" + (" (open now)" if w.get("active") else " (next)") if w else "—"
        side = next((s for s in ("long", "short") if (st.get(s) or {}).get("bias")), None)
        s = st.get(side) or {} if side else {}
        tr = next((t for t in r.get("trades") or [] if t["outcome"] == "open" and t["dir"] == side), None)
        ev = (tr or {}).get("ev") or {}
        su = (s.get("setup") if side else None) or ({"zone": ev.get("zone"), "leg": ev.get("leg"), "sweep": ev.get("sweep"), "held": True,
                                                     "grade": ev.get("grade")} if tr else None)
        zdir = "bullish" if side == "long" else "bearish"
        min_atr = PARAMS.get("zone_min_atr") or 0
        add("bias", "1 · Daily bias", "pass" if side else "fail",
            f"Yesterday's close {'above' if side == 'long' else 'below'} the close before it → {side}s · {when}" if side
            else f"No bias: yesterday's daily candle is indecision or both ways · {when}", tf="d1")
        z = (su or {}).get("zone")
        size = f" · {z['size_atr']:.1f}× ATR" if z and z.get("size_atr") else ""
        add("zone", f"2 · Obvious 4H FVG (≥ {min_atr:g}× ATR)", "pass" if z else "fail",
            f"{z['tf'].upper()} {zdir} FVG {fmt(z['lo'])}–{fmt(z['hi'])}{size}, formed {ny(z['formed'])} NY" if z
            else f"Waiting for the leg to reach an untouched 4H {zdir} FVG at least {min_atr:g}× the 4H ATR tall",
            {"type": "zone", "low": z["lo"], "high": z["hi"], "dir": zdir, "label": f"{z['tf'].upper()} FVG"} if z else None, "h4")
        leg = (su or {}).get("leg")
        add("touch", "3 · First touch, made by the leg", "pass" if z else "fail",
            f"First touched {ny(z['tap_t'])} NY by the leg {fmt(leg['p0'])} → {fmt(leg['p1'])}" if z and leg else "—",
            {"type": "level", "price": leg["p1"], "label": "leg low" if side == "long" else "leg high"} if leg else None, "m5")
        held = bool(su and su.get("held"))
        far = (z["lo"] if side == "long" else z["hi"]) if z else None
        add("hold", "4 · Zone holds", "pass" if held and z else "fail",
            f"No 5m close {'below' if side == 'long' else 'above'} {fmt(far)} since the touch" if held and z
            else (f"A 5m candle closed beyond {fmt(far)}: the zone failed" if su and z else "—"), None, "m5")
        swp = (su or {}).get("sweep")
        add("sweep", "5 · Liquidity swept by the leg (A+)", "pass" if swp else "fail",
            f"{swp['kind'].capitalize()} {swp['side']} {fmt(swp['level'])} taken by the leg" if swp
            else ("The leg has not taken a marked level or a recent 15m swing yet" if su else "—"),
            {"type": "level", "price": swp["level"], "label": f"{swp['kind']} {swp['side']}"} if swp else None, "m5")
        rr = abs(tr["target"] - tr["entry"]) / max(abs(tr["entry"] - tr["stop"]), 1e-12) if tr else None
        g = ev.get("gap") or {}
        add("trigger", "6 · IFVG entry (1–5m)", "pass" if tr else "fail",
            f"{g.get('tf_secs', 0) // 60}m IFVG {fmt(g['lo'])}–{fmt(g['hi'])} closed through → {side} {fmt(tr['entry'])} at {ny(tr['t_entry'])} NY"
            if tr and g.get("lo") is not None else ("Waiting for the highest 1–5m FVG of the leg to be inverted" if su else "—"),
            {"type": "position", "entry": tr["entry"], "stop": tr["stop"], "target": tr["target"], "dir": tr["dir"]} if tr else None, "m1")
        add("stop", "7 · Stop beyond the leg", "pass" if tr else "info",
            f"{fmt(tr['stop'])} (leg {fmt(leg['p1'])} incl. spread, at least {PARAMS['min_stop_atr']:g}× the 5m ATR)" if tr and leg
            else f"Set at the entry: beyond the leg's {'low' if side != 'short' else 'high'}, at least {PARAMS['min_stop_atr']:g}× the 5m ATR")
        add("target", "8 · Target 1H liquidity", "pass" if tr else "info",
            f"{fmt(tr['target'])} · {rr:.1f}R" if tr else f"Set at the entry: the nearest untaken 1H swing at least {PARAMS['min_rr']:g}R away")
        scored = [i for i in items if i["status"] in ("pass", "fail")]
        score = round(100 * sum(i["status"] == "pass" for i in scored) / len(scored)) if scored else None
        stage = "trade running" if tr else "A+ ready — wait for the IFVG" if s.get("ready") and not taken(r, side, w) else None
        return {"symbol": sym, "bias": {"long": "bullish", "short": "bearish"}.get(side), "score": score, "checklist": items,
                "as_of": datetime.fromtimestamp(r["t"], timezone.utc).isoformat(), "stage": stage,
                "note": "IFVG reaction rule, live from the Rust engine — the same eight checks as the alerts and the trade screenshots."}

    def setups(self, now=None):
        """The A+ setups valid right now, newest first: waiting for the IFVG ("ready"), or triggered with the engine's trade
        still running ("entry"). An invalidated setup (zone broke, window over, trade closed) is simply not listed."""
        now = now or time.time()
        out, keep = [], set()
        for sym in self.markets:
            r = self.state.get(sym)
            if not r:
                continue
            st = r.get("status") or {}
            w = st.get("window") or {}
            for tr in r.get("trades") or []:
                if tr["outcome"] == "open" and (tr.get("ev") or {}).get("rule") == PARAMS["entry_rule"]:
                    rr = abs(tr["target"] - tr["entry"]) / max(abs(tr["entry"] - tr["stop"]), 1e-12)
                    out.append({"kind": "entry", "symbol": sym, "side": tr["dir"], "grade": tr["ev"].get("grade") or "A+", "t": tr["t_entry"],
                                "title": f"{sym} · {tr['ev'].get('grade') or 'A+'} {tr['dir']} entry — trade running",
                                "body": f"{SIDE[tr['dir']].capitalize()} at {fmt(tr['entry'])}, stop {fmt(tr['stop'])}, target "
                                        f"{fmt(tr['target'])} ({rr:.1f}R), since {ny(tr['t_entry'])} NY."})
            for side in ("long", "short"):
                s = st.get(side) or {}
                rd = s.get("ready")
                if not (rd and s.get("bias") and w.get("active") and not taken(r, side, w)):
                    continue
                key = (sym, side, rd["zone"]["tf"], rd["zone"]["formed"])
                keep.add(key)
                title, body = ready_text(sym, side, rd)
                with self.ready_lock:
                    since = self.ready_since.setdefault(key, now)
                out.append({"kind": "ready", "symbol": sym, "side": side, "grade": rd["grade"], "t": since, "title": title, "body": body})
        with self.ready_lock:
            for k in set(self.ready_since) - keep:
                del self.ready_since[k]
        for x in out:
            x["t"] = datetime.fromtimestamp(x["t"], timezone.utc).isoformat()
        return sorted(out, key=lambda x: x["t"], reverse=True)

    def board(self):
        """Every market's playbook stage now (for the scanner card): furthest stage reached per market."""
        rank = {"none": 0, "bias": 1, "tap": 2, "sweep": 3, "ready": 4, "entry": 5}
        out = []
        for sym in self.markets:
            r = self.state.get(sym)
            if not r:
                continue
            st = r.get("status") or {}
            w = st.get("window") or {}
            best = {"stage": "none", "side": None}
            for side in ("long", "short"):
                s = st.get(side) or {}
                if not s.get("bias"):
                    continue
                stage = ("ready" if s.get("ready") and w.get("active") and not taken(r, side, w) else
                         "sweep" if s.get("sweep") and s["sweep"].get("kind") and w.get("active") else "tap" if s.get("tap") else "bias")
                if rank[stage] > rank[best["stage"]]:
                    best = {"stage": stage, "side": side}
            if any(t["outcome"] == "open" for t in r.get("trades") or []):
                tr = next(t for t in r["trades"] if t["outcome"] == "open")
                best = {"stage": "entry", "side": tr["dir"]}
            out.append({"symbol": sym, **best, "window": w.get("name"), "active": bool(w.get("active")), "t": r["t"]})
        return sorted(out, key=lambda x: (-rank[x["stage"]], x["symbol"]))
