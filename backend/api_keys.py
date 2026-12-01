"""S-26: read-only API keys for other apps (/api/v1).

Decided with the owner 2026-12-01 (planner S-26 + plan S-26-debate):
- A key is 32 random bytes ("blt_" + url-safe text), shown once. Only its SHA-256
  is stored (in the DB, no extra secret: a random key can't be guessed back, and
  keys still check after moving to a new machine).
- Keys are made only while login is on (with login off anyone on the network
  could plant one that keeps working once login goes on). Revoke = the row is
  deleted, so nothing (restore, login switch) can bring it back.
- Each key works from ONE address, checked on the real connection address,
  never X-Forwarded-For. Optional expiry. Last used is written at most once a minute.
- One gate (main.login_gate → `gate`): a request carrying "Bearer blt_…" takes the
  key path ONLY: GET/HEAD on the exact /api/v1 paths below, nothing else.
- Restore keeps today's keys; onto an empty install the backup's keys come back
  switched off (`snapshot` / `put_back`, used by main._apply_restore).
"""
import hashlib
import ipaddress
import re
import secrets
import time
from datetime import datetime, timedelta, timezone
from typing import Optional

from .database import get_conn

PREFIX = "blt_"
# The only paths a key may reach: exact templates, not prefixes.
V1_PATHS = (re.compile(r"/api/v1/(hosts|services|subnets|change-events)"),
            re.compile(r"/api/v1/hosts/[^/]+"))
_USED_EVERY = 60          # seconds between "last used" writes for one key
_last_write: dict = {}


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def hash_key(key: str) -> str:
    return hashlib.sha256(key.encode()).hexdigest()


def is_v1(path: str) -> bool:
    return any(p.fullmatch(path) for p in V1_PATHS)


def check_ip(text: str) -> str:
    """One address (IPv4/IPv6). Raises ValueError otherwise."""
    return str(ipaddress.ip_address((text or "").strip()))


def _same_ip(a: str, b: Optional[str]) -> bool:
    try:
        x, y = ipaddress.ip_address(a), ipaddress.ip_address(b or "")
        if getattr(y, "ipv4_mapped", None):          # ::ffff:10.0.0.5 = 10.0.0.5
            y = y.ipv4_mapped
        return x == y
    except ValueError:
        return False


def _row(r) -> dict:
    d = dict(r)
    d.pop("key_hash", None)
    d["enabled"] = bool(d["enabled"])
    exp = d.get("expires_at")
    d["expired"] = bool(exp and exp < _now())
    return d


def list_keys() -> list:
    with get_conn() as conn:
        return [_row(r) for r in conn.execute("SELECT * FROM api_keys ORDER BY id")]


def create(name: str, ip: str, expires_days: Optional[int]) -> tuple[str, dict]:
    key = PREFIX + secrets.token_urlsafe(32)
    exp = None
    if expires_days:
        exp = (datetime.now(timezone.utc) + timedelta(days=int(expires_days))).isoformat(timespec="seconds")
    with get_conn() as conn:
        cur = conn.execute(
            "INSERT INTO api_keys (name, key_hash, hint, allowed_ip, expires_at, created_at) VALUES (?,?,?,?,?,?)",
            (name.strip() or "API key", hash_key(key), key[:8] + "…" + key[-4:], ip, exp, _now()))
        conn.commit()
        row = conn.execute("SELECT * FROM api_keys WHERE id=?", (cur.lastrowid,)).fetchone()
    return key, _row(row)


def revoke(key_id: int) -> bool:
    with get_conn() as conn:
        n = conn.execute("DELETE FROM api_keys WHERE id=?", (key_id,)).rowcount
        conn.commit()
    _last_write.pop(key_id, None)
    return n > 0


def set_enabled(key_id: int, on: bool) -> bool:
    with get_conn() as conn:
        n = conn.execute("UPDATE api_keys SET enabled=? WHERE id=?", (1 if on else 0, key_id)).rowcount
        conn.commit()
    return n > 0


def check(key: str, client_ip: Optional[str]) -> Optional[dict]:
    """The key's row if it may be used from this address right now, else None."""
    if not key.startswith(PREFIX) or len(key) > 200:
        return None
    with get_conn() as conn:
        r = conn.execute("SELECT * FROM api_keys WHERE key_hash=?", (hash_key(key),)).fetchone()
        if not r or not r["enabled"] or not _same_ip(r["allowed_ip"], client_ip):
            return None
        if r["expires_at"] and r["expires_at"] < _now():
            return None
        mono = time.monotonic()
        if mono - _last_write.get(r["id"], -1e9) >= _USED_EVERY:
            _last_write[r["id"]] = mono
            conn.execute("UPDATE api_keys SET last_used=? WHERE id=?", (_now(), r["id"]))
            conn.commit()
    return dict(r)


