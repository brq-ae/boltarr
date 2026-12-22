"""One address, several MACs (S-38, v0.34.0).

Decided with the owner 2026-12-02 (planner S-38 + plan S-38-debate):
- `note_mac` is the ONE place a scanned MAC is written (scan discovery, the detail
  pass, the online-check sweep and the arp-scan check). Every MAC a device answered
  with goes into `host_macs`; `hosts.mac` is the PRIMARY: a MAC you typed wins, else
  a globally unique MAC beats a made-up (locally administered, 0x02 bit) one among the
  MACs seen in the last day, and a tie keeps the current one. The vendor follows the
  primary. So an Unraid box (eth0 + vhost0) shows its real card and stops flipping.
- A MAC never seen for the device → one change event: `mac_added` ("also answers
  as …"), or `mac_changed` when both the old primary and the new MAC are real
  (globally unique) cards. A MAC already known → nothing. The 0x02 bit never buys
  silence; it only decides which MAC is shown.
- `mac_shared`: a router/gateway/firewall's address starts answering with a MAC that
  another (non-network) device already has — what someone pretending to be your
  router looks like. Own alert switch, on by default.
- arp-scan (`collect`) sees EVERY answer to one question, which nmap can't (it keeps
  the first). Two or more real cards answering together in 2 sweeps in a row =
  "Possible IP conflict" (`ip_conflict`). A real card plus a made-up one = one
  machine with a virtual interface: info only. "It's one machine" acknowledges the
  exact set; a new MAC in the set brings the warning back.
- Honest limits: a device copying another's MAC fools every check like this; only
  directly attached IPv4 subnets are checked; no IPv6.
"""
import ipaddress
import re
import shutil
import subprocess
from datetime import datetime, timedelta, timezone
from typing import Optional

from . import changes

MAX_PER_HOST = 8
RECENT = timedelta(days=1)            # MACs seen this close to the newest sighting compete for primary
ROUTER_TYPES = ("router", "gateway", "firewall")
NETWORK_TYPES = ROUTER_TYPES + ("switch", "unmanaged-switch", "access-point", "ap", "modem")
_MAC_RE = re.compile(r"^[0-9A-F]{2}(:[0-9A-F]{2}){5}$")


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _ts(s: Optional[str]) -> datetime:
    try:
        d = datetime.fromisoformat((s or "").replace("Z", "+00:00"))
        return d if d.tzinfo else d.replace(tzinfo=timezone.utc)
    except ValueError:
        return datetime.min.replace(tzinfo=timezone.utc)


def norm(mac: Optional[str]) -> Optional[str]:
    m = (mac or "").strip().upper().replace("-", ":")
    return m if _MAC_RE.match(m) else None


def is_local(mac: str) -> bool:
    """Locally administered ("made-up"): the 0x02 bit of the first byte — VMs,
    containers, Unraid's vhost0, phones' private Wi-Fi addresses."""
    try:
        return bool(int(mac[:2], 16) & 0x02)
    except ValueError:
        return False


# ── Recording ─────────────────────────────────────────────────────────────────

