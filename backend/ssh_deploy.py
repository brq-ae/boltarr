"""SSH key installs that report back (S-35).

Boltarr never logs into a device. You paste one command on the device (as root/sudo);
it fetches the keys with a one-time link, updates that user's ~/.ssh/authorized_keys
itself, then tells Boltarr what it did and which other keys it found.

What travels: Boltarr sends only its own key lines (each tagged ` boltarr:<install id>`)
and patterns made of key codes. The device sends back counts and, for every other key
in the file, its type + key code + name and two yes/no flags (has extra settings /
certificate authority). The file itself and any option text (from=, command=,
environment= can hold addresses and secrets) never leave the device.

The device does the merge with fixed patterns only (grep), so lines Boltarr didn't
write stay exactly as they were. Guards against locking anyone out: a cut-off
download changes nothing, never leaves a user with zero keys, writes a new file and
swaps it in (permissions set first), keeps authorized_keys.boltarr-bak, and a file
that is a link to somewhere else is only ever added to.
"""
import base64
import hashlib
import json
import re
import secrets
import struct
import threading
import time
from datetime import datetime, timedelta, timezone

TTL = 600                   # a link works for 10 minutes: one download, then one report
REPORT_MAX_BYTES = 256 * 1024
FOUND_MAX = 200
COMMENT_MAX = 100
BLOB_MAX = 8192

KEY_TYPES = ("ssh-ed25519", "ssh-rsa", "ssh-dss", "ecdsa-sha2-nistp256", "ecdsa-sha2-nistp384",
             "ecdsa-sha2-nistp521", "sk-ssh-ed25519@openssh.com", "sk-ecdsa-sha2-nistp256@openssh.com")
_CTRL = re.compile(r"[\x00-\x1f\x7f]")
_USER_RE = re.compile(r"[A-Za-z_][A-Za-z0-9_.-]{0,31}")
_ORIGIN_RE = re.compile(r"https?://[A-Za-z0-9.:\[\]_-]+")
_B64 = re.compile(r"[A-Za-z0-9+/]+={0,2}")

_links: dict[str, dict] = {}
_lock = threading.Lock()


def now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S")


# ── Keys ──────────────────────────────────────────────────────────────────────

def parse_key(text: str):
    """'type blob [comment]' → (type, blob, comment, fingerprint), or None when it isn't a
    real public key: the type is on the list, the code decodes, and the type written
    inside the code matches the one in front of it."""
    parts = (text or "").strip().split(None, 2)
    if len(parts) < 2 or parts[0] not in KEY_TYPES or len(parts[1]) > BLOB_MAX or not _B64.fullmatch(parts[1]):
        return None
    try:
        raw = base64.b64decode(parts[1], validate=True)
        (n,) = struct.unpack(">I", raw[:4])
        if raw[4:4 + n].decode("ascii") != parts[0]:
            return None
    except Exception:
        return None
    comment = clean(parts[2] if len(parts) > 2 else "", COMMENT_MAX)
    return parts[0], parts[1], comment, fingerprint(raw)


def fingerprint(raw: bytes) -> str:
    return "SHA256:" + base64.b64encode(hashlib.sha256(raw).digest()).decode().rstrip("=")


def blob_fingerprint(public_key: str) -> str:
    k = parse_key(public_key)
    return k[3] if k else ""


def clean(text: str, cap: int) -> str:
    return " ".join(_CTRL.sub(" ", text or "").split())[:cap]


def _ere(blob: str) -> str:
    return blob.replace("+", "[+]")          # base64's only character that means something in grep -E


def install_tag(conn) -> str:
    """This Boltarr's own mark on the lines it writes (random, so it reveals nothing and
    two Boltarr installs never remove each other's keys). Kept in the database, so a
    restored backup keeps recognising its lines."""
    conn.execute("INSERT OR IGNORE INTO app_meta (k, v) VALUES ('ssh_tag', ?)", (secrets.token_hex(5),))
    conn.commit()
    return "boltarr:" + conn.execute("SELECT v FROM app_meta WHERE k='ssh_tag'").fetchone()[0]


# ── What the device is told ───────────────────────────────────────────────────

