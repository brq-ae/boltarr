"""Boltarr public status page — receiver + hardened server.

Boltarr (internal) pushes a sanitized payload to POST /push over the LAN,
authenticated with a shared bearer token. Visitors get a read-only page (GET /)
that renders the latest payload from GET /data.

Section visibility (Services / Hosts / Networking) is Public or Private, set from
the admin panel. Private sections are pushed here but only ever served to an
authenticated admin — an anonymous /data response never contains them. The app
is designed to be safe when exposed to the internet; see README (Hardening).
"""
import asyncio
import base64
import calendar
import hashlib
import hmac
import json
import os
import secrets
import sqlite3
import time
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

from fastapi import FastAPI, Header, HTTPException, Request
from fastapi.responses import HTMLResponse, JSONResponse, PlainTextResponse, Response

# ── Config (all from env; secrets live in .env, never committed) ───────────────
TOKEN          = os.environ.get("STATUS_TOKEN", "")
ADMIN_PASSWORD = os.environ.get("STATUS_ADMIN_PASSWORD", "")
STATE_FILE     = Path(os.environ.get("STATE_FILE", "/data/state.json"))
DB_FILE        = Path(os.environ.get("DB_FILE", "/data/statuspage.db"))
SESSION_TTL    = int(os.environ.get("STATUS_SESSION_TTL", str(30 * 24 * 3600)))  # 30 days
# Secure cookies require HTTPS. Keep the default TRUE for internet exposure; set
# STATUS_COOKIE_SECURE=false only for local http testing.
COOKIE_SECURE  = os.environ.get("STATUS_COOKIE_SECURE", "true").lower() not in ("0", "false", "no")
# Only trust X-Forwarded-For if you run behind a proxy you control (else an
# attacker can spoof it to dodge the login rate limit).
TRUST_PROXY    = os.environ.get("TRUST_PROXY", "false").lower() in ("1", "true", "yes")
# Boltarr pushes straight over the LAN, never through a reverse proxy. A /push
# that arrives via a proxy (it carries forwarding headers) came from outside, so
# it's refused even with a valid token. Set true only if your push really does
# go through a proxy.
PUSH_VIA_PROXY = os.environ.get("STATUS_PUSH_VIA_PROXY", "false").lower() in ("1", "true", "yes")
_PROXY_HEADERS = ("x-forwarded-for", "x-real-ip", "forwarded", "x-forwarded-host", "x-forwarded-proto")

COOKIE_NAME = "boltarr_session"
SECTIONS    = ("services", "hosts", "networking")
BASE_DIR    = Path(__file__).parent
STATIC_DIR  = BASE_DIR / "static"

# No interactive/API docs surface on a public box.
app = FastAPI(title="Boltarr Status Page", docs_url=None, redoc_url=None, openapi_url=None)


# ── Storage: SQLite for admin-owned settings; JSON blob for the last push ──────
def _db() -> sqlite3.Connection:
    DB_FILE.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(DB_FILE)
    conn.row_factory = sqlite3.Row
    return conn


def init_db() -> None:
    with _db() as c:
        c.execute("CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)")
        for k, v in {"vis_services": "public", "vis_hosts": "private",
                     "vis_networking": "private"}.items():
            c.execute("INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)", (k, v))
        if not c.execute("SELECT 1 FROM settings WHERE key='session_secret'").fetchone():
            c.execute("INSERT INTO settings (key, value) VALUES ('session_secret', ?)",
                      (secrets.token_hex(32),))
        c.execute("""CREATE TABLE IF NOT EXISTS announcements (
            id         INTEGER PRIMARY KEY AUTOINCREMENT,
            severity   TEXT    NOT NULL DEFAULT 'info',
            title      TEXT    NOT NULL,
            body       TEXT    NOT NULL DEFAULT '',
            starts_at  TEXT,
            ends_at    TEXT,
            enabled    INTEGER NOT NULL DEFAULT 1,
            created_at TEXT    NOT NULL DEFAULT (datetime('now'))
        )""")
        c.execute("""CREATE TABLE IF NOT EXISTS events (
            id          INTEGER PRIMARY KEY AUTOINCREMENT,
            title       TEXT    NOT NULL,
            body        TEXT    NOT NULL DEFAULT '',
            severity    TEXT    NOT NULL DEFAULT 'maintenance',
            recurrence  TEXT    NOT NULL DEFAULT 'once',
            start_time  TEXT    NOT NULL DEFAULT '00:00',
            end_time    TEXT    NOT NULL DEFAULT '00:00',
            once_date   TEXT,
            weekdays    TEXT,
            month_days  TEXT,
            nth         INTEGER,
            nth_weekday INTEGER,
            until_date  TEXT,
            affects     TEXT    NOT NULL DEFAULT '',
            on_calendar INTEGER NOT NULL DEFAULT 1,
            enabled     INTEGER NOT NULL DEFAULT 1,
            created_at  TEXT    NOT NULL DEFAULT (datetime('now'))
        )""")
        # Migrate older DBs that predate automated-maintenance windows.
        ecols = {r[1] for r in c.execute("PRAGMA table_info(events)")}
        if "affects" not in ecols:
            c.execute("ALTER TABLE events ADD COLUMN affects TEXT NOT NULL DEFAULT ''")
        if "on_calendar" not in ecols:
            c.execute("ALTER TABLE events ADD COLUMN on_calendar INTEGER NOT NULL DEFAULT 1")
        c.commit()


def get_setting(key: str, default: str | None = None) -> str | None:
    with _db() as c:
        row = c.execute("SELECT value FROM settings WHERE key=?", (key,)).fetchone()
        return row["value"] if row else default


