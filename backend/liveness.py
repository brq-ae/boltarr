"""Host liveness (ping tier).

A light background loop runs `nmap -sn` per subnet every N minutes to detect
which known hosts are online. A host is marked offline after `offline_after`
consecutive missed sweeps, and back online on the first response. Static-host
transitions record a change event and fire an immediate ntfy alert.
"""
import ipaddress
import subprocess
import threading
from datetime import datetime, timezone

import nmap

from .database import get_conn
from .config import get_liveness_config
from . import changes
from . import maintenance
from . import macs
from .scanner import check_target


def _host_event(conn, host_id: int, status: str) -> None:
    """Record an up/down transition for host uptime history."""
    conn.execute("INSERT INTO host_events (host_id, status, ts) VALUES (?, ?, ?)",
                 (host_id, status, datetime.now(timezone.utc).isoformat(timespec="seconds")))

_last_macs: dict = {}     # {ip: (mac, vendor)} from the latest sweep (S-38: was thrown away before)

_thread: threading.Thread | None = None
_stop = threading.Event()


def _sweep_live_ips() -> tuple[set[str], list]:
    """(live IPs, the subnets whose sweep worked) via nmap -sn (ARP/ping).
    F-19: a sweep that fails or times out is left out of the second list, so its
    hosts don't count as missed — nothing in that subnet changes that round."""
    with get_conn() as conn:
        cidrs = [r["cidr"] for r in conn.execute("SELECT cidr FROM subnets")]
    live: set[str] = set()
    swept = []
    for cidr in cidrs:
        try:
            check_target(cidr)            # never pass anything nmap could read as an option
            proc = subprocess.run(
                ["nmap", "-sn", "-T4", "--min-parallelism", "10", "-oX", "-", cidr],
                capture_output=True, timeout=120)
            if proc.returncode != 0:
                raise RuntimeError((proc.stderr or b"").decode("utf-8", "replace").strip()[:200]
                                   or f"nmap exit code {proc.returncode}")
            nm = nmap.PortScanner()
            nm.analyse_nmap_xml_scan(proc.stdout.decode("utf-8", "replace"))
            live.update(nm.all_hosts())
            from . import problems
            problems.resolve("liveness", key=f"liveness:sweep:{cidr}")
            for ip in nm.all_hosts():
                mac = nm[ip].get("addresses", {}).get("mac")
                if mac:
                    vd = nm[ip].get("vendor", {})
                    _last_macs[ip] = (mac, list(vd.values())[0] if vd else None)
            swept.append(ipaddress.ip_network(cidr, strict=False))
        except Exception as e:
            from . import problems
            problems.note("liveness", "sweep", f"Online check of {cidr} failed — its devices keep their last state",
                          str(e) or type(e).__name__, key=f"liveness:sweep:{cidr}")
    return live, swept


def _covered(ip: str, swept: list) -> bool:
    """Was this IP inside a subnet that was really swept this round?"""
    try:
        addr = ipaddress.ip_address(ip)
    except ValueError:
        return False
    return any(addr.version == n.version and addr in n for n in swept)


