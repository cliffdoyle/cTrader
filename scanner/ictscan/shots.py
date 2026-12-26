"""Annotated backtest trade screenshots, drawn on the server by the Rust chart (`chart/` → nova-shot).

Two panels under a header: higher-timeframe context (the tapped FVG, the swept level, the 1H target) and the execution
chart (session window, sweep, leg, the watched gap and its timeframe, the inversion candle, entry/stop/target boxes and
the exit). Trades without evidence (other strategies) get the execution panel with the position only.
Rendered on demand (~40 ms) and cached by the browser — nothing is stored on disk.
"""
from __future__ import annotations

import json
import os
import subprocess
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

from .chartdata import TF_SEC
from .config import M4H_SYMBOLS

NY = ZoneInfo("America/New_York")
GREEN, RED, GOLD, GOLD_DEEP, BLUE, PURPLE, INK = "#1f9d55", "#d14343", "#c9a23f", "#9c7a22", "#3d6b8e", "#7b5ea7", "#2a2824"
SIZES = {"full": (1800, 820, 2.0), "thumb": (760, 400, 1.0)}
TF_NAME = {60: "1m", 120: "2m", 180: "3m", 240: "4m", 300: "5m", 900: "15m", 1800: "30m", 3600: "1H", 14400: "4H", 86400: "D"}


def find_shot():
    here = Path(__file__).resolve().parent.parent / "chart" / "target" / "release"
    for p in (os.environ.get("ICTSCAN_SHOT_BIN"), "/app/bin/nova-shot", here / "nova-shot.exe", here / "nova-shot"):
        if p and Path(p).exists():
            return str(p)
    return None


def _ny(t):
    return datetime.fromtimestamp(t, NY)


def _pick_tf(finest, start, end, max_bars):
    """The chart timeframe: the largest stored one not above `finest` (a 2m gap → 1m candles), stepped up only while
    [start, end] would need more than `max_bars` candles."""
    order = ("m1", "m5", "m15", "h1", "h4", "d1")
    base = max((k for k, tf in enumerate(order) if TF_SEC[tf] <= finest), default=0)
    for tf in order[base:]:
        if (end - start) / TF_SEC[tf] <= max_bars:
            return tf
    return "d1"


def _fmt(p, digits):
    return f"{p:,.{digits}f}"


def _zone_name(z, long, digits):
    """'4H bullish FVG · 1.8 pts' — a long reacts from a bullish gap, a short from a bearish one."""
    tf = TF_NAME.get(TF_SEC.get(z["tf"], 0), z["tf"])
    return f"{tf} {'bullish' if long else 'bearish'} FVG · {_fmt(abs(z['hi'] - z['lo']), digits)} pts"


WINDOW_NAME = {"ny": "NY AM", "asian": "Asian", "day": "any time"}


