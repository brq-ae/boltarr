"""Problems: what Boltarr tried to do for you and couldn't (S-30, Bundle 2, v0.37.0).

Decided with the owner 2026-12-13 (planner plan Bundle2-debate):
- One `problems` table (the csp_reports pattern). A problem = something Boltarr couldn't
  do: send an alert, push the status page, sweep a subnet, run a scan, ask the AI, load
  part of a page, restore… Network facts (a device or service going down) are NOT
  problems — they're Changes.
- Repeats of the same thing (same `key` while open) raise `count` and `last_seen`
  (written at most once a minute per key during a long outage), never a new row.
- A problem closes itself when the same thing next works (`resolve`) — "✓ worked
  again"; one-offs that can't recover (an AI error, a page that didn't load) close after
  24 h without a repeat; anything can be dismissed. The count everyone sees = OPEN ones.
- Everything written is scrubbed of secrets first (`scrub`): the real tokens/keys from
  the settings and common patterns (bot tokens, Bearer …, user:pass@, token=/key=).
- Round 2 (owner tested 2026-12-13): every kind has a way to close — `resolve` when it
  works again (closed_how "fixed"), one-offs after a quiet day and anything after 7 quiet
  days ("quiet"), rows whose channel/subnet/schedule is gone ("gone"), Hide ("dismissed").
  Closing happens in `tick()` (monitor loop, under the lock) — reads never write.
  Each row carries `go` (a place name + numeric id, worked out at read time); the browser
  maps it to a screen through its own fixed list. Browser-posted rows don't count.
- Kept 30 days after it was last seen, at most 500 rows. Not part of backups' meaning:
  they describe this install.
- `note()` still prints the line to the docker log, as before.
"""
import json
import re
import threading
import time
from datetime import datetime, timedelta, timezone
from typing import Optional

from .database import get_conn

KEEP_DAYS = 30
MAX_ROWS = 500
ONE_OFF_HOURS = 24
_WRITE_EVERY = 60
# kinds that can't tell us they work again: they close after ONE_OFF_HOURS without a repeat
ONE_OFF = {"ai", "page", "restore", "backup", "ssh", "digest", "browser", "app", "prune", "planned", "keys", "save"}
QUIET_DAYS = 7          # anything not seen for a week closes as "quiet"
PAGES = {"topology", "hierarchy", "services", "hosts", "subnets", "activity", "scans", "sshkeys", "settings", "search"}

_lock = threading.Lock()
_open: Optional[dict] = None          # key -> id of the open row (so a success costs a dict lookup)
_last_write: dict = {}                # key -> monotonic time of the last DB write
_pending: dict = {}                   # key -> repeats not written yet


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


# ── Secrets out ───────────────────────────────────────────────────────────────

_PATTERNS = [
    (re.compile(r"bot\d+:[A-Za-z0-9_-]+"), "bot<token>"),
    (re.compile(r"(?i)\bbearer\s+[A-Za-z0-9._~+/=-]{6,}"), "Bearer <token>"),
    (re.compile(r"(?i)(https?://)[^/\s:@]+:[^/\s@]+@"), r"\1<user>:<password>@"),
    (re.compile(r"(?i)\b(token|key|api_key|apikey|password|passwd|secret)=([^&\s]+)"), r"\1=<hidden>"),
    (re.compile(r"\bblt_[A-Za-z0-9_-]{10,}"), "blt_<key>"),
]


def scrub(text) -> str:
    s = str(text or "")
    try:
        from .config import get_config
        c = get_config()
        secrets_ = [(c.get("llm") or {}).get("api_key"), (c.get("notifications") or {}).get("token"),
                    (c.get("telegram") or {}).get("token"), (c.get("statuspage") or {}).get("token"),
                    (c.get("notifications") or {}).get("topic"),          # on ntfy.sh the topic IS the password
                    (c.get("auth") or {}).get("secret")]
        for sec in secrets_:
            if sec and len(str(sec)) >= 6:
                s = s.replace(str(sec), "<hidden>")
    except Exception:
        pass
    for rx, rep in _PATTERNS:
        s = rx.sub(rep, s)
    return s


# ── Writing ───────────────────────────────────────────────────────────────────

