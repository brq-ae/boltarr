"""S-55: each network's DHCP lease time (debate + owner 2026-12-22). Blank = 24 h assumed (what Boltarr
did before). It decides (1) which MACs a DHCP address lists as "Also answers as" and (2) whether a
different MAC at an address means the address changed hands: a device seen before → a quiet
"address_reused" note; a device never seen before → a NEW device (alerts); within the lease → as before.
"Ask the router" reads the lease from the router's DHCP offer and saves nothing."""
from datetime import datetime, timedelta, timezone

import pytest

from backend import changes, identity, macs
from backend.database import get_conn

NET = "10.217.55."


def _ts(**kw):
    return (datetime.now(timezone.utc) - timedelta(**kw)).isoformat(timespec="seconds")


@pytest.fixture
def net(client):
    r = client.post("/api/subnets", json={"name": "Demo lease", "cidr": NET + "0/24",
                                          "dhcp_start": NET + "100", "dhcp_end": NET + "199"})
    assert r.status_code == 201, r.text
    yield r.json()["id"]
    with get_conn() as conn:
        conn.execute("DELETE FROM change_events WHERE ip LIKE ?", (NET + "%",))
        conn.execute("DELETE FROM host_macs WHERE host_id IN (SELECT id FROM hosts WHERE ip LIKE ?)", (NET + "%",))
        conn.execute("DELETE FROM hosts WHERE ip LIKE ?", (NET + "%",))
        conn.execute("DELETE FROM subnets WHERE cidr=?", (NET + "0/24",))
        conn.commit()


def _row(conn, ip, mac, seen):
    hid = conn.execute("INSERT INTO hosts (ip, mac, online, last_seen, first_seen, device_type) VALUES (?,?,1,?,?, 'phone')",
                       (ip, mac, seen, _ts(days=90))).lastrowid
    conn.execute("INSERT INTO host_macs (host_id, mac, first_seen, last_seen) VALUES (?,?,?,?)", (hid, mac, _ts(days=90), seen))
    return hid


def _events(ip):
    with get_conn() as conn:
        return [(r["type"], r["old_value"], r["new_value"]) for r in
                conn.execute("SELECT type, old_value, new_value FROM change_events WHERE ip=? ORDER BY id", (ip,))]


def test_lease_default_floor_and_saving(client, net):
    subs = [{"cidr": NET + "0/24", "dhcp_lease_s": None}]
    assert identity.lease_for(NET + "150", subs) == timedelta(hours=24)               # blank = assumed 24 h
    assert identity.lease_for(NET + "150", [{"cidr": NET + "0/24", "dhcp_lease_s": 60}]) == timedelta(hours=1)   # floor
    r = client.put(f"/api/subnets/{net}", json={"dhcp_lease_s": 7200, "dhcp_lease_src": "detected"})
    assert r.status_code == 200 and r.json()["dhcp_lease_s"] == 7200 and r.json()["dhcp_lease_src"] == "detected"
    assert r.json()["dhcp_lease_at"]
    r = client.put(f"/api/subnets/{net}", json={"dhcp_lease_s": 0})                   # 0 = back to "assumed"
    assert r.json()["dhcp_lease_s"] is None and r.json()["dhcp_lease_src"] is None
    assert client.put(f"/api/subnets/{net}", json={"dhcp_lease_s": -5}).status_code == 422


def test_also_answers_as_follows_the_lease(client, net):
    with get_conn() as conn:
        hid = _row(conn, NET + "150", "02:00:00:00:55:01", _ts(minutes=1))
        conn.execute("INSERT INTO host_macs (host_id, mac, first_seen, last_seen) VALUES (?,?,?,?)",
                     (hid, "3C:00:00:00:55:02", _ts(days=5), _ts(hours=30)))   # 30 h before the newest sighting
        conn.commit()
        assert macs.other_macs(conn, [hid]) == {}                                 # 24 h assumed → previous holder
    client.put(f"/api/subnets/{net}", json={"dhcp_lease_s": 604800})               # a 7-day lease
    with get_conn() as conn:
        assert [m["mac"] for m in macs.other_macs(conn, [hid])[hid]] == ["3C:00:00:00:55:02"]


