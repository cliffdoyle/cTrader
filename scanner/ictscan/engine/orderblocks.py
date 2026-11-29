"""Order blocks as taught by Tom Camp (Smart Money Concepts lesson 3, video 0UyvuQ9HgBY). Pure functions over closed
candles of one timeframe (H1 by default).

Bullish order block (bearish = mirror image, run on negated prices):
  1. A swing low (N=2 fractal) forms; the OB is the LAST DOWN-CLOSE candle at or before it (at most 3 candles back).
  2. Valid only once price shifts: a later candle closes above the OB candle's high (it is "engulfed") before any candle
     closes below its low.
  3. Higher probability when the move away leaves a fair value gap (candle 1 high < candle 3 low) starting at the OB
     candle or within the leg up to the engulfing candle — Tom "very rarely" uses one without it.
  4. Zone = the OB candle's full range. Entry at its near edge (high), stop beyond the swing low, target the nearest
     untaken swing high above (liquidity); 2R is shown too.
State at `now`: fresh (not traded back into since it became valid) · tapped (price came back into the zone and has
not closed beyond the far edge) · broken (a candle closed beyond the far edge) — broken ones are dropped.
"""
from __future__ import annotations

import bisect

from .core import atr_series, find_swings
from .m4h import NY, RangeMin, day_bounds, mirror

LOOKBACK = {"h1": 240, "h4": 120}   # only OBs that became valid within this many candles (H1 ≈ 10 trading days)
MAX_VALID_BARS = 10                  # the engulfing close must come within this many candles of the OB candle


def _bullish(bars, n=2, spread=0.0):
    """Bullish OBs in `bars` (oldest first) with their state at the last bar."""
    highs, lows = find_swings(bars, n)
    seen, out = set(), []
    last = len(bars) - 1
    for s in lows:
        k = next((j for j in range(s.i, max(s.i - 4, -1), -1) if bars[j].c < bars[j].o), None)
        if k is None or k in seen:
            continue
        ob = bars[k]
        v = None
        for j in range(k + 1, min(len(bars), k + 1 + MAX_VALID_BARS)):
            if bars[j].c < ob.l:
                break
            if bars[j].c > ob.h:
                v = j
                break
        if v is None:
            continue
        seen.add(k)
        fvg = None
        for c1 in range(k, v + 1):
            if c1 + 2 > last:
                break
            if bars[c1].h < bars[c1 + 2].l:
                fvg = (bars[c1].h, bars[c1 + 2].l, c1 + 2)
                break
        known = max(v, s.conf, fvg[2] if fvg else 0)
        if known > last:
            continue
        swing_low = min(ob.l, s.price)
        tapped = broken = None
        for j in range(known + 1, len(bars)):
            if tapped is None and bars[j].l <= ob.h:
                tapped = j
            if bars[j].c < ob.l:
                broken = j
                break
        # the FVG is spent once a candle closes back through it (below its lower edge)
        fvg_filled = next((j for j in range(fvg[2] + 1, len(bars)) if bars[j].c < fvg[0]), None) if fvg else None
        out.append({"k": k, "valid": v, "known": known, "swing": s.i, "low": ob.l, "high": ob.h,
                    "stop": swing_low - spread, "fvg": fvg, "fvg_filled": fvg_filled, "tapped": tapped, "broken": broken,
                    "highs": highs})
    return out


def _target(bars, highs, entry, known, upto, rmax=None):
    """Nearest swing high above `entry`, confirmed by `known` and not traded above between it and `upto`.
    rmax(i, j) = −(highest high of bars[i..j]) (a RangeMin over negated highs), built once per series."""
    rmax = rmax or RangeMin([-b.h for b in bars])
    best = None
    for h in highs:
        if h.conf > known or h.price <= entry:
            continue
        if -rmax(h.i + 1, upto) > h.price:
            continue
        if best is None or h.price < best[0]:
            best = (h.price, h.i)
    return best


def simulate(bars, entry, stop, target, start):
    """Limit filled when a candle from `start` trades down to `entry`; then stop / target on the same timeframe
    (stop first when one candle reaches both). Returns (outcome, fill index, exit index)."""
    fill = None
    for j in range(start, len(bars)):
        b = bars[j]
        if fill is None:
            if b.h >= target:
                return "missed", None, j
            if b.l > entry:
                continue
            fill = j
        if b.l <= stop:
            return "stopped", fill, j
        if b.h >= target:
            return "target", fill, j
    return ("open" if fill is not None else "waiting"), fill, None


