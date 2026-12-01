"""S-26: read-only API keys (/api/v1). Decisions from the owner + debate 2026-12-01:
keys made only with login on; one deny-by-default gate (GET on the exact v1 paths);
one address per key; a revoked key never works again, not even after a restore."""
import io
import zipfile

import pytest
from fastapi.testclient import TestClient

from backend import api_keys, auth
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
    try:
        yield me
    finally:
        auth.clear_password()
        auth._fails.clear()
        with get_conn() as conn:
            conn.execute("DELETE FROM api_keys")
            conn.execute("DELETE FROM hosts WHERE ip LIKE '10.26.%'")
            conn.commit()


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
    assert c.get("/api/v1/hosts", headers=_bearer(key)).status_code == 401
    # a spoofed X-Forwarded-For doesn't help: only the real connection address counts
    assert c.get("/api/v1/hosts", headers=_bearer(key, **{"X-Forwarded-For": "10.26.0.9"})).status_code == 401
    assert c.get(f"/api/v1/hosts?api_key={key}").status_code == 400
    assert c.get("/api/v1/hosts", headers=_bearer("blt_made-up")).status_code == 401
    assert c.get("/api/v1/hosts", headers=_bearer("blt_made-up")).json() == {"detail": "Invalid API key"}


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
    assert admin.post("/api/api-keys", json={"ip": "10.26.0.0/24"}, headers=H).status_code == 422
    assert admin.post("/api/api-keys", json={"ip": "nas"}, headers=H).status_code == 422
    assert admin.post("/api/api-keys", json={"ip": "10.26.0.1", "expires_days": 99999}, headers=H).status_code == 422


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
                             "os", "other_ips", "ports", "vendor"]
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


def test_restore_check_says_when_login_or_tokens_come_back(admin):
    backup = _backup(admin)                       # holds today's login
    chk = admin.post("/api/restore/check", files={"file": ("b.zip", backup, "application/zip")}, headers=H).json()
    assert chk["brings_back"] == []
    r = admin.post("/api/auth/password", json={"current": PW, "new": "another-horse-2"}, headers=H)
    assert r.status_code == 200, r.text
    chk = admin.post("/api/restore/check", files={"file": ("b.zip", backup, "application/zip")}, headers=H).json()
    assert chk["brings_back"] == ["login"]
    admin.delete(f"/api/restore/{chk['token']}", headers=H)
