"""Home / Overview (S-01, debate 2026-12-19): everything the Home page shows, in ONE read-only request.

Rules (speed engineer, agreed):
- Never writes (no planned.tick / resume_due here — /api/services does those).
- A fixed number of queries; no per-item queries; ≤ 5 rows per list + a total for "See all (N)".
- Every number comes from the same rule the real page uses: fixed address = changes.classify_host
  (the offline-alert rule), quiet = the IP History stale rule (ip_limits / ip_status), changes =
  the Activity feed (main.change_feed), uptime = monitor.history_summary.
"""
import hashlib
import json
import time
from datetime import datetime, timedelta, timezone

from . import changes, device_types, host_fields, identity, internet, macs, monitor, runs_on, scheduler
from .config import get_config

ROWS = 5
_uptime_cache: dict = {"key": None, "at": 0.0, "rows": []}


def ip_limits() -> tuple[int, int]:
    """IP History's stale / gone days (Settings → Monitoring → IP History)."""
    cfg = get_config().get("ip_history") or {}
    stale = max(1, int(cfg.get("stale_days") or 30))
    return stale, max(stale, int(cfg.get("gone_days") or 60))


def days_since(last_seen, now: datetime):
    try:
        seen = datetime.strptime(last_seen, "%Y-%m-%d %H:%M:%S").replace(tzinfo=timezone.utc)
        return max(0, (now - seen).days), seen
    except (TypeError, ValueError):
        return None, None


def ip_status(online, last_seen, now: datetime, stale: int, gone: int):
    """The IP History rule: in_use / recent / stale / gone, and days since last seen."""
    days, _ = days_since(last_seen, now)
    if online == 1 or (online is None and days == 0):
        return "in_use", days
    if days is None or days < stale:
        return "recent", days
    return ("stale" if days < gone else "gone"), days


def _worst_uptime(conn, monitored: list[dict]) -> list[dict]:
    """The 3 least reliable monitored services over 7 days, only those under 100%.
    Cached until a new up/down event arrives, and at most 5 minutes."""
    top = conn.execute("SELECT MAX(id) FROM monitor_events").fetchone()[0]
    key = (top, tuple(sorted(s["id"] for s in monitored)))
    if _uptime_cache["key"] == key and time.monotonic() - _uptime_cache["at"] < 300:
        return _uptime_cache["rows"]
    summ = monitor.history_summary([s["id"] for s in monitored], [])["svc"] if monitored else {}
    rows = sorted(({"id": s["id"], "name": s["name"], "pct": round(summ[s["id"]]["up7"], 2)}
                   for s in monitored if summ.get(s["id"]) and summ[s["id"]]["up7"] is not None
                   and summ[s["id"]]["up7"] < 99.995), key=lambda r: r["pct"])[:3]
    _uptime_cache.update(key=key, at=time.monotonic(), rows=rows)
    return rows


