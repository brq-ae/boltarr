"""Which names Boltarr opens at (S-37, v0.35.0): the defence against DNS rebinding.

A web page someone on your network visits can point its own name at Boltarr's
address and then talk to Boltarr through the browser as if it were Boltarr's own
page. Only checking the name in the request (the Host header) stops that.
Decided with the owner 2026-12-04 (planner S-37 + plan S-37-debate):

- Always fine: an IP address, localhost, a plain name without dots (`nas`), home
  endings (.local .lan .home .internal .localdomain .home.arpa), requests arriving
  from this machine itself (a tunnel / proxy on the box), from a listed reverse
  proxy, with an API key, and /api/version (health checks).
- Any other name must be on the allowed list (DB). Names get there only by YOU:
  Settings → Login & Security → Addresses (Allow a recently refused name, or type
  one). Those calls are themselves behind this check, so a bad page can't allow
  itself. Never learned from a login (a bad page can show the real login page).
  Names that logins from BEFORE the upgrade were using are trusted once.
- With no password set (login off, or a fresh install waiting for one): unknown
  names are refused (a page for browsers, 421 for /api). With login on, the
  browser sends no cookie to a stranger's name, so only the login and setup calls
  are checked.
- Upgrade grace (one release): a request from a Docker network on this machine
  (e.g. Nginx Proxy Manager in Docker) isn't refused yet; Boltarr suggests listing
  it as a reverse proxy.
- BOLTARR_ALLOWED_HOSTS=* turns the check off (the way back in if ever needed).
"""
import ipaddress
import os
import threading
import time
from datetime import datetime, timedelta, timezone
from typing import Optional

from .database import get_conn

SAFE_ENDINGS = (".local", ".lan", ".home", ".internal", ".localdomain", ".home.arpa")
GRACE_DAYS = 30
REFUSED_MAX = 30
OPEN_ALWAYS = ("/api/version",)

_lock = threading.Lock()
_allowed: Optional[set] = None
_bridges: tuple = (0.0, [])


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def off_by_env() -> bool:
    return os.environ.get("BOLTARR_ALLOWED_HOSTS", "").strip() == "*"


def host_name(request) -> str:
    """The name the browser used, lower-case, without the port."""
    h = (request.headers.get("host") or "").strip().lower()
    if h.startswith("["):                       # [ipv6]:port
        return h[1:h.index("]")] if "]" in h else h
    if h.count(":") == 1:
        h = h.split(":")[0]
    return h.rstrip(".")


def is_safe_name(name: str) -> bool:
    if not name:
        return True                             # no Host (HTTP/1.0 tools): nothing a browser would send
    try:
        ipaddress.ip_address(name)
        return True
    except ValueError:
        pass
    return name == "localhost" or "." not in name or name.endswith(SAFE_ENDINGS)


def normalise(name: str) -> str:
    n = (name or "").strip().lower().rstrip(".")
    for p in ("http://", "https://"):
        if n.startswith(p):
            n = n[len(p):]
    n = n.split("/")[0]
    if n.count(":") == 1:
        n = n.split(":")[0]
    if not n or len(n) > 253 or not all(c.isalnum() or c in ".-_" for c in n):
        raise ValueError("not a name")
    return n


# ── The allowed list (DB) ─────────────────────────────────────────────────────

def invalidate() -> None:
    global _allowed
    with _lock:
        _allowed = None


def allowed() -> set:
    global _allowed
    with _lock:
        if _allowed is None:
            try:
                with get_conn() as conn:
                    _allowed = {r["name"] for r in conn.execute("SELECT name FROM allowed_hosts")}
            except Exception:
                _allowed = set()
        return _allowed


def allow(name: str, source: str = "you") -> str:
    n = normalise(name)
    with get_conn() as conn:
        conn.execute("INSERT OR IGNORE INTO allowed_hosts (name, added_at, source) VALUES (?,?,?)", (n, _now(), source))
        conn.execute("DELETE FROM refused_hosts WHERE name=?", (n,))
        conn.commit()
    invalidate()
    return n


def dismiss(name: str) -> bool:
    """Hide a refused name (it stays refused). If it's refused again it shows again,
    with its running count, marked as having come back."""
    with get_conn() as conn:
        n = conn.execute("UPDATE refused_hosts SET dismissed=1 WHERE name=?", (name,)).rowcount
        conn.commit()
    return n > 0


def remove(name: str) -> bool:
    with get_conn() as conn:
        n = conn.execute("DELETE FROM allowed_hosts WHERE name=?", (name,)).rowcount
        conn.commit()
    invalidate()
    return n > 0


def listing() -> dict:
    with get_conn() as conn:
        a = [dict(r) for r in conn.execute("SELECT name, added_at, source FROM allowed_hosts ORDER BY name")]
        r = [dict(x) for x in conn.execute("SELECT name, peer, first_seen, last_seen, count, grace, came_back "
                                           "FROM refused_hosts WHERE dismissed=0 ORDER BY last_seen DESC")]
    for x in r:
        x["grace"] = bool(x["grace"])
        x["came_back"] = bool(x["came_back"])
        x["bridge"] = _in_bridge(x["peer"])
    return {"allowed": a, "refused": r, "off_by_env": off_by_env(), "grace_until": grace_until()}


def _record_refused(name: str, peer: str, grace: bool) -> None:
    try:
        with get_conn() as conn:
            conn.execute("""INSERT INTO refused_hosts (name, peer, first_seen, last_seen, count, grace) VALUES (?,?,?,?,1,?)
                            ON CONFLICT(name) DO UPDATE SET peer=excluded.peer, last_seen=excluded.last_seen,
                            count=count+1, grace=excluded.grace,
                            came_back=CASE WHEN dismissed=1 THEN 1 ELSE came_back END, dismissed=0""",
                         (name[:253], peer, _now(), _now(), 1 if grace else 0))
            conn.execute(f"""DELETE FROM refused_hosts WHERE name NOT IN
                             (SELECT name FROM refused_hosts ORDER BY last_seen DESC LIMIT {REFUSED_MAX})""")
            conn.commit()
    except Exception:
        pass


