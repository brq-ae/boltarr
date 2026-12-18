"""S-37 (v0.35.0): login-off hardening. Decided with the owner 2026-12-04.
- The name check (DNS rebinding): with no password set, Boltarr only answers at IPs,
  local names and names you allowed; with login on only the login/setup calls are
  checked. Names are allowed by you (from a page already allowed), never learned
  from a login; names used by logins from before the upgrade are trusted once.
- A restore keeps today's login, reverse proxies and SSH keys; on a Boltarr without
  a password the backup's login comes back only with its login password."""
import io
import time
import zipfile

import pytest
from fastapi.testclient import TestClient

from backend import auth, hostcheck, proxies
from backend.database import get_conn
from backend.main import app

H = {"X-Boltarr": "1"}
PW = "correct-horse-1"


def _from(host):
    async def wrapped(scope, receive, send):
        if scope["type"] == "http":
            scope = dict(scope, client=(host, 50000))
        await app(scope, receive, send)
    return wrapped


def _at(name, peer="192.168.1.50", **kw):
    """A browser on the LAN (peer) that opened Boltarr at `name`."""
    return TestClient(_from(peer), base_url=f"http://{name}:12100", headers=H, **kw)


@pytest.fixture
def tidy(client):
    yield
    auth.clear_password()
    auth._fails.clear()
    with get_conn() as conn:
        for t in ("allowed_hosts", "refused_hosts", "trusted_proxies", "ssh_access", "ssh_keys"):
            conn.execute(f"DELETE FROM {t}")
        conn.commit()
    hostcheck.invalidate()
    proxies.invalidate()


def _login(c):
    r = c.post("/api/auth/setup", json={"username": "admin", "password": PW})
    assert r.status_code == 200, r.text
    assert c.post("/api/auth/confirm", json={"password": PW}).status_code == 200      # S-42: restore etc. unlocked


# ── The name check ────────────────────────────────────────────────────────────

def test_login_off_refuses_unknown_names(tidy):
    evil = _at("evil.example")
    r = evil.get("/api/hosts")
    assert r.status_code == 421 and "Addresses" in r.json()["detail"]
    page = evil.get("/")
    assert page.status_code == 421 and "didn&#x27;t open" in page.text or "didn't open" in page.text
    assert "<script" not in page.text.lower()
    assert evil.post("/api/auth/setup", json={"username": "x", "password": "taken-over-1"}).status_code == 421
    assert evil.get("/api/version").status_code == 200                       # health checks
    # these always work
    for name in ("192.168.1.20", "localhost", "nas", "nas.local", "box.home.arpa", "srv.lan"):
        assert _at(name).get("/api/hosts").status_code == 200, name
    assert hostcheck.is_safe_name("fd00::5") and not hostcheck.is_safe_name("evil.example")
    names = [x["name"] for x in hostcheck.listing()["refused"]]
    assert names == ["evil.example"]


def test_from_this_machine_a_listed_proxy_or_with_an_api_key(tidy):
    assert _at("boltarr.example.com", peer="127.0.0.1").get("/api/hosts").status_code == 200    # a tunnel on the box
    proxies.add("192.168.1.30")
    assert _at("boltarr.example.com", peer="192.168.1.30").get("/api/hosts").status_code == 200
    r = _at("boltarr.example.com").get("/api/v1/hosts", headers={"Authorization": "Bearer blt_whatever"})
    assert r.status_code != 421                                                  # the key path decides


def test_you_allow_a_name_and_a_strangers_page_cant(tidy):
    evil = _at("evil.example")
    assert evil.post("/api/addresses", json={"name": "evil.example"}).status_code == 421   # can't allow itself
    me = _at("192.168.1.20")
    assert me.post("/api/addresses", json={"name": "https://boltarr.example.com/"}).status_code == 201
    assert me.post("/api/addresses", json={"name": "bad name"}).status_code == 422
    assert _at("boltarr.example.com").get("/api/hosts").status_code == 200
    assert me.delete("/api/addresses/boltarr.example.com").status_code == 200
    assert _at("boltarr.example.com").get("/api/hosts").status_code == 421


def test_login_on_checks_only_the_login_door(tidy):
    me = _at("192.168.1.20")
    _login(me)
    evil = _at("evil.example")
    assert evil.get("/api/hosts").status_code == 401             # no cookie on a stranger's name: login protects
    assert evil.post("/api/auth/login", json={"username": "admin", "password": PW}).status_code == 421
    assert me.get("/api/hosts").status_code == 200


def test_a_login_never_teaches_a_name(tidy):
    me = _at("192.168.1.20")
    _login(me)
    hostcheck.allow("phish.example")                             # pretend the owner was tricked once…
    hostcheck.remove("phish.example")
    c = _at("phish.example")
    assert c.post("/api/auth/login", json={"username": "admin", "password": PW}).status_code == 421
    assert "phish.example" not in hostcheck.allowed()


def test_a_login_from_before_the_upgrade_keeps_its_name(tidy):
    me = _at("192.168.1.20")
    _login(me)
    with get_conn() as conn:                                     # the check started after that login
        conn.execute("UPDATE app_meta SET v='2999-01-01T00:00:00+00:00' WHERE k='host_check_since'")
        conn.commit()
    try:
        c = _at("boltarr.example.com")
        cookie = {"Cookie": f"{auth.COOKIE}={me.cookies.get(auth.COOKIE)}"}
        assert c.get("/api/hosts", headers=cookie).status_code == 200
        assert "boltarr.example.com" in hostcheck.allowed()
    finally:
        with get_conn() as conn:
            conn.execute("UPDATE app_meta SET v='2000-01-01T00:00:00+00:00' WHERE k='host_check_since'")
            conn.commit()


