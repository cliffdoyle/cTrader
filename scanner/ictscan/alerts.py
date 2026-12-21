"""Price alerts: a background loop checks every member's active alerts against the live quotes once a second.

Conditions: "above" (bid ≥ price), "below" (bid ≤ price), "cross" (bid moves through the price from either side; the first
quote seen sets the side). An alert fires once and is then inactive. Email is optional and only used when SMTP is set:
ICTSCAN_SMTP_HOST, ICTSCAN_SMTP_PORT (587), ICTSCAN_SMTP_USER, ICTSCAN_SMTP_PASSWORD, ICTSCAN_SMTP_FROM.
"""
from __future__ import annotations

import logging
import os
import smtplib
import threading
import time
from email.message import EmailMessage

log = logging.getLogger("ictscan.alerts")

SMTP = {k: os.environ.get(f"ICTSCAN_SMTP_{k.upper()}", "") for k in ("host", "port", "user", "password", "from")}


def email_ready():
    return bool(SMTP["host"] and (SMTP["from"] or SMTP["user"]))


def send_email(to, subject, body):
    if not email_ready() or "@" not in (to or ""):
        return False
    msg = EmailMessage()
    msg["From"], msg["To"], msg["Subject"] = SMTP["from"] or SMTP["user"], to, subject
    msg.set_content(body)
    try:
        with smtplib.SMTP(SMTP["host"], int(SMTP["port"] or 587), timeout=20) as s:
            s.starttls()
            if SMTP["user"]:
                s.login(SMTP["user"], SMTP["password"])
            s.send_message(msg)
        return True
    except Exception as e:  # noqa: BLE001 — an email failure must not stop the alert loop
        log.warning("alert email to %s failed: %s", to, e)
        return False


def crossed(cond, price, bid, last_side):
    """(fired, side) for one quote. side = +1 above / -1 below the alert price."""
    side = 1 if bid > price else (-1 if bid < price else 0)
    if cond == "above":
        return bid >= price, side
    if cond == "below":
        return bid <= price, side
    if last_side is None or side == 0:
        return side == 0 and last_side is not None, side or last_side
    return side != last_side, side


class AlertWatcher:
    def __init__(self, accounts, client, digits):
        self.accounts, self.client, self.digits = accounts, client, digits
        self.sides = {}
        self.alerts = []
        self.loaded = 0.0
        self.dirty = threading.Event()
        self.stop = threading.Event()
        self.on_fire = None  # (user_id, symbol, title, body) → phone push

    def start(self):
        if self.client is None or not hasattr(self.client, "live"):
            return
        threading.Thread(target=self.run, name="alerts", daemon=True).start()

    def changed(self):
        self.dirty.set()

    def run(self):
        while not self.stop.wait(1.0):
            try:
                self.tick()
            except Exception:  # noqa: BLE001 — keep watching
                log.exception("alert check failed")

    def tick(self):
        if self.dirty.is_set() or time.time() - self.loaded > 30:
            self.dirty.clear()
            self.alerts = self.accounts.active_alerts()
            self.loaded = time.time()
            ids = {a["id"] for a in self.alerts}
            self.sides = {k: v for k, v in self.sides.items() if k in ids}
        if not self.alerts:
            return
        quotes = self.client.live()
        fired_any = False
        for a in self.alerts:
            bid = (quotes.get(a["symbol"]) or {}).get("bid")
            if bid is None:
                continue
            fired, side = crossed(a["cond"], a["price"], bid, self.sides.get(a["id"]))
            self.sides[a["id"]] = side
            if not fired:
                continue
            dg = self.digits.get(a["symbol"], 5)
            what = {"above": "rose to", "below": "fell to", "cross": "crossed"}[a["cond"]]
            title = f"{a['symbol']} {what} {a['price']:.{dg}f}"
            body = (a["note"] or "Price alert") + f" — price {bid:.{dg}f}"
            if self.accounts.trigger_alert(a, bid, title, body):
                fired_any = True
                if self.on_fire:
                    try:
                        self.on_fire(a["user_id"], a["symbol"], title, body)
                    except Exception:  # noqa: BLE001 — a push failure must not stop the watcher
                        log.exception("alert push failed")
                if a["email"]:
                    user = self.accounts.get(a["user_id"])
                    threading.Thread(target=send_email, args=(user and user["login"], f"Alert: {title}", body), daemon=True).start()
        if fired_any:
            self.changed()
