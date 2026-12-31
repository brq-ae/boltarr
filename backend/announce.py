"""S-57: 📣 Announcements — posts to a Telegram CHANNEL that the owner's people join (debate + naming
debate 2026-12-29, owner decisions; plan S-57 in the planner). PUBLIC to everyone in the channel, so:
  - its own sender path, own outbox, own Problems entry and own failure wait: a channel problem never
    pauses or touches the owner's PRIVATE alerts (notify.send/deliver are never used here), and the
    channel can't be the same chat as the private alerts;
  - only what's already public: status page names (public_name), the owner's own "what everyone
    sees" text, times. A window covering nothing public can't be announced; a covered public item
    without a public name blocks the post (it would fall back to a private name);
  - never unplanned outages.
Posts wait in announce_outbox (one unique key per post) and are sent by the monitor loop, so a
restart never loses one; a row found 'sending' after a restart is NOT resent (Telegram can't tell us
whether it arrived) — it becomes a Problem instead. Night 22:00–08:00 = silent, never held back.
"""
import hashlib
import json
import threading
from datetime import datetime, timedelta, timezone

from .database import get_conn

NIGHT = (22, 8)            # local hours: posts go out silently
REMINDER_HOUR = 19         # the evening before
REMINDER_MIN_LEAD = timedelta(hours=12)
MAX_AUTO_PER_DAY = 5
MAX_TRIES = 3
AUTO_KINDS = ("reminder", "back")
_flush_lock = threading.Lock()          # one sender at a time (the minute loop + "send now" after a save)


def flush_soon() -> None:
    """Send what was just queued now, in the background (the minute loop stays the safety net)."""
    threading.Thread(target=lambda: _safe_flush(), daemon=True).start()


def _safe_flush():
    try:
        flush()
    except Exception:
        pass


def _now():
    return datetime.now(timezone.utc)


def _iso(dt):
    return dt.astimezone(timezone.utc).isoformat(timespec="seconds")


def _parse(s):
    if not s:
        return None
    try:
        d = datetime.fromisoformat(str(s).replace("Z", "+00:00").replace(" ", "T"))
        return d if d.tzinfo else d.replace(tzinfo=timezone.utc)
    except ValueError:
        return None


def _tz():
    from .config import get_timezone
    return get_timezone()


def _local(dt):
    tz = _tz()
    return dt.astimezone(tz) if tz else dt.astimezone()


def when(start, end) -> str:
    """'Tuesday 30 December, 06:45 to 09:45' (written out, so it reads well aloud)."""
    a, b = _local(start), _local(end)
    day = f"{a:%A} {a.day} {a:%B}"
    if a.date() == b.date():
        return f"{day}, {a:%H:%M} to {b:%H:%M}"
    return f"{day} {a:%H:%M} to {b:%A} {b.day} {b:%B} {b:%H:%M}"


# ── Settings (in app_meta: nothing secret here; the bot token stays in the Telegram alerts settings) ──
def settings(conn=None) -> dict:
    def read(c):
        r = c.execute("SELECT v FROM app_meta WHERE k='announcements'").fetchone()
        try:
            s = json.loads(r["v"]) if r else {}
        except ValueError:
            s = {}
        return {"enabled": bool(s.get("enabled")), "channel_id": str(s.get("channel_id") or ""), "channel_name": s.get("channel_name") or ""}
    if conn is not None:
        return read(conn)
    with get_conn() as c:
        return read(c)


def save_settings(enabled: bool, channel_id: str, channel_name: str = "") -> dict:
    from .config import get_telegram_config
    cid = (channel_id or "").strip()
    if cid and cid == str(get_telegram_config().get("chat_id") or "").strip():
        raise ValueError("That's the chat your private Alerts go to. Announcements need a separate channel, "
                         "so nothing private can reach everyone in it.")
    if enabled and not cid:
        raise ValueError("Find or type your channel first")
    with get_conn() as conn:
        conn.execute("INSERT OR REPLACE INTO app_meta (k, v) VALUES ('announcements', ?)",
                     (json.dumps({"enabled": bool(enabled), "channel_id": cid, "channel_name": channel_name[:100]}),))
        conn.commit()
    return settings()


