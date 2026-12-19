"""PB Theory (engine/pbtheory.py) → board rows and setup records for the /pb tab.

Per market: 4H / 1H FVG zones that are still valid — waiting (price not back yet), retest (price is in or has tapped
the zone, waiting for the 5m inversion; the trigger level is shown) and triggered (entry taken, trade followed).
Records: one per zone once it is retested, stage "retest" then "triggered", then target / stopped."""
from __future__ import annotations

from datetime import timedelta

from .m4h import NY
from .pbtheory import DEFAULTS
from .setups import stage

LIVE = ("waiting", "watching", "triggered")
SHOW_TRIGGERED_H = 48       # triggered zones stay on the board this long after the entry
NEAREST_WAITING = 2         # waiting zones per timeframe and side


def _t(t):
    return t.astimezone(NY).strftime("%a %d %b %H:%M")


def why(z, f):
    bull = z["dir"] == "bullish"
    hl, side = ("low", "below") if bull else ("high", "above")
    out = [f"{z['tf'].upper()} {'bullish' if bull else 'bearish'} FVG {f(z['lo'])} – {f(z['hi'])} from the {_t(z['t'])} "
           f"candle (candle 1 and 3 wicks don't meet); still valid: no {z['tf'].upper()} close {side} it."]
    if z.get("with_trend") is not None:
        out.append("With the 4H trend (continuation)." if z["with_trend"] else
                   "Against the 4H structure when it formed (counter-trend: the videos want cleaner structure for these).")
    if z["tap_t"] is None:
        out.append("Waiting for price to come back into it (retest).")
        return out
    out.append(f"Retest: price traded back into it at {_t(z['tap_t'])}.")
    if z.get("gaps"):
        out.append(f"Manipulation leg into the zone: {hl} {f(z['leg_low'])}, {z['gaps']} 5m {'bearish' if bull else 'bullish'} "
                   f"FVG{'s' if z['gaps'] != 1 else ''} in it; trigger = a 5m close {'above' if bull else 'below'} "
                   f"{f(z['trigger'])} (all of them inverted).")
    elif z["state"] == "watching":
        out.append("No 5m FVG in the leg into the zone yet — no trade without one.")
    if z["state"] == "triggered":
        t = z["trades"]
        tl = t["TLIQ"]
        out.append(f"Triggered {_t(z['entry_t'])}: {'buy' if bull else 'sell'} {f(z['entry'])}, stop {f(z['stop'])} "
                   f"(leg {hl} wick + spread), 1R {f(t['T1R']['tp'])}, 2R {f(t['T2R']['tp'])}"
                   + (f", liquidity {f(tl['tp'])} ({tl['rr']}R)." if tl["tp"] is not None else "."))
    return out


def board_row(sym, cfg, zones, price, atr_by_tf, now):
    dg = cfg["digits"]
    f = lambda v: None if v is None else round(v, dg)  # noqa: E731
    fs = lambda v: "—" if v is None else f"{v:.{dg}f}"  # noqa: E731
    rows = []
    for z in zones:
        if z["state"] not in LIVE:
            continue
        if z["state"] == "triggered" and z["entry_t"] < now - timedelta(hours=SHOW_TRIGGERED_H):
            continue
        bull = z["dir"] == "bullish"
        edge = z["hi"] if bull else z["lo"]
        atr = atr_by_tf.get(z["tf"]) or z["atr"]
        dist = None if price is None or not atr else round(((price - edge) if bull else (edge - price)) / atr, 2)
        o = {"tf": z["tf"], "dir": z["dir"], "t": z["t"].isoformat(), "formed": z["formed"].isoformat(),
             "zone": [f(z["lo"]), f(z["hi"])], "state": z["state"], "tap_t": z["tap_t"] and z["tap_t"].isoformat(),
             "in_zone": price is not None and z["lo"] <= price <= z["hi"], "dist_atr": dist,
             "trigger": f(z.get("trigger")), "leg_low": f(z.get("leg_low")), "gaps": z.get("gaps", 0),
             "with_trend": z.get("with_trend"),
             "why": why(z, fs)}
        if z["state"] == "triggered":
            o.update(entry=f(z["entry"]), stop=f(z["stop"]), entry_t=z["entry_t"].isoformat(), disp=z.get("disp"),
                     trades={k: {"tp": f(v["tp"]), "rr": v.get("rr"), "outcome": v["outcome"], "R": v.get("R")}
                             for k, v in z["trades"].items()})
        rows.append(o)
    waiting = [o for o in rows if o["state"] == "waiting"]
    keep = []
    for tf in ("h4", "h1"):
        for d in ("bullish", "bearish"):
            keep += sorted((o for o in waiting if o["tf"] == tf and o["dir"] == d),
                           key=lambda o: abs(o["dist_atr"] or 99))[:NEAREST_WAITING]
    rows = [o for o in rows if o["state"] != "waiting"] + keep
    return {"symbol": sym, "class": cfg["class"], "digits": dg, "unit": "pips" if cfg["class"] == "fx" else "pts",
            "price": f(price), "zones": rows}


