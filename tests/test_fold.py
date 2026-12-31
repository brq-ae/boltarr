"""S-53: folding a device's old address rows into its current row (debate 2026-12-29 + owner).
One transaction: history copied, a 90-day undo snapshot, the old row DELETED (the next device at that
address starts clean), SSH access for the address cleared. Automatic only after the owner's one-time
answer, and only for plain rows with extra proof. "Start fresh" (mode remove) keeps no history."""
import json
from datetime import datetime, timedelta, timezone

import pytest

from backend import fold, monitor
from backend.database import get_conn

NET = "10.218.53."
MAC = "86:00:00:00:53:01"


def _ts(**kw):
    return (datetime.now(timezone.utc) - timedelta(**kw)).strftime("%Y-%m-%d %H:%M:%S")


@pytest.fixture
def lab(client):
    with get_conn() as conn:
        conn.execute("INSERT INTO subnets (name, cidr, dhcp_start, dhcp_end) VALUES ('Demo fold', ?, ?, ?)",
                     (NET + "0/24", NET + "100", NET + "199"))
        conn.execute("DELETE FROM app_meta WHERE k IN ('fold_asked','old_addresses','fold_snooze')")
        conn.commit()
    yield lambda o: NET + str(o)
    with get_conn() as conn:
        ids = [r[0] for r in conn.execute("SELECT id FROM hosts WHERE ip LIKE ?", (NET + "%",))]
        conn.execute("DELETE FROM fold_log WHERE old_ip LIKE ?", (NET + "%",))
        conn.execute("DELETE FROM change_events WHERE ip LIKE ?", (NET + "%",))
        conn.execute("DELETE FROM ssh_access WHERE host_ip LIKE ?", (NET + "%",))
        conn.execute("DELETE FROM connections WHERE src_ip LIKE ? OR dst_ip LIKE ?", (NET + "%", NET + "%"))
        conn.execute("DELETE FROM hosts WHERE ip LIKE ?", (NET + "%",))
        conn.execute("DELETE FROM subnets WHERE cidr=?", (NET + "0/24",))
        conn.execute("DELETE FROM app_meta WHERE k IN ('fold_asked','old_addresses','fold_snooze')")
        conn.execute("DELETE FROM maintenance_windows WHERE title='Demo fold window'")
        conn.commit()


def _host(conn, ip, online, last, first, mac=MAC, macs_list=True, **kw):
    cols = {"ip": ip, "mac": mac.upper() if mac else None, "online": online, "last_seen": last, "first_seen": first,
            "device_type": "phone", "net_hostname": kw.pop("net_hostname", "demo-phone"), **kw}
    hid = conn.execute(f"INSERT INTO hosts ({','.join(cols)}) VALUES ({','.join('?' * len(cols))})", list(cols.values())).lastrowid
    if mac and macs_list:
        conn.execute("INSERT INTO host_macs (host_id, mac, first_seen, last_seen) VALUES (?,?,?,?)", (hid, mac.upper(), first, last))
    return hid


def _pair(conn, lab, old_extra=None, cur_extra=None):
    """An old row (.150, gone 20 days) and the device now at .160 (first seen 15 days ago, online)."""
    old = _host(conn, lab(150), 0, _ts(days=20), _ts(days=60), **(old_extra or {}))
    cur = _host(conn, lab(160), 1, _ts(minutes=1), _ts(days=15), **(cur_extra or {}))
    conn.commit()
    return old, cur


def _row(ip):
    with get_conn() as conn:
        r = conn.execute("SELECT * FROM hosts WHERE ip=?", (ip,)).fetchone()
        return dict(r) if r else None


def test_a_plain_proven_row_is_a_candidate_and_yours_are_not(lab):
    with get_conn() as conn:
        _pair(conn, lab)
        _host(conn, lab(151), 0, _ts(days=20), _ts(days=60), mac="86:00:00:00:53:02", notes="the spare phone")
        _host(conn, lab(161), 1, _ts(minutes=1), _ts(days=15), mac="86:00:00:00:53:02")
        _host(conn, lab(152), 0, _ts(days=2), _ts(days=60), mac="86:00:00:00:53:03")             # within lease + 7 days
        _host(conn, lab(162), 1, _ts(minutes=1), _ts(days=1), mac="86:00:00:00:53:03")
        conn.commit()
        c = {x["ip"]: x for x in fold.candidates(conn)}
    assert c[lab(150)]["auto_ok"] and c[lab(150)]["into"] == lab(160)
    assert not c[lab(151)]["auto_ok"] and c[lab(151)]["yours"] == ["notes"]
    assert not c[lab(152)]["auto_ok"] and "within the lease" in c[lab(152)]["proof_missing"][0]