def _token() -> str:
    from .config import get_telegram_config
    return str(get_telegram_config().get("token") or "")


def is_on(conn=None) -> bool:
    s = settings(conn)
    return s["enabled"] and bool(s["channel_id"]) and bool(_token())


# ── Telegram (only the low-level call, formatting and scrub are shared with alerts) ──
def _call(method: str, payload: dict):
    from . import notify
    tok = _token()
    if not tok:
        return False, "Set up your Telegram bot first (Settings → Alerts → Telegram)"
    ok, res = notify._tg_call(tok, method, payload)
    if not ok:
        low = str(res).lower()
        if "not enough rights" in low or "need administrator" in low or "403" in low or "forbidden" in low:
            res = "Telegram refused: your Boltarr bot isn't an admin of the channel (or can't post there). Add it as an admin who can post."
        elif "chat not found" in low:
            res = "Telegram can't find the channel. Was it deleted, or is the bot no longer in it?"
    return ok, res


def find_channel():
    """'Find my channel': the newest CHANNEL the bot was added to (it gets an update when made admin)."""
    tok = _token()
    if not tok:
        return False, "Set up your Telegram bot first (Settings → Alerts → Telegram)"
    from . import notify
    ok, res = notify._tg_call(tok, "getUpdates", {"limit": 100, "allowed_updates": ["my_chat_member", "channel_post"]})
    if not ok:
        return False, res
    for upd in reversed(res or []):
        chat = ((upd.get("my_chat_member") or upd.get("channel_post") or {}).get("chat")) or {}
        if chat.get("type") == "channel" and chat.get("id") is not None:
            return True, {"channel_id": str(chat["id"]), "name": chat.get("title") or chat.get("username") or ""}
    return False, ("No channel found yet. In Telegram, add your Boltarr bot to the channel as an admin who can post, "
                   "then press Find again (or post anything in the channel first).")


def check() -> tuple[bool, str]:
    """Sends nothing: is the channel there, and may the bot post in it?"""
    s = settings()
    if not s["channel_id"]:
        return False, "No channel yet"
    ok, me = _call("getMe", {})
    if not ok:
        return False, me
    ok, chat = _call("getChat", {"chat_id": s["channel_id"]})
    if not ok:
        return False, chat
    if chat.get("type") != "channel":
        return False, "That's not a channel (it's a group or a private chat). Members of a group can see each other — use a channel."
    ok, mem = _call("getChatMember", {"chat_id": s["channel_id"], "user_id": me.get("id")})
    if not ok:
        return False, mem
    if mem.get("status") not in ("administrator", "creator") or mem.get("can_post_messages") is False:
        return False, "Your Boltarr bot is in the channel but can't post. Make it an admin who can post messages."
    return True, f"Ready: Boltarr can post to “{chat.get('title') or s['channel_name']}”."


# ── What a post says ─────────────────────────────────────────────────────────────
def public_names(conn, w: dict) -> tuple[list[str], list[str]]:
    """(public names a window covers, public items that have NO public name). Never a private name."""
    from . import planned
    names, missing = [], []
    svc = planned.covered_services(conn, w)
    if svc:
        for r in conn.execute(f"SELECT name, public_name FROM services WHERE id IN ({','.join('?' * len(svc))}) AND public=1", svc):
            (names if (r["public_name"] or "").strip() else missing).append((r["public_name"] or r["name"]).strip())
    ids = w.get("host_ids") or []
    if ids:
        for r in conn.execute(f"SELECT hostname, public_name FROM hosts WHERE id IN ({','.join('?' * len(ids))}) AND public=1", ids):
            (names if (r["public_name"] or "").strip() else missing).append((r["public_name"] or r["hostname"] or "").strip())
    return sorted(set(names)), missing


