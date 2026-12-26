"""Executed trades in the terminal: the annotated chart of one trade (Rust nova-shot, the same drawing as the backtest
screenshots: HTF zone, sweep, leg, inverted gap, entry / stop / target) and AI trade-management advice while it runs
(or a review once closed). Only market data and the trade's own numbers are sent to the AI — no account data.
"""
from __future__ import annotations

import json
import time
from datetime import datetime

from . import ai, news
from .config import M4H_SYMBOLS
from .shots import rule_lines

ADVISOR = """You are the trade-management assistant inside a trading terminal. You advise on ONE trade using ONLY the
data in the user message (the trade, the engine's setup evidence and rule checks, candles, the clock). Never invent prices.
The strategy is in the message (the rule the engine took the trade with and every check with its numbers). In short:
daily bias (yesterday's close above / below the close before it) → the first touch of an untouched 4H fair value gap in
the bias direction, the zone holding → a marked level swept → entry on a 1–5m close through the leg's newest FVG (the
inverse FVG); stop beyond the leg; target the nearest untaken 1H liquidity.
Typical management questions: is the reaction still valid (price holding above/below the zone and the inverted gap), has
structure shifted against the trade, should the stop move to break-even after ~1R, is news or the session end close.
Be concise, practical and honest. This is education, not financial advice; the trader decides.
Reply with a JSON object only:
{"action": "hold" | "protect" | "reduce" | "exit" | "review",
 "summary": "<2-3 sentences>",
 "points": ["<one short observation each, max 5>"],
 "stop": <suggested stop price or null>,
 "answer": "<reply to the trader's question, or empty>"}
Use "review" for a closed trade (what was good or wrong about the entry and the management)."""

ACTIONS = ("hold", "protect", "reduce", "exit", "review")


def _ny(t, fmt="%a %d %b %H:%M"):
    return datetime.fromtimestamp(t, news.NY).strftime(fmt)


def as_shot_trade(t, now=None):
    """A journal trade in the shape `Shots` draws (an open trade ends now at the current price)."""
    now = int(now or time.time())
    is_open = t["status"] == "open"
    end = now if is_open or not t.get("closed") else t["closed"]
    exit_ = t.get("price") if is_open else t.get("exit")
    return {"symbol": t["symbol"], "dir": t["dir"], "t_entry": t["opened"] // 60 * 60, "t_exit": max(end, t["opened"] + 120),
            "entry": t["entry"], "stop": t["sl"] if t.get("sl") is not None else t["plan"]["sl"],
            "target": t["tp"] if t.get("tp") is not None else t["plan"]["tp"],
            "exit": exit_ if exit_ is not None else t["entry"], "r": t.get("r") or 0.0, "ev": t.get("ev")}


def shot(shots, t, size="full", dark=False):
    req = shots.request({"result": {"trades": [as_shot_trade(t)], "tf": "m5"}}, 0, size, dark)
    if t["status"] == "open":
        r = t.get("r")
        req["header_right"] = f"open · {r:+.2f}R" if r is not None else "open"
        req["header_color"] = "#1f9d55" if (r or 0) >= 0 else "#d14343"
    return shots.render(req)


def _rows(charts, sym, tf, a, b):
    return [r for batch in charts.history_batches(sym, tf, a, b) for r in batch]


