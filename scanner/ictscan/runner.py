"""Scan loop: sync candles, run the analysis, persist setups and notifications. Survives restarts and cTrader outages."""
from __future__ import annotations

import logging
import threading
import time
from datetime import datetime, timedelta, timezone

from . import weekly
from .config import (M4H_SYMBOLS, OB_TIMEFRAMES, PARAMS, PB_ALERT, PB_M5_WINDOW, PDS_ENABLED, PDS_TIMEFRAMES, PDS_WINDOW, REFRESH, SCAN_DELAY_SECONDS,
                     SYMBOLS, TIMEFRAMES, WINDOW)
from .data import parse, sync
from .engine import mmxm, orderblocks, pbtheory, pbtheory_live, pdsweep, pdsweep_live
from .engine.context import Context
from .engine.core import atr_series, find_swings, index_at, make_bars, structure
from .engine.mmxm_live import live_setups
from .engine.setups import detect_all
from .engine.smt import PAIRS as SMT_PAIRS, meta_key as smt_meta_key, smt_summary
from .engine.topdown import topdown
from .mcp import MCPUnavailable
from .source import make_client, offline_hint

log = logging.getLogger("ictscan.runner")


class Scanner:
    def __init__(self, store):
        self.store = store
        self.client = make_client()
        self.last_fetch = {}
        self.stop = threading.Event()
        self.scan_now = threading.Event()
        self.pds_synced = {}  # (symbol, tf) → time of the last fetch for the sweep scanner

    def health(self, status, message, **extra):
        h = {"status": status, "message": message, "at": datetime.now(timezone.utc).isoformat(), **extra}
        self.store.set_meta("health", h)
        return h

    def run_live(self, symbols, every=2.0):
        """Keep the Open API spot stream for `symbols` alive (live prices for the dashboard, updated every second).
        Only for clients that support streaming; the desktop MCP source has no push quotes."""
        if not hasattr(self.client, "ensure_live"):
            return
        backoff = every
        while not self.stop.is_set():
            try:
                self.client.ensure_live(symbols)
                backoff = every
            except Exception as e:  # noqa: BLE001 — retry with backoff; the 5-minute scan keeps working regardless
                log.warning("live quotes: %s", e)
                backoff = min(backoff * 2, 60)
            self.stop.wait(backoff)

    def scan_once(self):
        t0 = time.time()
        server_now = parse(self.client.call("get_server_time")["utcTime"])
        new_symbols = {sym for sym in SYMBOLS if self.store.last_bar_t(sym, "m5") is None}
        fetched = 0
        for sym in SYMBOLS:
            for tf in TIMEFRAMES:
                key = f"{sym}:{tf}"
                if REFRESH[tf] == 0 or server_now.timestamp() - self.last_fetch.get(key, 0) >= REFRESH[tf]:
                    fetched += sync(self.client, self.store, sym, tf, server_now)
                    self.last_fetch[key] = server_now.timestamp()

        first_run = not self.store.get_meta("initialized", False)
        last_scan = self.store.get_meta("last_scan")
        quiet_before = server_now.isoformat() if first_run else None
        offline_since = None
        if last_scan and server_now - parse(last_scan) > timedelta(minutes=15):
            offline_since = last_scan
        new_notes, errors = 0, []
        index_bars = {}
        for sym, cfg in SYMBOLS.items():
            try:
                bars = {tf: make_bars(self.store.load_bars(sym, tf, WINDOW[tf]), tf) for tf in TIMEFRAMES}
                if any(len(b) < 50 for b in bars.values()):
                    errors.append(f"{sym}: not enough history yet")
                    continue
                if sym in mmxm.INDICES:
                    index_bars[sym] = bars
                ctx = Context(sym, bars, cfg, PARAMS)
                self.store.save_snapshot(sym, topdown(ctx))
                # A newly added symbol's backfilled history is pre-marked as read, like the first ever scan.
                quiet = server_now.isoformat() if sym in new_symbols else quiet_before
                new_notes += self.store.save_setups(detect_all(ctx), quiet, offline_since)
            except Exception as e:  # one bad symbol must not stop the others
                log.exception("analysis failed for %s", sym)
                errors.append(f"{sym}: {e}")
        if len(index_bars) == len(mmxm.INDICES):  # MMXM needs all three indices for SMT
            try:
                # The first MMXM scan backfills the last 7 days, and a rules change re-scores them; mark that history as
                # read so it does not pop up.
                fresh = self.store.get_meta("mmxm_initialized", False) and \
                    self.store.get_meta("mmxm_rules") == mmxm.RULES_VERSION
                quiet = quiet_before if fresh else server_now.isoformat()
                active = self.store.setups(active_only=True, kinds=["MMXM"], limit=500)
                new_notes += self.store.save_setups(live_setups(index_bars, server_now, active=active), quiet, offline_since)
                self.store.set_meta("mmxm_initialized", True)
                self.store.set_meta("mmxm_rules", mmxm.RULES_VERSION)
            except Exception as e:
                log.exception("MMXM analysis failed")
                errors.append(f"MMXM: {e}")
            for pair, syms in SMT_PAIRS.items():
                try:
                    self.store.set_meta(smt_meta_key(pair), smt_summary({s: index_bars[s] for s in syms}, server_now))
                except Exception as e:
                    log.exception("SMT analysis failed (%s)", pair)
                    errors.append(f"SMT {pair}: {e}")
        try:
            new_notes += self.scan_pds(server_now, quiet_before, offline_since, errors)
        except MCPUnavailable:
            raise
        except Exception as e:
            log.exception("PD sweep scan failed")
            errors.append(f"PD sweeps: {e}")
        try:
            new_notes += weekly.maybe_notify(self.store, server_now)
        except Exception as e:
            log.exception("weekly report failed")
            errors.append(f"weekly report: {e}")
        self.store.set_meta("initialized", True)
        self.store.set_meta("last_scan", server_now.isoformat())
        dur = round(time.time() - t0, 1)
        msg = f"Scanned {len(SYMBOLS)} symbols in {dur}s; {fetched} new candles; {new_notes} new notifications"
        if offline_since:
            msg += f"; caught up after downtime since {offline_since}"
        self.health("ok" if not errors else "degraded", msg, errors=errors, last_scan=server_now.isoformat(), duration_s=dur)
        log.info(msg)

    def scan_pds(self, server_now, quiet_before, offline_since, errors):
        """Previous-day high/low sweeps and order blocks (H1/H4) on config.M4H_SYMBOLS, every scan."""
        if not PDS_ENABLED:
            return 0
        day0, _ = pdsweep.day_bounds(server_now)
        board, recs, obs, pbs, pb_recs = [], [], [], [], []
        for sym in M4H_SYMBOLS:
            try:
                for tf in PDS_TIMEFRAMES:
                    if sym in SYMBOLS:
                        break  # the main scan keeps D1/H4/H1/M5 of its own symbols fresh
                    last = self.pds_synced.get((sym, tf))
                    due = {"m5": True, "h4": last is None or server_now - last >= timedelta(minutes=30),
                           "h1": last is None or int(server_now.timestamp()) // 3600 != int(last.timestamp()) // 3600,
                           # D1: once per trading day (after 17:00 NY) and hourly as a fallback
                           "d1": last is None or last < day0 or server_now - last >= timedelta(hours=1)}[tf]
                    if due:
                        sync(self.client, self.store, sym, tf, server_now)
                        self.pds_synced[(sym, tf)] = server_now
                b = {tf: make_bars(self.store.load_bars(sym, tf, PDS_WINDOW[tf]), tf) for tf in PDS_TIMEFRAMES}
                try:
                    obs.append(orderblocks.board_row(sym, M4H_SYMBOLS[sym], {tf: b[tf] for tf in OB_TIMEFRAMES}, b["d1"],
                                                     price=b["m5"][-1].c if b["m5"] else None))
                except Exception as e:
                    log.exception("order blocks failed for %s", sym)
                    errors.append(f"Order blocks {sym}: {e}")
                try:
                    cfg = M4H_SYMBOLS[sym]
                    pbb = {"h4": b["h4"], "h1": b["h1"], "m5": make_bars(self.store.load_bars(sym, "m5", PB_M5_WINDOW), "m5")}
                    if len(pbb["m5"]) > 100 and len(pbb["h1"]) > 30 and len(pbb["h4"]) > 30:
                        zs = pbtheory.run(pbb, cfg["spread"], cfg["cost"], end_t=pbb["m5"][-1].end,
                                          since=server_now - timedelta(days=21))
                        h4st = structure(pbb["h4"], *find_swings(pbb["h4"], 2)).state
                        for z in zs:  # continuation = the zone points the same way as the 4H structure when it formed
                            k = index_at(pbb["h4"], z["formed"])
                            z["with_trend"] = k >= 0 and h4st[k] == z["dir"]
                        atrs = {tf: atr_series(pbb[tf])[-1] for tf in ("h4", "h1")}
                        pbs.append(pbtheory_live.board_row(sym, cfg, zs, pbb["m5"][-1].c, atrs, server_now))
                        pb_recs += pbtheory_live.records(sym, cfg, zs)
                except Exception as e:
                    log.exception("PB theory failed for %s", sym)
                    errors.append(f"PB theory {sym}: {e}")
                row = pdsweep.scan(b["d1"], b["h4"], b["m5"], server_now)
                if row is None:
                    errors.append(f"PD sweeps {sym}: no previous day yet")
                    continue
                br = pdsweep_live.board_row(sym, row)
                board.append(br)
                recs += pdsweep_live.records(br, row)
            except MCPUnavailable:
                raise
            except Exception as e:  # one bad symbol must not stop the others
                log.exception("PD sweeps failed for %s", sym)
                errors.append(f"PD sweeps {sym}: {e}")
        quiet = quiet_before if self.store.get_meta("pds_initialized", False) else server_now.isoformat()
        new = self.store.save_setups(recs, quiet, offline_since)
        self.store.set_meta("pds_board", {"t": server_now.isoformat(), "day_start": day0.isoformat(), "rows": board})
        self.store.set_meta("pds_initialized", True)
        self.store.set_meta("ob_board", {"t": server_now.isoformat(), "rows": obs})
        # PB Theory: the first run backfills three weeks of retests — mark those notifications as read
        pb_quiet = quiet_before if self.store.get_meta("pb_initialized", False) else server_now.isoformat()
        pop = [r for r in pb_recs if r["poi_tf"] in PB_ALERT["tfs"] and (not PB_ALERT["with_trend"] or r["pb"]["with_trend"])]
        new += self.store.save_setups(pop, pb_quiet, offline_since)
        pop_ids = {r["id"] for r in pop}
        self.store.save_setups([r for r in pb_recs if r["id"] not in pop_ids], "9999")  # listed on the tab, no pop-up
        self.store.set_meta("pb_board", {"t": server_now.isoformat(), "rows": pbs})
        self.store.set_meta("pb_initialized", True)
        return new

    def run_forever(self):
        backoff = 30
        while not self.stop.is_set():
            try:
                self.scan_once()
                backoff = 30
                now = time.time()
                wait = 300 - (now % 300) + SCAN_DELAY_SECONDS
            except MCPUnavailable as e:
                self.health("offline", f"{offline_hint()}: {e}")
                log.warning("data source offline: %s", e)
                wait = backoff
                backoff = min(backoff * 2, 300)
            except Exception as e:
                log.exception("scan failed")
                self.health("error", f"Scan failed: {e}")
                wait = backoff
                backoff = min(backoff * 2, 300)
            self.scan_now.wait(wait)
            self.scan_now.clear()
