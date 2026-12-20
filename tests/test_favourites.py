"""S-45: favourite devices — a star on the device (in the database), tiles on Home with one fact each."""
from datetime import datetime, timedelta, timezone

import pytest

from backend import overview
from backend.database import get_conn
from backend.main import change_feed

NET = "10.214.45."


def _ts(**kw):
    return (datetime.now(timezone.utc) - timedelta(**kw)).strftime("%Y-%m-%d %H:%M:%S")


@pytest.fixture
def favs(client):
    rows = [  # octet, name, type, online, no_offline_alert, last_seen
        (1, "demo-nas", "nas", 1, 0, _ts(minutes=1)), (2, "demo-switch", "switch", 1, 0, _ts(minutes=1)),
        (3, "demo-printer", "printer", 0, 0, _ts(minutes=25)), (4, "demo-phone", "phone", 0, 1, _ts(hours=3)),
        (5, "demo-new", "server", None, 0, None), (6, "demo-other", "server", 1, 0, _ts(minutes=1)),
    ]
    with get_conn() as conn:
        ids = {}
        for o, n, t, on, away, seen in rows:
            ids[o] = conn.execute("INSERT INTO hosts (ip, hostname, hostname_set, device_type, online, no_offline_alert, last_seen, first_seen) "
                                  "VALUES (?,?,1,?,?,?,?,?)", (NET + str(o), n, t, on, away, seen, _ts(days=90))).lastrowid
        conn.execute("INSERT INTO host_events (host_id, status, ts) VALUES (?, 'up', ?)", (ids[1], _ts(days=12)))
        conn.execute("INSERT INTO host_events (host_id, status, ts) VALUES (?, 'down', ?)", (ids[2], _ts(days=40)))
        conn.execute("INSERT INTO host_events (host_id, status, ts) VALUES (?, 'up', ?)", (ids[2], _ts(days=30)))   # oldest kept = floor
        conn.commit()
    yield lambda o: NET + str(o)
    with get_conn() as conn:
        conn.execute("DELETE FROM host_events WHERE host_id IN (SELECT id FROM hosts WHERE ip LIKE ?)", (NET + "%",))
        conn.execute("DELETE FROM hosts WHERE ip LIKE ?", (NET + "%",))
        conn.commit()


def _board():
    with get_conn() as conn:
        return [f for f in overview.build(conn, change_feed)["favourites"] if f["ip"].startswith(NET)]


def test_star_is_saved_and_shown_in_the_panel(client, favs):
    assert client.get(f"/api/hosts/{favs(1)}").json()["favourite"] == 0
    assert client.put(f"/api/hosts/{favs(1)}", json={"favourite": True}).status_code == 200
    assert client.get(f"/api/hosts/{favs(1)}").json()["favourite"] == 1
    client.put(f"/api/hosts/{favs(1)}", json={"favourite": False})
    assert client.get(f"/api/hosts/{favs(1)}").json()["favourite"] == 0
    assert _board() == []


def test_board_states_facts_and_order(client, favs):
    for o in (1, 2, 3, 4, 5):
        client.put(f"/api/hosts/{favs(o)}", json={"favourite": True})
    b = _board()
    # online first, then the rest; by name within each (owner)
    assert [f["name"] for f in b] == ["demo-nas", "demo-switch", "demo-new", "demo-phone", "demo-printer"]
    by = {f["name"]: f for f in b}
    assert by["demo-nas"]["state"] == "up" and by["demo-nas"]["since"] and not by["demo-nas"]["capped"]
    assert by["demo-switch"]["state"] == "up" and by["demo-switch"]["capped"]          # up since the oldest row kept
    assert by["demo-printer"]["state"] == "down" and by["demo-printer"]["since"]
    assert by["demo-phone"]["state"] == "away"                                         # "Don't tell me when away"
    assert by["demo-new"]["state"] == "unknown" and by["demo-new"]["since"] is None
    assert "demo-other" not in by


def test_board_keeps_the_etag_still_between_minutes(client, favs):
    client.put(f"/api/hosts/{favs(1)}", json={"favourite": True})
    r1 = client.get("/api/overview")
    r2 = client.get("/api/overview", headers={"If-None-Match": r1.headers["etag"]})
    assert r2.status_code == 304                                   # absolute times: nothing changes by itself
    client.put(f"/api/hosts/{favs(2)}", json={"favourite": True})
    assert client.get("/api/overview", headers={"If-None-Match": r1.headers["etag"]}).status_code == 200


def test_star_survives_rename_and_merge(client, favs):
    client.put(f"/api/hosts/{favs(6)}", json={"favourite": True})
    assert client.post(f"/api/hosts/{favs(6)}/rename", json={"new_ip": NET + "60"}).status_code == 200
    assert client.get(f"/api/hosts/{NET}60").json()["favourite"] == 1
    client.put(f"/api/hosts/{favs(2)}", json={"favourite": True})
    assert client.post(f"/api/hosts/{favs(1)}/merge", json={"merge_ip": favs(2)}).status_code == 200
    assert client.get(f"/api/hosts/{favs(1)}").json()["favourite"] == 1          # the merged one was starred
