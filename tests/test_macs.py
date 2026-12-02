"""S-38 (v0.34.0): one address, several MACs. One place writes MACs (macs.note_mac);
every MAC a device answers with is kept; the shown one is stable (typed > real card >
made-up, a tie keeps the current); arp-scan sees every answer and two real cards
answering together twice = possible IP conflict; something answering for the router
with another device's card = mac_shared. All with stand-ins: no packets are sent."""
import os
import sys
from pathlib import Path

import pytest

from backend import changes, config, liveness, macs
from backend.database import get_conn
from tests.test_scans import nmap, _scan, _wait, _events   # noqa: F401 (fixtures)

_sn = [0]


@pytest.fixture
def subnet(client):
    """This file's own /29s (10.38.200+N.0/29), so they never clash with test_scans' subnets."""
    _sn[0] += 1
    cidr = f"10.38.{200 + _sn[0]}.0/29"
    r = client.post("/api/subnets", json={"name": f"Demo MAC {_sn[0]}", "cidr": cidr})
    assert r.status_code == 201, r.text
    base = f"10.38.{200 + _sn[0]}."
    return {"id": r.json()["id"], "cidr": cidr, "ip": lambda last: base + str(last)}

ETH0, VHOST = "00:11:32:AB:CD:01", "02:11:22:33:44:55"           # Unraid: real card + vhost0 (made up)
NET = "10.38"


@pytest.fixture
def tidy(client):                      # client: the app (and its database) is up
    yield
    with get_conn() as conn:
        conn.execute(f"DELETE FROM host_macs WHERE host_id IN (SELECT id FROM hosts WHERE ip LIKE '{NET}.%')")
        conn.execute(f"DELETE FROM change_events WHERE ip LIKE '{NET}.%'")
        conn.execute(f"DELETE FROM hosts WHERE ip LIKE '{NET}.%'")
        conn.commit()


def _add(ip, mac=None, device_type="server"):
    with get_conn() as conn:
        conn.execute("INSERT INTO hosts (ip, mac, device_type) VALUES (?,?,?)", (ip, mac, device_type))
        conn.commit()
        return conn.execute("SELECT id FROM hosts WHERE ip=?", (ip,)).fetchone()["id"]


def _row(ip):
    with get_conn() as conn:
        return dict(conn.execute("SELECT * FROM hosts WHERE ip=?", (ip,)).fetchone())


def _types(ip):
    with get_conn() as conn:
        return [r["type"] for r in conn.execute("SELECT type FROM change_events WHERE ip=? ORDER BY id", (ip,))]


def _note(hid, ip, mac, vendor=None):
    with get_conn() as conn:
        macs.note_mac(conn, hid, ip, mac, vendor)
        conn.commit()


def test_made_up_mac_bit():
    assert macs.is_local(VHOST) and not macs.is_local(ETH0)
    assert macs.norm("00-11-32-ab-cd-01") == ETH0 and macs.norm("nope") is None


def test_unraid_real_card_wins_and_stops_flipping(tidy):
    ip = f"{NET}.0.126"
    hid = _add(ip)
    _note(hid, ip, VHOST, "DIY")                      # the first answer heard was vhost0
    assert _row(ip)["mac"] == VHOST and _types(ip) == []          # the first MAC is the baseline
    _note(hid, ip, ETH0, "DemoNIC")
    r = _row(ip)
    assert r["mac"] == ETH0 and r["vendor"] == "DemoNIC"         # the real card is shown, with its maker
    assert _types(ip) == ["mac_added"]                             # one honest line
    for m in (VHOST, ETH0, VHOST, ETH0):                           # answers keep alternating
        _note(hid, ip, m)
    assert _row(ip)["mac"] == ETH0 and _types(ip) == ["mac_added"]  # stable, and quiet


def test_two_real_cards_is_a_mac_change(tidy):
    ip = f"{NET}.0.7"
    hid = _add(ip)
    _note(hid, ip, "00:11:22:33:44:01")
    _note(hid, ip, "00:11:22:33:44:02")
    assert _types(ip) == ["mac_changed"]
    assert _row(ip)["mac"] == "00:11:22:33:44:01"                  # a tie keeps the shown one


def test_a_typed_mac_wins_until_cleared(client, tidy):
    ip = f"{NET}.0.8"
    hid = _add(ip)
    _note(hid, ip, VHOST)
    assert client.put(f"/api/hosts/{ip}", json={"mac": "not-a-mac"}).status_code == 422
    assert client.put(f"/api/hosts/{ip}", json={"mac": "aa-bb-cc-dd-ee-01"}).status_code == 200
    _note(hid, ip, ETH0)
    assert _row(ip)["mac"] == "AA:BB:CC:DD:EE:01"                  # yours stays
    assert client.put(f"/api/hosts/{ip}", json={"mac": ""}).status_code == 200
    assert _row(ip)["mac"] == ETH0                                 # cleared: the scanned real card


