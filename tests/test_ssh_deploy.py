"""S-35: the SSH deploy command updates authorized_keys on the device itself and reports back.

The real command runs here under dash and (when installed) busybox, against a deliberately
awkward authorized_keys, talking to a real Boltarr over HTTP. Nothing touches a real
~/.ssh: the command gets a test folder as the user's home. Sample data only."""
import base64
import getpass
import os
import shutil
import socket
import struct
import subprocess
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

from backend import ssh_deploy
from backend.database import get_conn

ME = getpass.getuser()           # the command chowns to this user, so it must be us


def make_key(typ="ssh-ed25519", seed=b"x"):
    raw = struct.pack(">I", len(typ)) + typ.encode() + struct.pack(">I", 32) + (seed * 32)[:32]
    return f"{typ} {base64.b64encode(raw).decode()}"


def blob(key):
    return key.split()[1]


# ── Parsing (no shell) ────────────────────────────────────────────────────────

def test_parse_key_checks_the_type_inside_the_code():
    k = make_key("ssh-ed25519", b"a")
    t, b, c, fp = ssh_deploy.parse_key(k + " me@pc")
    assert t == "ssh-ed25519" and b == blob(k) and c == "me@pc" and fp.startswith("SHA256:")
    lie = "ssh-rsa " + blob(k)                                  # outer type doesn't match the code
    assert ssh_deploy.parse_key(lie) is None
    assert ssh_deploy.parse_key("ssh-ed25519 not-base64!!") is None
    assert ssh_deploy.parse_key("evil-type " + blob(k)) is None
    assert ssh_deploy.parse_key(k + " a\x1b[31mred\x07 name")[2] == "a [31mred name"     # control characters gone
    assert len(ssh_deploy.parse_key(k + " " + "n" * 500)[2]) == 100


def test_report_parsing_counts_odd_lines_and_caps():
    good = [make_key("ssh-ed25519", bytes([i])) for i in range(1, 6)]
    rep = ssh_deploy.parse_report("\n".join([
        "#boltarr-report 1", "A 0", "I 2", "T 1", "R 1 2 0",
        f"F K {good[0]} plain one", f"F P {good[1]}", f"F C {good[2]} the-ca",
        f"F K {good[0]} same key again",                         # duplicate: once
        "F K ssh-rsa " + blob(good[3]),                          # type lie: unreadable
        "X", "garbage line", "R x y z"]))
    assert rep["installed"] == 2 and rep["tagged_before"] == 1 and rep["removals"] == {1: (2, 0)}
    assert [(f["comment"], f["has_options"], f["cert_authority"]) for f in rep["found"]] == \
        [("plain one", False, False), ("", True, False), ("the-ca", True, True)]
    assert rep["unreadable"] == 3
    many = ssh_deploy.parse_report("#boltarr-report 1\n" + "\n".join(
        f"F K {make_key('ssh-ed25519', i.to_bytes(2, 'big'))}" for i in range(260)))
    assert len(many["found"]) == ssh_deploy.FOUND_MAX and many["more"] == 60
    with pytest.raises(ValueError):
        ssh_deploy.parse_report("hello")


def test_command_refuses_unsafe_values():
    ok = ssh_deploy.command("http://10.9.0.1:12100", "abc_DEF-1", "root", "boltarr:0123456789")
    assert ok.startswith("sudo sh -c '") and ok.count("'") == 2
    for origin, user in [("http://x/;rm -rf /", "root"), ("http://x", "ro ot"), ("http://x", "a'b"), ("javascript:x", "root")]:
        with pytest.raises(ValueError):
            ssh_deploy.command(origin, "abc", user, "boltarr:0123456789")


# ── The real command against a real Boltarr ───────────────────────────────────

