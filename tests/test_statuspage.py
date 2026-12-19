"""The public status page — display-only since the status page bundle (Boltarr v0.39.0).
Boltarr pushes everything visitors see; the page has no admin panel and no login. Each test gets
a fresh page with its own data folder (tests pass alone and in any order)."""
import importlib.util
import json
import tempfile
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from backend import monitor
from backend.database import get_conn

_SP = Path(__file__).resolve().parent.parent / "statuspage"
TOKEN = "test-token-123"
_ENV = ("STATUS_TOKEN", "STATE_FILE", "DB_FILE", "STATUS_PUSH_FROM", "STATUS_PUSH_VIA_PROXY", "STATUS_ALLOWED_HOSTS",
        "STATUS_ADMIN_PASSWORD")


@pytest.fixture
def sp(monkeypatch):
    d = tempfile.mkdtemp(prefix="statuspage-test-")
    for k in _ENV:
        monkeypatch.delenv(k, raising=False)
    monkeypatch.setenv("STATUS_TOKEN", TOKEN)
    monkeypatch.setenv("STATE_FILE", f"{d}/state.json")
    monkeypatch.setenv("DB_FILE", f"{d}/sp.db")
    monkeypatch.setenv("STATUS_PUSH_FROM", "any")         # the test client has no real address
    spec = importlib.util.spec_from_file_location("statuspage_app", _SP / "app.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    with TestClient(mod.app) as c:
        c.mod, c.dir = mod, d
        yield c


def _push(sp, payload, **headers):
    return sp.post("/push", content=json.dumps(payload), headers={"Authorization": f"Bearer {TOKEN}", **headers})


def _iso(minutes=0):
    return (datetime.now(timezone.utc) + timedelta(minutes=minutes)).isoformat(timespec="seconds")


def _item(key, name, status="up", **kw):
    return {"key": key, "name": name, "status": status, "uptime": {"30d": 99.5, "24h": 100.0},
            "ticks": {"30d": [{"date": f"Dec {i + 1}", "pct": 100.0} for i in range(30)],
                      "24h": [{"date": f"{i}:00", "pct": 100.0} for i in range(24)]}, "incidents": [], **kw}


def _new(**kw):
    return {"format": 2, "look": {"name": "Demo Status", "theme": "default", "bars": "30d"}, "timezone": "Europe/London",
            "services": [], "hosts": [], "networking": [], "incidents": [], "notices": [], **kw}


# ── Receiving updates ─────────────────────────────────────────────────────────
def test_push_rules(sp):
    r = _push(sp, _new())
    assert r.status_code == 200 and r.json()["format"] == 2 and r.json()["have"] == {}
    assert sp.post("/push", content="{}", headers={"Authorization": "Bearer wrong"}).status_code == 401
    for h in ({"X-Forwarded-For": "203.0.113.9"}, {"Forwarded": "for=203.0.113.9"}):
        assert _push(sp, _new(), **h).status_code == 403                       # came through a proxy
    assert _push(sp, {"services": "not a list"}).status_code == 422            # wrong shape: refused, last good one stays
    assert sp.post("/push", content=b"x" * (4 * 1024 * 1024 + 1), headers={"Authorization": f"Bearer {TOKEN}"}).status_code == 413
    sp.mod.PUSH_FROM = "private"
    assert _push(sp, _new()).status_code == 403                                # not from a home-network address


def test_the_update_survives_a_restart(sp):
    _push(sp, _new(services=[_item("svc-1", "Demo web")]))
    sp.mod._STATE = None                                                       # as after a restart: read from the DB
    assert sp.get("/data").json()["groups"][0]["items"][0]["name"] == "Demo web"


def test_no_admin_panel_or_login_left(sp):
    for path in ("/login", "/api/branding", "/api/visibility", "/api/announcements", "/api/events"):
        assert sp.post(path, json={}).status_code in (404, 405)
    page = sp.get("/").text
    assert "Login" not in page and "password" not in page.lower()


# ── What visitors see ─────────────────────────────────────────────────────────
def test_honest_headline_and_happening_now(sp):
    _push(sp, _new(services=[_item("svc-1", "Demo Plex", "down", owner_note={"text": "Back by 18:00", "at": _iso()},
                                   incidents=[{"key": "svc-1", "start": _iso(-30), "end": None, "seconds": 1800, "ongoing": True}]),
                             _item("svc-2", "Demo web")]))
    v = sp.get("/data").json()
    assert v["health"] == {"state": "down", "title": "Demo Plex is down"}
    assert [r["name"] for r in v["happening"]] == ["Demo Plex"] and v["happening"][0]["owner_note"]["text"] == "Back by 18:00"
    assert v["groups"][0]["summary"] == "1 of 2 down" and len(v["groups"][0]["items"][1]["bars"]) == 30
    _push(sp, _new(services=[_item("svc-2", "Demo web")]))
    assert sp.get("/data").json()["health"]["title"] == "Everything is working"


def test_stale_data_never_shows_green(sp):
    _push(sp, _new(services=[_item("svc-1", "Demo web")], stale_after_minutes=5))
    st = dict(sp.mod.load_state())                                             # Boltarr went quiet 20 minutes ago
    st["_pushed_at"] = _iso(-20)
    sp.mod.save_state(st)
    v = sp.get("/data").json()
    assert v["health"]["state"] == "unknown" and v["stale"]["minutes"] >= 19
    assert all(r["state"] == "unknown" for g in v["groups"] for r in g["items"])
    assert all(b["s"] == "unknown" for b in v["groups"][0]["items"][0]["bars"])
    assert sp.get("/healthz").status_code == 503


def test_planned_maintenance_is_not_down(sp):
    _push(sp, _new(services=[_item("svc-1", "Demo NAS", "down")],
                   maintenance_windows=[{"title": "Demo disks", "start": _iso(-10), "end": _iso(50), "affects": ["svc-1"]},
                                        {"title": "Demo later", "start": _iso(600), "end": _iso(660), "affects": ["svc-1"]}]))
    v = sp.get("/data").json()
    assert v["health"]["state"] == "maint" and v["groups"][0]["items"][0]["state"] == "maint"
    assert [u["title"] for u in v["upcoming"]] == ["Demo later"] and v["upcoming"][0]["covers"] == ["Demo NAS"]


def test_notices_only_while_shown(sp):
    _push(sp, _new(services=[_item("svc-1", "Demo web")], notices=[
        {"title": "Now", "body": "<b>x</b>", "kind": "info"},
        {"title": "Later", "starts_at": _iso(60), "kind": "info"},
        {"title": "Over", "ends_at": _iso(-60), "kind": "info"}]))
    v = sp.get("/data").json()
    assert [n["title"] for n in v["notices"]] == ["Now"] and v["notices"][0]["body"] == "<b>x</b>"   # shown as text by the page


def test_look_is_checked_and_logo_travels_separately(sp):
    look = {"name": "Demo", "theme": "custom", "appearance": "dark", "font": "comic", "bars": "24h", "logo_hash": "abc",
            "colours": {"page": "#0a0c11", "up": "blue", "down": "#f85149"}, "stripe": ["#ffbb00", "javascript:x"], "stripe_where": "cards"}
    _push(sp, _new(look=look))
    v = sp.get("/data").json()["look"]
    assert v["font"] == "system" and v["colours"] == {"page": "#0a0c11", "down": "#f85149"} and v["stripe"] == ["#ffbb00"]
    assert v["logo"] is None                                                     # no image yet
    png = b"\x89PNG\r\n\x1a\n" + b"0" * 50
    r = sp.post("/push/asset/logo", content=png, headers={"Authorization": f"Bearer {TOKEN}", "Content-Type": "image/png"})
    assert r.status_code == 200
    assert _push(sp, _new(look=look)).json()["have"]["logo"] == r.json()["hash"]
    logo = sp.get("/data").json()["look"]["logo"]
    got = sp.get(logo)
    assert got.content == png and "immutable" in got.headers["cache-control"]
    svg = b'<svg xmlns="http://www.w3.org/2000/svg"><script>x</script></svg>'
    assert sp.post("/push/asset/favicon", content=svg, headers={"Authorization": f"Bearer {TOKEN}", "Content-Type": "image/svg+xml"}).status_code == 400
    assert sp.post("/push/asset/logo", content=png, headers={"Authorization": "Bearer no", "Content-Type": "image/png"}).status_code == 401


def test_older_boltarr_never_shows_more_than_before(sp):
    with sp.mod._db() as c:                                                      # the old admin panel's visibility
        c.execute("INSERT INTO settings (key, value) VALUES ('vis_services', 'public'), ('vis_hosts', 'private'), ('vis_networking', 'private')")
        c.execute("INSERT INTO settings (key, value) VALUES ('brand_name', 'Old Name'), ('color_op', '#2258c3')")
        c.commit()
    _push(sp, {"services": [_item("svc-1", "Demo web")], "hosts": [_item("host-1", "Demo NAS")], "networking": [], "incidents": []})
    v = sp.get("/data").json()
    assert [g["id"] for g in v["groups"]] == ["services"] and v["needs_update"] is True
    assert v["look"]["name"] == "Old Name" and v["look"]["colours"]["up"] == "#2258c3"


def test_data_is_compressed_and_unchanged_replies_are_tiny(sp):
    _push(sp, _new(services=[_item(f"svc-{i}", f"Demo {i}") for i in range(20)]))
    r = sp.get("/data", headers={"Accept-Encoding": "gzip"})
    assert r.headers.get("content-encoding") == "gzip"
    r2 = sp.get("/data", headers={"If-None-Match": r.headers["etag"]})
    assert r2.status_code == 304 and not r2.content


def test_optional_name_check(sp):
    sp.mod.ALLOWED_HOSTS = ["status.example.com"]
    assert sp.get("/data").status_code == 421
    assert sp.get("/data", headers={"Host": "status.example.com"}).status_code == 200
    assert sp.get("/healthz").status_code in (200, 503)                        # monitors don't need the name


def test_bundled_fonts_and_files(sp):
    assert sp.get("/static/fonts/inter-latin.woff2").status_code == 200
    assert sp.get("/static/fonts/app.py").status_code == 404
    assert "{{v}}" not in sp.get("/").text and "/static/app.js?v=" in sp.get("/").text
    assert "script-src 'self'" in sp.get("/").headers["content-security-policy"]


# ── Boltarr's side ────────────────────────────────────────────────────────────
def _ts(minutes_ago):
    return (datetime.now(timezone.utc) - timedelta(minutes=minutes_ago)).isoformat()


def test_boltarr_sends_keyed_incidents_per_item(client):
    with get_conn() as conn:
        hid = conn.execute("INSERT INTO hosts (ip, hostname) VALUES ('10.9.200.1', 'sp-host')").lastrowid   # own IP (F-39)
        sid = conn.execute("""INSERT INTO services (host_id, name, public, monitored, monitor_status)
                              VALUES (?, 'sp-web', 1, 1, 'up')""", (hid,)).lastrowid
        for i in range(12):                    # 12 short outages: the item list holds the newest 10
            conn.execute("INSERT INTO monitor_events (service_id, status, ts) VALUES (?, 'down', ?)", (sid, _ts(300 - i * 20)))
            conn.execute("INSERT INTO monitor_events (service_id, status, ts) VALUES (?, 'up', ?)", (sid, _ts(295 - i * 20)))
        conn.commit()
    try:
        p = monitor.build_status_payload()
        item = next(s for s in p["services"] if s["key"] == f"svc-{sid}")
        assert len(item["incidents"]) == monitor.ITEM_INCIDENTS == 10
        assert all(i["key"] == item["key"] for i in item["incidents"])
        starts = [i["start"] for i in item["incidents"]]
        assert starts == sorted(starts, reverse=True)
        assert "10.9.200.1" not in json.dumps(p)                # still no IPs
    finally:
        with get_conn() as conn:
            conn.execute("DELETE FROM monitor_events WHERE service_id=?", (sid,))
            conn.execute("DELETE FROM services WHERE id=?", (sid,))
            conn.execute("DELETE FROM hosts WHERE id=?", (hid,))
            conn.commit()


def test_push_now_uses_the_posted_settings_without_saving(client, monkeypatch):
    from backend import config
    cfg = config.get_config()
    old = dict(cfg["statuspage"])
    cfg["statuspage"].update(enabled=True, url="http://status.demo", token="demo-saved-token")
    config.save_config(cfg)
    seen = []
    monkeypatch.setattr(monitor, "push_status", lambda c=None: (seen.append(c), (True, ""))[1])
    try:
        r = client.post("/api/statuspage/test", json={"enabled": True, "url": "http://status.demo/",
                                                     "token": "••••••••", "stale_minutes": 9})
        assert r.json() == {"ok": True, "error": ""}
        assert seen[-1]["token"] == "demo-saved-token" and seen[-1]["stale_minutes"] == 9
        assert config.get_config()["statuspage"].get("stale_minutes") != 9
        assert client.post("/api/statuspage/test", json={"url": "http://other.demo", "token": "••••••••"}).status_code == 409
    finally:
        cfg = config.get_config(); cfg["statuspage"] = old; config.save_config(cfg)


def test_boltarr_end_to_end_with_the_new_page(client, sp, monkeypatch):
    """Boltarr's push against the real new page: the look, an image sent once, then not again."""
    import httpx
    from backend import statuslook
    calls = []

    class _Via:                                 # route Boltarr's httpx calls into the page's test client
        def __init__(self, *a, **k): pass
        def __enter__(self): return self
        def __exit__(self, *a): return False
        def post(self, url, json=None, content=None, headers=None):
            path = url.split("status.demo", 1)[1]
            r = sp.post(path, json=json, content=content, headers=headers)
            calls.append(path)
            return httpx.Response(r.status_code, content=r.content, request=httpx.Request("POST", url))
        def stream(self, method, url, json=None, headers=None):     # S-01: Boltarr reads the reply in pieces
            import contextlib
            return contextlib.nullcontext(self.post(url, json=json, headers=headers))
        def delete(self, url, headers=None):
            return httpx.Response(200, request=httpx.Request("DELETE", url))
    monkeypatch.setattr(monitor.httpx, "Client", _Via)
    with get_conn() as conn:
        conn.execute("DELETE FROM status_assets"); conn.commit()
    statuslook.save_asset("logo", "image/png", b"\x89PNG\r\n\x1a\nDEMO")
    try:
        ok, err = monitor.push_status({"enabled": True, "url": "http://status.demo", "token": TOKEN})
        assert ok, err
        assert calls == ["/push", "/push/asset/logo"]
        calls.clear()
        monitor.push_status({"enabled": True, "url": "http://status.demo", "token": TOKEN})
        assert calls == ["/push"]                                   # the logo isn't sent again
        assert sp.get("/data").json()["look"]["logo"]
    finally:
        with get_conn() as conn:
            conn.execute("DELETE FROM status_assets"); conn.commit()