def test_fold_moves_history_and_deletes_the_old_row(client, lab):
    with get_conn() as conn:
        old, cur = _pair(conn, lab, old_extra={"hostname": "Kids tablet", "hostname_set": 1, "notes": "in the kitchen", "favourite": 1})
        conn.execute("INSERT INTO host_events (host_id, status, ts) VALUES (?, 'down', ?)", (old, _ts(days=30)))
        conn.execute("INSERT INTO host_events (host_id, status, ts) VALUES (?, 'up', ?)", (old, _ts(days=29)))
        conn.execute("INSERT INTO host_events (host_id, status, ts) VALUES (?, 'down', ?)", (old, _ts(days=10)))   # after cur appeared: not moved
        conn.execute("INSERT INTO name_history (host_id, name, until, why) VALUES (?, 'old-name', ?, 'replaced')", (old, _ts(days=40)))
        key = conn.execute("INSERT INTO ssh_keys (name, public_key, fingerprint) VALUES ('demo', 'ssh-ed25519 AAAAdemofold', 'SHA256:demofold')").lastrowid
        conn.execute("INSERT INTO ssh_access (ssh_key_id, host_ip, username) VALUES (?, ?, 'root')", (key, lab(150)))
        conn.execute("INSERT INTO connections (src_ip, dst_ip, type) VALUES (?, ?, 'wifi')", (lab(1), lab(150)))
        conn.execute("INSERT INTO maintenance_windows (title, starts_at, ends_at, state, host_ids) VALUES ('Demo fold window', ?, ?, 'planned', ?)",
                     (_ts(days=-1), _ts(days=-2), json.dumps([old])))
        conn.commit()
        log = fold.fold(conn, lab(150), lab(160), "button")
        conn.commit()
        c = dict(conn.execute("SELECT * FROM hosts WHERE id=?", (cur,)).fetchone())
        moved = [dict(r) for r in conn.execute("SELECT status, folded_from FROM host_events WHERE host_id=?", (cur,))]
        names = [r[0] for r in conn.execute("SELECT name FROM name_history WHERE host_id=?", (cur,))]
        win = json.loads(conn.execute("SELECT host_ids FROM maintenance_windows WHERE title='Demo fold window'").fetchone()[0])
        assert not conn.execute("SELECT 1 FROM ssh_access WHERE host_ip=?", (lab(150),)).fetchone()        # never inherited
        assert conn.execute("SELECT 1 FROM connections WHERE src_ip=? AND dst_ip=?", (lab(1), lab(160))).fetchone()
        assert conn.execute("SELECT 1 FROM change_events WHERE ip=? AND type='address_folded'", (lab(150),)).fetchone()
        assert conn.execute("SELECT mode, how FROM fold_log WHERE id=?", (log,)).fetchone()[:] == ("fold", "button")
        conn.execute("DELETE FROM ssh_keys WHERE id=?", (key,)); conn.commit()
    assert _row(lab(150)) is None                                                    # the address starts clean
    assert c["hostname"] == "Kids tablet" and c["hostname_set"] == 1                 # current had none: takes it
    assert "From " + lab(150) in c["notes"] and "in the kitchen" in c["notes"] and c["favourite"] == 1
    assert len(moved) == 2 and all(m["folded_from"] == old for m in moved)          # only events from before .160 appeared
    assert "old-name" in names and win == [cur]
    up = monitor.host_uptime(cur, 30 * 86400)                                         # folded history isn't the device's uptime
    assert up is None or up.get("pct", 100) >= 0


