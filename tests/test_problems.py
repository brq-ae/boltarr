"""Bundle 2 (S-30 + S-10): Problems — what Boltarr tried to do for you and couldn't — and
service up/down in Changes. Decided with the owner 2026-12-13 (plan Bundle2-debate)."""
import re
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from backend import config, notify, problems
from backend.database import get_conn
from backend.main import app

H = {"X-Boltarr": "1"}


@pytest.fixture
def clean(client, monkeypatch):
    monkeypatch.setattr(problems, "_WRITE_EVERY", 0)          # count every repeat at once in tests
    with get_conn() as conn:
        conn.execute("DELETE FROM problems")
        conn.commit()
    problems.invalidate()
    yield
    with get_conn() as conn:
        conn.execute("DELETE FROM problems")
        conn.commit()
    problems.invalidate()


def _items(client):
    return client.get("/api/problems").json()["items"]


def test_scrub_keeps_secrets_out(clean):
    cfg = config.get_config()
    keep = cfg["notifications"].get("token")
    cfg["notifications"]["token"] = "tk_demo_secret_123"
    config.save_config(cfg)
    try:
        s = problems.scrub("failed tk_demo_secret_123 bot123456:ABCdef_ghi Bearer abc.def.ghi "
                           "http://alice:pw123@10.0.0.5/x ?token=zzz&key=yyy blt_abcdefghijklmnop")
        for bad in ("tk_demo_secret_123", "ABCdef_ghi", "abc.def.ghi", "pw123", "zzz", "yyy", "abcdefghijklmnop"):
            assert bad not in s, bad
    finally:
        cfg = config.get_config(); cfg["notifications"]["token"] = keep; config.save_config(cfg)


def test_repeats_count_and_recovery_closes(client, clean):
    for _ in range(3):
        problems.note("liveness", "sweep", "Online check of 10.30.0.0/24 failed", "nmap: boom", key="liveness:sweep:10.30.0.0/24")
    it = _items(client)
    assert len(it) == 1 and it[0]["count"] == 3 and it[0]["open"] is True
    s = client.get("/api/problems/summary").json()
    assert s["open"] == 1 and s["alerts_broken"] is False
    assert it[0]["retried"] is True and it[0]["go"] == {"place": "subnets"}      # subnet not in Boltarr
    assert problems.resolve("liveness", key="liveness:sweep:10.30.0.0/24") == 1
    it = _items(client)
    assert it[0]["open"] is False and it[0]["resolved_at"] and it[0]["closed_how"] == "fixed"
    assert client.get("/api/problems/summary").json()["open"] == 0
    assert problems.resolve("liveness", key="liveness:sweep:10.30.0.0/24") == 0    # nothing open: cheap no-op


def test_alerts_not_sent_shows_and_clears(client, clean, monkeypatch):
    monkeypatch.setattr(notify, "_ntfy_on", lambda cfg: True)
    monkeypatch.setattr(notify, "telegram_on", lambda cfg=None: False)
    notify._note(False, "connection refused", "ntfy")
    s = client.get("/api/problems/summary").json()
    assert s["alerts_broken"] is True and s["open"] == 1
    assert s["alerts"] == {"failing": ["ntfy"], "working": [], "all_down": True, "go": "alerts.ntfy"}
    p = _items(client)[0]
    assert p["title"] == "ntfy alerts aren't being sent" and p["big"] is True and p["go"] == {"place": "alerts.ntfy"}
    assert client.post(f"/api/problems/{p['id']}/dismiss").status_code == 404     # can't be hidden
    notify._note(True, "", "ntfy")
    s = client.get("/api/problems/summary").json()
    assert s["open"] == 0 and s["alerts_broken"] is False