class _Bridge(BaseHTTPRequestHandler):
    """Plain HTTP in front of the test client, so curl on 'the device' reaches Boltarr."""
    client = None
    cut_download = False

    def _send(self, r):
        body = r.content
        if self.cut_download and self.command == "GET":
            body = b"\n".join(body.split(b"\n")[:-2]) + b"\n"          # lose the end line
        self.send_response(r.status_code)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        self._send(self.client.get(self.path))

    def do_POST(self):
        n = int(self.headers.get("Content-Length") or 0)
        hdr = {"X-Boltarr": self.headers["X-Boltarr"]} if self.headers.get("X-Boltarr") else {}
        self._send(self.client.post(self.path, content=self.rfile.read(n), headers=hdr))

    def log_message(self, *a):
        pass


@pytest.fixture(scope="module")
def bridge(client):
    _Bridge.client = client
    srv = ThreadingHTTPServer(("127.0.0.1", 0), _Bridge)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{srv.server_address[1]}"
    srv.shutdown()


SHELLS = [["dash"]] + ([["busybox", "sh"]] if shutil.which("busybox") else [])


@pytest.fixture(params=[s[0] for s in SHELLS])
def shell(request, tmp_path):
    if request.param == "busybox":
        tools = tmp_path / "bb"; tools.mkdir()
        for t in ("grep", "sed", "tr", "head", "tail", "cat", "cp", "mv", "rm", "mkdir", "chmod", "chown", "cut", "printf"):
            (tools / t).symlink_to(shutil.which("busybox"))
        return ["busybox", "sh"], f"{tools}:{os.environ['PATH']}"
    return ["dash"], os.environ["PATH"]


IP = "10.35.0.10"
K1, K2, K3 = make_key("ssh-ed25519", b"1"), make_key("ssh-ed25519", b"2"), make_key("ssh-ed25519", b"3")
HAND = make_key("ssh-ed25519", b"h")                       # added by hand on the device
OPT = make_key("ssh-ed25519", b"o")                        # with extra settings in front
CA = make_key("ssh-ed25519", b"c")                         # a certificate authority
SK = make_key("sk-ssh-ed25519@openssh.com", b"s")
CRLF = make_key("ssh-ed25519", b"r")
OLD = make_key("ssh-ed25519", b"d")                        # an old key, no longer in Boltarr

NASTY = (
    f"# my own comment line\n"
    f"{HAND} me@laptop with spaces\n"
    f'command="echo a, b; {make_key("ssh-ed25519", b"z")}",no-pty {OPT} restricted@box\n'
    f'environment="TOKEN=s3cret-demo",from="10.0.0.0/8,192.168.1.*" {make_key("ssh-rsa", b"e")} envkey\n'
    f'cert-authority,principals="a,b" {CA} the-ca\n'
    f"\n"
    f"{SK} yubikey\n"
    f"{CRLF} windows-line\r\n"
    f"{K1} old-untagged-copy\n"                             # from before S-35: becomes a tagged line
    f'from="10.9.9.9" {K1} k1-with-settings\n'              # left exactly as it is
    f"{OLD} sold-laptop"                                     # no newline at the end
)


@pytest.fixture
def device(client, tmp_path):
    """A device in Boltarr with K1 + K2 granted to us, and an awkward authorized_keys."""
    with get_conn() as c:
        c.execute("DELETE FROM ssh_keys"); c.commit()
    client.delete(f"/api/hosts/{IP}")
    client.post("/api/hosts", json={"ip": IP, "hostname": "demo-ssh-box"})
    ids = {}
    for name, key in [("Work laptop", K1), ("Phone", K2), ("Spare", K3)]:
        ids[name] = client.post("/api/ssh-keys", json={"name": name, "public_key": key}).json()["id"]
    for name in ("Work laptop", "Phone"):
        assert client.post(f"/api/hosts/{IP}/ssh-access", json={"ssh_key_id": ids[name], "username": ME}).status_code == 201
    home = tmp_path / "home"; (home / ".ssh").mkdir(parents=True)
    (home / ".ssh" / "authorized_keys").write_bytes(NASTY.encode())
    yield home, ids
    client.delete(f"/api/hosts/{IP}")
    with get_conn() as c:
        c.execute("DELETE FROM ssh_keys"); c.commit()