def test_discovery_and_detail_hearing_different_macs(client, nmap, subnet):
    """The bug v0.34.0 fixes: discovery logged one MAC, the detail pass silently stored another."""
    a = subnet["ip"](3)
    nmap.up(a)
    nmap.host(a, ports=[22], mac=VHOST, vendor="DIY")
    _wait(_scan(client, subnet))
    nmap.host(a, ports=[22], discovery_mac=VHOST, mac=ETH0, vendor="DemoNIC")
    run = _wait(_scan(client, subnet))
    r = _row(a)
    assert r["mac"] == ETH0 and r["vendor"] == "DemoNIC"
    assert [e["type"] for e in _events(run["id"]) if e["type"].startswith("mac")] == ["mac_added"]
    run = _wait(_scan(client, subnet))                              # and again: nothing new
    assert not [e for e in _events(run["id"]) if e["type"].startswith("mac")]
    assert client.get("/api/hosts").json() and \
        [h for h in client.get("/api/hosts").json() if h["ip"] == a][0]["other_macs"][0]["mac"] == VHOST


def test_router_answered_by_another_devices_card(tidy, monkeypatch):
    sent = []
    monkeypatch.setattr(changes, "alert_event", lambda conn, ip, t, m: sent.append((ip, t)))
    nas = _add(f"{NET}.0.20", device_type="nas")
    _note(nas, f"{NET}.0.20", "00:11:22:33:44:20")
    gw = _add(f"{NET}.0.1", device_type="router")
    _note(gw, f"{NET}.0.1", "00:11:22:33:44:01")
    _note(gw, f"{NET}.0.1", "00:11:22:33:44:20")                  # the router's address, the NAS's card
    assert "mac_shared" in _types(f"{NET}.0.1") and sent == [(f"{NET}.0.1", "mac_shared")]
    # not a router: sharing a card is usually innocent (extenders, one device with two IPs)
    pc = _add(f"{NET}.0.30")
    _note(pc, f"{NET}.0.30", "00:11:22:33:44:20")
    assert "mac_shared" not in _types(f"{NET}.0.30")


def test_router_alert_has_its_own_switch_on_by_default(tidy):
    assert config.get_change_alerts_config()["mac_shared"] is True
    assert config.get_change_alerts_config()["mac_changed"] is False
    with get_conn() as conn:
        _add(f"{NET}.0.1", device_type="router")
        subnets = []
        assert changes.is_alert_worthy(conn, {"type": "mac_shared", "ip": f"{NET}.0.1"}, subnets)   # any scope
        assert not changes.is_alert_worthy(conn, {"type": "mac_added", "ip": f"{NET}.0.1"}, subnets)
        assert not changes.is_alert_worthy(conn, {"type": "ip_conflict", "ip": f"{NET}.0.1"}, subnets)


# ── arp-scan: every answer at once ────────────────────────────────────────────

SAMPLE = """192.168.1.1\t00:11:22:33:44:55
10.38.1.126\t00:11:32:ab:cd:01
10.38.1.126\t02:11:22:33:44:55\t(DUP: 2)
10.38.1.9\t00:11:22:33:44:09
evil line; rm -rf /
10.38.1.40\tbc:24:11:aa:bb:01
10.38.1.40\tbc:24:11:aa:bb:02 (DUP: 2)
"""


def test_parse_keeps_only_well_formed_answers_we_asked_for():
    import ipaddress
    got = macs.parse(SAMPLE, ipaddress.ip_network("10.38.1.0/24"))
    assert got == {"10.38.1.126": [ETH0, VHOST], "10.38.1.9": ["00:11:22:33:44:09"],
                   "10.38.1.40": ["BC:24:11:AA:BB:01", "BC:24:11:AA:BB:02"]}      # 192.168.1.1 wasn't asked