def granted_keys(conn, ip: str, user: str) -> list[dict]:
    rows = conn.execute("""SELECT k.id, k.name, k.public_key FROM ssh_access a JOIN ssh_keys k ON k.id = a.ssh_key_id
                           WHERE a.host_ip = ? AND a.username = ? ORDER BY k.name""", (ip, user)).fetchall()
    out = []
    for r in rows:
        k = parse_key(r["public_key"])
        if k:
            out.append({"id": r["id"], "name": clean(r["name"], 100), "type": k[0], "blob": k[1], "fp": k[3]})
    return out


def removal_marks(conn, host_id: int, user: str) -> list[dict]:
    return [dict(r) for r in conn.execute(
        "SELECT fingerprint AS fp, blob, name FROM ssh_key_marks WHERE host_id=? AND username=? AND mark='remove' ORDER BY name",
        (host_id, user))]


def preview(conn, host_id: int, ip: str, user: str) -> dict:
    """What the next run will do, shown before you copy the command."""
    keys = granted_keys(conn, ip, user)
    now_fps = {k["fp"] for k in keys}
    last = last_install_keys(conn, host_id, user)
    return {"install": [k["name"] for k in keys],
            "remove_boltarr": [n for fp, n in last if fp not in now_fps],
            "remove_found": [m["name"] or "(no name)" for m in removal_marks(conn, host_id, user)]}


def payload(conn, link: dict) -> str:
    """The one download: Boltarr's tagged lines, patterns, and an end line with the count
    (a cut-off download is noticed and changes nothing)."""
    tag = install_tag(conn)
    keys = granted_keys(conn, link["ip"], link["user"])
    marks = removal_marks(conn, link["host_id"], link["user"])
    link["keys"] = [(k["fp"], k["name"]) for k in keys]
    link["marks"] = marks
    lines = ["#boltarr-keys 1"]
    lines += [f"{k['type']} {k['blob']} {k['name']} {tag}" for k in keys]
    # an untagged copy of a key Boltarr now installs (from before S-35) is replaced by the
    # tagged line; only plain lines, never one with extra settings in front
    lines += [f"#boltarr-drop ^[a-z0-9@.-]+ {_ere(k['blob'])}([[:space:]]|$)" for k in keys]
    lines += [f"#boltarr-remove [[:space:]]{_ere(m['blob'])}([[:space:]]|$)" for m in marks
              if m["blob"] and len(m["blob"]) >= 60]
    lines.append(f"#boltarr-end {len(keys)}")
    return "\n".join(lines) + "\n"


def command(origin: str, code: str, user: str, tag: str) -> str:
    """The command to paste on the device, as root or with sudo."""
    if not _ORIGIN_RE.fullmatch(origin or "") or not _USER_RE.fullmatch(user or "") or not re.fullmatch(r"[A-Za-z0-9_-]+", code):
        raise ValueError("unsafe value in the deploy command")
    return "sudo sh -c '" + script(f"{origin}/api/deploy-keys/{code}", user, tag) + "'"