def note_mac(conn, host_id: int, ip: str, mac: Optional[str], vendor: Optional[str] = None,
             run_id=None) -> None:
    mac = norm(mac)
    if not mac:
        return
    h = conn.execute("SELECT mac, mac_set, device_type FROM hosts WHERE id=?", (host_id,)).fetchone()
    if not h:
        return
    now = _now()
    known = conn.execute("SELECT COUNT(*) FROM host_macs WHERE host_id=?", (host_id,)).fetchone()[0]
    if not known and norm(h["mac"]):          # a device from before v0.34.0, or a MAC you typed: that's the start
        conn.execute("INSERT OR IGNORE INTO host_macs (host_id, mac, first_seen, last_seen) VALUES (?,?,?,?)",
                     (host_id, norm(h["mac"]), now, now))
        known = 1
    if conn.execute("SELECT 1 FROM host_macs WHERE host_id=? AND mac=?", (host_id, mac)).fetchone():
        conn.execute("UPDATE host_macs SET last_seen=?, vendor=COALESCE(?, vendor) WHERE host_id=? AND mac=?",
                     (now, vendor, host_id, mac))
    else:
        if known >= MAX_PER_HOST:            # keep the table small: drop the longest-unseen extra
            conn.execute("""DELETE FROM host_macs WHERE rowid IN (SELECT rowid FROM host_macs
                            WHERE host_id=? AND mac<>COALESCE(?, '') ORDER BY last_seen LIMIT ?)""",
                         (host_id, norm(h["mac"]), known - MAX_PER_HOST + 1))
        conn.execute("INSERT INTO host_macs (host_id, mac, vendor, first_seen, last_seen) VALUES (?,?,?,?,?)",
                     (host_id, mac, vendor, now, now))
        if known:                            # the very first MAC of a device is its baseline, not a change
            old = norm(h["mac"])
            if _handed_over(conn, host_id, ip, old, now):
                # S-55: the previous device's lease ran out and another one has the address now
                from . import identity
                if identity.seen_before(conn, ip, mac, None):   # a device Boltarr knows: a note, no alert
                    changes.record(conn, ip, "address_reused", old=old, new=mac, run_id=run_id)
                else:                                           # never seen before: a NEW device (alerts)
                    changes.record(conn, ip, "host_new", old=old, new=None, run_id=run_id)
            else:                            # within the lease: two cards at one address — as before
                kind = "mac_changed" if old and not is_local(old) and not is_local(mac) else "mac_added"
                changes.record(conn, ip, kind, old=old, new=mac, run_id=run_id)
        _check_shared(conn, host_id, ip, mac, h["device_type"], run_id)
    _update_primary(conn, host_id)


def _handed_over(conn, host_id, ip, old, now):
    """S-55: did this (DHCP) address change hands? The previous MAC was last seen longer ago than the
    network's lease → the router may have given the address to someone else. False on a fixed address
    or within the lease (then two cards at one address is worth telling, as before)."""
    if not old:
        return False
    from .changes import classify_host
    from .identity import lease_for
    h = conn.execute("SELECT static_override FROM hosts WHERE id=?", (host_id,)).fetchone()
    subnets = [dict(s) for s in conn.execute("SELECT cidr, dhcp_start, dhcp_end, dhcp_lease_s FROM subnets")]
    if not h or classify_host(ip, subnets, h["static_override"]) != "dynamic":
        return False
    r = conn.execute("SELECT last_seen FROM host_macs WHERE host_id=? AND mac=?", (host_id, old)).fetchone()
    return bool(r and r["last_seen"] and _ts(now) - _ts(r["last_seen"]) > lease_for(ip, subnets))


def _check_shared(conn, host_id, ip, mac, device_type, run_id) -> None:
    others = conn.execute("""SELECT h.id, h.ip, h.device_type FROM host_macs m JOIN hosts h ON h.id = m.host_id
                             WHERE m.mac=? AND m.host_id<>?""", (mac, host_id)).fetchall()
    if not others:
        return
    # A MAC turning up on another device ends any "it's one machine" note that includes it
    conn.execute("UPDATE hosts SET conflict_ack=NULL, conflict_ack_at=NULL, conflict_ack_by=NULL "
                 "WHERE conflict_ack LIKE ?", (f"%{mac}%",))
    if (device_type or "").lower() not in ROUTER_TYPES:
        return
    holder = next((o for o in others if (o["device_type"] or "").lower() not in NETWORK_TYPES), None)
    if holder:
        changes.record(conn, ip, "mac_shared", old=holder["ip"], new=mac, run_id=run_id)
        changes.alert_event(conn, ip, "mac_shared",
                            f"{ip} (your router) is answering with the network card of {holder['ip']} ({mac}). "
                            "Something may be pretending to be your router. If you didn't set this up, "
                            "find that device and unplug it.")