def build(conn, feed, now: datetime | None = None) -> dict:
    now = now or datetime.now(timezone.utc)
    stale, gone = ip_limits()
    subnets = [dict(r) for r in conn.execute("SELECT id, name, cidr, dhcp_start, dhcp_end FROM subnets")]
    hosts = [dict(r) for r in conn.execute(
        "SELECT id, ip, mac, hostname, hostname_set, vendor, device_type, online, first_seen, last_seen, "
        "static_override, no_offline_alert, favourite FROM hosts")]
    # F-49: an address a device left behind when it moved (same MAC) is not a device of its own
    moved = identity.moved(conn, subnets)
    moved_here = identity.also_seen(moved)
    hosts = [h for h in hosts if h["ip"] not in moved]
    host_fields.add_display_names(hosts)
    by_id = {h["id"]: h for h in hosts}
    by_ip = {h["ip"]: h for h in hosts}
    svcs = [dict(r) for r in conn.execute(
        "SELECT id, host_id, name, monitored, monitor_status, monitor_fail_since, monitor_last_change, "
        "monitor_paused_at FROM services")]
    monitored = [s for s in svcs if s["monitored"]]

    # Needs attention: services down (not paused), fixed-address devices offline, and quiet ones
    down = [{"kind": "service", "id": s["id"], "name": s["name"], "ip": (by_id.get(s["host_id"]) or {}).get("ip"),
             "since": s["monitor_fail_since"] or s["monitor_last_change"]}
            for s in monitored if s["monitor_status"] == "down" and not s["monitor_paused_at"]]
    in_window = {r[0] for r in conn.execute(
        "SELECT h.ip FROM hosts h JOIN maintenance_windows w ON w.state='active' "
        "AND (',' || REPLACE(REPLACE(REPLACE(w.host_ids, '[', ''), ']', ''), ' ', '') || ',') LIKE '%,' || h.id || ',%'")}
    offline, quiet = [], []
    untyped = untyped_fixed = 0
    # S-44: containers/VMs whose host is offline are explained by it: one line for the host, not 13
    parent_of = runs_on.runs_on_map(conn)
    host_off = {h["ip"] for h in hosts if h["online"] == 0}
    kids_down: dict = {}
    for h in hosts:
        p = parent_of.get(h["ip"])
        if p in host_off and h["online"] == 0:
            k = kids_down.setdefault(p, {"containers": 0, "vms": 0})
            k["vms" if h["device_type"] == "vm" else "containers"] += 1
    for h in hosts:
        fixed = changes.classify_host(h["ip"], subnets, h["static_override"]) == "static"
        if device_types.is_untyped(h["device_type"]):
            untyped += 1
            untyped_fixed += fixed
        if h["online"] != 0 or h["no_offline_alert"] or h["ip"] in in_window:
            continue
        # types debate: only devices that should always be on are a problem when away (a PC or a
        # phone going offline is daily life); an untyped device counts when it has a fixed address
        if not device_types.expected_home(h["device_type"], fixed):
            continue
        if parent_of.get(h["ip"]) in host_off:
            continue                     # its host is offline: shown on the host's line
        status, days = ip_status(h["online"], h["last_seen"], now, stale, gone)
        row = {"kind": "device", "ip": h["ip"], "name": h["name"] or h["vendor"] or h["ip"], "days": days,
               "last_seen": h["last_seen"], "type": h["device_type"] or "unknown",
               "with": kids_down.get(h["ip"]),                                  # S-44: its containers/VMs down with it
               "runs_on": by_ip[parent_of[h["ip"]]]["name"] if parent_of.get(h["ip"]) in by_ip else None,
               "host_unset": runs_on.is_child_type(h["device_type"]) and h["ip"] not in parent_of}
        (quiet if status in ("stale", "gone") else offline).append(row)
    down += sorted(offline, key=lambda r: r["last_seen"] or "", reverse=True)
    quiet.sort(key=lambda r: -(r["days"] or 0))

    # New on the network: first seen in the last 24 h and not named by you yet
    day_ago = (now - timedelta(hours=24)).strftime("%Y-%m-%d %H:%M:%S")
    fresh = sorted((h for h in hosts if (h["first_seen"] or "") >= day_ago and not h["hostname_set"]
                    and h["ip"] not in moved_here),                     # F-49: it moved here; it isn't new
                   key=lambda h: h["first_seen"], reverse=True)
    new = [{"ip": h["ip"], "name": h["name"], "vendor": h["vendor"], "first_seen": h["first_seen"],
            "private_mac": bool(h["mac"]) and macs.is_local(h["mac"])} for h in fresh[:ROWS]]

    # Recent changes: the Activity feed, last 24 h
    since = (now - timedelta(hours=24)).isoformat(timespec="seconds")
    recent = feed(limit=200, since=since)
    for e in recent[:ROWS]:
        h = by_ip.get(e.get("ip") or "")
        e["device"] = (h["name"] or h["vendor"]) if h else None

    # Coming up: the next scans and maintenance
    scheds = [dict(r) for r in conn.execute(
        "SELECT sc.*, sn.name AS subnet_name, sn.cidr AS subnet_cidr FROM scan_schedules sc "
        "LEFT JOIN subnets sn ON sn.id = sc.subnet_id WHERE sc.enabled = 1")]
    nxt = []
    for sc in scheds:
        at = scheduler.next_run_utc(sc, now)
        if at:
            nxt.append({"name": sc["name"], "network": sc["subnet_name"] or sc["subnet_cidr"] or "all networks", "at": at})
    nxt.sort(key=lambda x: x["at"])
    maint = [dict(r) for r in conn.execute(
        "SELECT id, title, starts_at, ends_at, state FROM maintenance_windows WHERE state IN ('planned', 'active') "
        "AND ends_at > ? ORDER BY starts_at LIMIT 2", (now.isoformat(timespec="seconds"),))]

    from .scanner import scan_jobs
    running = next(({"found": j.get("total") or 0, "done": j.get("progress") or 0, "status": j.get("status")}
                    for j in list(scan_jobs.values())
                    if j.get("kind") == "scan" and j.get("status") in ("starting", "discovering", "scanning", "queued")), None)
    cfg = get_config()
    a = cfg.get("auth") or {}
    login_on = bool(a.get("enabled") and a.get("password_hash"))
    alerts_on = bool((cfg.get("notifications") or {}).get("enabled") or (cfg.get("telegram") or {}).get("enabled"))
    net = internet.state()
    home = sum(1 for h in hosts if h["online"] == 1)
    up = sum(1 for s in monitored if s["monitor_status"] == "up")

    if net["state"] == "down":
        headline = "internet"
    elif down:
        headline = "down"
    else:
        headline = "ok"
    return {
        "favourites": _favourites(conn, hosts, in_window),
        "now": now.isoformat(timespec="seconds"), "headline": headline,
        "counts": {"devices": len(hosts), "home": home, "services": len(monitored), "up": up, "networks": len(subnets)},
        "attention": down[:ROWS], "attention_total": len(down),
        "quiet": quiet[:ROWS], "quiet_total": len(quiet), "stale_days": stale,
        "new": new, "new_total": len(fresh),
        "changes": recent[:ROWS], "changes_total": len(recent),
        "uptime": _worst_uptime(conn, monitored),
        "next_scans": nxt[:2], "maintenance": maint,
        "internet": net,
        "login_on": login_on, "untyped": untyped, "untyped_fixed": untyped_fixed,
        "setup": {"networks": len(subnets), "devices": len(hosts), "scan": running, "login": login_on,
                  "watching": len(monitored), "alerts": alerts_on, "internet": bool(net["enabled"])},
    }