def test_conflict_needs_two_real_cards_twice_and_can_be_acknowledged(client, tidy, monkeypatch):
    sent = []
    monkeypatch.setattr(changes, "alert_event", lambda conn, ip, t, m: sent.append(t))
    ip = f"{NET}.1.40"
    hid = _add(ip)
    pair = ["BC:24:11:AA:BB:01", "BC:24:11:AA:BB:02"]               # two cloned Proxmox VMs: same maker
    unraid = f"{NET}.1.126"
    uid = _add(unraid)

    def sweep():
        with get_conn() as conn:
            for m in pair:
                macs.note_mac(conn, hid, ip, m)
            macs.conflict_round(conn, hid, ip, pair)
            for m in (ETH0, VHOST):
                macs.note_mac(conn, uid, unraid, m)
            macs.conflict_round(conn, uid, unraid, [ETH0, VHOST])
            conn.commit()

    sweep()
    assert macs.conflict_of(_row(ip)) is None and sent == []        # once could be a fluke
    sweep()
    c = macs.conflict_of(_row(ip))
    assert c and c["macs"] == pair and not c["acked"] and sent == ["ip_conflict"]
    assert "ip_conflict" in _types(ip)
    assert macs.conflict_of(_row(unraid)) is None                    # a real card + a made-up one: one machine
    h = [x for x in client.get("/api/hosts").json() if x["ip"] == ip][0]
    assert h["ip_conflict"]["macs"] == pair
    # "It's one machine — stop warning"
    assert client.post(f"/api/hosts/{ip}/conflict-ack").status_code == 200
    sweep()
    assert macs.conflict_of(_row(ip))["acked"] is True and sent == ["ip_conflict"]
    # a new card joins: the warning is back
    pair.append("BC:24:11:AA:BB:03")
    sweep(); sweep()
    assert macs.conflict_of(_row(ip))["acked"] is False and sent == ["ip_conflict", "ip_conflict"]
    # one card stops answering: the warning ends
    with get_conn() as conn:
        macs.conflict_round(conn, hid, ip, [pair[0]])
        conn.commit()
    assert macs.conflict_of(_row(ip)) is None
    assert client.delete(f"/api/hosts/{ip}/conflict-ack").status_code == 200


def test_liveness_runs_arp_scan_on_attached_subnets_only(tidy, tmp_path, monkeypatch):
    """A stand-in arp-scan on PATH (no packets): it records its arguments and answers twice for one IP."""
    import ipaddress
    log = tmp_path / "args.log"
    fake = tmp_path / "arp-scan"
    fake.write_text(f'#!/bin/sh\necho "$@" >> "{log}"\nprintf "{NET}.2.5\\t00:11:22:33:55:01\\n'
                    f'{NET}.2.5\\t00:11:22:33:55:02 (DUP: 2)\\n"\n')
    fake.chmod(0o755)
    monkeypatch.setenv("PATH", f"{tmp_path}{os.pathsep}{os.environ['PATH']}")
    monkeypatch.setattr(macs, "_attached", lambda: [("eth9", ipaddress.ip_network(f"{NET}.2.0/24"))])
    ip = f"{NET}.2.5"
    _add(ip)
    attached = ipaddress.ip_network(f"{NET}.2.0/24")
    routed = ipaddress.ip_network(f"{NET}.3.0/24")                 # not attached: never asked
    monkeypatch.setattr(liveness, "_sweep_live_ips", lambda: ({ip}, [attached, routed]))
    monkeypatch.setattr(changes, "alert_event", lambda *a: None)
    liveness.sweep_once(); liveness.sweep_once()
    args = log.read_text().splitlines()
    assert args and all("-I eth9" in a and f"{NET}.2.0/24" in a and f"{NET}.3." not in a for a in args)
    assert all("--localnet" not in a for a in args)
    assert macs.conflict_of(_row(ip))["macs"] == ["00:11:22:33:55:01", "00:11:22:33:55:02"]


def test_without_arp_scan_the_check_is_simply_off(client, monkeypatch):
    monkeypatch.setattr(macs.shutil, "which", lambda n: None)
    assert macs.collect([]) is None
    assert client.get("/api/conflict-check").json() == {"available": False}


