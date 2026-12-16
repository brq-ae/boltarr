"""Planned maintenance (R-22, v0.28.0).

A window has a title, an optional note, a start and an end (stored in UTC), and
covers services and/or devices (a device brings all its services). It moves
planned -> active -> done:

  * planned: nothing happens in Boltarr yet; the status page lists it as upcoming.
  * active:  each covered service that is being monitored is paused with the window's
             title as the reason (the F-28 pause: orange "Maint", no alerts, no
             downtime) until the window's end. A covered device's own offline/online
             alerts are held.
  * done:    the paused services come back on (by the window, or by hand earlier); a
             covered device still offline gets its normal "went offline" alert now.

"Done" early ends it now; changing the end of an active window moves the resume time
of the services it paused. A service paused or resumed by hand during the window is
the user's from then on (its link to the window is cleared).

tick() moves windows along; it runs in the monitor loop and on the reads that show
them, so windows start and end on time even with the background loops off.
"""
import calendar
import json
import threading
from datetime import date, datetime, timedelta, timezone

from .database import get_conn

TITLE_MAX = 100
NOTE_MAX = 500
DONE_KEEP_DAYS = 14          # finished windows stay in the list this long

_lock = threading.Lock()


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _iso(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).isoformat(timespec="seconds")


def _parse(iso: str | None) -> datetime | None:
    try:
        return datetime.fromisoformat(iso) if iso else None
    except ValueError:
        return None


def _ids(text: str | None) -> list[int]:
    try:
        return [int(x) for x in json.loads(text or "[]")]
    except (ValueError, TypeError):
        return []


def _row(r) -> dict:
    w = dict(r)
    w["service_ids"] = _ids(w.get("service_ids"))
    w["host_ids"] = _ids(w.get("host_ids"))
    return w


def get(conn, wid: int) -> dict | None:
    r = conn.execute("SELECT * FROM maintenance_windows WHERE id=?", (wid,)).fetchone()
    return _row(r) if r else None


def covered_services(conn, w: dict) -> list[int]:
    """The services a window covers: the ones picked, plus every service on a picked device."""
    ids = set(w["service_ids"])
    if w["host_ids"]:
        q = ",".join("?" * len(w["host_ids"]))
        ids |= {r[0] for r in conn.execute(f"SELECT id FROM services WHERE host_id IN ({q})", w["host_ids"])}
    if not ids:
        return []
    q = ",".join("?" * len(ids))
    return [r[0] for r in conn.execute(f"SELECT id FROM services WHERE id IN ({q}) ORDER BY id", list(ids))]


def pause_reason(w: dict) -> str:
    return w["title"]


# ── Moving windows along ──────────────────────────────────────────────────────

def _covering(conn, sid: int, exclude: int | None = None) -> list[dict]:
    """The other RUNNING windows that cover this service, latest end first."""
    out = []
    for r in conn.execute("SELECT * FROM maintenance_windows WHERE state='active' AND id != ?",
                          (exclude if exclude is not None else -1,)):
        w = _row(r)
        if sid in covered_services(conn, w):
            out.append(w)
    return sorted(out, key=lambda x: x["ends_at"], reverse=True)


def _start(conn, w: dict) -> None:
    from . import monitor
    for sid in covered_services(conn, w):
        s = conn.execute("SELECT monitored, maint_window_id, monitor_resume_at FROM services WHERE id=?",
                         (sid,)).fetchone()
        if not s:
            continue
        if not s["monitored"]:
            # Already paused by ANOTHER running window (Bundle 3 overlap fix): it stays paused
            # until the later end. A service paused or switched off by hand is left as it is.
            if s["maint_window_id"] and (s["monitor_resume_at"] or "") < w["ends_at"]:
                conn.execute("UPDATE services SET monitor_resume_at=? WHERE id=?", (w["ends_at"], sid))
            continue
        monitor.set_monitored(conn, sid, False, resume_at=w["ends_at"], reason=pause_reason(w), pause=True)
        conn.execute("UPDATE services SET maint_window_id=? WHERE id=?", (w["id"], sid))
    conn.execute("UPDATE maintenance_windows SET state='active' WHERE id=?", (w["id"],))


