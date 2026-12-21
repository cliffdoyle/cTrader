"""Trading API (/api/v2/trade/*, admin only): connect the trading account, settings and risk limits, order ticket
(preview → order), positions / pending orders, kill switch, strategy signals awaiting approval, the trade log.

Only a logged-in admin's cookie session may use it (no Basic auth, nothing without a dashboard password), and every
POST must carry `X-Requested-With: nova` (which a cross-site form can't send) and, when present, a same-host Origin."""
from __future__ import annotations

from urllib.parse import urlparse

from fastapi import Body, HTTPException, Request, Response

from .. import ai, trade_review
from ..mcp import MCPError
from ..trading import ALLOW_LIVE, TradeError


def add_trading_routes(r, need, desk, runner=None, session_user=None, password_set=True, shots=None, charts=None):
    def admin(request: Request):
        if not password_set:
            raise HTTPException(403, "Trading needs the dashboard login: set ICTSCAN_PASSWORD on the server")
        u = need(request, admin=True)
        s = session_user(request) if session_user else u
        if not s or s["id"] != u["id"] or s["role"] != "admin":
            raise HTTPException(403, "Trading needs an admin signed in to the terminal")
        if request.method != "GET":
            if request.headers.get("x-requested-with") != "nova":
                raise HTTPException(403, "missing request header")
            origin = request.headers.get("origin")
            if origin and urlparse(origin).netloc != request.headers.get("host"):
                raise HTTPException(403, "cross-site request refused")
        return u

    def run(fn):
        try:
            return fn()
        except TradeError as e:
            raise HTTPException(400, str(e)) from None
        except MCPError as e:
            raise HTTPException(503, f"cTrader: {e}") from None

    @r.get("/trade/state")
    def trade_state(request: Request):
        admin(request)
        out = {"settings": desk.settings(), "allow_live": ALLOW_LIVE, "app_ready": desk.client.creds.app_ready,
               "signals": desk.signals(), "log": desk.entries(40), "engine": runner.info if runner else None}
        try:
            out.update(desk.state())
        except (TradeError, MCPError) as e:
            out.update({"connected": desk.connected(), "error": str(e)})
        return out

    @r.post("/trade/connect")
    def trade_connect(request: Request):
        u = admin(request)
        return run(lambda: {"url": desk.oauth_url(u["id"])})

    @r.get("/trade/accounts")
    def trade_accounts(request: Request):
        admin(request)
        return run(lambda: {"accounts": desk.accounts(), "allow_live": ALLOW_LIVE})

    @r.post("/trade/settings")
    def trade_settings(request: Request, body: dict = Body(...)):
        u = admin(request)
        return run(lambda: {"settings": desk.save_settings(u["id"], body)})

    @r.post("/trade/preview")
    def trade_preview(request: Request, body: dict = Body(...)):
        admin(request)
        return run(lambda: desk.preview(body))

    @r.post("/trade/order")
    def trade_order(request: Request, body: dict = Body(...)):
        u = admin(request)
        return run(lambda: desk.place(u["id"], body))

    @r.post("/trade/positions/{pid}/close")
    def trade_close(pid: int, request: Request):
        u = admin(request)
        run(lambda: desk.close(u["id"], pid))
        return {"ok": True}

    @r.post("/trade/positions/{pid}/amend")
    def trade_amend(pid: int, request: Request, body: dict = Body(...)):
        u = admin(request)
        run(lambda: desk.amend(u["id"], pid, body.get("sl"), body.get("tp")))
        return {"ok": True}

    @r.post("/trade/orders/{oid}/cancel")
    def trade_cancel(oid: int, request: Request):
        u = admin(request)
        run(lambda: desk.cancel(u["id"], oid))
        return {"ok": True}

    @r.post("/trade/kill")
    def trade_kill(request: Request):
        u = admin(request)
        return run(lambda: desk.kill(u["id"]))

    @r.post("/trade/signals/{sid}/approve")
    def signal_approve(sid: str, request: Request):
        u = admin(request)
        return run(lambda: desk.approve(u["id"], sid))

    @r.post("/trade/signals/{sid}/reject")
    def signal_reject(sid: str, request: Request):
        u = admin(request)
        desk.reject(u["id"], sid)
        return {"ok": True}

    # --- executed trades: journal, chart, AI advice ---
    @r.get("/trade/trades")
    def trade_list(request: Request, limit: int = 50):
        admin(request)
        return {"trades": desk.trades(max(1, min(limit, 200))), "ai": ai.status()["configured"]}

    @r.get("/trade/trades/{pid}")
    def trade_one(pid: int, request: Request):
        admin(request)
        return run(lambda: desk.trade(pid))

    @r.get("/trade/trades/{pid}/shot")
    def trade_shot(pid: int, request: Request, size: str = "full", dark: int = 0):
        admin(request)
        if shots is None:
            raise HTTPException(503, "charts are not available")
        t = run(lambda: desk.trade(pid))
        if t.get("entry") is None:
            raise HTTPException(404, "this trade has no fill price yet")
        try:
            png = trade_review.shot(shots, t, size if size in ("full", "thumb") else "full", bool(dark))
        except (RuntimeError, MCPError) as e:
            raise HTTPException(503, str(e)) from None
        cache = "private, max-age=31536000, immutable" if t["status"] == "closed" else "no-store"
        return Response(png, media_type="image/png", headers={"Cache-Control": cache})

    @r.post("/trade/trades/{pid}/advice")
    def trade_advice(pid: int, request: Request, body: dict = Body(default={})):
        u = admin(request)
        if not ai.configured():
            raise HTTPException(503, "AI provider not configured on this server (ICTSCAN_AI_PROVIDER / ICTSCAN_AI_KEY)")
        t = run(lambda: desk.trade(pid))
        if t.get("entry") is None:
            raise HTTPException(404, "this trade has no fill price yet")
        try:
            ai.take_quota(u["id"])
            return trade_review.advice(charts, t, str(body.get("question") or "")[:1000])
        except ai.AIError as e:
            raise HTTPException(502, str(e)) from None