def script(url: str, user: str, tag: str, home: str = "") -> str:
    """The shell part (no single quotes inside: it runs as sh -c '…'). home = a test folder
    instead of the user's real home."""
    h = f'H="{home}"' if home else 'H=$(getent passwd "$U" | cut -d: -f6)'
    return f'''U="{user}"; URL="{url}"; TAG=" {tag}"; {h}
say() {{ printf "Boltarr: %s\\n" "$*"; }}
[ -n "$H" ] && [ -d "$H" ] || {{ say "there is no user $U on this machine. Nothing was changed."; exit 1; }}
command -v curl >/dev/null 2>&1 || {{ say "this needs curl (install it, then run this again). Nothing was changed."; exit 1; }}
D="$H/.ssh"; F="$D/authorized_keys"; W="$D/.boltarr-work"; umask 077
mkdir -p "$D" && chmod 700 "$D" && rm -rf "$W" && mkdir "$W" || {{ say "could not use $D. Nothing was changed."; exit 1; }}
trap "rm -rf \\"$W\\"" EXIT
curl -sfL -o "$W/in" "$URL" || {{ say "could not get the keys: this command works once, within 10 minutes. Copy it again in Boltarr. Nothing was changed."; exit 1; }}
tr -d "\\r" < "$W/in" > "$W/dl"; R=$(sed -n "s/^#boltarr-refuse //p" "$W/dl" | head -n 1); [ -n "$R" ] && {{ say "$R"; exit 1; }}; N=$(sed -n "s/^#boltarr-end \\([0-9][0-9]*\\)$/\\1/p" "$W/dl")
grep -v "^#" "$W/dl" | grep . > "$W/keys"; sed -n "s/^#boltarr-drop //p" "$W/dl" > "$W/drop"; sed -n "s/^#boltarr-remove //p" "$W/dl" > "$W/rm"
[ -n "$N" ] && [ "$(grep -c . "$W/keys")" = "$N" ] || {{ say "the download from Boltarr was incomplete. Nothing was changed."; exit 1; }}
cnt() {{ grep -v "^[[:space:]]*#" "$1" | grep -cE "(^|[[:space:],\\"])(ssh|ecdsa|sk)-[a-z0-9@.-]+ [A-Za-z0-9+/]"; }}
: > "$W/orig"; [ -f "$F" ] && cat "$F" > "$W/orig"; A=0
if [ -L "$F" ]; then A=1
  [ -s "$F" ] && [ -n "$(tail -c 1 "$F")" ] && echo >> "$F"
  while IFS= read -r k; do b=${{k#* }}; b=${{b%% *}}; grep -qF " $b" "$F" || printf "%s\\n" "$k" >> "$F"; done < "$W/keys"
else
  grep -vF "$TAG" "$W/orig" > "$W/a"
  [ -s "$W/drop" ] && {{ grep -vE -f "$W/drop" "$W/a" > "$W/b"; mv "$W/b" "$W/a"; }}
  [ -s "$W/rm" ] && {{ grep -vE -f "$W/rm" "$W/a" > "$W/b"; mv "$W/b" "$W/a"; }}
  cat "$W/a" "$W/keys" > "$W/new"
  if [ "$(cnt "$W/orig")" -gt 0 ] && [ "$(cnt "$W/new")" -eq 0 ]; then say "this would leave $U with no keys at all, so nothing was changed."; exit 1; fi
  [ -s "$F" ] && cp -p "$F" "$F.boltarr-bak"
  T="$F.boltarr-new"
  cp "$W/new" "$T" && chmod 600 "$T" && chown "$U" "$T" && mv -f "$T" "$F" || {{ rm -f "$T"; say "could not write $F (is the disk full?). Nothing was changed."; exit 1; }}
  command -v restorecon >/dev/null 2>&1 && restorecon "$D" "$F" 2>/dev/null
fi
chown "$U" "$D"
{{ echo "#boltarr-report 1"; echo "A $A"; echo "I $(grep -cF "$TAG" "$F")"; echo "T $(grep -cF "$TAG" "$W/orig")"
  i=0; while IFS= read -r p; do i=$((i+1)); echo "R $i $(grep -cE "$p" "$W/orig") $(grep -cE "$p" "$F")"; done < "$W/rm"
  grep -vF "$TAG" "$F" | tr -d "\\r" | grep -v "^[[:space:]]*#" | grep . | head -n {FOUND_MAX + 50} | while IFS= read -r l; do
    k=$(printf "%s\\n" "$l" | sed -nE "s%^(.*[[:space:],\\"])?((ssh|ecdsa|sk)-[a-z0-9@.-]+ [A-Za-z0-9+/=]+([[:space:]].*)?)$%\\2%p")
    if [ -z "$k" ]; then echo "X"; elif [ "$k" = "$l" ]; then echo "F K $k"; else case "$l" in *cert-authority*) echo "F C $k";; *) echo "F P $k";; esac; fi
  done; }} > "$W/rep"
say "$(grep -cF "$TAG" "$F") key(s) from Boltarr are now in $F."
G=$(grep -c "^R [0-9]* [1-9][0-9]* 0$" "$W/rep"); [ "$G" -gt 0 ] && say "removed $G key(s) you asked Boltarr to remove."
[ "$A" = 1 ] && say "$F is a link to another file, so keys were only added, never removed."
[ -s "$F.boltarr-bak" ] && [ "$A" = 0 ] && say "the old file is kept as $F.boltarr-bak (to undo: cp -p $F.boltarr-bak $F)"
if curl -sf -o /dev/null -X POST -H "X-Boltarr: 1" -H "Content-Type: text/plain" --data-binary "@$W/rep" "$URL/done"; then say "reported back to Boltarr."
else say "the keys were updated, but Boltarr could not record it. Copy the command again later to update Boltarr."; fi'''


