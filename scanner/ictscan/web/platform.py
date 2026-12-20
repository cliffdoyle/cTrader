"""Terminal API (/api/v2): login and members, markets and contract specs, candles, live quotes, the analysis
checklist, per-user drawings/preferences and the AI review. Everything here is read-only towards the broker."""
from __future__ import annotations

import asyncio
import base64
import json
import secrets
import threading
import time
from datetime import datetime, timezone
from zoneinfo import ZoneInfo

from fastapi import APIRouter, Body, HTTPException, Request, Response
from fastapi.responses import StreamingResponse

from .. import ai
from ..accounts import AccountError, Accounts
from ..alerts import AlertWatcher, email_ready
from ..backtests import TFS as BT_TFS, STRATEGIES, Backtests, find_engine
from ..chartdata import TF_SEC
from ..shots import SIZES as SHOT_SIZES, Shots
from ..lab import Lab
from ..config import ALERT_SETUPS, DASH_PASSWORD, DASH_USER, M4H_SYMBOLS, SYMBOLS
from ..signals import SignalRunner
from ..trading import TradeDesk
from .trading_api import add_trading_routes

COOKIE = "tsid"
NY = ZoneInfo("America/New_York")
SPECS_TTL = 86400
LOGIN_FAILS = (8, 900)  # at most 8 failed logins per address per 15 minutes
INDEX_QUOTE = {"NAS100": "USD", "US30": "USD", "US500": "USD", "US2000": "USD", "GER40": "EUR", "FRA40": "EUR",
               "EUSTX50": "EUR", "UK100": "GBP", "JPN225": "JPY", "AUS200": "AUD", "HK50": "HKD"}
CLASS_NAME = {"fx": "Forex", "index": "Indices", "metal": "Metals", "energy": "Energy", "crypto": "Crypto"}
LOCAL_ADMIN = {"id": 0, "login": "local", "name": "Local", "role": "admin", "status": "active", "plan": "admin",
               "expires_at": None, "created_at": None, "last_login": None}


def fallback_spec(sym, cfg):
    """Used until the broker's contract details are loaded (estimate: verify in the platform's contract specs)."""
    cls = cfg["class"]
    if cls == "fx":
        return {"lot_units": 100000, "base": sym[:3], "quote": sym[3:], "min_lots": 0.01, "step_lots": 0.01}
    if cls == "metal":
        return {"lot_units": 100 if sym.startswith("XAU") else 5000, "base": sym[:3], "quote": "USD", "min_lots": 0.01, "step_lots": 0.01}
    if cls == "index":
        return {"lot_units": 1, "base": sym, "quote": INDEX_QUOTE.get(sym, "USD"), "min_lots": 0.1, "step_lots": 0.1}
    if cls == "crypto":
        return {"lot_units": 1, "base": sym[:3], "quote": "USD", "min_lots": 0.01, "step_lots": 0.01}
    return {"lot_units": 100, "base": sym, "quote": "USD", "min_lots": 0.01, "step_lots": 0.01}


