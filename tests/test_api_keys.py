"""S-26: read-only API keys (/api/v1). Decisions from the owner + debate 2026-12-01:
keys made only with login on; one deny-by-default gate (GET on the exact v1 paths);
one address per key; a revoked key never works again, not even after a restore."""
import io
import zipfile

import pytest
from fastapi.testclient import TestClient

from backend import api_keys, auth, proxies
from backend.database import get_conn
from backend.main import app

H = {"X-Boltarr": "1"}
PW = "correct-horse-1"
ME = "127.0.0.1"             # the connection address our clients use (see _from)


def _from(host):
    """The app as seen from a given connection address (TestClient's own is 'testclient')."""
    async def wrapped(scope, receive, send):
        if scope["type"] == "http":
            scope = dict(scope, client=(host, 50000))
        await app(scope, receive, send)
    return wrapped


def _anon():
    return TestClient(_from(ME))


def _bearer(key, **extra):
    return {"Authorization": f"Bearer {key}", **extra}


@pytest.fixture
def admin(client):
    """Login on for one test (a signed-in admin), always back off and keys gone afterwards."""
    auth._fails.clear()
    me = _anon()
    r = me.post("/api/auth/setup", json={"username": "admin", "password": PW}, headers=H)
    assert r.status_code == 200, r.text
    assert me.post("/api/auth/confirm", json={"password": PW}, headers=H).status_code == 200   # S-42: risky actions unlocked
    try:
        yield me
    finally:
        auth.clear_password()
        auth._fails.clear()
        with get_conn() as conn:
            conn.execute("DELETE FROM api_keys")
            conn.execute("DELETE FROM trusted_proxies")
            conn.execute("DELETE FROM hosts WHERE ip LIKE '10.26.%'")
            conn.commit()
        proxies.invalidate()


def _make(admin, ip="127.0.0.1", **kw):
    r = admin.post("/api/api-keys", json={"name": "demo app", "ip": ip, **kw}, headers=H)
    assert r.status_code == 201, r.text
    return r.json()["key"], r.json()["item"]


def _key_client():
    """Another app on 127.0.0.1, with no login cookie."""
    return TestClient(_from(ME))


def test_keys_only_made_with_login_on(client):
    r = client.post("/api/api-keys", json={"name": "x", "ip": "127.0.0.1"})
    assert r.status_code == 409 and "login" in r.json()["detail"].lower()
    assert client.get("/api/api-keys").json()["login_on"] is False


def test_key_reads_v1_and_nothing_else(admin):
    key, item = _make(admin)
    assert key.startswith("blt_") and len(key) > 40
    assert "key_hash" not in item and item["hint"].startswith("blt_")
    with get_conn() as conn:                     # only the hash is stored
        assert conn.execute("SELECT key_hash FROM api_keys").fetchone()[0] == api_keys.hash_key(key)
    c = _key_client()
    for path in ("/api/v1/hosts", "/api/v1/services", "/api/v1/subnets", "/api/v1/change-events"):
        assert c.get(path, headers=_bearer(key)).status_code == 200, path
    # deny by default: the app's own routes, prefixes, settings, backups, SSH keys
    for path in ("/api/hosts", "/api/settings", "/api/backup", "/api/ssh-keys", "/api/api-keys",
                 "/api/v1/hosts/1.2.3.4/ssh", "/api/v1/", "/api/v1/hosts/", "/"):
        assert c.get(path, headers=_bearer(key)).status_code == 403, path
    # read only, even with Boltarr's own header
    r = c.post("/api/v1/hosts", headers=_bearer(key, **H))
    assert r.status_code == 403
    assert c.delete("/api/api-keys/1", headers=_bearer(key, **H)).status_code == 403


def test_key_with_a_valid_login_is_still_limited(admin):
    key, _ = _make(admin, ip=ME)
    # the admin's browser cookie rides along: the key path still ignores it
    assert admin.get("/api/hosts", headers=_bearer(key)).status_code == 403
    assert admin.get("/api/hosts").status_code == 200
    assert admin.get("/api/v1/hosts", headers=_bearer(key)).status_code == 200
    assert "set-cookie" not in admin.get("/api/v1/hosts", headers=_bearer(key)).headers