# ── Links ─────────────────────────────────────────────────────────────────────

def new_link(conn, host_id: int, ip: str, user: str, origin: str) -> dict:
    code = secrets.token_urlsafe(24)
    now = time.monotonic()
    with _lock:
        for k in [k for k, v in _links.items() if v["exp"] < now]:
            del _links[k]
        _links[code] = {"host_id": host_id, "ip": ip, "user": user, "exp": now + TTL, "state": "new"}
    return {"code": code, "command": command(origin, code, user, install_tag(conn)),
            "preview": preview(conn, host_id, ip, user), "expires_in": TTL}


def take_download(code: str):
    """The link for its one download, or None (expired, used, unknown)."""
    with _lock:
        link = _links.get(code)
        if not link or link["exp"] < time.monotonic() or link["state"] != "new":
            return None
        link["state"] = "fetched"
        return link


def take_report(code: str):
    """The link for its one report (only after its download), or None."""
    with _lock:
        link = _links.get(code)
        if not link or link["exp"] < time.monotonic() or link["state"] != "fetched":
            return None
        link["state"] = "done"
        del _links[code]
        return link


def mark_sent(conn, link: dict, sender: str):
    conn.execute("""INSERT INTO ssh_installs (host_id, username, sent_at, sender) VALUES (?,?,?,?)
                    ON CONFLICT(host_id, username) DO UPDATE SET sent_at=excluded.sent_at, sender=excluded.sender""",
                 (link["host_id"], link["user"], now_iso(), sender))
    conn.commit()


# ── The device's report ───────────────────────────────────────────────────────

def parse_report(text: str) -> dict:
    """Read what the command sent back. Anything odd is counted, never guessed."""
    rep = {"add_only": False, "installed": None, "tagged_before": 0, "removals": {}, "found": [], "unreadable": 0, "more": 0}
    lines = (text or "").splitlines()
    if not lines or lines[0].strip() != "#boltarr-report 1":
        raise ValueError("not a Boltarr report")
    seen = set()
    for line in lines[1:]:
        parts = line.split(" ", 2)
        tag = parts[0]
        try:
            if tag == "A":
                rep["add_only"] = parts[1].strip() == "1"
            elif tag == "I":
                rep["installed"] = int(parts[1])
            elif tag == "T":
                rep["tagged_before"] = int(parts[1])
            elif tag == "R":
                i, before, after = (int(x) for x in line.split()[1:4])
                rep["removals"][i] = (before, after)
            elif tag == "X":
                rep["unreadable"] += 1
            elif tag == "F" and len(parts) == 3 and parts[1] in ("K", "P", "C"):
                k = parse_key(parts[2])
                if not k:
                    rep["unreadable"] += 1
                elif k[3] not in seen:
                    seen.add(k[3])
                    if len(rep["found"]) >= FOUND_MAX:
                        rep["more"] += 1
                    else:
                        rep["found"].append({"type": k[0], "blob": k[1], "comment": k[2], "fp": k[3],
                                             "has_options": parts[1] != "K", "cert_authority": parts[1] == "C"})
        except (ValueError, IndexError):
            rep["unreadable"] += 1
    return rep


