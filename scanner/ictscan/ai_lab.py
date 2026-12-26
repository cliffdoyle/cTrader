"""AI strategy lab (admin): a chat with an AI analyst that reads everything the platform knows about the IFVG strategy
— the live rule and its parameters, the research notes, every backtest (summary, breakdowns, trades, the strategy lab's
measurements), the trade journal, the live engine's state and events, candles — and runs new backtests to test ideas.

It cannot trade or change anything live: improvements come back as proposals (parameter changes with the evidence) for
the trader to decide. Its backtests only use candles already cached on the server (nothing is downloaded), at most
ICTSCAN_AI_LAB_BACKTESTS a day. Each question runs on a background thread; the terminal polls the chat.
"""
from __future__ import annotations

import json
import logging
import os
import sqlite3
import statistics
import threading
import time
import uuid
from contextlib import closing
from datetime import datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

from . import ai
from .backtests import STRATEGIES
from .config import M4H_SYMBOLS
from .ifvg_live import MARKETS, PARAMS

log = logging.getLogger("ictscan.ailab")
NY = ZoneInfo("America/New_York")
LIVE_PARAMS = {k: v for k, v in PARAMS.items() if k != "live"}
IFVG_SCHEMA = STRATEGIES["ifvg"]["params"]
MAX_STEPS = 24            # tool calls per question; then the model must answer
TOOL_CHARS = 16_000       # one tool result as the model sees it
CONTEXT_CHARS = 350_000   # older tool results are dropped above this
DAILY_TURNS = int(os.environ.get("ICTSCAN_AI_LAB_DAILY", "40"))
DAILY_BACKTESTS = int(os.environ.get("ICTSCAN_AI_LAB_BACKTESTS", "30"))
BT_WAIT_S = 900
MAX_RUNNING = 2
TFS = ("d1", "h4", "h1", "m5", "m1")
README = next((p for p in (Path(__file__).resolve().parent.parent / "README.md", Path("/app/README.md")) if p.exists()), None)
NOTE_SECTIONS = ("Automation", "Live IFVG", "PB theory")

SCHEMA = """
CREATE TABLE IF NOT EXISTS ai_chats (id TEXT PRIMARY KEY, user_id INTEGER, title TEXT, created_at TEXT, updated_at TEXT,
    status TEXT, error TEXT, messages TEXT, usage TEXT);
CREATE TABLE IF NOT EXISTS ai_notes (id INTEGER PRIMARY KEY AUTOINCREMENT, created_at TEXT, title TEXT, body TEXT);
"""

SYSTEM = """You are the strategy analyst inside Nova Terminal, a trading platform. You work for one trader on his IFVG
strategy. Through tools you can read everything the platform knows: the live rule and its parameters, research notes,
every backtest (summaries, breakdowns, trades, the strategy lab's measurements), the journal of executed trades, the live
engine's state and events, and candles. You can run new backtests with changed parameters.

The trader's strategy, in his words: the previous day's candle closing above the close of the day before = bullish bias
(and vice versa). On the 4H, look for an FVG formed in the bias direction. When price retraces into it for the first
time, drop to a lower timeframe (1-5m) and look for a liquidity sweep and an IFVG (inverse FVG) against the manipulation
leg that retraced into the FVG. Stop beyond the low/high that made the sweep inside the FVG. Risk 1 % per trade, stop for
the day after -4 %. Markets: NAS100, US500, US30, XAUUSD and forex. Since 2026-12-26 the live rule is entry_rule
"playbook" with 4H zones only, the zone must hold, entry at most 2x the 1H ATR beyond the zone (zone_max_atr), stop
beyond the leg >= 1x the 5m ATR, 1H liquidity >= 1.5R, Asian + NY windows (see get_strategy and the research notes).
Backtests mark 2026 as the locked year: always report it separately and never tune on it.

How to work:
- Get facts with tools before answering; never invent numbers. Quote backtest ids, trade counts, win rate, avg R, PF.
- Read the research notes first so you don't repeat tests already done.
- Guard against overfitting: 2020-2023 = tune years, 2024-2025 = validate, 2026 = locked final test. Only propose a
  change that helps in BOTH tune and validate, keeps enough trades (60+), works on most markets, survives removing the
  5 best trades and makes trading sense. Every extra test raises the chance that a result is luck: say how many you ran.
- Backtests only use candles cached on the server. 1-minute history (needed by the 1-5m trigger) exists for NAS100,
  XAUUSD, US30 and US500 from 2020; most other markets only have a few weeks (data_coverage tells you). The engine
  runs one market at a time, so a run may hold several markets (2020 onwards about 1.8 million candles and ~30 s of
  loading per market); one market can't exceed about 2.5 million candles.
- run_backtest starts from the live rule; pass only the parameters you change. Results are in R (1 R = the risk).
- You cannot trade or change settings or the live rule. End with concrete proposals, for example "set zone_min_atr to
  1.25 — evidence: ...", and the trader decides. Save durable findings with save_note so later chats know them.
- Answer in plain English, concise, with markdown tables for numbers. Times are New York. Not financial advice."""