def _update_primary(conn, host_id: int) -> None:
    h = conn.execute("SELECT mac, mac_set, vendor_set FROM hosts WHERE id=?", (host_id,)).fetchone()
    if not h or h["mac_set"]:
        return                                # a MAC you typed always stays
    rows = [dict(r) for r in conn.execute("SELECT mac, vendor, last_seen FROM host_macs WHERE host_id=?", (host_id,))]
    if not rows:
        return
    newest = max(_ts(r["last_seen"]) for r in rows)
    recent = [r for r in rows if _ts(r["last_seen"]) >= newest - RECENT]
    pool = [r for r in recent if not is_local(r["mac"])] or recent
    cur = norm(h["mac"])
    if any(r["mac"] == cur for r in pool):
        return                                # a tie keeps the current one
    best = max(pool, key=lambda r: _ts(r["last_seen"]))
    if best["vendor"] and not h["vendor_set"]:
        conn.execute("UPDATE hosts SET mac=?, vendor=?, net_vendor=? WHERE id=?",
                     (best["mac"], best["vendor"], best["vendor"], host_id))
    else:
        conn.execute("UPDATE hosts SET mac=? WHERE id=?", (best["mac"], host_id))


def set_typed(conn, host_id: int, mac: Optional[str]) -> None:
    """Edit/Add Host: a MAC you type is the primary until you empty the field."""
    m = norm(mac)
    if m:
        now = _now()
        conn.execute("INSERT OR IGNORE INTO host_macs (host_id, mac, first_seen, last_seen) VALUES (?,?,?,?)",
                     (host_id, m, now, now))
        conn.execute("UPDATE hosts SET mac=?, mac_set=1 WHERE id=?", (m, host_id))
    else:
        conn.execute("UPDATE hosts SET mac_set=0 WHERE id=?", (host_id,))
        _update_primary(conn, host_id)


def other_macs(conn, host_ids: Optional[list] = None) -> dict:
    """{host_id: [{mac, vendor, local, last_seen}]} — every known MAC except the primary.
    v0.45.2/S-55: on a changing (DHCP) address, only MACs seen within ONE LEASE of the address's newest
    sighting (the network's lease time, 24 h when not set): an older one belonged to whoever had the
    address before, not to this device."""
    from .changes import classify_host
    from .identity import lease_for
    subnets = [dict(s) for s in conn.execute("SELECT cidr, dhcp_start, dhcp_end, dhcp_lease_s FROM subnets")]
    newest = {r[0]: _ts(r[1]) for r in conn.execute("SELECT host_id, MAX(last_seen) FROM host_macs GROUP BY host_id")
              if r[1]}
    hq = "SELECT id, ip, static_override FROM hosts"
    if host_ids is not None:                       # the device panel asks for one: classify only that one
        hq += f" WHERE id IN ({','.join('?' * len(host_ids))})" if host_ids else " WHERE 0"
    dyn = {r["id"]: lease_for(r["ip"], subnets) for r in conn.execute(hq, list(host_ids or []))
           if classify_host(r["ip"], subnets, r["static_override"]) == "dynamic"}
    q = """SELECT m.host_id, m.mac, m.vendor, m.last_seen FROM host_macs m JOIN hosts h ON h.id = m.host_id
           WHERE m.mac <> COALESCE(UPPER(h.mac), '')"""
    args: list = []
    if host_ids is not None:
        if not host_ids:
            return {}
        q += f" AND m.host_id IN ({','.join('?' * len(host_ids))})"
        args = list(host_ids)
    out: dict = {}
    for r in conn.execute(q + " ORDER BY m.last_seen DESC", args):
        if r["host_id"] in dyn and r["host_id"] in newest and _ts(r["last_seen"]) < newest[r["host_id"]] - dyn[r["host_id"]]:
            continue
        out.setdefault(r["host_id"], []).append({"mac": r["mac"], "vendor": r["vendor"],
                                                 "local": is_local(r["mac"]), "last_seen": r["last_seen"]})
    return out