def set_setting(key: str, value: str) -> None:
    with _db() as c:
        c.execute("INSERT INTO settings (key, value) VALUES (?, ?) "
                  "ON CONFLICT(key) DO UPDATE SET value=excluded.value", (key, value))
        c.commit()


def get_visibility() -> dict:
    return {s: get_setting(f"vis_{s}", "private") for s in SECTIONS}


def set_visibility(vis: dict) -> None:
    for s in SECTIONS:
        if vis.get(s) in ("public", "private"):
            set_setting(f"vis_{s}", vis[s])


# ── Branding (all admin-configurable; generic defaults, never brand-specific) ──
# Keys map to CSS vars / header text on the page. A blank logo falls back to the
# bundled Boltarr logo; a blank name falls back to "Service Status".
BRANDING_KEYS = {
    "brand_name": "", "brand_tagline": "", "footer_text": "Powered by Boltarr",
    "logo": "", "favicon": "", "font": "system",
    "color_accent": "#eab308", "color_bg": "#0a0c11", "color_surface": "#14161f",
    "color_op": "#3fb950", "color_down": "#f85149",
    "color_maint": "#f59e0b", "color_unknown": "#7d8590",
    "grad_from": "", "grad_mid": "", "grad_to": "",
}


def get_branding() -> dict:
    return {k: (get_setting(k) or default) for k, default in BRANDING_KEYS.items()}


FONTS = ("system", "inter", "cairo")   # bundled in static/fonts (SIL OFL 1.1)


def set_branding(data: dict) -> None:
    for k in BRANDING_KEYS:
        if k in data and data[k] is not None:
            if k == "font" and data[k] not in FONTS:
                continue
            if k in ("logo", "favicon") and data[k] and (
                    not str(data[k]).startswith("data:image/") or len(str(data[k])) > 750_000):
                continue
            set_setting(k, str(data[k]))


# ── Display (which uptime windows the cards show) ──────────────────────────────
DISPLAY_DEFAULTS = {"uptime_window": "24h", "bar_period": "24h"}
_WINDOWS = ("1h", "24h", "7d", "30d")


def get_display() -> dict:
    return {k: (get_setting(k) or v) for k, v in DISPLAY_DEFAULTS.items()}


def set_display(data: dict) -> None:
    for k in DISPLAY_DEFAULTS:
        if data.get(k) in _WINDOWS:
            set_setting(k, data[k])


# ── Announcements (banner) ─────────────────────────────────────────────────────
SEVERITIES = ("info", "maintenance", "critical")
_SEV_ORDER = {"critical": 0, "maintenance": 1, "info": 2}


def _epoch(iso: str | None) -> float | None:
    if not iso:
        return None
    try:
        return datetime.fromisoformat(iso.strip().replace("Z", "+00:00")).timestamp()
    except Exception:
        return None


def _ann_status(row, now: float) -> str:
    if not row["enabled"]:
        return "disabled"
    starts, ends = _epoch(row["starts_at"]), _epoch(row["ends_at"])
    if starts and starts > now:
        return "scheduled"
    if ends and now >= ends:
        return "expired"
    return "active"


def list_announcements() -> list[dict]:
    now = time.time()
    with _db() as c:
        rows = c.execute("SELECT * FROM announcements "
                         "ORDER BY COALESCE(starts_at, created_at) DESC, id DESC").fetchall()
    out = []
    for r in rows:
        d = dict(r)
        d["enabled"] = bool(r["enabled"])
        d["status"] = _ann_status(r, now)
        out.append(d)
    return out


def active_announcements() -> list[dict]:
    items = [a for a in list_announcements() if a["status"] == "active"]
    items.sort(key=lambda a: _SEV_ORDER.get(a["severity"], 3))
    return [{"severity": a["severity"], "title": a["title"], "body": a["body"]} for a in items]


def _clean_ann(body: dict):
    severity = body.get("severity")
    if severity not in SEVERITIES:
        severity = "info"
    title = (body.get("title") or "").strip()
    if not title:
        raise HTTPException(status_code=400, detail="title required")
    text = (body.get("body") or "").strip()
    starts = (body.get("starts_at") or "").strip() or None
    ends = (body.get("ends_at") or "").strip() or None
    for v in (starts, ends):
        if v and _epoch(v) is None:
            raise HTTPException(status_code=400, detail="invalid datetime")
    enabled = 1 if body.get("enabled", True) else 0
    return severity, title, text, starts, ends, enabled


# ── Maintenance calendar (recurring + one-off events) ──────────────────────────
RECURRENCES = ("once", "daily", "weekly", "monthly_date", "monthly_nth")
_WD = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]     # Python weekday(): Mon=0
_ORD = {1: "First", 2: "Second", 3: "Third", 4: "Fourth", -1: "Last"}


def _tz():
    name = get_setting("timezone") or os.environ.get("TZ") or "UTC"
    try:
        return ZoneInfo(name), name
    except Exception:
        return ZoneInfo("UTC"), "UTC"


def _hm(s: str):
    try:
        h, m = str(s).split(":")
        return int(h), int(m)
    except Exception:
        return 0, 0


def _csv_ints(s):
    out = []
    for part in (s or "").split(","):
        part = part.strip()
        if part.lstrip("-").isdigit():
            out.append(int(part))
    return out


def _all_events():
    """Calendar announcements. Old automated windows (`affects` set, retired in Boltarr Bundle 3)
    stay in the database (a rollback still works) but are skipped by every read."""
    with _db() as c:
        return [dict(r) for r in c.execute("SELECT * FROM events WHERE COALESCE(affects, '') = '' ORDER BY id")]


