"""Strategy lab: per-trade measurements from the backtest evidence (`ev`) and candles, then which conditions separate
winners from losers. Discipline: rules are found on the TUNE years and only checked on the VALIDATE years; the LOCK
year is never analysed (only counted) so it can serve as one final, untouched test.
"""
from __future__ import annotations

import bisect
import math
import statistics
from datetime import datetime, timezone
from zoneinfo import ZoneInfo

from . import news

NY = ZoneInfo("America/New_York")
TFN = {60: "1m", 120: "2m", 180: "3m", 240: "4m", 300: "5m", 900: "15m"}
DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]
MIN_RULE_TRADES = 120  # a rule must keep at least this many tune trades


def _ts(y):
    return int(datetime(y, 1, 1, tzinfo=timezone.utc).timestamp())


def period_of(t, tune_end=2024, validate_end=2026):
    return "tune" if t < _ts(tune_end) else "validate" if t < _ts(validate_end) else "lock"


def _atr(bars, n=14):
    """Wilder ATR after each bar; bars = (t, o, h, l, c)."""
    out, a, prev = [], None, None
    for b in bars:
        tr = b[2] - b[3] if prev is None else max(b[2] - b[3], abs(b[2] - prev), abs(b[3] - prev))
        a = tr if a is None else (a * (n - 1) + tr) / n
        out.append(a)
        prev = b[4]
    return out


def stats(rs):
    if not rs:
        return {"n": 0, "avg": None, "win": None, "total": 0.0}
    return {"n": len(rs), "avg": round(statistics.fmean(rs), 4), "win": round(sum(r > 0 for r in rs) / len(rs) * 100, 1),
            "total": round(sum(rs), 2)}


