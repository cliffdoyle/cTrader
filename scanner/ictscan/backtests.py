"""Backtest jobs for the terminal: load candle history, run the Rust engine (backtester/ → nova-bt), keep the result.

One worker thread runs jobs one after another (the droplet has one CPU). The engine binary is looked up in
ICTSCAN_BT_BIN, /app/bin/nova-bt (Docker image) or scanner/backtester/target/release/nova-bt[.exe] (local build).
"""
from __future__ import annotations

import json
import logging
import os
import queue
import subprocess
import threading
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path

from .config import M4H_SYMBOLS

log = logging.getLogger("ictscan.backtests")

TFS = ("m5", "m15", "m30", "h1", "h4", "d1")
MAX_CANDLES = 1_500_000  # whole request; candles are streamed in batches and the engine keeps ≈ 60–110 B each (container: 384 MB)
STRATEGIES = {
    "fib75": {
        "name": "Fib 75 (range retracement)",
        "about": "Break of structure by a candle body → impulse leg = range → limit at the 75% retracement (optionally only with an "
                 "FVG on that level) → stop beyond the range, target the opposite end (≈ 3R).",
        "params": {
            "entry_level": {"label": "Entry retracement", "type": "number", "default": 0.75, "min": 0.3, "max": 0.95, "step": 0.005},
            "require_fvg": {"label": "Require FVG at entry", "type": "bool", "default": True},
            "fvg_tolerance": {"label": "FVG tolerance (× range)", "type": "number", "default": 0.05, "min": 0, "max": 0.3, "step": 0.01},
            "swing_n": {"label": "Swing strength (candles each side)", "type": "int", "default": 3, "min": 1, "max": 10},
            "min_range_atr": {"label": "Min range (× ATR)", "type": "number", "default": 1.5, "min": 0, "max": 20, "step": 0.5},
            "max_range_atr": {"label": "Max range (× ATR)", "type": "number", "default": 15, "min": 1, "max": 100, "step": 1},
            "expiry_bars": {"label": "Order expires after (candles)", "type": "int", "default": 60, "min": 1, "max": 1000},
            "atr_len": {"label": "ATR length", "type": "int", "default": 14, "min": 1, "max": 200},
            "be_at_r": {"label": "Break-even at (R, 0 = off)", "type": "number", "default": 0, "min": 0, "max": 5, "step": 0.5},
            "direction": {"label": "Direction", "type": "choice", "default": "both", "choices": ["both", "long", "short"]},
        },
    },
    "pbtheory": {
        "name": "PB Theory (FVG retest → 5m inversion)",
        "about": "A 4H (or 1H) bullish/bearish FVG is retested; inside the window a 5m candle closes back through the 5m gaps of the "
                 "pull-back leg (inversion) → market entry, stop beyond the leg's extreme. Optionally only zones in the direction "
                 "of the 4H structure.",
        # timeframe → days of extra history loaded before the start (structure warm-up); the last one drives fills
        "tfs": {"h4": 90, "h1": 30, "m5": 0},
        "tf_label": "4H/1H zones · 5m entries",
        "defaults": {"symbols": ["NAS100", "XAUUSD"], "start": "2023-01-01", "split": "2025-01-01"},
        "params": {
            "zone_tfs": {"label": "Zones from", "type": "choice", "default": "h4", "choices": ["h4", "h1", "both"],
                         "labels": ["4H FVGs", "1H FVGs", "4H + 1H"]},
            "target": {"label": "Target", "type": "choice", "default": "1R", "choices": ["1R", "2R", "liquidity"],
                       "labels": ["1R", "2R", "Nearest 1H liquidity"]},
            "with_trend": {"label": "Only with the 4H trend", "type": "bool", "default": True},
            "min_disp": {"label": "Inversion body ≥ (× 5m ATR)", "type": "number", "default": 0, "min": 0, "max": 5, "step": 0.25},
            "min_gap_atr": {"label": "Min FVG size (× ATR)", "type": "number", "default": 0.1, "min": 0, "max": 3, "step": 0.05},
            "zone_life": {"label": "Zone lives (candles)", "type": "int", "default": 120, "min": 5, "max": 1000},
            "window_h4": {"label": "4H: inversion within (hours)", "type": "int", "default": 48, "min": 1, "max": 500},
            "window_h1": {"label": "1H: inversion within (hours)", "type": "int", "default": 24, "min": 1, "max": 500},
            "liq_min_rr": {"label": "Liquidity target ≥ (R)", "type": "number", "default": 1.0, "min": 0.5, "max": 10, "step": 0.5},
            "invert": {"label": "Inversion through", "type": "choice", "default": "all", "choices": ["all", "last"],
                       "labels": ["All leg gaps", "Newest gap"]},
        },
    },
    "m4h": {
        "name": "4H engulfing (Tom Camp manipulation candle)",
        "about": "A 4H candle takes the previous 4H high (low) and closes below (above) the previous body. Entry E1 at the close, "
                 "E2 limit at 50%, E3 limit at an FVG inside the candle, E4 30m duplicate, E5 limit at the OTE; stop beyond the "
                 "candle's extreme. Daily-bias / 4H-momentum / session filters optional.",
        "tfs": {"d1": 400, "h4": 120, "m30": 0},
        "tf_label": "D1 bias · 4H setup · 30m fills",
        "defaults": {"symbols": ["NAS100", "XAUUSD"], "start": "2020-01-01", "split": "2024-01-01"},
        "params": {
            "entry": {"label": "Entry", "type": "choice", "default": "E1", "choices": ["E1", "E2", "E3", "E4", "E5"],
                      "labels": ["E1 · 4H close", "E2 · 50% limit", "E3 · FVG limit", "E4 · 30m duplicate", "E5 · OTE limit"]},
            "target": {"label": "Target", "type": "choice", "default": "2R", "choices": ["2R", "liquidity", "candle_end"],
                       "labels": ["Fixed R (below)", "Nearest 4H/D1 liquidity", "Candle's other end (limits only)"]},
            "filter": {"label": "Filter", "type": "choice", "default": "none",
                       "choices": ["none", "bias+momentum", "bias+momentum+London/NY AM", "London/NY AM"],
                       "labels": ["None", "Daily bias + 4H momentum", "Bias + momentum + London/NY AM", "London/NY AM only"]},
            "rr_min": {"label": "Target R (and min R for liquidity)", "type": "number", "default": 2.0, "min": 0.5, "max": 10, "step": 0.5},
            "fib50": {"label": "E2 level (fraction of the candle)", "type": "number", "default": 0.5, "min": 0.1, "max": 0.9, "step": 0.05},
            "ote": {"label": "E5 level (fraction of the candle)", "type": "number", "default": 0.705, "min": 0.5, "max": 0.95, "step": 0.005},
            "expiry_h4": {"label": "Limit expires after (4H candles)", "type": "int", "default": 3, "min": 1, "max": 30},
            "liq_lookback_h4": {"label": "Liquidity look-back (4H candles)", "type": "int", "default": 360, "min": 20, "max": 3000},
        },
    },
}