def record_report(conn, link: dict, rep: dict, sender: str) -> dict:
    host_id, user, ts = link["host_id"], link["user"], now_iso()
    found_fps = {f["fp"] for f in rep["found"]}
    removed, not_removed = [], []
    rm_list = [m for m in link.get("marks", []) if m["blob"] and len(m["blob"]) >= 60]
    for i, m in enumerate(rm_list, start=1):
        before, after = rep["removals"].get(i, (0, 0))
        name = m["name"] or "(no name)"
        if m["fp"] in found_fps or after > 0:
            not_removed.append({"name": name, "fp": m["fp"],
                                "why": "the file is a link to another file, so this device is add-only" if rep["add_only"]
                                       else "it is still in the file"})
        else:
            removed.append({"name": name, "fp": m["fp"], "lines": before})
            conn.execute("DELETE FROM ssh_key_marks WHERE host_id=? AND username=? AND fingerprint=?", (host_id, user, m["fp"]))
    conn.execute("""INSERT INTO ssh_installs (host_id, username, sent_at, done_at, sender, add_only, removed, not_removed, unreadable,
                                              more_found, reported_n)
                    VALUES (?,?,?,?,?,?,?,?,?,?,?)
                    ON CONFLICT(host_id, username) DO UPDATE SET done_at=excluded.done_at, sender=excluded.sender,
                      add_only=excluded.add_only, removed=excluded.removed, not_removed=excluded.not_removed,
                      unreadable=excluded.unreadable, more_found=excluded.more_found, reported_n=excluded.reported_n""",
                 (host_id, user, ts, ts, sender, int(rep["add_only"]), json.dumps(removed), json.dumps(not_removed),
                  rep["unreadable"], rep["more"], rep["installed"]))
    iid = conn.execute("SELECT id FROM ssh_installs WHERE host_id=? AND username=?", (host_id, user)).fetchone()[0]
    conn.execute("DELETE FROM ssh_install_keys WHERE install_id=?", (iid,))
    conn.executemany("INSERT INTO ssh_install_keys (install_id, fingerprint, name) VALUES (?,?,?)",
                     [(iid, fp, name) for fp, name in link.get("keys", [])])
    first = {r["fingerprint"]: r["first_seen"] for r in conn.execute(
        "SELECT fingerprint, first_seen FROM ssh_found_keys WHERE host_id=? AND username=?", (host_id, user))}
    conn.execute("DELETE FROM ssh_found_keys WHERE host_id=? AND username=?", (host_id, user))
    conn.executemany("""INSERT INTO ssh_found_keys (host_id, username, fingerprint, key_type, blob, comment, has_options,
                        cert_authority, first_seen, last_seen) VALUES (?,?,?,?,?,?,?,?,?,?)""",
                     [(host_id, user, f["fp"], f["type"], f["blob"], f["comment"], int(f["has_options"]),
                       int(f["cert_authority"]), first.get(f["fp"], ts), ts) for f in rep["found"]])
    # "I know this one" for a key that's gone from the device is no longer needed
    conn.execute(f"""DELETE FROM ssh_key_marks WHERE host_id=? AND username=? AND mark='known'
                     AND fingerprint NOT IN ({','.join('?' * len(found_fps)) or "''"})""", (host_id, user, *found_fps))
    conn.commit()
    return {"removed": removed, "not_removed": not_removed}


def last_install_keys(conn, host_id: int, user: str) -> list[tuple]:
    return [(r["fingerprint"], r["name"]) for r in conn.execute(
        """SELECT k.fingerprint, k.name FROM ssh_install_keys k JOIN ssh_installs i ON i.id = k.install_id
           WHERE i.host_id=? AND i.username=? ORDER BY k.name""", (host_id, user))]


# ── What the SSH tab shows ────────────────────────────────────────────────────

