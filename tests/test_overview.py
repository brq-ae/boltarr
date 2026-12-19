"""S-01 Home: one read-only request whose numbers match the real pages; the internet check;
device outages paired in Changes; the status page reply cap."""
import json
from datetime import datetime, timedelta, timezone

import pytest

from backend import internet, overview
from backend.database import get_conn
from backend.main import change_feed

UTC = timezone.utc


def _ts(minutes_ago=0, days_ago=0):
    return (datetime.now(UTC) - timedelta(minutes=minutes_ago, days=days_ago)).strftime("%Y-%m-%d %H:%M:%S")


@pytest.fixture
def net(client):
    """A demo network: one subnet with a DHCP pool, fixed-address and pool devices, two services."""
    with get_conn() as conn:
        sid = conn.execute("INSERT INTO subnets (name, cidr, dhcp_start, dhcp_end) VALUES ('Demo home', '10.213.61.0/24', "
                           "'10.213.61.100', '10.213.61.199')").lastrowid
        rows = [  # ip, hostname, hostname_set, online, last_seen, first_seen, mac, no_offline_alert
            ("10.213.61.10", "demo-nas", 1, 1, _ts(), _ts(days_ago=90), "00:11:22:33:44:01", 0),
            ("10.213.61.11", "demo-printer", 1, 0, _ts(days_ago=40), _ts(days_ago=90), "00:11:22:33:44:02", 0),   # quiet
            ("10.213.61.12", "demo-tv", 1, 0, _ts(minutes_ago=90), _ts(days_ago=90), "00:11:22:33:44:03", 0),     # offline now
            ("10.213.61.13", "demo-old", 1, 0, _ts(days_ago=45), _ts(days_ago=90), "00:11:22:33:44:04", 1),       # don't tell me
            ("10.213.61.150", "demo-phone", 0, 0, _ts(days_ago=50), _ts(days_ago=90), "00:11:22:33:44:05", 0),    # pool: not expected
            ("10.213.61.151", None, 0, 1, _ts(), _ts(minutes_ago=30), "02:aa:bb:cc:dd:06", 0),                    # new, private MAC
            ("10.213.61.14", "demo-named-new", 1, 1, _ts(), _ts(minutes_ago=20), "00:11:22:33:44:07", 0),         # named: not "new"
        ]
        ids = {}
        for ip, hn, hs, on, ls, fs, mac, quiet in rows:
            ids[ip] = conn.execute("INSERT INTO hosts (ip, hostname, hostname_set, online, last_seen, first_seen, mac, vendor, "
                                   "no_offline_alert) VALUES (?,?,?,?,?,?,?, 'DemoMaker', ?)",
                                   (ip, hn, hs, on, ls, fs, mac, quiet)).lastrowid
        up = conn.execute("INSERT INTO services (host_id, name, monitored, monitor_status) VALUES (?, 'Demo web', 1, 'up')",
                          (ids["10.213.61.10"],)).lastrowid
        down = conn.execute("INSERT INTO services (host_id, name, monitored, monitor_status, monitor_fail_since) "
                            "VALUES (?, 'Demo plex', 1, 'down', ?)", (ids["10.213.61.10"], _ts(minutes_ago=12))).lastrowid
        conn.commit()
    yield {"subnet": sid, "ids": ids, "up": up, "down": down}
    with get_conn() as conn:
        conn.execute("DELETE FROM services WHERE id IN (?, ?)", (up, down))
        conn.execute("DELETE FROM hosts WHERE ip LIKE '10.213.61.%'")
        conn.execute("DELETE FROM subnets WHERE id=?", (sid,))
        conn.execute("DELETE FROM change_events WHERE ip LIKE '10.213.61.%' OR type LIKE 'internet_%'")
        conn.commit()