def run(client, bridge, shell, home, *, code=None):
    sh, path = shell
    if code is None:
        link = client.post(f"/api/hosts/{IP}/deploy-link", json={"user": ME, "origin": bridge}).json()
        code = link["path"].rsplit("/", 1)[1]
    with get_conn() as c:
        tag = ssh_deploy.install_tag(c)
    script = ssh_deploy.script(f"{bridge}/api/deploy-keys/{code}", ME, tag, home=str(home))
    p = subprocess.run(sh + ["-c", script], capture_output=True, text=True, timeout=60, env={**os.environ, "PATH": path})
    return p.returncode, p.stdout + p.stderr, tag


def ak(home):
    return (home / ".ssh" / "authorized_keys").read_bytes()


def status(client):
    return {u["user"]: u for u in client.get(f"/api/hosts/{IP}/ssh-status").json()}[ME]


def test_first_run_on_an_awkward_file(client, bridge, shell, device):
    home, _ = device
    rc, out, tag = run(client, bridge, shell, home)
    assert rc == 0, out
    new = ak(home).decode()
    lines = new.split("\n")
    kept = [l for l in NASTY.replace("\r\n", "\r\n").split("\n") if not l.startswith(K1 + " old-untagged")]
    # every line Boltarr didn't write stays, byte for byte, in the same order (+ the missing newline)
    assert lines[:len(kept)] == kept
    assert new.endswith("\n") and f"{OLD} sold-laptop\n" in new            # not glued to the next key
    assert lines[len(kept):-1] == [f"{K2} Phone {tag}", f"{K1} Work laptop {tag}"]     # sorted by name
    assert f'from="10.9.9.9" {K1} k1-with-settings' in new                  # not touched, not duplicated as plain
    assert (home / ".ssh" / "authorized_keys.boltarr-bak").read_bytes() == NASTY.encode()
    assert oct((home / ".ssh" / "authorized_keys").stat().st_mode & 0o777) == "0o600"
    assert not (home / ".ssh" / ".boltarr-work").exists()
    assert "2 key(s) from Boltarr" in out and "reported back to Boltarr" in out
    st = status(client)
    assert st["state"] == "up_to_date" and st["installed"] == 2
    found = {f["comment"]: f for f in st["found"]}
    assert set(found) == {"me@laptop with spaces", "restricted@box", "envkey", "the-ca", "yubikey",
                          "windows-line", "k1-with-settings", "sold-laptop"}
    assert found["restricted@box"]["has_options"] and not found["restricted@box"]["cert_authority"]
    assert found["the-ca"]["cert_authority"] and not found["me@laptop with spaces"]["has_options"]
    assert found["k1-with-settings"]["boltarr_key"]["name"] == "Work laptop" and found["k1-with-settings"]["granted_here"]
    # option text never reaches Boltarr
    with get_conn() as c:
        dump = "\n".join(str(tuple(r)) for t in ("ssh_found_keys", "ssh_installs", "ssh_key_marks")
                         for r in c.execute(f"SELECT * FROM {t}"))
    assert "s3cret" not in dump and "TOKEN" not in dump and "10.0.0.0/8" not in dump and "principals" not in dump


def test_running_twice_changes_nothing(client, bridge, shell, device):
    home, _ = device
    assert run(client, bridge, shell, home)[0] == 0
    first = ak(home)
    assert run(client, bridge, shell, home)[0] == 0
    assert ak(home) == first


