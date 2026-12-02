"""Reverse proxies (S-26 follow-up, v0.33.0): who is really calling.

Decided with the owner 2026-12-02 (planner plan S-26-proxy-debate):
- ONE list in the DB (`trusted_proxies`). A request whose connection comes FROM a
  listed proxy has its X-Forwarded-For read, right to left, skipping listed
  proxies: the first address that isn't a listed proxy is the real caller.
  From anywhere else X-Forwarded-For is ignored (never refused, unlike Home
  Assistant's 400), so a device can't fake its address by writing the header.
- Each entry may ALSO be trusted to say who is logged in (`may_set_user`, off by
  default) — the login-service header (Authelia/Authentik Remote-User). That
  check always uses the CONNECTION address (`peer`), never the forwarded one.
- uvicorn's own proxy-header handling is off (--no-proxy-headers), so this is
  the only place a forwarded address is ever believed.
- The old config.yaml list (auth.trusted_proxies, used only for the login
  header) moves in once, with may_set_user on (`migrate_from_config`).
"""
import ipaddress
import threading
from typing import Optional

from .database import get_conn

_lock = threading.Lock()
_cache: Optional[list] = None          # [(ip_network, may_set_user, id)]


def invalidate() -> None:
    global _cache
    with _lock:
        _cache = None


def _entries() -> list:
    global _cache
    with _lock:
        if _cache is None:
            out = []
            try:
                with get_conn() as conn:
                    for r in conn.execute("SELECT id, network, may_set_user FROM trusted_proxies ORDER BY id"):
                        try:
                            out.append((ipaddress.ip_network(r["network"], strict=False), bool(r["may_set_user"]), r["id"]))
                        except ValueError:
                            pass
            except Exception:
                pass
            _cache = out
        return _cache


def _ip(text: Optional[str]):
    try:
        ip = ipaddress.ip_address((text or "").strip().strip("[]"))
        return ip.ipv4_mapped or ip if ip.version == 6 else ip
    except ValueError:
        return None


def _listed(ip, user_only: bool = False) -> bool:
    return ip is not None and any(ip in n for n, may, _ in _entries() if may or not user_only)


def is_listed(addr: Optional[str]) -> bool:
    return _listed(_ip(addr))


def may_set_user(peer: Optional[str]) -> bool:
    """May this connection address tell Boltarr who is logged in?"""
    return _listed(_ip(peer), user_only=True)


def any_listed() -> bool:
    return bool(_entries())


def client_ip(request) -> tuple[str, str]:
    """(peer, client): the connection address, and the real caller's address."""
    peer = request.client.host if request.client and request.client.host else ""
    p = _ip(peer)
    if not _listed(p):
        return peer, peer
    hops = [h.strip() for h in request.headers.get("x-forwarded-for", "").split(",") if h.strip()]
    for h in reversed(hops):
        ip = _ip(h)
        if ip is None:
            break                                  # a garbled entry: stop, trust nothing further left
        if not _listed(ip):
            return peer, str(ip)
    return peer, peer                              # no usable header: the proxy itself is the caller


def forwarded_signal(request) -> bool:
    """Did this request come through something proxy-like (whether or not it's listed)?"""
    h = request.headers
    return bool(h.get("x-forwarded-for") or h.get("forwarded") or h.get("cf-connecting-ip") or h.get("x-real-ip"))


# ── The list ──────────────────────────────────────────────────────────────────

def check_network(text: str) -> str:
    """'192.168.1.5' or '172.18.0.0/16' → normalised. Raises ValueError."""
    n = ipaddress.ip_network((text or "").strip(), strict=False)
    return str(n.network_address) if n.num_addresses == 1 else str(n)


def is_wide(network: str) -> bool:
    return ipaddress.ip_network(network, strict=False).num_addresses > 1


def list_all() -> list:
    with get_conn() as conn:
        rows = conn.execute("SELECT id, network, may_set_user, created_at FROM trusted_proxies ORDER BY id").fetchall()
    return [{"id": r["id"], "network": r["network"], "may_set_user": bool(r["may_set_user"]),
             "created_at": r["created_at"], "wide": is_wide(r["network"])} for r in rows]


def add(network: str, may_user: bool = False) -> dict:
    net = check_network(network)
    with get_conn() as conn:
        conn.execute("INSERT INTO trusted_proxies (network, may_set_user, created_at) VALUES (?, ?, datetime('now')) "
                     "ON CONFLICT(network) DO NOTHING", (net, 1 if may_user else 0))
        conn.commit()
        r = conn.execute("SELECT id FROM trusted_proxies WHERE network=?", (net,)).fetchone()
    invalidate()
    return next(x for x in list_all() if x["id"] == r["id"])


def set_may_user(pid: int, on: bool) -> bool:
    with get_conn() as conn:
        n = conn.execute("UPDATE trusted_proxies SET may_set_user=? WHERE id=?", (1 if on else 0, pid)).rowcount
        conn.commit()
    invalidate()
    return n > 0


def remove(pid: int) -> bool:
    with get_conn() as conn:
        n = conn.execute("DELETE FROM trusted_proxies WHERE id=?", (pid,)).rowcount
        conn.commit()
    invalidate()
    return n > 0


def user_networks() -> list:
    return [x["network"] for x in list_all() if x["may_set_user"]]


def set_user_networks(text: str) -> None:
    """The login service's addresses (old API shape: a comma list): these entries get
    may_set_user, every other entry loses it. Raises ValueError on a bad entry."""
    wanted = [check_network(p) for p in (text or "").replace("\n", ",").split(",") if p.strip()]
    with get_conn() as conn:
        conn.execute("UPDATE trusted_proxies SET may_set_user=0")
        for net in wanted:
            conn.execute("INSERT INTO trusted_proxies (network, may_set_user, created_at) VALUES (?, 1, datetime('now')) "
                         "ON CONFLICT(network) DO UPDATE SET may_set_user=1", (net,))
        conn.commit()
    invalidate()


def migrate_from_config() -> None:
    """Once per database: the old login-service list (config.yaml) becomes entries
    that may say who is logged in. Also run after a restore (an older backup)."""
    from .config import get_config, save_config
    try:
        with get_conn() as conn:
            done = conn.execute("SELECT v FROM app_meta WHERE k='proxies_from_config'").fetchone()
            if done:
                return
            cfg = get_config()
            text = (cfg.get("auth") or {}).get("trusted_proxies") or ""
            for part in text.replace("\n", ",").split(","):
                try:
                    net = check_network(part)
                except ValueError:
                    continue
                conn.execute("INSERT INTO trusted_proxies (network, may_set_user, created_at) VALUES (?, 1, datetime('now')) "
                             "ON CONFLICT(network) DO UPDATE SET may_set_user=1", (net,))
            conn.execute("INSERT OR REPLACE INTO app_meta (k, v) VALUES ('proxies_from_config', '1')")
            conn.commit()
        if text:
            cfg["auth"]["trusted_proxies"] = ""
            save_config(cfg)
    finally:
        invalidate()