def find_engine():
    here = Path(__file__).resolve().parent.parent / "backtester" / "target" / "release"
    for p in (os.environ.get("ICTSCAN_BT_BIN"), "/app/bin/nova-bt", here / "nova-bt.exe", here / "nova-bt"):
        if p and Path(p).exists():
            return str(p)
    return None


def ts(day):
    return int(datetime.fromisoformat(day).replace(tzinfo=timezone.utc).timestamp())


def validate(body):
    strat = str(body.get("strategy") or "fib75")
    if strat not in STRATEGIES:
        raise ValueError("unknown strategy")
    syms = [s for s in body.get("symbols") or [] if s in M4H_SYMBOLS]
    if not syms or len(syms) > 46:
        raise ValueError("pick 1–46 markets")
    spec_s = STRATEGIES[strat]
    tf = str(body.get("tf") or "h1")
    if "tfs" in spec_s:
        tf = list(spec_s["tfs"])[-1]
    elif tf not in TFS:
        raise ValueError("timeframe must be one of " + ", ".join(TFS))
    start, end = ts(str(body.get("start") or "2020-01-01")), ts(str(body.get("end") or datetime.now(timezone.utc).date().isoformat()))
    if end <= start:
        raise ValueError("end must be after start")
    schema = spec_s["params"]
    params = {}
    for k, spec in schema.items():
        v = (body.get("params") or {}).get(k, spec["default"])
        if spec["type"] == "bool":
            v = bool(v)
        elif spec["type"] == "choice":
            v = v if v in spec["choices"] else spec["default"]
        else:
            v = float(v)
            v = min(max(v, spec.get("min", v)), spec.get("max", v))
            if spec["type"] == "int":
                v = int(v)
        params[k] = v
    if strat == "m4h" and params["target"] == "candle_end" and params["entry"] in ("E1", "E4"):
        raise ValueError("the candle-end target needs a limit entry (E2, E3 or E5)")
    split = body.get("split")
    risk = min(max(float(body.get("risk_pct") or 1.0), 0.01), 10.0)
    return {"strategy": strat, "symbols": syms, "tf": tf, "start": start, "end": end, "params": params, "risk_pct": risk,
            "split_at": ts(split) if split else None, "name": str(body.get("name") or "").strip()[:80],
            "mc_runs": int(min(max(int(body.get("mc_runs") or 10000), 0), 50000))}