def test_a_key_taken_away_in_boltarr_is_removed(client, bridge, shell, device):
    home, ids = device
    run(client, bridge, shell, home)
    access = client.get(f"/api/hosts/{IP}/ssh-access").json()
    client.delete(f"/api/ssh-access/{next(a['id'] for a in access if a['name'] == 'Phone')}")
    st = status(client)
    assert st["state"] == "out_of_date" and st["gone"] == ["Phone"]
    link = client.post(f"/api/hosts/{IP}/deploy-link", json={"user": ME, "origin": bridge}).json()
    assert link["preview"]["remove_boltarr"] == ["Phone"] and link["preview"]["install"] == ["Work laptop"]
    rc, out, tag = run(client, bridge, shell, home, code=link["path"].rsplit("/", 1)[1])
    assert rc == 0, out
    new = ak(home).decode()
    assert f"{K2} Phone" not in new and f"{K1} Work laptop {tag}" in new and f"{HAND} me@laptop with spaces" in new
    assert status(client)["state"] == "up_to_date"


def test_remove_from_device_removes_every_line_with_that_key(client, bridge, shell, device):
    home, _ = device
    run(client, bridge, shell, home)
    fp = next(f["fp"] for f in status(client)["found"] if f["comment"] == "sold-laptop")
    assert client.put(f"/api/hosts/{IP}/ssh-found/{ME}", json={"fingerprint": fp, "mark": "remove"}).status_code == 200
    st = status(client)
    assert st["state"] == "out_of_date"
    link = client.post(f"/api/hosts/{IP}/deploy-link", json={"user": ME, "origin": bridge}).json()
    assert link["preview"]["remove_found"] == ["sold-laptop"]
    before = ak(home).decode()
    rc, out, _ = run(client, bridge, shell, home, code=link["path"].rsplit("/", 1)[1])
    assert rc == 0 and "removed 1 key(s) you asked" in out, out
    after = ak(home).decode()
    assert blob(OLD) not in after
    assert [l for l in before.split("\n") if blob(OLD) not in l] == after.split("\n")      # nothing else changed
    st = status(client)
    assert st["removed"] == [{"name": "sold-laptop", "fp": fp, "lines": 1}] and st["not_removed"] == []
    assert "sold-laptop" not in {f["comment"] for f in st["found"]} and st["state"] == "up_to_date"


def test_never_leaves_a_user_with_no_keys(client, bridge, shell, device, tmp_path):
    home, ids = device
    with get_conn() as c:
        tag = ssh_deploy.install_tag(c)
    only = f"{K1} Work laptop {tag}\n".encode()
    (home / ".ssh" / "authorized_keys").write_bytes(only)
    for a in client.get(f"/api/hosts/{IP}/ssh-access").json():
        client.delete(f"/api/ssh-access/{a['id']}")
    rc, out, _ = run(client, bridge, shell, home)
    assert rc == 1 and "no keys at all" in out and ak(home) == only


def test_a_cut_off_download_changes_nothing(client, bridge, shell, device):
    home, _ = device
    _Bridge.cut_download = True
    try:
        rc, out, _ = run(client, bridge, shell, home)
    finally:
        _Bridge.cut_download = False
    assert rc == 1 and "incomplete" in out and ak(home) == NASTY.encode()


def test_an_old_or_used_command_says_so_and_changes_nothing(client, bridge, shell, device):
    home, _ = device
    rc, out, _ = run(client, bridge, shell, home, code="made-up-code")
    assert rc == 1 and "works once, within 10 minutes" in out and ak(home) == NASTY.encode()


def test_a_linked_file_is_only_added_to(client, bridge, shell, device, tmp_path):
    home, _ = device
    real = tmp_path / "elsewhere"; real.write_bytes(f"{HAND} me@laptop".encode())       # no newline either
    f = home / ".ssh" / "authorized_keys"; f.unlink(); f.symlink_to(real)
    rc, out, tag = run(client, bridge, shell, home)
    assert rc == 0 and "only added" in out, out
    assert f.is_symlink() and real.read_text() == f"{HAND} me@laptop\n{K2} Phone {tag}\n{K1} Work laptop {tag}\n"
    assert status(client)["add_only"]


def test_a_missing_file_is_created(client, bridge, shell, device):
    home, _ = device
    (home / ".ssh" / "authorized_keys").unlink()
    rc, out, tag = run(client, bridge, shell, home)
    assert rc == 0, out
    assert ak(home).decode() == f"{K2} Phone {tag}\n{K1} Work laptop {tag}\n"