class Lab:
    def __init__(self, charts):
        self.charts = charts

    def _bars(self, sym, tf, a, b):
        rows = []
        for batch in self.charts.history_batches(sym, tf, a, b):
            rows.extend((r[0], r[1], r[2], r[3], r[4]) for r in batch)
        return rows

    def features(self, job):
        """One dict per trade with evidence: idx, period, r and the measurements."""
        trades = [(i, t) for i, t in enumerate(job["result"]["trades"]) if t.get("ev")]
        if not trades:
            return []
        out = []
        news_days = {datetime.fromtimestamp(e, NY).date() for e in news.events()}
        by_sym = {}
        for i, t in trades:
            by_sym.setdefault(t["symbol"], []).append((i, t))
        for sym, items in by_sym.items():
            a = min(t["t_entry"] for _, t in items) - 40 * 86400
            b = max(t["t_exit"] for _, t in items)
            h1 = self._bars(sym, "h1", a, b)
            d1 = self._bars(sym, "d1", a - 200 * 86400, b)
            h1_atr, d1_atr = _atr(h1), _atr(d1)
            h1_t = [x[0] for x in h1]
            h1_end = [x + 3600 for x in h1_t]
            d1_t = [x[0] for x in d1]
            for i, t in items:
                ev, long = t["ev"], t["dir"] == "long"
                te, entry = t["t_entry"], t["entry"]
                k = bisect.bisect_right(h1_end, te) - 1
                atr = h1_atr[k] if k >= 0 else None
                if not atr:
                    continue
                kd = bisect.bisect_right(d1_t, ev["bias_t"]) - 1
                bias = d1[kd] if kd >= 0 else None
                datr = d1_atr[kd] if kd >= 0 else None
                med = statistics.median(d1_atr[max(0, kd - 100):kd + 1]) if kd >= 0 else None
                f = {}
                loc = datetime.fromtimestamp(te, NY)
                f["Session"] = "NY morning" if ev["window"] == "ny" else "Asian"
                f["Direction"] = "Long" if long else "Short"
                f["Weekday"] = DAYS[loc.weekday()]
                f["Minutes into window"] = (te - ev["ws"]) / 60
                f["Trigger timeframe"] = TFN.get(ev["inv"]["tf_secs"], str(ev["inv"]["tf_secs"]))
                s, z, leg, g = ev.get("sweep"), ev.get("zone"), ev["leg"], ev["gap"]
                f["Swept level"] = s["kind"] if s else "none"
                if s:
                    classic = (s["side"] == "low") == long  # longs after sell-side liquidity, shorts after buy-side
                    f["Swept side"] = "opposite (classic)" if classic else "same side"
                    ext = min(leg["p0"], leg["p1"]) if s["side"] == "low" else max(leg["p0"], leg["p1"])
                    f["Sweep depth (×ATR)"] = abs(ext - s["level"]) / atr
                    f["Sweep → entry (min)"] = (te - s["t"]) / 60
                if z:
                    f["HTF zone"] = f"{z['tf'].upper()} FVG"
                    lo, hi = z["lo"], z["hi"]
                    # where the leg's extreme ended relative to the zone: 0 = inside, + = short of it, − = through it
                    p = leg["p1"]
                    if long:
                        f["Leg end vs zone (×ATR)"] = 0.0 if lo <= p <= hi else (p - hi) / atr if p > hi else (p - lo) / atr
                        f["Entry above zone (×ATR)"] = (entry - hi) / atr
                    else:
                        f["Leg end vs zone (×ATR)"] = 0.0 if lo <= p <= hi else (lo - p) / atr if p < lo else (hi - p) / atr
                        f["Entry above zone (×ATR)"] = (lo - entry) / atr
                    k0 = bisect.bisect_left(h1_t, z["tap_t"])
                    closes = [x[4] for x, e in zip(h1[k0:k + 1], h1_end[k0:k + 1]) if e <= te]
                    broken = any(c < lo for c in closes) if long else any(c > hi for c in closes)
                    f["Zone closed through before entry"] = "yes" if broken else "no"
                    f["Tap → entry (h)"] = (te - z["tap_t"]) / 3600
                    f["Zone age at tap (h)"] = (z["tap_t"] - z["formed"]) / 3600
                    f["Zone size (×ATR)"] = (hi - lo) / atr
                f["Leg size (×ATR)"] = abs(leg["p0"] - leg["p1"]) / atr
                f["Leg duration (min)"] = abs(leg["t1"] - leg["t0"]) / 60
                f["Gap size (×ATR)"] = (g["hi"] - g["lo"]) / atr
                risk = abs(entry - t["stop"])
                f["Stop (×ATR 1H)"] = risk / atr
                f["Planned R"] = abs(t["target"] - entry) / risk if risk else None
                if bias:
                    rng = bias[2] - bias[3]
                    f["Bias candle body %"] = abs(bias[4] - bias[1]) / rng * 100 if rng else None
                if datr and med:
                    f["Daily volatility vs 100-day median"] = datr / med
                f["News day (CPI/NFP)"] = "yes" if loc.date() in news_days else "no"
                out.append({"idx": i, "t": te, "period": period_of(te), "r": t["r"], "f": f})
        return out

    def analyze(self, job):
        rows = self.features(job)
        per = {p: [x for x in rows if x["period"] == p] for p in ("tune", "validate", "lock")}
        base = {p: stats([x["r"] for x in per[p]]) for p in ("tune", "validate")}
        base["lock"] = {"n": len(per["lock"])}
        names = []
        for x in rows:
            for k in x["f"]:
                if k not in names:
                    names.append(k)
        feats, rules = [], []
        for name in names:
            vals = [(x, x["f"].get(name)) for x in rows if x["f"].get(name) is not None]
            numeric = all(isinstance(v, (int, float)) for _, v in vals)
            tune_vals = sorted(v for x, v in vals if x["period"] == "tune")
            if not tune_vals:
                continue
            if numeric:
                q = [tune_vals[min(len(tune_vals) - 1, int(len(tune_vals) * k / 4))] for k in (1, 2, 3)]
                edges = sorted(set(q))
                labels, assign = [], {}
                bounds = [-math.inf] + edges + [math.inf]
                for a, b in zip(bounds, bounds[1:]):
                    labels.append(_range_label(a, b))
                for x, v in vals:
                    assign[x["idx"]] = labels[bisect.bisect_right(edges, v)]
                buckets = labels
            else:
                buckets = sorted({v for _, v in vals}, key=lambda s: (s != "none", s))
                assign = {x["idx"]: v for x, v in vals}
            brows = []
            for lab in buckets:
                members = [x for x, _ in vals if assign[x["idx"]] == lab]
                brows.append({"label": lab, "tune": stats([x["r"] for x in members if x["period"] == "tune"]),
                              "validate": stats([x["r"] for x in members if x["period"] == "validate"]),
                              "lock_n": sum(x["period"] == "lock" for x in members),
                              "idx": [x["idx"] for x in members if x["period"] != "lock"]})
            spread = [b["tune"]["avg"] for b in brows if b["tune"]["n"] >= 30]
            feats.append({"name": name, "numeric": numeric, "buckets": brows,
                          "spread": round(max(spread) - min(spread), 4) if len(spread) > 1 else 0.0})
            # candidate rules: one threshold (numeric, deciles) or one category kept/dropped
            cands = []
            if numeric:
                cuts = sorted({tune_vals[int(len(tune_vals) * k / 10)] for k in range(1, 10)})
                for c in cuts:
                    cands.append((f"{name} ≥ {_num(c)}", lambda v, c=c: v >= c))
                    cands.append((f"{name} < {_num(c)}", lambda v, c=c: v < c))
            else:
                for lab in buckets:
                    cands.append((f"{name} = {lab}", lambda v, lab=lab: v == lab))
                    cands.append((f"{name} ≠ {lab}", lambda v, lab=lab: v != lab))
            for text, keep in cands:
                # trades without this measurement stay in (the rule only filters where it applies)
                kept = [x for x in rows if x["f"].get(name) is None or keep(x["f"][name])]
                st = stats([x["r"] for x in kept if x["period"] == "tune"])
                if st["n"] < MIN_RULE_TRADES or st["avg"] is None or st["avg"] <= (base["tune"]["avg"] or 0):
                    continue
                rs = [x["r"] for x in kept if x["period"] == "tune"]
                sd = statistics.pstdev(rs) or 1.0
                vs = stats([x["r"] for x in kept if x["period"] == "validate"])
                rules.append({"rule": text, "feature": name, "tune": st, "validate": vs, "t": round(st["avg"] / sd * math.sqrt(st["n"]), 2),
                              "kept": round(st["n"] / max(1, base["tune"]["n"]) * 100),
                              "holds": bool(vs["n"] and vs["avg"] is not None and vs["avg"] > max(0.0, base["validate"]["avg"] or 0))})
        rules.sort(key=lambda r: -r["t"])
        best_per_feature, seen = [], set()
        for r in rules:
            if r["feature"] in seen:
                continue
            seen.add(r["feature"])
            best_per_feature.append(r)
        feats.sort(key=lambda f: -f["spread"])
        return {"periods": {"tune": "2020–2023", "validate": "2024–2025", "lock": "2026 (locked)"}, "baseline": base,
                "features": feats, "rules": best_per_feature[:20], "trades": len(rows),
                "note": f"{len(rules)} candidate rules tested on the tune years; with this many tries some look good by "
                        "chance — trust a rule only if it also holds in the validate years and makes sense on the screenshots."}


def _num(v):
    return f"{v:.0f}" if abs(v) >= 100 else f"{v:.2f}" if abs(v) < 10 else f"{v:.1f}"


def _range_label(a, b):
    if a == -math.inf:
        return f"< {_num(b)}"
    if b == math.inf:
        return f"≥ {_num(a)}"
    return f"{_num(a)} – {_num(b)}"