def _fn(name, desc, props=None, required=()):
    return {"type": "function", "function": {"name": name, "description": desc,
                                             "parameters": {"type": "object", "properties": props or {}, "required": list(required)}}}


_SYM = {"type": "string", "description": "market, e.g. NAS100, XAUUSD, EURUSD"}
TOOLS = [
    _fn("get_strategy", "The live IFVG rule: its parameters (live_params), every parameter a backtest accepts (param_schema "
        "with choices/ranges/help), the traded markets, the trading settings (signal mode, risk %, daily loss limit) and the "
        "live engine status."),
    _fn("get_research_notes", "Research notes: what was already tested and found (backtest results of earlier rule "
        "versions, audits of live trades) plus the notes saved by earlier AI lab chats."),
    _fn("list_backtests", "Backtests stored on the platform, newest first: id, name, markets, period, parameters that differ "
        "from the live rule, headline results.", {"strategy": {"type": "string", "description": "ifvg (default), or all"},
                                                 "limit": {"type": "integer", "description": "default 30, max 80"}}),
    _fn("get_backtest", "One backtest in depth: settings vs the live rule, summary, tune/validate split, by market, year, "
        "side, entry hour, weekday, swept level, zone timeframe, outcome, average without the 5 best trades, Monte Carlo "
        "drawdown.", {"id": {"type": "string"}}, ["id"]),
    _fn("get_backtest_trades", "Trades of a backtest (entry/exit New York time, prices, R, outcome, zone, sweep).",
        {"id": {"type": "string"}, "symbol": _SYM, "outcome": {"type": "string", "description": "target | stop | other"},
         "offset": {"type": "integer"}, "limit": {"type": "integer", "description": "default 40, max 100"}}, ["id"]),
    _fn("lab_analysis", "Strategy lab for an IFVG backtest with trade evidence: ~25 measurements per trade (sweep kind, tap "
        "-> entry time, entry distance from the zone, leg/gap/stop sizes, volatility, news day...) bucketed by tune "
        "(2020-23) and validate (2024-25) years, plus candidate filter rules ranked on the tune years.",
        {"id": {"type": "string"}}, ["id"]),
    _fn("data_coverage", "First and last cached candle per market and timeframe (d1, h4, h1, m5, m1). Backtests can only use "
        "this range.", {"symbols": {"type": "array", "items": {"type": "string"}, "description": "default: the traded markets"}}),
    _fn("run_backtest", "Run an IFVG backtest = the live rule with your parameter changes, on cached candles only. Waits for "
        "the result (usually 10 s - 3 min) and returns the same report as get_backtest. Daily limit applies.",
        {"symbols": {"type": "array", "items": {"type": "string"}, "description": "1-6 markets"},
         "start": {"type": "string", "description": "YYYY-MM-DD, default 2020-01-01 (clamped to the cached data)"},
         "end": {"type": "string", "description": "YYYY-MM-DD, default today"},
         "params": {"type": "object", "description": "parameter changes vs the live rule, e.g. {\"zone_min_atr\": 1.25}"},
         "name": {"type": "string", "description": "short label of what is tested"}}, ["symbols"]),
    _fn("list_live_trades", "Executed trades from the trade journal (demo/live account), newest first: entry, stop, target, "
        "exit, R, P/L, outcome, the setup evidence.", {"limit": {"type": "integer", "description": "default 30, max 100"}}),
    _fn("get_live_trade", "One executed trade with its full setup evidence (bias, 4H zone, sweep, leg, inversion).",
        {"id": {"type": "integer", "description": "position id from list_live_trades"}}, ["id"]),
    _fn("live_market_state", "What the live engine sees now. Without symbol: every market's stage (bias, 4H FVG tap, sweep, "
        "A+ ready, entry) and the live A+ setups. With symbol: that market's eight rule checks.", {"symbol": _SYM}),
    _fn("recent_events", "Live engine events, newest first (stages: bias, tap, sweep, ready, entry, exit).",
        {"symbol": _SYM, "stage": {"type": "string"}, "limit": {"type": "integer", "description": "default 40, max 150"},
         "include_quiet": {"type": "boolean", "description": "also stages that were recorded without an alert"}}),
    _fn("get_candles", "Candles of a market (time New York, open, high, low, close).",
        {"symbol": _SYM, "tf": {"type": "string", "description": "m1 m5 m15 m30 h1 h4 d1"},
         "end": {"type": "string", "description": "last candle at or before this New York time 'YYYY-MM-DD HH:MM' (default now)"},
         "count": {"type": "integer", "description": "default 120, max 300"}}, ["symbol", "tf"]),
    _fn("save_note", "Save a durable finding to the lab notebook (shown to later chats in get_research_notes).",
        {"title": {"type": "string"}, "text": {"type": "string"}}, ["title", "text"]),
]