def _load_open(conn) -> dict:
    global _open
    if _open is None:
        try:
            _open = {r["key"]: r["id"] for r in conn.execute(
                "SELECT id, key FROM problems WHERE resolved_at IS NULL AND dismissed_at IS NULL")}
        except Exception:
            _open = {}
    return _open


def invalidate() -> None:
    global _open
    with _lock:
        _open = None
        _pending.clear()
        _last_write.clear()


def _clean_ref(ref) -> Optional[str]:
    """Only numbers and a known page name are kept — never free text, never a URL."""
    if not isinstance(ref, dict):
        return None
    out = {}
    for k in ("run_id", "subnet_id", "schedule_id", "service_id"):
        v = ref.get(k)
        if isinstance(v, int) and not isinstance(v, bool) and v > 0:
            out[k] = v
    if ref.get("page") in PAGES:
        out["page"] = ref["page"]
    return json.dumps(out) if out else None


def note(source: str, kind: str, title: str, detail: str = "", key: Optional[str] = None,
         big: bool = False, context: Optional[list] = None, log: bool = True, ref: Optional[dict] = None) -> None:
    """Record that Boltarr couldn't do something. `key` groups repeats (default: source+kind+title)."""
    title, detail = scrub(title)[:200], scrub(detail)[:500]
    if log:
        print(f"[{source}] {title}{(': ' + detail) if detail else ''}")
    key = (key or f"{source}:{kind}:{title}")[:300]
    ctx = json.dumps([scrub(c)[:200] for c in (context or [])][-10:]) if context else None
    refj = _clean_ref(ref)
    now = _now()
    try:
        with _lock, get_conn() as conn:
            opened = _load_open(conn)
            pid = opened.get(key)
            if pid:
                _pending[key] = _pending.get(key, 0) + 1
                mono = time.monotonic()
                if mono - _last_write.get(key, -1e9) < _WRITE_EVERY:
                    return
                _last_write[key] = mono
                conn.execute("UPDATE problems SET count=count+?, last_seen=?, detail=?, "
                             "context=COALESCE(?, context), ref=COALESCE(?, ref) WHERE id=?",
                             (_pending.pop(key), now, detail, ctx, refj, pid))
            else:
                cur = conn.execute(
                    "INSERT INTO problems (key, source, kind, title, detail, big, count, first_seen, last_seen, "
                    "context, version, ref) VALUES (?,?,?,?,?,?,1,?,?,?,?,?)",
                    (key, source, kind, title, detail, 1 if big else 0, now, now, ctx, _version(), refj))
                opened[key] = cur.lastrowid
                _last_write[key] = time.monotonic()
            conn.commit()
    except Exception as e:                 # never let recording a problem break the caller
        print(f"[problems] couldn't record: {e}")


def _version() -> str:
    try:
        from pathlib import Path
        return (Path(__file__).resolve().parent.parent / "VERSION").read_text().strip()
    except Exception:
        return ""


def _close(conn, keys: list, how: str) -> None:
    """Close open rows, writing any repeats still held back by the once-a-minute throttle."""
    now = _now()
    for k in keys:
        pid = _open.pop(k, None) if _open is not None else None
        if pid is None:
            continue
        extra = _pending.pop(k, 0)
        _last_write.pop(k, None)
        conn.execute("UPDATE problems SET resolved_at=?, closed_how=?, count=count+? WHERE id=?",
                     (now if how != "quiet" else None, how, extra, pid))
        if how == "quiet":
            conn.execute("UPDATE problems SET resolved_at=last_seen WHERE id=?", (pid,))


def resolve(source: str, kind: Optional[str] = None, key: Optional[str] = None) -> int:
    """The same thing worked again: close its open row(s). Costs a dict lookup when nothing is open."""
    prefix = key or (f"{source}:{kind}:" if kind else f"{source}:")

    def match(k):
        return k == key if key else k.startswith(prefix)
    with _lock:
        if _open is not None and not any(match(k) for k in _open):
            return 0
        try:
            with get_conn() as conn:
                hits = [k for k in _load_open(conn) if match(k)]
                if hits:
                    _close(conn, hits, "fixed")
                    conn.commit()
                return len(hits)
        except Exception:
            return 0