def rule_lines(t, ev, digits):
    """The rule the trade was taken with, one line per rule with the numbers it was checked with (screenshot footer, AI
    context). Playbook (live since 2026-12-26) or reaction."""
    if ev.get("rule") != "reaction":
        return _playbook_lines(t, ev, digits)
    f = lambda x: "—" if x is None else _fmt(x, digits)  # noqa: E731
    long = t["dir"] == "long"
    hm = lambda x: _ny(x).strftime("%a %d %b %H:%M")  # noqa: E731
    out = []
    b = ev.get("bias")
    if b:
        out.append((True, f"1 · Bias: daily close {f(b['c'])} {'above' if long else 'below'} the prior close {f(b['prev_c'])} "
                          f"(body {b['body'] * 100:.0f}% of the range)"))
    z = ev.get("zone")
    if z:
        txt = f"2 · Zone: {TF_NAME.get(TF_SEC.get(z['tf'], 0), z['tf'])} {'bullish' if long else 'bearish'} FVG {f(z['lo'])}–{f(z['hi'])}, formed {hm(z['formed'])}"
        if z.get("size_atr"):
            txt += f" · {z['size_atr']:.1f}× ATR" + (f" (min {ev['zone_min_atr']:g}×)" if ev.get("zone_min_atr") else "")
        if z["tf"] == "h1" and ev.get("h1_trend"):
            txt += " · 4H structure with the bias"
        out.append((True, txt))
        out.append((True, f"3 · First touch of the zone, made by the manipulation leg: {hm(z['tap_t'])} NY"))
        if ev.get("zone_hold"):
            out.append((True, f"4 · Zone held: no 5m close {'below' if long else 'above'} {f(z['lo'] if long else z['hi'])} before the entry"))
    s, leg = ev.get("sweep"), ev.get("leg") or {}
    out.append((bool(s), f"5 · Liquidity: {s['kind']} {s['side']} {f(s['level'])} swept by the leg's {'low' if long else 'high'} "
                         f"{f(leg.get('p1'))} → {ev.get('grade', '')}" if s else "5 · Liquidity: the leg swept no marked level or 15m swing (grade A)"))
    g, inv = ev.get("gap") or {}, ev.get("inv") or {}
    out.append((True, f"6 · Entry: {TF_NAME.get(g.get('tf_secs'), '?')} IFVG {f(g.get('lo'))}–{f(g.get('hi'))} closed through at "
                      f"{_ny(inv['t1']).strftime('%H:%M') if inv.get('t1') else '?'} NY → {f(t['entry'])}"))
    sr = ev.get("stop_rule") or {}
    st = f"7 · Stop {f(t['stop'])}: beyond the leg's {'low' if long else 'high'} ({f(sr.get('leg'))} incl. spread)"
    if sr.get("floored"):
        st += f", widened to {sr.get('min_atr'):g}× the 5m ATR"
    out.append((True, st))
    if t.get("target") is not None and sr:
        out.append((sr.get("rr", 0) >= sr.get("min_rr", 0) - 1e-6,
                    f"8 · Target {f(t['target'])}: nearest untaken 1H liquidity, {sr.get('rr', 0):.1f}R (minimum {sr.get('min_rr', 0):g}R)"))
    return [{"ok": ok, "text": txt} for ok, txt in out]


def _playbook_lines(t, ev, digits):
    f = lambda x: "—" if x is None else _fmt(x, digits)  # noqa: E731
    long = t["dir"] == "long"
    hm = lambda x: _ny(x).strftime("%a %d %b %H:%M")  # noqa: E731
    out = []
    b = ev.get("bias")
    if b:
        out.append((True, f"1 · Bias: daily close {f(b['c'])} {'above' if long else 'below'} the prior close {f(b['prev_c'])} "
                          f"(body {b['body'] * 100:.0f}% of the range)"))
    z = ev.get("zone")
    if z:
        out.append((True, f"2 · Level: first touch of the {TF_NAME.get(TF_SEC.get(z['tf'], 0), z['tf'])} {'bullish' if long else 'bearish'} "
                          f"FVG {f(z['lo'])}–{f(z['hi'])} (formed {hm(z['formed'])}) at {hm(z['tap_t'])} NY"))
        if ev.get("zone_hold"):
            out.append((True, f"3 · Zone held: no 5m close {'below' if long else 'above'} {f(z['lo'] if long else z['hi'])} before the entry"))
    s = ev.get("sweep")
    out.append((bool(s), f"4 · Sweep: {s['kind']} {s['side']} {f(s['level'])} taken at {_ny(s['t']).strftime('%H:%M')} NY "
                         f"({WINDOW_NAME.get(ev.get('window'), ev.get('window'))} window)" if s else "4 · Sweep: none"))
    g, inv = ev.get("gap") or {}, ev.get("inv") or {}
    out.append((True, f"5 · Entry: {TF_NAME.get(g.get('tf_secs'), '?')} IFVG {f(g.get('lo'))}–{f(g.get('hi'))} closed through at "
                      f"{_ny(inv['t1']).strftime('%H:%M') if inv.get('t1') else '?'} NY → {f(t['entry'])}"))
    d = ev.get("dist")
    if d:
        ok = not d.get("max") or d["atr"] <= d["max"] + 1e-9
        where = "inside the zone" if d["atr"] <= 0 else f"{d['atr']:.2f}× the 1H ATR beyond the zone"
        out.append((ok, f"6 · Distance: entry {where}" + (f" (max {d['max']:g}×)" if d.get("max") else "")))
    sr, leg = ev.get("stop_rule") or {}, ev.get("leg") or {}
    st = f"7 · Stop {f(t['stop'])}: beyond the sweep leg's {'low' if long else 'high'} {f(leg.get('p1'))} (incl. spread)"
    if sr.get("floored"):
        st += f", widened to {sr.get('min_atr'):g}× the 5m ATR"
    out.append((True, st))
    if t.get("target") is not None and sr:
        out.append((sr.get("rr", 0) >= sr.get("min_rr", 0) - 1e-6,
                    f"8 · Target {f(t['target'])}: nearest 1H swing, {sr.get('rr', 0):.1f}R (minimum {sr.get('min_rr', 0):g}R)"))
    out.append((True, "9 · Limits: within the day's 2 trades, before 2 losses or a win, not within 30 min after CPI/NFP"))
    return [{"ok": ok, "text": txt} for ok, txt in out]


