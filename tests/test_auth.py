"""F-01: optional login — off by default, gate + cookie sessions, CSRF header,
wrong-password slowdown, trusted proxy, first-run setup, reset command."""
import time

import pytest
from fastapi.testclient import TestClient

from backend import auth, config
from backend.main import app

H = {"X-Boltarr": "1"}
PW = "correct-horse-1"


def _anon():
    return TestClient(app)


@pytest.fixture
def login_on(client):
    """Turn login on for one test, always back off afterwards."""
    auth._fails.clear()
    me = _anon()
    r = me.post("/api/auth/setup", json={"username": "admin", "password": PW}, headers=H)
    assert r.status_code == 200, r.text
    assert me.post("/api/auth/confirm", json={"password": PW}, headers=H).status_code == 200   # S-42
    try:
        yield me
    finally:
        auth.clear_password()
        auth._fails.clear()


def test_off_by_default_everything_open(client):
    assert client.get("/api/auth/status").json()["enabled"] is False
    assert _anon().get("/api/hosts").status_code == 200
    # F-15: even with login off, a change without X-Boltarr (a forged cross-site request) is refused
    r = _anon().put("/api/settings/all", json={"ip_history": {"stale_days": 30}})
    assert r.status_code == 403 and "X-Boltarr" in r.text
    assert _anon().put("/api/settings/all", json={"ip_history": {"stale_days": 30}}, headers=H).status_code == 200
    r = _anon().post("/api/scan/preview", content=b'{"timing":"T4"}')       # no-cors fetch: no Content-Type, no header
    assert r.status_code == 403


def test_gate_when_on(login_on):
    anon = _anon()
    assert anon.get("/api/hosts").status_code == 401
    r = anon.get("/", follow_redirects=False)
    assert r.status_code == 303 and r.headers["location"] == "/login.html"
    for open_path in ("/login.html", "/js/login.js", "/css/style.css", "/api/version", "/api/auth/status"):
        assert anon.get(open_path).status_code == 200, open_path
    assert anon.get("/js/app/core.js", follow_redirects=False).status_code == 303
    assert login_on.get("/api/hosts").status_code == 200          # the browser that set it up stays in


def test_login_and_cookie_flags(login_on):
    anon = _anon()
    assert anon.post("/api/auth/login", json={"password": "nope-nope"}, headers=H).status_code == 401
    assert anon.post("/api/auth/login", json={"username": "bob", "password": PW}, headers=H).status_code == 401
    r = anon.post("/api/auth/login", json={"username": "admin", "password": PW}, headers=H)
    assert r.status_code == 200
    sc = r.headers["set-cookie"].lower()
    assert "httponly" in sc and "samesite=lax" in sc and "max-age=5184000" in sc       # S-42: 60 days
    assert anon.get("/api/hosts").status_code == 200
    assert anon.get("/api/auth/status").json() == {"enabled": True, "setup_pending": False,
                                                   "logged_in": True, "username": "admin", "via_proxy": False}


def test_changes_need_the_header(login_on):
    assert login_on.put("/api/settings/all", json={"ip_history": {"stale_days": 30}}).status_code == 403
    assert login_on.put("/api/settings/all", json={"ip_history": {"stale_days": 30}}, headers=H).status_code == 200


def test_wrong_password_slowdown(login_on):
    anon = _anon()
    for _ in range(5):
        assert anon.post("/api/auth/login", json={"password": "wrong-pass"}, headers=H).status_code == 401
    r = anon.post("/api/auth/login", json={"password": PW}, headers=H)   # even the right one waits
    assert r.status_code == 429 and int(r.headers["retry-after"]) > 0


def test_password_change_logs_out_other_browsers(login_on):
    other = _anon()
    other.post("/api/auth/login", json={"password": PW}, headers=H)
    assert other.get("/api/hosts").status_code == 200
    r = login_on.post("/api/auth/password", json={"current": PW, "new": "new-password-2"}, headers=H)
    assert r.status_code == 200
    assert other.get("/api/hosts").status_code == 401
    assert login_on.get("/api/hosts").status_code == 200           # this browser got a fresh cookie
    assert login_on.post("/api/auth/password", json={"current": "bad", "new": "x" * 9}, headers=H).status_code == 401


def test_short_password_refused(client):
    r = _anon().post("/api/auth/setup", json={"password": "short"}, headers=H)
    assert r.status_code == 422
    assert client.get("/api/auth/status").json()["enabled"] is False


def test_tampered_or_expired_cookie_rejected(login_on):
    a = auth.auth_config()
    good = auth.make_session(a)
    payload, sig = good.rsplit(".", 1)
    assert auth.read_session(a, good) == "admin"
    assert auth.read_session(a, payload + "." + sig[:-2] + "AA") is None
    old = auth.SESSION_DAYS
    auth.SESSION_DAYS = -1                                            # S-42: the length is fixed in code now
    try:
        assert auth.read_session(a, auth.make_session(a)) is None
    finally:
        auth.SESSION_DAYS = old