def _finish(conn, w: dict) -> list[str]:
    """End a window: its services back on, and the IPs of covered devices still
    offline (their held "went offline" alert goes out now)."""
    from . import monitor
    for r in conn.execute("SELECT id FROM services WHERE maint_window_id=? AND monitored=0", (w["id"],)).fetchall():
        others = _covering(conn, r["id"], exclude=w["id"])
        if others:        # another running window still covers it: hand it over, stay paused (overlap fix)
            o = others[0]
            conn.execute("UPDATE services SET maint_window_id=?, monitor_resume_at=?, monitor_pause_reason=? "
                         "WHERE id=?", (o["id"], o["ends_at"], pause_reason(o), r["id"]))
        else:
            monitor.set_monitored(conn, r["id"], True)
    conn.execute("UPDATE services SET maint_window_id=NULL WHERE maint_window_id=?", (w["id"],))
    conn.execute("UPDATE maintenance_windows SET state='done' WHERE id=?", (w["id"],))
    still_down = []
    if w["state"] == "active" and w["host_ids"]:
        q = ",".join("?" * len(w["host_ids"]))
        still_down = [r["ip"] for r in conn.execute(
            f"SELECT ip FROM hosts WHERE id IN ({q}) AND online=0 AND offline_alerted=0", w["host_ids"])]
    return still_down


def _alert_still_down(conn, ips: list[str]) -> None:
    from . import changes
    for ip in ips:
        if host_in_window(conn, ip):       # another window still covers it
            continue
        res = changes.alert_transition(conn, ip, "host_offline")
        conn.execute("UPDATE hosts SET offline_alerted=? WHERE ip=?", (1 if res in ("sent", "queued") else 0, ip))
    conn.commit()


def tick() -> bool:
    """Start windows whose time has come and end the ones that are over. True if
    anything changed (the caller may push the status page)."""
    now = _now()
    changed, alerts = False, []
    with _lock, get_conn() as conn:
        try:
            changed = _fill_series(conn)          # Bundle 3: keep the next runs of each series in place
        except Exception as e:
            from . import problems
            problems.note("monitor", "planned", "Repeating maintenance couldn't plan its next runs", str(e))
        rows = [_row(r) for r in conn.execute(
            "SELECT * FROM maintenance_windows WHERE state IN ('planned','active') ORDER BY starts_at")]
        for w in rows:
            start, end = _parse(w["starts_at"]), _parse(w["ends_at"])
            if not start or not end:
                continue
            if end <= now:
                alerts += _finish(conn, w)            # also a planned one Boltarr was off for
                changed = True
            elif w["state"] == "planned" and start <= now:
                _start(conn, w)
                changed = True
        conn.execute("DELETE FROM maintenance_windows WHERE state='done' AND ends_at < ?",
                     (_iso(datetime.fromtimestamp(now.timestamp() - DONE_KEEP_DAYS * 86400, timezone.utc)),))
        conn.commit()
        if alerts:
            _alert_still_down(conn, alerts)
    return changed


def end_now(wid: int) -> bool:
    """"Done": end an active window (or drop a planned one's time) now."""
    with _lock, get_conn() as conn:
        w = get(conn, wid)
        if not w or w["state"] == "done":
            return False
        conn.execute("UPDATE maintenance_windows SET ends_at=? WHERE id=?", (_iso(_now()), wid))
        alerts = _finish(conn, w)
        conn.commit()
        _alert_still_down(conn, alerts)
    return True


def delete(wid: int) -> bool:
    with _lock, get_conn() as conn:
        w = get(conn, wid)
        if not w:
            return False
        alerts = _finish(conn, w) if w["state"] == "active" else []
        conn.execute("DELETE FROM maintenance_windows WHERE id=?", (wid,))
        conn.commit()
        _alert_still_down(conn, alerts)
    return True