def window_text(conn, w: dict, kind: str) -> str:
    names, _ = public_names(conn, w)
    s, e = _parse(w["starts_at"]), _parse(w["ends_at"])
    say = (w.get("announce_text") or "").strip()
    aff = f"\nAffects: {', '.join(names)}" if names else ""
    if kind == "announce":
        return f"📣 Planned maintenance: {when(s, e)}" + (f"\n{say}" if say else "") + aff
    if kind == "reminder":
        return f"⏰ Reminder, tomorrow: {when(s, e)}" + (f"\n{say}" if say else "") + aff
    if kind == "changed":
        return f"🔁 Changed: the planned maintenance is now {when(s, e)}" + (f"\n{say}" if say else "")
    if kind == "cancelled":
        return f"✖️ Cancelled: the planned maintenance on {when(s, e)} won't happen."
    if kind == "back":
        return "✅ All back: " + (f"{', '.join(names)} {'is' if len(names) == 1 else 'are'} working again." if names else "everything is working again.")
    raise ValueError(kind)


def check_window(conn, w: dict) -> str | None:
    """Why this window can't be announced (None = it can)."""
    if w.get("series_id"):
        return "Repeating maintenance can't be announced yet (it would post for every run)"
    names, missing = public_names(conn, w)
    if missing:
        return f"Give {', '.join(missing[:3])} a public name on the status page first (otherwise its private name would be posted)"
    if not names:
        return "It covers nothing on your status page, so there's nothing public to announce. Use “Post announcement” instead."
    return None


# ── The outbox ───────────────────────────────────────────────────────────────────
def _queue(conn, key, kind, text, due=None, ref=None, edit_of=None):
    conn.execute("INSERT OR IGNORE INTO announce_outbox (key, kind, text, due_at, state, ref_window, edit_of, created_at) "
                 "VALUES (?,?,?,?, 'pending', ?,?,?)", (key, kind, text, _iso(due or _now()), ref, edit_of, _iso(_now())))


def _first_post(conn, wid):
    return conn.execute("SELECT tg_msg_id, text FROM announce_outbox WHERE ref_window=? AND kind='announce' AND state='sent' "
                        "ORDER BY id LIMIT 1", (wid,)).fetchone()


def window_saved(conn, w: dict, before: dict | None) -> None:
    """A window was added or changed with 'announce' on (the caller checked check_window)."""
    if not w.get("announce"):
        if before and before.get("announce"):      # ticked off: drop what hasn't gone out yet
            conn.execute("UPDATE announce_outbox SET state='cancelled' WHERE ref_window=? AND state='pending'", (w["id"],))
        return
    ver = f"{w['starts_at']}|{w['ends_at']}"
    if not before or not before.get("announce"):
        _queue(conn, f"win-{w['id']}:announce", "announce", window_text(conn, w, "announce"), ref=w["id"])
        return
    if (before["starts_at"], before["ends_at"]) != (w["starts_at"], w["ends_at"]):
        conn.execute("UPDATE announce_outbox SET state='cancelled' WHERE ref_window=? AND kind='reminder' AND state='pending'", (w["id"],))
        first = _first_post(conn, w["id"])
        if first and first["tg_msg_id"]:            # edit the original (silent), and say so in a short new post
            _queue(conn, f"win-{w['id']}:edit:{ver}", "edit", window_text(conn, w, "announce"), ref=w["id"], edit_of=first["tg_msg_id"])
            _queue(conn, f"win-{w['id']}:changed:{ver}", "changed", window_text(conn, w, "changed"), ref=w["id"])
        else:                                        # the first post hasn't gone yet: it goes with the new times
            conn.execute("UPDATE announce_outbox SET text=? WHERE ref_window=? AND kind='announce' AND state='pending'",
                         (window_text(conn, w, "announce"), w["id"]))


