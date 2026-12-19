"""S-44: which machine a container or VM runs on — one stored thing (a Virtual link marked runs_on)."""
from datetime import datetime, timedelta, timezone

import pytest

from backend import overview, runs_on
from backend.database import get_conn
from backend.main import change_feed

NET = "10.214.44."


def _ts(days=0):
    return (datetime.now(timezone.utc) - timedelta(days=days)).strftime("%Y-%m-%d %H:%M:%S")


@pytest.fixture
def lab(client):
    rows = [  # last octet, name, type, online
        (5, "demo-unraid", "server", 1), (6, "demo-proxmox", "server", 1), (7, "demo-nas", "nas", 1),
        (31, "plex", "container", 1), (32, "sonarr", "container", 1), (33, "old-vm", "vm", 0),
        (34, "docker-vm", "vm", 1), (35, "inner", "container", 1), (40, "demo-pc", "pc", 1),
    ]
    with get_conn() as conn:
        for o, n, t, on in rows:
            conn.execute("INSERT INTO hosts (ip, hostname, hostname_set, device_type, online, last_seen, first_seen) "
                         "VALUES (?,?,1,?,?,?,?)", (NET + str(o), n, t, on, _ts(9 if not on else 0), _ts(90)))
        conn.commit()
    yield lambda o: NET + str(o)
    with get_conn() as conn:
        conn.execute("DELETE FROM connections WHERE src_ip LIKE ? OR dst_ip LIKE ?", (NET + "%", NET + "%"))
        conn.execute("DELETE FROM services WHERE container_ip LIKE ?", (NET + "%",))
        conn.execute("DELETE FROM hosts WHERE ip LIKE ?", (NET + "%",))
        conn.execute("DELETE FROM app_meta WHERE k='runs_on_offer_done'")
        conn.commit()


def test_set_shows_on_both_panels_and_map(client, lab):
    r = client.put("/api/runs-on", json={"child": lab(31), "host": lab(5)})
    assert r.status_code == 200 and r.json()["runs_on"]["name"] == "demo-unraid"
    child = client.get(f"/api/hosts/{lab(31)}").json()
    assert child["runs_on"]["ip"] == lab(5) and child["can_run_on"]
    host = client.get(f"/api/hosts/{lab(5)}").json()
    assert [k["ip"] for k in host["runs_here"]] == [lab(31)] and not host["can_run_on"]
    edges = [e["data"] for e in client.get("/api/graph").json()["edges"]]
    e = [x for x in edges if x["target"] == lab(31)]
    assert len(e) == 1 and e[0]["source"] == lab(5) and e[0]["type"] == "virtual" and e[0]["runs_on"]


def test_one_host_each_changing_moves_it(client, lab):
    client.put("/api/runs-on", json={"child": lab(31), "host": lab(5)})
    client.put("/api/runs-on", json={"child": lab(31), "host": lab(6)})
    with get_conn() as conn:
        assert runs_on.runs_on_map(conn)[lab(31)] == lab(6)
        assert conn.execute("SELECT COUNT(*) FROM connections WHERE dst_ip=? OR src_ip=?", (lab(31), lab(31))).fetchone()[0] == 1
        with pytest.raises(Exception):     # the database itself refuses a second host
            conn.execute("INSERT INTO connections (src_ip, dst_ip, type, runs_on) VALUES (?,?, 'virtual', 1)", (lab(7), lab(31)))


def test_rules(client, lab):
    bad = lambda c, h: client.put("/api/runs-on", json={"child": lab(c), "host": lab(h)}).status_code
    assert bad(40, 5) == 422          # a PC doesn't run on anything
    assert bad(31, 32) == 422         # a container can't host
    assert bad(31, 31) == 422
    assert client.put("/api/runs-on", json={"child": lab(34), "host": lab(6)}).status_code == 200
    assert client.put("/api/runs-on", json={"child": lab(35), "host": lab(34)}).status_code == 200   # Docker in a VM
    assert client.put("/api/runs-on", json={"child": lab(6), "host": lab(34)}).status_code == 422    # server isn't a child
    client.put(f"/api/hosts/{lab(6)}", json={"device_type": "vm"})
    assert bad(6, 34) == 422          # a loop: docker-vm already runs on it


def test_clear(client, lab):
    client.put("/api/runs-on", json={"child": lab(31), "host": lab(5)})
    assert client.delete(f"/api/runs-on/{lab(31)}").json()["removed"]
    assert client.get(f"/api/hosts/{lab(31)}").json()["runs_on"] is None


def test_drawn_virtual_link_sets_it_with_direction(client, lab):
    # drawn "the wrong way round" on the map: the container end is still the child
    r = client.post("/api/connections", json={"src_ip": lab(32), "dst_ip": lab(5), "type": "virtual"})
    assert r.status_code == 201
    assert client.get(f"/api/hosts/{lab(32)}").json()["runs_on"]["ip"] == lab(5)
    # a wired link between a container and a server means nothing more
    client.post("/api/connections", json={"src_ip": lab(31), "dst_ip": lab(7), "type": "wired"})
    assert client.get(f"/api/hosts/{lab(31)}").json()["runs_on"] is None
    # turned into Virtual later → it becomes the runs-on; back to wired → it stops
    cid = [e["data"]["connection_id"] for e in client.get("/api/graph").json()["edges"] if lab(31) in (e["data"]["source"], e["data"]["target"])][0]
    client.put(f"/api/connections/{cid}", json={"type": "virtual"})
    assert client.get(f"/api/hosts/{lab(31)}").json()["runs_on"]["ip"] == lab(7)
    client.put(f"/api/connections/{cid}", json={"type": "wired"})
    assert client.get(f"/api/hosts/{lab(31)}").json()["runs_on"] is None
    # two VMs: no guess — it stays a plain link
    client.post("/api/connections", json={"src_ip": lab(33), "dst_ip": lab(34), "type": "virtual"})
    assert client.get(f"/api/hosts/{lab(33)}").json()["runs_on"] is None
    # a container and a VM: the container runs on the VM, whichever way it was drawn
    client.post("/api/connections", json={"src_ip": lab(34), "dst_ip": lab(35), "type": "virtual"})
    assert client.get(f"/api/hosts/{lab(35)}").json()["runs_on"]["ip"] == lab(34)


