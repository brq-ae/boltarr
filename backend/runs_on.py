"""S-44: which machine a container or VM runs on (debate 2026-12-19, owner-approved).

ONE stored thing: a Virtual link with connections.runs_on = 1 means "dst runs on src". Drawing a
Virtual link between a container/VM and another device sets it; "Which machine is this on?" in the
panel draws the link. A partial unique index keeps one host per container/VM.

Rules:
- Only a container or a VM can run on something ("child"). Any device except a container can be
  a host; a VM can host containers. No loops.
- Direction: the container/VM end is the child. Both ends container/VM (Docker in a VM) → the
  caller says which (the browser asks once).
- Old Virtual links are never reinterpreted silently: candidates() lists the clear ones for a
  one-time offer, adopt() marks the ones the user ticked.
- links point at IP addresses (like every link in Boltarr): a container recreated with a new IP
  is a new device; Forget cleans up the old one.
"""
from . import device_types

CHILD_TYPES = {"container", "vm"}


class RunsOnError(ValueError):
    pass


def runs_on_map(conn) -> dict:
    """{child_ip: host_ip} for every container/VM whose host is known (one query)."""
    return {r["dst_ip"]: r["src_ip"] for r in conn.execute("SELECT src_ip, dst_ip FROM connections WHERE runs_on=1")}


def children_map(conn) -> dict:
    """{host_ip: [child_ip, …]}."""
    out: dict = {}
    for child, host in runs_on_map(conn).items():
        out.setdefault(host, []).append(child)
    return out


def _type(conn, ip):
    r = conn.execute("SELECT device_type FROM hosts WHERE ip=?", (ip,)).fetchone()
    return None if r is None else (r["device_type"] or "unknown")


def check(conn, child_ip: str, host_ip: str) -> None:
    if child_ip == host_ip:
        raise RunsOnError("A device can't run on itself")
    ct, ht = _type(conn, child_ip), _type(conn, host_ip)
    if ct is None or ht is None:
        raise RunsOnError("That device isn't in Boltarr")
    if ct not in CHILD_TYPES:
        raise RunsOnError("Only containers and VMs run on another machine. Set this device's type to Container or VM first")
    if ht == "container":
        raise RunsOnError("A container can't host other devices. Pick the machine it runs on")
    parents = runs_on_map(conn)
    seen, at = set(), host_ip                    # no loops: the host mustn't (indirectly) run on the child
    while at in parents and at not in seen:
        seen.add(at)
        at = parents[at]
        if at == child_ip:
            raise RunsOnError("That would make a loop: that machine already runs on this one")


def set_runs_on(conn, child_ip: str, host_ip: str) -> int:
    """Make "child runs on host" the one Virtual link for this child. Returns the link id."""
    check(conn, child_ip, host_ip)
    conn.execute("DELETE FROM connections WHERE runs_on=1 AND dst_ip=?", (child_ip,))     # its old host
    row = conn.execute("SELECT id, src_ip FROM connections WHERE (src_ip=? AND dst_ip=?) OR (src_ip=? AND dst_ip=?)",
                       (host_ip, child_ip, child_ip, host_ip)).fetchone()
    if row:                                       # a link between them already: it becomes the "runs on"
        conn.execute("UPDATE connections SET src_ip=?, dst_ip=?, type='virtual', runs_on=1 WHERE id=?",
                     (host_ip, child_ip, row["id"]))
        return row["id"]
    return conn.execute("INSERT INTO connections (src_ip, dst_ip, type, runs_on) VALUES (?, ?, 'virtual', 1)",
                        (host_ip, child_ip)).lastrowid


def clear(conn, child_ip: str) -> bool:
    return conn.execute("DELETE FROM connections WHERE runs_on=1 AND dst_ip=?", (child_ip,)).rowcount > 0


def child_end(conn, a: str, b: str):
    """For a Virtual link between a and b: (child, host) when that's clear — exactly one end is a
    container/VM, or a container and a VM (Docker in a VM). Two VMs: None (the user says which)."""
    ta, tb = _type(conn, a), _type(conn, b)
    ca, cb = ta in CHILD_TYPES, tb in CHILD_TYPES
    if ca and not cb:
        return a, b
    if cb and not ca:
        return b, a
    if {ta, tb} == {"container", "vm"}:              # a container can't host: it runs on the VM
        return (a, b) if ta == "container" else (b, a)
    return None