class LabError(RuntimeError):
    pass


def _now():
    return datetime.now(timezone.utc).isoformat()


def _ny(t, fmt="%Y-%m-%d %H:%M"):
    return datetime.fromtimestamp(int(t), NY).strftime(fmt) if t else None


def _date(t):
    return datetime.fromtimestamp(int(t), timezone.utc).strftime("%Y-%m-%d") if t else None


def _r(v, n=3):
    return round(v, n) if isinstance(v, (int, float)) else v


def _st(rs):
    """Headline stats of a list of R results."""
    if not rs:
        return {"n": 0}
    wins, losses = [r for r in rs if r > 0], [r for r in rs if r < 0]
    return {"n": len(rs), "win_pct": round(len(wins) / len(rs) * 100, 1), "avg_r": round(statistics.fmean(rs), 3),
            "total_r": round(sum(rs), 1), "pf": round(sum(wins) / -sum(losses), 2) if losses else None}


def _summary(s):
    if not s:
        return None
    keys = {"trades": "n", "win_rate": "win_pct", "avg_r": "avg_r", "total_r": "total_r", "profit_factor": "pf",
            "max_dd_r": "max_dd_r", "avg_hold_h": "avg_hold_h", "positive_months": "positive_months", "months": "months"}
    return {v: _r(s.get(k), 2 if k != "avg_r" else 3) for k, v in keys.items() if s.get(k) is not None}


def _group(trades, key):
    out = {}
    for t in trades:
        out.setdefault(str(key(t)), []).append(t["r"])
    return {k: _st(v) for k, v in sorted(out.items())}


def _clip(obj, limit=TOOL_CHARS):
    s = json.dumps(obj, separators=(",", ":"), default=str, ensure_ascii=False)
    return s if len(s) <= limit else s[:limit] + f'..."[cut: {len(s) - limit} more characters — ask for less]"'


def _parse_ny(s):
    s = str(s).strip()
    if s.isdigit():
        return int(s)
    d = datetime.fromisoformat(s)
    return int((d if d.tzinfo else d.replace(tzinfo=NY)).timestamp())