def test_upgrade_grace_for_a_proxy_in_docker_on_this_machine(tidy, monkeypatch):
    import ipaddress
    monkeypatch.setattr(hostcheck, "_bridge_nets", lambda: [ipaddress.ip_network("172.18.0.0/16")])
    npm = _at("boltarr.example.com", peer="172.18.0.5")
    assert npm.get("/api/hosts").status_code == 200              # not refused yet
    here = npm.get("/api/addresses/here").json()
    assert here["grace"] is True and here["peer"] == "172.18.0.5"
    ref = hostcheck.listing()["refused"][0]
    assert ref["grace"] is True and ref["bridge"] is True
    monkeypatch.setattr(hostcheck, "grace_until", lambda: "2000-01-01T00:00:00+00:00")
    assert npm.get("/api/hosts").status_code == 421               # after the grace
    assert _at("boltarr.example.com", peer="192.168.1.50").get("/api/hosts").status_code == 421


def test_env_var_turns_it_off(tidy, monkeypatch):
    monkeypatch.setenv("BOLTARR_ALLOWED_HOSTS", "*")
    assert _at("evil.example").get("/api/hosts").status_code == 200
    assert hostcheck.listing()["off_by_env"] is True


# ── Restore keeps today's security state ──────────────────────────────────────

def _backup(c) -> bytes:
    r = c.post("/api/backup", json={})
    assert r.status_code == 200
    return r.content


def _key(name):
    with get_conn() as conn:
        conn.execute("INSERT INTO ssh_keys (name, public_key, fingerprint) VALUES (?, ?, ?)",
                     (name, f"ssh-ed25519 AAAA{name} {name}", f"SHA256:{name}"))
        conn.commit()


def _keys():
    with get_conn() as conn:
        return sorted(r[0] for r in conn.execute("SELECT name FROM ssh_keys"))


def test_restore_keeps_todays_login_proxies_and_ssh_keys(tidy):
    me = _at("192.168.1.20")
    _login(me)
    proxies.add("192.168.1.31", may_user=True)
    _key("old-laptop")
    hostcheck.allow("in-backup.example")
    backup = _backup(me)
    # after the backup: password changed, proxy and lost laptop's key removed, a new name allowed
    assert me.post("/api/auth/password", json={"current": PW, "new": "newer-horse-2"}).status_code == 200
    for p in proxies.list_all():
        proxies.remove(p["id"])
    with get_conn() as conn:
        conn.execute("DELETE FROM ssh_keys WHERE name='old-laptop'")
        conn.commit()
    _key("new-laptop")
    hostcheck.remove("in-backup.example")
    hostcheck.allow("today.example")
    assert me.post("/api/auth/confirm", json={"password": "newer-horse-2"}).status_code == 200   # S-42: re-ask for Restore
    chk = me.post("/api/restore/check", files={"file": ("b.zip", backup, "application/zip")}).json()
    assert chk["login"] == {"mode": "kept"} and chk["ssh"]["today"] == 1
    r = me.post(f"/api/restore/{chk['token']}", json={})
    assert r.status_code == 200 and r.json()["login"] == "kept"
    a = auth.auth_config()
    assert auth.verify_password("newer-horse-2", a["password_hash"])              # today's password stays
    assert me.get("/api/hosts").status_code == 200                                # still logged in
    assert proxies.list_all() == []                                               # the removed proxy stays gone
    assert _keys() == ["new-laptop"]                                              # the lost laptop's key too
    assert {"in-backup.example", "today.example"} <= hostcheck.allowed()         # names: both


def test_restore_onto_a_box_without_password_needs_the_backups_login_password(tidy):
    me = _at("192.168.1.20")
    _login(me)
    old_secret = auth.auth_config()["secret"]
    backup = _backup(me)
    auth.clear_password()                                          # a new machine: no password
    fresh = _at("192.168.1.20")

    def check():
        c = fresh.post("/api/restore/check", files={"file": ("b.zip", backup, "application/zip")}).json()
        assert c["login"] == {"mode": "backup_has_login", "username": "admin"}
        return c["token"]

    t = check()
    r = fresh.post(f"/api/restore/{t}", json={"login": "with", "password": "wrong-horse-9"})
    assert r.status_code == 422 and "login password" in r.json()["detail"]
    assert not auth.auth_config().get("enabled")                   # nothing changed
    r = fresh.post(f"/api/restore/{t}", json={"login": "with", "password": PW})
    assert r.status_code == 200 and r.json()["login"] == "backup"
    a = auth.auth_config()
    assert a["enabled"] and a["secret"] != old_secret              # old cookies from that time don't work
    assert fresh.get("/api/hosts").status_code == 200              # and you're logged in
    assert me.get("/api/hosts").status_code == 401                 # the old browser session isn't

    auth.clear_password()
    t = check()
    r = fresh.post(f"/api/restore/{t}", json={"login": "without"})
    assert r.status_code == 200 and r.json()["login"] == "setup"
    a = auth.auth_config()
    assert not a.get("password_hash") and a.get("setup_pending")   # "create a password" next


def test_dismiss_a_refused_name_and_it_comes_back_marked(tidy):
    evil = _at("evil.example")
    evil.get("/api/hosts"); evil.get("/api/hosts")
    me = _at("192.168.1.20")
    assert me.delete("/api/addresses/refused/evil.example").status_code == 200
    assert me.get("/api/addresses").json()["refused"] == []
    assert evil.get("/api/hosts").status_code == 421                  # still refused
    r = me.get("/api/addresses").json()["refused"]
    assert r[0]["name"] == "evil.example" and r[0]["count"] == 3 and r[0]["came_back"] is True
    assert me.delete("/api/addresses/refused/nothing.example").status_code == 404
