"""S-53: fold a device's old address rows into its current row (debate 2026-12-29 + owner decisions;
plan S-53 in the planner). Boltarr keeps one row per ADDRESS; a phone that moves address leaves old
rows behind (identity.moved() marks them "moved to …"). A fold:
  1. copies the old row's history to the device's current row (or, "start fresh", keeps none of it),
  2. writes a snapshot to fold_log (the Undo, 90 days),
  3. DELETES the old row, so the next device that gets that address starts clean,
all in ONE transaction. Never merge_host (an alias on a DHCP address would swallow the next device)
and never blank-in-place. SSH access stored for the address is always cleared (a new device there
must not inherit keys). change_events stay (they are the address's own log) + a divider event.
"""
import json
from datetime import datetime, timedelta, timezone

UNDO_DAYS = 90
GRACE = timedelta(days=7)
MODES = ("fold", "remove")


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


def _rows(conn, sql, args=()):
    return [dict(r) for r in conn.execute(sql, args)]


# ── Which rows, and are they "plain"? ──────────────────────────────────────────────────────────
def _yours(conn, h) -> list[str]:
    """What on this old row is the owner's own work (a reason not to fold it automatically)."""
    why = []
    if h["hostname_set"]:
        why.append("a name you typed")
    if (h["notes"] or "").strip():
        why.append("notes")
    if h["favourite"]:
        why.append("a favourite star")
    if conn.execute("SELECT 1 FROM services WHERE host_id=? LIMIT 1", (h["id"],)).fetchone():
        why.append("services you monitor")
    if conn.execute("SELECT 1 FROM connections WHERE src_ip=? OR dst_ip=? LIMIT 1", (h["ip"], h["ip"])).fetchone():
        why.append("links on the map")
    if conn.execute("SELECT 1 FROM host_aliases WHERE host_id=? LIMIT 1", (h["id"],)).fetchone():
        why.append("extra addresses")
    if conn.execute("SELECT 1 FROM ssh_access WHERE host_ip=? LIMIT 1", (h["ip"],)).fetchone() \
            or conn.execute("SELECT 1 FROM ssh_installs WHERE host_id=? LIMIT 1", (h["id"],)).fetchone() \
            or conn.execute("SELECT 1 FROM ssh_found_keys WHERE host_id=? LIMIT 1", (h["id"],)).fetchone():
        why.append("SSH keys")
    if h["public"]:
        why.append("a place on the status page")
    return why


def _proof(conn, old, cur, lease, now) -> list[str]:
    """Extra proof (beyond moved()) that this old row really is this device, for an AUTOMATIC fold.
    Empty list = proven; otherwise the reasons it isn't (the row is left alone)."""
    miss = []
    mac = (old["mac"] or "").upper()
    if not mac or not conn.execute("SELECT 1 FROM host_macs WHERE host_id=? AND upper(mac)=?", (cur["id"], mac)).fetchone():
        miss.append("the device's own MAC list doesn't confirm it")
    if (cur["last_seen"] or "") <= (old["last_seen"] or ""):
        miss.append("the device hasn't been seen at its new address since")
    mine = conn.execute("SELECT last_seen FROM host_macs WHERE host_id=? AND upper(mac)=?", (old["id"], mac)).fetchone()
    if mine and conn.execute("SELECT 1 FROM host_macs WHERE host_id=? AND upper(mac)!=? AND last_seen > ?",
                             (old["id"], mac, mine["last_seen"])).fetchone():
        miss.append("another device answered at the old address after it left")
    seen = _parse(old["last_seen"])
    if not seen or now - seen < lease + GRACE:
        miss.append("still within the lease time + 7 days")
    return miss