def find(bars, spread=0.0, n=2, lookback=240, d1=None, digits=None):
    """Live order blocks (not broken) that became valid within the last `lookback` candles, both directions, with the
    trade plan and its state. Prices are real (bearish ones un-mirrored). With `d1` (broker daily candles) each OB is
    flagged `pd_sweep` when its swing low (high) traded beyond the previous trading day's low (high). With `digits`
    each OB gets `why`: short reasons per rule (prices rounded to `digits`, New York times)."""
    if len(bars) < 30:
        return []
    atr = atr_series(bars)
    d1_end = [x.end for x in d1 or []]
    out = []
    for d, src in (("bullish", bars), ("bearish", mirror(bars))):
        sign = 1 if d == "bullish" else -1
        rmax = RangeMin([-b.h for b in src])
        for ob in _bullish(src, n, spread):
            if ob["broken"] is not None or ob["known"] < len(src) - lookback:
                continue
            entry, stop = ob["high"], ob["stop"]
            risk = entry - stop
            if risk <= 0:
                continue
            tgt = _target(src, ob["highs"], entry, ob["known"], len(src) - 1, rmax)
            liq = tgt[0] if tgt else None
            res = simulate(src, entry, stop, entry + 2 * risk, ob["known"] + 1)
            last = src[-1]
            in_zone = last.l <= ob["high"] and ob["tapped"] is not None
            pd = pd_level = None
            if d1:
                k = bisect.bisect_right(d1_end, day_bounds(bars[ob["swing"]].t)[0]) - 1
                if k >= 0:
                    pd_level = d1[k].l if sign > 0 else d1[k].h
                    pd = (ob["stop"] + spread) < sign * pd_level
            r = {"dir": d, "t": bars[ob["k"]].t, "valid_t": bars[ob["valid"]].end, "known_t": bars[ob["known"]].end,
                 "zone": sorted((sign * ob["low"], sign * ob["high"])), "entry": sign * entry, "stop": sign * stop,
                 "t2r": sign * (entry + 2 * risk), "liq": None if liq is None else sign * liq,
                 "liq_rr": None if liq is None else round((liq - entry) / risk, 2),
                 "fvg": None if not ob["fvg"] else sorted((sign * ob["fvg"][0], sign * ob["fvg"][1])),
                 "fvg_filled_t": None if ob["fvg_filled"] is None else bars[ob["fvg_filled"]].t,
                 "fvg_ok": bool(ob["fvg"]) and ob["fvg_filled"] is None,
                 "state": "fresh" if ob["tapped"] is None else "tapped",
                 "tapped_t": None if ob["tapped"] is None else bars[ob["tapped"]].t, "in_zone": in_zone,
                 "trade": res[0], "dist_atr": round((last.c - entry) / atr[-1], 2) if atr[-1] else None,
                 "age": len(src) - 1 - ob["known"], "pd_sweep": pd}
            if digits is not None:
                r["why"] = _why(bars, ob, d, r, digits, spread, pd_level)
            out.append(r)
    return out


