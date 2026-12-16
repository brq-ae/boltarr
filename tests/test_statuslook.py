"""Status page bundle, part 1: the status page is managed from Boltarr (look, notices, incident
notes, what visitors see). Decided with the owner 2026-12-15/16 (planner: Statuspage-audit,
Statuspage-design-debate)."""
import base64
from datetime import datetime, timedelta, timezone

import pytest

from backend import monitor, statuslook
from backend.database import get_conn


@pytest.fixture
def clean(client):
    def wipe():
        with get_conn() as conn:
            for t in ("status_look", "status_assets", "status_notices", "status_notes"):
                conn.execute(f"DELETE FROM {t}")
            conn.commit()
    wipe()
    yield
    wipe()


def test_default_look_and_custom_theme_rules(client, clean):
    r = client.get("/api/statuspage/look").json()
    assert r["look"]["theme"] == "default" and "blackgold" in r["presets"]
    mine = {"page": "#0a0c11", "card": "#14161f", "text": "#e6edf3", "accent": "#eab308", "up": "#2258c3",
            "down": "#f85149", "partial": "#f0883e", "maint": "#f59e0b", "unknown": "#7d8590"}
    look = {"name": "Demo Servers", "tagline": "Status page", "theme": "custom", "appearance": "dark", "font": "system",
            "colours": mine, "stripe": ["#ffbb00", "#000000", "#ffbb00"], "stripe_where": "cards", "footer": "Powered by Boltarr"}
    r = client.put("/api/statuspage/look", json={"look": look})
    assert r.status_code == 200, r.text
    got = r.json()["look"]
    assert got["colours"]["up"] == "#2258c3"                 # a hard-to-read colour is the owner's choice: kept
    assert got["stripe_where"] == "cards"
    bad = dict(look, colours={**mine, "up": "blue"})
    assert client.put("/api/statuspage/look", json={"look": bad}).status_code == 400
    part = dict(look, colours={"page": "#000000"})
    assert client.put("/api/statuspage/look", json={"look": part}).status_code == 400   # custom needs every colour
    assert client.put("/api/statuspage/look", json={"look": dict(look, font="comic")}).status_code == 400


def test_logo_upload_limits(client, clean):
    png = base64.b64encode(b"\x89PNG\r\n\x1a\n" + b"0" * 100).decode()
    r = client.post("/api/statuspage/asset/logo", json={"mime": "image/png", "data": png})
    assert r.status_code == 200 and client.get("/api/statuspage/look").json()["look"]["logo_hash"] == r.json()["hash"]
    assert client.get("/api/statuspage/asset/logo").content.startswith(b"\x89PNG")
    big = base64.b64encode(b"0" * (300 * 1024)).decode()
    assert client.post("/api/statuspage/asset/logo", json={"mime": "image/png", "data": big}).status_code == 400
    svg = base64.b64encode(b'<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>').decode()
    assert client.post("/api/statuspage/asset/favicon", json={"mime": "image/svg+xml", "data": svg}).status_code == 400
    assert client.post("/api/statuspage/asset/logo", json={"mime": "text/html", "data": png}).status_code == 400
    assert client.delete("/api/statuspage/asset/logo").status_code == 200
    assert client.get("/api/statuspage/look").json()["look"]["logo_hash"] is None


def test_notices_are_plain_and_end_on_time(client, clean):
    assert client.post("/api/statuspage/notices", json={"title": ""}).status_code == 400
    r = client.post("/api/statuspage/notices", json={"title": "Demo router swap", "body": "<b>short</b> drops", "kind": "maintenance"})
    assert r.status_code == 201
    old = datetime.now(timezone.utc) - timedelta(days=2)
    with get_conn() as conn:
        conn.execute("INSERT INTO status_notices (title, body, kind, ends_at, created_at) VALUES ('Demo old', '', 'info', ?, ?)",
                     (old.isoformat(timespec="seconds"), old.isoformat(timespec="seconds")))
        conn.commit()
    pushed = statuslook.notices_for_push()
    assert [n["title"] for n in pushed] == ["Demo router swap"]          # an ended notice isn't sent
    assert pushed[0]["body"] == "<b>short</b> drops"                     # text as typed; the page shows it as text


@pytest.fixture
def svc(client):
    client.post("/api/hosts", json={"ip": "10.41.0.5", "hostname": "demo-media"})
    sid = client.post("/api/hosts/10.41.0.5/services", json={"name": "Demo Plex 41", "port": 32400}).json()["id"]
    with get_conn() as conn:
        conn.execute("UPDATE services SET monitored=1, public=1, monitor_status='down' WHERE id=?", (sid,))
        conn.commit()
    yield sid
    with get_conn() as conn:
        conn.execute("DELETE FROM hosts WHERE ip='10.41.0.5'")
        conn.commit()


def test_incident_note_is_pushed_while_down_and_cleared_when_back(client, clean, svc, monkeypatch):
    key = f"svc-{svc}"
    assert client.put(f"/api/statuspage/notes/{key}", json={"text": "We're on it — back by 18:00"}).status_code == 200
    p = monitor.build_status_payload()
    assert p["format"] == 2 and "look" in p and "notices" in p and "timezone" in p
    item = next(s for s in p["services"] if s["key"] == key)
    assert item["owner_note"]["text"] == "We're on it — back by 18:00"
    assert client.put("/api/statuspage/notes/evil-1", json={"text": "x"}).status_code == 400
    monkeypatch.setattr(monitor, "_send_alert", lambda *a, **k: None)
    with get_conn() as conn:
        row = dict(conn.execute(monitor._SELECT + " WHERE s.id=?", (svc,)).fetchone())
        monitor._process(conn, row, "up")
    assert client.get(f"/api/statuspage/notes/{key}").json()["note"] is None   # back up: the note is done


def test_devices_are_unticked_once(client):
    client.post("/api/hosts", json={"ip": "10.41.0.9", "hostname": "demo-nas-41"})
    try:
        with get_conn() as conn:
            conn.execute("DELETE FROM app_meta WHERE k='statuspage_devices_unticked'")
            conn.execute("UPDATE hosts SET public=1 WHERE ip='10.41.0.9'")
            statuslook.untick_devices_once(conn)
            assert conn.execute("SELECT public FROM hosts WHERE ip='10.41.0.9'").fetchone()[0] == 0
            conn.execute("UPDATE hosts SET public=1 WHERE ip='10.41.0.9'")
            statuslook.untick_devices_once(conn)                         # only once: a later tick stays
            assert conn.execute("SELECT public FROM hosts WHERE ip='10.41.0.9'").fetchone()[0] == 1
            conn.commit()
    finally:
        with get_conn() as conn:
            conn.execute("DELETE FROM hosts WHERE ip='10.41.0.9'")
            conn.commit()


def test_visitor_groups(client, clean):
    client.post("/api/hosts", json={"ip": "10.41.0.1", "hostname": "demo-router-41"})
    try:
        client.put("/api/hosts/10.41.0.1", json={"device_type": "router"})
        r = client.post("/api/statuspage/visitors", json={"group": "network", "public": True}).json()
        assert any(h["ip"] == "10.41.0.1" and h["public"] for h in r["network"])
        r = client.post("/api/statuspage/visitors", json={"group": "network", "public": False}).json()
        assert not any(h["public"] for h in r["network"])
        assert client.post("/api/statuspage/visitors", json={"group": "everything", "public": True}).status_code == 400
    finally:
        with get_conn() as conn:
            conn.execute("DELETE FROM hosts WHERE ip='10.41.0.1'")
            conn.commit()