def host_status(conn, host_id: int, ip: str, device_ips: set) -> list[dict]:
    """Per user on this device: install state, what changed since, keys found there."""
    users = {r[0] for r in conn.execute("SELECT username FROM ssh_access WHERE host_ip=?", (ip,))}
    for table in ("ssh_installs", "ssh_found_keys", "ssh_key_marks"):
        users |= {r[0] for r in conn.execute(f"SELECT username FROM {table} WHERE host_id=?", (host_id,))}
    boltarr_keys = {}
    for r in conn.execute("SELECT id, name, public_key FROM ssh_keys"):
        fp = blob_fingerprint(r["public_key"])
        if fp:
            boltarr_keys[fp] = {"id": r["id"], "name": r["name"]}
    out = []
    for user in sorted(users):
        granted = granted_keys(conn, ip, user)
        now = {k["fp"]: k["name"] for k in granted}
        broken = [r[0] for r in conn.execute("""SELECT k.name, k.public_key FROM ssh_access a JOIN ssh_keys k ON k.id = a.ssh_key_id
                                                WHERE a.host_ip = ? AND a.username = ? ORDER BY k.name""", (ip, user))
                  if not parse_key(r[1])]
        inst = conn.execute("SELECT * FROM ssh_installs WHERE host_id=? AND username=?", (host_id, user)).fetchone()
        last = dict(last_install_keys(conn, host_id, user)) if inst and inst["done_at"] else {}
        added = [n for fp, n in now.items() if fp not in last]
        gone = [n for fp, n in last.items() if fp not in now]
        marks = {r["fingerprint"]: r["mark"] for r in conn.execute(
            "SELECT fingerprint, mark FROM ssh_key_marks WHERE host_id=? AND username=?", (host_id, user))}
        found = []
        for f in conn.execute("SELECT * FROM ssh_found_keys WHERE host_id=? AND username=? ORDER BY comment", (host_id, user)):
            others = [{"ip": r[0], "label": r[1]} for r in conn.execute(
                """SELECT DISTINCT h.ip, COALESCE(NULLIF(h.hostname, ''), h.ip) FROM ssh_found_keys s JOIN hosts h ON h.id = s.host_id
                   WHERE s.fingerprint=? AND s.host_id != ? ORDER BY 2 LIMIT 20""", (f["fingerprint"], host_id))]
            match = boltarr_keys.get(f["fingerprint"])
            found.append({"fp": f["fingerprint"], "type": f["key_type"], "comment": f["comment"],
                          "has_options": bool(f["has_options"]), "cert_authority": bool(f["cert_authority"]),
                          "first_seen": f["first_seen"], "also_on": others,
                          "boltarr_key": match, "granted_here": bool(match and f["fingerprint"] in now),
                          "mark": marks.get(f["fingerprint"])})
        if not inst or not inst["done_at"]:
            state = "unconfirmed" if inst and inst["sent_at"] else "none"
        elif inst["sent_at"] and inst["sent_at"] > inst["done_at"]:
            state = "unconfirmed"
        elif added or gone or any(m == "remove" for m in marks.values()):
            state = "out_of_date"
        else:
            state = "up_to_date"
        out.append({
            "user": user, "state": state, "granted": len(granted), "broken": broken,
            "done_at": inst["done_at"] if inst else None, "sent_at": inst["sent_at"] if inst else None,
            "installed": len(last), "added": added, "gone": gone,
            "add_only": bool(inst and inst["add_only"]),
            "removed": json.loads(inst["removed"] or "[]") if inst else [],
            "not_removed": json.loads(inst["not_removed"] or "[]") if inst else [],
            "unreadable": inst["unreadable"] if inst else 0, "more_found": inst["more_found"] if inst else 0,
            "sender": inst["sender"] if inst and inst["sender"] not in device_ips else None,
            "found": found,
        })
    return out


def found_overview(conn) -> list[dict]:
    """Keys found on devices that aren't in Boltarr, grouped by key (SSH Keys page)."""
    mine = {blob_fingerprint(r[0]) for r in conn.execute("SELECT public_key FROM ssh_keys")}
    rows = conn.execute("""SELECT s.fingerprint, s.key_type, s.comment, s.username, s.has_options, s.cert_authority,
                                  h.ip, COALESCE(NULLIF(h.hostname, ''), h.ip) AS label,
                                  (SELECT mark FROM ssh_key_marks m WHERE m.host_id = s.host_id AND m.username = s.username
                                     AND m.fingerprint = s.fingerprint) AS mark
                           FROM ssh_found_keys s JOIN hosts h ON h.id = s.host_id ORDER BY s.comment, label""").fetchall()
    groups: dict[str, dict] = {}
    for r in rows:
        if r["fingerprint"] in mine or r["mark"] == "known":
            continue
        g = groups.setdefault(r["fingerprint"], {"fp": r["fingerprint"], "type": r["key_type"], "comment": r["comment"],
                                                 "cert_authority": False, "devices": []})
        g["cert_authority"] |= bool(r["cert_authority"])
        g["devices"].append({"ip": r["ip"], "label": r["label"], "user": r["username"], "mark": r["mark"]})
    return sorted(groups.values(), key=lambda g: (-len(g["devices"]), g["comment"].lower()))


# ── Is the command running on the device it was made for? (S-58) ─────────────

def _host_at(conn, ip: str):
    """The device row at this address (its own address or one of its extra ones), or None."""
    return conn.execute("""SELECT id, ip, mac, COALESCE(NULLIF(hostname, ''), ip) AS label FROM hosts WHERE ip=?
                           UNION SELECT h.id, h.ip, h.mac, COALESCE(NULLIF(h.hostname, ''), h.ip) FROM host_aliases a
                           JOIN hosts h ON h.id = a.host_id WHERE a.ip=? LIMIT 1""", (ip, ip)).fetchone()


