"""Bundle 3 (R-24): repeating planned maintenance — a rule, real windows for the next 35 days,
skip once, "this time only", "every time", safe across clock changes, no overlap with itself."""
from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo

import pytest

from backend import main, planned, scheduler
from backend.database import get_conn


@pytest.fixture
def lab(client):
    client.post("/api/hosts", json={"ip": "10.24.0.10", "hostname": "demo-nas"})
    sid = client.post("/api/hosts/10.24.0.10/services", json={"name": "Demo backup", "port": 445}).json()["id"]
    with get_conn() as conn:
        conn.execute("UPDATE services SET monitored=1, monitor_status='up' WHERE id=?", (sid,))
        conn.commit()
    yield {"svc": sid}
    with get_conn() as conn:
        conn.execute("DELETE FROM maintenance_windows")
        conn.execute("DELETE FROM maintenance_series")
        conn.execute("DELETE FROM hosts WHERE ip='10.24.0.10'")
        conn.commit()


def _form(svc, start, minutes=60, **repeat):
    s = datetime.fromisoformat(start)
    return {"title": "Demo weekly backup", "note": "", "starts": start,
            "ends": (s + timedelta(minutes=minutes)).strftime("%Y-%m-%dT%H:%M"),
            "service_ids": [svc], "host_ids": [], "repeat": repeat or None}


def _runs(sid):
    with get_conn() as conn:
        return [dict(r) for r in conn.execute("SELECT * FROM maintenance_windows WHERE series_id=? ORDER BY starts_at",
                                              (sid,))]


def _tomorrow(hhmm="03:00"):
    d = planned._today_local() + timedelta(days=1)
    return f"{d.isoformat()}T{hhmm}", d


def test_weekly_series_creates_runs_for_the_next_35_days(client, lab):
    start, d = _tomorrow()
    r = client.post("/api/maintenance-windows", json=_form(lab["svc"], start, kind="weekly", weekdays=[d.weekday()]))
    assert r.status_code == 201, r.text
    sid = r.json()["series_id"]
    runs = _runs(sid)
    assert 5 <= len(runs) <= 6 and all(x["state"] == "planned" for x in runs)
    assert [x["occurrence_date"] for x in runs][:2] == [d.isoformat(), (d + timedelta(days=7)).isoformat()]
    s = r.json()["series"][0]
    assert s["text"].startswith("Every ") and "03:00–04:00" in s["text"] and s["next_local"] == start
    planned.tick()
    assert len(_runs(sid)) == len(runs)                                   # never doubled


def test_skip_once_is_remembered_and_can_be_undone(client, lab):
    start, d = _tomorrow()
    sid = client.post("/api/maintenance-windows", json=_form(lab["svc"], start, kind="weekly",
                                                             weekdays=[d.weekday()])).json()["series_id"]
    first = _runs(sid)[0]
    assert client.post(f"/api/maintenance-windows/{first['id']}/skip").status_code == 200
    planned.tick()
    assert d.isoformat() not in [x["occurrence_date"] for x in _runs(sid)]   # not re-created
    assert client.post(f"/api/maintenance-series/{sid}/unskip", json={"date": d.isoformat()}).status_code == 200
    assert d.isoformat() in [x["occurrence_date"] for x in _runs(sid)]


def test_this_time_only_survives_an_every_time_change(client, lab):
    start, d = _tomorrow()
    body = _form(lab["svc"], start, kind="weekly", weekdays=[d.weekday()])
    sid = client.post("/api/maintenance-windows", json=body).json()["series_id"]
    first = _runs(sid)[0]
    moved = {**body, "starts": f"{d.isoformat()}T05:00", "ends": f"{d.isoformat()}T06:00", "repeat": None}
    assert client.put(f"/api/maintenance-windows/{first['id']}", json=moved).status_code == 200
    every = {**body, "starts": f"{d.isoformat()}T04:00", "ends": f"{d.isoformat()}T05:00"}
    assert client.put(f"/api/maintenance-series/{sid}", json=every).status_code == 200
    runs = _runs(sid)
    mine = next(x for x in runs if x["occurrence_date"] == d.isoformat())
    assert mine["detached"] == 1 and main._utc_to_local(mine["starts_at"]).endswith("T05:00")   # kept
    assert all(main._utc_to_local(x["starts_at"]).endswith("T04:00") for x in runs if x["detached"] == 0)


def test_a_run_longer_than_the_gap_is_refused(client, lab):
    start, d = _tomorrow()
    r = client.post("/api/maintenance-windows", json=_form(lab["svc"], start, minutes=25 * 60, kind="weekly",
                                                         weekdays=list(range(7))))
    assert r.status_code == 400 and "still be going" in r.json()["detail"]


def test_deleting_a_series_keeps_a_running_one_going(client, lab):
    start, d = _tomorrow()
    sid = client.post("/api/maintenance-windows", json=_form(lab["svc"], start, kind="weekly",
                                                             weekdays=[d.weekday()])).json()["series_id"]
    first = _runs(sid)[0]
    with get_conn() as conn:                                  # pretend the first run started
        now = datetime.now(timezone.utc)
        conn.execute("UPDATE maintenance_windows SET starts_at=?, ends_at=? WHERE id=?",
                     (planned._iso(now - timedelta(minutes=5)), planned._iso(now + timedelta(hours=1)), first["id"]))
        conn.commit()
    planned.tick()
    assert client.delete(f"/api/maintenance-series/{sid}").status_code == 200
    with get_conn() as conn:
        left = [dict(r) for r in conn.execute("SELECT * FROM maintenance_windows")]
    assert [(x["id"], x["state"], x["series_id"]) for x in left] == [(first["id"], "active", None)]


@pytest.mark.parametrize("day,hhmm,want_utc", [
    ("2026-10-25", "01:00", "2026-10-25T00:00:00+00:00"),   # clocks go back: 01:00 happens twice → the first
    ("2026-03-29", "01:30", "2026-03-29T01:00:00+00:00"),   # clocks go forward: 01:30 doesn't exist → 02:00 local
])
def test_clock_changes_keep_the_length(monkeypatch, day, hhmm, want_utc):
    monkeypatch.setattr(scheduler, "get_timezone", lambda: ZoneInfo("Europe/London"))
    sr = {"start_time": hhmm, "duration_min": 60}
    s, e = planned.run_times(sr, date.fromisoformat(day))
    assert s.isoformat() == want_utc and (e - s) == timedelta(hours=1)


def test_month_patterns():
    base = {"starts_on": "2026-01-01", "until_date": None, "skips": []}
    last_day = dict(base, recurrence="monthly_date", month_day=31)
    assert [d.isoformat() for d in planned.series_dates(last_day, date(2026, 2, 1), 59)] == ["2026-02-28", "2026-03-31"]
    first_sun = dict(base, recurrence="monthly_nth", nth=1, nth_weekday=6)
    assert [d.isoformat() for d in planned.series_dates(first_sun, date(2026, 12, 1), 40)] == ["2026-12-06", "2027-01-03"]
    last_fri = dict(base, recurrence="monthly_nth", nth=-1, nth_weekday=4)
    assert [d.isoformat() for d in planned.series_dates(last_fri, date(2026, 12, 1), 31)] == ["2026-12-25"]
    assert planned.describe(dict(first_sun, start_time="03:00", duration_min=90)) == "Every month on the first Sunday 03:00–04:30"