# ── The links and the API ─────────────────────────────────────────────────────

def test_each_code_downloads_once_then_reports_once(client, device):
    link = client.post(f"/api/hosts/{IP}/deploy-link", json={"user": ME}).json()
    p = link["path"]
    assert client.post(p + "/done", content=b"#boltarr-report 1\n").status_code == 404     # no report before the download
    assert client.get(p).status_code == 200
    assert client.get(p).status_code == 404                                                # downloads once
    assert client.post(p + "/done", content=b"not a report").status_code == 400
    link = client.post(f"/api/hosts/{IP}/deploy-link", json={"user": ME}).json()
    client.get(link["path"])
    assert client.post(link["path"] + "/done", content=b"#boltarr-report 1\nA 0\n").status_code == 200
    assert client.post(link["path"] + "/done", content=b"#boltarr-report 1\nA 0\n").status_code == 404
    big = client.post(f"/api/hosts/{IP}/deploy-link", json={"user": ME}).json()["path"]
    client.get(big)
    assert client.post(big + "/done", content=b"#boltarr-report 1\n" + b"X\n" * 200000).status_code == 413
    assert client.post("/api/hosts/10.35.9.9/deploy-link", json={"user": ME}).status_code == 404
    assert client.post(f"/api/hosts/{IP}/deploy-link", json={"user": ME, "origin": "http://x/;rm"}).status_code == 400


def test_sent_but_not_confirmed(client, device):
    link = client.post(f"/api/hosts/{IP}/deploy-link", json={"user": ME}).json()
    assert status(client)["state"] == "none"
    client.get(link["path"])
    assert status(client)["state"] == "unconfirmed"


def _report(client, *found):
    link = client.post(f"/api/hosts/{IP}/deploy-link", json={"user": ME}).json()
    client.get(link["path"])
    body = "#boltarr-report 1\nA 0\n" + "".join(f"F {flag} {k}\n" for flag, k in found)
    assert client.post(link["path"] + "/done", content=body.encode()).status_code == 200


def test_marks_and_add_to_boltarr(client, device):
    _report(client, ("K", HAND + " me@laptop"), ("P", OPT + " restricted@box"), ("C", CA + " the-ca"), ("K", K3 + " spare-copy"))
    found = {f["comment"]: f for f in status(client)["found"]}
    assert found["spare-copy"]["boltarr_key"]["name"] == "Spare" and not found["spare-copy"]["granted_here"]   # Assign here
    fp = found["me@laptop"]["fp"]
    assert client.put(f"/api/hosts/{IP}/ssh-found/{ME}", json={"fingerprint": fp, "mark": "known"}).status_code == 200
    assert {f["comment"]: f["mark"] for f in status(client)["found"]}["me@laptop"] == "known"
    assert client.put(f"/api/hosts/{IP}/ssh-found/{ME}", json={"fingerprint": fp, "mark": "bad"}).status_code == 400
    assert client.put(f"/api/hosts/{IP}/ssh-found/{ME}", json={"fingerprint": "SHA256:nope", "mark": "known"}).status_code == 404
    over = client.get("/api/ssh-found").json()
    assert "me@laptop" not in {g["comment"] for g in over}                   # known keys aren't listed
    assert "spare-copy" not in {g["comment"] for g in over}                  # already in Boltarr
    assert {"restricted@box", "the-ca"} <= {g["comment"] for g in over}
    # Add to Boltarr: plain keys only, never assigned anywhere
    add = lambda f, name: client.post("/api/ssh-keys/from-found", json={"ip": IP, "user": ME, "fingerprint": found[f]["fp"], "name": name})
    assert add("restricted@box", "x").status_code == 400 and add("the-ca", "x").status_code == 400
    assert add("spare-copy", "x").status_code == 409
    r = add("me@laptop", "My laptop")
    assert r.status_code == 201 and r.json()["public_key"] == HAND
    assert all(a["name"] != "My laptop" for a in client.get(f"/api/hosts/{IP}/ssh-access").json())
    # a key gone from the device takes its "I know this one" with it
    _report(client, ("P", OPT + " restricted@box"))
    with get_conn() as c:
        assert c.execute("SELECT COUNT(*) FROM ssh_key_marks WHERE mark='known'").fetchone()[0] == 0