def candidates(conn, now=None) -> list[dict]:
    """Every old row moved() found, with what folding it would do and whether it's plain + proven."""
    from . import identity
    from .changes import classify_host  # noqa: F401  (moved() uses it)
    now = now or _now()
    subnets = [dict(s) for s in conn.execute("SELECT cidr, dhcp_start, dhcp_end, dhcp_lease_s FROM subnets")]
    out = []
    for old_ip, cur_ip in identity.moved(conn, subnets).items():
        old = conn.execute("SELECT * FROM hosts WHERE ip=?", (old_ip,)).fetchone()
        cur = conn.execute("SELECT * FROM hosts WHERE ip=?", (cur_ip,)).fetchone()
        if not old or not cur:
            continue
        old, cur = dict(old), dict(cur)
        yours = _yours(conn, old)
        proof = _proof(conn, old, cur, identity.lease_for(old_ip, subnets), now)
        out.append({"ip": old_ip, "into": cur_ip, "into_id": cur["id"], "id": old["id"],
                    "into_name": cur["hostname"] or cur["net_hostname"] or cur_ip,
                    "name": old["hostname"] or old["net_hostname"] or "", "last_seen": old["last_seen"],
                    "yours": yours, "proof_missing": proof, "auto_ok": not yours and not proof})
    out.sort(key=lambda c: (c["into"], c["ip"]))
    return out