def test_wrong_ip_forwarded_for_and_url_keys_refused(admin):
    key, _ = _make(admin, ip="10.26.0.9")
    c = _key_client()
    r = c.get("/api/v1/hosts", headers=_bearer(key))
    # a VALID key from the wrong place: 403, and the address isn't echoed to the caller
    assert r.status_code == 403 and r.json() == {"detail": "This API key isn't allowed from this address"}
    # a spoofed X-Forwarded-For doesn't help: no reverse proxy is listed, so the header is ignored
    assert c.get("/api/v1/hosts", headers=_bearer(key, **{"X-Forwarded-For": "10.26.0.9"})).status_code == 403
    assert c.get(f"/api/v1/hosts?api_key={key}").status_code == 400
    r = c.get("/api/v1/hosts", headers=_bearer("blt_made-up"))
    assert r.status_code == 401 and r.json() == {"detail": "Invalid API key"}
    assert r.headers["www-authenticate"] == 'Bearer error="invalid_token"'


def test_revoke_and_expiry_work_at_once(admin):
    key, item = _make(admin)
    c = _key_client()
    assert c.get("/api/v1/subnets", headers=_bearer(key)).status_code == 200
    assert admin.delete(f"/api/api-keys/{item['id']}", headers=H).status_code == 200
    assert c.get("/api/v1/subnets", headers=_bearer(key)).status_code == 401
    key2, item2 = _make(admin, expires_days=30)
    assert item2["expires_at"]
    with get_conn() as conn:
        conn.execute("UPDATE api_keys SET expires_at='2000-01-01T00:00:00+00:00' WHERE id=?", (item2["id"],))
        conn.commit()
    assert c.get("/api/v1/subnets", headers=_bearer(key2)).status_code == 401


def test_bad_input_refused(admin):
    assert admin.post("/api/api-keys", json={"ip": "nas"}, headers=H).status_code == 422
    assert admin.post("/api/api-keys", json={"allowed": "10.26.0.0/33"}, headers=H).status_code == 422
    assert admin.post("/api/api-keys", json={"ip": "10.26.0.1", "expires_days": 99999}, headers=H).status_code == 422


# ── "Only from" is optional (v0.33.0) ─────────────────────────────────────────

def test_only_from_any_ranges_and_lists(admin):
    c = _key_client()
    r = admin.post("/api/api-keys", json={"name": "any"}, headers=H)       # nothing given: the default
    assert r.status_code == 201 and r.json()["item"]["allowed_ip"] == ""  # no proxy listed → any address
    assert c.get("/api/v1/hosts", headers=_bearer(r.json()["key"])).status_code == 200
    k2, i2 = _make(admin, ip="10.26.0.0/24, 127.0.0.0/8")
    assert i2["allowed_ip"] == "10.26.0.0/24, 127.0.0.0/8"
    assert c.get("/api/v1/hosts", headers=_bearer(k2)).status_code == 200
    k3, _ = _make(admin, ip="home")
    assert c.get("/api/v1/hosts", headers=_bearer(k3)).status_code == 200  # 127.0.0.1 is home
    assert api_keys.allowed_from("home", "192.168.1.30") and not api_keys.allowed_from("home", "8.8.8.8")


def test_edit_only_from_and_refusals_are_recorded(admin):
    key, item = _make(admin, ip="10.26.0.9")
    c = _key_client()
    api_keys._last_write.clear()
    for _ in range(3):
        assert c.get("/api/v1/hosts", headers=_bearer(key)).status_code == 403
    row = [k for k in admin.get("/api/api-keys").json()["keys"] if k["id"] == item["id"]][0]
    assert row["last_refused_from"] == ME and row["last_refused_at"] and row["refused_count"] >= 1
    assert row["refused_via_proxy"] is False
    # fix it from Settings: the refusal record is cleared, the key works, "used from" is recorded
    assert admin.patch(f"/api/api-keys/{item['id']}", json={"allowed": ME}, headers=H).status_code == 200
    assert admin.patch(f"/api/api-keys/{item['id']}", json={"allowed": "nope"}, headers=H).status_code == 422
    assert c.get("/api/v1/hosts", headers=_bearer(key)).status_code == 200
    row = [k for k in admin.get("/api/api-keys").json()["keys"] if k["id"] == item["id"]][0]
    assert row["last_used_from"] == ME and row["last_refused_from"] is None and row["refused_count"] == 0