def test_list_never_guesses_but_puts_relevant_machines_first(client, lab):
    c = client.get(f"/api/runs-on/choices?child={lab(31)}").json()
    assert "suggest" not in c and all(x["note"] == "" for x in c["choices"])           # no clue: plain list
    ips = [x["ip"] for x in c["choices"]]
    assert lab(31) not in ips and lab(32) not in ips and lab(33) in ips               # not itself; containers can't host
    assert ips.index(lab(5)) < ips.index(lab(40))                                     # servers/NAS/VMs before a PC
    with get_conn() as conn:
        hid = conn.execute("SELECT id FROM hosts WHERE ip=?", (lab(7),)).fetchone()[0]
        conn.execute("INSERT INTO services (host_id, name, container_ip) VALUES (?, 'Demo Plex', ?)", (hid, lab(31)))
        conn.commit()
    client.put("/api/runs-on", json={"child": lab(32), "host": lab(6)})
    client.put("/api/runs-on", json={"child": lab(33), "host": lab(6)})
    c = client.get(f"/api/runs-on/choices?child={lab(31)}").json()["choices"]
    assert [(x["ip"], x["note"]) for x in c[:2]] == [(lab(7), "Demo Plex here checks this address"), (lab(6), "runs 2 in this network")]


def test_bulk(client, lab):
    r = client.post("/api/runs-on/bulk", json={"children": [lab(31), lab(32), lab(40)], "host": lab(5)}).json()
    assert r["done"] == [lab(31), lab(32)] and r["skipped"][0]["ip"] == lab(40)


def test_old_links_offered_never_silently(client, lab):
    with get_conn() as conn:   # made before S-44: plain Virtual links
        conn.execute("INSERT INTO connections (src_ip, dst_ip, type) VALUES (?,?, 'virtual')", (lab(31), lab(5)))
        conn.execute("INSERT INTO connections (src_ip, dst_ip, type) VALUES (?,?, 'virtual')", (lab(5), lab(32)))
        conn.execute("INSERT INTO connections (src_ip, dst_ip, type) VALUES (?,?, 'virtual')", (lab(5), lab(6)))   # two servers
        conn.commit()
    assert client.get(f"/api/hosts/{lab(31)}").json()["runs_on"] is None
    c = client.get("/api/runs-on/candidates").json()
    assert not c["offer_done"] and {(i["child"], i["host"]) for i in c["items"]} == {(lab(31), lab(5)), (lab(32), lab(5))}
    first = [i["id"] for i in c["items"] if i["child"] == lab(31)]
    assert client.post("/api/runs-on/adopt", json={"ids": first}).json()["adopted"] == 1
    assert client.get(f"/api/hosts/{lab(31)}").json()["runs_on"]["ip"] == lab(5)
    assert client.get(f"/api/hosts/{lab(32)}").json()["runs_on"] is None
    assert client.get("/api/runs-on/candidates").json()["offer_done"]


def test_home_one_line_for_the_host(client, lab, monkeypatch):
    client.put("/api/runs-on", json={"child": lab(31), "host": lab(5)})
    client.put("/api/runs-on", json={"child": lab(33), "host": lab(5)})
    with get_conn() as conn:
        conn.execute("UPDATE hosts SET online=0, last_seen=? WHERE ip IN (?,?)", (_ts(1), lab(5), lab(31)))
        conn.commit()
        d = overview.build(conn, change_feed)
    rows = [a for a in d["attention"] if a.get("ip", "").startswith(NET)]
    assert [a["ip"] for a in rows] == [lab(5)]
    assert rows[0]["with"] == {"containers": 1, "vms": 1}
    with get_conn() as conn:   # host back: the VM shows on its own, saying where it runs
        conn.execute("UPDATE hosts SET online=1 WHERE ip=?", (lab(5),))
        conn.commit()
        d = overview.build(conn, change_feed)
    vm = [a for a in d["attention"] if a.get("ip") == lab(33)][0]
    assert vm["runs_on"] == "demo-unraid" and vm["with"] is None


def test_type_change_and_merge(client, lab):
    client.put("/api/runs-on", json={"child": lab(31), "host": lab(5)})
    client.put("/api/runs-on", json={"child": lab(32), "host": lab(6)})
    r = client.post(f"/api/hosts/{lab(31)}/merge", json={"merge_ip": lab(32)})
    assert r.status_code == 200, r.text                     # both had a host: no clash, the kept one's wins
    assert client.get(f"/api/hosts/{lab(31)}").json()["runs_on"]["ip"] == lab(5)
    client.put(f"/api/hosts/{lab(31)}", json={"device_type": "server"})
    assert client.get(f"/api/hosts/{lab(31)}").json()["runs_on"] is None
    edges = [e["data"] for e in client.get("/api/graph").json()["edges"] if e["data"]["target"] == lab(31) or e["data"]["source"] == lab(31)]
    assert edges and all(e["type"] == "virtual" and not e["runs_on"] for e in edges)   # the line stays, as a plain link