def records(sym, cfg, zones):
    """Setup records (pop-ups) for retested zones: stage retest → triggered → target (1R) / stopped."""
    dg = cfg["digits"]
    f = lambda v: None if v is None else round(v, dg)  # noqa: E731
    fs = lambda v: "—" if v is None else f"{v:.{dg}f}"  # noqa: E731
    out = []
    for z in zones:
        if z["tap_t"] is None:
            continue
        bull = z["dir"] == "bullish"
        tf = z["tf"].upper()
        rec = {"id": f"{sym}-PBT-{z['tf']}-{z['dir'][:4]}-{int(z['formed'].timestamp())}", "symbol": sym, "setup": "PBT",
               "name": f"PB {tf} {'bullish' if bull else 'bearish'} FVG retest", "dir": z["dir"], "poi_tf": z["tf"],
               "confirm_tf": "m5", "key_t": z["formed"].isoformat(),
               "poi": {"kind": f"{tf} FVG", "tf": z["tf"], "low": f(z["lo"]), "high": f(z["hi"]),
                       "formed": z["formed"].isoformat(), "candle": z["t"].isoformat()},
               "timeline": [], "stage": None, "stage_t": None, "entry": f(z.get("entry")), "stop": f(z.get("stop")),
               "tp1": None, "tp1_name": "1R", "tp2": None, "tp3": None, "rr": 1.0, "result_r": None, "grade": "A",
               "grade_note": "PB Theory: HTF FVG retest + 5m inversion", "checklist": [], "score": 0,
               "pb": {"why": why(z, fs), "state": z["state"], "with_trend": z.get("with_trend")}}
        stage(rec, "retest", z["tap_t"], f"Price is back in the {tf} {'bullish' if bull else 'bearish'} FVG "
              f"{fs(z['lo'])} – {fs(z['hi'])}: wait for a 5m inversion {'up' if bull else 'down'}.", f(z["hi"] if bull else z["lo"]))
        if z["state"] == "triggered":
            t1 = z["trades"]["T1R"]
            rec["tp1"], rec["tp2"] = f(t1["tp"]), f(z["trades"]["T2R"]["tp"])
            stage(rec, "triggered", z["entry_t"], f"5m closed {'above' if bull else 'below'} {fs(z['trigger'])}: "
                  f"{'buy' if bull else 'sell'} {fs(z['entry'])}, stop {fs(z['stop'])}, 1R {fs(t1['tp'])}, "
                  f"2R {fs(z['trades']['T2R']['tp'])}", f(z["entry"]))
            if t1["outcome"] in ("target", "stopped"):
                rec["result_r"] = t1["R"]
                stage(rec, t1["outcome"], t1["exit_t"], f"{'1R target' if t1['outcome'] == 'target' else 'Stop'} hit "
                      f"({t1['R']:+.2f}R)", f(t1["tp"] if t1["outcome"] == "target" else z["stop"]))
        elif z["state"] in ("invalidated", "expired"):
            end = z["inv_t"] if z["state"] == "invalidated" else z["tap_t"] + timedelta(hours=DEFAULTS["window_h"][z["tf"]])
            stage(rec, z["state"], end,
                  "Zone closed through — no longer valid." if z["state"] == "invalidated" else "No 5m inversion in time.")
        out.append(rec)
    return out