class Shots:
    def __init__(self, charts):
        self.charts = charts

    def _bars(self, sym, tf, a, b):
        rows = []
        for batch in self.charts.history_batches(sym, tf, a, b):
            rows.extend(list(r) for r in batch)
        return rows

    def request(self, job, i, size="full", dark=False):
        """The nova-shot request (JSON-able dict) for trade `i` of a finished job."""
        res = job["result"]
        t = res["trades"][i]
        sym, ev = t["symbol"], t.get("ev")
        digits = M4H_SYMBOLS.get(sym, {}).get("digits", 2)
        long = t["dir"] == "long"
        win = t["r"] > 0
        w, h, dpr = SIZES.get(size, SIZES["full"])
        te, tx = t["t_entry"], t["t_exit"]
        risk = abs(t["entry"] - t["stop"])
        fill_tf = res.get("tf") or "m5"

        # ---- execution panel (switches to a coarser timeframe when the trade is long) ----
        finest = (ev or {}).get("gap", {}).get("tf_secs") or TF_SEC.get(fill_tf, 300)
        start = min(x for x in (te - 40 * finest, (ev or {}).get("leg", {}).get("t0"), (ev or {}).get("sweep", {}) and ev["sweep"]["t"],
                                (ev or {}).get("ws")) if x)
        end = tx + max(15 * finest, (tx - te) // 6)
        tf = _pick_tf(finest, start, end, 420 if size == "full" else 260)
        trig = f"{TF_NAME.get(ev['inv']['tf_secs'], '')} inversion" if ev else ""
        exe = self._panel(t, ev, sym, digits, start - 6 * TF_SEC[tf], end, tf, f"execution · {trig}".strip(" ·"))
        r_txt = f"{t['r']:+.2f}R"
        when = _ny(te).strftime("%a %d %b %Y %H:%M NY")
        head = f"{sym} · {'Long' if long else 'Short'} · {when}"
        if ev:
            head += f" · {WINDOW_NAME.get(ev['window'], ev['window'])} · stop beyond {'the leg' if ev['stop'] == 'leg' else 'the inversion candle'}"
        right = f"{r_txt}  {'target' if win else 'stop'}  ·  risk {_fmt(risk, digits)}"
        req = {"width": w, "height": h, "dpr": dpr, "dark": dark, "header": head, "header_right": right,
               "header_color": GREEN if win else RED, "panels": [exe]}
        if size == "thumb" or not ev:
            req["header"] = f"{sym} · {'Long' if long else 'Short'} · {_ny(te).strftime('%d %b %Y %H:%M')}"
            req["header_right"] = r_txt
            exe["weight"] = 1
            return req
        if ev.get("rule") in ("reaction", "playbook"):
            exe["title"] = f"4–8 · execution · {trig}"
            return self._reaction(req, t, ev, sym, digits, exe)

        # ---- context panel (1H, or 4H for a 4H/daily zone) ----
        z = ev.get("zone")
        ctf = "h4" if z and z["tf"] in ("h4", "d1") else "h1"
        csec = TF_SEC[ctf]
        c_start = te - 90 * csec
        if z:
            c_start = max(c_start, min(z["formed"] - 12 * csec, te - 30 * csec))
        c_end = max(tx, te + 6 * csec) + 8 * csec
        cbars = self._bars(sym, ctf, c_start, c_end)
        # the candle holding the entry is drawn as it stood at the entry (from 5m/1m); everything later is faded
        fade = None
        k = next((j for j, b in enumerate(cbars) if b[0] <= te < b[0] + csec), None)
        if k is not None:
            ftf = "m5" if te % 300 == 0 else "m1"
            part = [b for b in self._bars(sym, ftf, cbars[k][0], te - 1) if b[0] + TF_SEC[ftf] <= te]
            if part:
                cbars[k] = [cbars[k][0], part[0][1], max(b[2] for b in part), min(b[3] for b in part), part[-1][4], sum(b[5] for b in part)]
            fade = cbars[k][0] + csec if cbars[k][0] < te else te
        cov = [{"kind": "band", "t0": ev["ws"], "t1": ev["we"], "fill": BLUE + "14"}]
        if z:
            cov.append({"kind": "rect", "t0": z["formed"] - 3 * TF_SEC.get(z["tf"], csec), "t1": c_end, "p0": z["lo"], "p1": z["hi"],
                        "fill": GOLD + "2a", "stroke": GOLD_DEEP, "label": _zone_name(z, long, digits)})
        s = ev.get("sweep")
        if s:
            cov.append({"kind": "hline", "p": s["level"], "t0": c_start, "t1": s["t"], "color": PURPLE, "dash": True,
                        "label": f"{s['kind']} {s['side']}"})
        if ev.get("liq_t") and t["target"] is not None:
            cov.append({"kind": "marker", "t": ev["liq_t"] + csec // 2, "p": t["target"], "text": "target swing", "color": GREEN,
                        "below": not long})
        if t["target"] is not None:
            cov.append({"kind": "hline", "p": t["target"], "t0": te, "t1": c_end, "color": GREEN, "tag": True})
        cov.append({"kind": "hline", "p": t["entry"], "t0": te, "t1": c_end, "color": INK, "tag": True})
        cov.append({"kind": "hline", "p": t["stop"], "t0": te, "t1": c_end, "color": RED, "tag": True})
        cov.append({"kind": "marker", "t": te, "p": t["entry"], "text": "Entry", "color": INK, "below": long})
        bias_day = _ny(ev["bias_t"] + 12 * 3600).strftime("%a %d %b")
        ctx = {"symbol": sym, "digits": digits, "tf_secs": csec, "bars": cbars, "show_last": False, "overlays": cov, "weight": 1.0,
               "fade_after": fade,
               "title": f"context · bias from {bias_day} ({'bullish' if long else 'bearish'})",
               "view": {"from": c_start, "to": c_end, "margin": 2}}
        req["panels"] = [ctx, exe]
        base = _pick_tf(finest, 0, 0, 10 ** 9)  # the finest stored timeframe for the gap (2m gap → 1m)
        if TF_SEC[tf] > TF_SEC[base]:
            # the trade ran long and the execution chart stepped up: add a zoomed setup panel on the gap's timeframe
            bsec = TF_SEC[base]
            s0 = min(ev["leg"]["t0"], (ev.get("sweep") or {}).get("t", ev["leg"]["t0"])) - 15 * bsec
            setup = self._panel(t, ev, sym, digits, s0, te + 35 * bsec, base, f"setup · {trig}")
            exe["title"], exe["weight"], setup["weight"] = f"trade · {TF_NAME.get(TF_SEC[tf], tf)}", 1.3, 1.1
            req["panels"] = [ctx, setup, exe]
        return req

    def _panel(self, t, ev, sym, digits, start, end, tf, title):
        """Execution-style panel on `tf` over [start, end]: window, zone, sweep, leg, watched gap, inversion candle and the
        position (reward/risk boxes, levels, entry and exit markers)."""
        sec = TF_SEC[tf]
        bars = self._bars(sym, tf, start, end)
        te, tx, long, win = t["t_entry"], t["t_exit"], t["dir"] == "long", t["r"] > 0
        ov = []
        if ev:
            label = {"asian": "Asian 20:00–00:00 NY", "ny": "NY AM 08:30–12:00"}.get(ev["window"])
            if label:  # an all-day window would shade everything
                ov.append({"kind": "band", "t0": ev["ws"], "t1": ev["we"], "fill": BLUE + "12", "label": label})
            z = ev.get("zone")
            if z:
                ov.append({"kind": "rect", "t0": max(z["formed"], start), "t1": tx, "p0": z["lo"], "p1": z["hi"], "fill": GOLD + "1c",
                           "stroke": GOLD_DEEP + "aa", "label": f"{_zone_name(z, long, digits)} (tapped)", "fit": False})
            s = ev.get("sweep")
            if s:
                ov.append({"kind": "hline", "p": s["level"], "t0": start, "t1": s["t"] + 4 * sec, "color": PURPLE, "dash": True,
                           "label": f"Swept: {s['kind']} {s['side']}"})
            leg = ev["leg"]
            ov.append({"kind": "line", "t0": leg["t0"], "p0": leg["p0"], "t1": leg["t1"], "p1": leg["p1"], "color": BLUE, "width": 1.6})
            g = ev["gap"]
            gname = TF_NAME.get(g["tf_secs"], f"{g['tf_secs'] // 60}m")
            ov.append({"kind": "rect", "t0": g["t0"], "t1": ev["inv"]["t1"], "p0": g["lo"], "p1": g["hi"], "fill": RED + "24",
                       "stroke": RED + "cc", "label": f"{gname} FVG → inversed"})
            inv = ev["inv"]
            inside = [b for b in bars if inv["t0"] <= b[0] < inv["t1"]]
            if inside and sec <= inv["tf_secs"]:
                ov.append({"kind": "rect", "t0": inv["t0"], "t1": inv["t1"], "p0": min(b[3] for b in inside), "p1": max(b[2] for b in inside),
                           "fill": GOLD + "00", "stroke": INK, "label": None})
        risk = abs(t["entry"] - t["stop"])
        has_tp = t["target"] is not None  # a ticket order may have no take-profit
        rr = abs(t["target"] - t["entry"]) / risk if risk and has_tp else 0
        if has_tp:
            ov.append({"kind": "rect", "t0": te, "t1": tx, "p0": t["entry"], "p1": t["target"], "fill": GREEN + "20"})
        ov.append({"kind": "rect", "t0": te, "t1": tx, "p0": t["entry"], "p1": t["stop"], "fill": RED + "20"})
        tp_name = "1H liquidity" if ev and ev.get("liq_t") else f"{rr:.1f}R"
        if has_tp:
            ov.append({"kind": "hline", "p": t["target"], "t0": te, "t1": tx, "color": GREEN, "label": f"TP {tp_name}", "tag": True})
        ov.append({"kind": "hline", "p": t["entry"], "t0": te, "t1": tx, "color": INK, "label": "Entry", "tag": True})
        ov.append({"kind": "hline", "p": t["stop"], "t0": te, "t1": tx, "color": RED, "label": "SL", "tag": True})
        ov.append({"kind": "marker", "t": te, "p": t["entry"], "text": "Entry", "color": INK, "below": long})
        ov.append({"kind": "marker", "t": tx, "p": t["exit"], "text": f"{t['r']:+.2f}R", "color": GREEN if win else RED,
                   "below": (not long) if win else long})
        return {"symbol": sym, "digits": digits, "tf_secs": sec, "bars": bars, "show_last": False, "overlays": ov, "weight": 1.5,
                "title": title, "view": {"from": start, "to": end, "margin": 3}}

    def _reaction(self, req, t, ev, sym, digits, exe):
        """A trade with the rule's evidence (reaction or playbook): 1 daily bias · 2–3 the HTF zone and its first touch ·
        4–8 execution, with the rules checklist underneath — every rule shown with the numbers it was checked with."""
        long, te = t["dir"] == "long", t["t_entry"]
        D = 86400
        # 1 · daily bias: the bias candle and the close before it
        bt, b = ev["bias_t"], ev.get("bias") or {}
        d1 = self._bars(sym, "d1", bt - 16 * D, bt + 2 * D)
        dov = []
        if b:
            dov.append({"kind": "hline", "p": b["prev_c"], "t0": bt - 2 * D, "t1": bt + D, "color": INK, "dash": True, "label": "prior close"})
            dov.append({"kind": "hline", "p": b["c"], "t0": bt - D, "t1": bt + D, "color": GREEN if long else RED, "label": "bias close"})
            dov.append({"kind": "marker", "t": bt + D // 2, "p": b["h"] if long else b["l"], "text": "bias", "color": GREEN if long else RED,
                        "below": False if long else True})
        daily = {"symbol": sym, "digits": digits, "tf_secs": D, "bars": d1, "show_last": False, "overlays": dov, "weight": 0.55,
                 "fade_after": bt + D, "title": f"1 · daily bias {'bullish' if long else 'bearish'}",
                 "view": {"from": bt - 10 * D, "to": bt + D, "margin": 1}}
        panels = [daily]
        # 2–3 · the zone on its own timeframe and the leg's first touch
        z = ev.get("zone")
        if z:
            zsec = TF_SEC.get(z["tf"], 14400)
            z0, z1 = z["formed"] - 3 * zsec, te + 8 * zsec
            zb = self._bars(sym, z["tf"], z0 - 20 * zsec, z1)
            name = TF_NAME.get(zsec, z["tf"])
            zov = [{"kind": "rect", "t0": z0, "t1": te + 4 * zsec, "p0": z["lo"], "p1": z["hi"], "fill": GOLD + "33", "stroke": GOLD_DEEP,
                    "label": f"2 · {name} {'bullish' if long else 'bearish'} FVG"},
                   {"kind": "marker", "t": z["tap_t"], "p": z["hi"] if long else z["lo"], "text": "3 · first touch", "color": GOLD_DEEP,
                    "below": False if long else True},
                   {"kind": "marker", "t": te, "p": t["entry"], "text": "entry", "color": INK, "below": long}]
            panels.append({"symbol": sym, "digits": digits, "tf_secs": zsec, "bars": zb, "show_last": False, "overlays": zov, "weight": 0.9,
                           "fade_after": te, "title": f"2–3 · {name} zone · first touch" + (" by the leg" if ev.get("rule") == "reaction" else ""),
                           "view": {"from": z0 - 12 * zsec, "to": z1, "margin": 1}})
        panels.append(exe)
        req["panels"] = panels
        req["checklist"] = rule_lines(t, ev, digits)
        if ev.get("grade"):
            req["header"] += f" · grade {ev['grade']}"
        req["height"] = 920
        return req

    def png(self, job, i, size="full", dark=False):
        return self.render(self.request(job, i, size, dark))

    @staticmethod
    def render(req):
        exe = find_shot()
        if not exe:
            raise RuntimeError("screenshot renderer not installed (build scanner/chart)")
        p = subprocess.run([exe], input=json.dumps(req, separators=(",", ":")).encode(), capture_output=True, timeout=60)
        if p.returncode != 0:
            raise RuntimeError(f"nova-shot: {p.stderr.decode(errors='replace')[:200]}")
        return p.stdout
