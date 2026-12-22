"""F-49: which device is this? — names re-checked against the router's DNS (grey, then cleared after
48 h, kept in history), one device's old addresses marked "moved", "new device" only when never
seen before (same MAC or same name), and each network's choice for new-device alerts."""
from datetime import datetime, timedelta, timezone

import pytest

from backend import changes, identity, overview
from backend.database import get_conn
from backend.main import change_feed

NET = "10.215.49."


def _ts(**kw):
    return (datetime.now(timezone.utc) - timedelta(**kw)).strftime("%Y-%m-%d %H:%M:%S")


@pytest.fixture
def lab(client):
    with get_conn() as conn:
        conn.execute("INSERT INTO subnets (name, cidr, dhcp_start, dhcp_end) VALUES ('Demo F49', ?, ?, ?)",
                     (NET + "0/24", NET + "100", NET + "199"))
        conn.commit()
    yield lambda o: NET + str(o)
    with get_conn() as conn:
        conn.execute("DELETE FROM change_events WHERE ip LIKE ?", (NET + "%",))
        conn.execute("DELETE FROM name_history WHERE host_id IN (SELECT id FROM hosts WHERE ip LIKE ?)", (NET + "%",))
        conn.execute("DELETE FROM host_macs WHERE host_id IN (SELECT id FROM hosts WHERE ip LIKE ?)", (NET + "%",))
        conn.execute("DELETE FROM hosts WHERE ip LIKE ?", (NET + "%",))
        conn.execute("DELETE FROM subnets WHERE cidr LIKE ?", (NET + "%",))
        conn.commit()


def _host(conn, ip, name=None, typed=None, online=1, mac=None, seen=None, dtype="unknown"):
    hid = conn.execute("INSERT INTO hosts (ip, hostname, hostname_set, net_hostname, online, last_seen, first_seen, device_type, mac) "
                       "VALUES (?,?,?,?,?,?,?,?,?)", (ip, typed or name, 1 if typed else 0, name, online,
                                                      seen or _ts(minutes=1), _ts(days=60), dtype, mac.upper() if mac else None)).lastrowid
    if mac:
        conn.execute("INSERT INTO host_macs (host_id, mac, first_seen, last_seen) VALUES (?,?,?,?)", (hid, mac.upper(), _ts(days=30), seen or _ts(minutes=1)))
    return hid


def _row(ip):
    with get_conn() as conn:
        return dict(conn.execute("SELECT * FROM hosts WHERE ip=?", (ip,)).fetchone())


def _dns(monkeypatch, answers):
    monkeypatch.setattr(identity, "_ptr", lambda ip: answers.get(ip, (identity.FAIL, None)))


# ── stale names ────────────────────────────────────────────────────────────────────────────────
def test_name_greyed_then_cleared_after_48h_and_two_scans(lab, monkeypatch):
    with get_conn() as conn:
        _host(conn, lab(205), name="demo-phone.lan")
        conn.commit()
    _dns(monkeypatch, {lab(205): (identity.NONE, None)})
    t0 = datetime.now(timezone.utc)
    with get_conn() as conn:
        r = identity.check_names(conn, [lab(205)], now=t0)
    h = _row(lab(205))
    assert r["greyed"] == 1 and h["net_hostname"] == "demo-phone.lan" and h["net_name_missing_since"]
    with get_conn() as conn:                     # 47 h later: still only greyed
        identity.check_names(conn, [lab(205)], now=t0 + timedelta(hours=47))
    assert _row(lab(205))["net_hostname"] == "demo-phone.lan"
    with get_conn() as conn:                     # 49 h later, 3rd scan: cleared, kept in history
        r = identity.check_names(conn, [lab(205)], now=t0 + timedelta(hours=49))
        hist = [dict(x) for x in conn.execute("SELECT name, why FROM name_history WHERE host_id=?", (_row(lab(205))["id"],))]
    h = _row(lab(205))
    assert r["cleared"] == 1 and h["net_hostname"] is None and h["hostname"] is None
    assert hist == [{"name": "demo-phone.lan", "why": "not confirmed for 48 h"}]