def test_known_device_after_the_lease_is_a_quiet_note(client, net):
    with get_conn() as conn:
        hid = _row(conn, NET + "151", "86:00:00:00:55:11", _ts(days=3))         # previous holder, gone 3 days
        _row(conn, NET + "152", "86:00:00:00:55:12", _ts(days=1))               # a device Boltarr knows
        conn.commit()
        macs.note_mac(conn, hid, NET + "151", "86:00:00:00:55:12")
        conn.commit()
        nets = [dict(s) for s in conn.execute("SELECT cidr, dhcp_start, dhcp_end, new_host_alert FROM subnets")]
        assert not changes.is_alert_worthy(conn, {"type": "address_reused", "ip": NET + "151"}, nets)
    assert _events(NET + "151") == [("address_reused", "86:00:00:00:55:11", "86:00:00:00:55:12")]


def test_stranger_after_the_lease_is_a_new_device(client, net):
    with get_conn() as conn:
        hid = _row(conn, NET + "153", "86:00:00:00:55:21", _ts(days=3))
        conn.commit()
        macs.note_mac(conn, hid, NET + "153", "86:00:00:00:55:99")             # never seen anywhere
        conn.commit()
    assert _events(NET + "153") == [("host_new", "86:00:00:00:55:21", None)]


def test_within_the_lease_it_is_another_mac_as_before(client, net):
    with get_conn() as conn:
        hid = _row(conn, NET + "154", "86:00:00:00:55:31", _ts(hours=2))
        conn.commit()
        macs.note_mac(conn, hid, NET + "154", "86:00:00:00:55:32")
        conn.commit()
    assert [e[0] for e in _events(NET + "154")] == ["mac_added"]


def test_a_fixed_address_is_never_handed_over(client, net):
    with get_conn() as conn:
        hid = _row(conn, NET + "20", "00:11:32:00:55:41", _ts(days=10))         # outside the range: fixed
        conn.commit()
        macs.note_mac(conn, hid, NET + "20", "00:11:32:00:55:42")
        conn.commit()
    assert [e[0] for e in _events(NET + "20")] == ["mac_changed"]


OFFER = """Pre-scan script results:
| broadcast-dhcp-discover:
|   Response 1 of {n}:
|     Interface: eth0
|     IP Offered: {ip}
|     IP Address Lease Time: 1d00h00m00s
|     Server Identifier: 10.217.55.1
{second}"""
SECOND = """|   Response 2 of 2:
|     IP Offered: 10.217.55.120
|     IP Address Lease Time: 2h00m00s
|_    Server Identifier: 10.217.55.5"""


def test_ask_the_router(client, net, monkeypatch):
    monkeypatch.setattr(identity, "_dhcp_discover", lambda: OFFER.format(n=1, ip=NET + "131", second=""))
    body = {"cidr": NET + "0/24", "dhcp_start": NET + "100", "dhcp_end": NET + "199"}
    r = client.post("/api/subnets/ask-router", json=body).json()
    assert r["ok"] and r["lease_s"] == 86400 and not r.get("two_servers")
    with get_conn() as conn:                                                          # nothing saved
        assert conn.execute("SELECT dhcp_lease_s FROM subnets WHERE id=?", (net,)).fetchone()[0] is None
    # an offer outside this network's range isn't believed (another network's server)
    monkeypatch.setattr(identity, "_dhcp_discover", lambda: OFFER.format(n=1, ip="10.9.9.9", second=""))
    r = client.post("/api/subnets/ask-router", json=body).json()
    assert not r["ok"] and r["lease_s"] is None and "range" in r["note"]
    # two DHCP servers answering is said plainly
    monkeypatch.setattr(identity, "_dhcp_discover", lambda: OFFER.format(n=2, ip=NET + "131", second=SECOND))
    r = client.post("/api/subnets/ask-router", json=body).json()
    assert r["two_servers"] and r["servers"] == ["10.217.55.1", "10.217.55.5"]
    # nobody answers
    monkeypatch.setattr(identity, "_dhcp_discover", lambda: "")
    r = client.post("/api/subnets/ask-router", json=body).json()
    assert not r["ok"] and "plugged into" in r["note"]
    assert client.post("/api/subnets/ask-router", json={"cidr": "-oX /tmp/x"}).status_code == 422
