"""S-57: 📣 Announcements to everyone in the owner's Telegram channel (debate + naming debate 2026-12-29,
owner). Public only, own path (never the private alerts sender), saved outbox (no loss, no double post),
evening-before reminder, silent at night, 'all back' when the services really answer, never outages."""
import json
from datetime import datetime, timedelta, timezone

import pytest

from backend import announce, notify, planned
from backend.database import get_conn

CHANNEL = "-1001234567890"


def _iso(dt):
    return dt.isoformat(timespec="seconds")


@pytest.fixture
def tg(client, monkeypatch):
    """A fake Telegram: records every call; the private alerts sender must never be used."""
    calls = []

    def fake(token, method, payload):
        calls.append((method, payload))
        if method == "getMe":
            return True, {"id": 42}
        if method == "getChat":
            return True, {"type": "channel", "title": "Demo channel"}
        if method == "getChatMember":
            return True, {"status": "administrator", "can_post_messages": True}
        return True, {"message_id": 100 + len(calls)}
    monkeypatch.setattr(notify, "_tg_call", fake)
    monkeypatch.setattr(announce, "_token", lambda: "123456:demo-token")
    monkeypatch.setattr(notify, "send", lambda *a, **k: (_ for _ in ()).throw(AssertionError("private alerts path used")))
    monkeypatch.setattr(announce, "_night", lambda now: False)
    with get_conn() as conn:
        conn.execute("INSERT OR REPLACE INTO app_meta (k, v) VALUES ('announcements', ?)",
                     (json.dumps({"enabled": True, "channel_id": CHANNEL, "channel_name": "Demo"}),))
        sid = conn.execute("INSERT INTO services (name, public, public_name, monitor_status) VALUES ('plex-internal', 1, 'Movies', 'up')").lastrowid
        priv = conn.execute("INSERT INTO services (name, public) VALUES ('secret-nas', 0)").lastrowid
        noname = conn.execute("INSERT INTO services (name, public) VALUES ('pve-private-name', 1)").lastrowid
        conn.commit()
    yield {"calls": calls, "svc": sid, "priv": priv, "noname": noname}
    with get_conn() as conn:
        conn.execute("DELETE FROM announce_outbox")
        conn.execute("DELETE FROM maintenance_windows WHERE title LIKE 'Demo ann%'")
        conn.execute("DELETE FROM services WHERE id IN (?,?,?)", (sid, priv, noname))
        conn.execute("DELETE FROM app_meta WHERE k='announcements'")
        conn.execute("DELETE FROM status_notices WHERE title LIKE 'Demo ann%'")
        conn.commit()


def _window(client, svc_ids, start_in_h=48, hours=3, announce_on=True, text="Power cut: the movie server will be off", title="Demo ann pve2 disk"):
    s = datetime.now() + timedelta(hours=start_in_h)
    body = {"title": title, "starts": s.strftime("%Y-%m-%dT%H:%M"), "ends": (s + timedelta(hours=hours)).strftime("%Y-%m-%dT%H:%M"),
            "service_ids": svc_ids, "announce": announce_on, "announce_text": text}
    return client.post("/api/maintenance-windows", json=body)


def _sent(tg, method="sendMessage"):
    return [p for m, p in tg["calls"] if m == method]


def _wid():
    with get_conn() as conn:
        return conn.execute("SELECT id FROM maintenance_windows WHERE title LIKE 'Demo ann%' ORDER BY id DESC").fetchone()[0]


def test_announce_a_window_posts_public_words_only(client, tg):
    assert _window(client, [tg["svc"]]).status_code == 201
    assert announce.flush() == 1
    p = _sent(tg)[0]
    assert p["chat_id"] == CHANNEL
    assert "Movies" in p["text"] and "Power cut" in p["text"]
    assert "plex-internal" not in p["text"] and "pve2" not in p["text"]            # never private names or the title
    assert announce.flush() == 0                                                      # never twice


