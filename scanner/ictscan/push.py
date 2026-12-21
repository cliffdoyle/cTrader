"""Web push to the installed terminal (phone / desktop): VAPID key pair in DATA_DIR/vapid.pem, one subscription per
device in platform.db with the alert kinds that device wants. iOS delivers web push only to a Home Screen app (16.4+).

Kinds: the IFVG stages (bias, tap, sweep, entry, exit), "trade" (fills, closes, halts of the trading account — admins
only) and "price" (the member's own price alerts).
"""
from __future__ import annotations

import base64
import json
import logging
import sqlite3
import threading
from contextlib import closing
from datetime import datetime, timezone

log = logging.getLogger("ictscan.push")

try:  # optional dependency (requirements.txt); without it the terminal simply offers no phone notifications
    from cryptography.hazmat.primitives import serialization
    from py_vapid import Vapid01
    from pywebpush import WebPushException, webpush
except ImportError:  # pragma: no cover
    Vapid01 = webpush = WebPushException = serialization = None

KINDS = ("ready", "entry", "trade", "price")  # IFVG alerts: only the A+ setup waiting for its IFVG, and the entry
DEFAULT_KINDS = ["ready", "entry", "trade", "price"]
SCHEMA = """
CREATE TABLE IF NOT EXISTS push_subs (endpoint TEXT PRIMARY KEY, user_id INTEGER, sub TEXT, kinds TEXT, created_at TEXT);
"""


class Push:
    def __init__(self, db_path, key_path, contact="mailto:admin@example.com", allowed=None):
        self.db_path, self.key_path, self.contact = db_path, key_path, contact
        self.allowed = allowed or (lambda uid: True)  # members that may still receive pushes (active, not expired)
        self.vapid = None
        with closing(self._conn()) as c, c:
            c.executescript(SCHEMA)
            # devices subscribed before 2026-12-21 had per-stage kinds (bias / tap / sweep / exit): they get "ready"
            for r in c.execute("SELECT endpoint, kinds FROM push_subs").fetchall():
                old = json.loads(r["kinds"] or "[]")
                new = [k for k in old if k in KINDS]
                legacy = any(k not in KINDS for k in old)  # only rows with the old kinds: a later opt-out sticks
                if legacy and "ready" not in new and any(k in old for k in ("bias", "tap", "sweep", "entry")):
                    new.insert(0, "ready")
                if new != old:
                    c.execute("UPDATE push_subs SET kinds=? WHERE endpoint=?", (json.dumps(new), r["endpoint"]))
        if Vapid01 is None:
            log.warning("web push off: pywebpush is not installed")
            return
        try:
            if key_path.exists():
                self.vapid = Vapid01.from_file(str(key_path))
            else:
                self.vapid = Vapid01()
                self.vapid.generate_keys()
                key_path.parent.mkdir(parents=True, exist_ok=True)
                self.vapid.save_key(str(key_path))
        except Exception:  # noqa: BLE001
            log.exception("web push keys unavailable")
            self.vapid = None

    def _conn(self):
        c = sqlite3.connect(self.db_path, timeout=30)
        c.row_factory = sqlite3.Row
        return c

    @property
    def ready(self):
        return self.vapid is not None

    def public_key(self):
        """The application server key the browser subscribes with (base64url, uncompressed P-256 point)."""
        if not self.ready:
            return None
        raw = self.vapid.public_key.public_bytes(serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint)
        return base64.urlsafe_b64encode(raw).rstrip(b"=").decode()

    def subscribe(self, uid, sub, kinds):
        if not isinstance(sub, dict) or not str(sub.get("endpoint", "")).startswith("https://") or not (sub.get("keys") or {}).get("p256dh"):
            raise ValueError("bad push subscription")
        kinds = [k for k in kinds or DEFAULT_KINDS if k in KINDS]
        with closing(self._conn()) as c, c:
            c.execute("INSERT OR REPLACE INTO push_subs VALUES (?,?,?,?,?)",
                      (sub["endpoint"], uid, json.dumps(sub), json.dumps(kinds), datetime.now(timezone.utc).isoformat()))
        return kinds

    def unsubscribe(self, uid, endpoint):
        with closing(self._conn()) as c, c:
            c.execute("DELETE FROM push_subs WHERE endpoint=? AND user_id=?", (endpoint, uid))

    def device(self, uid, endpoint):
        with closing(self._conn()) as c:
            r = c.execute("SELECT kinds FROM push_subs WHERE endpoint=? AND user_id=?", (endpoint, uid)).fetchone()
        return json.loads(r["kinds"]) if r else None

    def _targets(self, kind, users=None):
        with closing(self._conn()) as c:
            rows = [dict(r) for r in c.execute("SELECT endpoint, user_id, sub, kinds FROM push_subs")]
        return [r for r in rows if kind in json.loads(r["kinds"]) and (users is None or r["user_id"] in users) and self.allowed(r["user_id"])]

    def send(self, kind, title, body, users=None, url="/app/#/alerts", tag=None):
        """Pushes to every device that wants `kind` (optionally only `users`), in the background."""
        if not self.ready:
            return
        targets = self._targets(kind, users)
        if targets:
            threading.Thread(target=self._deliver, args=(targets, {"title": title, "body": body, "url": url, "tag": tag or kind}),
                             name="push", daemon=True).start()

    def send_user(self, uid, title, body):
        """A test message to all of one member's devices, whatever they subscribed to."""
        if not self.ready:
            return
        with closing(self._conn()) as c:
            targets = [dict(r) for r in c.execute("SELECT endpoint, user_id, sub, kinds FROM push_subs WHERE user_id=?", (uid,))]
        if targets:
            threading.Thread(target=self._deliver, args=(targets, {"title": title, "body": body, "url": "/app/#/alerts", "tag": "test"}),
                             name="push", daemon=True).start()

    def _deliver(self, targets, payload):
        for t in targets:
            try:
                webpush(subscription_info=json.loads(t["sub"]), data=json.dumps(payload), vapid_private_key=self.vapid,
                        vapid_claims={"sub": self.contact}, ttl=3600)
            except WebPushException as e:
                code = getattr(getattr(e, "response", None), "status_code", None)
                if code in (404, 410):  # the browser dropped the subscription
                    with closing(self._conn()) as c, c:
                        c.execute("DELETE FROM push_subs WHERE endpoint=?", (t["endpoint"],))
                else:
                    log.warning("push to %s… failed: %s", t["endpoint"][:40], e)
            except Exception:  # noqa: BLE001
                log.exception("push failed")
