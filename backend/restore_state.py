"""What a restore keeps from today (S-37, v0.35.0).

Rule (owner + debate, 2026-12-04): credentials and access come from TODAY; facts about
the network come from the backup. Like API keys (api_keys.snapshot / put_back):

- Login (config.yaml `auth`: password, login service, session secret, …) and the
  Reverse proxies list: today's, when today has a password. When today has none
  (a new machine, a dead SD card), the backup's login comes back only if you type
  its login password ("with"), with a NEW session secret; otherwise login waits
  for a new password (setup pending).
- SSH keys + who gets them (+ the mark on lines Boltarr wrote on devices): today's,
  when today has keys; otherwise the backup's. Install history and keys found on
  devices come from the backup (they're facts about the devices).
- Addresses Boltarr opens at: today's and the backup's together.
"""
import copy
import secrets

from . import auth
from .config import get_config, save_config


def snapshot(conn) -> dict:
    cfg = get_config()
    a = copy.deepcopy(cfg.get("auth") or {})
    rows = lambda q: [dict(r) for r in conn.execute(q)]
    try:
        tag = conn.execute("SELECT v FROM app_meta WHERE k='ssh_tag'").fetchone()
    except Exception:
        tag = None
    return {"auth": a, "password": bool(a.get("enabled") and a.get("password_hash")),
            "proxies": _safe(rows, "SELECT * FROM trusted_proxies"),
            "ssh_keys": _safe(rows, "SELECT * FROM ssh_keys"),
            "ssh_access": _safe(rows, "SELECT * FROM ssh_access"),
            "ssh_tag": tag["v"] if tag else None,
            "allowed_hosts": _safe(rows, "SELECT * FROM allowed_hosts"),
            "problems": _safe(rows, "SELECT * FROM problems")}       # Bundle 2: they describe this install


def _safe(rows, q):
    try:
        return rows(q)
    except Exception:            # an install from before the table existed
        return []


def _put(conn, table: str, items: list) -> None:
    conn.execute(f"DELETE FROM {table}")
    if items:
        cols = list(items[0].keys())
        conn.executemany(f"INSERT INTO {table} ({','.join(cols)}) VALUES ({','.join('?' * len(cols))})",
                         [tuple(i[c] for c in cols) for i in items])


def put_back(conn, kept: dict, login: str = "without", login_password: str = "") -> dict:
    """After the swap (and init_db). Returns {"logged_in": auth-section or None, "login": what happened}."""
    cfg = get_config()
    b = cfg.setdefault("auth", {})
    out = {"logged_in": None, "login": "none"}
    if kept["password"]:
        cfg["auth"] = kept["auth"]                       # your login stays exactly as it is
        _put(conn, "trusted_proxies", kept["proxies"])
        out["login"] = "kept"
    elif b.get("enabled") and b.get("password_hash"):
        if login == "with" and auth.verify_password(login_password or "", b["password_hash"]):
            b["secret"] = secrets.token_hex(32)          # old cookies from that time don't come back
            b["setup_pending"] = False
            out = {"logged_in": b, "login": "backup"}
        else:
            b.update({"enabled": False, "password_hash": "", "setup_pending": True, "trust_proxy": False,
                      "secret": secrets.token_hex(32)})
            out["login"] = "setup"
    save_config(cfg)
    if kept["ssh_keys"]:                                 # SSH keys and who gets them: today's
        conn.execute("DELETE FROM ssh_access")
        _put(conn, "ssh_keys", kept["ssh_keys"])
        _put(conn, "ssh_access", kept["ssh_access"])
        if kept["ssh_tag"]:
            conn.execute("INSERT OR REPLACE INTO app_meta (k, v) VALUES ('ssh_tag', ?)", (kept["ssh_tag"],))
    try:                                                 # problems: today's, never the backup's
        _put(conn, "problems", kept.get("problems") or [])
    except Exception:
        pass
    for h in kept["allowed_hosts"]:                      # names: today's + the backup's
        conn.execute("INSERT OR IGNORE INTO allowed_hosts (name, added_at, source) VALUES (?,?,?)",
                     (h["name"], h.get("added_at"), h.get("source")))
    conn.commit()
    from . import proxies, hostcheck, problems
    proxies.invalidate()
    hostcheck.invalidate()
    problems.invalidate()
    return out


def check_summary(conn, cfg_backup: dict, backup_ssh_names: list) -> dict:
    """For the restore check: what happens to the login and the SSH keys."""
    today = snapshot(conn)
    b = (cfg_backup or {}).get("auth") or {}
    if today["password"]:
        login = {"mode": "kept"}
    elif b.get("enabled") and b.get("password_hash"):
        login = {"mode": "backup_has_login", "username": b.get("username") or "admin"}
    else:
        login = {"mode": "none"}
    ssh = {"today": len(today["ssh_keys"]), "backup": len(backup_ssh_names),
           "from_backup": [] if today["ssh_keys"] else list(backup_ssh_names)}
    return {"login": login, "ssh": ssh}