def test_upgrade_learns_flipping_pairs_but_not_two_real_cards(tidy):
    ETH0, VHOST = "00:11:32:AB:CD:09", "02:11:22:33:44:59"     # MACs no other test uses
    a, b = f"{NET}.4.1", f"{NET}.4.2"
    _add(a, ETH0)
    _add(b, "00:11:22:33:66:01")
    with get_conn() as conn:
        for old, new in ((ETH0, VHOST), (VHOST, ETH0), (ETH0, VHOST)):           # Unraid flipping
            conn.execute("INSERT INTO change_events (ts, ip, type, old_value, new_value) VALUES "
                         "('2026-12-01T00:00:00', ?, 'mac_changed', ?, ?)", (a, old, new))
        x, y = "00:11:22:33:66:01", "00:11:22:33:66:02"                         # two real cards taking turns
        for old, new in ((x, y), (y, x), (x, y)):
            conn.execute("INSERT INTO change_events (ts, ip, type, old_value, new_value) VALUES "
                         "('2026-12-01T00:00:00', ?, 'mac_changed', ?, ?)", (b, old, new))
        conn.execute("DELETE FROM app_meta WHERE k='host_macs_seeded'")
        conn.commit()
        assert macs.seed_from_history(conn) == 1
        learned = {r["mac"] for r in conn.execute(
            "SELECT mac FROM host_macs WHERE host_id=(SELECT id FROM hosts WHERE ip=?)", (a,))}
        notb = {r["mac"] for r in conn.execute(
            "SELECT mac FROM host_macs WHERE host_id=(SELECT id FROM hosts WHERE ip=?)", (b,))}
        assert macs.seed_from_history(conn) == 0                               # once
    assert learned == {ETH0, VHOST} and notb == {"00:11:22:33:66:01"}
    assert _row(a)["mac"] == ETH0
    hid = _row(a)["id"]
    _note(hid, a, VHOST)
    assert "mac_added" in _types(a) and _types(a).count("mac_added") == 1     # the history line, nothing new


def test_api_lists_other_macs(tidy):
    from backend import api_keys
    ip = f"{NET}.5.1"
    hid = _add(ip)
    _note(hid, ip, VHOST); _note(hid, ip, ETH0)
    h = api_keys.host(ip)
    assert h["mac"] == ETH0 and h["other_macs"] == [VHOST]


def test_router_alert_switch_saves(client):
    keep = config.get_change_alerts_config()["mac_shared"]
    try:
        r = client.put("/api/settings/all", json={"change_alerts": {"mac_shared": False}})
        assert r.status_code == 200, r.text
        assert config.get_change_alerts_config()["mac_shared"] is False
    finally:
        client.put("/api/settings/all", json={"change_alerts": {"mac_shared": keep}})


def test_device_panel_gets_other_macs_and_conflict(client, tidy):
    ip = f"{NET}.6.1"
    hid = _add(ip)
    _note(hid, ip, VHOST); _note(hid, ip, ETH0)
    h = client.get(f"/api/hosts/{ip}").json()
    assert h["mac"] == ETH0 and [m["mac"] for m in h["other_macs"]] == [VHOST] and h["other_macs"][0]["local"] is True
    assert h["ip_conflict"] is None


# ── v0.34.0: scan summaries say what was scanned and what exactly changed ─────

def test_summary_shows_before_and_after():
    evs = [{"type": "hostname_changed", "ip": "10.38.9.9", "port": None, "old_value": "pc-typo", "new_value": "pc-office"},
           {"type": "mac_added", "ip": "10.38.9.10", "port": None, "old_value": None, "new_value": VHOST}]
    text = changes.summarize(evs)
    assert "10.38.9.9: pc-typo → pc-office" in text and f"10.38.9.10: also {VHOST}" in text


def test_schedule_title_names_the_schedule_never_the_address_list(client, tidy):
    with get_conn() as conn:
        conn.execute("INSERT INTO subnets (name, cidr) VALUES ('Demo LAN 38', '10.38.10.0/24')")
        sid = conn.execute("SELECT id FROM subnets WHERE cidr='10.38.10.0/24'").fetchone()[0]
        conn.execute("INSERT INTO scan_schedules (name, subnet_id, host_filter) VALUES ('Nightly 38', ?, 'static')", (sid,))
        sch = conn.execute("SELECT id FROM scan_schedules WHERE name='Nightly 38'").fetchone()[0]
        rid = conn.execute("INSERT INTO scan_runs (subnet_id, schedule_id, status) VALUES (?, ?, 'completed')",
                           (sid, sch)).lastrowid
        manual = conn.execute("INSERT INTO scan_runs (subnet_id, status) VALUES (?, 'completed')", (sid,)).lastrowid
        conn.commit()
        try:
            label = changes.scan_label(conn, rid, "10.38.10.1 10.38.10.2 10.38.10.3")
            assert label == '"Nightly 38" schedule, static devices in Demo LAN 38'
            assert changes.scan_label(conn, manual, "10.38.10.0/24") == "Demo LAN 38"
        finally:
            conn.execute("DELETE FROM scan_runs WHERE id IN (?, ?)", (rid, manual))
            conn.execute("DELETE FROM scan_schedules WHERE id=?", (sch,))
            conn.execute("DELETE FROM subnets WHERE id=?", (sid,))
            conn.commit()
