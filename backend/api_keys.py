"""S-26: read-only API keys for other apps (/api/v1).

Decided with the owner 2026-12-01 (planner S-26 + plan S-26-debate), changed
2026-12-02 after the reverse-proxy debate (plan S-26-proxy-debate):
- A key is 32 random bytes ("blt_" + url-safe text), shown once. Only its SHA-256
  is stored (no extra secret). Revoke = the row is deleted, so nothing (restore,
  login switch) can bring it back.
- Keys are made / turned on / edited only while login is on.
- "Only from" (allowed_ip) is OPTIONAL, like Stripe/Cloudflare/NetBox:
  '' = any address, 'home' = home networks (private ranges + Boltarr's own IPv6
  prefixes), or a comma list of IPs/CIDR ranges. New keys default to any address,
  or to 'home' once a reverse proxy is listed (then Boltarr can see real callers).
  The caller's address comes from proxies.client_ip (X-Forwarded-For only via a
  listed reverse proxy).
- Answers: bad/revoked/expired/off key → 401; a valid key from a place it may not
  be used from → 403 (no address in the body; the admin's key list shows it).
- Each key keeps last used (when + from where, at most once a minute) and the
  last refusal (from where, how often, whether it came through an unlisted proxy).
- One gate (main.login_gate → `_key_request`): GET/HEAD on the exact /api/v1 paths.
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
HOME = "home"
STALE_DAYS = 90            # a key not used this long is tagged "Not used for 90 days"
WARN_DAYS = 7              # an expiring key is announced this long before
# The only paths a key may reach: exact templates, not prefixes.
V1_PATHS = (re.compile(r"/api/v1/(hosts|services|subnets|change-events)"),
            re.compile(r"/api/v1/hosts/[^/]+"))
_WRITE_EVERY = 60          # seconds between "last used" / "refused" writes for one key
_last_write: dict = {}     # (key id, kind) -> monotonic time
_refused_pending: dict = {}   # key id -> refusals not written yet
_streak: dict = {}            # key id -> refusals in a row since it last worked (S-39)
REFUSED_ALERT_AFTER = 3


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def hash_key(key: str) -> str:
    return hashlib.sha256(key.encode()).hexdigest()


def is_v1(path: str) -> bool:
    return any(p.fullmatch(path) for p in V1_PATHS)


# ── "Only from" ───────────────────────────────────────────────────────────────

_PRIVATE = [ipaddress.ip_network(n) for n in (
    "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10", "127.0.0.0/8",
    "169.254.0.0/16", "::1/128", "fc00::/7", "fe80::/10")]
_own6: tuple = (0.0, [])


def _own_ipv6_prefixes() -> list:
    """Boltarr's own global IPv6 /64s (an ISP can change them, so read them every few minutes)."""
    global _own6
    if time.monotonic() - _own6[0] < 300:
        return _own6[1]
    nets = []
    try:
        for line in open("/proc/net/if_inet6"):
            parts = line.split()
            if len(parts) < 4 or parts[3] != "00":         # scope 00 = global
                continue
            addr = ipaddress.IPv6Address(int(parts[0], 16))
            nets.append(ipaddress.ip_network(f"{addr}/64", strict=False))
    except Exception:
        pass
    _own6 = (time.monotonic(), nets)
    return nets


def home_networks() -> list:
    return _PRIVATE + _own_ipv6_prefixes()


def check_allowed(text: Optional[str]) -> str:
    """Normalise "Only from": '' (any), 'home', or 'ip, cidr, …'. Raises ValueError."""
    t = (text or "").strip()
    if not t or t.lower() in ("any", "*"):
        return ""
    if t.lower() == HOME:
        return HOME
    out = []
    for part in t.replace("\n", ",").replace(" ", ",").split(","):
        if part.strip():
            n = ipaddress.ip_network(part.strip(), strict=False)
            out.append(str(n.network_address) if n.num_addresses == 1 else str(n))
    if not out:
        return ""
    return ", ".join(dict.fromkeys(out))


