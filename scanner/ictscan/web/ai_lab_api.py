"""AI lab routes (admin): chats with the strategy analyst (`ai_lab.AILab`) and its notebook."""
from __future__ import annotations

from fastapi import Body, HTTPException, Request

from .. import ai
from ..ai_lab import DAILY_BACKTESTS, DAILY_TURNS, LabError


def add_ai_lab_routes(r, need, lab):
    def admin(request: Request):
        return need(request, admin=True)

    def guard(fn):
        try:
            return fn()
        except LabError as e:
            raise HTTPException(409 if "still working" in str(e) or "busy" in str(e) else 400, str(e)) from None

    @r.get("/ai/lab")
    def lab_home(request: Request):
        u = admin(request)
        return {"status": ai.status(), "chats": lab.chats(u["id"]), "notes": lab.notes(),
                "limits": {"questions_per_day": DAILY_TURNS, "backtests_per_day": DAILY_BACKTESTS}}

    @r.post("/ai/lab/chats")
    def lab_new(request: Request, body: dict = Body(...)):
        u = admin(request)
        return {"id": guard(lambda: lab.ask(u["id"], None, str(body.get("message", ""))))}

    @r.get("/ai/lab/chats/{cid}")
    def lab_chat(cid: str, request: Request):
        u = admin(request)
        try:
            return lab.view(u["id"], cid)
        except LabError:
            raise HTTPException(404, "unknown chat") from None

    @r.post("/ai/lab/chats/{cid}/messages")
    def lab_ask(cid: str, request: Request, body: dict = Body(...)):
        u = admin(request)
        return {"id": guard(lambda: lab.ask(u["id"], cid, str(body.get("message", ""))))}

    @r.post("/ai/lab/chats/{cid}/stop")
    def lab_stop(cid: str, request: Request):
        u = admin(request)
        guard(lambda: lab.stop(u["id"], cid))
        return {"ok": True}

    @r.delete("/ai/lab/chats/{cid}")
    def lab_delete(cid: str, request: Request):
        u = admin(request)
        guard(lambda: lab.delete(u["id"], cid))
        return {"ok": True}

    @r.delete("/ai/lab/notes/{nid}")
    def lab_note_delete(nid: int, request: Request):
        admin(request)
        lab.delete_note(nid)
        return {"ok": True}
