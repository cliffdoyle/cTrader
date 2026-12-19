"""PB Theory (PB Trading, "PB Theory" series): higher-timeframe FVG retest and continuation. Pure functions over closed
candles. Bullish logic is written once; bearish zones run the same code on price-mirrored series (every price negated).

Bullish zone = a 4H or 1H fair value gap: candle 1 high < candle 3 low, the middle candle closes up, and the gap is at
least `min_gap_atr` × ATR(14) of that timeframe (the videos warn against tiny gaps). Zone = [c1 high, c3 low].
  - valid until a candle of the zone's timeframe CLOSES below the zone ("closing through it invalidates it"); then it is
    an inverse FVG and leaves the list
  - lives `zone_life` candles of its timeframe at most
Retest = a 5m candle trades down into the zone (low ≤ zone top).
Continuation trigger (5m) = "tap a fair value gap, inverse out of it": within the manipulation leg into the zone (from
  the highest 5m high in the `leg_bars` before the low to the lowest low since the tap) the 5m bearish FVGs
  (c1 low > c3 high); entry when a 5m candle CLOSES above the highest of them ("wait for every gap at that highest
  timeframe in the leg to invert"). No 5m gap in the leg = no trade ("we don't trade if there's no fair value gap").
  Must happen within `window_h` hours of the first tap and before the zone is invalidated. One trade per zone.
Entry = that candle's close (market order: "always enter off the inverse"). Stop = leg low − spread (the whole wick, "the
  safest bet"). Targets: 1R (his 1:1), 2R, and the nearest untaken 1H swing high above (liquidity), only if ≥ 1R.
Exits simulated on 5m: stop first when one candle reaches both.
"""
from __future__ import annotations

import bisect
from datetime import timedelta

from .core import atr_series, find_swings
from .m4h import RangeMin, mirror

DEFAULTS = {
    "min_gap_atr": 0.1,
    "zone_life": {"h1": 120, "h4": 120},   # candles of the zone's timeframe (H1 ≈ 5 trading days, H4 ≈ 20)
    "window_h": {"h1": 24, "h4": 48},      # hours after the first tap in which the 5m inversion may come
    "leg_bars": 36,                        # 5m candles before the low searched for the leg's start (3 hours)
    "liq_min_rr": 1.0,
    "max_hold": 2016,                      # 5m candles (one week) before an open trade is left open
    "swing_n": 2,
    "invert": "all",                       # "all" = close beyond the highest 5m gap; "last" = beyond the newest one
}


def zones(htf, p, tf):
    """Bullish FVG zones on one timeframe (oldest first) with their invalidation candle index."""
    atr = atr_series(htf)
    out = []
    for k in range(2, len(htf)):
        c1, c2, c3 = htf[k - 2], htf[k - 1], htf[k]
        if c1.h < c3.l and c2.c > c2.o and c3.l - c1.h >= p["min_gap_atr"] * (atr[k] or 0):
            inv = next((j for j in range(k + 1, min(len(htf), k + 1 + p["zone_life"][tf])) if htf[j].c < c1.h), None)
            out.append({"k": k, "lo": c1.h, "hi": c3.l, "inv": inv, "atr": atr[k]})
    return out


class Series:
    """One side's view of a market (real prices for bullish zones, mirrored for bearish)."""

    def __init__(self, m5, h1, swing_n):
        self.m5, self.h1 = m5, h1
        self.m5_t = [b.t for b in m5]
        self.m5_end = [b.end for b in m5]
        self.m5_lo = RangeMin([b.l for b in m5])
        self.m5_hi = RangeMin([-b.h for b in m5])   # −(highest high)
        self.h1_end = [b.end for b in h1]
        self.h1_highs = find_swings(h1, swing_n)[0]
        self.h1_rmax = RangeMin([-b.h for b in h1])
        self.m5_atr = atr_series(m5) if m5 else []


def first_at_or_below(rmin, i, n, level):
    """First index in [i, n) whose value (per RangeMin `rmin`) is ≤ level, or None. O(log n) via binary search."""
    if i >= n or rmin(i, n - 1) > level:
        return None
    lo, hi = i, n - 1
    while lo < hi:
        mid = (lo + hi) // 2
        if rmin(i, mid) <= level:
            hi = mid
        else:
            lo = mid + 1
    return lo


def _liquidity(S, entry, t):
    """Nearest 1H swing high above `entry`, confirmed by time t and not traded above since it formed."""
    last = bisect.bisect_right(S.h1_end, t) - 1
    best = None
    for s in S.h1_highs:
        if s.conf > last or s.price <= entry:
            continue
        if -S.h1_rmax(s.i + 1, last) > s.price:
            continue
        if best is None or s.price < best:
            best = s.price
    return best


def _leg_gaps(m5, s, li, mode="all"):
    """Trigger level and count of the bearish 5m FVGs with all three candles in [s, li]. mode "all": top edge of the
    highest gap (every gap must invert); "last": top edge of the most recent gap (the one nearest the low)."""
    top, n, last = None, 0, None
    for a in range(s, li - 1):
        if m5[a].l > m5[a + 2].h:
            n += 1
            top = m5[a].l if top is None else max(top, m5[a].l)
            last = m5[a].l
    return (last if mode == "last" else top), n


