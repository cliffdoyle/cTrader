"""Platform accounts (terminal users), login sessions and per-user data (drawings, preferences).

Kept in its own SQLite file (DATA_DIR/platform.db) so the scanner database stays untouched. Passwords are scrypt
hashes; session tokens are random and only their SHA-256 is stored. Roles: "admin" (manages members) and "member".
`plan`/`expires_at` are there for paid memberships later: a member whose `expires_at` has passed cannot log in.
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import secrets
import sqlite3
import threading
from contextlib import closing
from datetime import datetime, timedelta, timezone

SESSION_DAYS = 30
SCRYPT = {"n": 2 ** 14, "r": 8, "p": 1, "dklen": 32}
MAX_DRAWINGS_BYTES = 256_000
MAX_PREFS_BYTES = 64_000

SCHEMA = """
CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY AUTOINCREMENT, login TEXT UNIQUE COLLATE NOCASE, name TEXT,
    pw TEXT, role TEXT DEFAULT 'member', status TEXT DEFAULT 'active', plan TEXT DEFAULT 'free', expires_at TEXT,
    created_at TEXT, last_login TEXT);
CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, user_id INTEGER, created_at TEXT, expires_at TEXT, agent TEXT);
CREATE TABLE IF NOT EXISTS drawings (user_id INTEGER, symbol TEXT, data TEXT, updated_at TEXT, PRIMARY KEY (user_id, symbol));
CREATE TABLE IF NOT EXISTS prefs (user_id INTEGER PRIMARY KEY, data TEXT, updated_at TEXT);
CREATE TABLE IF NOT EXISTS votes (key TEXT, user_id INTEGER, vote TEXT, t TEXT, PRIMARY KEY (key, user_id));
CREATE TABLE IF NOT EXISTS alerts (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, symbol TEXT, cond TEXT, price REAL,
    note TEXT, email INTEGER DEFAULT 0, active INTEGER DEFAULT 1, created_at TEXT, triggered_at TEXT);
CREATE TABLE IF NOT EXISTS alert_events (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, alert_id INTEGER, symbol TEXT,
    title TEXT, body TEXT, price REAL, t TEXT);