def test_banner_is_amber_when_another_channel_works(client, clean, monkeypatch):
    monkeypatch.setattr(notify, "_ntfy_on", lambda cfg: True)
    monkeypatch.setattr(notify, "telegram_on", lambda cfg=None: True)
    notify._note(False, "connection refused", "telegram")
    a = client.get("/api/problems/summary").json()["alerts"]
    assert a == {"failing": ["Telegram"], "working": ["ntfy"], "all_down": False, "go": "alerts.telegram"}


def test_test_button_never_touches_the_record(client, clean, monkeypatch):
    monkeypatch.setattr(notify, "_post_ntfy", lambda *a, **k: (False, "wrong server"))
    ok, _ = notify.send_with({"server": "http://10.33.0.1", "topic": "demo"}, "t", "m")
    assert ok is False and _items(client) == []
    notify._note(False, "real outage", "ntfy")
    monkeypatch.setattr(notify, "_post_ntfy", lambda *a, **k: (True, ""))
    notify.send_with({"server": "http://10.33.0.1", "topic": "demo"}, "t", "m")
    assert _items(client)[0]["open"] is True                       # a good test doesn't hide a real outage


def test_switched_off_channel_and_deleted_subnet_close_as_gone(client, clean, monkeypatch):
    monkeypatch.setattr(notify, "_ntfy_on", lambda cfg: False)
    problems.note("alerts", "ntfy", "ntfy alerts aren't being sent", "x", big=True)
    problems.note("liveness", "sweep", "Online check of 10.34.0.0/24 failed", key="liveness:sweep:10.34.0.0/24")
    problems.tick()
    it = _items(client)
    assert all(not p["open"] and p["closed_how"] == "gone" for p in it) and len(it) == 2


def test_held_counts_are_kept_when_it_closes(client, clean, monkeypatch):
    monkeypatch.setattr(problems, "_WRITE_EVERY", 3600)            # the real throttle: repeats held back
    for _ in range(4):
        problems.note("monitor", "round", "Monitoring checks couldn't run", "boom")
    assert _items(client)[0]["count"] == 1
    problems.resolve("monitor", "round")
    assert _items(client)[0]["count"] == 4


def test_one_offs_close_after_a_day_and_dismiss(client, clean):
    problems.note("ai", "ai", "The AI chat didn't answer", "timeout")
    problems.note("statuspage", "push", "The public status page isn't being updated", "refused")
    with get_conn() as conn:
        conn.execute("UPDATE problems SET last_seen=? WHERE kind='ai'",
                     ((__import__("datetime").datetime.now(__import__("datetime").timezone.utc)
                       - __import__("datetime").timedelta(hours=25)).isoformat(timespec="seconds"),))
        conn.commit()
    problems.invalidate()
    assert _items(client)[1]["open"] is True if len(_items(client)) > 1 else True   # reading never closes anything
    problems.tick()
    it = {p["title"]: p for p in _items(client)}
    assert it["The AI chat didn't answer"]["open"] is False and it["The AI chat didn't answer"]["closed_how"] == "quiet"
    assert it["The public status page isn't being updated"]["open"] is True       # can recover: stays open
    pid = it["The public status page isn't being updated"]["id"]
    assert client.post(f"/api/problems/{pid}/dismiss").status_code == 200
    assert client.get("/api/problems/summary").json()["open"] == 0
    assert pid not in [p["id"] for p in _items(client)]                           # hidden: off the list
    assert client.post(f"/api/problems/{pid}/undismiss").status_code == 200       # Undo
    assert client.get("/api/problems/summary").json()["open"] == 1


def test_browser_reports_are_capped_scrubbed_and_rate_limited(client, clean):
    body = {"title": "A part of the page failed", "detail": "x" * 5000 + " Bearer abcdefghij",
            "where": "hosts", "context": [f"12:00:0{i} Saved" for i in range(15)]}
    assert client.post("/api/problems", json=body).status_code == 201
    p = _items(client)[0]
    assert len(p["detail"]) <= 500 and "abcdefghij" not in p["detail"]
    assert len(p["context"]) == 10
    assert p["go"] == {"place": "page", "page": "hosts"}
    assert client.get("/api/problems/summary").json()["open"] == 0                # listed, but not counted
    client.post("/api/problems", json={"title": "odd", "where": "javascript:alert(1)"})
    assert next(x for x in _items(client) if x["title"] == "odd")["go"] is None   # only known page names
    codes = [client.post("/api/problems", json={"title": f"t{i}"}).status_code for i in range(25)]
    assert 429 in codes