def _old_automated_count() -> int:
    with _db() as c:
        return c.execute("SELECT COUNT(*) FROM events WHERE COALESCE(affects, '') != ''").fetchone()[0]


def _calendar_events():
    """Events that belong on the public calendar (announced maintenance). Automated
    windows (on_calendar=0) drive the amber relabel only and never show publicly."""
    return [ev for ev in _all_events() if ev.get("on_calendar", 1)]


def _fires_on(ev: dict, d: date) -> bool:
    """Does this event's rule fire on calendar date d (in the configured zone)?"""
    if ev["until_date"]:
        try:
            if d > date.fromisoformat(ev["until_date"]):
                return False
        except Exception:
            pass
    rec = ev["recurrence"]
    if rec == "once":
        return ev["once_date"] == d.isoformat()
    if rec == "daily":
        return True
    if rec == "weekly":
        return d.weekday() in _csv_ints(ev["weekdays"])
    if rec == "monthly_date":
        return d.day in _csv_ints(ev["month_days"])
    if rec == "monthly_nth":
        if ev["nth_weekday"] is None or d.weekday() != ev["nth_weekday"]:
            return False
        same = [x for x in range(1, calendar.monthrange(d.year, d.month)[1] + 1)
                if date(d.year, d.month, x).weekday() == d.weekday()]
        if ev["nth"] == -1:
            return d.day == same[-1]
        idx = (ev["nth"] or 0) - 1
        return 0 <= idx < len(same) and d.day == same[idx]
    return False


def _occurrences(ev: dict, start_utc: datetime, end_utc: datetime, tzinfo):
    """Concrete (start_utc, end_utc) occurrences overlapping [start_utc, end_utc)."""
    out = []
    d = start_utc.astimezone(tzinfo).date() - timedelta(days=1)
    last = end_utc.astimezone(tzinfo).date() + timedelta(days=1)
    sh, sm = _hm(ev["start_time"])
    eh, em = _hm(ev["end_time"])
    while d <= last:
        if _fires_on(ev, d):
            s = datetime(d.year, d.month, d.day, sh, sm, tzinfo=tzinfo)
            e = datetime(d.year, d.month, d.day, eh, em, tzinfo=tzinfo)
            if e <= s:
                e += timedelta(days=1)          # window crosses midnight
            su, eu = s.astimezone(timezone.utc), e.astimezone(timezone.utc)
            if eu > start_utc and su < end_utc:
                out.append((su, eu))
        d += timedelta(days=1)
    return out


def _next_occurrence(ev: dict, tzinfo):
    now = datetime.now(timezone.utc)
    for su, eu in _occurrences(ev, now, now + timedelta(days=400), tzinfo):
        if eu > now:
            return su
    return None


def _event_summary(ev: dict) -> str:
    rec = ev["recurrence"]
    if rec == "once":
        base = f'Once · {ev["once_date"] or "?"}'
    elif rec == "daily":
        base = "Daily"
    elif rec == "weekly":
        base = "Weekly (" + ", ".join(_WD[w] for w in _csv_ints(ev["weekdays"]) if 0 <= w < 7) + ")"
    elif rec == "monthly_date":
        base = "Monthly (day " + ", ".join(str(x) for x in _csv_ints(ev["month_days"])) + ")"
    elif rec == "monthly_nth":
        wd = ev["nth_weekday"]
        base = f'{_ORD.get(ev["nth"], "?")} {_WD[wd] if wd is not None and 0 <= wd < 7 else "?"}'
    else:
        base = rec
    return f'{base} · {ev["start_time"]}–{ev["end_time"]}'


def _when_str(su: datetime, eu: datetime, tzinfo) -> str:
    s, e = su.astimezone(tzinfo), eu.astimezone(tzinfo)
    return f'{s.strftime("%a, %b ")}{s.day} · {s.strftime("%H:%M")}–{e.strftime("%H:%M")}'


def _next_str(ev: dict, tzinfo):
    n = _next_occurrence(ev, tzinfo)
    if not n:
        return None
    loc = n.astimezone(tzinfo)
    return f'{loc.strftime("%b ")}{loc.day}'


def _active_events(tzinfo):
    now = datetime.now(timezone.utc)
    active = []
    for ev in _calendar_events():
        if not ev["enabled"]:
            continue
        for su, eu in _occurrences(ev, now - timedelta(days=2), now + timedelta(minutes=1), tzinfo):
            if su <= now < eu:
                active.append((ev, eu))
                break
    return active


def _boltarr_windows(visible=None):
    """Planned maintenance from Boltarr (R-22), as [(start_utc, end_utc, window)].
    Planned in Boltarr, read-only here. With `visible` (a set of sections), only the
    windows that touch an item in one of those sections — a window over private
    items stays private."""
    sect_of = {it.get("key"): s for s in SECTIONS for it in STATE.get(s, []) if isinstance(it, dict)}
    out = []
    for w in STATE.get("maintenance_windows") or []:
        if not isinstance(w, dict):
            continue
        su, eu = _parse_ts(w.get("start")), _parse_ts(w.get("end"))
        if not su or not eu or eu <= su:
            continue
        keys = [k for k in (w.get("affects") or []) if isinstance(k, str)]
        if visible is not None and not any(sect_of.get(k) in visible for k in keys):
            continue
        out.append((su, eu, {"title": str(w.get("title") or "Maintenance")[:100],
                             "body": str(w.get("note") or "")[:500], "affects": keys}))
    return out


def _ends_str(su: datetime, eu: datetime, tzinfo) -> str:
    """'03:00', or 'Sat 03:00' when it ends on a later day."""
    s, e = su.astimezone(tzinfo), eu.astimezone(tzinfo)
    return e.strftime("%H:%M") if s.date() == e.date() else e.strftime("%a %H:%M")