CREATE TABLE IF NOT EXISTS alert_seen (user_id INTEGER PRIMARY KEY, scan_id INTEGER DEFAULT 0, price_id INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS backtests (id TEXT PRIMARY KEY, user_id INTEGER, name TEXT, created_at TEXT, status TEXT,
    progress REAL, message TEXT, settings TEXT, summary TEXT, result TEXT);
"""
PUBLIC = ("id", "login", "name", "role", "status", "plan", "expires_at", "created_at", "last_login")


class AccountError(ValueError):
    pass


def now():
    return datetime.now(timezone.utc)


def hash_password(pw):
    salt = secrets.token_bytes(16)
    dk = hashlib.scrypt(pw.encode(), salt=salt, **SCRYPT)
    return f"scrypt${SCRYPT['n']}${SCRYPT['r']}${SCRYPT['p']}${base64.b64encode(salt).decode()}${base64.b64encode(dk).decode()}"


def check_password(pw, stored):
    try:
        _, n, r, p, salt, dk = stored.split("$")
        got = hashlib.scrypt(pw.encode(), salt=base64.b64decode(salt), n=int(n), r=int(r), p=int(p),
                             dklen=len(base64.b64decode(dk)))
    except (ValueError, AttributeError):
        return False
    return hmac.compare_digest(got, base64.b64decode(dk))


def _digest(token):
    return hashlib.sha256(token.encode()).hexdigest()


class Accounts:
    def __init__(self, path):
        self.path = path
        self.lock = threading.Lock()
        with closing(self._conn()) as c, c:
            c.executescript(SCHEMA)
            cols = {r[1] for r in c.execute("PRAGMA table_info(alert_seen)")}
            if "ifvg_id" not in cols:
                c.execute("ALTER TABLE alert_seen ADD COLUMN ifvg_id INTEGER DEFAULT 0")

    def _conn(self):
        c = sqlite3.connect(self.path, timeout=30)
        c.row_factory = sqlite3.Row
        return c

    # --- users ---
    def count(self):
        with closing(self._conn()) as c:
            return c.execute("SELECT COUNT(*) FROM users").fetchone()[0]

    def create(self, login, password, name="", role="member", plan="free", expires_at=None, check=True):
        login = (login or "").strip()
        if not login or len(login) > 120:
            raise AccountError("login is required")
        if check and len(password or "") < 8:
            raise AccountError("password must have at least 8 characters")
        if role not in ("admin", "member"):
            raise AccountError("role must be admin or member")
        try:
            with closing(self._conn()) as c, c:
                cur = c.execute("INSERT INTO users (login, name, pw, role, plan, expires_at, created_at) VALUES (?,?,?,?,?,?,?)",
                                (login, name or login, hash_password(password), role, plan, expires_at, now().isoformat()))
        except sqlite3.IntegrityError:
            raise AccountError(f"{login} already exists") from None
        return self.get(cur.lastrowid)

    def ensure_admin(self, login, password):
        """First start: create the admin from the dashboard credentials (ICTSCAN_USER / ICTSCAN_PASSWORD)."""
        if password and self.count() == 0:
            self.create(login, password, name="Admin", role="admin", plan="admin", check=False)  # existing password, as set

    def get(self, uid):
        with closing(self._conn()) as c:
            r = c.execute("SELECT * FROM users WHERE id=?", (uid,)).fetchone()
        return {k: r[k] for k in PUBLIC} if r else None

    def list(self):
        with closing(self._conn()) as c:
            return [{k: r[k] for k in PUBLIC} for r in c.execute("SELECT * FROM users ORDER BY id")]

    def update(self, uid, **fields):
        allowed = {"name", "role", "status", "plan", "expires_at"}
        sets = {k: v for k, v in fields.items() if k in allowed}
        if "role" in sets and sets["role"] not in ("admin", "member"):
            raise AccountError("role must be admin or member")
        if "status" in sets and sets["status"] not in ("active", "disabled"):
            raise AccountError("status must be active or disabled")
        if fields.get("password"):
            if len(fields["password"]) < 8:
                raise AccountError("password must have at least 8 characters")
            sets["pw"] = hash_password(fields["password"])
        if sets:
            with closing(self._conn()) as c, c:
                c.execute(f"UPDATE users SET {', '.join(f'{k}=?' for k in sets)} WHERE id=?", (*sets.values(), uid))
                if sets.get("status") == "disabled" or "pw" in sets:
                    c.execute("DELETE FROM sessions WHERE user_id=?", (uid,))
        return self.get(uid)

    @staticmethod
    def usable(u):
        """Active and (admin or membership not expired)."""
        if not u or u["status"] != "active":
            return False
        return u["role"] == "admin" or not u["expires_at"] or u["expires_at"] > now().isoformat()

    # --- sessions ---
    def login(self, login, password, agent=""):
        with closing(self._conn()) as c:
            r = c.execute("SELECT * FROM users WHERE login=?", ((login or "").strip(),)).fetchone()
        if not r or not check_password(password or "", r["pw"]):
            raise AccountError("wrong login or password")
        user = {k: r[k] for k in PUBLIC}
        if not self.usable(user):
            raise AccountError("this account is disabled or the membership has expired")
        token = secrets.token_urlsafe(32)
        t = now()
        with closing(self._conn()) as c, c:
            c.execute("INSERT INTO sessions VALUES (?,?,?,?,?)", (_digest(token), r["id"], t.isoformat(),
                                                                  (t + timedelta(days=SESSION_DAYS)).isoformat(), agent[:200]))
            c.execute("UPDATE users SET last_login=? WHERE id=?", (t.isoformat(), r["id"]))
            c.execute("DELETE FROM sessions WHERE expires_at < ?", (t.isoformat(),))
        return token, user

    def user_for(self, token):
        if not token:
            return None
        with closing(self._conn()) as c:
            r = c.execute("SELECT user_id, expires_at FROM sessions WHERE token=?", (_digest(token),)).fetchone()
        if not r or r["expires_at"] < now().isoformat():
            return None
        u = self.get(r["user_id"])
        return u if self.usable(u) else None

    def logout(self, token):
        with closing(self._conn()) as c, c:
            c.execute("DELETE FROM sessions WHERE token=?", (_digest(token or ""),))

    # --- per-user data ---
    def drawings(self, uid, symbol):
        with closing(self._conn()) as c:
            r = c.execute("SELECT data FROM drawings WHERE user_id=? AND symbol=?", (uid, symbol)).fetchone()
        return json.loads(r["data"]) if r else []

    def save_drawings(self, uid, symbol, items):
        data = json.dumps(items, separators=(",", ":"))
        if len(data) > MAX_DRAWINGS_BYTES:
            raise AccountError("too many drawings on this symbol")
        with closing(self._conn()) as c, c:
            c.execute("INSERT OR REPLACE INTO drawings VALUES (?,?,?,?)", (uid, symbol, data, now().isoformat()))

    def prefs(self, uid):
        with closing(self._conn()) as c:
            r = c.execute("SELECT data FROM prefs WHERE user_id=?", (uid,)).fetchone()
        return json.loads(r["data"]) if r else {}

    def save_prefs(self, uid, prefs):
        data = json.dumps(prefs, separators=(",", ":"))
        if len(data) > MAX_PREFS_BYTES:
            raise AccountError("preferences too large")
        with closing(self._conn()) as c, c:
            c.execute("INSERT OR REPLACE INTO prefs VALUES (?,?,?)", (uid, data, now().isoformat()))

    # --- community vote ---
    def vote(self, key, uid, vote):
        with closing(self._conn()) as c, c:
            if vote:
                c.execute("INSERT OR REPLACE INTO votes VALUES (?,?,?,?)", (key, uid, vote, now().isoformat()))
            else:
                c.execute("DELETE FROM votes WHERE key=? AND user_id=?", (key, uid))

    def tally(self, key, uid):
        with closing(self._conn()) as c:
            rows = c.execute("SELECT user_id, vote FROM votes WHERE key=?", (key,)).fetchall()
        take = sum(r["vote"] == "take" for r in rows)
        return {"take": take, "skip": len(rows) - take, "mine": next((r["vote"] for r in rows if r["user_id"] == uid), None)}

    # --- price alerts ---
    def add_alert(self, uid, symbol, cond, price, note="", email=False):
        if cond not in ("above", "below", "cross"):
            raise AccountError("condition must be above, below or cross")
        with closing(self._conn()) as c, c:
            if c.execute("SELECT COUNT(*) FROM alerts WHERE user_id=? AND active=1", (uid,)).fetchone()[0] >= 200:
                raise AccountError("too many active alerts (200)")
            cur = c.execute("INSERT INTO alerts (user_id, symbol, cond, price, note, email, active, created_at) VALUES (?,?,?,?,?,?,1,?)",
                            (uid, symbol, cond, float(price), (note or "")[:200], int(bool(email)), now().isoformat()))
            rid = cur.lastrowid
        return self.alert(uid, rid)

    def alert(self, uid, aid):
        with closing(self._conn()) as c:
            r = c.execute("SELECT * FROM alerts WHERE id=? AND user_id=?", (aid, uid)).fetchone()
        return dict(r) if r else None

    def alerts(self, uid):
        with closing(self._conn()) as c:
            return [dict(r) for r in c.execute("SELECT * FROM alerts WHERE user_id=? ORDER BY active DESC, id DESC LIMIT 500", (uid,))]

    def active_alerts(self):
        with closing(self._conn()) as c:
            return [dict(r) for r in c.execute("SELECT * FROM alerts WHERE active=1")]

    def delete_alert(self, uid, aid):
        with closing(self._conn()) as c, c:
            return c.execute("DELETE FROM alerts WHERE id=? AND user_id=?", (aid, uid)).rowcount

    def trigger_alert(self, alert, price, title, body):
        """Deactivate the alert and record the event (returns the event id, or None if it was already triggered)."""
        t = now().isoformat()
        with closing(self._conn()) as c, c:
            if not c.execute("UPDATE alerts SET active=0, triggered_at=? WHERE id=? AND active=1", (t, alert["id"])).rowcount:
                return None
            return c.execute("INSERT INTO alert_events (user_id, alert_id, symbol, title, body, price, t) VALUES (?,?,?,?,?,?,?)",
                             (alert["user_id"], alert["id"], alert["symbol"], title, body, price, t)).lastrowid

    def alert_events(self, uid, after_id=0, limit=100):
        with closing(self._conn()) as c:
            return [dict(r) for r in c.execute("SELECT * FROM alert_events WHERE user_id=? AND id>? ORDER BY id DESC LIMIT ?",
                                               (uid, after_id, limit))]

    def notify(self, uid, symbol, title, body, price=None):
        """A notification in the member's alert feed that is not tied to a price alert (trading, signals)."""
        with closing(self._conn()) as c, c:
            return c.execute("INSERT INTO alert_events (user_id, alert_id, symbol, title, body, price, t) VALUES (?,?,?,?,?,?,?)",
                             (uid, 0, symbol, title, body, price, now().isoformat())).lastrowid

    def admins(self):
        return [u for u in self.list() if u["role"] == "admin" and u["status"] == "active"]

    def seen(self, uid):
        """Last seen ids of the feed's two channels: "scan" = IFVG events (column ifvg_id since 2026-12-21; the old
        scanner's notification ids in scan_id no longer apply), "price" = price alerts."""
        with closing(self._conn()) as c:
            r = c.execute("SELECT ifvg_id, price_id FROM alert_seen WHERE user_id=?", (uid,)).fetchone()
        return {"scan_id": r["ifvg_id"] or 0, "price_id": r["price_id"]} if r else {"scan_id": 0, "price_id": 0}

    def mark_seen(self, uid, scan_id=None, price_id=None):
        cur = self.seen(uid)
        s = max(cur["scan_id"], int(scan_id or 0))
        p = max(cur["price_id"], int(price_id or 0))
        with closing(self._conn()) as c, c:
            c.execute("INSERT INTO alert_seen (user_id, price_id, ifvg_id) VALUES (?,?,?) "
                      "ON CONFLICT(user_id) DO UPDATE SET price_id=excluded.price_id, ifvg_id=excluded.ifvg_id", (uid, p, s))
        return {"scan_id": s, "price_id": p}

    # --- backtests ---
    def save_backtest(self, bid, uid, name, settings):
        with closing(self._conn()) as c, c:
            c.execute("INSERT INTO backtests (id, user_id, name, created_at, status, progress, message, settings) VALUES (?,?,?,?,?,?,?,?)",
                      (bid, uid, name, now().isoformat(), "queued", 0.0, "Waiting to start", json.dumps(settings)))

    def update_backtest(self, bid, **fields):
        cols = {k: (json.dumps(v) if k in ("summary", "result") and v is not None else v) for k, v in fields.items()
                if k in ("status", "progress", "message", "summary", "result")}
        with closing(self._conn()) as c, c:
            c.execute(f"UPDATE backtests SET {', '.join(f'{k}=?' for k in cols)} WHERE id=?", (*cols.values(), bid))

    def backtests(self, uid=None):
        q = "SELECT id, user_id, name, created_at, status, progress, message, settings, summary FROM backtests"
        args = ()
        if uid is not None:
            q += " WHERE user_id=?"
            args = (uid,)
        with closing(self._conn()) as c:
            rows = c.execute(q + " ORDER BY created_at DESC LIMIT 200", args).fetchall()
        return [{**dict(r), "settings": json.loads(r["settings"] or "{}"), "summary": json.loads(r["summary"]) if r["summary"] else None}
                for r in rows]

    def backtest(self, bid):
        with closing(self._conn()) as c:
            r = c.execute("SELECT * FROM backtests WHERE id=?", (bid,)).fetchone()
        if not r:
            return None
        d = dict(r)
        for k in ("settings", "summary", "result"):
            d[k] = json.loads(d[k]) if d[k] else None
        return d

    def delete_backtest(self, bid):
        with closing(self._conn()) as c, c:
            c.execute("DELETE FROM backtests WHERE id=?", (bid,))

    def delete_backtests(self, ids):
        with closing(self._conn()) as c, c:
            return sum(c.execute("DELETE FROM backtests WHERE id=?", (b,)).rowcount for b in ids)

    def backtest_ids(self, uid=None):
        with closing(self._conn()) as c:
            q = "SELECT id FROM backtests" + (" WHERE user_id=?" if uid is not None else "")
            return {r[0] for r in c.execute(q, () if uid is None else (uid,))}

    def fail_unfinished_backtests(self):
        with closing(self._conn()) as c, c:
            c.execute("UPDATE backtests SET status='error', message='Interrupted by a server restart — run it again' "
                      "WHERE status IN ('queued', 'loading', 'running')")