def test_one_scan_two_days_apart_is_not_enough(lab, monkeypatch):
    with get_conn() as conn:
        _host(conn, lab(206), name="demo-tv")
        conn.commit()
    _dns(monkeypatch, {lab(206): (identity.NONE, None)})
    with get_conn() as conn:
        conn.execute("UPDATE hosts SET net_name_missing_since=? WHERE ip=?", (_ts(hours=60), lab(206)))
        conn.commit()
        identity.check_names(conn, [lab(206)])      # first scan that saw "no such name"
    assert _row(lab(206))["net_hostname"] == "demo-tv"
    with get_conn() as conn:
        identity.check_names(conn, [lab(206)])      # second scan: 2 scans, > 48 h → cleared
    assert _row(lab(206))["net_hostname"] is None


def test_confirmed_name_resets_the_clock_and_typed_names_are_never_touched(lab, monkeypatch):
    with get_conn() as conn:
        _host(conn, lab(207), name="demo-nas.lan")
        _host(conn, lab(208), name="demo-old", typed="My printer")
        conn.execute("UPDATE hosts SET net_name_missing_since=?, net_name_missing_scans=5 WHERE ip IN (?,?)",
                     (_ts(hours=100), lab(207), lab(208)))
        conn.commit()
    _dns(monkeypatch, {lab(207): (identity.NAME, "demo-nas.lan"), lab(208): (identity.NONE, None)})
    with get_conn() as conn:
        identity.check_names(conn, [lab(207), lab(208)])
    a, b = _row(lab(207)), _row(lab(208))
    assert a["net_name_missing_since"] is None and a["net_name_checked_at"]
    assert b["hostname"] == "My printer" and b["hostname_set"] == 1 and b["net_hostname"] is None   # only the network's name went


def test_a_different_name_replaces_it_and_failures_change_nothing(lab, monkeypatch):
    with get_conn() as conn:
        _host(conn, lab(209), name="demo-a")
        _host(conn, lab(210), name="demo-b")
        conn.commit()
    _dns(monkeypatch, {lab(209): (identity.NAME, "demo-new.lan"), lab(210): (identity.FAIL, None)})
    with get_conn() as conn:
        identity.check_names(conn, [lab(209), lab(210)])
        hist = [r[0] for r in conn.execute("SELECT name FROM name_history WHERE host_id=?", (_row(lab(209))["id"],))]
    assert _row(lab(209))["net_hostname"] == "demo-new.lan" and _row(lab(209))["hostname"] == "demo-new.lan" and hist == ["demo-a"]
    b = _row(lab(210))
    assert b["net_hostname"] == "demo-b" and b["net_name_missing_since"] is None


def test_dns_hiccup_changes_nothing(lab, monkeypatch):
    with get_conn() as conn:
        for o in range(211, 217):
            _host(conn, lab(o), name=f"demo-{o}")
        conn.commit()
    _dns(monkeypatch, {lab(o): (identity.NONE, None) for o in range(211, 217)})
    with get_conn() as conn:
        r = identity.check_names(conn, [lab(o) for o in range(211, 217)])
    assert r["hiccup"] and all(_row(lab(o))["net_name_missing_since"] is None for o in range(211, 217))


