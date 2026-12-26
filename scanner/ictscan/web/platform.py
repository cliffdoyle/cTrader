"""Terminal API (/api/v2): login and members, markets and contract specs, candles, live quotes, the analysis
checklist, per-user drawings/preferences and the AI review. Everything here is read-only towards the broker."""
from __future__ import annotations

import asyncio
import base64
import json
import os
import secrets
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

from fastapi import APIRouter, Body, HTTPException, Request, Response
from fastapi.responses import StreamingResponse

from .. import ai
from ..accounts import AccountError, Accounts
from ..ai_lab import AILab
from ..alerts import AlertWatcher, email_ready
from ..backtests import TFS as BT_TFS, STRATEGIES, Backtests, find_engine
from ..chartdata import TF_SEC
from ..shots import SIZES as SHOT_SIZES, Shots
from ..lab import Lab
from ..config import ALERT_SETUPS, DASH_PASSWORD, DASH_USER, M4H_SYMBOLS, SYMBOLS
from ..ifvg_live import PARAMS as IFVG_LIVE_PARAMS, LiveIFVG
from ..push import DEFAULT_KINDS as DEFAULT_PUSH, KINDS as PUSH_KINDS, Push
from ..trading import TradeDesk
from .ai_lab_api import add_ai_lab_routes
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
        """Per market: today's daily open and the last closed 1m close, from the live IFVG engine's candles."""
        if live is None:
            return {}
        return {sym: {"open": live.day_open.get(sym), "last": live.last_close.get(sym)} for sym in M4H_SYMBOLS}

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

    # --- IFVG playbook (the live Rust engine): the setup card, the scanner card ---
    def analysis_for(sym):
        return live.analysis(sym) if live is not None else {"symbol": sym, "bias": None, "score": None, "checklist": [], "as_of": None,
                                                              "note": "The live IFVG engine needs the cTrader Open API."}

    @r.get("/analysis/{sym}")
    def analysis(sym: str, request: Request):
        need(request)
        if sym not in M4H_SYMBOLS:
            raise HTTPException(404, "unknown symbol")
        return analysis_for(sym)

    @r.get("/scanner")
    def scanner_board(request: Request):
        """Every market's IFVG stage (the terminal's scanner card), furthest along first."""
        need(request)
        return {"rows": live.board() if live is not None else [], "engine": live.info if live is not None else None}

    @r.get("/ifvg/events")
    def ifvg_events(request: Request, symbol: str = "", limit: int = 50):
        need(request)
        return {"events": live.events(0, max(1, min(limit, 200)), symbol or None) if live is not None else []}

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
        scan = [{"id": e["id"], "symbol": e["symbol"], "title": e["title"], "body": e["body"], "t": e["t"], "stage": e["stage"],
                 "setup_id": "", "popup": True} for e in (live.events(0, limit) if live is not None else [])]
        price = accounts.alert_events(u["id"], 0, limit)
        unread = sum(1 for n in scan if n["id"] > seen["scan_id"] and n["popup"]) + sum(1 for e in price if e["id"] > seen["price_id"])
        return {"scanner": scan, "price": price, "seen": seen, "unread": unread, "setups": live.setups() if live is not None else []}

    @r.post("/alerts/seen")
    def alerts_seen(request: Request, body: dict = Body(...)):
        u = need(request)
        return accounts.mark_seen(u["id"], body.get("scan_id"), body.get("price_id"))

    # --- backtests (Rust engine) ---
    bt = Backtests(accounts, charts)

    @r.get("/backtests/meta")
    def backtest_meta(request: Request):
        need(request)
        live_rule = {k: v for k, v in IFVG_LIVE_PARAMS.items() if k in STRATEGIES["ifvg"]["params"]}
        return {"strategies": STRATEGIES, "timeframes": list(BT_TFS), "engine": bool(find_engine()),
                "presets": {"ifvg": {"live": live_rule}}}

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
        bt.cancel(bid)
        accounts.delete_backtest(bid)
        return {"ok": True}

    @r.post("/backtests/delete")
    def backtest_delete_many(request: Request, body: dict = Body(...)):
        """Delete several backtests ({"ids": [...]}) or every one the member can see ({"all": true}); running ones stop."""
        u = need(request)
        mine = accounts.backtest_ids(None if u["role"] == "admin" else u["id"])
        ids = mine if body.get("all") is True else {str(i) for i in body.get("ids") or []} & mine
        for bid in ids:
            bt.cancel(bid)
        return {"deleted": accounts.delete_backtests(sorted(ids))}

    # --- phone notifications (web push) ---
    push = Push(accounts.path, Path(accounts.path).parent / "vapid.pem", os.environ.get("ICTSCAN_PUSH_CONTACT", "mailto:admin@example.com"),
                allowed=lambda uid: bool((u := accounts.get(uid)) and Accounts.usable(u)))
    watcher.on_fire = lambda uid, sym, title, body: push.send("price", title, body, users={uid}, tag=f"price-{sym}")

    @r.get("/push/key")
    def push_key(request: Request):
        need(request)
        return {"key": push.public_key(), "kinds": list(PUSH_KINDS), "default": DEFAULT_PUSH}

    @r.post("/push/subscribe")
    def push_subscribe(request: Request, body: dict = Body(...)):
        u = need(request)
        if not push.ready:
            raise HTTPException(503, "push is not available on this server")
        kinds = [k for k in body.get("kinds") or DEFAULT_PUSH if k != "trade" or u["role"] == "admin"]
        try:
            return {"kinds": push.subscribe(u["id"], body.get("subscription"), kinds)}
        except ValueError as e:
            raise HTTPException(400, str(e)) from None

    @r.post("/push/device")
    def push_device(request: Request, body: dict = Body(...)):
        return {"kinds": push.device(need(request)["id"], str(body.get("endpoint", "")))}

    @r.post("/push/unsubscribe")
    def push_unsubscribe(request: Request, body: dict = Body(...)):
        push.unsubscribe(need(request)["id"], str(body.get("endpoint", "")))
        return {"ok": True}

    @r.post("/push/test")
    def push_test(request: Request):
        u = need(request)
        push.send_user(u["id"], "Nova Terminal", "Notifications work on this device.")
        return {"ok": True}

    # --- trading (admin): one connected cTrader account behind risk guards + IFVG signals ---
    def notify(title, symbol=None):
        admins = accounts.admins()
        for a in admins:
            accounts.notify(a["id"], symbol, "Trading", title)
        push.send("trade", "Trading", title, users={a["id"] for a in admins}, tag="trade")

    desk = TradeDesk(accounts.path, notify)
    desk.start_watch()
    # the IFVG playbook on every market, live (Rust engine): alerts + signals for the desk
    live = (LiveIFVG(accounts.path, charts, client, desk, on_event=lambda ev: push.send(ev["stage"], ev["title"], ev["body"],
                                                                                         tag=f"ifvg-{ev['symbol']}"))
            if client is not None and hasattr(client, "watch_m1") else None)
    if live is not None:
        live.start()
    r.live = live
    add_trading_routes(r, need, desk, live, session_user=lambda req: accounts.user_for(req.cookies.get(COOKIE)),
                       password_set=bool(DASH_PASSWORD), shots=shots, charts=charts)
    r.desk = desk
    # AI lab: the strategy analyst reads all of the above and runs backtests (admin)
    add_ai_lab_routes(r, need, AILab(accounts, bt, lab, charts, desk, live))

    return r