def test_report_hides_addresses_unless_asked(client, clean):
    with get_conn() as conn:
        conn.execute("INSERT INTO hosts (ip, hostname) VALUES ('10.31.0.5', 'demo-nas-31')")
        conn.commit()
    try:
        problems.note("scan", "scan", "Scan failed — demo-nas-31", "10.31.0.5 aa:bb:cc:dd:ee:31 timed out",
                      key="scan:demo31")
        pid = _items(client)[0]["id"]
        r = client.get(f"/api/problems/report?ids={pid}&browser=DemoBrowser").json()
        t = r["text"]
        assert "Boltarr" in t and "DemoBrowser" in t
        for real in ("10.31.0.5", "aa:bb:cc:dd:ee:31", "demo-nas-31"):
            assert real not in t and real not in r["title"], real
        assert "IP-1" in t and "MAC-1" in t and "host-1" in t
        t2 = client.get(f"/api/problems/report?ids={pid}&real=true").json()["text"]
        assert "10.31.0.5" in t2 and "demo-nas-31" in t2
    finally:
        with get_conn() as conn:
            conn.execute("DELETE FROM hosts WHERE ip='10.31.0.5'")
            conn.commit()


def test_prune_keeps_open_and_drops_old_closed(client, clean):
    problems.note("app", "app", "old closed one")
    problems.note("app", "app", "still open one", key="app:open")
    problems.resolve("app", key="app:app:old closed one")
    with get_conn() as conn:
        conn.execute("UPDATE problems SET last_seen='2000-01-01T00:00:00+00:00'")
        conn.commit()
    problems.prune()
    titles = [p["title"] for p in _items(client)]
    assert "still open one" in titles and "old closed one" not in titles


def test_service_up_down_shows_in_changes_and_clear_hides_it(client, clean):
    with get_conn() as conn:
        conn.execute("INSERT INTO hosts (ip, hostname) VALUES ('10.32.0.5', 'demo-svc-32')")
        hid = conn.execute("SELECT id FROM hosts WHERE ip='10.32.0.5'").fetchone()[0]
        conn.execute("INSERT INTO services (host_id, name, port) VALUES (?, 'Demo Plex 32', 32400)", (hid,))
        sid = conn.execute("SELECT id FROM services WHERE name='Demo Plex 32'").fetchone()[0]
        from datetime import datetime, timedelta, timezone
        from backend.monitor import _iso
        t0 = datetime.now(timezone.utc) - timedelta(hours=1)
        for mins, st in ((-5, "up"), (0, "down"), (2, "unknown"), (3, "down"), (6, "up"), (7, "up"), (10, "down")):
            conn.execute("INSERT INTO monitor_events (service_id, status, ts) VALUES (?, ?, ?)",
                         (sid, st, _iso(t0 + timedelta(minutes=mins))))   # first row, unknown, repeats: not changes
        conn.commit()
    try:
        ev = [e for e in client.get("/api/change-events").json() if e["ip"] == "10.32.0.5"]
        # polish bundle: the down + back-up pair is ONE row ("was down 6m"); the newest down is still going
        assert [e["type"] for e in ev] == ["service_down", "service_outage"] and ev[1]["new_value"] == "Demo Plex 32"
        assert ev[1]["seconds"] == 360 and ev[0].get("ongoing") is True and "service_id" not in ev[0]
        assert [e["type"] for e in client.get("/api/change-events?ip=10.32.0.5").json()][:2] == ["service_down", "service_outage"]
        assert [e["type"] for e in client.get("/api/change-events?kind=services").json() if e["ip"] == "10.32.0.5"] == ["service_down", "service_outage"]
        assert not [e for e in client.get("/api/change-events?kind=devices").json() if e["type"].startswith("service_")]
        assert client.delete("/api/change-events").status_code == 200
        assert not [e for e in client.get("/api/change-events").json() if e["ip"] == "10.32.0.5"]
    finally:
        with get_conn() as conn:
            conn.execute("DELETE FROM services WHERE name='Demo Plex 32'")
            conn.execute("DELETE FROM hosts WHERE ip='10.32.0.5'")
            conn.execute("DELETE FROM app_meta WHERE k='changes_cleared_at'")
            conn.commit()