def conflict_of(row) -> Optional[dict]:
    """The possible-IP-conflict state of a hosts row (None when there's nothing to show)."""
    if not row["conflict_macs"] or (row["conflict_count"] or 0) < 2:
        return None
    return {"macs": row["conflict_macs"].split(","), "since": row["conflict_since"],
            "acked": row["conflict_ack"] == row["conflict_macs"], "ack_at": row["conflict_ack_at"],
            "ack_by": row["conflict_ack_by"]}


# ── Upgrade: learn from history (once per database, and after a restore) ──────

def seed_from_history(conn) -> int:
    """Devices whose MAC flipped back and forth before v0.34.0 (A→B→A at least twice)
    between one real card and one made-up MAC go quiet at once. Two real cards that
    took turns are NOT learned (that's what a real conflict looks like); a MAC that is
    another device's MAC is never learned."""
    if conn.execute("SELECT 1 FROM app_meta WHERE k='host_macs_seeded'").fetchone():
        return 0
    now = _now()
    for r in conn.execute("SELECT id, mac FROM hosts WHERE mac IS NOT NULL AND mac <> ''").fetchall():
        if norm(r["mac"]):
            conn.execute("INSERT OR IGNORE INTO host_macs (host_id, mac, first_seen, last_seen) VALUES (?,?,?,?)",
                         (r["id"], norm(r["mac"]), now, now))
    learned: dict = {}
    pairs: dict = {}
    for e in conn.execute("SELECT ip, old_value, new_value FROM change_events WHERE type='mac_changed' ORDER BY id"):
        a, b = norm(e["old_value"]), norm(e["new_value"])
        if a and b and a != b:
            pairs.setdefault((e["ip"], frozenset((a, b))), []).append((a, b))
    for (ip, pair), flips in pairs.items():
        if len(flips) < 3 or len({f for f in flips}) < 2:      # A→B, B→A, A→B: back and forth at least twice
            continue
        if sum(1 for m in pair if is_local(m)) != 1:          # only one real card + one made-up MAC
            continue
        h = conn.execute("SELECT id FROM hosts WHERE ip=?", (ip,)).fetchone()
        if not h:
            continue
        if any(conn.execute("SELECT 1 FROM hosts WHERE UPPER(mac)=? AND id<>?", (m, h["id"])).fetchone() for m in pair):
            continue
        for m in pair:
            if conn.execute("INSERT OR IGNORE INTO host_macs (host_id, mac, first_seen, last_seen) "
                            "VALUES (?,?,?,?)", (h["id"], m, now, now)).rowcount:
                learned.setdefault(ip, []).append(m)
        _update_primary(conn, h["id"])
    for ip, ms in learned.items():
        changes.record(conn, ip, "mac_added", old=None, new=", ".join(ms))
    conn.execute("INSERT OR REPLACE INTO app_meta (k, v) VALUES ('host_macs_seeded', '1')")
    conn.commit()
    return sum(len(v) for v in learned.values())


# ── arp-scan: every answer to one question ────────────────────────────────────

_ARP_LINE = re.compile(r"^(\d{1,3}(?:\.\d{1,3}){3})\s+([0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){5})\b")
_OUT_MAX = 2 * 1024 * 1024
_warned_missing = False


def available() -> bool:
    return shutil.which("arp-scan") is not None


def _attached() -> list:
    """[(interface, network)] for IPv4 networks this machine is directly attached to."""
    out = []
    try:
        for line in open("/proc/net/route").read().splitlines()[1:]:
            f = line.split()
            if len(f) < 8 or f[2] != "00000000" or not int(f[3], 16) & 1:   # no gateway, route up
                continue
            dest = ipaddress.IPv4Address(int(f[1], 16).to_bytes(4, "little"))
            mask = ipaddress.IPv4Address(int(f[7], 16).to_bytes(4, "little"))
            net = ipaddress.ip_network(f"{dest}/{mask}", strict=False)
            if net.prefixlen > 0:
                out.append((f[0], net))
    except Exception:
        pass
    return out