def save(wid: int | None, title: str, note: str, starts_at: datetime, ends_at: datetime,
         service_ids: list[int], host_ids: list[int]) -> int:
    """Add (wid None) or change a window. An active window keeps its start and what
    it covers; a new end moves the resume time of the services it paused."""
    with _lock, get_conn() as conn:
        if wid is None:
            cur = conn.execute(
                "INSERT INTO maintenance_windows (title, note, starts_at, ends_at, service_ids, host_ids) "
                "VALUES (?,?,?,?,?,?)",
                (title, note, _iso(starts_at), _iso(ends_at), json.dumps(service_ids), json.dumps(host_ids)))
            conn.commit()
            return cur.lastrowid
        w = get(conn, wid)
        if w["state"] == "active":
            conn.execute("UPDATE maintenance_windows SET title=?, note=?, ends_at=? WHERE id=?",
                         (title, note, _iso(ends_at), wid))
            for r in conn.execute("SELECT id FROM services WHERE maint_window_id=? AND monitored=0", (wid,)).fetchall():
                later = [o["ends_at"] for o in _covering(conn, r["id"], exclude=wid)]
                conn.execute("UPDATE services SET monitor_resume_at=?, monitor_pause_reason=? WHERE id=?",
                             (max([_iso(ends_at)] + later), title, r["id"]))
        else:                              # a run of a series changed here = "this time only" (detached)
            conn.execute("UPDATE maintenance_windows SET title=?, note=?, starts_at=?, ends_at=?, "
                         "service_ids=?, host_ids=?, detached=CASE WHEN series_id IS NULL THEN 0 ELSE 1 END WHERE id=?",
                         (title, note, _iso(starts_at), _iso(ends_at),
                          json.dumps(service_ids), json.dumps(host_ids), wid))
        conn.commit()
        return wid


# ── Repeating maintenance (Bundle 3, R-24) ────────────────────────────────────
# A series is a rule ("every Sunday 03:00, 60 min"). tick() keeps a real window row for
# each run in the next AHEAD_DAYS days, so everything that reads maintenance_windows (start,
# finish, the overlap hand-over, the 🛠 mark, the status page) works on plain rows. One
# function (`series_dates`) works out the dates. Times: local wall clock (Settings timezone);
# the start goes through the scheduler's clock-change-safe _wall_to_utc and the end is
# start + duration, so a 1-hour window is 1 hour even on the night the clocks change.
# Runs Boltarr missed while off are never filled in; skipped dates are kept on the series.

AHEAD_DAYS = 35
RECURRENCES = ("weekly", "monthly_date", "monthly_nth")
WD = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]
WD_LONG = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"]
ORD = {1: "first", 2: "second", 3: "third", 4: "fourth", -1: "last"}


def _csv_ints(text) -> list[int]:
    return [int(x) for x in str(text or "").split(",") if x.strip().lstrip("-").isdigit()]


def _series_row(r) -> dict:
    d = dict(r)
    d["service_ids"], d["host_ids"] = _ids(d.get("service_ids")), _ids(d.get("host_ids"))
    try:
        d["skips"] = [str(x) for x in json.loads(d.get("skips") or "[]")]
    except (ValueError, TypeError):
        d["skips"] = []
    d["weekdays_list"] = _csv_ints(d.get("weekdays"))
    return d


def fires_on(sr: dict, d: date) -> bool:
    """Does the rule run on local date d? (start/until/skips included)"""
    if d.isoformat() < sr["starts_on"] or (sr.get("until_date") and d.isoformat() > sr["until_date"]):
        return False
    if d.isoformat() in sr.get("skips", []):
        return False
    rec = sr["recurrence"]
    if rec == "weekly":
        return d.weekday() in _csv_ints(sr.get("weekdays"))
    if rec == "monthly_date":
        last = calendar.monthrange(d.year, d.month)[1]
        return d.day == min(int(sr.get("month_day") or 0), last)
    if rec == "monthly_nth":
        if sr.get("nth_weekday") is None or d.weekday() != int(sr["nth_weekday"]):
            return False
        same = [x for x in range(1, calendar.monthrange(d.year, d.month)[1] + 1)
                if date(d.year, d.month, x).weekday() == d.weekday()]
        n = int(sr.get("nth") or 0)
        return d.day == (same[-1] if n == -1 else (same[n - 1] if 1 <= n <= len(same) else -1))
    return False