def allowed_from(allowed: str, addr: Optional[str]) -> bool:
    if not allowed:
        return True
    try:
        ip = ipaddress.ip_address((addr or "").strip("[]"))
        if ip.version == 6 and ip.ipv4_mapped:
            ip = ip.ipv4_mapped
    except ValueError:
        return False
    if allowed == HOME:
        nets = home_networks()
    else:
        try:
            nets = [ipaddress.ip_network(p.strip(), strict=False) for p in allowed.split(",") if p.strip()]
        except ValueError:
            return False
    return any(ip.version == n.version and ip in n for n in nets)


def default_allowed() -> str:
    from . import proxies
    return HOME if proxies.any_listed() else ""


# ── Keys ──────────────────────────────────────────────────────────────────────

def _row(r) -> dict:
    d = dict(r)
    d.pop("key_hash", None)
    d["enabled"] = bool(d["enabled"])
    d["refused_via_proxy"] = bool(d.get("refused_via_proxy"))
    exp = d.get("expires_at")
    d["expired"] = bool(exp and exp < _now())
    since = d.get("last_used") or d.get("created_at")
    old = (datetime.now(timezone.utc) - timedelta(days=STALE_DAYS)).isoformat(timespec="seconds")
    d["stale"] = bool(since and since < old)
    return d


def list_keys() -> list:
    with get_conn() as conn:
        return [_row(r) for r in conn.execute("SELECT * FROM api_keys ORDER BY id")]


def create(name: str, allowed: str, expires_days: Optional[int]) -> tuple[str, dict]:
    key = PREFIX + secrets.token_urlsafe(32)
    exp = None
    if expires_days:
        exp = (datetime.now(timezone.utc) + timedelta(days=int(expires_days))).isoformat(timespec="seconds")
    with get_conn() as conn:
        cur = conn.execute(
            "INSERT INTO api_keys (name, key_hash, hint, allowed_ip, expires_at, created_at) VALUES (?,?,?,?,?,?)",
            (name.strip() or "API key", hash_key(key), key[:8] + "…" + key[-4:], allowed, exp, _now()))
        conn.commit()
        row = conn.execute("SELECT * FROM api_keys WHERE id=?", (cur.lastrowid,)).fetchone()
    return key, _row(row)


def set_allowed(key_id: int, allowed: str) -> bool:
    with get_conn() as conn:
        n = conn.execute("UPDATE api_keys SET allowed_ip=?, refused_count=0, last_refused_from=NULL, "
                         "last_refused_at=NULL, refused_via_proxy=0, refused_alerted=0 WHERE id=?",
                         (allowed, key_id)).rowcount
        conn.commit()
    _refused_pending.pop(key_id, None)
    _streak.pop(key_id, None)
    return n > 0


def revoke(key_id: int) -> bool:
    with get_conn() as conn:
        n = conn.execute("DELETE FROM api_keys WHERE id=?", (key_id,)).rowcount
        conn.commit()
    _last_write.pop((key_id, "used"), None); _last_write.pop((key_id, "refused"), None)
    _refused_pending.pop(key_id, None)
    _streak.pop(key_id, None)
    return n > 0


def set_enabled(key_id: int, on: bool) -> bool:
    with get_conn() as conn:
        n = conn.execute("UPDATE api_keys SET enabled=? WHERE id=?", (1 if on else 0, key_id)).rowcount
        conn.commit()
    return n > 0


def _due(key_id: int, kind: str) -> bool:
    mono = time.monotonic()
    if mono - _last_write.get((key_id, kind), -1e9) >= _WRITE_EVERY:
        _last_write[(key_id, kind)] = mono
        return True
    return False