def _targets(swept: list) -> list:
    """[(interface, network)] to ask: Boltarr's swept subnets that are directly attached,
    at most 4096 addresses each (never --localnet, never routed subnets)."""
    from .scanner import PN_MAX_ADDRESSES
    att, out = _attached(), []
    for s in swept:
        if s.version != 4:
            continue
        for iface, net in att:
            target = s if s.subnet_of(net) else net if net.subnet_of(s) else None
            if target is not None and target.num_addresses <= PN_MAX_ADDRESSES and (iface, target) not in out:
                out.append((iface, target))
    return out


def parse(text: str, target) -> dict:
    """{ip: [macs]} from arp-scan output — only well-formed lines for addresses we asked about."""
    found: dict = {}
    for line in text.splitlines()[:20000]:
        m = _ARP_LINE.match(line.strip())
        if not m:
            continue
        try:
            ip = ipaddress.ip_address(m.group(1))
        except ValueError:
            continue
        mac = norm(m.group(2))
        if ip in target and mac and mac not in found.setdefault(str(ip), []):
            found[str(ip)].append(mac)
    return found


def collect(swept: list) -> Optional[dict]:
    """{ip: [macs]} — every MAC that answered, per address. None when arp-scan isn't installed."""
    global _warned_missing
    if not available():
        if not _warned_missing:
            print("[liveness] arp-scan isn't installed: the IP-conflict check is off")
            _warned_missing = True
        return None
    found: dict = {}
    for iface, target in _targets(swept):
        if not re.fullmatch(r"[A-Za-z0-9_.@:-]{1,32}", iface):
            continue
        try:
            proc = subprocess.run(["arp-scan", "--plain", "--quiet", "--retry=1", "--timeout=500",
                                   "-I", iface, str(target)], capture_output=True, timeout=90)
            from . import problems
            problems.resolve("liveness", key=f"liveness:arpscan:{target}")
            for ip, ms in parse(proc.stdout[:_OUT_MAX].decode("utf-8", "replace"), target).items():
                found.setdefault(ip, [])
                found[ip] += [m for m in ms if m not in found[ip]]
        except Exception as e:
            from . import problems
            problems.note("liveness", "arpscan", f"IP-conflict check of {target} failed", str(e) or type(e).__name__,
                          key=f"liveness:arpscan:{target}")
    return found


def conflict_round(conn, host_id: int, ip: str, macs: list) -> None:
    """One arp-scan answer set for a device: two or more real cards answering
    together in 2 sweeps in a row = possible IP conflict (one push, under the
    MAC-change alert switch). Anything else ends the warning."""
    real = sorted(m for m in macs if not is_local(m))
    h = conn.execute("SELECT conflict_macs, conflict_count, conflict_ack FROM hosts WHERE id=?", (host_id,)).fetchone()
    if len(real) >= 2:
        key = ",".join(real)
        n = (h["conflict_count"] or 0) + 1 if h["conflict_macs"] == key else 1
        conn.execute("UPDATE hosts SET conflict_macs=?, conflict_count=?, "
                     "conflict_since=CASE WHEN conflict_macs=? THEN conflict_since ELSE ? END WHERE id=?",
                     (key, n, key, _now(), host_id))
        if n == 2 and key != (h["conflict_ack"] or ""):
            changes.record(conn, ip, "ip_conflict", new=" + ".join(real))
            changes.alert_event(conn, ip, "ip_conflict",
                                f"Possible IP conflict on {ip}: two network cards answer at once ({', '.join(real)}).")
    elif h["conflict_macs"]:
        conn.execute("UPDATE hosts SET conflict_macs=NULL, conflict_count=0, conflict_since=NULL WHERE id=?", (host_id,))