def test_windows_that_cant_be_announced(client, tg):
    r = _window(client, [tg["priv"]])
    assert r.status_code == 400 and "nothing on your status page" in r.json()["detail"]
    r = _window(client, [tg["noname"]])
    assert r.status_code == 400 and "public name" in r.json()["detail"]
    assert _window(client, [tg["priv"]], announce_on=False).status_code == 201       # without the tick it's fine


def test_reminder_the_evening_before_and_none_at_short_notice(client, tg):
    _window(client, [tg["svc"]], start_in_h=48)
    announce.flush()
    with get_conn() as conn:
        announce.plan(conn)
        r = conn.execute("SELECT due_at FROM announce_outbox WHERE kind='reminder'").fetchone()
        w = planned.get(conn, _wid())
    due = datetime.fromisoformat(r["due_at"])
    start = datetime.fromisoformat(w["starts_at"])
    assert announce._local(due).hour == 19 and (announce._local(start).date() - announce._local(due).date()).days == 1
    with get_conn() as conn:
        conn.execute("DELETE FROM announce_outbox"); conn.execute("DELETE FROM maintenance_windows WHERE title LIKE 'Demo ann%'"); conn.commit()
    _window(client, [tg["svc"]], start_in_h=5)                                       # under 12 h ahead
    announce.flush()
    with get_conn() as conn:
        announce.plan(conn)
        assert not conn.execute("SELECT 1 FROM announce_outbox WHERE kind='reminder'").fetchone()


def test_changed_and_cancelled(client, tg):
    _window(client, [tg["svc"]])
    announce.flush()
    wid = _wid()
    s = datetime.now() + timedelta(hours=72)
    r = client.put(f"/api/maintenance-windows/{wid}", json={"title": "Demo ann pve2 disk", "starts": s.strftime("%Y-%m-%dT%H:%M"),
                   "ends": (s + timedelta(hours=2)).strftime("%Y-%m-%dT%H:%M"), "service_ids": [tg["svc"]], "announce": True,
                   "announce_text": "Power cut"})
    assert r.status_code == 200
    announce.flush()
    assert _sent(tg, "editMessageText") and "Changed" in _sent(tg)[-1]["text"]
    assert client.delete(f"/api/maintenance-windows/{wid}").status_code == 200
    announce.flush()
    assert "Cancelled" in _sent(tg)[-1]["text"]


def test_all_back_is_automatic_and_silent_once_services_answer(client, tg):
    _window(client, [tg["svc"]])
    announce.flush()
    wid = _wid()
    with get_conn() as conn:
        end = datetime.now(timezone.utc) - timedelta(minutes=5)
        conn.execute("UPDATE maintenance_windows SET state='done', ends_at=? WHERE id=?", (_iso(end), wid))
        conn.execute("UPDATE services SET monitor_status='down' WHERE id=?", (tg["svc"],)); conn.commit()
    announce.flush()
    assert "All back" not in _sent(tg)[-1]["text"]                                   # not while it's still down
    with get_conn() as conn:
        conn.execute("UPDATE services SET monitor_status='up' WHERE id=?", (tg["svc"],)); conn.commit()
    announce.flush()
    last = _sent(tg)[-1]
    assert "All back" in last["text"] and "Movies" in last["text"] and last["disable_notification"] is True


def test_quiet_at_night_but_not_held(client, tg, monkeypatch):
    monkeypatch.setattr(announce, "_night", lambda now: True)
    _window(client, [tg["svc"]])
    assert announce.flush() == 1 and _sent(tg)[0]["disable_notification"] is True


def test_a_post_caught_mid_send_is_never_resent(client, tg):
    _window(client, [tg["svc"]])
    with get_conn() as conn:
        conn.execute("UPDATE announce_outbox SET state='sending'"); conn.commit()
    announce.recover_after_restart()
    assert announce.flush() == 0 and not _sent(tg)
    with get_conn() as conn:
        assert conn.execute("SELECT state FROM announce_outbox").fetchone()[0] == "unknown"
        assert conn.execute("SELECT 1 FROM problems WHERE source='announce' AND kind='unknown'").fetchone()


