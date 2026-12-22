"""F-49: which device is this? (debates 2026-12-21, owner decisions; plan F-49-debate in the planner)

Boltarr keeps one row per ADDRESS. Two problems came from that:
1. A network name sticks to an address forever (a camera showed a phone's name). The name came
   from the router's DNS, and Boltarr never asked again. Now, after each scan, the router's DNS is
   asked again for every address the scan saw (check_names):
   - the same name        → confirmed (shown normally);
   - "no such name"       → greyed at once ("not confirmed since …"); after 48 HOURS of that, with
                            at least 2 scans in that time, the name is cleared and kept in the
                            device's name history ("previously seen as …");
   - a different name     → the scan already shows it; the old one goes to history;
   - lookup failed        → nothing changes;
   - most named devices lose their name in one scan → a DNS hiccup: nothing changes.
   A name you typed is never touched (only the network's name is).
2. One device, many rows: a phone/tablet that moves address leaves its old rows behind. moved()
   finds rows sharing a MAC; the old ones are marked "moved to …" and hidden — never merged or
   deleted (automatic folding is planned later, S-53).
Plus: a device seen before (same MAC, or same network name) is not "new" (no "new device" alert),
and each network can say which new devices alert (subnets.new_host_alert).
"""
import ipaddress
import socket
import threading
from concurrent.futures import ThreadPoolExecutor, wait
from datetime import datetime, timedelta, timezone

CLEAR_AFTER = timedelta(hours=48)      # fixed (owner); a setting only if a user asks (S-52)
MIN_SCANS = 2
LOOKUP_TIMEOUT = 3.0
HICCUP_SHARE = 0.5                     # more than half of the named devices lose their name at once
HICCUP_MIN = 4
SHARED_TYPES = {"router", "gateway", "firewall", "ap", "switch", "unmanaged-switch", "modem"}

NAME, NONE, FAIL = "name", "none", "fail"


def _now():
    return datetime.now(timezone.utc)


def _ts(dt):
    return dt.strftime("%Y-%m-%d %H:%M:%S")


def _parse(s):
    if not s:
        return None
    try:
        return datetime.fromisoformat(str(s).replace("Z", "+00:00").replace(" ", "T")).replace(tzinfo=timezone.utc)
    except ValueError:
        return None


# ── The router's DNS, asked again ──────────────────────────────────────────────────────────────
def _ptr(ip: str):
    """(NAME, name) | (NONE, None) for "no such name" | (FAIL, None) for anything else. Tests replace it."""
    try:
        return NAME, socket.gethostbyaddr(ip)[0]
    except socket.herror as e:
        # 1 = HOST_NOT_FOUND (an answer: no such name); 2 = TRY_AGAIN, 3/4 = server trouble
        return (NONE, None) if getattr(e, "errno", None) == 1 else (FAIL, None)
    except Exception:
        return FAIL, None


def lookup_all(ips) -> dict:
    """Ask for every address at once (8 at a time); a slow answer counts as a failed lookup."""
    out = {}
    ips = list(dict.fromkeys(ips))
    if not ips:
        return out
    lock = threading.Lock()

    def one(ip):
        r = _ptr(ip)
        with lock:
            out[ip] = r

    ex = ThreadPoolExecutor(max_workers=8)
    futs = [ex.submit(one, ip) for ip in ips]
    wait(futs, timeout=LOOKUP_TIMEOUT + len(ips) * 0.05)
    ex.shutdown(wait=False, cancel_futures=True)     # a hung DNS server never holds the scan up
    with lock:
        out = dict(out)                              # late answers after this point are ignored
    for ip in ips:
        out.setdefault(ip, (FAIL, None))
    return out


def _same(a, b) -> bool:
    if not a or not b:
        return False
    a, b = a.strip().lower().rstrip("."), b.strip().lower().rstrip(".")
    return a == b or a.split(".", 1)[0] == b.split(".", 1)[0]


def remember_name(conn, host_id: int, name: str, why: str = "replaced") -> None:
    if not name:
        return
    conn.execute("INSERT INTO name_history (host_id, name, until, why) VALUES (?, ?, ?, ?)",
                 (host_id, name, _ts(_now()), why))
    conn.execute("""DELETE FROM name_history WHERE host_id=? AND id NOT IN
                    (SELECT id FROM name_history WHERE host_id=? ORDER BY id DESC LIMIT 10)""", (host_id, host_id))