# ── Restore (D3) ──────────────────────────────────────────────────────────────

def snapshot(conn) -> list:
    """Today's keys, read before a restore swaps the database."""
    try:
        return [dict(r) for r in conn.execute("SELECT * FROM api_keys ORDER BY id")]
    except Exception:          # an install from before S-26 has no table yet
        return []


def put_back(conn, kept: list) -> None:
    """After the swap: today's keys win. With none today (a fresh install), the
    backup's keys stay but are switched off until the admin turns them on."""
    if kept:
        conn.execute("DELETE FROM api_keys")
        cols = list(kept[0].keys())
        conn.executemany(f"INSERT INTO api_keys ({','.join(cols)}) VALUES ({','.join('?' * len(cols))})",
                         [tuple(k[c] for c in cols) for k in kept])
    else:
        conn.execute("UPDATE api_keys SET enabled=0")
    conn.commit()
    _last_write.clear()


def count_in(conn) -> int:
    try:
        return conn.execute("SELECT COUNT(*) FROM api_keys").fetchone()[0]
    except Exception:
        return 0


# ── The read-only data (fixed field lists, never the app's own rows) ──────────

def _hosts(conn, ip: Optional[str] = None) -> list:
    from . import host_fields
    if ip:
        rows = conn.execute("""SELECT * FROM hosts WHERE ip=? UNION
            SELECT h.* FROM hosts h JOIN host_aliases a ON a.host_id=h.id WHERE a.ip=?""", (ip, ip)).fetchall()
    else:
        rows = conn.execute("SELECT * FROM hosts ORDER BY ip").fetchall()
    rows = [dict(r) for r in rows]
    host_fields.add_display_names(rows, out="name")
    ids = [r["id"] for r in rows]
    ports, aliases = {}, {}
    if ids:
        q = ",".join("?" * len(ids))
        for p in conn.execute(f"SELECT host_id, port, protocol, state, service, version FROM ports "
                              f"WHERE host_id IN ({q}) ORDER BY port", ids):
            ports.setdefault(p["host_id"], []).append(
                {"port": p["port"], "protocol": p["protocol"], "state": p["state"],
                 "service": p["service"], "version": p["version"]})
        for a in conn.execute(f"SELECT host_id, ip FROM host_aliases WHERE host_id IN ({q}) ORDER BY ip", ids):
            aliases.setdefault(a["host_id"], []).append(a["ip"])
    return [{"ip": r["ip"], "name": r["name"], "mac": r["mac"], "vendor": r["vendor"],
             "os": r["os_guess"], "device_type": r["device_type"],
             "online": None if r["online"] is None else bool(r["online"]),
             "first_seen": r["first_seen"], "last_seen": r["last_seen"],
             "other_ips": aliases.get(r["id"], []), "ports": ports.get(r["id"], [])} for r in rows]


def hosts() -> list:
    with get_conn() as conn:
        return _hosts(conn)


def host(ip: str) -> Optional[dict]:
    with get_conn() as conn:
        found = _hosts(conn, ip)
    return found[0] if found else None


def services() -> list:
    with get_conn() as conn:
        rows = conn.execute("""SELECT s.id, s.name, s.port, s.protocol, s.monitored, s.monitor_status,
                                      s.monitor_last_check, s.monitor_last_change, s.monitor_paused_at,
                                      h.ip AS host_ip
                               FROM services s LEFT JOIN hosts h ON h.id = s.host_id ORDER BY s.name""").fetchall()
    return [{"id": r["id"], "name": r["name"], "host_ip": r["host_ip"], "port": r["port"],
             "protocol": r["protocol"], "monitored": bool(r["monitored"]),
             "status": r["monitor_status"] if r["monitored"] else None,
             "paused": bool(r["monitor_paused_at"]),
             "last_check": r["monitor_last_check"], "last_change": r["monitor_last_change"]} for r in rows]


def subnets() -> list:
    with get_conn() as conn:
        rows = conn.execute("SELECT id, name, cidr, dhcp_start, dhcp_end FROM subnets ORDER BY id").fetchall()
    return [dict(r) for r in rows]


CHANGES_MAX = 500


def change_events(since_id: int = 0, limit: int = 100) -> dict:
    limit = max(1, min(int(limit), CHANGES_MAX))
    with get_conn() as conn:
        rows = conn.execute("""SELECT id, ts, ip, type, port, old_value, new_value FROM change_events
                               WHERE id > ? ORDER BY id LIMIT ?""", (since_id, limit)).fetchall()
        oldest = conn.execute("SELECT MIN(id) FROM change_events").fetchone()[0]
        newest = conn.execute("SELECT MAX(id) FROM change_events").fetchone()[0]
    return {"events": [dict(r) for r in rows], "oldest_id": oldest, "latest_id": newest,
            "more": bool(rows) and rows[-1]["id"] < (newest or 0)}