def test_the_same_key_on_other_devices(client, device):
    _report(client, ("K", OLD + " sold-laptop"))
    other = "10.35.0.11"
    client.post("/api/hosts", json={"ip": other, "hostname": "demo-other"})
    try:
        link = client.post(f"/api/hosts/{other}/deploy-link", json={"user": "pi"}).json()
        client.get(link["path"])
        client.post(link["path"] + "/done", content=f"#boltarr-report 1\nF K {OLD} sold-laptop\n".encode())
        assert {f["comment"]: f["also_on"] for f in status(client)["found"]}["sold-laptop"] == [{"ip": other, "label": "demo-other"}]
        g = next(g for g in client.get("/api/ssh-found").json() if g["comment"] == "sold-laptop")
        assert {d["label"] for d in g["devices"]} == {"demo-ssh-box", "demo-other"}
    finally:
        client.delete(f"/api/hosts/{other}")
    with get_conn() as c:     # deleting a device deletes what it reported
        hid = c.execute("SELECT id FROM hosts WHERE ip=?", (IP,)).fetchone()[0]
        assert c.execute("SELECT COUNT(*) FROM ssh_found_keys WHERE host_id != ?", (hid,)).fetchone()[0] == 0


def test_device_text_is_stored_as_plain_short_text(client, device):
    _report(client, ("K", HAND + ' <img src=x onerror=alert(1)> \x1b[2J' + "x" * 300))
    c = status(client)["found"][0]["comment"]
    assert c.startswith("<img src=x onerror=alert(1)>") and "\x1b" not in c and len(c) <= 100


# ── S-58: where each key is, the wrong machine, one key one name ─────────────

def _over(client):
    o = client.get("/api/ssh-overview").json()
    return o, {k["name"]: k for k in o["keys"]}


def _report_n(client, n, *found):
    link = client.post(f"/api/hosts/{IP}/deploy-link", json={"user": ME}).json()
    client.get(link["path"])
    body = f"#boltarr-report 1\nA 0\nI {n}\n" + "".join(f"F {flag} {k}\n" for flag, k in found)
    assert client.post(link["path"] + "/done", content=body.encode()).status_code == 200


def test_overview_says_where_each_key_is(client, device):
    _, ids = device
    o, keys = _over(client)
    assert [d["state"] for d in keys["Work laptop"]["devices"]] == ["planned"]           # command not run yet
    assert keys["Spare"]["devices"] == []
    _report_n(client, 2, ("K", K3 + " spare-by-hand"))
    o, keys = _over(client)
    d = keys["Work laptop"]["devices"][0]
    assert (d["ip"], d["label"], d["user"], d["state"]) == (IP, "demo-ssh-box", ME, "reported") and d["date"] and not d["old"]
    assert not d["count_off"] and not d["gone"] and not d["waiting"]
    assert [x["state"] for x in keys["Spare"]["devices"]] == ["hand"]                  # a copy added by hand
    # taken away in Boltarr: still there until the next run
    acc = next(a for a in client.get(f"/api/hosts/{IP}/ssh-access").json() if a["name"] == "Phone")
    client.delete(f"/api/ssh-access/{acc['id']}")
    assert [x["state"] for x in _over(client)[1]["Phone"]["devices"]] == ["removing"]
    # deleted from Boltarr: listed apart, still on the device
    client.delete(f"/api/ssh-keys/{ids['Phone']}")
    o, keys = _over(client)
    assert "Phone" not in keys and [(g["name"], [x["state"] for x in g["devices"]]) for g in o["deleted"]] == [("Phone", ["removing"])]
    # an old report
    with get_conn() as c:
        c.execute("UPDATE ssh_installs SET done_at='2020-01-01 00:00:00', sent_at='2020-01-01 00:00:00'"); c.commit()
    assert _over(client)[1]["Work laptop"]["devices"][0]["old"]