def series_dates(sr: dict, first: date, days: int, ignore_skips: bool = False) -> list[date]:
    rule = dict(sr, skips=[]) if ignore_skips else sr
    return [first + timedelta(days=i) for i in range(days) if fires_on(rule, first + timedelta(days=i))]


def run_times(sr: dict, d: date) -> tuple[datetime, datetime]:
    """(start_utc, end_utc) of the run on local date d."""
    from .scheduler import _wall_to_utc
    hh, mm = (int(x) for x in sr["start_time"].split(":"))
    start = _wall_to_utc(datetime(d.year, d.month, d.day, hh, mm))
    return start, start + timedelta(minutes=int(sr["duration_min"]))


def _today_local() -> date:
    from .scheduler import _wall
    return _wall(_now()).date()


def shortest_gap_min(sr: dict) -> int | None:
    """The shortest time between two runs over the next ~14 months (None = fewer than 2 runs)."""
    ds = series_dates(sr, max(_today_local(), date.fromisoformat(sr["starts_on"])), 430, ignore_skips=True)
    if len(ds) < 2:
        return None
    starts = [run_times(sr, d)[0] for d in ds]
    return int(min((b - a).total_seconds() for a, b in zip(starts, starts[1:])) // 60)


def describe(sr: dict) -> str:
    """'Every Sunday 03:00–04:00' — words, never a code."""
    hh, mm = (int(x) for x in sr["start_time"].split(":"))
    end = (datetime(2000, 1, 1, hh, mm) + timedelta(minutes=int(sr["duration_min"]))).strftime("%H:%M")
    when = f"{sr['start_time']}–{end}"
    rec = sr["recurrence"]
    if rec == "weekly":
        days = sorted(_csv_ints(sr.get("weekdays")))
        if days == list(range(7)):
            what = "Every day"
        elif days == [0, 1, 2, 3, 4]:
            what = "Every weekday (Mon–Fri)"
        elif len(days) == 1:
            what = f"Every {WD_LONG[days[0]]}"
        else:
            what = "Every " + ", ".join(WD[d] for d in days)
    elif rec == "monthly_date":
        n = int(sr.get("month_day") or 1)
        suf = "th" if 11 <= n % 100 <= 13 else {1: "st", 2: "nd", 3: "rd"}.get(n % 10, "th")
        what = f"Every month on the {n}{suf}" + (" (or its last day)" if n > 28 else "")
    else:
        what = f"Every month on the {ORD.get(int(sr.get('nth') or 1), '')} {WD_LONG[int(sr.get('nth_weekday') or 0)]}"
    until = f", until {sr['until_date']}" if sr.get("until_date") else ""
    return f"{what} {when}{until}"


def _fill_series(conn, sid: int | None = None) -> bool:
    """Create the missing runs for the next AHEAD_DAYS days (never one that's already over)."""
    now, today, added = _now(), _today_local(), False
    q = "SELECT * FROM maintenance_series" + (" WHERE id=?" if sid else "")
    for r in conn.execute(q, (sid,) if sid else ()).fetchall():
        sr = _series_row(r)
        for d in series_dates(sr, today - timedelta(days=1), AHEAD_DAYS + 2):
            start, end = run_times(sr, d)
            if end <= now:
                continue                                  # missed while off / already over
            cur = conn.execute(
                "INSERT OR IGNORE INTO maintenance_windows (title, note, starts_at, ends_at, service_ids, host_ids, "
                "series_id, occurrence_date) VALUES (?,?,?,?,?,?,?,?)",
                (sr["title"], sr["note"], _iso(start), _iso(end), json.dumps(sr["service_ids"]),
                 json.dumps(sr["host_ids"]), sr["id"], d.isoformat()))
            added = added or cur.rowcount > 0
    return added


def get_series(conn, sid: int) -> dict | None:
    r = conn.execute("SELECT * FROM maintenance_series WHERE id=?", (sid,)).fetchone()
    return _series_row(r) if r else None


def save_series(sid: int | None, rule: dict) -> int:
    """Add (sid None) or change a series ("Every time"). Changing it rebuilds the future runs
    that haven't started and weren't changed "this time only"; a running one is left alone."""
    cols = ("title", "note", "start_time", "duration_min", "recurrence", "weekdays", "month_day", "nth",
            "nth_weekday", "starts_on", "until_date", "service_ids", "host_ids")
    vals = [rule[c] if c not in ("service_ids", "host_ids") else json.dumps(rule[c]) for c in cols]
    with _lock, get_conn() as conn:
        if sid is None:
            sid = conn.execute(f"INSERT INTO maintenance_series ({', '.join(cols)}) VALUES ({','.join('?' * len(cols))})",
                               vals).lastrowid
        else:
            conn.execute(f"UPDATE maintenance_series SET {', '.join(c + '=?' for c in cols)} WHERE id=?", (*vals, sid))
            conn.execute("DELETE FROM maintenance_windows WHERE series_id=? AND state='planned' AND detached=0", (sid,))
            conn.execute("UPDATE maintenance_windows SET title=?, note=? WHERE series_id=? AND state='active' "
                         "AND detached=0", (rule["title"], rule["note"], sid))
        _fill_series(conn, sid)
        conn.commit()
    return sid


def delete_series(sid: int) -> bool:
    """Remove a series and its planned runs. A run that is happening now carries on as a one-off."""
    with _lock, get_conn() as conn:
        if not conn.execute("SELECT 1 FROM maintenance_series WHERE id=?", (sid,)).fetchone():
            return False
        conn.execute("DELETE FROM maintenance_windows WHERE series_id=? AND state='planned'", (sid,))
        conn.execute("UPDATE maintenance_windows SET series_id=NULL, occurrence_date=NULL WHERE series_id=?", (sid,))
        conn.execute("DELETE FROM maintenance_series WHERE id=?", (sid,))
        conn.commit()
    return True


def skip_run(wid: int) -> bool:
    """Skip one planned run of a series: the date is remembered, so it isn't created again."""
    with _lock, get_conn() as conn:
        w = get(conn, wid)
        if not w or w["state"] != "planned" or not w.get("series_id"):
            return False
        sr = get_series(conn, w["series_id"])
        if sr and w.get("occurrence_date") and w["occurrence_date"] not in sr["skips"]:
            conn.execute("UPDATE maintenance_series SET skips=? WHERE id=?",
                         (json.dumps(sorted(sr["skips"] + [w["occurrence_date"]])[-200:]), sr["id"]))
        conn.execute("DELETE FROM maintenance_windows WHERE id=?", (wid,))
        conn.commit()
    return True


def unskip(sid: int, day: str) -> bool:
    with _lock, get_conn() as conn:
        sr = get_series(conn, sid)
        if not sr or day not in sr["skips"]:
            return False
        conn.execute("UPDATE maintenance_series SET skips=? WHERE id=?",
                     (json.dumps([x for x in sr["skips"] if x != day]), sid))
        _fill_series(conn, sid)
        conn.commit()
    return True


def list_series() -> list[dict]:
    with get_conn() as conn:
        out = []
        for r in conn.execute("SELECT * FROM maintenance_series ORDER BY title"):
            sr = _series_row(r)
            nxt = conn.execute("SELECT starts_at FROM maintenance_windows WHERE series_id=? AND state IN "
                               "('planned','active') ORDER BY starts_at LIMIT 1", (sr["id"],)).fetchone()
            sr["text"] = describe(sr)
            sr["next_at"] = nxt[0] if nxt else None
            sr["covered_count"] = len(covered_services(conn, sr))
            names = lambda sql, ids: [x[0] for x in conn.execute(
                sql.format(",".join("?" * len(ids))), ids)] if ids else []
            sr["service_names"] = names("SELECT name FROM services WHERE id IN ({}) ORDER BY name", sr["service_ids"])
            sr["host_names"] = names("SELECT COALESCE(NULLIF(hostname,''), ip) FROM hosts WHERE id IN ({}) "
                                     "ORDER BY 1", sr["host_ids"])
            today = _today_local()
            sr["upcoming_skips"] = [x for x in sr["skips"] if x >= today.isoformat()]
            out.append(sr)
        return out


# ── Read side ─────────────────────────────────────────────────────────────────

def host_in_window(conn, ip: str) -> bool:
    """Is this device (or the device this alias IP belongs to) in an active window?
    Its offline/online alerts are held meanwhile (owner choice 3A)."""
    r = conn.execute("SELECT id FROM hosts WHERE ip=?", (ip,)).fetchone() or conn.execute(
        "SELECT host_id AS id FROM host_aliases WHERE ip=?", (ip,)).fetchone()
    if not r:
        return False
    return any(r["id"] in _ids(w["host_ids"]) for w in conn.execute(
        "SELECT host_ids FROM maintenance_windows WHERE state='active'"))


def host_maintenance(conn) -> dict:
    """{host_id: {"title", "ends_at"}} for devices in a RUNNING window (the 🛠 mark, Bundle 1)."""
    out = {}
    for w in conn.execute("SELECT title, ends_at, host_ids FROM maintenance_windows WHERE state='active' "
                          "ORDER BY ends_at DESC"):
        for hid in _ids(w["host_ids"]):
            out[hid] = {"title": w["title"], "ends_at": w["ends_at"]}
    return out


def list_windows() -> list[dict]:
    with get_conn() as conn:
        out = []
        for r in conn.execute("SELECT * FROM maintenance_windows ORDER BY "
                              "CASE state WHEN 'active' THEN 0 WHEN 'planned' THEN 1 ELSE 2 END, "
                              "starts_at"):
            w = _row(r)
            svc = covered_services(conn, w)
            names = lambda sql, ids: [x[0] for x in conn.execute(
                sql.format(",".join("?" * len(ids))), ids)] if ids else []
            w["service_names"] = names("SELECT name FROM services WHERE id IN ({}) ORDER BY name", w["service_ids"])
            w["host_names"] = names("SELECT COALESCE(NULLIF(hostname,''), ip) FROM hosts WHERE id IN ({}) "
                                    "ORDER BY 1", w["host_ids"])
            w["covered_count"] = len(svc)
            out.append(w)
        return out


def status_payload() -> list[dict]:
    """Planned and active windows for the public status page: only the public
    services and devices they cover (by key), never anything private. A window that
    covers nothing public isn't sent at all."""
    with get_conn() as conn:
        out = []
        for r in conn.execute("SELECT * FROM maintenance_windows WHERE state IN ('planned','active') "
                              "ORDER BY starts_at"):
            w = _row(r)
            keys = []
            svc = covered_services(conn, w)
            if svc:
                q = ",".join("?" * len(svc))
                keys += [f"svc-{x[0]}" for x in conn.execute(
                    f"SELECT id FROM services WHERE id IN ({q}) AND public=1", svc)]
            if w["host_ids"]:
                q = ",".join("?" * len(w["host_ids"]))
                keys += [f"host-{x[0]}" for x in conn.execute(
                    f"SELECT id FROM hosts WHERE id IN ({q}) AND public=1 AND ip NOT LIKE 'node-%'", w["host_ids"])]
            if keys:
                out.append({"title": w["title"], "note": w["note"], "start": w["starts_at"],
                            "end": w["ends_at"], "affects": keys, "series": w.get("series_id")})
            if len(out) >= 50:            # Bundle 3: repeating windows can't make the push too big (413)
                break
        return out