# ── The fold itself ────────────────────────────────────────────────────────────────────────────
def fold(conn, old_ip: str, into_ip: str | None, how: str, mode: str = "fold") -> int:
    """Fold (or, mode "remove", just remove) one old address row. ONE transaction; returns the
    fold_log id. The caller decides it's allowed (moved() / owner's click)."""
    if mode not in MODES:
        raise ValueError("unknown mode")
    old = conn.execute("SELECT * FROM hosts WHERE ip=?", (old_ip,)).fetchone()
    if not old:
        raise LookupError(f"{old_ip} isn't in Boltarr")
    old = dict(old)
    cur = None
    if mode == "fold":
        cur = conn.execute("SELECT * FROM hosts WHERE ip=?", (into_ip,)).fetchone()
        if not cur or cur["id"] == old["id"]:
            raise LookupError("the device to fold into isn't in Boltarr")
        cur = dict(cur)
    oid = old["id"]
    now = _now()
    snap = {
        "host": old,
        "events": _rows(conn, "SELECT * FROM host_events WHERE host_id=?", (oid,)),
        "names": _rows(conn, "SELECT * FROM name_history WHERE host_id=?", (oid,)),
        "macs": _rows(conn, "SELECT * FROM host_macs WHERE host_id=?", (oid,)),
        "ports": _rows(conn, "SELECT * FROM ports WHERE host_id=?", (oid,)),
        "aliases": _rows(conn, "SELECT * FROM host_aliases WHERE host_id=?", (oid,)),
        "services": _rows(conn, "SELECT * FROM services WHERE host_id=?", (oid,)),
        "llm": _rows(conn, "SELECT id FROM llm_analyses WHERE host_id=?", (oid,)),
        "ssh_access": _rows(conn, "SELECT * FROM ssh_access WHERE host_ip=?", (old_ip,)),
        # what the device reported about its SSH keys (v0.48.1: kept through a fold and its Undo)
        "ssh_installs": _rows(conn, "SELECT * FROM ssh_installs WHERE host_id=?", (oid,)),
        "ssh_install_keys": _rows(conn, "SELECT k.* FROM ssh_install_keys k JOIN ssh_installs i ON i.id = k.install_id "
                                        "WHERE i.host_id=?", (oid,)),
        "ssh_found_keys": _rows(conn, "SELECT * FROM ssh_found_keys WHERE host_id=?", (oid,)),
        "ssh_key_marks": _rows(conn, "SELECT * FROM ssh_key_marks WHERE host_id=?", (oid,)),
        "connections": _rows(conn, "SELECT * FROM connections WHERE src_ip=? OR dst_ip=?", (old_ip, old_ip)),
        "windows": _rows(conn, "SELECT id, host_ids FROM maintenance_windows WHERE state != 'done' AND host_ids LIKE ?",
                         (f"%{oid}%",)),
        "moved": {},
    }
    try:
        conn.execute("SAVEPOINT fold")
        mv = snap["moved"]
        if mode == "fold":
            cid = cur["id"]
            snap["into_before"] = {k: cur[k] for k in ("hostname", "hostname_set", "notes", "favourite", "device_type")}
            # outage history from before the device appeared at its current address (no fake outages)
            mv["events"] = [r[0] for r in conn.execute("SELECT id FROM host_events WHERE host_id=? AND ts < ?",
                                                       (oid, cur["first_seen"] or _ts(now)))]
            if mv["events"]:
                conn.execute(f"UPDATE host_events SET host_id=?, folded_from=? WHERE id IN ({','.join('?' * len(mv['events']))})",
                             [cid, oid, *mv["events"]])
            mv["names"] = [r["id"] for r in snap["names"]]
            conn.execute("UPDATE name_history SET host_id=?, folded_from=? WHERE host_id=?", (cid, oid, oid))
            until = _ts(_parse(old["last_seen"]) or now)
            added = []
            for nm, why in ((old["net_hostname"], f"at {old_ip}"),
                            (old["hostname"] if old["hostname_set"] else None, f"your name at {old_ip}")):
                if nm and nm not in (cur["hostname"], cur["net_hostname"]):
                    added.append(conn.execute("INSERT INTO name_history (host_id, name, until, why, folded_from) VALUES (?,?,?,?,?)",
                                              (cid, nm, until, why, oid)).lastrowid)
            mv["added_names"] = added
            # your typed name / type: the current row wins; if it has none, it takes the old one
            if old["hostname_set"] and not cur["hostname_set"]:
                conn.execute("UPDATE hosts SET hostname=?, hostname_set=1 WHERE id=?", (old["hostname"], cid))
            if (old["notes"] or "").strip() and (old["notes"] or "").strip() != (cur["notes"] or "").strip():
                day = (_parse(old["last_seen"]) or now).strftime("%-d %b")
                block = f"From {old_ip} ({day}): {old['notes'].strip()}"
                conn.execute("UPDATE hosts SET notes=? WHERE id=?",
                             (((cur["notes"] or "").rstrip() + "\n\n" + block).strip(), cid))
            if old["favourite"] and not cur["favourite"]:
                conn.execute("UPDATE hosts SET favourite=1 WHERE id=?", (cid,))
            # the one MAC that proves it's the same device (the address's other MACs were other devices)
            mac = (old["mac"] or "").upper()
            row = next((m for m in snap["macs"] if (m["mac"] or "").upper() == mac), None)
            if mac:
                conn.execute("INSERT OR IGNORE INTO host_macs (host_id, mac, vendor, first_seen, last_seen) VALUES (?,?,?,?,?)",
                             (cid, mac, row["vendor"] if row else old["vendor"], (row or {}).get("first_seen") or old["first_seen"],
                              (row or {}).get("last_seen") or old["last_seen"]))
                if row and row["first_seen"]:
                    conn.execute("UPDATE host_macs SET first_seen=MIN(COALESCE(first_seen, ?), ?) WHERE host_id=? AND upper(mac)=?",
                                 (row["first_seen"], row["first_seen"], cid, mac))
            # ports you added by hand; services; AI analyses
            mv["ports"] = []
            for p in snap["ports"]:
                if p["manual"] and conn.execute("INSERT OR IGNORE INTO ports (host_id, port, protocol, state, service, version, manual) "
                                                "VALUES (?,?,?,?,?,?,1)", (cid, p["port"], p["protocol"], p["state"], p["service"],
                                                                            p["version"])).rowcount:
                    mv["ports"].append([p["port"], p["protocol"]])
            mv["services"] = [s["id"] for s in snap["services"]]
            conn.execute("UPDATE services SET host_id=? WHERE host_id=?", (cid, oid))
            mv["llm"] = [r["id"] for r in snap["llm"]]
            conn.execute("UPDATE llm_analyses SET host_id=? WHERE host_id=?", (cid, oid))
            # SSH: the keys are on the machine, which now answers at the current address.
            # Reports move per user unless the current row has its own (newer) report for that user.
            mv["ssh_installs"] = []
            for i in snap["ssh_installs"]:
                if not conn.execute("SELECT 1 FROM ssh_installs WHERE host_id=? AND username=?", (cid, i["username"])).fetchone():
                    conn.execute("UPDATE ssh_installs SET host_id=? WHERE id=?", (cid, i["id"]))
                    mv["ssh_installs"].append([i["id"], i["done_at"]])
                    conn.execute("UPDATE OR IGNORE ssh_found_keys SET host_id=? WHERE host_id=? AND username=?", (cid, oid, i["username"]))
            mv["ssh_found_keys"] = [r[0] for r in conn.execute("SELECT id FROM ssh_found_keys WHERE host_id=? AND id IN (%s)"
                                    % ",".join("?" * len(snap["ssh_found_keys"])), (cid, *[r["id"] for r in snap["ssh_found_keys"]]))] \
                if snap["ssh_found_keys"] else []
            conn.execute("UPDATE OR IGNORE ssh_key_marks SET host_id=? WHERE host_id=?", (cid, oid))
            mv["ssh_key_marks"] = [r["id"] for r in snap["ssh_key_marks"]
                                   if conn.execute("SELECT 1 FROM ssh_key_marks WHERE id=? AND host_id=?", (r["id"], cid)).fetchone()]
            # the keys you planned for the old address follow the device
            mv["ssh_access"] = []
            for a in snap["ssh_access"]:
                cur_a = conn.execute("INSERT OR IGNORE INTO ssh_access (ssh_key_id, host_ip, username) VALUES (?,?,?)",
                                     (a["ssh_key_id"], into_ip, a["username"]))
                if cur_a.rowcount:
                    mv["ssh_access"].append(cur_a.lastrowid)
            # map links / runs-on: point them at the current address (the kept host's runs-on wins)
            from . import runs_on
            runs_on.before_merge(conn, into_ip, old_ip)
            for c in snap["connections"]:
                other = c["dst_ip"] if c["src_ip"] == old_ip else c["src_ip"]
                if other == into_ip or conn.execute("SELECT 1 FROM connections WHERE (src_ip=? AND dst_ip=?) OR (src_ip=? AND dst_ip=?)",
                                                    (into_ip, other, other, into_ip)).fetchone():
                    conn.execute("DELETE FROM connections WHERE id=?", (c["id"],))
                else:
                    col = "src_ip" if c["src_ip"] == old_ip else "dst_ip"
                    conn.execute(f"UPDATE connections SET {col}=? WHERE id=?", (into_ip, c["id"]))
            # planned maintenance that isn't over yet: the device is in it at its current row
            for w in snap["windows"]:
                ids = [int(x) for x in json.loads(w["host_ids"] or "[]")]
                if oid in ids:
                    new = list(dict.fromkeys(cid if x == oid else x for x in ids))
                    conn.execute("UPDATE maintenance_windows SET host_ids=? WHERE id=?", (json.dumps(new), w["id"]))
        else:
            conn.execute("DELETE FROM connections WHERE src_ip=? OR dst_ip=?", (old_ip, old_ip))
            for w in snap["windows"]:
                ids = [int(x) for x in json.loads(w["host_ids"] or "[]")]
                if oid in ids:
                    conn.execute("UPDATE maintenance_windows SET host_ids=? WHERE id=?",
                                 (json.dumps([x for x in ids if x != oid]), w["id"]))
        # always: no SSH keys planned for whoever gets this address next
        conn.execute("DELETE FROM ssh_access WHERE host_ip=?", (old_ip,))
        div = conn.execute("INSERT INTO change_events (ts, ip, type, old_value, new_value) VALUES (?,?,?,?,?)",
                           (now.isoformat(timespec="seconds"), old_ip, "address_folded", old_ip,
                            into_ip if mode == "fold" else None)).lastrowid
        snap["divider"] = div
        log = conn.execute("INSERT INTO fold_log (folded_at, old_ip, old_host_id, into_host_id, how, mode, snapshot) "
                           "VALUES (?,?,?,?,?,?,?)", (_ts(now), old_ip, oid, cur["id"] if cur else None, how, mode,
                                                      json.dumps(snap, default=str))).lastrowid
        conn.execute("DELETE FROM hosts WHERE id=?", (oid,))      # the rest hangs off it and goes too
        conn.execute("RELEASE fold")
    except Exception:
        conn.execute("ROLLBACK TO fold")
        conn.execute("RELEASE fold")
        raise
    return log