def dismiss(pid: int) -> bool:
    """Alert-sending problems can't be hidden (owner 2026-12-13): "happens again" only comes with
    the next alert, maybe days away. The × on the alert line (max an hour) is the way to quiet it."""
    with _lock, get_conn() as conn:
        n = conn.execute("UPDATE problems SET dismissed_at=?, closed_how='dismissed' WHERE id=? "
                         "AND dismissed_at IS NULL AND resolved_at IS NULL AND source != 'alerts'", (_now(), pid)).rowcount
        conn.commit()
    if n:
        invalidate()
    return n > 0


def undismiss(pid: int) -> bool:
    """Undo a Hide. If the same thing reopened meanwhile, the hidden row stays hidden."""
    with _lock, get_conn() as conn:
        r = conn.execute("SELECT key FROM problems WHERE id=? AND dismissed_at IS NOT NULL", (pid,)).fetchone()
        if not r:
            return False
        if conn.execute("SELECT 1 FROM problems WHERE key=? AND resolved_at IS NULL AND dismissed_at IS NULL",
                        (r["key"],)).fetchone():
            return False
        conn.execute("UPDATE problems SET dismissed_at=NULL, closed_how=NULL WHERE id=?", (pid,))
        conn.commit()
    invalidate()
    return True


def _gone_keys(conn, opened: dict) -> list:
    """Open rows about something that no longer exists or is switched off."""
    gone = []
    try:
        from .config import get_notifications_config, get_telegram_config
        from . import notify
        if not notify._ntfy_on(get_notifications_config()):
            gone += [k for k in opened if k.startswith("alerts:ntfy:")]
        if not notify.telegram_on(get_telegram_config()):
            gone += [k for k in opened if k.startswith("alerts:telegram:")]
    except Exception:
        pass
    cidrs = {r[0] for r in conn.execute("SELECT cidr FROM subnets")}
    scheds = {str(r[0]) for r in conn.execute("SELECT id FROM scan_schedules")}
    for k in opened:
        if k.startswith("liveness:sweep:") and k.split(":", 2)[2] not in cidrs:
            gone.append(k)
        if k.startswith("scan:sched"):
            n = k[len("scan:sched"):].split(":")[0]
            if n.isdigit() and n not in scheds:
                gone.append(k)
    return gone


def tick() -> None:
    """Monitor loop, about once a minute: close one-offs after a quiet day, anything after a
    quiet week, and rows whose subject is gone. The only place time closes a row."""
    now = datetime.now(timezone.utc)
    day = (now - timedelta(hours=ONE_OFF_HOURS)).isoformat(timespec="seconds")
    week = (now - timedelta(days=QUIET_DAYS)).isoformat(timespec="seconds")
    try:
        with _lock, get_conn() as conn:
            opened = _load_open(conn)
            if not opened:
                return
            rows = conn.execute("SELECT key, kind, last_seen FROM problems WHERE resolved_at IS NULL "
                                "AND dismissed_at IS NULL").fetchall()
            quiet = [r["key"] for r in rows if r["last_seen"] < week
                     or (r["kind"] in ONE_OFF and r["last_seen"] < day)]
            gone = [k for k in _gone_keys(conn, opened) if k not in quiet]
            if quiet or gone:
                _close(conn, quiet, "quiet")
                _close(conn, gone, "gone")
                conn.commit()
    except Exception as e:
        print(f"[problems] tidy-up failed: {e}")


def prune() -> None:
    cutoff = (datetime.now(timezone.utc) - timedelta(days=KEEP_DAYS)).isoformat(timespec="seconds")
    with get_conn() as conn:
        conn.execute("DELETE FROM problems WHERE (resolved_at IS NOT NULL OR dismissed_at IS NOT NULL) AND last_seen < ?",
                     (cutoff,))
        conn.execute(f"DELETE FROM problems WHERE id NOT IN (SELECT id FROM problems ORDER BY "
                     f"(resolved_at IS NULL AND dismissed_at IS NULL) DESC, last_seen DESC LIMIT {MAX_ROWS})")
        conn.commit()
    invalidate()


# ── Reading (never writes) ────────────────────────────────────────────────────