def play(z, htf, tf, S, p, spread, cost, end_t):
    """Follow one bullish zone on 5m candles up to `end_t`. Returns the zone's story (state, times, trade)."""
    m5 = S.m5
    formed = htf[z["k"]].end
    life_end = htf[min(len(htf) - 1, z["k"] + p["zone_life"][tf])].end
    inv_t = htf[z["inv"]].end if z["inv"] is not None else None
    stop_t = min(x for x in (life_end, inv_t, end_t) if x is not None)
    r = {"tf": tf, "t": htf[z["k"] - 1].t, "formed": formed, "lo": z["lo"], "hi": z["hi"], "inv_t": inv_t,
         "state": "waiting", "tap_t": None}
    i = bisect.bisect_left(S.m5_t, formed)
    n_stop = bisect.bisect_right(S.m5_end, stop_t)          # 5m candles ending by stop_t
    i = first_at_or_below(S.m5_lo, i, n_stop, z["hi"])
    if i is None:
        r["state"] = ("invalidated" if inv_t is not None and inv_t <= end_t and stop_t == inv_t else
                      "expired" if life_end <= end_t and stop_t == life_end else "waiting")
        return r
    ti = i
    r["tap_t"], r["state"] = m5[ti].t, "watching"
    win_end = min(stop_t, m5[ti].t + timedelta(hours=p["window_h"][tf]))
    li, low, top, ngaps = ti, m5[ti].l, None, 0
    j = ti
    while j < len(m5) and m5[j].end <= win_end:
        b = m5[j]
        if b.l <= low:
            li, low = j, b.l
            s0 = max(0, ti - p["leg_bars"])
            s = max(range(s0, li + 1), key=lambda x: m5[x].h)
            top, ngaps = _leg_gaps(m5, s, li, p["invert"])
        if top is not None and b.c > top:
            break
        j += 1
    r.update(leg_low=low, trigger=top, gaps=ngaps)
    if j >= len(m5) or m5[j].end > win_end:
        r["state"] = ("watching" if win_end >= end_t else
                      "invalidated" if inv_t is not None and win_end == inv_t else "expired")
        return r
    e = m5[j]
    entry, stop = e.c, low - spread
    risk = entry - stop
    if risk <= 0:
        r["state"] = "expired"
        return r
    a5 = S.m5_atr[j] or 0
    liq = _liquidity(S, entry, e.end)
    r.update(state="triggered", entry_t=e.end, entry=entry, stop=stop, risk=risk, liq=liq,
             disp=round(abs(e.c - e.o) / a5, 2) if a5 else None, trades={})
    for name, tp in (("T1R", entry + risk), ("T2R", entry + 2 * risk),
                     ("TLIQ", liq if liq is not None and (liq - entry) / risk >= p["liq_min_rr"] else None)):
        if tp is None:
            r["trades"][name] = {"tp": None, "outcome": "no_target"}
            continue
        out = {"tp": tp, "rr": round((tp - entry) / risk, 2), "outcome": "open", "R": None, "exit_t": None}
        n = min(len(m5), j + 1 + p["max_hold"], bisect.bisect_right(S.m5_end, end_t))
        ks = first_at_or_below(S.m5_lo, j + 1, n, stop)
        kt = first_at_or_below(S.m5_hi, j + 1, n, -tp)
        if ks is not None and (kt is None or ks <= kt):
            out.update(outcome="stopped", R=round(-1 - cost / risk, 3), exit_t=m5[ks].end)
        elif kt is not None:
            out.update(outcome="target", R=round((tp - entry - cost) / risk, 3), exit_t=m5[kt].end)
        r["trades"][name] = out
    return r


def _unmirror(r):
    neg = lambda v: None if v is None else -v  # noqa: E731
    r["lo"], r["hi"] = -r["hi"], -r["lo"]
    for k in ("leg_low", "trigger", "entry", "stop", "liq"):
        if k in r:
            r[k] = neg(r[k])
    for t in (r.get("trades") or {}).values():
        t["tp"] = neg(t["tp"])
    return r


def run(bars, spread=0.0, cost=0.0, params=None, end_t=None, since=None):
    """All PB zones of one market. bars = {"h4", "h1", "m5"} (core.Bar lists, oldest first). `since` = only zones formed
    at/after this time. Each result has dir bullish/bearish and real prices."""
    p = {**DEFAULTS, **(params or {})}
    end_t = end_t or bars["m5"][-1].end
    out = []
    for d in ("bullish", "bearish"):
        src = {k: bars[k] if d == "bullish" else mirror(bars[k]) for k in ("h4", "h1", "m5")}
        S = Series(src["m5"], src["h1"], p["swing_n"])
        for tf in ("h4", "h1"):
            htf = src[tf]
            for z in zones(htf, p, tf):
                if since is not None and htf[z["k"]].end < since:
                    continue
                if htf[z["k"]].end > end_t:
                    continue
                r = play(z, htf, tf, S, p, spread, cost, end_t)
                r["dir"] = d
                r["atr"] = z["atr"]
                out.append(r if d == "bullish" else _unmirror(r))
    return out