def check(key: str, client: Optional[str], via_unlisted_proxy: bool = False) -> tuple[Optional[dict], str]:
    """(row, "") if the key may be used from this address now; else (None, "invalid")
    for an unknown/off/expired key, or (None, "place") for a valid key from a place
    its "Only from" doesn't allow."""
    if not key.startswith(PREFIX) or len(key) > 200:
        return None, "invalid"
    with get_conn() as conn:
        r = conn.execute("SELECT * FROM api_keys WHERE key_hash=?", (hash_key(key),)).fetchone()
        if not r or not r["enabled"] or (r["expires_at"] and r["expires_at"] < _now()):
            return None, "invalid"
        if not allowed_from(r["allowed_ip"], client):
            _refused_pending[r["id"]] = _refused_pending.get(r["id"], 0) + 1
            _streak[r["id"]] = _streak.get(r["id"], 0) + 1
            if _streak[r["id"]] >= REFUSED_ALERT_AFTER and not r["refused_alerted"]:
                conn.execute("UPDATE api_keys SET refused_alerted=1 WHERE id=?", (r["id"],))
                conn.commit()
                _alert_refused(r["name"], _streak[r["id"]], client, via_unlisted_proxy)
            if _due(r["id"], "refused"):
                conn.execute("UPDATE api_keys SET last_refused_from=?, last_refused_at=?, refused_via_proxy=?, "
                             "refused_count=refused_count+? WHERE id=?",
                             (client, _now(), 1 if via_unlisted_proxy else 0, _refused_pending.pop(r["id"]), r["id"]))
                conn.commit()
            return None, "place"
        if _streak.pop(r["id"], 0) or r["refused_alerted"]:     # it works again: the next break alerts again
            conn.execute("UPDATE api_keys SET refused_alerted=0 WHERE id=?", (r["id"],))
            conn.commit()
        if _due(r["id"], "used"):
            conn.execute("UPDATE api_keys SET last_used=?, last_used_from=? WHERE id=?", (_now(), client, r["id"]))
            conn.commit()
    return dict(r), ""


def _alert_refused(name: str, n: int, client: Optional[str], via_proxy: bool) -> None:
    """S-39: one alert when a valid key keeps being refused (its app stopped getting data).
    Sent in the background (never holds up the request); follows quiet hours."""
    import threading
    from .config import get_change_alerts_config, local_now
    a = get_change_alerts_config()
    if not a.get("enabled") or not a.get("api_key_refused", True):
        return
    title = f'API key "{name}" is being refused'
    msg = (f'Refused {n} times in a row from {client or "?"}. That address isn\'t in the key\'s "Only from", '
           "so the app using it isn't getting data. See Settings → Login & Security → API keys.")
    if via_proxy:
        msg += " This looks like a reverse proxy (e.g. Nginx Proxy Manager): add it under Reverse proxies."

    def send():
        from . import notify, monitor
        try:
            if not notify.is_on():
                return
            line = f"🔑 {title}"
            if monitor.in_quiet_window(local_now().time()):
                monitor.queue_alert(line, "quiet")
            elif notify.deliver(title=title, message=msg, tags=["key"]) == "failed":
                monitor.queue_alert(line, "failed")
        except Exception as e:
            from . import problems
            problems.note("app", "app", "The refused-API-key alert couldn't be prepared", str(e))
    threading.Thread(target=send, daemon=True).start()


def warn_expiring(send) -> int:
    """Once per key, WARN_DAYS before it expires: send(title, message) -> ok. Returns how many went out."""
    soon = (datetime.now(timezone.utc) + timedelta(days=WARN_DAYS)).isoformat(timespec="seconds")
    n = 0
    with get_conn() as conn:
        rows = conn.execute("""SELECT id, name, expires_at FROM api_keys WHERE enabled=1 AND expiry_warned=0
                               AND expires_at IS NOT NULL AND expires_at > ? AND expires_at <= ?""",
                            (_now(), soon)).fetchall()
        for r in rows:
            when = r["expires_at"][:10]
            if send(f"API key \"{r['name']}\" expires on {when}",
                    f"The app using the Boltarr API key \"{r['name']}\" will stop getting data on {when}. "
                    "Make a new key in Settings → Login & Security → API keys and give it to the app."):
                conn.execute("UPDATE api_keys SET expiry_warned=1 WHERE id=?", (r["id"],))
                n += 1
        conn.commit()
    return n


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
    _refused_pending.clear()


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
    from . import macs
    extra = macs.other_macs(conn, ids)          # S-38: every other MAC the device answers with
    return [{"ip": r["ip"], "name": r["name"], "mac": r["mac"], "vendor": r["vendor"],
             "os": r["os_guess"], "device_type": r["device_type"],
             "online": None if r["online"] is None else bool(r["online"]),
             "first_seen": r["first_seen"], "last_seen": r["last_seen"],
             "other_ips": aliases.get(r["id"], []), "other_macs": [m["mac"] for m in extra.get(r["id"], [])],
             "ports": ports.get(r["id"], [])} for r in rows]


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