def create_router(store, scanner, accounts: Accounts, charts):
    r = APIRouter(prefix="/api/v2")
    client = getattr(scanner, "client", None)
    fails = {}
    cache = {"day": (0, {}), "specs_busy": False}
    lock = threading.Lock()

    # --- auth ---
    def basic_user(header):
        if not header.startswith("Basic "):
            return None
        try:
            user, _, pw = base64.b64decode(header[6:]).decode("utf-8").partition(":")
        except Exception:  # noqa: BLE001 — malformed header
            return None
        if secrets.compare_digest(user, DASH_USER) and secrets.compare_digest(pw, DASH_PASSWORD):
            return next((u for u in accounts.list() if u["login"].lower() == DASH_USER.lower()), LOCAL_ADMIN)
        return None

    def current(request: Request):
        if not DASH_PASSWORD:
            return LOCAL_ADMIN
        return accounts.user_for(request.cookies.get(COOKIE)) or basic_user(request.headers.get("authorization", ""))

    def need(request: Request, admin=False):
        u = current(request)
        if not u:
            raise HTTPException(401, "login required")
        if admin and u["role"] != "admin":
            raise HTTPException(403, "admin only")
        return u

    r.current = current  # used by the app's auth middleware

    @r.post("/auth/login")
    def login(request: Request, response: Response, body: dict = Body(...)):
        ip = request.headers.get("x-forwarded-for", "").split(",")[0].strip() or (request.client.host if request.client else "?")
        now = time.time()
        recent = [t for t in fails.get(ip, []) if now - t < LOGIN_FAILS[1]]
        if len(recent) >= LOGIN_FAILS[0]:
            raise HTTPException(429, "too many attempts, try again in a few minutes")
        try:
            token, user = accounts.login(str(body.get("login", "")), str(body.get("password", "")),
                                         request.headers.get("user-agent", ""))
        except AccountError as e:
            fails[ip] = [*recent, now]
            raise HTTPException(401, str(e)) from None
        fails.pop(ip, None)
        https = request.url.scheme == "https" or request.headers.get("x-forwarded-proto") == "https"
        response.set_cookie(COOKIE, token, max_age=30 * 86400, httponly=True, samesite="lax", secure=https, path="/")
        return {"user": user}

    @r.post("/auth/logout")
    def logout(request: Request, response: Response):
        accounts.logout(request.cookies.get(COOKIE))
        response.delete_cookie(COOKIE, path="/")
        return {"ok": True}

    @r.get("/auth/me")
    def me(request: Request):
        u = need(request)
        return {"user": u, "auth": bool(DASH_PASSWORD), "ai": ai.status()}

    # --- members (admin) ---
    @r.get("/admin/users")
    def users(request: Request):
        need(request, admin=True)
        return {"users": accounts.list()}

    @r.post("/admin/users")
    def add_user(request: Request, body: dict = Body(...)):
        need(request, admin=True)
        try:
            return {"user": accounts.create(str(body.get("login", "")), str(body.get("password", "")), str(body.get("name", "")),
                                            str(body.get("role", "member")), str(body.get("plan", "free")),
                                            body.get("expires_at") or None)}
        except AccountError as e:
            raise HTTPException(400, str(e)) from None

    @r.patch("/admin/users/{uid}")
    def edit_user(uid: int, request: Request, body: dict = Body(...)):
        me_ = need(request, admin=True)
        if uid == me_["id"] and (body.get("status") == "disabled" or body.get("role") == "member"):
            raise HTTPException(400, "you cannot disable or demote yourself")
        try:
            u = accounts.update(uid, **{k: body[k] for k in ("name", "role", "status", "plan", "expires_at", "password") if k in body})
        except AccountError as e:
            raise HTTPException(400, str(e)) from None
        if not u:
            raise HTTPException(404, "unknown user")
        return {"user": u}

    # --- markets ---
    def specs():
        saved = store.get_meta("symbol_specs") or {}
        stale = time.time() - saved.get("at", 0) > SPECS_TTL
        if stale and client is not None and hasattr(client, "specs") and not cache["specs_busy"]:
            cache["specs_busy"] = True

            def load():
                try:
                    got = client.specs(list(M4H_SYMBOLS))
                    if got:
                        store.set_meta("symbol_specs", {"at": time.time(), "specs": got})
                except Exception:  # noqa: BLE001 — keep the old/fallback specs; retried on the next request after a pause
                    store.set_meta("symbol_specs", {**saved, "at": time.time() - SPECS_TTL + 600})
                finally:
                    cache["specs_busy"] = False
            threading.Thread(target=load, name="symbol-specs", daemon=True).start()
        return saved.get("specs") or {}

    @r.get("/symbols")
    def symbols(request: Request):
        need(request)
        sp = specs()
        out = []
        for sym, cfg in M4H_SYMBOLS.items():
            broker = {k: v for k, v in (sp.get(sym) or {}).items()
                      if v not in (None, "") and not (k in ("min_lots", "max_lots") and v > 1e6)}  # e.g. crypto disabled on demo
            spec = {**fallback_spec(sym, cfg), **broker}
            out.append({"symbol": sym, "class": cfg["class"], "group": CLASS_NAME.get(cfg["class"], cfg["class"]),
                        "digits": cfg["digits"], "pip": cfg["pip"], "spread": cfg["spread"],
                        "unit": "pips" if cfg["class"] == "fx" else "pts", "spec": spec, "spec_source": "broker" if broker else "estimate",
                        "scanner": sym in SYMBOLS})
        return {"symbols": out, "timeframes": list(TF_SEC)}

    @r.get("/bars/{sym}/{tf}")
    def bars(sym: str, tf: str, request: Request, n: int = 500, before: int | None = None):
        need(request)
        if sym not in M4H_SYMBOLS or tf not in TF_SEC:
            raise HTTPException(404, "unknown symbol/timeframe")
        rows = charts.bars(sym, tf, n, before)
        return {"symbol": sym, "tf": tf, "synced": charts.synced(sym, tf),
                "bars": [{"time": b["t"], "open": b["o"], "high": b["h"], "low": b["l"],
                          "close": b["c"], "volume": b.get("v") or 0} for b in rows]}

    def day_info():
        """Per market: today's D1 open and the last stored close (refreshed at most once a minute)."""
        at, data = cache["day"]
        if time.time() - at < 60:
            return data
        with lock:
            data = {}
            for sym in M4H_SYMBOLS:
                d1 = store.load_bars(sym, "d1", 1)
                m5 = store.load_bars(sym, "m5", 1)
                data[sym] = {"open": d1[-1]["o"] if d1 else None, "last": m5[-1]["c"] if m5 else (d1[-1]["c"] if d1 else None)}
            cache["day"] = (time.time(), data)
        return data

    @r.get("/quotes")
    def quotes(request: Request):
        need(request)
        live = client.live() if client is not None and hasattr(client, "live") else {}
        now = datetime.now(timezone.utc)
        days = day_info()
        out = {}
        for sym in M4H_SYMBOLS:
            q = live.get(sym) or {}
            age = (now - datetime.fromisoformat(q["t"])).total_seconds() if q.get("t") else None
            d = days.get(sym) or {}
            bid = q.get("bid") if q.get("bid") is not None else d.get("last")
            chg = round((bid - d["open"]) / d["open"] * 100, 2) if bid is not None and d.get("open") else None
            out[sym] = {"bid": bid, "ask": q.get("ask"), "t": q.get("t"), "live": age is not None and age < 120,
                        "day_open": d.get("open"), "chg_pct": chg}
        return {"server_time": now.isoformat(), "quotes": out}

    @r.get("/stream/{sym}")
    async def stream(sym: str, request: Request):
        """Server-sent events: every spot quote of one market the moment it arrives (the Open API reader thread wakes
        the stream) with its forming M1 bar, whose high / low come from every tick. Ticks that land while an event is
        being sent are merged into the next one (the quote and the M1 bar always hold the latest state)."""
        need(request)
        if sym not in M4H_SYMBOLS:
            raise HTTPException(404, "unknown symbol")
        get = getattr(client, "quote", None)
        watch = getattr(client, "watch", None)

        async def events():
            loop, tick = asyncio.get_running_loop(), asyncio.Event()

            def wake():  # reader thread → event loop
                try:
                    loop.call_soon_threadsafe(tick.set)
                except RuntimeError:  # loop already closed
                    pass
            unwatch = watch(sym, wake) if watch else None
            wait = 1.0 if unwatch else 0.1  # without push support: poll
            try:
                yield "retry: 1000\n\n"
                last, sent, end = None, time.monotonic(), time.monotonic() + 600  # the browser reconnects; a missed disconnect can't leak
                while time.monotonic() < end and not await request.is_disconnected():
                    tick.clear()
                    q = get(sym) if get else None
                    if q and q.get("t") and q["t"] != last:
                        last, sent = q["t"], time.monotonic()
                        age = (datetime.now(timezone.utc) - datetime.fromisoformat(q["t"])).total_seconds()
                        yield "data: " + json.dumps({"bid": q.get("bid"), "ask": q.get("ask"), "t": q["t"], "live": age < 120,
                                                     "m1": q.get("m1")}, separators=(",", ":")) + "\n\n"
                    elif time.monotonic() - sent >= 15:
                        sent = time.monotonic()
                        yield ": ping\n\n"  # keeps proxies from closing a quiet stream (weekends, closed markets)
                    try:
                        await asyncio.wait_for(tick.wait(), wait)
                    except asyncio.TimeoutError:
                        pass
            finally:
                if unwatch:
                    unwatch()

        return StreamingResponse(events(), media_type="text/event-stream",
                                 headers={"Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no"})

    # --- analysis checklist ---
    def boards():
        return {k: {x.get("symbol"): x for x in (store.get_meta(k) or {}).get("rows", [])} for k in ("pds_board", "ob_board", "pb_board")}

    def live_setups(sym=None):
        return [s for s in store.setups(symbol=sym, active_only=True, limit=500) if s.get("setup") in ALERT_SETUPS]

    def analysis_for(sym, b=None, setups=None):
        b = b or boards()
        pds, obr, pbr = b["pds_board"].get(sym), b["ob_board"].get(sym), b["pb_board"].get(sym)
        items = []

        def add(id_, label, status, detail, hl=None, tf=None):
            items.append({"id": id_, "label": label, "status": status, "detail": detail, "highlight": hl, "tf": tf})

        bias = None
        if pds:
            d1, h4 = pds.get("d1"), pds.get("h4")
            aligned = d1 in ("bullish", "bearish") and d1 == h4
            bias = d1 if aligned else None
            add("trend", "Higher-timeframe trend", "pass" if aligned else "fail",
                f"Daily {d1 or '—'}, 4H {h4 or '—'}" + (" — aligned" if aligned else " — not aligned"), tf="h4")
            sides = pds.get("sides") or {}
            swept = [s for s, v in sides.items() if v.get("state") == "swept"]
            if swept:
                s = swept[0]
                v = sides[s]
                add("liquidity", "Liquidity sweep", "pass",
                    f"Previous-day {'high' if s == 'high' else 'low'} {v['level']} swept to {v['extreme']} and closed back inside",
                    {"type": "level", "price": v["level"], "label": f"PD{'H' if s == 'high' else 'L'} swept"}, "h1")
            else:
                taken = [s for s, v in sides.items() if v.get("state") in ("taken", "accepted")]
                add("liquidity", "Liquidity sweep", "fail" if not taken else "info",
                    "No previous-day high/low swept today" if not taken else
                    f"Previous-day {taken[0]} traded through but not closed back inside",
                    {"type": "range", "low": pds.get("pdl"), "high": pds.get("pdh"), "label": "Previous day"}, "h1")
        if obr:
            inside = [o for tf_, v in (obr.get("tfs") or {}).items() for o in v.get("obs", []) if o.get("in_zone")]
            if inside:
                o = inside[0]
                add("ob", "Price at an order block", "pass", f"{o.get('dir')} order block {o['zone'][0]} – {o['zone'][1]}",
                    {"type": "zone", "low": o["zone"][0], "high": o["zone"][1], "dir": o.get("dir"), "label": "Order block"})
            else:
                add("ob", "Price at an order block", "fail", "Price is not inside a fresh 1H/4H order block")
        if pbr:
            zones = pbr.get("zones") or []
            inz = [z for z in zones if z.get("in_zone") or z.get("state") in ("retest", "triggered")]
            if inz:
                z = inz[0]
                add("fvg", "Imbalance (FVG) at entry", "pass", f"{z['tf'].upper()} {z['dir']} FVG {z['zone'][0]} – {z['zone'][1]} ({z['state']})",
                    {"type": "zone", "low": z["zone"][0], "high": z["zone"][1], "dir": z["dir"], "label": f"{z['tf'].upper()} FVG"}, z["tf"])
                trig = next((z for z in zones if z.get("state") == "triggered"), None)
                add("trigger", "Lower-timeframe confirmation", "pass" if trig else "fail",
                    f"5m inversion confirmed: entry {trig['entry']}, stop {trig['stop']}" if trig else "Waiting for a 5m inversion",
                    {"type": "level", "price": trig["entry"], "label": "Trigger"} if trig else None, "m5")
            else:
                near = sorted((z for z in zones if z.get("dist_atr") is not None), key=lambda z: abs(z["dist_atr"]))
                add("fvg", "Imbalance (FVG) at entry", "fail",
                    f"Nearest {near[0]['tf'].upper()} {near[0]['dir']} FVG {near[0]['zone'][0]} – {near[0]['zone'][1]}" if near else "No open 4H/1H FVG",
                    {"type": "zone", "low": near[0]["zone"][0], "high": near[0]["zone"][1], "dir": near[0]["dir"],
                     "label": "Nearest FVG"} if near else None)
        active = live_setups(sym) if setups is None else setups
        for s in active[:3]:
            levels = f" · entry {s['entry']} stop {s['stop']}" if s.get("entry") and s.get("stop") else ""
            add(f"setup-{s['id']}", f"Scanner setup: {s.get('name') or s.get('setup')}", "info",
                f"{s.get('dir')} · {s.get('stage')}{levels}",
                {"type": "position", "entry": s.get("entry"), "stop": s.get("stop"), "target": s.get("tp1"), "dir": s.get("dir")}
                if s.get("entry") and s.get("stop") else None)
        scored = [i for i in items if i["status"] in ("pass", "fail")]
        score = round(100 * sum(i["status"] == "pass" for i in scored) / len(scored)) if scored else None
        board_t = (store.get_meta("pds_board") or {}).get("t")
        return {"symbol": sym, "bias": bias, "score": score, "checklist": items, "as_of": board_t,
                "note": "Generic market-structure checklist from the scanner engines; strategy-specific checklists come with the portfolio strategies."}

    @r.get("/analysis/{sym}")
    def analysis(sym: str, request: Request):
        need(request)
        if sym not in M4H_SYMBOLS:
            raise HTTPException(404, "unknown symbol")
        return analysis_for(sym)

    @r.get("/scanner")
    def scanner_board(request: Request):
        """Score, bias and live setups for every market (the terminal's scanner card)."""
        need(request)
        b = boards()
        by_sym = {}
        for s in live_setups():
            by_sym.setdefault(s["symbol"], []).append(s)
        rows = []
        for sym in M4H_SYMBOLS:
            a = analysis_for(sym, b, by_sym.get(sym, []))
            rows.append({"symbol": sym, "score": a["score"], "bias": a["bias"], "setups": len(by_sym.get(sym, [])),
                         "passed": sum(c["status"] == "pass" for c in a["checklist"])})
        return {"rows": rows, "as_of": (store.get_meta("pds_board") or {}).get("t")}

    # --- community vote (one per member per market per New York day) ---
    def vote_key(sym):
        return f"{sym}:{datetime.now(timezone.utc).astimezone(NY).date().isoformat()}"

    @r.get("/votes/{sym}")
    def get_votes(sym: str, request: Request):
        u = need(request)
        return accounts.tally(vote_key(sym), u["id"])

    @r.post("/votes/{sym}")
    def post_vote(sym: str, request: Request, body: dict = Body(...)):
        u = need(request)
        if sym not in M4H_SYMBOLS or body.get("vote") not in ("take", "skip", None):
            raise HTTPException(400, "vote must be take or skip")
        accounts.vote(vote_key(sym), u["id"], body.get("vote"))
        return accounts.tally(vote_key(sym), u["id"])

    # --- drawings / preferences ---
    @r.get("/drawings/{sym}")
    def get_drawings(sym: str, request: Request):
        u = need(request)
        return {"symbol": sym, "items": accounts.drawings(u["id"], sym)}

    @r.put("/drawings/{sym}")
    def put_drawings(sym: str, request: Request, body: dict = Body(...)):
        u = need(request)
        if sym not in M4H_SYMBOLS or not isinstance(body.get("items"), list):
            raise HTTPException(400, "items must be a list for a known symbol")
        try:
            accounts.save_drawings(u["id"], sym, body["items"])
        except AccountError as e:
            raise HTTPException(400, str(e)) from None
        return {"ok": True}

    @r.get("/prefs")
    def get_prefs(request: Request):
        return {"prefs": accounts.prefs(need(request)["id"])}

    @r.put("/prefs")
    def put_prefs(request: Request, body: dict = Body(...)):
        u = need(request)
        try:
            accounts.save_prefs(u["id"], body.get("prefs") or {})
        except AccountError as e:
            raise HTTPException(400, str(e)) from None
        return {"ok": True}

    # --- AI review ---
    @r.post("/ai/review")
    def ai_review(request: Request, body: dict = Body(...)):
        u = need(request)
        sym, tf = str(body.get("symbol", "")), str(body.get("tf", "h1"))
        if sym not in M4H_SYMBOLS or tf not in TF_SEC:
            raise HTTPException(400, "unknown symbol/timeframe")
        if not ai.configured():
            raise HTTPException(503, "AI provider not configured yet")
        try:
            ai.take_quota(u["id"])
        except ai.AIError as e:
            raise HTTPException(429, str(e)) from None
        a = analysis_for(sym)
        rows = charts.bars(sym, tf, 120)
        ctx = {"symbol": sym, "tf": tf, "price": rows[-1]["c"] if rows else None, "checklist": a["checklist"],
               "score": a["score"], "drawings": body.get("drawings") or [], "bars": rows}
        history = [m for m in body.get("history") or [] if isinstance(m, dict) and m.get("role") in ("user", "assistant")][-6:]
        try:
            text = ai.complete([*({"role": m["role"], "content": str(m.get("content", ""))[:4000]} for m in history),
                                {"role": "user", "content": ai.prompt(ctx, str(body.get("question", ""))[:1000])}])
        except ai.AIError as e:
            raise HTTPException(502, str(e)) from None
        return {"review": ai.parse(text), "score": a["score"]}

    # --- alerts: price alerts per member + the scanner's signals ---
    watcher = AlertWatcher(accounts, client, {s: c["digits"] for s, c in M4H_SYMBOLS.items()})
    watcher.start()
    r.watcher = watcher

    @r.get("/alerts")
    def list_alerts(request: Request):
        u = need(request)
        return {"alerts": accounts.alerts(u["id"]), "email": email_ready(), "login_is_email": "@" in u["login"],
                "live": client is not None and hasattr(client, "live")}

    @r.post("/alerts")
    def add_alert(request: Request, body: dict = Body(...)):
        u = need(request)
        sym = str(body.get("symbol", ""))
        if sym not in M4H_SYMBOLS:
            raise HTTPException(400, "unknown symbol")
        try:
            a = accounts.add_alert(u["id"], sym, str(body.get("cond", "cross")), float(body.get("price")), str(body.get("note", "")),
                                   bool(body.get("email")))
        except (AccountError, TypeError, ValueError) as e:
            raise HTTPException(400, str(e)) from None
        watcher.changed()
        return {"alert": a}

    @r.delete("/alerts/{aid}")
    def delete_alert(aid: int, request: Request):
        u = need(request)
        accounts.delete_alert(u["id"], aid)
        watcher.changed()
        return {"ok": True}

    @r.get("/alerts/feed")
    def alert_feed(request: Request, limit: int = 60):
        u = need(request)
        limit = max(1, min(limit, 200))
        seen = accounts.seen(u["id"])
        scan = [{"id": n["id"], "symbol": n["symbol"], "title": n["title"], "body": n["body"], "t": n["t"], "stage": n["stage"],
                 "setup_id": n["setup_id"], "popup": not n["read"] and n["level"] != "info"}
                for n in store.notifications(0, limit, kinds=ALERT_SETUPS)]
        price = accounts.alert_events(u["id"], 0, limit)
        unread = sum(1 for n in scan if n["id"] > seen["scan_id"] and n["popup"]) + sum(1 for e in price if e["id"] > seen["price_id"])
        return {"scanner": scan, "price": price, "seen": seen, "unread": unread}

    @r.post("/alerts/seen")
    def alerts_seen(request: Request, body: dict = Body(...)):
        u = need(request)
        return accounts.mark_seen(u["id"], body.get("scan_id"), body.get("price_id"))

    # --- backtests (Rust engine) ---
    bt = Backtests(accounts, charts)

    @r.get("/backtests/meta")
    def backtest_meta(request: Request):
        need(request)
        return {"strategies": STRATEGIES, "timeframes": list(BT_TFS), "engine": bool(find_engine())}

    @r.get("/backtests")
    def backtest_list(request: Request):
        u = need(request)
        return {"backtests": accounts.backtests(None if u["role"] == "admin" else u["id"])}

    @r.post("/backtests")
    def backtest_run(request: Request, body: dict = Body(...)):
        u = need(request)
        try:
            return {"id": bt.submit(u["id"], body)}
        except ValueError as e:
            raise HTTPException(400, str(e)) from None

    def own_backtest(request, bid):
        u = need(request)
        job = accounts.backtest(bid)
        if not job or (job["user_id"] != u["id"] and u["role"] != "admin"):
            raise HTTPException(404, "unknown backtest")
        return job

    @r.get("/backtests/{bid}")
    def backtest_get(bid: str, request: Request):
        return own_backtest(request, bid)

    shots = Shots(charts)
    lab = Lab(charts)
    lab_cache: dict[str, dict] = {}

    @r.get("/backtests/{bid}/lab")
    def backtest_lab(bid: str, request: Request):
        """Strategy lab: per-trade measurements bucketed by tune (2020–23) / validate (2024–25) years + candidate rules."""
        job = own_backtest(request, bid)
        if job.get("status") != "done" or not job.get("result"):
            raise HTTPException(409, "backtest not finished")
        if bid not in lab_cache:
            if len(lab_cache) > 20:
                lab_cache.clear()
            lab_cache[bid] = lab.analyze(job)
        return lab_cache[bid]

    @r.get("/backtests/{bid}/shot")
    def backtest_shot(bid: str, request: Request, i: int, size: str = "full", dark: int = 0):
        """Annotated PNG of trade `i` (index in result.trades), drawn by the Rust chart; immutable → browser-cached."""
        job = own_backtest(request, bid)
        if not job.get("result") or not 0 <= i < len(job["result"]["trades"]):
            raise HTTPException(404, "unknown trade")
        try:
            png = shots.png(job, i, size if size in SHOT_SIZES else "full", bool(dark))
        except RuntimeError as e:
            raise HTTPException(503, str(e)) from None
        return Response(png, media_type="image/png", headers={"Cache-Control": "private, max-age=31536000, immutable"})

    @r.delete("/backtests/{bid}")
    def backtest_delete(bid: str, request: Request):
        own_backtest(request, bid)
        accounts.delete_backtest(bid)
        return {"ok": True}

    # --- trading (admin): one connected cTrader account behind risk guards + IFVG signals awaiting approval ---
    def notify(title, symbol=None):
        for a in accounts.admins():
            accounts.notify(a["id"], symbol, "Trading", title)

    desk = TradeDesk(accounts.path, notify)
    desk.start_watch()
    runner = SignalRunner(desk, charts) if client is not None and hasattr(client, "trendbars") else None
    if runner is not None:
        runner.start()
    add_trading_routes(r, need, desk, runner, session_user=lambda req: accounts.user_for(req.cookies.get(COOKIE)),
                       password_set=bool(DASH_PASSWORD))
    r.desk = desk

    return r