def wrong_machine(conn, link: dict, sender: str):
    """A sentence when the command clearly runs on ANOTHER known device (its own row, a different
    MAC), else None. Unknown senders (VPN, proxy, Docker) and the same MAC (it moved in the last
    10 minutes) are let through: a false refusal would only get in the way."""
    there = _host_at(conn, sender or "")
    if not there or there["id"] == link["host_id"]:
        return None
    mine = conn.execute("SELECT mac, COALESCE(NULLIF(hostname, ''), ip) AS label FROM hosts WHERE id=?",
                        (link["host_id"],)).fetchone()
    if not mine:
        return None
    a = {r[0].upper() for r in conn.execute("SELECT mac FROM host_macs WHERE host_id=?", (link["host_id"],)) if r[0]}
    b = {r[0].upper() for r in conn.execute("SELECT mac FROM host_macs WHERE host_id=?", (there["id"],)) if r[0]}
    a |= {mine["mac"].upper()} if mine["mac"] else set()
    b |= {there["mac"].upper()} if there["mac"] else set()
    if not a or not b or a & b:
        return None                                       # can't tell, or the same network card
    return (f"this command was made for {clean(mine['label'], 60)}, but it ran on {clean(there['label'], 60)} "
            f"({there['ip']}). Nothing was changed. If this is the same machine, merge the two in Boltarr and copy the command again.")


# ── Where each key is, for the SSH Keys page (S-58) ──────────────────────────

OLD_REPORT_DAYS = 90


def _state(fp, planned: set, installed: dict, found: dict, marks: dict):
    """One key on one device + user: (state, date). From what's planned in Boltarr and what the
    device said the last time the deploy command ran there."""
    if fp in installed:
        return ("reported", installed[fp]) if fp in planned else ("removing", installed[fp])
    if fp in found:
        return ("removing", found[fp]) if marks.get(fp) == "remove" else ("hand", found[fp])
    if fp in planned:
        return ("planned", None)
    return (None, None)