def _why(bars, ob, d, r, dg, spread, pd_level):
    """Short rule-by-rule reasons for one order block (real prices, New York times)."""
    bull = d == "bullish"
    f = lambda v: f"{v:.{dg}f}"  # noqa: E731
    t = lambda i: bars[i].t.astimezone(NY).strftime("%a %d %b %H:%M")  # noqa: E731
    sw, k, v = bars[ob["swing"]], bars[ob["k"]], bars[ob["valid"]]
    hl, lh, ext = ("low", "high", sw.l) if bull else ("high", "low", sw.h)
    color = "down" if bull else "up"
    far, near = (r["zone"][0], r["zone"][1]) if bull else (r["zone"][1], r["zone"][0])
    out = [f"Swing {hl} {f(ext)} at {t(ob['swing'])} ({'lower' if bull else 'higher'} than the 2 candles either side).",
           (f"OB = the last {color}-close candle at that swing: {t(ob['k'])}" if ob["k"] == ob["swing"] else
            f"OB = the last {color}-close candle before the swing: {t(ob['k'])}")
           + f" (O {f(k.o)} → C {f(k.c)}); zone = its full range {f(r['zone'][0])} – {f(r['zone'][1])}.",
           f"Valid: {t(ob['valid'])} closed {f(v.c)}, {'above' if bull else 'below'} the OB {lh} {f(near)} "
           f"(price shifted {'up' if bull else 'down'} and engulfed it)."]
    if ob["fvg"]:
        c3 = ob["fvg"][2]
        made = (f"FVG {f(r['fvg'][0])} – {f(r['fvg'][1])} left by the move away ({t(c3 - 2)} {lh} and {t(c3)} {hl} "
                f"don't overlap)")
        if ob["fvg_filled"] is None:
            out.append(made + " → higher-probability OB.")
        else:
            j = ob["fvg_filled"]
            out.append(made + f", but {t(j)} closed {f(bars[j].c)} back through it → FVG filled, no longer the "
                       "higher-probability kind.")
    else:
        out.append("No FVG in the move away → lower probability (Tom rarely uses these).")
    if r["pd_sweep"]:
        out.append(f"Its swing went {'below' if bull else 'above'} the previous day {hl} {f(pd_level)} (PD sweep).")
    if ob["tapped"] is None:
        out.append("Untouched since it became valid (fresh).")
    else:
        tb = bars[ob["tapped"]]
        out.append(f"Price came back into it at {t(ob['tapped'])} ({'low' if bull else 'high'} "
                   f"{f(tb.l if bull else tb.h)}); no close beyond {f(far)}, so still valid.")
    plan = (f"Plan: {'buy' if bull else 'sell'} at {f(r['entry'])} (OB {lh}), stop {f(r['stop'])} "
            f"({'below' if bull else 'above'} the swing {hl} + {f(spread)} spread)")
    plan += (f", target {f(r['liq'])} (nearest untaken swing {lh}, {r['liq_rr']}R) or 2R {f(r['t2r'])}." if r["liq"] is not None
             else f", target 2R {f(r['t2r'])} (no untaken swing {lh} known).")
    out.append(plan)
    return out


def board_row(sym, cfg, bars_by_tf, d1, price=None, keep=3):
    """Dashboard row for one market: per timeframe, the order blocks price is in now plus the `keep` nearest fresh ones
    per direction (rounded to the symbol's digits). `price` = latest price (forming candle): a fresh OB it has reached
    is flagged in_zone too."""
    dg = cfg["digits"]
    rnd = lambda v: None if v is None else round(v, dg)  # noqa: E731
    row = {"symbol": sym, "class": cfg["class"], "digits": dg, "unit": "pips" if cfg["class"] == "fx" else "pts",
           "pip": cfg["pip"], "tfs": {}}
    for tf, bars in bars_by_tf.items():
        obs = find(bars, cfg["spread"], lookback=LOOKBACK[tf], d1=d1, digits=dg)
        newest = {}
        for o in obs:  # two swing points in one leg can give two OBs with the same FVG: keep the newest
            key = (o["dir"], tuple(o["fvg"]) if o["fvg"] else ("t", o["t"]))
            if key not in newest or o["t"] > newest[key]["t"]:
                newest[key] = o
        obs = list(newest.values())
        if price is not None:
            for o in obs:
                if o["state"] == "fresh" and o["zone"][0] <= price <= o["zone"][1]:
                    o["in_zone"] = True
        live = [o for o in obs if o["in_zone"]]
        for d in ("bullish", "bearish"):
            live += sorted((o for o in obs if o["dir"] == d and o["state"] == "fresh" and not o["in_zone"]),
                           key=lambda o: o["dist_atr"])[:keep]
        for o in live:
            for k in ("entry", "stop", "t2r", "liq"):
                o[k] = rnd(o[k])
            for k in ("zone", "fvg"):
                o[k] = None if o[k] is None else [rnd(v) for v in o[k]]
            # risk in pips for FX, in price points otherwise (gold's 0.01 pip would read as thousands)
            fx = cfg["class"] == "fx"
            o["risk_pips"] = round(abs(o["entry"] - o["stop"]) / cfg["pip"], 1) if fx else round(abs(o["entry"] - o["stop"]), dg)
            for k in ("t", "valid_t", "known_t", "tapped_t", "fvg_filled_t"):
                o[k] = None if o[k] is None else o[k].isoformat()
        row["tfs"][tf] = {"price": rnd(price if price is not None else bars[-1].c) if bars else None,
                          "last_t": bars[-1].end.isoformat() if bars else None, "obs": live}
    return row