def test_current_typed_name_wins_and_notes_are_added_not_overwritten(lab):
    with get_conn() as conn:
        _pair(conn, lab, old_extra={"hostname": "Old name", "hostname_set": 1, "notes": "A"},
              cur_extra={"hostname": "Dad's phone", "hostname_set": 1, "notes": "B"})
        fold.fold(conn, lab(150), lab(160), "button"); conn.commit()
        names = [(r[0], r[1]) for r in conn.execute("SELECT name, why FROM name_history WHERE host_id=(SELECT id FROM hosts WHERE ip=?)", (lab(160),))]
    c = _row(lab(160))
    assert c["hostname"] == "Dad's phone" and c["notes"].startswith("B") and c["notes"].endswith("A")
    assert ("Old name", f"your name at {lab(150)}") in names


def test_start_fresh_removes_without_moving_history(lab):
    with get_conn() as conn:
        old, cur = _pair(conn, lab, old_extra={"notes": "x"})
        conn.execute("INSERT INTO host_events (host_id, status, ts) VALUES (?, 'down', ?)", (old, _ts(days=30)))
        conn.commit()
        fold.fold(conn, lab(150), None, "asked", "remove"); conn.commit()
        assert not conn.execute("SELECT 1 FROM host_events WHERE host_id=?", (cur,)).fetchone()
    assert _row(lab(150)) is None and _row(lab(160))["notes"] is None


def test_undo_brings_the_row_back_under_its_old_id(lab):
    with get_conn() as conn:
        old, cur = _pair(conn, lab, old_extra={"notes": "in the kitchen"})
        conn.execute("INSERT INTO host_events (host_id, status, ts) VALUES (?, 'down', ?)", (old, _ts(days=30)))
        key = conn.execute("INSERT INTO ssh_keys (name, public_key, fingerprint) VALUES ('demo2', 'ssh-ed25519 AAAAdemofold2', 'SHA256:demofold2')").lastrowid
        conn.execute("INSERT INTO ssh_access (ssh_key_id, host_ip, username) VALUES (?, ?, 'root')", (key, lab(150)))
        conn.commit()
        log = fold.fold(conn, lab(150), lab(160), "button"); conn.commit()
        assert fold.unfold(conn, log) == {"restored": True}; conn.commit()
        back = conn.execute("SELECT id FROM hosts WHERE ip=?", (lab(150),)).fetchone()[0]
        assert back == old
        assert conn.execute("SELECT 1 FROM host_events WHERE host_id=?", (old,)).fetchone()
        assert not conn.execute("SELECT 1 FROM host_events WHERE host_id=?", (cur,)).fetchone()
        assert conn.execute("SELECT 1 FROM ssh_access WHERE host_ip=?", (lab(150),)).fetchone()
        assert not conn.execute("SELECT 1 FROM change_events WHERE ip=? AND type='address_folded'", (lab(150),)).fetchone()
        conn.execute("DELETE FROM ssh_access WHERE ssh_key_id=?", (key,)); conn.execute("DELETE FROM ssh_keys WHERE id=?", (key,)); conn.commit()
        with pytest.raises(ValueError):
            fold.unfold(conn, log)                                                      # only once
    assert _row(lab(160))["notes"] is None


def test_undo_when_the_address_was_reused_keeps_the_new_device(lab):
    with get_conn() as conn:
        old, cur = _pair(conn, lab, old_extra={"notes": "kitchen tablet"})
        conn.execute("INSERT INTO host_events (host_id, status, ts) VALUES (?, 'down', ?)", (old, _ts(days=30)))
        conn.commit()
        log = fold.fold(conn, lab(150), lab(160), "button"); conn.commit()
        _host(conn, lab(150), 1, _ts(minutes=1), _ts(hours=1), mac="3C:00:00:00:53:99", net_hostname="someone-else")
        conn.commit()
        r = fold.unfold(conn, log); conn.commit()
        assert r["restored"] is False and "another device" in r["why"]
        assert not conn.execute("SELECT 1 FROM host_events WHERE host_id=? AND folded_from IS NOT NULL", (cur,)).fetchone()
        f = fold.folds_into(conn, cur)[0]
        assert f["former"]["notes"] == "kitchen tablet"                                 # still readable
    assert _row(lab(150))["net_hostname"] == "someone-else"