def window_cancelled(conn, w: dict) -> None:
    if not w.get("announce") or w.get("state") == "done":
        return
    conn.execute("UPDATE announce_outbox SET state='cancelled' WHERE ref_window=? AND state='pending'", (w["id"],))
    first = _first_post(conn, w["id"])
    if first and first["tg_msg_id"]:
        _queue(conn, f"win-{w['id']}:edit:cancel", "edit", "✖️ Cancelled\n" + first["text"], ref=w["id"], edit_of=first["tg_msg_id"])
        _queue(conn, f"win-{w['id']}:cancelled", "cancelled", window_text(conn, w, "cancelled"), ref=w["id"])


def notice_saved(conn, nid: int, n: dict) -> None:
    text = f"📣 {n['title']}" + (f"\n{n['body']}" if (n.get("body") or "").strip() else "")
    if n.get("starts_at") and n.get("ends_at"):
        text += f"\nWhen: {when(_parse(n['starts_at']), _parse(n['ends_at']))}"
    h = hashlib.sha1(text.encode()).hexdigest()[:10]
    _queue(conn, f"notice-{nid}:{h}", "notice", text)          # saving the same text again doesn't repost


def post_text(conn, text: str) -> None:
    text = text.strip()[:3500]
    _queue(conn, f"free:{_iso(_now())}:{hashlib.sha1(text.encode()).hexdigest()[:8]}", "free", "📣 " + text)


def plan(conn, now=None) -> None:
    """Add the automatic posts that are due: the evening-before reminder, and 'all back' once the
    announced window is over AND its public services really answer again. No network here."""
    now = now or _now()
    for r in conn.execute("SELECT * FROM maintenance_windows WHERE announce=1"):
        w = dict(r)
        try:
            w["service_ids"] = json.loads(w.get("service_ids") or "[]")
            w["host_ids"] = json.loads(w.get("host_ids") or "[]")
        except ValueError:
            continue
        sent = _first_post(conn, w["id"])
        if not sent:
            continue
        start, end = _parse(w["starts_at"]), _parse(w["ends_at"])
        made = _parse(w.get("announced_at") or w.get("created_at")) or now
        if w["state"] == "planned" and start and start - made >= REMINDER_MIN_LEAD:
            eve = _local(start) - timedelta(days=1)
            due = eve.replace(hour=REMINDER_HOUR, minute=0, second=0, microsecond=0)
            _queue(conn, f"win-{w['id']}:reminder:{w['starts_at']}", "reminder", window_text(conn, w, "reminder"),
                   due=due.astimezone(timezone.utc), ref=w["id"])
        if w["state"] == "done" and end and now - end < timedelta(days=1):
            from . import planned
            svc = planned.covered_services(conn, w)
            pub = [r2[0] for r2 in conn.execute(f"SELECT monitor_status FROM services WHERE id IN ({','.join('?' * len(svc))}) AND public=1", svc)] if svc else []
            if pub and all(s == "up" for s in pub):
                _queue(conn, f"win-{w['id']}:back", "back", window_text(conn, w, "back"), ref=w["id"])
    conn.commit()


def _night(now) -> bool:
    h = _local(now).hour
    return h >= NIGHT[0] or h < NIGHT[1]


def flush(now=None) -> int:
    """Send what's due (monitor loop, once a minute). Returns how many went out."""
    if not _flush_lock.acquire(blocking=False):
        return 0                                 # another flush is sending right now
    try:
        return _flush(now)
    finally:
        _flush_lock.release()