# ── one device, many rows ──────────────────────────────────────────────────────────────────────
def test_moved_rows_are_found_but_never_merged(client, lab):
    mac = "86:00:00:00:00:49"
    with get_conn() as conn:
        _host(conn, lab(157), name="demo-tab", online=0, mac=mac, seen=_ts(days=17))
        _host(conn, lab(169), name="demo-tab", online=1, mac=mac)
        _host(conn, lab(124), name="demo-tab", online=0, mac=mac, seen=_ts(days=19))
        _host(conn, lab(20), name="demo-fixed", online=0, mac="02:aa:bb:cc:dd:01", seen=_ts(days=3))   # static: never "moved"
        _host(conn, lab(21), name="demo-fixed", online=1, mac="02:aa:bb:cc:dd:01")
        conn.commit()
        mv = identity.moved(conn)
    assert mv.get(lab(157)) == lab(169) and mv.get(lab(124)) == lab(169)
    assert lab(20) not in mv and lab(169) not in mv
    hosts = {h["ip"]: h for h in client.get("/api/hosts").json()}
    assert hosts[lab(157)]["moved_to"] == lab(169) and hosts[lab(169)]["also_seen_at"] == [lab(124), lab(157)]
    assert client.get(f"/api/hosts/{lab(169)}").json()["also_seen_at"] == [lab(124), lab(157)]
    with get_conn() as conn:                   # nothing deleted
        assert conn.execute("SELECT COUNT(*) FROM hosts WHERE ip IN (?,?,?)", (lab(157), lab(169), lab(124))).fetchone()[0] == 3


def test_two_rows_online_together_or_network_gear_are_not_moves(lab):
    with get_conn() as conn:
        _host(conn, lab(130), online=1, mac="02:11:11:11:11:11")
        _host(conn, lab(131), online=1, mac="02:11:11:11:11:11")         # a clone / proxy
        _host(conn, lab(140), online=0, mac="02:22:22:22:22:22", seen=_ts(days=2), dtype="router")
        _host(conn, lab(141), online=1, mac="02:22:22:22:22:22")
        conn.commit()
        mv = identity.moved(conn)
    assert not ({lab(130), lab(131), lab(140), lab(141)} & set(mv))


def test_home_leaves_out_old_addresses(lab):
    mac = "86:aa:bb:cc:dd:ee"
    with get_conn() as conn:
        _host(conn, lab(150), name="demo-tab2", online=0, mac=mac, seen=_ts(days=40))
        h = _host(conn, lab(151), name="demo-tab2", online=1, mac=mac)
        conn.execute("UPDATE hosts SET first_seen=?, device_type='server' WHERE id=?", (_ts(hours=1), h))
        conn.execute("UPDATE hosts SET device_type='server' WHERE ip=?", (lab(150),))
        conn.commit()
        d = overview.build(conn, change_feed)
    ips = {a.get("ip") for a in d["attention"] + d["quiet"]} | {n["ip"] for n in d["new"]}
    assert lab(150) not in ips and lab(151) not in {n["ip"] for n in d["new"]}


# ── "new device" = never seen before ───────────────────────────────────────────────────────────
def test_seen_before_by_mac_or_name(lab):
    with get_conn() as conn:
        _host(conn, lab(160), name="demo-tab3.lan.example", online=0, mac="86:01:02:03:04:05")
        conn.commit()
        assert identity.seen_before(conn, lab(161), "86:01:02:03:04:05", None)
        assert identity.seen_before(conn, lab(161), None, "demo-tab3.lan.example")
        assert identity.seen_before(conn, lab(161), None, "demo-tab3")           # short form matches
        assert not identity.seen_before(conn, lab(161), "86:99:99:99:99:99", "someone-else")


def test_no_new_device_event_for_a_known_device(client, lab):
    with get_conn() as conn:
        _host(conn, lab(170), name="demo-phone", online=0, mac="86:0a:0b:0c:0d:0e")
        conn.commit()
        changes.record_meta(conn, lab(171), False, None, "86:0a:0b:0c:0d:0e", None, None)
        changes.record_meta(conn, lab(172), False, None, None, None, "demo-phone")
        changes.record_meta(conn, lab(173), False, None, "86:ff:ff:ff:ff:ff", None, "stranger")
        conn.commit()
        new = {r[0] for r in conn.execute("SELECT ip FROM change_events WHERE type='host_new' AND ip LIKE ?", (NET + "%",))}
    assert new == {lab(173)}