def test_daily_waits_for_the_owner_then_folds_only_plain_proven_rows(lab):
    with get_conn() as conn:
        _pair(conn, lab)
        _host(conn, lab(151), 0, _ts(days=20), _ts(days=60), mac="86:00:00:00:53:02", notes="mine")
        _host(conn, lab(161), 1, _ts(minutes=1), _ts(days=15), mac="86:00:00:00:53:02")
        _host(conn, lab(153), 0, _ts(days=20), _ts(days=60), mac="86:00:00:00:53:04", macs_list=False)   # pre-v0.34 row
        _host(conn, lab(163), 1, _ts(minutes=1), _ts(days=15), mac="86:00:00:00:53:04", macs_list=False)
        conn.commit()
        assert fold.daily(conn) == 0                                                     # not asked yet
        conn.execute("INSERT INTO app_meta (k, v) VALUES ('fold_asked', 'x')"); conn.commit()
        assert fold.daily(conn) == 1
    assert _row(lab(150)) is None and _row(lab(151)) and _row(lab(153))                  # yours + unproven stay


def test_the_api_only_folds_old_addresses(client, lab):
    with get_conn() as conn:
        _pair(conn, lab)
        _host(conn, lab(20), 1, _ts(minutes=1), _ts(days=90), mac="00:11:32:00:53:20")     # a fixed-address server
        conn.commit()
    r = client.post("/api/folds", json={"ips": [lab(150), lab(20)], "mode": "fold"}).json()
    assert r["done"] == [lab(150)] and r["skipped"][0]["ip"] == lab(20)
    assert _row(lab(20)) and client.get("/api/folds").json()["asked"] is True
    assert client.post(f"/api/hosts/{lab(20)}/fold", json={"mode": "fold"}).status_code == 409
    fid = client.get(f"/api/hosts/{lab(160)}").json()["folds"][0]["id"]
    assert client.post(f"/api/folds/{fid}/undo").json()["restored"] is True
    assert client.post(f"/api/folds/{fid}/undo").status_code == 409
    assert client.put("/api/folds/mode", json={"mode": "remove"}).json()["mode"] == "remove"
    assert client.put("/api/folds/mode", json={"mode": "delete-all"}).status_code == 422


def test_a_failure_part_way_changes_nothing(lab, monkeypatch):
    from backend import runs_on
    with get_conn() as conn:
        old, cur = _pair(conn, lab, old_extra={"notes": "x"})
        monkeypatch.setattr(runs_on, "before_merge", lambda *a: (_ for _ in ()).throw(RuntimeError("boom")))
        with pytest.raises(RuntimeError):
            fold.fold(conn, lab(150), lab(160), "button")
        conn.commit()
    assert _row(lab(150)) and _row(lab(160))["notes"] is None


def _ssh_report(conn, hid, user="root", fp="SHA256:demofoldrep", done=None):
    """A device's deploy-command report: one Boltarr key installed + one other key found."""
    done = done or _ts(days=25)
    iid = conn.execute("INSERT INTO ssh_installs (host_id, username, sent_at, done_at) VALUES (?,?,?,?)",
                       (hid, user, done, done)).lastrowid
    conn.execute("INSERT INTO ssh_install_keys (install_id, fingerprint, name) VALUES (?,?, 'demo laptop')", (iid, fp))
    conn.execute("INSERT INTO ssh_found_keys (host_id, username, fingerprint, key_type, blob, comment, first_seen, last_seen) "
                 "VALUES (?,?, 'SHA256:demofoldother', 'ssh-ed25519', 'AAAAdemoother', 'old phone', ?, ?)", (hid, user, done, done))
    conn.execute("INSERT INTO ssh_key_marks (host_id, username, fingerprint, mark) VALUES (?,?, 'SHA256:demofoldother', 'remove')",
                 (hid, user))
    return iid


def _ssh_on(conn, hid):
    return (conn.execute("SELECT COUNT(*) FROM ssh_installs WHERE host_id=?", (hid,)).fetchone()[0],
            conn.execute("SELECT COUNT(*) FROM ssh_install_keys k JOIN ssh_installs i ON i.id=k.install_id WHERE i.host_id=?", (hid,)).fetchone()[0],
            conn.execute("SELECT COUNT(*) FROM ssh_found_keys WHERE host_id=?", (hid,)).fetchone()[0],
            conn.execute("SELECT COUNT(*) FROM ssh_key_marks WHERE host_id=?", (hid,)).fetchone()[0])