def test_no_failure_is_only_printed_to_the_docker_log():
    """Every '[area] …' failure line goes through problems.note() (which also prints)."""
    allowed = {("main.py", "[analyze]"), ("main.py", "[chat]"), ("problems.py", "[{source}]"), ("problems.py", "[problems]")}
    found = []
    for f in (Path(__file__).resolve().parent.parent / "backend").glob("*.py"):
        for line in f.read_text().splitlines():
            m = re.search(r'print\(f"(\[[^\]]+\])', line)
            if m and (f.name, m.group(1)) not in allowed:
                found.append(f"{f.name}: {line.strip()[:80]}")
    assert not found, found


def test_a_scan_that_runs_again_closes_its_failure(client, clean):
    from backend import scanner
    problems.note("scan", "scan", "Scan failed — demo", "x", key="scan:sched99")
    with get_conn() as conn:
        conn.execute("INSERT INTO scan_runs (id, status, schedule_id) VALUES (99001, 'running', 99)")
        conn.commit()
    try:
        scanner._scan_problem(99001, "10.35.0.0/24", "completed", None, 2)    # ran, some devices didn't answer
        it = {p["title"]: p for p in _items(client)}
        assert it["Scan failed — demo"]["open"] is False
        partial = next(p for t, p in it.items() if t.startswith("Scan finished with problems"))
        assert partial["go"] == {"place": "scanrun", "id": 99001}       # the run's card in the Scan log, not the schedule
    finally:
        with get_conn() as conn:
            conn.execute("DELETE FROM scan_runs WHERE id=99001")
            conn.commit()


def test_every_problem_kind_can_close():
    """Every note() kind either closes when it works again (resolve) or is a one-off."""
    src = "\n".join(f.read_text() for f in (Path(__file__).resolve().parent.parent / "backend").glob("*.py"))
    kinds = set(re.findall(r'(?:problems|_p)\.note\("(\w+)", "(\w+)"', src))
    resolved = set(re.findall(r'(?:problems|_p)\.resolve\("(\w+)"(?:, "(\w+)")?', src))
    for source, kind in kinds:
        ok = kind in problems.ONE_OFF or (source, kind) in resolved or (source, "") in resolved
        assert ok, f"{source}:{kind} never closes"


def test_report_hides_every_address_form():
    """Polish bundle: short IPv6 (::), zones, IPv4-in-IPv6 and Cisco-style MACs were
    left in copied reports; clock times, versions and code stay as they are."""
    from backend.main import _placeholders
    t = _placeholders("fe80::1c2b:3aff:fe4d:5e6f%eth0 · [2001:db8::5]:443 · ::ffff:10.0.0.9 · ::1. · 10.1.2.3 · "
                      "00-11-22-33-44-55 · 0011.2233.4455 · 2001:db8::5 · at 14:02:33 · v1.2.3 · std::string", [])
    for real in ("fe80", "2001:db8", "ffff", "10.0.0.9", "::1", "10.1.2.3", "00-11", "0011.2233"):
        assert real not in t, real
    assert t.count("IP-2") == 2                      # the same address keeps its stand-in
    assert "14:02:33" in t and "v1.2.3" in t and "std::string" in t