def test_trusted_proxy_only_from_listed_ips():
    """v0.33.0: the login service's addresses are reverse proxies ticked "may also say who is logged in"."""
    from backend import proxies
    a = {"trust_proxy": True, "proxy_header": "Remote-User"}
    proxies.set_user_networks("10.0.0.5, 172.18.0.0/16")
    proxies.add("10.0.0.7")                                        # a proxy NOT trusted to say who's logged in
    try:
        assert auth.proxy_user(a, "10.0.0.5", {"Remote-User": "alice"}) == "alice"
        assert auth.proxy_user(a, "172.18.3.4", {"Remote-User": "alice"}) == "alice"
        assert auth.proxy_user(a, "10.0.0.6", {"Remote-User": "alice"}) is None      # not the proxy
        assert auth.proxy_user(a, "10.0.0.7", {"Remote-User": "alice"}) is None      # a proxy, but not for logins
        assert auth.proxy_user(a, "10.0.0.5", {}) is None                           # no header
        assert auth.proxy_user(dict(a, trust_proxy=False), "10.0.0.5", {"Remote-User": "x"}) is None
    finally:
        for p in proxies.list_all():
            proxies.remove(p["id"])


def test_proxy_settings_validation(login_on):
    from backend import proxies
    try:
        r = login_on.put("/api/auth/settings", json={"trust_proxy": True}, headers=H)
        assert r.status_code == 422                                     # needs an IP first
        assert login_on.put("/api/auth/settings", json={"trusted_proxies": "not-an-ip"}, headers=H).status_code == 422
        r = login_on.put("/api/auth/settings", json={"trusted_proxies": "10.0.0.5", "trust_proxy": True}, headers=H)
        assert r.status_code == 200 and r.json()["trust_proxy"] is True
        assert r.json()["trusted_proxies"] == "10.0.0.5"
        assert [p["may_set_user"] for p in proxies.list_all()] == [True]       # it lives in the proxies list now
    finally:
        for p in proxies.list_all():
            proxies.remove(p["id"])


def test_disable_needs_password_and_reopens(login_on):
    assert login_on.post("/api/auth/disable", json={"password": "wrong"}, headers=H).status_code == 401
    assert login_on.post("/api/auth/disable", json={"password": PW}, headers=H).status_code == 200
    assert _anon().get("/api/hosts").status_code == 200


def test_settings_api_never_returns_secrets(login_on):
    body = login_on.get("/api/auth/settings").text + login_on.get("/api/settings").text
    a = auth.auth_config()
    assert a["password_hash"] not in body and a["secret"] not in body


def test_first_run_setup_gate_and_skip(client):
    cfg = config.get_config(); cfg["auth"]["setup_pending"] = True; config.save_config(cfg)
    try:
        anon = _anon()
        r = anon.get("/api/hosts")
        assert r.status_code == 401 and "password" in r.json()["detail"]
        assert anon.get("/api/auth/status").json()["setup_pending"] is True
        assert anon.post("/api/auth/skip-setup", headers=H).status_code == 200
        assert anon.get("/api/hosts").status_code == 200
    finally:
        cfg = config.get_config(); cfg["auth"]["setup_pending"] = False; config.save_config(cfg)


def test_reset_password_command(login_on, capsys):
    from backend import reset_password
    reset_password.main()
    assert "login is now off" in capsys.readouterr().out
    assert _anon().get("/api/hosts").status_code == 200
    assert login_on.get("/api/auth/status").json()["enabled"] is False


def test_password_hashing():
    h = auth.hash_password("pässwörd-1")
    assert h.startswith("scrypt$") and "pässwörd" not in h
    assert auth.verify_password("pässwörd-1", h) and not auth.verify_password("pässwörd-2", h)
    assert auth.hash_password("same") != auth.hash_password("same")   # salted


# ── SSH deploy command with login on: a one-time link ───────────────────────────