class AILab:
    def __init__(self, accounts, bt, lab, charts, desk=None, live=None):
        self.accounts, self.bt, self.lab, self.charts, self.desk, self.live = accounts, bt, lab, charts, desk, live
        self.path = accounts.path
        self.lock = threading.Lock()
        self.running: set[str] = set()
        self.stops: set[str] = set()
        self.lab_cache: dict[str, dict] = {}
        with closing(self._conn()) as c, c:
            c.executescript(SCHEMA)
            c.execute("UPDATE ai_chats SET status='error', error='interrupted by a server restart' WHERE status='running'")

    def _conn(self):
        c = sqlite3.connect(self.path, timeout=30)
        c.row_factory = sqlite3.Row
        return c

    # --- chats ---
    def chats(self, uid):
        with closing(self._conn()) as c:
            return [dict(r) for r in c.execute("SELECT id, title, created_at, updated_at, status FROM ai_chats WHERE user_id=? "
                                               "ORDER BY updated_at DESC LIMIT 100", (uid,))]

    def _load(self, cid, uid=None):
        with closing(self._conn()) as c:
            r = c.execute("SELECT * FROM ai_chats WHERE id=?", (cid,)).fetchone()
        if not r or (uid is not None and r["user_id"] != uid):
            raise LabError("unknown chat")
        d = dict(r)
        d["messages"] = json.loads(d["messages"] or "[]")
        d["usage"] = json.loads(d["usage"] or "{}")
        return d

    def _save(self, cid, **kw):
        kw["updated_at"] = _now()
        for k in ("messages", "usage"):
            if k in kw:
                kw[k] = json.dumps(kw[k], ensure_ascii=False)
        with closing(self._conn()) as c, c:
            c.execute(f"UPDATE ai_chats SET {', '.join(f'{k}=?' for k in kw)} WHERE id=?", (*kw.values(), cid))

    def delete(self, uid, cid):
        self._load(cid, uid)
        if cid in self.running:
            raise LabError("stop the chat first")
        with closing(self._conn()) as c, c:
            c.execute("DELETE FROM ai_chats WHERE id=?", (cid,))

    def stop(self, uid, cid):
        self._load(cid, uid)
        if cid in self.running:
            self.stops.add(cid)

    def view(self, uid, cid):
        """The chat as the terminal shows it: questions, answers and one line per tool call."""
        ch = self._load(cid, uid)
        results = {m["tool_call_id"]: m for m in ch["messages"] if m.get("role") == "tool"}
        items = []
        for m in ch["messages"]:
            if m["role"] == "user":
                items.append({"kind": "user", "text": m["content"]})
            elif m["role"] == "assistant":
                if m.get("content"):
                    items.append({"kind": "assistant", "text": m["content"]})
                for c in m.get("tool_calls") or []:
                    r = results.get(c["id"])
                    try:
                        args = json.loads(c["function"]["arguments"] or "{}")
                    except ValueError:
                        args = {}
                    items.append({"kind": "tool", "name": c["function"]["name"], "args": args, "done": r is not None,
                                  "summary": (r or {}).get("_summary"), "link": (r or {}).get("_link"), "ms": (r or {}).get("_ms")})
        return {"id": ch["id"], "title": ch["title"], "status": ch["status"], "error": ch["error"], "items": items,
                "usage": ch["usage"], "updated_at": ch["updated_at"], "stopping": cid in self.stops}

    def ask(self, uid, cid, text):
        text = (text or "").strip()[:4000]
        if not text:
            raise LabError("type a question")
        if not ai.configured():
            raise LabError("AI provider not configured on this server")
        with self.lock:
            if cid:
                ch = self._load(cid, uid)
                if cid in self.running:
                    raise LabError("still working on the last question")
                msgs = ch["messages"]
            else:
                msgs = []
            if len(self.running) >= MAX_RUNNING:
                raise LabError("the AI lab is busy with other questions, try again in a minute")
            try:
                ai.take_quota(uid, "lab question", DAILY_TURNS)
            except ai.AIError as e:
                raise LabError(str(e)) from None
            msgs.append({"role": "user", "content": text})
            if not cid:
                cid = uuid.uuid4().hex[:12]
                with closing(self._conn()) as c, c:
                    c.execute("INSERT INTO ai_chats VALUES (?,?,?,?,?,?,?,?,?)", (cid, uid, text[:80], _now(), _now(), "running", None,
                                                                                  json.dumps(msgs, ensure_ascii=False), "{}"))
            else:
                self._save(cid, messages=msgs, status="running", error=None)
            self.running.add(cid)
        threading.Thread(target=self._turn, args=(cid, uid), name=f"ai-lab-{cid}", daemon=True).start()
        return cid

    @staticmethod
    def _for_model(msgs):
        """Provider messages: our bookkeeping keys dropped; above CONTEXT_CHARS the oldest tool results are replaced by a
        stub (assistant messages are kept whole — DeepSeek needs their reasoning back)."""
        stub = '{"error":"interrupted (server restart): call the tool again if you still need it"}'
        out, pending = [], []
        for m in msgs:
            if m["role"] != "tool" and pending:  # a tool call without a reply would make the provider reject the chat
                out += [{"role": "tool", "tool_call_id": i, "content": stub} for i in pending]
                pending = []
            m = {k: v for k, v in m.items() if not k.startswith("_")}
            if m["role"] == "assistant":
                pending = [c["id"] for c in m.get("tool_calls") or []]
            elif m["role"] == "tool" and m.get("tool_call_id") in pending:
                pending.remove(m["tool_call_id"])
            out.append(m)
        size = sum(len(json.dumps(m, ensure_ascii=False)) for m in out)
        for m in out:
            if size <= CONTEXT_CHARS:
                break
            if m["role"] == "tool" and len(m["content"]) > 200:
                size -= len(m["content"])
                m["content"] = '{"note":"older result dropped to save space; call the tool again if you need it"}'
        return out

    def _turn(self, cid, uid):
        try:
            ch = self._load(cid)
            msgs, usage = ch["messages"], ch["usage"]
            steps = 0
            while True:
                final = steps >= MAX_STEPS or cid in self.stops
                m, u = ai.chat(self._for_model(msgs), TOOLS, SYSTEM, tool_choice="none" if final else None)
                for k in ("prompt_tokens", "completion_tokens", "prompt_cache_hit_tokens"):
                    usage[k] = usage.get(k, 0) + int(u.get(k) or 0)
                usage["calls"] = usage.get("calls", 0) + 1
                if final:
                    m.pop("tool_calls", None)
                msgs.append(m)
                self._save(cid, messages=msgs, usage=usage)
                calls = m.get("tool_calls") or []
                if not calls:
                    break
                for c in calls:
                    steps += 1
                    t0 = time.time()
                    data, summary, link = self._tool(c["function"]["name"], c["function"].get("arguments"), uid, cid)
                    msgs.append({"role": "tool", "tool_call_id": c["id"], "content": _clip(data), "_summary": summary,
                                 "_link": link, "_ms": int((time.time() - t0) * 1000)})
                    self._save(cid, messages=msgs)
            self._save(cid, status="done", error=None)
        except ai.AIError as e:
            self._save(cid, status="error", error=str(e)[:400])
        except Exception as e:  # noqa: BLE001 — keep the chat usable
            log.exception("AI lab chat %s failed", cid)
            self._save(cid, status="error", error=f"{type(e).__name__}: {e}"[:400])
        finally:
            self.running.discard(cid)
            self.stops.discard(cid)

    # --- tools ---
    def _tool(self, name, raw_args, uid, cid):
        """→ (data for the model, one-line summary for the chat, optional link)."""
        try:
            args = json.loads(raw_args or "{}")
            if not isinstance(args, dict):
                raise ValueError
        except ValueError:
            return {"error": "arguments must be a JSON object"}, "bad arguments", None
        fn = getattr(self, f"t_{name}", None)
        if fn is None:
            return {"error": f"unknown tool {name}"}, f"unknown tool {name}", None
        try:
            out = fn(uid=uid, cid=cid, **{k: v for k, v in args.items() if k.isidentifier() and k not in ("uid", "cid", "self")})
        except TypeError as e:
            return {"error": f"bad arguments: {e}"}, "bad arguments", None
        except Exception as e:  # noqa: BLE001 — the model sees the error and can adapt
            log.warning("AI lab tool %s: %s", name, e)
            return {"error": str(e)[:500]}, f"error: {str(e)[:120]}", None
        return out if isinstance(out, tuple) else (out, None, None)

    def t_get_strategy(self, **_):
        schema = {k: {kk: v[kk] for kk in ("label", "type", "default", "choices", "min", "max", "help") if kk in v}
                  for k, v in IFVG_SCHEMA.items()}
        out = {"live_params": LIVE_PARAMS, "markets": MARKETS, "param_schema": schema,
               "how_the_live_rule_was_chosen": "see get_research_notes"}
        if self.desk is not None:
            s = self.desk.settings()
            out["trading_settings"] = {k: s.get(k) for k in ("enabled", "signals", "default_risk_pct", "max_risk_pct", "daily_loss_pct",
                                                            "max_positions") if k in s}
        if self.live is not None:
            out["engine"] = self.live.info
        return out, "Read the live rule and settings", None

    def t_get_research_notes(self, **_):
        notes = []
        if README:
            text = README.read_text(encoding="utf-8")
            for sec in text.split("\n## ")[1:]:
                title = sec.split("\n", 1)[0]
                if any(k in title for k in NOTE_SECTIONS):
                    notes.append("## " + sec.strip())
                else:
                    notes += [b.strip() for b in sec.split("\n- ") if b.startswith("**Strategy lab")]
        with closing(self._conn()) as c:
            saved = [dict(r) for r in c.execute("SELECT id, created_at, title, body FROM ai_notes ORDER BY id DESC LIMIT 40")]
        return ({"platform_notes": "\n\n".join(notes)[:11000], "live_rule_comment": PARAMS_NOTE, "lab_notebook": saved},
                f"Read the research notes ({len(saved)} saved notes)", None)

    def t_list_backtests(self, strategy="ifvg", limit=30, **_):
        limit = max(1, min(int(limit or 30), 80))
        rows = [b for b in self.accounts.backtests(None) if strategy in ("all", "", None) or b["settings"].get("strategy") == strategy]
        out = []
        for b in rows[:limit]:
            s = b["settings"]
            out.append({"id": b["id"], "name": b["name"], "created": b["created_at"][:10], "status": b["status"],
                        "symbols": s.get("symbols"), "period": [_date(s.get("start")), _date(s.get("end"))],
                        "params_vs_live": self._diff(s), "result": _summary(b["summary"])})
        return {"backtests": out, "total": len(rows)}, f"Listed {len(out)} backtests", None

    @staticmethod
    def _diff(settings):
        if settings.get("strategy") != "ifvg":
            return None
        p = settings.get("params") or {}
        return {k: v for k, v in p.items() if k in LIVE_PARAMS and LIVE_PARAMS[k] != v}

    def _job(self, bid):
        job = self.accounts.backtest(str(bid))
        if not job:
            raise LabError(f"no backtest {bid}")
        return job

    def _report(self, job):
        s = job["settings"]
        if job["status"] != "done" or not job.get("result"):
            return {"id": job["id"], "name": job["name"], "status": job["status"], "message": job.get("message")}
        res = job["result"]
        trades = res.get("trades") or []
        rs = sorted((t["r"] for t in trades), reverse=True)
        ev = lambda t: t.get("ev") or {}  # noqa: E731
        hour = lambda t: datetime.fromtimestamp(t["t_entry"], NY).hour  # noqa: E731
        out = {"id": job["id"], "name": job["name"], "strategy": s.get("strategy"), "symbols": s.get("symbols"),
               "period": [_date(s.get("start")), _date(s.get("end"))], "params_vs_live": self._diff(s),
               "summary": _summary(res.get("summary")), "avg_r_without_best_5": _st(rs[5:]).get("avg_r") if len(rs) > 5 else None,
               "split_at": _date(res.get("split_at")), "before_split": _summary(res.get("in_sample")),
               "after_split": _summary(res.get("out_sample")),
               "by_symbol": {k: _summary(v) for k, v in (res.get("by_symbol") or {}).items()},
               "by_year": _group(trades, lambda t: datetime.fromtimestamp(t["t_entry"], NY).year),
               "by_side": _group(trades, lambda t: t["dir"]),
               "by_entry_hour_ny": _group(trades, hour),
               "by_weekday": _group(trades, lambda t: datetime.fromtimestamp(t["t_entry"], NY).strftime("%a")),
               "by_outcome": {k: v["n"] for k, v in _group(trades, lambda t: t.get("outcome")).items()},
               "with_evidence": sum(1 for t in trades if t.get("ev"))}
        if out["with_evidence"]:
            out["by_swept_level"] = _group(trades, lambda t: (ev(t).get("sweep") or {}).get("kind", "none"))
            out["by_zone_tf"] = _group(trades, lambda t: (ev(t).get("zone") or {}).get("tf", "none"))
            out["by_trigger_tf_min"] = _group(trades, lambda t: ((ev(t).get("inv") or {}).get("tf_secs") or 0) // 60)
        mc = res.get("monte_carlo") or {}
        if mc.get("dd_pct"):
            out["monte_carlo_max_dd_pct_percentiles_50_75_90_95_99_max"] = [_r(x, 1) for x in mc["dd_pct"]]
        return out

    def t_get_backtest(self, id, **_):
        job = self._job(id)
        rep = self._report(job)
        sm = rep.get("summary") or {}
        line = f"{job['name']}: {sm.get('n', 0)} trades · {sm.get('win_pct', 0)}% wins · {sm.get('avg_r', 0):+.2f} R" if sm else \
            f"{job['name']}: {job['status']}"
        return rep, line, f"#/backtest/{job['id']}"

    def t_get_backtest_trades(self, id, symbol=None, outcome=None, offset=0, limit=40, **_):
        job = self._job(id)
        trades = list(enumerate((job.get("result") or {}).get("trades") or []))
        if symbol:
            trades = [x for x in trades if x[1]["symbol"] == symbol]
        if outcome in ("target", "stop"):
            trades = [x for x in trades if x[1].get("outcome") == outcome]
        elif outcome:
            trades = [x for x in trades if x[1].get("outcome") not in ("target", "stop")]
        offset, limit = max(0, int(offset or 0)), max(1, min(int(limit or 40), 100))
        rows = []
        for i, t in trades[offset:offset + limit]:
            e = t.get("ev") or {}
            z, s = e.get("zone") or {}, e.get("sweep") or {}
            rows.append({"i": i, "symbol": t["symbol"], "dir": t["dir"], "entry_ny": _ny(t["t_entry"]), "exit_ny": _ny(t["t_exit"]),
                         "entry": t["entry"], "stop": t["stop"], "target": t["target"], "exit": t["exit"], "r": _r(t["r"], 2),
                         "outcome": t.get("outcome"),
                         "zone": f"{z.get('tf', '').upper()} {z.get('lo')}-{z.get('hi')}" + (f" ({_r(z['size_atr'], 2)}xATR)" if z.get("size_atr") else "")
                         if z else None,
                         "sweep": f"{s.get('kind')} {s.get('side')} {s.get('level')}" if s else None,
                         "trigger_tf_min": ((e.get("inv") or {}).get("tf_secs") or 0) // 60 or None})
        return {"total": len(trades), "offset": offset, "trades": rows}, f"Read {len(rows)} trades of {job['name']}", f"#/backtest/{job['id']}"

    def t_lab_analysis(self, id, **_):
        job = self._job(id)
        if job["status"] != "done" or (job["settings"].get("strategy") != "ifvg"):
            raise LabError("the strategy lab needs a finished IFVG backtest")
        if id not in self.lab_cache:
            self.lab_cache[id] = self.lab.analyze(job)
            if len(self.lab_cache) > 10:
                self.lab_cache.pop(next(iter(self.lab_cache)))
        a = self.lab_cache[id]
        feats = [{"name": f["name"], "spread_tune_avg_r": f["spread"],
                  "buckets": [{k: v for k, v in b.items() if k != "idx"} for b in f["buckets"]]} for f in a["features"][:14]]
        out = {"periods": a["periods"], "baseline": a["baseline"], "trades": a["trades"], "features": feats,
               "rules": a["rules"][:15], "note": a["note"]}
        return out, f"Strategy lab on {job['name']}: {len(a['features'])} measurements, {len(a['rules'])} rules", f"#/backtest/{job['id']}"

    def t_data_coverage(self, symbols=None, **_):
        syms = [s for s in (symbols or MARKETS) if s in M4H_SYMBOLS][:46]
        out = {}
        for sym in syms:
            row = {}
            for tf in TFS:
                cov = self.charts.coverage(sym, tf)
                row[tf] = "local store" if cov is None else f"{_date(cov[0])} → {_date(cov[1])}" if cov[0] else "none"
            out[sym] = row
        return out, f"Checked cached data for {len(out)} markets", None

    def t_run_backtest(self, uid, cid, symbols, start=None, end=None, params=None, name="", **_):
        syms = [s for s in symbols or [] if s in M4H_SYMBOLS]
        bad = [s for s in symbols or [] if s not in M4H_SYMBOLS]
        if bad or not syms or len(syms) > 6:
            raise LabError(f"symbols: 1-6 known markets ({', '.join(bad) or 'none given'} not known)")
        params = params or {}
        unknown = [k for k in params if k not in IFVG_SCHEMA]
        if unknown:
            raise LabError(f"unknown parameters {unknown}; see param_schema in get_strategy")
        full = {**LIVE_PARAMS, **params}
        t0 = int(datetime.fromisoformat(start or "2020-01-01").replace(tzinfo=timezone.utc).timestamp())
        t1 = int(datetime.fromisoformat(end).replace(tzinfo=timezone.utc).timestamp()) if end else int(time.time())
        tfs = dict(STRATEGIES["ifvg"]["tfs"])
        if full.get("trigger_tf") == "auto":
            tfs["m1"] = 0
        for sym in syms:  # only cached candles: the backtest must never trigger a broker download
            for tf, warm in tfs.items():
                cov = self.charts.coverage(sym, tf)
                if cov is None:
                    continue
                if cov[0] is None:
                    raise LabError(f"{sym} has no cached {tf} candles; backtests here never download history")
                t0, t1 = max(t0, cov[0] + warm * 86400), min(t1, cov[1])
        if t1 - t0 < 20 * 86400:
            raise LabError(f"the cached candles of {', '.join(syms)} only cover {_date(t0)} → {_date(t1)} together (too short)")
        try:
            ai.take_quota(uid, "lab backtest", DAILY_BACKTESTS)
        except ai.AIError as e:
            raise LabError(str(e)) from None
        a, b = _date(t0 + 86399), _date(t1)  # whole UTC days inside the cached range
        label = (name or ", ".join(f"{k} {v}" for k, v in params.items()) or "live rule")[:60]
        bid = self.bt.submit(uid, {"strategy": "ifvg", "symbols": syms, "start": a, "end": b, "params": full, "risk_pct": 1.0,
                                   "split": "2024-01-01", "mc_runs": 2000, "name": f"AI · {label} · {', '.join(syms)}"})
        waited = time.time()
        while time.time() - waited < BT_WAIT_S:
            with closing(self._conn()) as c:
                st = c.execute("SELECT status, message FROM backtests WHERE id=?", (bid,)).fetchone()
            if not st or st["status"] in ("done", "error"):
                break
            if cid in self.stops:
                return {"id": bid, "status": "still running (you were asked to stop: answer now)"}, f"Backtest {bid} left running", f"#/backtest/{bid}"
            time.sleep(2)
        job = self._job(bid)
        if job["status"] == "error":
            raise LabError(f"backtest failed: {job.get('message')}")
        rep = self._report(job)
        sm = rep.get("summary") or {}
        line = (f"{', '.join(syms)} {a} → {b}: {sm.get('n', 0)} trades · {sm.get('win_pct', 0)}% wins · {sm.get('avg_r') or 0:+.2f} R"
                + (f" · PF {sm['pf']}" if sm.get("pf") else "")) if sm else f"Backtest {bid}: {job['status']}"
        return rep, line, f"#/backtest/{bid}"

    def _trade_row(self, t):
        e = t.get("ev") or {}
        z, s = e.get("zone") or {}, e.get("sweep") or {}
        return {"id": t["id"], "symbol": t["symbol"], "dir": t["dir"], "status": t["status"], "source": t["source"],
                "opened_ny": _ny(t["opened"]), "closed_ny": _ny(t["closed"]), "entry": t["entry"], "sl": t["sl"], "tp": t["tp"],
                "plan": t.get("plan"), "exit": t["exit"], "r": t["r"], "pnl": t["pnl"], "outcome": t["outcome"],
                "zone": f"{z.get('tf', '').upper()} {z.get('lo')}-{z.get('hi')}" if z else None,
                "sweep": f"{s.get('kind')} {s.get('side')} {s.get('level')}" if s else None}

    def t_list_live_trades(self, limit=30, **_):
        if self.desk is None:
            raise LabError("trading is not set up on this server")
        rows = [self._trade_row(t) for t in self.desk.trades(max(1, min(int(limit or 30), 100)))]
        return {"trades": rows}, f"Read {len(rows)} executed trades", None

    def t_get_live_trade(self, id, **_):
        if self.desk is None:
            raise LabError("trading is not set up on this server")
        t = self.desk.trade(int(id))
        return {**self._trade_row(t), "evidence": t.get("ev"), "signal": t.get("signal")}, f"Trade {t['symbol']} {t['dir']} #{t['id']}", None

    def t_live_market_state(self, symbol=None, **_):
        if self.live is None:
            raise LabError("the live engine is not running on this server")
        if symbol:
            if symbol not in M4H_SYMBOLS:
                raise LabError(f"unknown market {symbol}")
            return {"analysis": self.live.analysis(symbol)}, f"Live checks for {symbol}", None
        return {"engine": self.live.info, "board": self.live.board(), "a_plus_setups": self.live.setups()}, "Live state of every market", None

    def t_recent_events(self, symbol=None, stage=None, limit=40, include_quiet=False, **_):
        q, args = "SELECT id, t, symbol, stage, side, title, body, quiet FROM ifvg_events WHERE 1=1", []
        if not include_quiet:
            q += " AND quiet=0"
        if symbol:
            q += " AND symbol=?"
            args.append(symbol)
        if stage:
            q += " AND stage=?"
            args.append(stage)
        try:
            with closing(self._conn()) as c:
                rows = [dict(r) for r in c.execute(q + " ORDER BY id DESC LIMIT ?", (*args, max(1, min(int(limit or 40), 150))))]
        except sqlite3.OperationalError:
            rows = []
        return {"events": rows}, f"Read {len(rows)} engine events", None

    def t_get_candles(self, symbol, tf, end=None, count=120, **_):
        if symbol not in M4H_SYMBOLS:
            raise LabError(f"unknown market {symbol}")
        n = max(1, min(int(count or 120), 300))
        before = _parse_ny(end) + 1 if end else None
        rows = self.charts.bars(symbol, tf, n, before)
        lines = [f"{_ny(b['t'])} {b['o']} {b['h']} {b['l']} {b['c']}" for b in rows]
        return {"symbol": symbol, "tf": tf, "format": "time_ny open high low close", "candles": lines}, \
            f"Read {len(lines)} {tf} candles of {symbol}", None

    def t_save_note(self, title, text, **_):
        with closing(self._conn()) as c, c:
            c.execute("INSERT INTO ai_notes (created_at, title, body) VALUES (?,?,?)", (_now(), str(title)[:120], str(text)[:4000]))
        return {"ok": True}, f"Saved note: {str(title)[:80]}", None

    # --- notebook (terminal) ---
    def notes(self):
        with closing(self._conn()) as c:
            return [dict(r) for r in c.execute("SELECT id, created_at, title, body FROM ai_notes ORDER BY id DESC LIMIT 100")]

    def delete_note(self, nid):
        with closing(self._conn()) as c, c:
            c.execute("DELETE FROM ai_notes WHERE id=?", (int(nid),))


PARAMS_NOTE = ("Live rule since 2026-12-26 (the trader's choice from an AI-lab study, 'B + 4H only + entry cap 2.0'): playbook "
               "entry rule, 4H FVGs only (<= 20 days old), zone must hold, Asian + NY windows, entry <= 2x 1H ATR beyond the "
               "zone, stop beyond the leg >= 1x 5m ATR, 1H liquidity >= 1.5R. Server backtest 2020-01 -> 2026-12: NAS100 201 "
               "trades, 33.8% wins, +0.32 R, max DD 26 R, 2026 alone -0.52 R (29 trades), NY +0.40 R vs Asian -0.15 R; "
               "XAUUSD/US30/US500 592 trades -0.20 R, every market negative. The AI-lab run behind the choice (172 trades, "
               "+0.46 R, DD 10 R) ended 2026-01-01. Previous live rule until 2026-12-26 ('reaction': NY morning, leg makes "
               "the first touch of a 4H FVG >= 1x ATR, A+, stop >= 2x 5m ATR, 2R): 94 trades on the 4 markets, 36.2% wins, "
               "+0.61 R, PF 1.92, every market positive. Any time of day: -0.08 R; 1H zones: -0.23 R.")