def test_a_failure_has_its_own_problem_and_never_pauses_private_alerts(client, tg, monkeypatch):
    monkeypatch.setattr(notify, "_tg_call", lambda *a: (False, "Telegram: Forbidden: bot is not a member of the channel chat"))
    before = notify._tg_fail_mono
    _window(client, [tg["svc"]])
    assert announce.flush() == 0
    assert notify._tg_fail_mono == before                                             # alerts' failure wait untouched
    with get_conn() as conn:
        p = conn.execute("SELECT title, detail FROM problems WHERE source='announce' AND kind='send'").fetchone()
        assert "Announcements aren't going out" in p["title"] and "admin" in p["detail"] and "demo-token" not in p["detail"]
        assert conn.execute("SELECT state, tries FROM announce_outbox").fetchone()[:] == ("pending", 1)
        conn.execute("DELETE FROM problems WHERE source='announce'"); conn.commit()


def test_the_channel_cant_be_the_private_alerts_chat(client, tg, monkeypatch):
    from backend import config
    monkeypatch.setattr(config, "get_telegram_config", lambda: {"chat_id": "555", "token": "x"})
    r = client.put("/api/announcements", json={"enabled": True, "channel_id": "555"})
    assert r.status_code == 400 and "private Alerts" in r.json()["detail"]
    assert client.put("/api/announcements", json={"enabled": True, "channel_id": ""}).status_code == 400


def test_notice_tick_posts_once_and_free_text(client, tg):
    body = {"title": "Demo ann: Wi-Fi password changes Friday", "body": "Ask me for the new one."}
    assert client.post("/api/statuspage/notices", json={**body, "announce": True}).status_code == 201
    announce.flush()
    assert "Wi-Fi password changes" in _sent(tg)[-1]["text"]
    n = len(_sent(tg))
    nid = client.get("/api/statuspage/notices").json()["notices"][0]["id"]
    client.put(f"/api/statuspage/notices/{nid}", json={**body, "announce": True})     # same text again
    announce.flush()
    assert len(_sent(tg)) == n
    assert client.post("/api/announcements/post", json={"text": "Plex is down, I'm on it"}).status_code == 200
    announce.flush()
    assert "Plex is down" in _sent(tg)[-1]["text"]


def test_check_sends_nothing(client, tg):
    r = client.post("/api/announcements/check").json()
    assert r["ok"] and not _sent(tg)


def test_daily_cap_holds_automatic_posts(client, tg):
    with get_conn() as conn:
        for i in range(announce.MAX_AUTO_PER_DAY):
            conn.execute("INSERT INTO announce_outbox (key, kind, text, due_at, state, created_at, sent_at) VALUES (?,?,?,?,?,?,?)",
                         (f"x{i}", "reminder", "t", _iso(datetime.now(timezone.utc)), "sent", _iso(datetime.now(timezone.utc)), _iso(datetime.now(timezone.utc))))
        announce._queue(conn, "y", "back", "✅ All back"); conn.commit()
    assert announce.flush() == 0
    with get_conn() as conn:
        assert conn.execute("SELECT state FROM announce_outbox WHERE key='y'").fetchone()[0] == "held"
        conn.execute("DELETE FROM problems WHERE source='announce'"); conn.commit()


def test_a_post_that_goes_out_closes_the_problem(client, tg, monkeypatch):
    real = notify._tg_call
    monkeypatch.setattr(notify, "_tg_call", lambda *a: (False, "Telegram: Bad Gateway"))
    _window(client, [tg["svc"]])
    announce.flush()
    with get_conn() as conn:
        assert conn.execute("SELECT 1 FROM problems WHERE source='announce' AND resolved_at IS NULL").fetchone()
        conn.execute("UPDATE announce_outbox SET due_at=?", (_iso(datetime.now(timezone.utc) - timedelta(minutes=1)),)); conn.commit()
    monkeypatch.setattr(notify, "_tg_call", real)
    assert announce.flush() == 1
    with get_conn() as conn:
        assert not conn.execute("SELECT 1 FROM problems WHERE source='announce' AND resolved_at IS NULL").fetchone()