def maintenance_view(tzinfo, tzname, visible=None) -> dict:
    now = datetime.now(timezone.utc)
    active = [{"title": ev["title"], "body": ev["body"], "severity": ev["severity"],
               "ends": eu.astimezone(tzinfo).strftime("%H:%M")}
              for ev, eu in _active_events(tzinfo)]
    upcoming = []
    for ev in _calendar_events():
        if not ev["enabled"]:
            continue
        for su, eu in _occurrences(ev, now, now + timedelta(days=90), tzinfo):
            if su > now:
                upcoming.append((su, {"title": ev["title"], "severity": ev["severity"],
                                      "when": _when_str(su, eu, tzinfo)}))
    for su, eu, w in _boltarr_windows(visible):
        if su <= now < eu:
            active.append({"title": w["title"], "body": w["body"], "severity": "maintenance",
                           "ends": _ends_str(now, eu, tzinfo)})
        elif now < su < now + timedelta(days=90):
            s = su.astimezone(tzinfo)
            upcoming.append((su, {"title": w["title"], "body": w["body"], "severity": "maintenance",
                                  "when": f'{s.strftime("%a, %b ")}{s.day} · {s.strftime("%H:%M")}–'
                                          f'{_ends_str(su, eu, tzinfo)}'}))
    upcoming.sort(key=lambda x: x[0])
    return {"active": active, "upcoming": [u for _, u in upcoming[:12]], "tz": tzname}


def _event_banners(tzinfo, visible=None):
    out = []
    for ev, eu in _active_events(tzinfo):
        ends = eu.astimezone(tzinfo).strftime("%H:%M")
        tail = f"In progress until {ends}."
        body = f'{ev["body"]} {tail}'.strip() if ev["body"] else tail
        out.append({"severity": ev["severity"], "title": ev["title"], "body": body})
    now = datetime.now(timezone.utc)
    for su, eu, w in _boltarr_windows(visible):
        if su <= now < eu:
            tail = f"In progress until {_ends_str(now, eu, tzinfo)}."
            out.append({"severity": "maintenance", "title": w["title"],
                        "body": f'{w["body"]} {tail}'.strip() if w["body"] else tail})
    return out


def _merge_banners(*groups):
    items = [x for g in groups for x in g]
    items.sort(key=lambda x: _SEV_ORDER.get(x["severity"], 3))
    return items


_KEY_RE = __import__("re").compile(r"^(svc|host)-\d+$")


def _clean_event(b: dict):
    # Boltarr Bundle 3 (R-25): the old "automated maintenance" windows (events with `affects`) are
    # retired — maintenance that relabels services is planned in Boltarr (Services → Maintenance)
    # and pushed here. Only public calendar announcements are saved now; `affects` is ignored.
    affects, on_calendar = "", 1
    title = (b.get("title") or "").strip()
    if not title:
        raise HTTPException(status_code=400, detail="title required")
    severity = b.get("severity") if b.get("severity") in SEVERITIES else "maintenance"
    rec = b.get("recurrence") if b.get("recurrence") in RECURRENCES else "once"
    st = (b.get("start_time") or "00:00").strip()
    en = (b.get("end_time") or "00:00").strip()
    for t in (st, en):
        h, m = _hm(t)
        if not (0 <= h < 24 and 0 <= m < 60):
            raise HTTPException(status_code=400, detail="invalid time")
    once_date = (b.get("once_date") or "").strip() or None
    weekdays = (b.get("weekdays") or "").strip() or None
    month_days = (b.get("month_days") or "").strip() or None
    nth = b.get("nth")
    nth = int(nth) if str(nth).lstrip("-").isdigit() else None
    nth_wd = b.get("nth_weekday")
    nth_wd = int(nth_wd) if str(nth_wd).isdigit() else None
    until_date = (b.get("until_date") or "").strip() or None
    if rec == "once" and not once_date:
        raise HTTPException(status_code=400, detail="date required")
    if rec == "weekly" and not _csv_ints(weekdays):
        raise HTTPException(status_code=400, detail="weekdays required")
    if rec == "monthly_date" and not _csv_ints(month_days):
        raise HTTPException(status_code=400, detail="days required")
    if rec == "monthly_nth" and (nth is None or nth_wd is None):
        raise HTTPException(status_code=400, detail="ordinal + weekday required")
    for ds in (once_date, until_date):
        if ds:
            try:
                date.fromisoformat(ds)
            except Exception:
                raise HTTPException(status_code=400, detail="invalid date")
    enabled = 1 if b.get("enabled", True) else 0
    return (title, (b.get("body") or "").strip(), severity, rec, st, en,
            once_date, weekdays, month_days, nth, nth_wd, until_date,
            affects, on_calendar, enabled)


# ── Sessions: stateless HMAC-signed cookie (stdlib only) ───────────────────────
def _b64e(b: bytes) -> str:
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode()


def _b64d(s: str) -> bytes:
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def _secret() -> bytes:
    env = os.environ.get("STATUS_SESSION_SECRET", "")
    if env:
        return hashlib.sha256(env.encode()).digest()
    return bytes.fromhex(get_setting("session_secret"))  # persisted random fallback


def _sign(body: str) -> str:
    return _b64e(hmac.new(_secret(), body.encode(), hashlib.sha256).digest())


def make_session() -> str:
    payload = {"iat": int(time.time()), "exp": int(time.time()) + SESSION_TTL}
    body = _b64e(json.dumps(payload, separators=(",", ":")).encode())
    return f"{body}.{_sign(body)}"