def test_refused_through_an_unlisted_proxy_is_flagged(admin):
    key, item = _make(admin, ip="10.26.0.9")
    api_keys._last_write.clear()
    r = _key_client().get("/api/v1/hosts", headers=_bearer(key, **{"X-Forwarded-For": "10.26.0.50"}))
    assert r.status_code == 403
    row = [k for k in admin.get("/api/api-keys").json()["keys"] if k["id"] == item["id"]][0]
    assert row["refused_via_proxy"] is True and row["last_refused_from"] == ME   # the proxy, not the header


def test_editing_needs_login(admin):
    _, item = _make(admin)
    auth.clear_password()
    assert _anon().patch(f"/api/api-keys/{item['id']}", json={"allowed": ""}, headers=H).status_code == 409


def test_stale_tag_after_90_days(admin):
    _, item = _make(admin)
    with get_conn() as conn:
        conn.execute("UPDATE api_keys SET created_at='2020-01-01T00:00:00+00:00', last_used=NULL WHERE id=?", (item["id"],))
        conn.commit()
    assert [k["stale"] for k in admin.get("/api/api-keys").json()["keys"]] == [True]
    with get_conn() as conn:
        conn.execute("UPDATE api_keys SET last_used=? WHERE id=?", (api_keys._now(), item["id"]))
        conn.commit()
    assert [k["stale"] for k in admin.get("/api/api-keys").json()["keys"]] == [False]


def test_expiry_warning_once_a_week_ahead(admin):
    _, soon = _make(admin, expires_days=5)
    _make(admin, expires_days=30)                     # not yet
    _make(admin)                                      # never expires
    sent = []
    assert api_keys.warn_expiring(lambda t, m: sent.append(t) or True) == 1
    assert sent == [f'API key "demo app" expires on {soon["expires_at"][:10]}']
    assert api_keys.warn_expiring(lambda t, m: sent.append(t) or True) == 0     # only once
    with get_conn() as conn:                          # a failed send is tried again later
        conn.execute("UPDATE api_keys SET expiry_warned=0")
        conn.commit()
    assert api_keys.warn_expiring(lambda t, m: False) == 0
    assert api_keys.warn_expiring(lambda t, m: True) == 1


# ── Reverse proxies (v0.33.0) ─────────────────────────────────────────────────

def test_reverse_proxy_shows_the_real_caller(admin):
    key, _ = _make(admin, ip="10.26.0.145")           # the app's own address
    npm = TestClient(_from("10.26.0.30"))             # requests arrive from the proxy
    fwd = {"X-Forwarded-For": "10.26.0.145"}
    assert npm.get("/api/v1/hosts", headers=_bearer(key, **fwd)).status_code == 403    # proxy not listed yet
    r = admin.post("/api/proxies", json={"network": "10.26.0.30"}, headers=H)
    assert r.status_code == 201 and r.json()["may_set_user"] is False and r.json()["wide"] is False
    assert npm.get("/api/v1/hosts", headers=_bearer(key, **fwd)).status_code == 200
    # right to left: a caller can't fake its address by sending its own header through the proxy
    spoof = {"X-Forwarded-For": "10.26.0.145, 10.26.0.66"}      # the proxy appended the real caller (.66)
    assert npm.get("/api/v1/hosts", headers=_bearer(key, **spoof)).status_code == 403
    # from anywhere else the header is still ignored
    other = TestClient(_from("10.26.0.66"))
    assert other.get("/api/v1/hosts", headers=_bearer(key, **fwd)).status_code == 403
    # new keys now default to the home network, and the list says why
    lst = admin.get("/api/api-keys").json()
    assert lst["default_allowed"] == "home" and lst["proxies_listed"] is True
    assert admin.post("/api/api-keys", json={"name": "x"}, headers=H).json()["item"]["allowed_ip"] == "home"


