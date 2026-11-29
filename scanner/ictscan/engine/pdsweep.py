"""Previous-day high/low sweep (PDS) scanner: which markets have traded through the previous trading day's high or low
today and closed back inside on 1H. Pure functions over closed candles.

Trading day = 17:00 → 17:00 New York (Pepperstone's D1 candle). Previous day = the last D1 candle that closed at or
before today's open (Friday's for Monday). Rules, per side (high shown; low is the mirror image):
  taken     an intraday candle today trades above the previous day high (PDH)
  swept     a closed 1H candle at/after the take closes back below PDH — the market is listed while the LATEST closed 1H
            candle is back inside
  accepted  after a sweep, a later 1H candle closed above PDH again (no longer listed)
1H candles are built from the intraday candles (M5 live), aligned to whole UTC hours.
"""
from __future__ import annotations

from .core import find_swings, structure
from .m4h import aggregate, day_bounds, session_of


def _states(bars, n):
    if len(bars) < 2 * n + 2:
        return None
    hi, lo = find_swings(bars, n)
    return structure(bars, hi, lo).state[-1]


def side_report(side, level, today, h1):
    """Sweep state of one side. side "high": level = PDH; "low": level = PDL. today = intraday bars of the trading day,
    h1 = closed 1H candles of the day. None when the level was not traded through."""
    up = side == "high"
    beyond = (lambda b: b.h > level) if up else (lambda b: b.l < level)
    inside = (lambda c: c < level) if up else (lambda c: c > level)
    take = next((b for b in today if beyond(b)), None)
    if take is None:
        return None
    ext_bar = max(today, key=lambda b: b.h) if up else min(today, key=lambda b: b.l)
    out = {"side": side, "level": level, "taken_t": take.t, "session": session_of(take.t),
           "extreme": ext_bar.h if up else ext_bar.l, "extreme_t": ext_bar.t, "events": [], "state": "taken",
           "confirmed_t": None}
    state = "taken"
    for h in h1:
        if h.end <= take.t:
            continue
        new = "swept" if inside(h.c) else ("accepted" if state != "taken" else "taken")
        if new != state:
            out["events"].append((new, h.end, h.c))
            if new == "swept" and out["confirmed_t"] is None:
                out["confirmed_t"] = h.end
            state = new
    out["state"] = state
    return out


def scan(d1, h4, intraday, now, swing_n=2):
    """Board row for one market at `now` (sides only for levels traded through today), or None without a previous day."""
    day0, day1 = day_bounds(now)
    prev = next((b for b in reversed(d1) if b.end <= day0), None)
    if prev is None:
        return None
    today = [b for b in intraday if day0 <= b.t and b.end <= now]
    h1 = [h for h in aggregate(today, 3600) if h.end <= now]
    row = {"day_start": day0, "day_end": day1, "prev_t": prev.t, "pdh": prev.h, "pdl": prev.l, "mid": (prev.h + prev.l) / 2,
           "price": today[-1].c if today else (intraday[-1].c if intraday else None),
           "price_t": (today or intraday)[-1].end if (today or intraday) else None, "d1": _states(d1, swing_n),
           "h4": _states(h4, swing_n), "sides": {}}
    if today:
        for side, level in (("high", prev.h), ("low", prev.l)):
            r = side_report(side, level, today, h1)
            if r:
                row["sides"][side] = r
    return row