def sweep_once() -> None:
    cfg = get_liveness_config()
    if not cfg.get("enabled"):
        return
    offline_after = max(1, int(cfg.get("offline_after", 3)))
    _last_macs.clear()
    live, swept = _sweep_live_ips()
    coreplies = macs.collect(swept) if swept else None     # S-38: every MAC that answers (arp-scan)
    with get_conn() as conn:
        # Seed a starting uptime event for hosts that have a state but no history
        # yet — so an always-up host (which never transitions) still accrues uptime.
        conn.execute("""
            INSERT INTO host_events (host_id, status, ts)
            SELECT id, CASE WHEN online=1 THEN 'up' ELSE 'down' END, ?
            FROM hosts
            WHERE online IS NOT NULL AND ip NOT LIKE 'node-%'
              AND id NOT IN (SELECT DISTINCT host_id FROM host_events)
        """, (datetime.now(timezone.utc).isoformat(timespec="seconds"),))
        hosts = [dict(r) for r in conn.execute(
            "SELECT id, ip, online, miss_count FROM hosts WHERE ip NOT LIKE 'node-%'")]
        for h in hosts:
            ip, was = h["ip"], h["online"]
            if ip in live:
                conn.execute("UPDATE hosts SET online=1, miss_count=0, offline_alerted=0, "
                             "last_seen=datetime('now') WHERE id=?", (h["id"],))
                if was != 1:                      # None/0 -> up: record uptime event
                    _host_event(conn, h["id"], "up")
                if was == 0:                      # offline -> back online
                    changes.record(conn, ip, "host_online")
                    from . import statuslook
                    statuslook.clear_note_when_back(conn, f"host-{h['id']}")   # its "We're on it" note is done
                    conn.commit()
                    changes.alert_transition(conn, ip, "host_online")
            elif not _covered(ip, swept):         # outside every swept subnet: leave it (F-19)
                continue
            else:
                miss = (h["miss_count"] or 0) + 1
                if miss >= offline_after and was == 1:     # online -> offline
                    conn.execute("UPDATE hosts SET online=0, miss_count=? WHERE id=?", (miss, h["id"]))
                    _host_event(conn, h["id"], "down")
                    changes.record(conn, ip, "host_offline")
                    conn.commit()
                    res = changes.alert_transition(conn, ip, "host_offline")
                    # F-17: its services' down-alerts are held only if this one went out
                    conn.execute("UPDATE hosts SET offline_alerted=? WHERE id=?",
                                 (1 if res in ("sent", "queued") else 0, h["id"]))
                elif miss >= offline_after and was is None:  # never seen up -> mark offline (seed)
                    conn.execute("UPDATE hosts SET online=0, miss_count=? WHERE id=?", (miss, h["id"]))
                    _host_event(conn, h["id"], "down")
                else:
                    conn.execute("UPDATE hosts SET miss_count=? WHERE id=?", (miss, h["id"]))
        _sweep_aliases(conn, live, offline_after, swept)
        # S-38: learn the MACs known devices answer with (one place: macs.note_mac), and
        # check for two real network cards answering together
        ids = {h["ip"]: h["id"] for h in hosts}
        for ip, (mac, vendor) in list(_last_macs.items()):
            if ip in ids:
                macs.note_mac(conn, ids[ip], ip, mac, vendor)
        for ip, found in (coreplies or {}).items():
            if ip in ids:
                for mac in found:
                    macs.note_mac(conn, ids[ip], ip, mac)
                macs.conflict_round(conn, ids[ip], ip, found)
        conn.commit()


def _sweep_aliases(conn, live: set[str], offline_after: int, swept: list | None = None) -> None:
    """Alias IPs keep their own online/last-seen, from the same sweep results.
    Offline/online transitions are logged and alerted like a host's (the
    'Include alias IPs' Change-alerts switch can silence the alerts)."""
    for a in conn.execute("SELECT id, ip, online, miss_count FROM host_aliases").fetchall():
        ip, was = a["ip"], a["online"]
        if ip in live:
            conn.execute("UPDATE host_aliases SET online=1, miss_count=0, last_seen=datetime('now') "
                         "WHERE id=?", (a["id"],))
            if was == 0:                          # offline -> back online
                changes.record(conn, ip, "host_online")
                conn.commit()
                changes.alert_transition(conn, ip, "host_online")
        elif swept is not None and not _covered(ip, swept):
            continue
        else:
            miss = (a["miss_count"] or 0) + 1
            online = 0 if miss >= offline_after else was
            conn.execute("UPDATE host_aliases SET online=?, miss_count=? WHERE id=?",
                         (online, miss, a["id"]))
            if online == 0 and was == 1:          # online -> offline (None -> 0 is a silent seed)
                changes.record(conn, ip, "host_offline")
                conn.commit()
                changes.alert_transition(conn, ip, "host_offline")


def _loop() -> None:
    _stop.wait(15)   # let startup settle
    while not _stop.is_set():
        try:
            with maintenance.loop_work():
                sweep_once()
        except Exception:
            pass
        interval = max(1, int(get_liveness_config().get("interval_minutes", 3))) * 60
        _stop.wait(interval)


def start_liveness() -> None:
    global _thread
    if _thread and _thread.is_alive():
        return
    _stop.clear()
    _thread = threading.Thread(target=_loop, name="liveness", daemon=True)
    _thread.start()