def verify_session(token: str) -> bool:
    if not token or token.count(".") != 1:
        return False
    body, sig = token.split(".")
    if not hmac.compare_digest(sig, _sign(body)):
        return False
    try:
        return int(json.loads(_b64d(body)).get("exp", 0)) > int(time.time())
    except Exception:
        return False


def csrf_for(token: str) -> str:
    # Deterministic CSRF token bound to the session cookie (double-submit).
    return _b64e(hmac.new(_secret(), f"csrf:{token}".encode(), hashlib.sha256).digest())


def is_admin(request: Request) -> bool:
    return verify_session(request.cookies.get(COOKIE_NAME, ""))


def _guard(request: Request, x_csrf: str) -> None:
    """Require a valid admin session and a matching CSRF token."""
    if not is_admin(request):
        raise HTTPException(status_code=401, detail="unauthorized")
    if not hmac.compare_digest(x_csrf, csrf_for(request.cookies.get(COOKIE_NAME, ""))):
        raise HTTPException(status_code=403, detail="bad csrf")


async def _json(request: Request) -> dict:
    try:
        return await request.json()
    except Exception:
        raise HTTPException(status_code=400, detail="invalid json")


# ── Login brute-force limiter (in-memory) ──────────────────────────────────────
_ATTEMPTS: dict[str, list[float]] = {}
_MAX_FAILS = 8       # failures within the window before lockout
_WINDOW    = 600     # 10 min sliding window
_LOCKOUT   = 900     # 15 min lock once tripped


_GLOBAL_MAX = 200    # failures from everyone within the window before all logins pause
_ATTEMPTS_MAX = 10000


def _client_ip(request: Request) -> str:
    if TRUST_PROXY:
        xff = request.headers.get("x-forwarded-for", "")
        if xff:
            # The proxy APPENDS the address it saw, so the right-most entry is the
            # real client; anything to its left was sent by the client itself.
            return xff.split(",")[-1].strip()
    return request.client.host if request.client else "?"


def _locked_for(ip: str) -> float:
    now = time.time()
    fails = [t for t in _ATTEMPTS.get(ip, []) if now - t < _LOCKOUT]
    if fails:
        _ATTEMPTS[ip] = fails
    else:
        _ATTEMPTS.pop(ip, None)
    recent = [t for t in fails if now - t < _WINDOW]
    if len(recent) >= _MAX_FAILS:
        return _LOCKOUT - (now - min(recent))
    everyone = [t for ts in _ATTEMPTS.values() for t in ts if now - t < _WINDOW]
    if len(everyone) >= _GLOBAL_MAX:      # many addresses guessing at once
        return _WINDOW - (now - min(everyone))
    return 0.0


def _record_fail(ip: str) -> None:
    if len(_ATTEMPTS) >= _ATTEMPTS_MAX:   # keep memory bounded: drop the stalest
        now = time.time()
        for k in [k for k, ts in _ATTEMPTS.items() if not ts or now - ts[-1] > _WINDOW]:
            _ATTEMPTS.pop(k, None)
        if len(_ATTEMPTS) >= _ATTEMPTS_MAX:
            _ATTEMPTS.pop(next(iter(_ATTEMPTS)))
    _ATTEMPTS.setdefault(ip, []).append(time.time())


# ── Security headers on every response ─────────────────────────────────────────
_CSP = ("default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; "
        "connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'")


@app.middleware("http")
async def security_headers(request: Request, call_next):
    resp = await call_next(request)
    resp.headers["Content-Security-Policy"] = _CSP
    resp.headers["X-Content-Type-Options"] = "nosniff"
    resp.headers["X-Frame-Options"] = "DENY"
    resp.headers["Referrer-Policy"] = "no-referrer"
    resp.headers["Permissions-Policy"] = "geolocation=(), microphone=(), camera=(), payment=(), usb=()"
    resp.headers["Cross-Origin-Opener-Policy"] = "same-origin"
    resp.headers["Cross-Origin-Resource-Policy"] = "same-origin"
    if COOKIE_SECURE:  # only meaningful over HTTPS
        resp.headers["Strict-Transport-Security"] = "max-age=31536000; includeSubDomains"
    return resp


# ── Pushed payload (blob) ──────────────────────────────────────────────────────
def load_state() -> dict:
    if STATE_FILE.exists():
        try:
            return json.loads(STATE_FILE.read_text())
        except Exception:
            pass
    return {"updated_at": None, "title": "Service Status",
            "services": [], "hosts": [], "networking": [], "announcements": []}


STATE = load_state()


@app.on_event("startup")
def _startup() -> None:
    init_db()
    n = _old_automated_count()
    if n:
        print(f"[status] {n} old automated-maintenance window(s) are no longer used. "
              "Re-create them in Boltarr → Services → 🗓 Maintenance.")


# ── Endpoints ──────────────────────────────────────────────────────────────────
# Biggest update Boltarr may push (F-27: was 512 KB, which ~75 public items outgrew).
# Only reachable on the LAN and with the token.
PUSH_MAX = 4 * 1024 * 1024


@app.post("/push")
async def push(request: Request, authorization: str = Header(default="")):
    if not PUSH_VIA_PROXY and any(h in request.headers for h in _PROXY_HEADERS):
        raise HTTPException(status_code=403, detail="push is LAN-only")
    if not TOKEN or not hmac.compare_digest(authorization, f"Bearer {TOKEN}"):
        raise HTTPException(status_code=401, detail="unauthorized")
    body = await request.body()
    if len(body) > PUSH_MAX:
        raise HTTPException(status_code=413, detail="payload too large")
    global STATE
    try:
        STATE = json.loads(body)
    except Exception:
        raise HTTPException(status_code=400, detail="invalid json")
    # Anchor for reconstructing each tick slot's clock time (bars are built by
    # Boltarr ending "now" ≈ this receive time). Kept server-side only.
    STATE["_pushed_at"] = datetime.now(timezone.utc).isoformat()
    STATE_FILE.parent.mkdir(parents=True, exist_ok=True)
    STATE_FILE.write_text(json.dumps(STATE))
    return {"ok": True}