def context(charts, t, now=None):
    """Everything the advisor may use, as text."""
    now = int(now or time.time())
    sym, long = t["symbol"], t["dir"] == "long"
    digits = M4H_SYMBOLS.get(sym, {}).get("digits", 2)
    f = lambda x: "—" if x is None else f"{x:.{digits}f}"  # noqa: E731
    plan_sl = t["plan"].get("sl")
    risk = abs(t["entry"] - plan_sl) if t.get("entry") is not None and plan_sl is not None else None
    end = now if t["status"] == "open" else (t.get("closed") or now)
    lines = [f"Trade: {sym} {t['dir']} {t.get('lots')} lots · status {t['status']} · source {t['source']}",
             f"Opened {_ny(t['opened'])} NY ({(end - t['opened']) // 60} min in trade) · entry {f(t['entry'])} · stop {f(t.get('sl'))} "
             f"(planned {f(plan_sl)}) · target {f(t.get('tp'))} · risk {f(risk)} per unit"]
    if t["status"] == "open":
        lines.append(f"Now {_ny(now)} NY · price {f(t.get('price'))} · {t.get('r')} R · P/L {t.get('pnl')} (account currency)")
    else:
        lines.append(f"Closed {_ny(t['closed']) if t.get('closed') else '?'} NY at {f(t.get('exit'))} · {t.get('r')} R · "
                     f"P/L {t.get('pnl')} · outcome {t.get('outcome')}")
    m1 = _rows(charts, sym, "m1", t["opened"] // 60 * 60, end)
    if m1 and risk:
        hi, lo = max(r[2] for r in m1), min(r[3] for r in m1)
        best, worst = ((hi - t["entry"]) / risk, (t["entry"] - lo) / risk) if long else ((t["entry"] - lo) / risk, (hi - t["entry"]) / risk)
        lines.append(f"Excursion since entry (1m): best +{best:.2f}R, worst −{worst:.2f}R")
    ev = t.get("ev")
    if ev:
        z, s, g = ev.get("zone"), ev.get("sweep"), ev.get("gap") or {}
        lines.append(f"Setup (engine): grade {ev.get('grade') or '—'} · window {ev.get('window')} "
                     f"{_ny(ev['ws'], '%H:%M')}–{_ny(ev['we'], '%H:%M')} NY")
        if z:
            lines.append(f"HTF zone: {z['tf'].upper()} {'bullish' if long else 'bearish'} FVG {f(z['lo'])}–{f(z['hi'])}, formed "
                         f"{_ny(z['formed'])}, first touch {_ny(z['tap_t'])} NY")
        if s:
            lines.append(f"Liquidity swept: {s['kind']} {s['side']} {f(s['level'])} at {_ny(s['t'])} NY")
        if ev.get("leg"):
            lines.append(f"Manipulation leg: {f(ev['leg']['p0'])} ({_ny(ev['leg']['t0'], '%H:%M')}) → {f(ev['leg']['p1'])} "
                         f"({_ny(ev['leg']['t1'], '%H:%M')})")
        if g:
            lines.append(f"Inverted gap: {g.get('tf_secs', 0) // 60}m FVG {f(g.get('lo'))}–{f(g.get('hi'))}")
        if ev.get("rule") in ("reaction", "playbook"):
            lines.append(f"Rules the engine checked ({ev['rule']} rule, with their numbers):")
            lines += [("  met: " if r["ok"] else "  NOT met: ") + r["text"] for r in rule_lines(as_shot_trade(t, now), ev, digits)]
    else:
        lines.append("Setup: manual trade from the order ticket (no engine evidence).")
    soon = [e for e in news.events(now - 3600) if now - 1800 <= e <= now + 3 * 3600]
    lines.append("High-impact news (CPI/NFP) within 3 h: " + (", ".join(_ny(e, "%H:%M") for e in soon) if soon else "none"))
    for tf, n, label in (("m5", 36, "5m"), ("h1", 24, "1H")):
        bars = charts.bars(sym, tf, n)
        lines.append(f"Last {label} candles (NY time,o,h,l,c): " + ";".join(
            f"{_ny(b['t'], '%d %H:%M')},{f(b['o'])},{f(b['h'])},{f(b['l'])},{f(b['c'])}" for b in bars))
    return "\n".join(lines)


def parse(text):
    s, e = text.find("{"), text.rfind("}")
    try:
        out = json.loads(text[s:e + 1]) if s >= 0 and e > s else {}
    except ValueError:
        out = {}
    if not out:
        return {"action": "hold", "summary": text.strip()[:1200], "points": [], "stop": None, "answer": ""}
    out["action"] = out.get("action") if out.get("action") in ACTIONS else "hold"
    out["points"] = [str(p) for p in out.get("points") or [] if p][:5]
    try:
        out["stop"] = float(out["stop"]) if out.get("stop") is not None else None
    except (TypeError, ValueError):
        out["stop"] = None
    return out


def advice(charts, t, question=""):
    ctx = context(charts, t)
    msg = ctx + (f"\nTrader's question: {question}" if question else "")
    return {**parse(ai.complete([{"role": "user", "content": msg}], system=ADVISOR)), "at": int(time.time())}