def test_a_listed_proxy_doesnt_log_anyone_in_without_its_tick(admin):
    npm = TestClient(_from("10.26.0.30"), headers=H)
    pid = admin.post("/api/proxies", json={"network": "10.26.0.30"}, headers=H).json()["id"]
    cfg = auth.get_config(); cfg["auth"].update(trust_proxy=True, proxy_header="Remote-User"); auth.save_config(cfg)
    try:
        assert npm.get("/api/hosts", headers={"Remote-User": "mallory"}).status_code == 401
        assert admin.patch(f"/api/proxies/{pid}", json={"may_set_user": True}, headers=H).status_code == 200
        assert npm.get("/api/hosts", headers={"Remote-User": "alice"}).status_code == 200
        # the login check uses the CONNECTION address: forwarding through another listed proxy doesn't count
        other = TestClient(_from("10.26.0.31"), headers=H)
        admin.post("/api/proxies", json={"network": "10.26.0.31"}, headers=H)
        assert other.get("/api/hosts", headers={"Remote-User": "alice", "X-Forwarded-For": "10.26.0.30"}).status_code == 401
    finally:
        cfg = auth.get_config(); cfg["auth"]["trust_proxy"] = False; auth.save_config(cfg)


def test_proxies_need_login_and_warn_about_ranges(admin):
    r = admin.post("/api/proxies", json={"network": "10.26.0.0/24"}, headers=H)
    assert r.status_code == 201 and r.json()["wide"] is True
    assert admin.post("/api/proxies", json={"network": "proxy-box"}, headers=H).status_code == 422
    pid = r.json()["id"]
    auth.clear_password()
    assert _anon().post("/api/proxies", json={"network": "10.26.0.40"}, headers=H).status_code == 409
    assert _anon().patch(f"/api/proxies/{pid}", json={"may_set_user": True}, headers=H).status_code == 409
    assert _anon().delete(f"/api/proxies/{pid}", headers=H).status_code == 200      # removing is always allowed


def test_old_login_service_list_moves_into_the_db(admin):
    from backend import config
    with get_conn() as conn:
        conn.execute("DELETE FROM app_meta WHERE k='proxies_from_config'")
        conn.commit()
    cfg = config.get_config(); cfg["auth"]["trusted_proxies"] = "10.26.0.5, 172.18.0.0/16"; config.save_config(cfg)
    proxies.migrate_from_config()
    assert [(p["network"], p["may_set_user"]) for p in proxies.list_all()] == [("10.26.0.5", True), ("172.18.0.0/16", True)]
    assert config.get_config()["auth"]["trusted_proxies"] == ""
    proxies.migrate_from_config()                     # only once
    assert len(proxies.list_all()) == 2


def test_login_off_v1_open_but_a_sent_key_is_still_checked(admin):
    key, item = _make(admin)
    auth.clear_password()                        # login turned off later: the key keeps working
    c = _key_client()
    assert c.get("/api/v1/hosts", headers=_bearer(key)).status_code == 200
    assert _anon().get("/api/v1/hosts").status_code == 200        # open like everything else
    assert c.get("/api/v1/hosts", headers=_bearer("blt_revoked-or-wrong")).status_code == 401
    assert c.get("/api/hosts", headers=_bearer(key)).status_code == 403
    # revoking is allowed any time; turning a key on needs login
    assert _anon().post(f"/api/api-keys/{item['id']}/on", headers=H).status_code == 409
    assert _anon().delete(f"/api/api-keys/{item['id']}", headers=H).status_code == 200