def test_overview_numbers_match_the_real_pages(client, net, monkeypatch):
    monkeypatch.setattr(overview, "ROWS", 1000)          # other tests leave devices behind: compare whole lists
    monkeypatch.setattr(overview, "ip_limits", lambda: (30, 60))   # the stale rule this test's dates assume (Home + IP History share it)
    d = client.get("/api/overview").json()
    hosts = client.get("/api/hosts").json()
    assert d["counts"]["devices"] == len(hosts)
    assert d["counts"]["home"] == sum(1 for h in hosts if h.get("online") == 1)
    att = {(a["kind"], a["name"]) for a in d["attention"]}
    assert ("service", "Demo plex") in att and ("device", "demo-tv") in att          # down now / offline now
    assert all(a["name"] != "demo-phone" for a in d["attention"])                    # a pool address isn't expected home
    quiet = [q["name"] for q in d["quiet"]]
    assert "demo-printer" in quiet and "demo-old" not in quiet                       # "don't tell me when it's away" wins
    # the quiet list follows IP History's own stale rule for the same devices
    iph = client.get(f"/api/subnets/{net['subnet']}/ip-history").json()
    stale_fixed = {r["hostname"] for r in iph["ips"] if r["status"] in ("stale", "gone")}
    assert {q for q in quiet if q.startswith("demo-")} == stale_fixed - {"demo-old"}
    new = {n["ip"]: n for n in d["new"]}
    assert "10.213.61.151" in new and new["10.213.61.151"]["private_mac"] and "10.213.61.14" not in new
    assert d["headline"] == "down"


def test_overview_is_read_only_and_small(client, net):
    seen = []
    with get_conn() as conn:
        conn.set_trace_callback(seen.append)
        body = overview.build(conn, change_feed)
        conn.set_trace_callback(None)
    assert not [q for q in seen if q.lstrip().upper().startswith(("INSERT", "UPDATE", "DELETE", "REPLACE"))]
    assert len(seen) <= 12, seen                                     # a fixed number of queries, never one per item
    assert len(json.dumps(body, default=str)) < 8192
    assert all(len(body[k]) <= overview.ROWS for k in ("attention", "quiet", "new", "changes"))


def test_overview_304_when_nothing_changed(client, net):
    r = client.get("/api/overview")
    assert r.status_code == 200 and r.headers.get("etag")
    assert client.get("/api/overview", headers={"If-None-Match": r.headers["etag"]}).status_code == 304


def test_device_offline_and_back_is_one_row(client, net):
    with get_conn() as conn:
        conn.execute("INSERT INTO change_events (ts, ip, type) VALUES (?, '10.213.61.10', 'host_offline')", (_ts(minutes_ago=30),))
        conn.execute("INSERT INTO change_events (ts, ip, type) VALUES (?, '10.213.61.10', 'host_online')", (_ts(minutes_ago=26),))
        conn.execute("INSERT INTO change_events (ts, ip, type) VALUES (?, '10.213.61.12', 'host_offline')", (_ts(minutes_ago=10),))
        conn.commit()
    ev = [e for e in client.get("/api/change-events").json() if e["ip"] in ("10.213.61.10", "10.213.61.12")]
    out = next(e for e in ev if e["ip"] == "10.213.61.10")
    assert out["type"] == "host_outage" and out["seconds"] == 240
    assert next(e for e in ev if e["ip"] == "10.213.61.12")["ongoing"] is True


# ── Internet check ────────────────────────────────────────────────────────────

def test_internet_addresses_are_public_ips_only():
    assert internet.parse_targets("1.1.1.1, 9.9.9.9") == ["1.1.1.1", "9.9.9.9"]
    for bad, word in (("192.168.1.1", "private"), ("10.0.0.1", "private"), ("google.com", "isn't an IP"),
                      ("1.1.1.1, 8.8.8.8, 9.9.9.9, 1.0.0.1", "up to 3"), ("", "at least one")):
        with pytest.raises(ValueError) as e:
            internet.parse_targets(bad)
        assert word in str(e.value) or "home or private" in str(e.value), (bad, str(e.value))


def test_internet_settings_off_by_default_and_checked(client):
    s = client.get("/api/settings").json()["internet_check"]
    assert s["enabled"] is False and s["interval_minutes"] == 1
    assert client.put("/api/settings/all", json={"internet_check": {"targets": "192.168.1.1"}}).status_code == 422
    assert client.put("/api/settings/all", json={"internet_check": {"interval_minutes": 7}}).status_code == 422
    assert client.get("/api/overview").json()["internet"]["state"] == "off"


def test_internet_down_only_after_three_failed_rounds(client):
    internet.reset()
    assert internet.check_once(["1.1.1.1"], probe=lambda ip: True) == "ok"
    fail = lambda ip: False
    assert internet.check_once(["1.1.1.1", "9.9.9.9"], probe=fail) == "ok"
    assert internet.check_once(["1.1.1.1", "9.9.9.9"], probe=fail) == "ok"
    assert internet.check_once(["1.1.1.1", "9.9.9.9"], probe=fail) == "down"
    assert internet.check_once(["1.1.1.1", "9.9.9.9"], probe=lambda ip: ip == "9.9.9.9") == "ok"   # one answer is enough
    try:
        types = [e["type"] for e in change_feed(limit=20) if e["type"].startswith("internet")]
        assert types[0] == "internet_outage"                       # down + back = one row in Activity
    finally:
        with get_conn() as conn:
            conn.execute("DELETE FROM change_events WHERE type LIKE 'internet_%'")
            conn.commit()
        internet.reset()