def check_names(conn, ips, now=None) -> dict:
    """After a scan: ask the router's DNS again about every address the scan saw. Returns counts."""
    now = now or _now()
    rows = {r["ip"]: dict(r) for r in conn.execute(
        f"SELECT id, ip, hostname, hostname_set, net_hostname, net_name_missing_since, net_name_missing_scans "
        f"FROM hosts WHERE ip IN ({','.join('?' * len(ips))})", list(ips))} if ips else {}
    named = [r for r in rows.values() if r["net_hostname"]]
    answers = lookup_all([r["ip"] for r in named])
    missing = [r for r in named if answers.get(r["ip"], (FAIL,))[0] == NONE]
    hiccup = len(named) >= HICCUP_MIN and len(missing) / len(named) > HICCUP_SHARE
    done = {"confirmed": 0, "greyed": 0, "cleared": 0, "hiccup": hiccup}
    for r in named:
        kind, name = answers.get(r["ip"], (FAIL, None))
        if kind == FAIL:
            continue
        if kind == NAME and _same(name, r["net_hostname"]):
            conn.execute("UPDATE hosts SET net_name_checked_at=?, net_name_missing_since=NULL, net_name_missing_scans=0 "
                         "WHERE id=?", (_ts(now), r["id"]))
            done["confirmed"] += 1
        elif kind == NAME:
            # the router now gives another name: the scan shows it next time; this one is history
            remember_name(conn, r["id"], r["net_hostname"])
            conn.execute("UPDATE hosts SET net_hostname=?, hostname=CASE WHEN hostname_set=1 THEN hostname ELSE ? END, "
                         "net_name_checked_at=?, net_name_missing_since=NULL, net_name_missing_scans=0 WHERE id=?",
                         (name, name, _ts(now), r["id"]))
            done["confirmed"] += 1
        elif kind == NONE and not hiccup:
            since = _parse(r["net_name_missing_since"]) or now
            scans = (r["net_name_missing_scans"] or 0) + 1
            if now - since >= CLEAR_AFTER and scans >= MIN_SCANS:
                remember_name(conn, r["id"], r["net_hostname"], "not confirmed for 48 h")
                conn.execute("UPDATE hosts SET net_hostname=NULL, hostname=CASE WHEN hostname_set=1 THEN hostname ELSE NULL END, "
                             "net_name_missing_since=NULL, net_name_missing_scans=0 WHERE id=?", (r["id"],))
                done["cleared"] += 1
            else:
                conn.execute("UPDATE hosts SET net_name_missing_since=?, net_name_missing_scans=? WHERE id=?",
                             (_ts(since), scans, r["id"]))
                done["greyed"] += 1
    conn.commit()
    return done


# ── Which network an address belongs to (the smallest one that holds it) ──────────────────────
def subnet_for(ip_str: str, subnets: list[dict]):
    try:
        ip = ipaddress.ip_address(ip_str)
    except ValueError:
        return None
    best, best_len = None, -1
    for s in subnets:
        try:
            net = ipaddress.ip_network(s.get("cidr", ""), strict=False)
        except ValueError:
            continue
        if ip.version == net.version and ip in net and net.prefixlen > best_len:
            best, best_len = s, net.prefixlen
    return best


# ── One device, many rows ──────────────────────────────────────────────────────────────────────
def moved(conn, subnets=None) -> dict:
    """{old_ip: current_ip} for rows a device left behind when it moved address (same MAC).
    Only on changing (DHCP) addresses, never while two rows answer at the same time, never for
    network gear that may answer for others. Nothing is merged or deleted."""
    from .changes import classify_host
    if subnets is None:
        subnets = [dict(s) for s in conn.execute("SELECT cidr, dhcp_start, dhcp_end FROM subnets")]
    by_mac: dict = {}
    # Every MAC a row is known by: the list kept since v0.34.0 (host_macs) AND the row's own MAC field —
    # a row last seen before v0.34.0 has only the field (v0.45.1). No time limit: an old row stays
    # "moved" however long the device itself is away.
    for r in conn.execute("""SELECT m.mac, h.id, h.ip, h.online, h.last_seen, h.device_type, h.static_override
                             FROM host_macs m JOIN hosts h ON h.id = m.host_id WHERE h.ip NOT LIKE 'node-%'
                             UNION
                             SELECT h.mac, h.id, h.ip, h.online, h.last_seen, h.device_type, h.static_override
                             FROM hosts h WHERE h.mac IS NOT NULL AND h.mac != '' AND h.ip NOT LIKE 'node-%'"""):
        by_mac.setdefault(r["mac"].upper(), {})[r["id"]] = dict(r)
    out = {}
    for rows in by_mac.values():
        rows = list(rows.values())
        if len(rows) < 2 or any((x["device_type"] or "").lower() in SHARED_TYPES for x in rows):
            continue
        if sum(1 for x in rows if x["online"] == 1) > 1:
            continue                                   # two answer at once: a clone or a proxy, not a move
        cur = max(rows, key=lambda x: (x["online"] == 1, x["last_seen"] or ""))
        for x in rows:
            if x is cur or x["online"] == 1:
                continue
            if classify_host(x["ip"], subnets, x["static_override"]) != "dynamic":
                continue
            out[x["ip"]] = cur["ip"]
    return out


def also_seen(moved_map: dict) -> dict:
    out: dict = {}
    for old, cur in moved_map.items():
        out.setdefault(cur, []).append(old)
    return out


# ── "New device" means never seen before ───────────────────────────────────────────────────────
def seen_before(conn, ip: str, mac, name) -> bool:
    """Same MAC on another row, or the same network name on another row → not a new device."""
    if mac:
        from . import macs
        m = macs.norm(mac)
        if m and (conn.execute("SELECT 1 FROM host_macs hm JOIN hosts h ON h.id = hm.host_id WHERE hm.mac=? AND h.ip != ? LIMIT 1",
                               (m, ip)).fetchone()
                  or conn.execute("SELECT 1 FROM hosts WHERE upper(mac)=? AND ip != ? LIMIT 1", (m, ip)).fetchone()):
            return True                    # (the row's own MAC field: rows last seen before v0.34.0 have only that)
    if name:
        short = name.strip().lower().rstrip(".").split(".", 1)[0]
        if short:
            for r in conn.execute("SELECT net_hostname, hostname FROM hosts WHERE ip != ? AND (net_hostname IS NOT NULL OR hostname IS NOT NULL)", (ip,)):
                for n in (r["net_hostname"], r["hostname"]):
                    if n and n.strip().lower().rstrip(".").split(".", 1)[0] == short:
                        return True
        if conn.execute("SELECT 1 FROM name_history WHERE lower(name)=lower(?) LIMIT 1", (name,)).fetchone():
            return True
    return False
