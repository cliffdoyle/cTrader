"""Semi-automatic signals: the IFVG playbook (the Rust backtest engine itself, in live mode) run on NAS100 once a minute
inside its trading windows. A trade the engine reports as still open whose entry is the newest closed candle becomes a
signal awaiting the admin's approval on the Automation page (TradeDesk.approve places it at the market with the
signal's stop and target at the default risk). Nothing is ever placed without that click.

Parameters = the best tested version (backtest job 6c3a0131f8c3: 1–5m trigger, leg stop, 1H liquidity target ≥ 1.5R;
NAS100 2020→2026 674 trades +0.124 R, PF 1.15 — below the platform's own pass bar, so treat signals as a forward test).
"""
from __future__ import annotations

import json
import logging
import subprocess
import threading
import time
from datetime import datetime

from . import news
from .backtests import find_engine, near_ifvg_window
from .config import M4H_SYMBOLS

log = logging.getLogger("ictscan.signals")

SYMBOL = "NAS100"
STRATEGY = "ifvg"
PARAMS = {"windows": "both", "bias": "daily", "bias_body": 0.3, "levels": "all", "tap_since": "day", "zone_age_days": 20.0,
          "sweep_asian": True, "sweep_pd": True, "sweep_ny": True, "sweep_eq": True, "sweep_side": "any", "eq_tol_atr": 0.1,
          "trigger_tf": "auto", "stop": "leg", "min_stop_atr": 0.0, "target": "liquidity", "min_rr": 1.5, "tp_on": "body",
          "max_trades_day": 2, "max_losses_day": 2, "stop_after_win": True, "news": True, "asian_cost_mult": 2.0, "live": True}
HISTORY_DAYS = {"d1": 90, "h4": 60, "h1": 35, "m5": 14, "m1": 2}  # candles sent to the engine per timeframe
TF_SEC = {"d1": 86400, "h4": 14400, "h1": 3600, "m5": 300, "m1": 60}
FRESH_S = 180   # an open trade becomes a signal only if its entry is this recent
EXPIRE_S = 600  # a signal not approved within this time expires


def in_window(t):
    """Inside an IFVG trading window (Asian 20:00–00:00, NY 08:30–12:00 New York) or just after one ends."""
    local = datetime.fromtimestamp(t, news.NY)
    m = local.hour * 60 + local.minute
    return 20 * 60 <= m < 24 * 60 or 8 * 60 + 30 <= m <= 12 * 60 + 2 or m <= 2


class SignalRunner:
    def __init__(self, desk, charts, engine=None):
        self.desk, self.charts = desk, charts
        self.engine = engine or find_engine()
        self.last = {"t": None, "status": "idle", "message": ""}

    def start(self):
        if not self.engine:
            log.warning("signals off: backtest engine not installed")
            return
        threading.Thread(target=self._loop, name="signals", daemon=True).start()

    def _loop(self):
        while True:
            now = time.time()
            time.sleep(60 - now % 60 + 8)  # 8 s after each minute closes (the 1m trigger candle is final by then)
            t = int(time.time())
            if self.desk.settings()["signals"] != "approve" or not in_window(t):
                continue
            try:
                self.run_once(t)
            except Exception as e:  # noqa: BLE001 — keep the loop alive; the status shows the problem
                log.exception("signal run failed")
                self.last = {"t": t, "status": "error", "message": str(e)[:200]}

    def request(self, now):
        """The engine request: closed candles only (the forming one would repaint)."""
        tfs = {}
        for tf, days in HISTORY_DAYS.items():
            rows = []
            for batch in self.charts.history_batches(SYMBOL, tf, now - days * 86400, now):
                rows += [list(r) for r in batch if r[0] + TF_SEC[tf] <= now and (tf != "m1" or near_ifvg_window(r[0]))]
            tfs[tf] = rows
        cfg = M4H_SYMBOLS[SYMBOL]
        return {"strategy": STRATEGY, "params": PARAMS, "risk_pct": 1.0, "mc_runs": 0, "seed": 7, "events": news.events(now - 86400 * 120),
                "markets": [{"symbol": SYMBOL, "spread": cfg["spread"], "cost": cfg["cost"], "tfs": tfs}]}

    def run_once(self, now):
        req = self.request(now)
        if len(req["markets"][0]["tfs"]["m5"]) < 100:
            self.last = {"t": now, "status": "no data", "message": "not enough candles"}
            return []
        out = subprocess.run([self.engine], input=json.dumps(req, separators=(",", ":")).encode(), capture_output=True, timeout=120)
        if out.returncode != 0:
            raise RuntimeError(f"engine error: {out.stderr.decode(errors='replace')[:200]}")
        trades = json.loads(out.stdout)["trades"]
        new = []
        for tr in trades:
            if tr["outcome"] != "open" or tr["t_entry"] < now - FRESH_S:
                continue
            sig = {"id": f"{STRATEGY}:{SYMBOL}:{tr['dir']}:{tr['t_entry']}", "strategy": STRATEGY, "symbol": SYMBOL, "dir": tr["dir"],
                   "t_entry": tr["t_entry"], "entry": tr["entry"], "stop": tr["stop"], "target": tr["target"],
                   "expires_at": tr["t_entry"] + EXPIRE_S, "data": tr.get("ev")}
            if self.desk.add_signal(sig):
                new.append(sig)
                rr = abs(tr["target"] - tr["entry"]) / abs(tr["entry"] - tr["stop"])
                self.desk.notify(f"IFVG {tr['dir']} signal {SYMBOL}: entry {tr['entry']}, SL {tr['stop']}, TP {tr['target']} "
                                 f"({rr:.1f}R) — approve on the Automation page within 10 min", SYMBOL)
        self.last = {"t": now, "status": "ok", "message": f"{len(new)} new signal(s)" if new else "no new signal"}
        return new