def _favourites(conn, hosts, in_window) -> list:
    """S-45: the devices you starred, as tiles. Times are absolute ("since"), so the answer — and its
    ETag — only changes when a state changes; the browser says "up 12 days". Order: online first,
    then the rest, by name (owner). One indexed query for when each one came up."""
    favs = [h for h in hosts if h.get("favourite")]
    if not favs:
        return []
    ids = [h["id"] for h in favs]
    ph = ",".join("?" * len(ids))
    newest = {r[0]: (r[1], r[2]) for r in conn.execute(
        f"SELECT host_id, status, MAX(ts) FROM host_events WHERE host_id IN ({ph}) GROUP BY host_id", ids)}
    floor = (datetime.now(timezone.utc) - timedelta(days=30)).strftime("%Y-%m-%d %H:%M:%S")
    out = []
    for h in favs:
        st, ts = newest.get(h["id"], (None, None))
        if h["ip"] in in_window:
            state = "maint"
        elif h["online"] == 1:
            state = "up"
        elif h["online"] is None:
            state = "unknown"
        else:
            state = "away" if h["no_offline_alert"] else "down"
        since = ts if state == "up" and st == "up" else h["last_seen"] if state in ("down", "away") else None
        out.append({"ip": h["ip"], "name": h["name"] or h["vendor"] or h["ip"], "state": state, "since": since,
                    # up/down history keeps 31 days, so anything up for 30 days or more is "up 30+ days"
                    "capped": bool(state == "up" and since and str(since)[:19].replace("T", " ") <= floor)})
    out.sort(key=lambda f: (0 if f["state"] == "up" else 1, f["name"].lower()))
    return out


def etag(body: dict) -> str:
    return '"' + hashlib.sha256(json.dumps(body, sort_keys=True, default=str).encode()).hexdigest()[:20] + '"'