# ── Upgrade grace: Docker networks on this machine ────────────────────────────

def grace_until() -> Optional[str]:
    try:
        with get_conn() as conn:
            r = conn.execute("SELECT v FROM app_meta WHERE k='host_check_grace_until'").fetchone()
        return r["v"] if r else None
    except Exception:
        return None


def start_grace() -> None:
    """At the first start with the check: one release (≈30 days) of grace for Docker networks."""
    with get_conn() as conn:
        conn.execute("INSERT OR IGNORE INTO app_meta (k, v) VALUES ('host_check_grace_until', ?)",
                     ((datetime.now(timezone.utc) + timedelta(days=GRACE_DAYS)).isoformat(timespec="seconds"),))
        conn.execute("INSERT OR IGNORE INTO app_meta (k, v) VALUES ('host_check_since', ?)", (_now(),))
        conn.commit()


def _in_grace() -> bool:
    g = grace_until()
    return bool(g and g > _now())


def _bridge_nets() -> list:
    """Docker networks on this machine (docker0, br-…), from the routing table."""
    global _bridges
    if time.monotonic() - _bridges[0] < 300:
        return _bridges[1]
    nets = []
    try:
        for line in open("/proc/net/route").read().splitlines()[1:]:
            f = line.split()
            if len(f) < 8 or not (f[0].startswith("docker") or f[0].startswith("br-")):
                continue
            dest = ipaddress.IPv4Address(int(f[1], 16).to_bytes(4, "little"))
            mask = ipaddress.IPv4Address(int(f[7], 16).to_bytes(4, "little"))
            net = ipaddress.ip_network(f"{dest}/{mask}", strict=False)
            if net.prefixlen > 0:
                nets.append(net)
    except Exception:
        pass
    _bridges = (time.monotonic(), nets)
    return nets


def _in_bridge(peer: Optional[str]) -> bool:
    try:
        ip = ipaddress.ip_address(peer or "")
    except ValueError:
        return False
    return any(ip.version == n.version and ip in n for n in _bridge_nets())


def _loopback(peer: Optional[str]) -> bool:
    try:
        return ipaddress.ip_address(peer or "").is_loopback
    except ValueError:
        return False


# ── The check ────────────────────────────────────────────────────────────────

def _issued_before_check(a: dict, request) -> bool:
    """A login cookie issued before this version started checking names (so not a phished one)."""
    from . import auth
    import base64, json
    tok = request.cookies.get(auth.COOKIE)
    if not auth.read_session(a, tok):
        return False
    try:
        payload = tok.rsplit(".", 1)[0]
        data = json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)))
        first = data.get("org") or data.get("iat") or data["exp"] - 30 * 86400      # S-42: renewals keep "org"
        issued = datetime.fromtimestamp(first, tz=timezone.utc)
        with get_conn() as conn:
            since = conn.execute("SELECT v FROM app_meta WHERE k='host_check_since'").fetchone()
        return bool(since) and issued.isoformat(timespec="seconds") < since["v"]
    except Exception:
        return False


def verdict(request, password_set: bool, a: dict) -> str:
    """'ok', 'grace' (allowed for now, Boltarr suggests listing the proxy) or 'refuse'."""
    if off_by_env() or request.url.path in OPEN_ALWAYS:
        return "ok"
    name = host_name(request)
    if is_safe_name(name) or name in allowed():
        return "ok"
    peer = request.client.host if request.client else ""
    from . import proxies
    if _loopback(peer) or proxies.is_listed(peer):
        return "ok"
    auth_h = request.headers.get("authorization", "")
    if auth_h[:7].lower() == "bearer " and auth_h[7:].strip().startswith("blt_"):
        return "ok"                              # an API key: a page can't know it (the key path checks it)
    if password_set and request.url.path not in ("/api/auth/login", "/api/auth/setup"):
        return "ok"                              # no cookie reaches a stranger's name: login protects the rest
    grace = _in_bridge(peer) and _in_grace()
    _record_refused(name, peer, grace)
    return "grace" if grace else "refuse"


def learn_existing_session(request, a: dict) -> None:
    """With login on: a name used by a login from before the upgrade is trusted once."""
    try:
        name = host_name(request)
        if name and not is_safe_name(name) and name not in allowed() and _issued_before_check(a, request):
            allow(name, "login before the upgrade")
    except Exception:
        pass


REFUSED_HTML = """<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Boltarr didn't open here</title>
<style>body{{font-family:system-ui,sans-serif;background:#0b0f17;color:#e6e9ef;max-width:620px;margin:10vh auto;padding:0 16px;line-height:1.55}}
h1{{font-size:20px}} code{{background:#1a2030;padding:1px 5px;border-radius:4px}} .muted{{color:#9aa3b2;font-size:14px}}</style></head>
<body><main><h1>Boltarr didn't open at <code>{host}</code></h1>
<p>Boltarr only opens at addresses you've allowed. This stops other websites from reaching it through your browser.</p>
<p><strong>To use this address:</strong> open Boltarr by its IP address (for example <code>http://192.168.1.20:12100</code>),
then go to <strong>Settings → Login &amp; Security → Addresses</strong> and allow <code>{host}</code>.</p>
<p>Using Nginx Proxy Manager, Traefik or a tunnel? Add it under <strong>Reverse proxies</strong> instead.</p>
<p class="muted">Going to Boltarr by its IP address always works.</p></main></body></html>"""