def test_fixed_fields_never_leak_notes_or_urls(admin):
    with get_conn() as conn:
        conn.execute("INSERT INTO hosts (ip, hostname, notes) VALUES ('10.26.0.5', 'demo-nas', 'secret note')")
        hid = conn.execute("SELECT id FROM hosts WHERE ip='10.26.0.5'").fetchone()[0]
        conn.execute("INSERT INTO services (host_id, name, url, description) VALUES (?, 'Demo web', "
                     "'http://user:pass@10.26.0.5', 'my words')", (hid,))
        conn.commit()
    try:
        key, _ = _make(admin)
        c = _key_client()
        h = c.get("/api/v1/hosts/10.26.0.5", headers=_bearer(key)).json()
        assert sorted(h) == ["device_type", "first_seen", "ip", "last_seen", "mac", "name", "online",
                             "os", "other_ips", "other_macs", "ports", "vendor"]
        s = [x for x in c.get("/api/v1/services", headers=_bearer(key)).json() if x["name"] == "Demo web"][0]
        assert sorted(s) == ["host_ip", "id", "last_change", "last_check", "monitored", "name", "paused",
                             "port", "protocol", "status"]
        body = c.get("/api/v1/services", headers=_bearer(key)).text + c.get("/api/v1/hosts", headers=_bearer(key)).text
        assert "secret note" not in body and "user:pass" not in body and "my words" not in body
        assert c.get("/api/v1/hosts/10.26.9.9", headers=_bearer(key)).status_code == 404
    finally:
        with get_conn() as conn:
            conn.execute("DELETE FROM services WHERE name='Demo web'")
            conn.commit()


def test_change_events_since_id(admin):
    with get_conn() as conn:
        for i in range(5):
            conn.execute("INSERT INTO change_events (ts, ip, type) VALUES ('2026-12-01T00:00:00', ?, 'host_new')",
                         (f"10.26.1.{i}",))
        conn.commit()
        first = conn.execute("SELECT MIN(id) FROM change_events WHERE ip LIKE '10.26.1.%'").fetchone()[0]
    try:
        key, _ = _make(admin)
        r = _key_client().get(f"/api/v1/change-events?since_id={first}&limit=2", headers=_bearer(key)).json()
        assert [e["id"] for e in r["events"]] == [first + 1, first + 2] and r["more"] is True
        assert r["oldest_id"] <= first and r["latest_id"] >= first + 4
    finally:
        with get_conn() as conn:
            conn.execute("DELETE FROM change_events WHERE ip LIKE '10.26.1.%'")
            conn.commit()


# ── Restore (D3): a revoked key never comes back ──────────────────────────────

def _backup(admin) -> bytes:
    r = admin.post("/api/backup", json={}, headers=H)
    assert r.status_code == 200
    return r.content


def _restore(admin, data: bytes):
    r = admin.post("/api/restore", files={"file": ("b.zip", data, "application/zip")}, headers=H)
    assert r.status_code == 200, r.text


def _without_config(data: bytes) -> bytes:
    """The same backup without config.yaml, so the restore keeps today's login (the test's session)."""
    src, out = zipfile.ZipFile(io.BytesIO(data)), io.BytesIO()
    with zipfile.ZipFile(out, "w") as z:
        for n in src.namelist():
            if n != "config.yaml":
                z.writestr(n, src.read(n))
    return out.getvalue()


def test_restore_keeps_todays_keys(admin):
    old_key, old = _make(admin)
    backup = _without_config(_backup(admin))
    assert admin.delete(f"/api/api-keys/{old['id']}", headers=H).status_code == 200   # revoked after the backup
    new_key, _ = _make(admin)                                                       # made after the backup
    chk = admin.post("/api/restore/check", files={"file": ("b.zip", backup, "application/zip")}, headers=H).json()
    assert chk["backup"]["counts"]["api_keys"] == 1 and chk["current"]["api_keys"] == 1
    _restore(admin, backup)
    c = _key_client()
    assert c.get("/api/v1/hosts", headers=_bearer(old_key)).status_code == 401      # stays revoked
    assert c.get("/api/v1/hosts", headers=_bearer(new_key)).status_code == 200      # still works