def test_overview_flags_a_count_that_didnt_match(client, device):
    _report_n(client, 1)                                                                # 2 sent, 1 counted
    assert _over(client)[1]["Work laptop"]["devices"][0]["count_off"]
    _report_n(client, 2)
    assert not _over(client)[1]["Work laptop"]["devices"][0]["count_off"]
    _report(client)                                                                     # no count in the report: unknown, not 0
    assert not _over(client)[1]["Work laptop"]["devices"][0]["count_off"]
    _report_n(client, 1)
    client.post(f"/api/hosts/{IP}/ssh-access", json={"ssh_key_id": device[1]["Spare"], "username": ME})
    spare = _over(client)[1]["Spare"]["devices"][0]
    assert spare["state"] == "planned" and not spare["count_off"]                      # only on what was installed


def test_overview_marks_a_changing_address(client, device):
    with get_conn() as c:
        c.execute("INSERT INTO subnets (name, cidr, dhcp_start, dhcp_end) VALUES ('demo ssh', '10.35.0.0/24', '10.35.0.2', '10.35.0.99')")
        c.commit()
    try:
        assert _over(client)[1]["Work laptop"]["devices"][0]["changing"]
        client.put(f"/api/hosts/{IP}", json={"no_dhcp_warn": True})                    # "I've reserved it"
        assert not _over(client)[1]["Work laptop"]["devices"][0]["changing"]
    finally:
        with get_conn() as c:
            c.execute("DELETE FROM subnets WHERE name='demo ssh'"); c.commit()


def test_a_plan_on_an_address_that_is_no_device_still_shows(client, device):
    _, ids = device
    with get_conn() as c:
        c.execute("INSERT INTO ssh_access (ssh_key_id, host_ip, username) VALUES (?, '10.35.0.77', 'root')", (ids["Spare"],)); c.commit()
    d = _over(client)[1]["Spare"]["devices"]
    assert [(x["label"], x["gone"], x["state"]) for x in d] == [("10.35.0.77", True, "planned")]
    with get_conn() as c:
        c.execute("DELETE FROM ssh_access WHERE host_ip='10.35.0.77'"); c.commit()


def test_the_same_key_twice_is_refused(client, device):
    r = client.post("/api/ssh-keys", json={"name": "Copy", "public_key": K1 + " another-comment"})
    assert r.status_code == 409 and "Work laptop" in r.json()["detail"]


def test_deleting_a_device_clears_keys_on_its_extra_addresses(client, device):
    _, ids = device
    with get_conn() as c:
        hid = c.execute("SELECT id FROM hosts WHERE ip=?", (IP,)).fetchone()[0]
        c.execute("INSERT INTO host_aliases (host_id, ip) VALUES (?, '10.35.0.12')", (hid,))
        c.execute("INSERT INTO ssh_access (ssh_key_id, host_ip, username) VALUES (?, '10.35.0.12', 'root')", (ids["Spare"],))
        c.commit()
    client.delete(f"/api/hosts/{IP}")
    with get_conn() as c:
        assert not c.execute("SELECT 1 FROM ssh_access WHERE host_ip IN (?, '10.35.0.12')", (IP,)).fetchone()


def _two_devices(c, mac_b="AA:00:00:35:00:02"):
    hid = c.execute("SELECT id FROM hosts WHERE ip=?", (IP,)).fetchone()[0]
    c.execute("UPDATE hosts SET mac='AA:00:00:35:00:01' WHERE id=?", (hid,))
    c.execute("INSERT INTO hosts (ip, hostname, mac) VALUES ('10.35.0.11', 'demo-kids-tablet', ?)", (mac_b,))
    c.commit()
    return hid