class Backtests:
    def __init__(self, accounts, charts):
        self.accounts, self.charts = accounts, charts
        accounts.fail_unfinished_backtests()
        self.q = queue.Queue()
        threading.Thread(target=self.worker, name="backtests", daemon=True).start()

    def submit(self, uid, body):
        s = validate(body)
        bid = uuid.uuid4().hex[:12]
        if not s["name"]:
            spec, p = STRATEGIES[s["strategy"]], s["params"]
            what = {"pbtheory": lambda: f"{p['zone_tfs'].upper()} zones × {p['target']}" + (" · with trend" if p["with_trend"] else ""),
                    "m4h": lambda: f"{p['entry']} × {p['target']}" + ("" if p["filter"] == "none" else f" · {p['filter']}")}.get(
                s["strategy"], lambda: s["tf"].upper())()
            s["name"] = f"{spec['name'].split(' (')[0]} · {what} · {len(s['symbols'])} market" + ("s" if len(s["symbols"]) > 1 else "")
        self.accounts.save_backtest(bid, uid, s["name"], s)
        self.q.put(bid)
        return bid

    def worker(self):
        while True:
            bid = self.q.get()
            try:
                self.run(bid)
            except Exception as e:  # noqa: BLE001 — record the failure on the job
                log.exception("backtest %s failed", bid)
                self.accounts.update_backtest(bid, status="error", message=str(e)[:300])

    def run(self, bid):
        job = self.accounts.backtest(bid)
        if not job:
            return
        s = job["settings"]
        engine = find_engine()
        if not engine:
            raise RuntimeError("backtest engine not installed (build scanner/backtester)")
        t0 = time.time()
        spec = STRATEGIES[s["strategy"]]
        tfs = spec.get("tfs") or {s["tf"]: 0}
        fill_tf = list(tfs)[-1]
        syms = s["symbols"]
        head = {"strategy": s["strategy"], "params": s["params"], "risk_pct": s["risk_pct"], "split_at": s["split_at"],
                "mc_runs": s["mc_runs"], "seed": 7}
        # Markets are written to the engine one at a time so only one market's candles sit in Python memory.
        proc = subprocess.Popen([engine], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        try:
            proc.stdin.write(json.dumps(head, separators=(",", ":"))[:-1].encode() + b',"markets":[')
            total = fills = 0
            for k, sym in enumerate(syms):
                cfg = M4H_SYMBOLS[sym]
                w = proc.stdin.write
                w((b"," if k else b"") + json.dumps({"symbol": sym, "spread": cfg["spread"], "cost": cfg["cost"]})[:-1].encode())
                w(b',"tfs":{' if "tfs" in spec else f',"tf":"{fill_tf}","bars":'.encode())
                for n, (tf, warm) in enumerate(tfs.items()):
                    self.accounts.update_backtest(bid, status="loading", progress=k / len(syms) * 0.8,
                                                  message=f"Loading {sym} {tf.upper()} history ({k + 1}/{len(syms)})")
                    if "tfs" in spec:
                        w(f'{"," if n else ""}"{tf}":'.encode())
                    w(b"[")
                    count = 0
                    for batch in self.charts.history_batches(sym, tf, s["start"] - warm * 86400, s["end"]):
                        w((b"," if count else b"") + json.dumps(batch, separators=(",", ":"))[1:-1].encode())
                        count += len(batch)
                        if total + count > MAX_CANDLES:
                            raise RuntimeError(f"too much data (over {MAX_CANDLES:,} candles): use fewer markets, a higher "
                                               "timeframe or a shorter period")
                    w(b"]")
                    total += count
                    if tf == fill_tf:
                        fills += count
                w(b"}}" if "tfs" in spec else b"}")
            proc.stdin.write(b"]}")
            if not fills:
                raise RuntimeError("no candles for that period")
            self.accounts.update_backtest(bid, status="running", progress=0.85, message=f"Running the engine on {total:,} candles")
            load_s = time.time() - t0
            out, err = proc.communicate(timeout=900)
        except BaseException:
            proc.kill()
            proc.communicate()
            raise
        if proc.returncode != 0:
            raise RuntimeError(f"engine error: {err.decode(errors='replace')[:300]}")
        res = json.loads(out)
        res["load_s"] = round(load_s, 1)
        res["symbols"] = s["symbols"]
        res["tf"] = s["tf"]
        res["period"] = [s["start"], s["end"]]
        summ = {**res["summary"], "elapsed_ms": res["elapsed_ms"], "bars": res["bars"]}
        self.accounts.update_backtest(bid, status="done", progress=1.0, summary=summ, result=res,
                                      message=f"{res['bars']:,} candles · engine {res['elapsed_ms']:.0f} ms · data {load_s:.1f} s")