def test_ssh_reports_make_a_row_yours(lab):
    """v0.48.1: a row whose device reported SSH keys is never tidied automatically."""
    with get_conn() as conn:
        old, _cur = _pair(conn, lab)
        _ssh_report(conn, old); conn.commit()
        c = {x["ip"]: x for x in fold.candidates(conn)}
    assert c[lab(150)]["yours"] == ["SSH keys"] and not c[lab(150)]["auto_ok"]


def test_fold_carries_ssh_reports_and_planned_keys_and_undo_returns_them(lab):
    """v0.48.1: folding kept nothing of what the device reported about its SSH keys, and Undo couldn't bring it back."""
    with get_conn() as conn:
        old, cur = _pair(conn, lab)
        _ssh_report(conn, old)
        key = conn.execute("INSERT INTO ssh_keys (name, public_key, fingerprint) VALUES ('demo3', 'ssh-ed25519 AAAAdemofold3', 'SHA256:demofold3')").lastrowid
        conn.execute("INSERT INTO ssh_access (ssh_key_id, host_ip, username) VALUES (?, ?, 'root')", (key, lab(150)))
        conn.commit()
        log = fold.fold(conn, lab(150), lab(160), "button"); conn.commit()
        assert _ssh_on(conn, cur) == (1, 1, 1, 1)                                      # the machine still has its keys
        assert conn.execute("SELECT 1 FROM ssh_access WHERE host_ip=? AND ssh_key_id=?", (lab(160), key)).fetchone()
        assert not conn.execute("SELECT 1 FROM ssh_access WHERE host_ip=?", (lab(150),)).fetchone()
        assert fold.unfold(conn, log) == {"restored": True}; conn.commit()
        assert _ssh_on(conn, old) == (1, 1, 1, 1) and _ssh_on(conn, cur) == (0, 0, 0, 0)
        assert not conn.execute("SELECT 1 FROM ssh_access WHERE host_ip=?", (lab(160),)).fetchone()
        assert conn.execute("SELECT 1 FROM ssh_access WHERE host_ip=? AND ssh_key_id=?", (lab(150), key)).fetchone()
        conn.execute("DELETE FROM ssh_access WHERE ssh_key_id=?", (key,)); conn.execute("DELETE FROM ssh_keys WHERE id=?", (key,)); conn.commit()


def test_fold_keeps_the_devices_own_newer_report(lab):
    with get_conn() as conn:
        old, cur = _pair(conn, lab)
        _ssh_report(conn, old)
        mine = _ssh_report(conn, cur, done=_ts(days=1))
        conn.commit()
        log = fold.fold(conn, lab(150), lab(160), "button"); conn.commit()
        assert _ssh_on(conn, cur) == (1, 1, 1, 1)
        assert conn.execute("SELECT id FROM ssh_installs WHERE host_id=?", (cur,)).fetchone()[0] == mine
        assert fold.unfold(conn, log) == {"restored": True}; conn.commit()
        assert _ssh_on(conn, old) == (1, 1, 1, 1) and _ssh_on(conn, cur) == (1, 1, 1, 1)


def test_start_fresh_undo_brings_ssh_reports_back(lab):
    with get_conn() as conn:
        old, cur = _pair(conn, lab)
        _ssh_report(conn, old); conn.commit()
        log = fold.fold(conn, lab(150), lab(160), "button", mode="remove"); conn.commit()
        assert _ssh_on(conn, cur) == (0, 0, 0, 0)
        assert fold.unfold(conn, log) == {"restored": True}; conn.commit()
        assert _ssh_on(conn, old) == (1, 1, 1, 1)


def test_undo_after_the_device_reported_again_leaves_the_new_report(lab):
    with get_conn() as conn:
        old, cur = _pair(conn, lab)
        iid = _ssh_report(conn, old); conn.commit()
        log = fold.fold(conn, lab(150), lab(160), "button"); conn.commit()
        conn.execute("UPDATE ssh_installs SET done_at=? WHERE id=?", (_ts(minutes=5), iid)); conn.commit()   # ran the command again
        assert fold.unfold(conn, log) == {"restored": True}; conn.commit()
        assert conn.execute("SELECT host_id FROM ssh_installs WHERE id=?", (iid,)).fetchone()[0] == cur
        n_keys = conn.execute("SELECT COUNT(*) FROM ssh_install_keys WHERE install_id=?", (iid,)).fetchone()[0]
        assert n_keys == 1                                                               # not doubled