def test_wrong_machine_rule(client, device):
    with get_conn() as c:
        hid = _two_devices(c)
        link = {"host_id": hid}
        assert "made for demo-ssh-box, but it ran on demo-kids-tablet (10.35.0.11)" in ssh_deploy.wrong_machine(c, link, "10.35.0.11")
        assert ssh_deploy.wrong_machine(c, link, IP) is None                          # the device itself
        assert ssh_deploy.wrong_machine(c, link, "10.35.0.250") is None               # unknown (VPN, proxy, Docker)
        c.execute("UPDATE hosts SET mac='AA:00:00:35:00:01' WHERE ip='10.35.0.11'"); c.commit()
        assert ssh_deploy.wrong_machine(c, link, "10.35.0.11") is None                # same card: it moved
        c.execute("UPDATE hosts SET mac=NULL WHERE ip='10.35.0.11'"); c.commit()
        assert ssh_deploy.wrong_machine(c, link, "10.35.0.11") is None                # can't tell
        c.execute("DELETE FROM hosts WHERE ip='10.35.0.11'"); c.commit()


def test_the_command_refuses_to_run_on_another_known_device(client, bridge, shell, device, monkeypatch):
    from backend import main
    home, _ = device
    with get_conn() as c:
        _two_devices(c)
    monkeypatch.setattr(main, "_client_ip", lambda request: "10.35.0.11")
    try:
        link = client.post(f"/api/hosts/{IP}/deploy-link", json={"user": ME, "origin": bridge}).json()
        code = link["path"].rsplit("/", 1)[1]
        rc, out, _ = run(client, bridge, shell, home, code=code)
        assert rc == 1 and "made for demo-ssh-box, but it ran on demo-kids-tablet" in out and "Nothing was changed" in out
        assert ak(home) == NASTY.encode()
        assert client.get(link["path"]).status_code == 404                              # that code is spent
        assert status(client)["state"] == "none"                                        # nothing recorded
    finally:
        with get_conn() as c:
            c.execute("DELETE FROM hosts WHERE ip='10.35.0.11'"); c.commit()


def test_a_sold_laptops_key_comes_off_every_device_on_the_next_run(client, bridge, shell, device):
    """Owner: 'I sold a laptop… when I delete its key, the next deploy should remove that key on
    its own, not everything else' — Boltarr's own copies and (with also_hand) copies added by hand."""
    home, ids = device
    rc, out, tag = run(client, bridge, shell, home)                                   # the device reports HAND (added by hand)
    assert rc == 0, out
    sold = client.post("/api/ssh-keys", json={"name": "Sold laptop", "public_key": HAND}).json()["id"]
    assert [d["state"] for d in _over(client)[1]["Sold laptop"]["devices"]] == ["hand"]
    assert client.delete(f"/api/ssh-keys/{sold}?also_hand=true").status_code == 204
    o = _over(client)[0]
    assert [(g["name"], [d["state"] for d in g["devices"]]) for g in o["deleted"]] == [("Sold laptop", ["removing"])]
    assert not any(g["fp"] == o["deleted"][0]["fp"] for g in o["found"])                # listed once, with the key
    before = ak(home).decode()
    rc, out, _ = run(client, bridge, shell, home)                                     # the next deploy, for anything
    assert rc == 0, out
    after = ak(home).decode()
    assert blob(HAND) not in after                                                    # the sold laptop's key is gone…
    assert [l for l in before.split("\n") if blob(HAND) not in l] == after.split("\n")   # …and nothing else changed
    assert _over(client)[0]["deleted"] == []


def test_deleting_a_key_without_also_hand_leaves_hand_copies(client, device):
    _report(client, ("K", HAND + " me@laptop"))
    sold = client.post("/api/ssh-keys", json={"name": "Sold laptop", "public_key": HAND}).json()["id"]
    client.delete(f"/api/ssh-keys/{sold}")
    with get_conn() as c:
        assert not c.execute("SELECT 1 FROM ssh_key_marks WHERE mark='remove'").fetchone()