# ── each network's choice for new-device alerts ────────────────────────────────────────────────
def test_per_network_new_device_choice(client, lab, monkeypatch):
    monkeypatch.setattr(changes, "get_change_alerts_config", lambda: {"enabled": True, "scope": "static", "host_new": True})
    with get_conn() as conn:
        sid = conn.execute("SELECT id FROM subnets WHERE cidr=?", (NET + "0/24",)).fetchone()[0]
        nets = lambda: [dict(s) for s in conn.execute("SELECT cidr, dhcp_start, dhcp_end, new_host_alert FROM subnets")]
        ev = lambda o: {"type": "host_new", "ip": lab(o)}
        assert not changes.is_alert_worthy(conn, ev(150), nets())        # general "static": a DHCP address doesn't alert
        for choice, dyn, sta in [("dynamic", True, False), ("all", True, True), ("never", False, False), ("", False, True)]:
            assert client.put(f"/api/subnets/{sid}", json={"new_host_alert": choice}).status_code == 200
            assert changes.is_alert_worthy(conn, ev(150), nets()) is dyn, choice
            assert changes.is_alert_worthy(conn, ev(20), nets()) is sta, choice
        # offline alerts still follow the general setting, whatever the network says
        client.put(f"/api/subnets/{sid}", json={"new_host_alert": "all"})
        assert not changes.is_alert_worthy(conn, {"type": "host_offline", "ip": lab(150)}, nets())
    assert client.put(f"/api/subnets/{sid}", json={"new_host_alert": "sometimes"}).status_code == 422


def test_every_new_device_covers_a_network_without_dhcp_range(client, monkeypatch):
    monkeypatch.setattr(changes, "get_change_alerts_config", lambda: {"enabled": True, "scope": "all", "host_new": True})
    with get_conn() as conn:
        sid = conn.execute("INSERT INTO subnets (name, cidr, new_host_alert) VALUES ('Demo routed', '10.216.90.0/24', 'all')").lastrowid
        conn.commit()
        nets = [dict(s) for s in conn.execute("SELECT cidr, dhcp_start, dhcp_end, new_host_alert FROM subnets")]
        try:
            assert changes.is_alert_worthy(conn, {"type": "host_new", "ip": "10.216.90.5"}, nets)        # "unknown" address
            assert not changes.is_alert_worthy(conn, {"type": "host_offline", "ip": "10.216.90.5"}, nets)  # others: unknown never alerts
        finally:
            conn.execute("DELETE FROM subnets WHERE id=?", (sid,))
            conn.commit()


def test_smallest_network_wins():
    subs = [{"cidr": "10.0.0.0/16", "dhcp_start": "10.0.10.100", "dhcp_end": "10.0.10.199"},
            {"cidr": "10.0.10.0/24", "dhcp_start": None, "dhcp_end": None, "new_host_alert": "never"}]
    assert identity.subnet_for("10.0.10.150", subs)["cidr"] == "10.0.10.0/24"
    assert changes.classify_host("10.0.10.150", subs, None) == "unknown"          # the /24 has no range (was: the /16's)
    assert identity.subnet_for("10.0.20.5", subs)["cidr"] == "10.0.0.0/16"


# ── v0.45.1: rows last seen before v0.34.0 have only hosts.mac (no host_macs list) ─────────────
def _old_row(conn, ip, mac, days, name="demo-tab4"):
    """A row Boltarr last saw before it kept every MAC: only the MAC field is filled."""
    return conn.execute("INSERT INTO hosts (ip, hostname, net_hostname, online, mac, last_seen, first_seen, device_type) "
                        "VALUES (?,?,?,0,?,?,?, 'tablet')", (ip, name, name, mac, _ts(days=days), _ts(days=days + 60))).lastrowid


