"""Previous-day sweep scanner (engine/pdsweep.py) → dashboard board rows and setup records (one per market, side and
trading day; a pop-up when the sweep is confirmed by a 1H close back inside)."""
from __future__ import annotations

from ..config import M4H_SYMBOLS
from .setups import ny, stage

NAMES = {"high": "Previous day high swept", "low": "Previous day low swept"}


def iso(t):
    return t.isoformat() if t is not None else None


def _agrees(side, state):
    return state == ("bearish" if side == "high" else "bullish")


def board_row(sym, row):
    cfg = M4H_SYMBOLS[sym]
    dg, pip = cfg["digits"], cfg["pip"]
    f = lambda v: None if v is None else round(v, dg)  # noqa: E731
    rng = row["pdh"] - row["pdl"]
    sides = {}
    for side, r in row["sides"].items():
        by = (r["extreme"] - r["level"]) if side == "high" else (r["level"] - r["extreme"])
        sides[side] = {"state": r["state"], "level": f(r["level"]), "extreme": f(r["extreme"]), "extreme_t": iso(r["extreme_t"]),
                       "taken_t": iso(r["taken_t"]), "session": r["session"], "confirmed_t": iso(r["confirmed_t"]),
                       "beyond_pips": round(by / pip, 1) if cfg["class"] == "fx" else round(by, dg), "beyond_pct": round(by / rng * 100, 1) if rng else None,
                       "d1_agrees": _agrees(side, row["d1"]), "h4_agrees": _agrees(side, row["h4"])}
    return {"symbol": sym, "class": cfg["class"], "digits": dg, "unit": "pips" if cfg["class"] == "fx" else "pts",
            "pdh": f(row["pdh"]), "pdl": f(row["pdl"]), "mid": f(row["mid"]), "prev_t": iso(row["prev_t"]),
            "day_start": iso(row["day_start"]), "price": f(row["price"]), "price_t": iso(row["price_t"]),
            "d1": row["d1"], "h4": row["h4"], "sides": sides}


def records(b, row):
    """Setup records for the sides of board row `b` (from engine row `row`) swept at least once today."""
    out = []
    for side, s in b["sides"].items():
        if not s["confirmed_t"]:
            continue
        sym, high = b["symbol"], side == "high"
        name = "PDH" if high else "PDL"
        opp, opp_name = (b["pdl"], "PDL") if high else (b["pdh"], "PDH")
        rec = {"id": f"{sym}-PDS-{side}-{int(row['day_start'].timestamp())}", "symbol": sym, "setup": "PDS", "name": NAMES[side],
               "dir": "bearish" if high else "bullish", "poi_tf": "d1", "confirm_tf": "h1", "key_t": b["day_start"],
               "poi": {"kind": f"previous day {side}", "tf": "d1", "low": s["level"], "high": s["level"], "formed": b["prev_t"],
                       "candle": b["prev_t"]},
               "timeline": [], "stage": None, "stage_t": None, "entry": None, "stop": s["extreme"], "tp1": b["mid"],
               "tp1_name": "previous day midpoint", "tp2": opp, "tp3": None, "rr": None, "result_r": None, "grade": "A",
               "grade_note": "Watch list: a sweep alone is not an entry"}
        rec["checklist"] = [
            {"name": f"Traded {'above' if high else 'below'} the previous day {side}", "ok": True,
             "detail": f"{name} {s['level']} → {s['extreme']} ({s['beyond_pips']} {b['unit']}, {s['session']})"},
            {"name": "1H closed back inside", "ok": True, "detail": ny(row["sides"][side]["confirmed_t"]) + " NY"},
            {"name": "D1 structure agrees", "ok": s["d1_agrees"], "detail": b["d1"] or "undefined"},
            {"name": "H4 structure agrees", "ok": s["h4_agrees"], "detail": b["h4"] or "undefined"},
        ]
        rec["score"] = sum(1 for c in rec["checklist"] if c["ok"])
        rec["pds"] = {"side": side, "state": s["state"], "digits": b["digits"], "class": b["class"], "pdh": b["pdh"],
                      "pdl": b["pdl"], "mid": b["mid"], "level": s["level"], "extreme": s["extreme"],
                      "taken_t": s["taken_t"], "session": s["session"], "beyond_pips": s["beyond_pips"], "unit": b["unit"]}
        for kind, t, close in row["sides"][side]["events"]:
            if kind == "swept":
                note = (f"{sym} traded {s['beyond_pips']} {b['unit']} {'above' if high else 'below'} the previous day "
                        f"{side} {s['level']} ({s['session']}, extreme {s['extreme']}) and the 1H candle closed back inside "
                        f"at {round(close, b['digits'])}. Midpoint {b['mid']}, {opp_name} {opp}.")
            else:
                note = f"1H closed back {'above' if high else 'below'} the previous day {side} {s['level']} at {round(close, b['digits'])}: no longer a sweep."
            stage(rec, kind, t, note, round(close, b["digits"]))
        out.append(rec)
    return out