def overview(conn, now: datetime | None = None) -> dict:
    """Every key Boltarr knows, with the devices + users it's on (or planned for), plus keys
    still on devices after you deleted them from Boltarr, plus the found-not-in-Boltarr list.
    A handful of bulk queries: no per-device loop against the database."""
    from .changes import classify_host
    now = now or datetime.now(timezone.utc)
    old_before = (now.astimezone(timezone.utc) - timedelta(days=OLD_REPORT_DAYS)).strftime("%Y-%m-%d %H:%M:%S")
    subnets = [dict(s) for s in conn.execute("SELECT cidr, dhcp_start, dhcp_end FROM subnets")]
    hosts = {r["id"]: dict(r) for r in conn.execute(
        "SELECT id, ip, mac, COALESCE(NULLIF(hostname, ''), ip) AS label, static_override, no_dhcp_warn FROM hosts")}
    by_ip = {h["ip"]: hid for hid, h in hosts.items()}
    ips_of = {hid: {h["ip"]} for hid, h in hosts.items()}
    for r in conn.execute("SELECT host_id, ip FROM host_aliases"):
        by_ip.setdefault(r["ip"], r["host_id"])
        ips_of.setdefault(r["host_id"], set()).add(r["ip"])

    keys = []
    for r in conn.execute("SELECT id, name, public_key, fingerprint FROM ssh_keys ORDER BY name"):
        keys.append({"id": r["id"], "name": r["name"], "fp": blob_fingerprint(r["public_key"]) or r["fingerprint"] or ""})
    names = {}
    for k in keys:
        names.setdefault(k["fp"], []).append(k["name"])

    # (device key, user) → facts.  A device key is a host id, or "ip:<address>" for a plan on an
    # address that is no longer any device.
    pairs: dict = {}

    def pair(dk, user):
        return pairs.setdefault((dk, user), {"planned": set(), "installed": {}, "found": {}, "marks": {}, "inst": None})

    for r in conn.execute("SELECT a.host_ip, a.username, k.public_key, k.fingerprint FROM ssh_access a "
                          "JOIN ssh_keys k ON k.id = a.ssh_key_id"):
        dk = by_ip.get(r["host_ip"], "ip:" + r["host_ip"])
        pair(dk, r["username"])["planned"].add(blob_fingerprint(r["public_key"]) or r["fingerprint"] or "")
    for r in conn.execute("SELECT * FROM ssh_installs"):
        if r["host_id"] in hosts:
            pair(r["host_id"], r["username"])["inst"] = dict(r)
    for r in conn.execute("SELECT i.host_id, i.username, i.done_at, k.fingerprint, k.name FROM ssh_install_keys k "
                          "JOIN ssh_installs i ON i.id = k.install_id WHERE i.done_at IS NOT NULL"):
        if r["host_id"] in hosts:
            p = pair(r["host_id"], r["username"])
            p["installed"][r["fingerprint"]] = r["done_at"]
            p.setdefault("inst_names", {})[r["fingerprint"]] = r["name"]
    for r in conn.execute("SELECT host_id, username, fingerprint, last_seen FROM ssh_found_keys"):
        if r["host_id"] in hosts:
            pair(r["host_id"], r["username"])["found"][r["fingerprint"]] = r["last_seen"]
    gone_by_mark = {}
    for r in conn.execute("SELECT host_id, username, fingerprint, mark, deleted_key FROM ssh_key_marks"):
        if r["host_id"] in hosts:
            pair(r["host_id"], r["username"])["marks"][r["fingerprint"]] = r["mark"]
            if r["deleted_key"] and r["mark"] == "remove":
                gone_by_mark.setdefault(r["fingerprint"], r["deleted_key"])

    def device(dk, user, p):
        if isinstance(dk, int):
            h = hosts[dk]
            cls = classify_host(h["ip"], subnets, h["static_override"])
            inst = p["inst"] or {}
            sender = inst.get("sender")
            n_sent = len(p["installed"])
            return {"ip": h["ip"], "label": h["label"], "user": user, "gone": False,
                    "changing": cls == "dynamic" and not h["no_dhcp_warn"],
                    "other_sender": bool(inst.get("done_at") and sender and sender not in ips_of.get(dk, set())),
                    "count_off": bool(inst.get("done_at") and inst.get("reported_n") is not None
                                      and inst["reported_n"] != n_sent and not inst.get("add_only")),
                    "waiting": bool(inst.get("sent_at") and (not inst.get("done_at") or inst["sent_at"] > inst["done_at"]))}
        return {"ip": dk[3:], "label": dk[3:], "user": user, "gone": True, "changing": False,
                "other_sender": False, "count_off": False, "waiting": False}

    def rows_for(fp):
        out = []
        for (dk, user), p in pairs.items():
            st, when = _state(fp, p["planned"], p["installed"], p["found"], p["marks"])
            if not st:
                continue
            d = device(dk, user, p)
            d.update({"state": st, "date": when, "old": bool(when and when < old_before)})
            if st not in ("reported", "removing"):
                d["count_off"] = False                  # about what was installed, not about a plan
            out.append(d)
        # what needs you first, so folding the list after 5 never hides it
        out.sort(key=lambda d: (0 if (d["gone"] or d["count_off"] or d["other_sender"] or d["old"] or d["waiting"]
                                      or d["state"] in ("planned", "removing")) else 1, d["label"].lower(), d["user"]))
        return out

    known = {k["fp"] for k in keys}
    out_keys = [{"id": k["id"], "name": k["name"], "fp": k["fp"], "same_as": [n for n in names.get(k["fp"], []) if n != k["name"]],
                 "devices": rows_for(k["fp"]) if k["fp"] else []} for k in keys]
    # tagged Boltarr lines for keys you've since deleted: still on the device until the next run
    gone_keys = {}
    for (dk, user), p in pairs.items():
        for fp, name in (p.get("inst_names") or {}).items():
            if fp not in known:
                gone_keys.setdefault(fp, name or "(no name)")
    for fp, name in gone_by_mark.items():                 # copies added by hand, marked when you deleted the key
        if fp not in known:
            gone_keys.setdefault(fp, name)
    deleted = [{"fp": fp, "name": name, "devices": rows_for(fp)} for fp, name in sorted(gone_keys.items(), key=lambda x: x[1].lower())]
    listed = {d["fp"] for d in deleted if d["devices"]}
    return {"keys": out_keys, "deleted": [d for d in deleted if d["devices"]],
            "found": [g for g in found_overview(conn) if g["fp"] not in listed],
            "old_days": OLD_REPORT_DAYS}