# ── Status page reply cap (security fix found in the S-01 debate) ─────────────

def test_a_huge_status_page_reply_is_ignored(client, monkeypatch):
    import contextlib
    import httpx
    from backend import monitor
    synced = []

    class _Big:
        def __init__(self, *a, **k): pass
        def __enter__(self): return self
        def __exit__(self, *a): return False
        def stream(self, method, url, json=None, headers=None):
            big = b'{"format": 2, "have": {}, "pad": "' + b"x" * (200 * 1024) + b'"}'
            return contextlib.nullcontext(httpx.Response(200, content=big, request=httpx.Request("POST", url)))
    monkeypatch.setattr(monitor.httpx, "Client", _Big)
    monkeypatch.setattr(monitor, "_sync_assets", lambda c, url, h, look, reply: synced.append(reply))
    ok, err = monitor.push_status({"enabled": True, "url": "http://status.demo", "token": "demo-token-1"})
    assert ok, err
    assert synced == [{}]                                           # read no further than 64 KB, used nothing


def test_every_settings_section_survives_a_reload(client):
    """v0.41.1: a new section (internet_check) was saved but dropped when the file was read back."""
    from backend import config
    assert set(config._load_config()) >= set(config._DEFAULTS)
    try:
        r = client.put("/api/settings/all", json={"internet_check": {"enabled": True, "interval_minutes": 5}})
        assert r.status_code == 200 and r.json()["internet_check"]["enabled"] is True
        config.invalidate_config_cache()                                   # as after a restart: read the file again
        got = client.get("/api/settings").json()["internet_check"]
        assert got["enabled"] is True and got["interval_minutes"] == 5
        assert client.get("/api/overview").json()["setup"]["internet"] is True   # Home's checklist step is done
    finally:
        client.put("/api/settings/all", json={"internet_check": {"enabled": False, "interval_minutes": 1}})
        internet.reset()


# ── Types debate: the device type decides what Home calls a problem ───────────

def test_type_decides_needs_attention(client, net):
    """A PC or phone going offline is daily life (never listed); a NAS is listed; an untyped
    device counts only on a fixed address; the one list is the same in the browser."""
    import re
    from pathlib import Path
    from backend import device_types
    with get_conn() as conn:
        ids = net["ids"]
        conn.execute("UPDATE hosts SET device_type='pc' WHERE ip='10.213.61.12'")          # offline PC
        conn.execute("UPDATE hosts SET device_type='printer' WHERE ip='10.213.61.11'")     # quiet printer
        n = conn.execute("INSERT INTO hosts (ip, hostname, hostname_set, online, last_seen, device_type) VALUES "
                         "('10.213.61.20', 'demo-nas2', 1, 0, ?, 'nas')", (_ts(minutes_ago=50),)).lastrowid
        u = conn.execute("INSERT INTO hosts (ip, hostname, hostname_set, online, last_seen, device_type) VALUES "
                         "('10.213.61.21', 'demo-untyped', 1, 0, ?, 'unknown')", (_ts(minutes_ago=50),)).lastrowid
        p = conn.execute("INSERT INTO hosts (ip, hostname, hostname_set, online, last_seen, device_type) VALUES "
                         "('10.213.61.160', 'demo-pool-untyped', 1, 0, ?, NULL)", (_ts(minutes_ago=50),)).lastrowid
        conn.commit()
    d = client.get("/api/overview").json()
    names = {a["name"] for a in d["attention"]} | {q["name"] for q in d["quiet"]}
    assert "demo-tv" not in names and "demo-printer" not in names        # comes and goes
    assert "demo-nas2" in names and "demo-untyped" in names              # always on / untyped on a fixed address
    assert "demo-pool-untyped" not in names                              # untyped on a changing address
    assert d["untyped"] >= 2 and d["untyped_fixed"] >= 1
    # one list: the browser's copy matches the server's
    js = (Path(__file__).resolve().parent.parent / "frontend/js/app/core.js").read_text()
    block = js[js.index("const DEVICE_TYPE_INFO"):js.index("const DEVICE_TYPES =")]
    browser = re.findall(r'\["([a-z-]+)", "([^"]+)", "(always|comes)"\]', block)
    assert browser == list(device_types.TYPES)
