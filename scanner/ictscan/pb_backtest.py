"""PB Theory backtest (engine/pbtheory.py) on the 46-market history.
Usage (scanner folder):  python -m ictscan.pb_backtest [--db PATH] [--symbols A,B] [--publish summary.json]
Data: DATA_DIR/hist-m4h.db (Open API: broker H4 and 5m; 1H is built from 5m). Costs = config.M4H_SYMBOLS spread/cost.
"""
from __future__ import annotations

import argparse
import json
import statistics
from collections import defaultdict
from concurrent.futures import ProcessPoolExecutor
from datetime import datetime, timezone

from .config import DATA_DIR, DB_PATH, M4H_SYMBOLS
from .engine import pbtheory
from .engine.core import find_swings, index_at, make_bars, structure
from .engine.m4h import aggregate
from .store import Store

FILTERS = {
    "all": lambda r: True,
    "with H4 trend": lambda r: r["h4_agrees"],
    "strong inversion (body ≥ 1 ATR5)": lambda r: (r["disp"] or 0) >= 1.0,
    "H4 trend + strong": lambda r: r["h4_agrees"] and (r["disp"] or 0) >= 1.0,
}


def run_symbol(args):
    db, sym = args
    st = Store(db)
    m5 = make_bars(st.load_bars(sym, "m5", 10 ** 7), "m5")
    h4 = make_bars(st.load_bars(sym, "h4", 10 ** 7), "h4")
    if not m5 or not h4:
        return sym, []
    h4 = [b for b in h4 if b.t >= m5[0].t]
    bars = {"m5": m5, "h1": aggregate(m5, 3600), "h4": h4}
    cfg = M4H_SYMBOLS[sym]
    hs, ls = find_swings(h4, 2)
    h4_state = structure(h4, hs, ls).state
    rows = []
    for r in pbtheory.run(bars, cfg["spread"], cfg["cost"]):
        j = index_at(h4, r["formed"])
        state = h4_state[j] if j >= 0 else None
        base = {"symbol": sym, "class": cfg["class"], "tf": r["tf"], "dir": r["dir"], "formed": r["formed"].isoformat(),
                "state": r["state"], "tapped": r["tap_t"] is not None, "h4_agrees": state == r["dir"],
                "disp": r.get("disp")}
        if r["state"] != "triggered":
            rows.append({**base, "target": None, "R": None})
            continue
        for name, t in r["trades"].items():
            rows.append({**base, "target": name, "R": t.get("R"), "outcome": t["outcome"], "rr": t.get("rr"),
                         "exit_t": t["exit_t"].isoformat() if t.get("exit_t") else None})
    return sym, rows


def stats(rs):
    if not rs:
        return {"trades": 0}
    w, l = sum(r for r in rs if r > 0), -sum(r for r in rs if r < 0)
    return {"trades": len(rs), "win_rate": round(sum(r > 0 for r in rs) / len(rs) * 100, 1),
            "avg_r": round(statistics.mean(rs), 3), "total_r": round(sum(rs), 1), "pf": round(w / l, 2) if l else None}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--db", default=str(DATA_DIR / "hist-m4h.db"))
    ap.add_argument("--symbols", default=",".join(M4H_SYMBOLS))
    ap.add_argument("--summary", default=str(DATA_DIR / "pb-summary.json"))
    ap.add_argument("--publish", help="store a saved summary JSON in the scanner database (shown on /pb)")
    ap.add_argument("--workers", type=int, default=None, help="parallel processes (default: one per CPU)")
    a = ap.parse_args()
    if a.publish:
        with open(a.publish, encoding="utf-8") as fh:
            Store(DB_PATH).set_meta("backtest:pb", json.load(fh))
        print(f"Published {a.publish} to {DB_PATH}")
        return
    rows = []
    with ProcessPoolExecutor(a.workers) as ex:
        for _, r in ex.map(run_symbol, [(a.db, s) for s in a.symbols.split(",") if s]):
            rows += r
    zones = {}
    for r in rows:
        zones.setdefault((r["symbol"], r["tf"], r["dir"], r["formed"]), r)
    split = sorted(r["formed"] for r in zones.values())[len(zones) // 2]
    print(f"{len(zones)} zones; split A < {split[:10]} ≤ B. Costs included; stop+target in one 5m bar = stop.")
    for tf in ("h4", "h1"):
        zs = [z for z in zones.values() if z["tf"] == tf]
        n = len(zs)
        print(f"  {tf.upper()}: {n} zones · retested {sum(z['tapped'] for z in zs) / n * 100:.0f}% · "
              f"triggered {sum(z['state'] == 'triggered' for z in zs) / n * 100:.0f}% · "
              f"invalidated {sum(z['state'] == 'invalidated' for z in zs) / n * 100:.0f}%")
    summary = {"generated": datetime.now(timezone.utc).isoformat(), "split": split[:10], "combos": {}}
    for fname, fn in FILTERS.items():
        print(f"\n=== {fname}")
        for tf in ("h4", "h1"):
            for tgt in ("T1R", "T2R", "TLIQ"):
                sub = [r for r in rows if r["tf"] == tf and r["target"] == tgt and r["R"] is not None and fn(r)]
                if not sub:
                    continue
                st_all = stats([r["R"] for r in sub])
                st_a = stats([r["R"] for r in sub if r["formed"] < split])
                st_b = stats([r["R"] for r in sub if r["formed"] >= split])
                per = defaultdict(float)
                for r in sub:
                    per[r["symbol"]] += r["R"]
                prof = sum(v > 0 for v in per.values())
                pf = st_all["pf"] if st_all["pf"] is not None else float("inf")
                print(f"  {tf.upper()} {tgt:4s} {st_all['trades']:5d} tr  win {st_all['win_rate']:5.1f}%  "
                      f"avg {st_all['avg_r']:+.3f}R  PF {pf:.2f}  A {st_a.get('avg_r', 0):+.3f} B {st_b.get('avg_r', 0):+.3f}"
                      f"  profitable {prof}/{len(per)}")
                summary["combos"][f"{fname}|{tf}|{tgt}"] = {"all": st_all, "A": st_a, "B": st_b, "profitable": prof,
                                                           "symbols": len(per)}
    with open(a.summary, "w", encoding="utf-8") as fh:
        json.dump(summary, fh, indent=1)
    print(f"\nSummary saved to {a.summary} (publish with --publish {a.summary})")


if __name__ == "__main__":
    main()