_TICK_SECS = {"1h": 3600, "24h": 86400, "7d": 7 * 86400, "30d": 30 * 86400}


def _relabel_windows():
    """Retired (Boltarr Bundle 3): only Boltarr's pushed windows relabel items now."""
    return []


def _overlaps_window(evs, lo, hi, tzinfo):
    """True if [lo, hi] touches any occurrence of any window in evs. A zero-width
    range (lo == hi) is an instant check (window covers that moment). A Boltarr
    window (R-22) is {"_span": (start, end)}."""
    for ev in evs:
        spans = [ev["_span"]] if "_span" in ev else \
            _occurrences(ev, lo - timedelta(days=1), hi + timedelta(days=1), tzinfo)
        for su, eu in spans:
            if lo == hi:
                if su <= lo < eu:
                    return True
            elif eu > lo and su < hi:
                return True
    return False


def _annotate_maintenance(out: dict, tzinfo) -> None:
    """Mark items/ticks/incidents that fall inside an automated-maintenance window
    so the page can paint them amber. Never hides or recounts anything — the dip
    stays true, only its reason is labelled."""
    wins = _relabel_windows() + [{"_span": (su, eu), "affects": ",".join(w["affects"])}
                                 for su, eu, w in _boltarr_windows()]
    if not wins:
        return
    # These lists are shared references into STATE — copy before tagging so the
    # amber flags never persist past the live window into the stored payload.
    import copy
    for sect in SECTIONS:
        if out.get(sect):
            out[sect] = copy.deepcopy(out[sect])
    if out.get("incidents"):
        out["incidents"] = copy.deepcopy(out["incidents"])
    by_key: dict[str, list] = {}
    for ev in wins:
        for k in (ev["affects"] or "").split(","):
            k = k.strip()
            if k:
                by_key.setdefault(k, []).append(ev)
    now = datetime.now(timezone.utc)
    anchor = _parse_ts(STATE.get("_pushed_at")) or now
    key_of = {}   # (name, section) -> key, for incidents from older Boltarr (no key)
    for sect in SECTIONS:
        for it in out.get(sect, []):
            key_of[(it.get("name"), sect)] = it.get("key")
            evs = by_key.get(it.get("key"))
            if not evs:
                continue
            if it.get("status") == "down" and _overlaps_window(evs, now, now, tzinfo):
                it["maintenance"] = True
            for inc in it.get("incidents") or []:
                st = _parse_ts(inc.get("start"))
                if st and _overlaps_window(evs, st, st, tzinfo):
                    inc["maintenance"] = True
            for wk, arr in (it.get("ticks") or {}).items():
                secs = _TICK_SECS.get(wk)
                if not secs or not arr:
                    continue
                slot = secs / len(arr)
                for i, d in enumerate(arr):
                    if not isinstance(d, dict):
                        continue
                    s0 = anchor - timedelta(seconds=secs - i * slot)
                    if _overlaps_window(evs, s0, s0 + timedelta(seconds=slot), tzinfo):
                        d["maint"] = True
    for inc in out.get("incidents", []):
        evs = by_key.get(inc.get("key") or key_of.get((inc.get("name"), inc.get("section", "services"))))
        st = _parse_ts(inc.get("start"))
        if evs and st and _overlaps_window(evs, st, st, tzinfo):
            inc["maintenance"] = True


def _parse_ts(s):
    if not s:
        return None
    try:
        return datetime.fromisoformat(str(s).replace("Z", "+00:00"))
    except Exception:
        return None


STALE_DEFAULT = 5    # minutes, when Boltarr didn't say (older Boltarr)