def test_restore_onto_empty_install_brings_keys_back_off(admin):
    key, item = _make(admin)
    backup = _without_config(_backup(admin))
    with get_conn() as conn:                     # "a brand-new install": no keys today
        conn.execute("DELETE FROM api_keys")
        conn.commit()
    _restore(admin, backup)
    keys = admin.get("/api/api-keys").json()["keys"]
    assert len(keys) == 1 and keys[0]["enabled"] is False
    c = _key_client()
    assert c.get("/api/v1/hosts", headers=_bearer(key)).status_code == 401
    assert admin.post(f"/api/api-keys/{keys[0]['id']}/on", headers=H).status_code == 200
    assert c.get("/api/v1/hosts", headers=_bearer(key)).status_code == 200


def test_restore_check_says_the_login_stays(admin):
    """S-37 (v0.35.0): a backup never brings back its own password onto a Boltarr that has one."""
    backup = _backup(admin)                       # holds today's login
    r = admin.post("/api/auth/password", json={"current": PW, "new": "another-horse-2"}, headers=H)
    assert r.status_code == 200, r.text
    chk = admin.post("/api/restore/check", files={"file": ("b.zip", backup, "application/zip")}, headers=H).json()
    assert chk["brings_back"] == [] and chk["login"] == {"mode": "kept"}
    admin.delete(f"/api/restore/{chk['token']}", headers=H)


# ── S-39: one alert when a valid key keeps being refused ──────────────────────

def test_refused_key_alerts_once_after_three_in_a_row(admin, monkeypatch):
    sent = []
    monkeypatch.setattr(api_keys, "_alert_refused", lambda name, n, client, proxy: sent.append((name, n, client, proxy)))
    key, item = _make(admin, ip="10.26.0.9")
    c = _key_client()
    for _ in range(2):
        assert c.get("/api/v1/hosts", headers=_bearer(key)).status_code == 403
    assert sent == []                                          # a stray refusal or two: quiet
    c.get("/api/v1/hosts", headers=_bearer(key))
    assert sent == [("demo app", 3, ME, False)]                # the 3rd in a row, however slow
    for _ in range(5):
        c.get("/api/v1/hosts", headers=_bearer(key))
    assert len(sent) == 1                                      # once, not every time
    # it works again → the next break alerts again
    assert admin.patch(f"/api/api-keys/{item['id']}", json={"allowed": ME}, headers=H).status_code == 200
    assert c.get("/api/v1/hosts", headers=_bearer(key)).status_code == 200
    assert admin.patch(f"/api/api-keys/{item['id']}", json={"allowed": "10.26.0.9"}, headers=H).status_code == 200
    for _ in range(3):
        c.get("/api/v1/hosts", headers=_bearer(key))
    assert len(sent) == 2
    # wrong keys never alert (strangers can't spam you)
    for _ in range(5):
        c.get("/api/v1/hosts", headers=_bearer("blt_made-up"))
    assert len(sent) == 2


def test_refused_key_alert_switch(admin, monkeypatch):
    from backend import config, notify
    msgs = []
    monkeypatch.setattr(notify, "is_on", lambda: True)
    from backend import monitor
    monkeypatch.setattr(monitor, "in_quiet_window", lambda *a, **k: False)      # not during quiet hours
    monkeypatch.setattr(notify, "deliver", lambda **kw: (msgs.append(kw), "sent")[1])
    monkeypatch.setattr(api_keys.threading if hasattr(api_keys, "threading") else __import__("threading"),
                        "Thread", lambda target, daemon=True: type("T", (), {"start": lambda self: target()})())
    assert config.get_change_alerts_config()["api_key_refused"] is True
    api_keys._alert_refused("Inventory", 3, "192.168.1.30", True)
    assert msgs and msgs[0]["title"] == 'API key "Inventory" is being refused' and "Reverse proxies" in msgs[0]["message"]
    cfg = config.get_config(); cfg["change_alerts"]["api_key_refused"] = False; config.save_config(cfg)
    try:
        api_keys._alert_refused("Inventory", 3, "192.168.1.30", False)
        assert len(msgs) == 1
    finally:
        cfg = config.get_config(); cfg["change_alerts"]["api_key_refused"] = True; config.save_config(cfg)