# ── Undo ───────────────────────────────────────────────────────────────────────────────────────
def _cols(conn, table):
    return [r[1] for r in conn.execute(f"PRAGMA table_info({table})")]


def _insert(conn, table, row):
    cols = [c for c in _cols(conn, table) if c in row]
    conn.execute(f"INSERT OR IGNORE INTO {table} ({','.join(cols)}) VALUES ({','.join('?' * len(cols))})",
                 [row[c] for c in cols])


def unfold(conn, log_id: int, now=None) -> dict:
    """Undo a fold (within 90 days). The old row comes back under its old id with everything that
    moved. If another device has the address now, the old row can't come back (one row per
    address): its history is taken back off the device and stays readable in the log."""
    now = now or _now()
    log = conn.execute("SELECT * FROM fold_log WHERE id=?", (log_id,)).fetchone()
    if not log:
        raise LookupError("No such fold")
    if log["undone_at"]:
        raise ValueError("Already undone")
    if now - (_parse(log["folded_at"]) or now) > timedelta(days=UNDO_DAYS):
        raise ValueError(f"Undo is kept for {UNDO_DAYS} days; this one is older")
    snap = json.loads(log["snapshot"])
    old, oid, cid = snap["host"], log["old_host_id"], log["into_host_id"]
    mv = snap.get("moved") or {}
    taken = conn.execute("SELECT id FROM hosts WHERE ip=?", (old["ip"],)).fetchone()
    conn.execute("SAVEPOINT unfold")
    try:
        if cid and log["mode"] == "fold":
            if mv.get("added_names"):
                conn.execute(f"DELETE FROM name_history WHERE id IN ({','.join('?' * len(mv['added_names']))})", mv["added_names"])
            before = snap.get("into_before") or {}
            cur = conn.execute("SELECT * FROM hosts WHERE id=?", (cid,)).fetchone()
            if cur:
                # put back only what the fold changed and you haven't changed since
                if old.get("hostname_set") and not before.get("hostname_set") and cur["hostname"] == old.get("hostname"):
                    conn.execute("UPDATE hosts SET hostname=?, hostname_set=? WHERE id=?",
                                 (before.get("hostname"), before.get("hostname_set") or 0, cid))
                if (cur["notes"] or "") != (before.get("notes") or "") and (cur["notes"] or "").startswith((before.get("notes") or "").rstrip()) \
                        and f"From {old['ip']} (" in (cur["notes"] or ""):
                    conn.execute("UPDATE hosts SET notes=? WHERE id=?", (before.get("notes"), cid))
                if old.get("favourite") and not before.get("favourite") and cur["favourite"]:
                    conn.execute("UPDATE hosts SET favourite=0 WHERE id=?", (cid,))
                for p, proto in mv.get("ports") or []:
                    conn.execute("DELETE FROM ports WHERE host_id=? AND port=? AND protocol=? AND manual=1", (cid, p, proto))
        if cid and mv.get("ssh_access"):
            conn.execute(f"DELETE FROM ssh_access WHERE id IN ({','.join('?' * len(mv['ssh_access']))})", mv["ssh_access"])
        if taken:
            # the address belongs to another device now: history leaves the device, stays in the log
            if cid:
                conn.execute("DELETE FROM host_events WHERE host_id=? AND folded_from=?", (cid, oid))
                conn.execute("DELETE FROM name_history WHERE host_id=? AND folded_from=?", (cid, oid))
            result = {"restored": False, "why": f"{old['ip']} now belongs to another device, so it can't come back "
                                                f"as its own row. Its name and notes are kept below."}
        else:
            _insert(conn, "hosts", old)
            if cid:
                conn.execute("UPDATE host_events SET host_id=?, folded_from=NULL WHERE host_id=? AND folded_from=?", (oid, cid, oid))
                conn.execute("UPDATE name_history SET host_id=?, folded_from=NULL WHERE host_id=? AND folded_from=?", (oid, cid, oid))
                if mv.get("services"):
                    conn.execute(f"UPDATE services SET host_id=? WHERE id IN ({','.join('?' * len(mv['services']))})", [oid, *mv["services"]])
                if mv.get("llm"):
                    conn.execute(f"UPDATE llm_analyses SET host_id=? WHERE id IN ({','.join('?' * len(mv['llm']))})", [oid, *mv["llm"]])
            moved_ev = set(mv.get("events") or [])
            for e in snap["events"]:
                if e["id"] not in moved_ev:
                    _insert(conn, "host_events", e)
            if cid:
                # SSH reports go back with the old row, unless the device has reported again since
                for iid, done in mv.get("ssh_installs") or []:
                    conn.execute("DELETE FROM ssh_installs WHERE id=? AND host_id=? AND done_at IS ?", (iid, cid, done))
                for t in ("ssh_found_keys", "ssh_key_marks"):
                    if mv.get(t):
                        conn.execute(f"DELETE FROM {t} WHERE host_id=? AND id IN ({','.join('?' * len(mv[t]))})", [cid, *mv[t]])
            for t in ("ssh_installs", "ssh_found_keys", "ssh_key_marks"):
                for r in snap.get(t) or []:
                    _insert(conn, t, r)
            back = {r[0] for r in conn.execute("SELECT id FROM ssh_installs WHERE host_id=?", (oid,))}
            for r in snap.get("ssh_install_keys") or []:            # only for reports that really came back
                if r["install_id"] in back and not conn.execute(
                        "SELECT 1 FROM ssh_install_keys WHERE install_id=? AND fingerprint=?", (r["install_id"], r["fingerprint"])).fetchone():
                    _insert(conn, "ssh_install_keys", r)
            for table in ("host_macs", "ports", "host_aliases", "ssh_access"):
                for r in snap["macs" if table == "host_macs" else "aliases" if table == "host_aliases" else table]:
                    _insert(conn, table, r)
            if not cid:
                for s in snap["services"]:
                    _insert(conn, "services", s)
            for c in snap["connections"]:
                conn.execute("DELETE FROM connections WHERE id=?", (c["id"],))
                _insert(conn, "connections", c)
            for w in snap["windows"]:
                conn.execute("UPDATE maintenance_windows SET host_ids=? WHERE id=?", (w["host_ids"], w["id"]))
            result = {"restored": True}
        if snap.get("divider"):
            conn.execute("DELETE FROM change_events WHERE id=?", (snap["divider"],))
        conn.execute("UPDATE fold_log SET undone_at=? WHERE id=?", (_ts(now), log_id))
        conn.execute("RELEASE unfold")
    except Exception:
        conn.execute("ROLLBACK TO unfold")
        conn.execute("RELEASE unfold")
        raise
    return result