def _staleness(now: datetime | None = None) -> dict | None:
    """F-27: {"minutes": N} when Boltarr's last update is older than its
    stale_after_minutes — the page then warns that it may be out of date."""
    pushed = _parse_ts(STATE.get("_pushed_at"))
    if not pushed:
        return None
    try:
        limit = min(1440, max(1, int(STATE.get("stale_after_minutes") or STALE_DEFAULT)))
    except Exception:
        limit = STALE_DEFAULT
    age = ((now or datetime.now(timezone.utc)) - pushed).total_seconds()
    if age < limit * 60:
        return None
    return {"minutes": int(age // 60), "since": STATE.get("_pushed_at")}


@app.get("/data")
def data(request: Request):
    admin = is_admin(request)
    vis = get_visibility()
    visible = set(SECTIONS) if admin else {s for s in SECTIONS if vis[s] == "public"}
    tzinfo, tzname = _tz()
    out = {
        "updated_at": STATE.get("updated_at"),
        "title": STATE.get("title", "Service Status"),
        "announcements": _merge_banners(active_announcements(), _event_banners(tzinfo, visible)),
        "maintenance": maintenance_view(tzinfo, tzname, visible),
        "branding": get_branding(),
        "display": get_display(),
        "timezone": tzname,   # so the page renders incident times in the page's zone
        "admin": admin,
    }
    stale = _staleness()
    if stale:
        out["stale"] = stale
    # A private section is simply absent from an anonymous response.
    for s in SECTIONS:
        out[s] = STATE.get(s, []) if (admin or vis[s] == "public") else []
    # Incidents inherit their section's visibility (a private host's outage
    # never shows to the public).
    out["incidents"] = [i for i in STATE.get("incidents", [])
                        if admin or vis.get(i.get("section", "services"), "public") == "public"]
    # "Clear past incidents" sets a cutoff — hide resolved incidents that ended
    # before it; ongoing ones and anything newer stay.
    since = _parse_ts(get_setting("incidents_since"))
    if since:
        keep = lambda incs: [i for i in incs
                             if i.get("ongoing") or (_parse_ts(i.get("end")) or datetime.now(timezone.utc)) > since]
        out["incidents"] = keep(out["incidents"])
        # Each item's own list (newer Boltarr) follows the same cutoff. Copy the
        # item so the stored payload keeps its full list.
        for s in SECTIONS:
            out[s] = [{**it, "incidents": keep(it["incidents"])} if isinstance(it.get("incidents"), list) else it
                      for it in out[s]]
    # Amber-label anything inside an automated-maintenance window (truthful — the
    # downtime stays counted; only its cause is marked).
    _annotate_maintenance(out, tzinfo)
    if admin:
        out["visibility"] = vis
        out["private_sections"] = [s for s in SECTIONS if vis[s] == "private"]
        out["announcements_all"] = list_announcements()
        out["events_all"] = [{**ev, "enabled": bool(ev["enabled"]),
                              "summary": _event_summary(ev), "next": _next_str(ev, tzinfo)}
                             for ev in _all_events()]
        out["old_automated"] = _old_automated_count()
        out["csrf"] = csrf_for(request.cookies.get(COOKIE_NAME, ""))
    resp = JSONResponse(out)
    resp.headers["Cache-Control"] = "no-store"
    return resp


@app.post("/login")
async def login(request: Request):
    ip = _client_ip(request)
    wait = _locked_for(ip)
    if wait > 0:
        raise HTTPException(status_code=429, detail="too many attempts",
                            headers={"Retry-After": str(int(wait) + 1)})
    if not ADMIN_PASSWORD:  # fail closed — admin access disabled until a password is set
        raise HTTPException(status_code=403, detail="admin login disabled")
    try:
        pw = str((await request.json()).get("password", ""))
    except Exception:
        pw = ""
    await asyncio.sleep(0.4)  # constant throttle to slow scripted guessing
    if not hmac.compare_digest(pw, ADMIN_PASSWORD):
        _record_fail(ip)
        raise HTTPException(status_code=401, detail="invalid credentials")
    _ATTEMPTS.pop(ip, None)
    resp = JSONResponse({"ok": True})
    resp.set_cookie(COOKIE_NAME, make_session(), max_age=SESSION_TTL, httponly=True,
                    secure=COOKIE_SECURE, samesite="lax", path="/")
    return resp


@app.post("/logout")
def logout():
    resp = JSONResponse({"ok": True})
    resp.delete_cookie(COOKIE_NAME, path="/")
    return resp


@app.post("/api/branding")
async def update_branding(request: Request, x_csrf: str = Header(default="")):
    _guard(request, x_csrf)
    set_branding(await _json(request))
    return {"ok": True, "branding": get_branding()}


@app.post("/api/display")
async def update_display(request: Request, x_csrf: str = Header(default="")):
    _guard(request, x_csrf)
    set_display(await _json(request))
    return {"ok": True, "display": get_display()}


@app.post("/api/incidents/clear")
async def clear_incidents(request: Request, x_csrf: str = Header(default="")):
    """Hide every already-resolved incident up to now. Boltarr keeps re-pushing
    them, so we store a cutoff and filter in /data rather than deleting."""
    _guard(request, x_csrf)
    set_setting("incidents_since", datetime.now(timezone.utc).isoformat())
    return {"ok": True}


@app.post("/api/visibility")
async def update_visibility(request: Request, x_csrf: str = Header(default="")):
    _guard(request, x_csrf)
    body = await _json(request)
    vis = get_visibility()
    for s in SECTIONS:
        if body.get(s) in ("public", "private"):
            vis[s] = body[s]
    set_visibility(vis)
    return {"ok": True, "visibility": vis}


@app.get("/api/announcements")
def api_announcements(request: Request):
    if not is_admin(request):
        raise HTTPException(status_code=401, detail="unauthorized")
    return {"announcements": list_announcements()}


@app.post("/api/announcements")
async def create_announcement(request: Request, x_csrf: str = Header(default="")):
    _guard(request, x_csrf)
    sev, title, text, starts, ends, enabled = _clean_ann(await _json(request))
    with _db() as c:
        c.execute("INSERT INTO announcements (severity, title, body, starts_at, ends_at, enabled) "
                  "VALUES (?, ?, ?, ?, ?, ?)", (sev, title, text, starts, ends, enabled))
        c.commit()
    return {"ok": True}


@app.put("/api/announcements/{ann_id}")
async def update_announcement(ann_id: int, request: Request, x_csrf: str = Header(default="")):
    _guard(request, x_csrf)
    sev, title, text, starts, ends, enabled = _clean_ann(await _json(request))
    with _db() as c:
        cur = c.execute("UPDATE announcements SET severity=?, title=?, body=?, starts_at=?, "
                        "ends_at=?, enabled=? WHERE id=?",
                        (sev, title, text, starts, ends, enabled, ann_id))
        c.commit()
    if cur.rowcount == 0:
        raise HTTPException(status_code=404, detail="not found")
    return {"ok": True}


@app.delete("/api/announcements/{ann_id}")
def delete_announcement(ann_id: int, request: Request, x_csrf: str = Header(default="")):
    _guard(request, x_csrf)
    with _db() as c:
        c.execute("DELETE FROM announcements WHERE id=?", (ann_id,))
        c.commit()
    return {"ok": True}


_EVENT_COLS = ("title", "body", "severity", "recurrence", "start_time", "end_time",
               "once_date", "weekdays", "month_days", "nth", "nth_weekday", "until_date",
               "affects", "on_calendar", "enabled")


@app.get("/api/events")
def api_events(request: Request):
    if not is_admin(request):
        raise HTTPException(status_code=401, detail="unauthorized")
    tzinfo, _ = _tz()
    return {"events": [{**ev, "enabled": bool(ev["enabled"]),
                        "summary": _event_summary(ev), "next": _next_str(ev, tzinfo)}
                       for ev in _all_events()]}


@app.post("/api/events")
async def create_event(request: Request, x_csrf: str = Header(default="")):
    _guard(request, x_csrf)
    vals = _clean_event(await _json(request))
    with _db() as c:
        c.execute(f"INSERT INTO events ({', '.join(_EVENT_COLS)}) "
                  f"VALUES ({', '.join('?' * len(_EVENT_COLS))})", vals)
        c.commit()
    return {"ok": True}


@app.put("/api/events/{ev_id}")
async def update_event(ev_id: int, request: Request, x_csrf: str = Header(default="")):
    _guard(request, x_csrf)
    vals = _clean_event(await _json(request))
    with _db() as c:
        cur = c.execute(f"UPDATE events SET {', '.join(col + '=?' for col in _EVENT_COLS)} "
                        f"WHERE id=? AND COALESCE(affects, '') = ''", (*vals, ev_id))   # never revive an old automated one
        c.commit()
    if cur.rowcount == 0:
        raise HTTPException(status_code=404, detail="not found")
    return {"ok": True}


@app.delete("/api/events/{ev_id}")
def delete_event(ev_id: int, request: Request, x_csrf: str = Header(default="")):
    _guard(request, x_csrf)
    with _db() as c:
        c.execute("DELETE FROM events WHERE id=?", (ev_id,))
        c.commit()
    return {"ok": True}


@app.post("/api/timezone")
async def set_timezone(request: Request, x_csrf: str = Header(default="")):
    _guard(request, x_csrf)
    name = str((await _json(request)).get("timezone", "")).strip()
    try:
        ZoneInfo(name)
    except Exception:
        raise HTTPException(status_code=400, detail="invalid timezone")
    set_setting("timezone", name)
    return {"ok": True, "timezone": name}


@app.get("/api/calendar")
def api_calendar(request: Request):
    tzinfo, tzname = _tz()
    now = datetime.now(timezone.utc).astimezone(tzinfo)
    try:
        y, m = (int(x) for x in request.query_params.get("month", "").split("-"))
        date(y, m, 1)
    except Exception:
        y, m = now.year, now.month
    last = calendar.monthrange(y, m)[1]
    start_utc = datetime(y, m, 1, tzinfo=tzinfo).astimezone(timezone.utc)
    end_utc = datetime(y, m, last, 23, 59, tzinfo=tzinfo).astimezone(timezone.utc)
    days: dict[str, list] = {}
    for ev in _calendar_events():
        if not ev["enabled"]:
            continue
        for su, eu in _occurrences(ev, start_utc, end_utc, tzinfo):
            loc = su.astimezone(tzinfo)
            if loc.year != y or loc.month != m:
                continue
            days.setdefault(loc.date().isoformat(), []).append({
                "title": ev["title"], "severity": ev["severity"],
                "when": loc.strftime("%H:%M") + "–" + eu.astimezone(tzinfo).strftime("%H:%M")})
    vis = get_visibility()
    visible = set(SECTIONS) if is_admin(request) else {s for s in SECTIONS if vis[s] == "public"}
    for su, eu, w in _boltarr_windows(visible):        # R-22: planned in Boltarr
        loc = su.astimezone(tzinfo)
        if (loc.year, loc.month) == (y, m):
            days.setdefault(loc.date().isoformat(), []).append({
                "title": w["title"], "severity": "maintenance",
                "when": loc.strftime("%H:%M") + "–" + _ends_str(su, eu, tzinfo)})
    return {"month": f"{y:04d}-{m:02d}", "tz": tzname, "days": days}


def _static(path: Path, media_type: str) -> Response:
    if not path.exists():
        raise HTTPException(status_code=404)
    resp = Response(path.read_text(encoding="utf-8"), media_type=media_type)
    resp.headers["Cache-Control"] = "public, max-age=300"
    return resp


@app.get("/static/app.js")
def static_js():
    return _static(STATIC_DIR / "app.js", "application/javascript")


@app.get("/static/style.css")
def static_css():
    return _static(STATIC_DIR / "style.css", "text/css")


_FONT_FILES = {f"{n}.woff2" for n in ("inter-latin", "inter-latin-ext",
                                       "cairo-latin", "cairo-latin-ext", "cairo-arabic")}


@app.get("/static/fonts/{name}")
def static_font(name: str):
    if name not in _FONT_FILES:
        raise HTTPException(status_code=404)
    path = STATIC_DIR / "fonts" / name
    if not path.exists():
        raise HTTPException(status_code=404)
    return Response(path.read_bytes(), media_type="font/woff2",
                    headers={"Cache-Control": "public, max-age=604800"})


@app.get("/static/boltarr-logo.svg")
def static_logo():
    return _static(STATIC_DIR / "boltarr-logo.svg", "image/svg+xml")


@app.get("/healthz", response_class=PlainTextResponse)
def healthz():
    return "ok"


@app.get("/", response_class=HTMLResponse)
def index():
    return (BASE_DIR / "index.html").read_text(encoding="utf-8")
