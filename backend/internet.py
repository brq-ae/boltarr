"""Internet check (S-01 / Home, owner decisions 2026-12-19): "is it the internet, or my stuff?"

Off by default. When you turn it on (Settings → Monitoring → 🌐 Internet check), Boltarr briefly
opens a connection to a few PUBLIC addresses you choose (default 1.1.1.1 and 9.9.9.9) every
1 / 5 / 15 / 60 minutes and closes it again. Nothing is sent: no data, no name lookups (so a
Pi-hole or DNS problem can't fool it), no TLS. An address that answers OR refuses the
connection is reachable — either way the packet got out and back.

- "down" only when EVERY address fails 3 checks in a row; one answer = "ok".
- Only public addresses (an address inside your home can't tell you about the internet, and
  allowing them would let the setting be used to probe your own network).
- It only ever changes a line on Home and adds a row to Activity → Changes
  ("The internet went down" / "is back"). It never pauses, holds or sends alerts.
- State lives in memory; a change of state is written once (change_events), never every check.
"""
import ipaddress
import socket
import threading
import time
from datetime import datetime, timezone

from .config import get_config
from .database import get_conn

DEFAULT_TARGETS = "1.1.1.1, 9.9.9.9"
INTERVALS = (1, 5, 15, 60)          # minutes
MAX_TARGETS = 3
DOWN_AFTER = 3                      # failed rounds in a row
TIMEOUT = 3.0
PORTS = (443, 53)                   # the first that answers (or refuses) is enough

_lock = threading.Lock()
_state = {"state": "unknown", "since": None, "checked_at": None, "fails": 0}


def parse_targets(text) -> list[str]:
    """'1.1.1.1, 9.9.9.9' → checked list. Raises ValueError with a plain message."""
    out = []
    for part in str(text or "").replace("\n", ",").split(","):
        part = part.strip()
        if not part:
            continue
        try:
            ip = ipaddress.ip_address(part)
        except ValueError:
            raise ValueError(f"'{part}' isn't an IP address. Use addresses like 1.1.1.1 (no names, so DNS can't fool the check)")
        if not ip.is_global:
            raise ValueError(f"{part} is inside a home or private network. Use a public address, like 1.1.1.1 or 9.9.9.9")
        if str(ip) not in out:
            out.append(str(ip))
    if not out:
        raise ValueError("Add at least one public address, like 1.1.1.1")
    if len(out) > MAX_TARGETS:
        raise ValueError(f"Use up to {MAX_TARGETS} addresses")
    return out


def config() -> dict:
    c = dict(get_config().get("internet_check") or {})
    c["interval_minutes"] = c.get("interval_minutes") if c.get("interval_minutes") in INTERVALS else 1
    return c


def reachable(ip: str) -> bool:
    for port in PORTS:
        try:
            with socket.create_connection((ip, port), timeout=TIMEOUT):
                return True
        except ConnectionRefusedError:
            return True                 # it answered "no" — so the internet path works
        except OSError:
            continue
    return False


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _record(kind: str) -> None:
    with get_conn() as conn:
        conn.execute("INSERT INTO change_events (ts, ip, type) VALUES (?, '', ?)",
                     (_now().strftime("%Y-%m-%d %H:%M:%S"), kind))
        conn.commit()


def check_once(targets: list[str], probe=reachable) -> str:
    """One round; updates the state and returns it."""
    ok = any(probe(t) for t in targets)
    now = _now().isoformat(timespec="seconds")
    with _lock:
        prev = _state["state"]
        _state["checked_at"] = now
        if ok:
            _state["fails"] = 0
            new = "ok"
        else:
            _state["fails"] += 1
            new = "down" if _state["fails"] >= DOWN_AFTER else (prev if prev != "unknown" else "unknown")
        if new != prev:
            _state["state"], _state["since"] = new, now
    if new != prev and prev in ("ok", "down"):
        _record("internet_down" if new == "down" else "internet_up")
    return new


def state() -> dict:
    """For Home: {enabled, state, since, checked_at, every}. 'unknown' when off or too old."""
    c = config()
    with _lock:
        s = dict(_state)
    out = {"enabled": bool(c.get("enabled")), "state": s["state"], "since": s["since"],
           "checked_at": s["checked_at"], "every": c["interval_minutes"]}
    if not out["enabled"]:
        out.update(state="off", since=None)
    elif s["checked_at"]:
        age = (_now() - datetime.fromisoformat(s["checked_at"])).total_seconds()
        if age > c["interval_minutes"] * 60 * 2 + 60:          # missed two rounds: don't trust it
            out["state"] = "unknown"
    return out


def reset() -> None:
    with _lock:
        _state.update(state="unknown", since=None, checked_at=None, fails=0)


def loop(stop: threading.Event, work) -> None:
    """Runs beside the monitor loops. `work` = maintenance.loop_work (pauses during a restore)."""
    last = 0.0
    stop.wait(15)
    while not stop.is_set():
        c = config()
        if not c.get("enabled"):
            if _state["state"] != "unknown":
                reset()
            stop.wait(30)
            continue
        if time.monotonic() - last >= c["interval_minutes"] * 60:
            last = time.monotonic()
            try:
                with work():
                    check_once(parse_targets(c.get("targets") or DEFAULT_TARGETS))
                from . import problems
                problems.resolve("internet", "check")
            except Exception as e:                      # a bad saved list: say so, don't crash the loop
                from . import problems
                problems.note("internet", "check", "The internet check couldn't run", str(e))
        stop.wait(15)