def test_deploy_link_works_once_without_login(login_on, monkeypatch):
    from backend import main
    from backend.database import get_conn
    me, anon = login_on, _anon()
    kid = me.post("/api/ssh-keys", json={"name": "demo-laptop", "public_key":
                  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIERlbW9LZXlGb3JEZXBsb3lMaW5rVGVzdDAwMDAwMDAw"}, headers=H).json()["id"]
    try:
        me.post("/api/hosts", json={"ip": "10.31.0.7", "hostname": "demo-deploy"}, headers=H)
        assert me.post("/api/hosts/10.31.0.7/ssh-access", json={"ssh_key_id": kid, "username": "demo"}, headers=H).status_code < 300
        assert anon.get("/api/hosts/10.31.0.7/authorized-keys?user=demo").status_code == 401     # still needs login
        assert anon.post("/api/hosts/10.31.0.7/deploy-link", json={"user": "demo"}, headers=H).status_code == 401
        assert me.post("/api/hosts/10.31.0.7/deploy-link", json={"user": "demo"}).status_code == 403   # needs Boltarr's header
        assert me.post("/api/hosts/10.31.0.7/deploy-link", json={"user": "x y"}, headers=H).status_code == 400
        link = me.post("/api/hosts/10.31.0.7/deploy-link", json={"user": "demo"}, headers=H).json()
        assert link["expires_in"] == 600 and link["path"].startswith("/api/deploy-keys/")
        path = link["path"][1:]
        r = anon.get("/" + path)                                       # the other machine: no login
        assert r.status_code == 200 and "AAAAC3NzaC1lZDI1NTE5AAAAIERlbW9LZXlGb3JE" in r.text and "demo-laptop" in r.text
        assert anon.get("/" + path).status_code == 404                 # works once
        assert anon.get("/api/deploy-keys/made-up-code").status_code == 404
        link = me.post("/api/hosts/10.31.0.7/deploy-link", json={"user": "demo"}, headers=H).json()
        code = link["path"].rsplit("/", 1)[1]
        from backend import ssh_deploy
        ssh_deploy._links[code]["exp"] = time.monotonic() - 1        # 10 minutes later
        assert anon.get(f"/api/deploy-keys/{code}").status_code == 404
    finally:
        me.delete("/api/hosts/10.31.0.7", headers=H)
        me.delete(f"/api/ssh-keys/{kid}", headers=H)


# ── S-42 (Bundle 4): easier, safer login ──────────────────────────────────────

def test_risky_actions_ask_for_the_password_again(client):
    """Logged in isn't enough for the few things you can't undo: type the password again (5 minutes)."""
    auth._fails.clear()
    me = _anon()
    assert me.post("/api/auth/setup", json={"username": "admin", "password": PW}, headers=H).status_code == 200
    try:
        for method, path, body in (("post", "/api/backup", {"password": None}), ("get", "/api/backup", None),
                                   ("post", "/api/api-keys", {"name": "demo"}), ("post", "/api/proxies", {"network": "10.9.9.9"}),
                                   ("put", "/api/auth/settings", {"proxy_header": "Remote-User"}),
                                   ("post", "/api/factory-reset", {"confirm": "DELETE"})):
            r = getattr(me, method)(path, json=body, headers=H) if body is not None else getattr(me, method)(path, headers=H)
            assert r.status_code == 428 and r.headers["x-boltarr-confirm"] == "password", (path, r.status_code)
        assert me.post("/api/backup", json={"password": "demo-backup-pw-1"}, headers=H).status_code == 200   # protected: no re-ask
        assert me.get("/api/hosts", headers=H).status_code == 200                                         # normal use: no re-ask
        assert me.post("/api/auth/confirm", json={"password": "wrong-pass-1"}, headers=H).status_code == 401
        assert me.post("/api/auth/confirm", json={"password": PW}, headers=H).status_code == 200
        assert me.get("/api/backup", headers=H).status_code == 200                                         # unlocked now
        # …for 5 minutes only
        data = auth.session_data(auth.auth_config(), me.cookies.get(auth.COOKIE))
        assert 0 < data["su"] - time.time() <= auth.CONFIRM_SECONDS
    finally:
        auth.clear_password()
        auth._fails.clear()


def test_login_off_never_reasks():
    assert _anon().get("/api/backup", headers=H).status_code == 200


def test_remember_this_device_and_renewal(client):
    """Remembered = 60 days from the LAST visit (renewed once a day); not remembered = a browser-session cookie."""
    auth._fails.clear()
    me = _anon()
    assert me.post("/api/auth/setup", json={"username": "admin", "password": PW}, headers=H).status_code == 200
    try:
        other = _anon()
        r = other.post("/api/auth/login", json={"password": PW, "remember": False}, headers=H)
        sc = r.headers["set-cookie"].lower()
        assert r.status_code == 200 and "max-age" not in sc                      # ends with the browser
        a = auth.auth_config()
        assert auth.session_data(a, other.cookies.get(auth.COOKIE))["exp"] - time.time() <= auth.SHORT_SESSION
        # a two-day-old remembered cookie is renewed on the next visit, keeping when it first logged in
        old = time.time
        try:
            time.time = lambda: old() - 2 * 86400
            stale = auth.make_session(a, True)
        finally:
            time.time = old
        first = auth.session_data(a, stale)["org"]
        fresh = TestClient(app)
        fresh.cookies.set(auth.COOKIE, stale)
        r = fresh.get("/api/hosts", headers=H)
        assert r.status_code == 200 and "max-age=5184000" in r.headers.get("set-cookie", "").lower()
        new = auth.session_data(a, r.headers["set-cookie"].split(";")[0].split("=", 1)[1])
        assert new["iat"] > first + 86400 and new["org"] == first and new["exp"] - time.time() > 59 * 86400
    finally:
        auth.clear_password()
        auth._fails.clear()