_PLACE = {("alerts", "ntfy"): "alerts.ntfy", ("alerts", "telegram"): "alerts.telegram", ("alerts", "held"): "alerts",
          ("statuspage", "push"): "statuspage", ("statuspage", "version"): "statuspage", ("ai", "ai"): "ai", ("digest", "digest"): "alerts",
          ("restore", "restore"): "data", ("monitor", "round"): "services", ("monitor", "save"): "services",
          ("monitor", "planned"): "services", ("monitor", "keys"): "security", ("app", "app"): "security",
          ("liveness", "sweep"): "subnet", ("liveness", "arpscan"): "subnet", ("scan", "scan"): "scanlog",
          ("internet", "check"): "internet"}


def _go(d: dict, key: str, ref: dict, subnets: dict) -> Optional[dict]:
    """Where to look: a place name + numeric id. The browser decides what that means on screen."""
    if d["source"] == "browser":
        return {"place": "page", "page": ref["page"]} if ref.get("page") in PAGES else None
    place = _PLACE.get((d["source"], d["kind"]))
    if not place:
        return None
    if place == "subnet":
        cidr = key.split(":", 2)[2] if key.count(":") >= 2 else ""
        sid = subnets.get(cidr)
        return {"place": "subnet", "id": sid} if sid else {"place": "subnets"}
    if place == "scanlog":              # the run's own card in the Scan log lists what went wrong
        rid = ref.get("run_id")
        return {"place": "scanrun", "id": rid} if isinstance(rid, int) else {"place": "scanlog"}
    return {"place": place}


def _row(r, subnets: dict) -> dict:
    d = dict(r)
    d["open"] = d["resolved_at"] is None and d["dismissed_at"] is None
    d["big"] = bool(d["big"])
    d["retried"] = d["kind"] not in ONE_OFF
    try:
        d["context"] = json.loads(d["context"]) if d.get("context") else []
    except Exception:
        d["context"] = []
    try:
        ref = json.loads(d.pop("ref", None) or "{}")
    except Exception:
        ref = {}
    d["go"] = _go(d, d.pop("key", "") or "", ref if isinstance(ref, dict) else {}, subnets)
    return d


def listing(limit: int = 200) -> list:
    with get_conn() as conn:
        rows = conn.execute("""SELECT * FROM problems WHERE dismissed_at IS NULL
                               ORDER BY (resolved_at IS NULL) DESC, last_seen DESC LIMIT ?""", (limit,)).fetchall()
        subnets = {r["cidr"]: r["id"] for r in conn.execute("SELECT id, cidr FROM subnets")}
    return [_row(r, subnets) for r in rows]


def summary() -> dict:
    """open = what you can act on (browser-posted rows are listed but not counted).
    alerts: which enabled channels are failing; all_down only when none of them works."""
    with get_conn() as conn:
        n = conn.execute("SELECT COUNT(*) FROM problems WHERE resolved_at IS NULL AND dismissed_at IS NULL "
                         "AND source != 'browser'").fetchone()[0]
        failing = {r[0] for r in conn.execute("SELECT kind FROM problems WHERE resolved_at IS NULL "
                                              "AND dismissed_at IS NULL AND source='alerts'")}
    on = set()
    try:
        from .config import get_notifications_config, get_telegram_config
        from . import notify
        if notify._ntfy_on(get_notifications_config()):
            on.add("ntfy")
        if notify.telegram_on(get_telegram_config()):
            on.add("telegram")
    except Exception:
        pass
    names = {"ntfy": "ntfy", "telegram": "Telegram"}
    broken = sorted(c for c in on if c in failing)
    working = sorted(c for c in on if c not in failing)
    held = "held" in failing
    alerts_broken = bool(broken) or held
    return {"open": n, "alerts_broken": alerts_broken,
            "alerts": {"failing": [names[c] for c in broken] + (["held alerts"] if held and not broken else []),
                       "working": [names[c] for c in working], "all_down": alerts_broken and not working,
                       "go": f"alerts.{broken[0]}" if broken else "alerts"}}


def get(pid: int) -> Optional[dict]:
    with get_conn() as conn:
        r = conn.execute("SELECT * FROM problems WHERE id=?", (pid,)).fetchone()
        subnets = {x["cidr"]: x["id"] for x in conn.execute("SELECT id, cidr FROM subnets")}
    return _row(r, subnets) if r else None