def note_link(conn, link_id: int) -> None:
    """A Virtual link drawn on the map between a container/VM and another device becomes its "runs on"
    (when it has none yet); a link that stops being Virtual stops meaning "runs on"."""
    c = conn.execute("SELECT id, src_ip, dst_ip, type, runs_on FROM connections WHERE id=?", (link_id,)).fetchone()
    if not c:
        return
    if c["type"] != "virtual":
        if c["runs_on"]:
            conn.execute("UPDATE connections SET runs_on=0 WHERE id=?", (link_id,))
        return
    if c["runs_on"]:
        return
    pair = child_end(conn, c["src_ip"], c["dst_ip"])
    if not pair:
        return
    child, host = pair
    if child in runs_on_map(conn):
        return                                    # it already has a host: the new link stays a plain link
    try:
        check(conn, child, host)
    except RunsOnError:
        return
    conn.execute("UPDATE connections SET src_ip=?, dst_ip=?, runs_on=1 WHERE id=?", (host, child, link_id))


def host_choices(conn, child_ip: str) -> list:
    """Every device that could be the machine, as ONE list — never a guess, nothing pre-picked
    (S-44 follow-up debate, owner chose E). Relevant machines first, each with a plain fact:
      1. a service on it checks this device's address (its Container IP): "Plex here checks this address"
      2. it already runs containers/VMs in this device's network, most first: "runs 6 in this network"
      3. servers, NAS boxes and VMs, then everything else (by name)."""
    rows = [dict(r) for r in conn.execute(
        "SELECT id, ip, hostname, hostname_set, device_type, online FROM hosts WHERE ip != ? AND ip NOT LIKE 'node-%'", (child_ip,))]
    rows = [r for r in rows if (r["device_type"] or "unknown") != "container"]
    checks: dict = {}
    for r in conn.execute("SELECT host_id, name FROM services WHERE container_ip=? ORDER BY name", (child_ip,)):
        checks.setdefault(r["host_id"], r["name"])
    net = child_ip.rsplit(".", 1)[0] + "." if child_ip.count(".") == 3 else None
    here: dict = {}
    if net:
        for child, host in runs_on_map(conn).items():
            if child.startswith(net) and child != child_ip:
                here[host] = here.get(host, 0) + 1
    first = {"server", "nas", "vm"}
    for r in rows:
        r["checks"], r["here"] = checks.get(r["id"]), here.get(r["ip"], 0)
        r["note"] = (f"{r['checks']} here checks this address" if r["checks"]
                     else f"runs {r['here']} in this network" if r["here"] else "")
    rows.sort(key=lambda r: (0 if r["checks"] else 1, -r["here"], 0 if r["device_type"] in first else 1,
                             (r["hostname"] or r["ip"]).lower()))
    return rows


def candidates(conn) -> list:
    """Old Virtual links that look like "a container/VM on its host" (for the one-time offer)."""
    have = runs_on_map(conn)
    out = []
    for c in conn.execute("SELECT id, src_ip, dst_ip FROM connections WHERE type='virtual' AND runs_on=0"):
        pair = child_end(conn, c["src_ip"], c["dst_ip"])
        if pair and pair[0] not in have:
            out.append({"id": c["id"], "child": pair[0], "host": pair[1]})
    return out


def adopt(conn, ids) -> int:
    n = 0
    wanted = {int(i) for i in ids}
    for c in candidates(conn):
        if c["id"] in wanted and c["child"] not in runs_on_map(conn):
            try:
                check(conn, c["child"], c["host"])
            except RunsOnError:
                continue
            conn.execute("UPDATE connections SET src_ip=?, dst_ip=?, runs_on=1 WHERE id=?", (c["host"], c["child"], c["id"]))
            n += 1
    return n


def type_changed(conn, ip: str) -> None:
    """After a device's type changes: a device that's no longer a container/VM stops "running on"
    anything, and a container can't host — those links stay on the map as plain Virtual links."""
    t = _type(conn, ip)
    if t is None:
        return
    if t not in CHILD_TYPES:
        conn.execute("UPDATE connections SET runs_on=0 WHERE runs_on=1 AND dst_ip=?", (ip,))
    if t == "container":
        conn.execute("UPDATE connections SET runs_on=0 WHERE runs_on=1 AND src_ip=?", (ip,))


def before_merge(conn, keep_ip: str, gone_ip: str) -> None:
    """Merging two devices: if both have a host, the kept one's wins (one host each)."""
    if conn.execute("SELECT 1 FROM connections WHERE runs_on=1 AND dst_ip=?", (keep_ip,)).fetchone():
        conn.execute("UPDATE connections SET runs_on=0 WHERE runs_on=1 AND dst_ip=?", (gone_ip,))


def is_child_type(t) -> bool:
    return (t or "unknown") in CHILD_TYPES


# The type list's "always on" group includes container and VM (device_types.py)
assert CHILD_TYPES <= device_types.ALWAYS_ON