def folds_into(conn, host_id: int, now=None) -> list[dict]:
    """For the device panel: what was folded into it (and can still be undone)."""
    now = now or _now()
    out = []
    for r in conn.execute("SELECT id, folded_at, old_ip, mode, undone_at, snapshot FROM fold_log WHERE into_host_id=? "
                          "ORDER BY id DESC LIMIT 20", (host_id,)):
        t = _parse(r["folded_at"]) or now
        snap = json.loads(r["snapshot"])
        h = snap.get("host") or {}
        out.append({"id": r["id"], "old_ip": r["old_ip"], "folded_at": r["folded_at"], "undone_at": r["undone_at"],
                    "undo_until": _ts(t + timedelta(days=UNDO_DAYS)), "can_undo": not r["undone_at"] and now - t <= timedelta(days=UNDO_DAYS),
                    "former": {"name": h.get("hostname") if h.get("hostname_set") else h.get("net_hostname"),
                               "notes": h.get("notes")} if r["undone_at"] else None})
    return out


# ── Settings + the daily job ───────────────────────────────────────────────────────────────────
def get_mode(conn) -> str:
    r = conn.execute("SELECT v FROM app_meta WHERE k='old_addresses'").fetchone()
    return r["v"] if r and r["v"] in MODES else "fold"


def asked(conn) -> bool:
    return bool(conn.execute("SELECT 1 FROM app_meta WHERE k='fold_asked'").fetchone())


def daily(conn, now=None) -> int:
    """The daily job: after the one-time question, fold (or remove) the plain, proven old rows.
    Also drops undo snapshots older than 90 days. Returns how many it did."""
    now = now or _now()
    conn.execute("DELETE FROM fold_log WHERE folded_at < ?", (_ts(now - timedelta(days=UNDO_DAYS + 1)),))
    conn.commit()
    if not asked(conn):
        return 0
    mode, n = get_mode(conn), 0
    for c in candidates(conn, now):
        if not c["auto_ok"]:
            continue
        try:
            fold(conn, c["ip"], c["into"], "auto", mode)
            conn.commit()
            n += 1
        except Exception:
            conn.rollback()
    return n