def test_old_rows_with_only_the_mac_field_are_moved(client, lab):
    mac = "86:00:00:00:00:51"
    with get_conn() as conn:
        _old_row(conn, lab(180), mac.upper(), 18)
        _old_row(conn, lab(181), mac.upper(), 20)
        h = _host(conn, lab(182), name="demo-tab4", online=1, mac=mac)
        conn.execute("UPDATE hosts SET mac=? WHERE id=?", (mac.upper(), h))
        conn.commit()
        mv = identity.moved(conn)
    assert mv.get(lab(180)) == lab(182) and mv.get(lab(181)) == lab(182)
    assert client.get(f"/api/hosts/{lab(182)}").json()["also_seen_at"] == [lab(180), lab(181)]
    visible = {h["ip"] for h in client.get("/api/hosts").json() if not h["moved_to"]}
    assert lab(180) not in visible and lab(181) not in visible


def test_old_rows_stay_moved_however_long_the_device_is_away(lab):
    mac = "86:00:00:00:00:52"
    with get_conn() as conn:
        _old_row(conn, lab(183), mac.upper(), 200)
        _host(conn, lab(184), name="demo-tab5", online=0, mac=mac, seen=_ts(days=90))   # the device itself away 3 months
        conn.commit()
        assert identity.moved(conn).get(lab(183)) == lab(184)


def test_a_mac_only_in_the_old_field_is_not_new(client, lab):
    with get_conn() as conn:
        _old_row(conn, lab(185), "86:00:00:00:00:53", 40)
        conn.commit()
        changes.record_meta(conn, lab(186), False, None, "86:00:00:00:00:53", None, None)
        conn.commit()
        assert not conn.execute("SELECT 1 FROM change_events WHERE type='host_new' AND ip=?", (lab(186),)).fetchone()



# ── v0.45.2: an address's MAC history holds every device that ever had it (live case 2026-12-22) ──
def test_address_passed_to_another_device_is_not_a_move(client, lab):
    """.157 was the tablet's, later the phone got it (its history keeps the tablet's MAC); the tablet
    is now at .169. Only .157 moved; the phone's row is not touched, and it doesn't list the tablet's
    MAC as its own."""
    tab, phone = "86:00:00:00:00:61", "3E:00:00:00:00:62"
    with get_conn() as conn:
        _host(conn, lab(157), name="demo-tab6", online=0, mac=tab, seen=_ts(days=18))
        p = _host(conn, lab(162), name="demo-flip", online=1, mac=phone)
        conn.execute("INSERT INTO host_macs (host_id, mac, first_seen, last_seen) VALUES (?,?,?,?)",
                     (p, tab, _ts(days=40), _ts(days=30)))               # the tablet had .162 a month ago
        _host(conn, lab(169), name="demo-tab6", online=1, mac=tab)
        conn.commit()
        mv = identity.moved(conn)
    assert mv.get(lab(157)) == lab(169)
    assert lab(162) not in mv and lab(169) not in mv
    hosts = {h["ip"]: h for h in client.get("/api/hosts").json()}
    assert not hosts[lab(162)]["moved_to"]
    assert tab not in [m["mac"] for m in hosts[lab(162)]["other_macs"]]      # not "Also answers as"


def test_a_second_card_seen_the_same_day_is_still_shown(client, lab):
    with get_conn() as conn:
        h = _host(conn, lab(163), name="demo-two-cards", online=1, mac="02:00:00:00:00:63")
        conn.execute("INSERT INTO host_macs (host_id, mac, first_seen, last_seen) VALUES (?,?,?,?)",
                     (h, "3C:00:00:00:00:63", _ts(days=5), _ts(hours=3)))
        conn.commit()
    hosts = {x["ip"]: x for x in client.get("/api/hosts").json()}
    assert "3C:00:00:00:00:63" in [m["mac"] for m in hosts[lab(163)]["other_macs"]]