def _flush(now=None) -> int:
    from . import problems
    now = now or _now()
    with get_conn() as conn:
        if not is_on(conn):
            return 0
        plan(conn, now)
        cid = settings(conn)["channel_id"]
        day = _iso(now - timedelta(days=1))
        sent_n = 0
        for row in conn.execute("SELECT * FROM announce_outbox WHERE state='pending' AND due_at <= ? ORDER BY id", (_iso(now),)).fetchall():
            r = dict(row)
            if r["kind"] == "reminder":
                w = conn.execute("SELECT starts_at, state FROM maintenance_windows WHERE id=?", (r["ref_window"],)).fetchone()
                if not w or w["state"] != "planned" or (_parse(w["starts_at"]) or now) <= now:
                    conn.execute("UPDATE announce_outbox SET state='missed' WHERE id=?", (r["id"],)); conn.commit()
                    problems.note("announce", "missed", "An announcement reminder was missed",
                                  "Boltarr was off when it was due and the maintenance has started.", key="announce:missed")
                    continue
            if r["kind"] in AUTO_KINDS and conn.execute(
                    "SELECT COUNT(*) FROM announce_outbox WHERE state='sent' AND kind IN ('reminder','back') AND sent_at >= ?",
                    (day,)).fetchone()[0] >= MAX_AUTO_PER_DAY:
                conn.execute("UPDATE announce_outbox SET state='held' WHERE id=?", (r["id"],)); conn.commit()
                problems.note("announce", "held", "Announcements held back", f"More than {MAX_AUTO_PER_DAY} automatic posts in a day.",
                              key="announce:held")
                continue
            conn.execute("UPDATE announce_outbox SET state='sending', tries=tries+1 WHERE id=?", (r["id"],)); conn.commit()
            silent = r["kind"] in ("back", "edit", "test") or _night(now)
            if r["kind"] == "edit":
                ok, res = _call("editMessageText", {"chat_id": cid, "message_id": r["edit_of"], "text": _html(r["text"]),
                                                    "parse_mode": "HTML", "disable_web_page_preview": True})
            else:
                ok, res = _call("sendMessage", {"chat_id": cid, "text": _html(r["text"]), "parse_mode": "HTML",
                                                "disable_web_page_preview": True, "disable_notification": silent})
            if ok:
                conn.execute("UPDATE announce_outbox SET state='sent', sent_at=?, tg_msg_id=?, last_error=NULL WHERE id=?",
                             (_iso(now), (res or {}).get("message_id") if isinstance(res, dict) else None, r["id"]))
                sent_n += 1
                conn.commit()
                problems.resolve("announce")             # a post went out: every announcement problem is over
            else:
                give_up = r["tries"] + 1 >= MAX_TRIES
                conn.execute("UPDATE announce_outbox SET state=?, last_error=?, due_at=? WHERE id=?",
                             ("failed" if give_up else "pending", str(res)[:300], _iso(now + timedelta(minutes=5 * (r["tries"] + 1))), r["id"]))
                conn.commit()                            # before Problems writes (it uses its own connection)
                problems.note("announce", "send", "Announcements aren't going out. People in your channel aren't getting updates.",
                              str(res), key="announce:send", big=True)
            conn.commit()
        return sent_n


def recover_after_restart() -> None:
    """A post found 'sending' when Boltarr starts may or may not have reached Telegram: never resend
    it (that could post twice); tell the owner instead."""
    from . import problems
    with get_conn() as conn:
        n = conn.execute("UPDATE announce_outbox SET state='unknown' WHERE state='sending'").rowcount
        conn.commit()
    if n:
        problems.note("announce", "unknown", "An announcement may not have gone out",
                      "Boltarr stopped while posting it. Check the channel, and post it again if it isn't there.", key="announce:unknown")


def _html(text: str) -> str:
    import html
    lines = text.split("\n")
    return "\n".join([f"<b>{html.escape(lines[0])}</b>", *map(html.escape, lines[1:])])


def recent(conn, limit=10) -> list[dict]:
    return [dict(r) for r in conn.execute("SELECT id, kind, text, state, due_at, sent_at, last_error FROM announce_outbox "
                                          "ORDER BY id DESC LIMIT ?", (limit,))]
