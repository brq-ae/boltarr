"""Boltarr public status page — display-only (status page bundle, Boltarr v0.39.0).

Boltarr pushes everything visitors see to POST /push over the home network, with a shared
token: the items it was told to show, the look (theme, colours, stripe, name, font), notices,
"We're on it" notes, maintenance and Boltarr's timezone. This app only stores the last update
and shows it. There is no admin panel and no login on the internet — nothing to break into.
Private things are simply never sent here.

Older versions had their own admin panel (branding, visibility, announcements, a calendar).
Those settings are kept in the database, unused, so going back to an older image still works;
they are only read while an OLDER Boltarr is still pushing (no `format` in its update), and then
never to show more than the old visibility allowed.
"""
import base64
import gzip
import hashlib
import hmac
import ipaddress
import json
import os
import re
import sqlite3
from datetime import datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

from fastapi import FastAPI, Header, HTTPException, Request
from fastapi.responses import HTMLResponse, JSONResponse, PlainTextResponse, Response

FORMAT = 2                                     # the update format this page understands

# ── Config (env) ──────────────────────────────────────────────────────────────
TOKEN          = os.environ.get("STATUS_TOKEN", "")
STATE_FILE     = Path(os.environ.get("STATE_FILE", "/data/state.json"))      # older versions kept the last update here
DB_FILE        = Path(os.environ.get("DB_FILE", "/data/statuspage.db"))
# Boltarr pushes straight over the home network, never through a reverse proxy: an update that
# carries forwarding headers came from outside and is refused, as is one from a public address.
PUSH_VIA_PROXY = os.environ.get("STATUS_PUSH_VIA_PROXY", "false").lower() in ("1", "true", "yes")
PUSH_FROM      = os.environ.get("STATUS_PUSH_FROM", "private").lower()        # private | any
# Optional: the names this page answers to (e.g. "status.example.com,192.168.1.20"); empty = any.
ALLOWED_HOSTS  = [h.strip().lower() for h in os.environ.get("STATUS_ALLOWED_HOSTS", "").split(",") if h.strip()]
_PROXY_HEADERS = ("x-forwarded-for", "x-real-ip", "forwarded", "x-forwarded-host", "x-forwarded-proto")
SECTIONS = ("services", "hosts", "networking")
BASE_DIR, STATIC_DIR = Path(__file__).parent, Path(__file__).parent / "static"
PUSH_MAX, ASSET_MAX = 4 * 1024 * 1024, 256 * 1024
ASSET_TYPES = {"image/png", "image/jpeg", "image/webp", "image/svg+xml", "image/x-icon", "image/vnd.microsoft.icon"}
HEX = re.compile(r"^#[0-9a-fA-F]{6}$")

app = FastAPI(title="Boltarr Status Page", docs_url=None, redoc_url=None, openapi_url=None)


# ── Storage ───────────────────────────────────────────────────────────────────
def _db() -> sqlite3.Connection:
    DB_FILE.parent.mkdir(parents=True, exist_ok=True)
    c = sqlite3.connect(DB_FILE)
    c.row_factory = sqlite3.Row
    return c


def init_db() -> None:
    with _db() as c:
        c.executescript("""
            CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS state (k TEXT PRIMARY KEY, v TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS assets (kind TEXT PRIMARY KEY, mime TEXT NOT NULL, data BLOB NOT NULL, hash TEXT NOT NULL);
        """)
        # Old admin-panel tables (announcements, events) stay as they are: unused, kept for a rollback.
        if not c.execute("SELECT 1 FROM state WHERE k='last'").fetchone() and STATE_FILE.exists():
            try:                                   # an older version's last update: carry it over once
                c.execute("INSERT INTO state (k, v) VALUES ('last', ?)", (json.dumps(json.loads(STATE_FILE.read_text())),))
            except Exception as e:
                print(f"[status] the old state file couldn't be read ({e}); waiting for Boltarr's next update")
        c.commit()


def get_setting(key: str, default=None):
    with _db() as c:
        try:
            r = c.execute("SELECT value FROM settings WHERE key=?", (key,)).fetchone()
        except sqlite3.OperationalError:
            return default
        return r["value"] if r else default


_STATE: dict | None = None


def load_state() -> dict:
    global _STATE
    if _STATE is None:
        with _db() as c:
            r = c.execute("SELECT v FROM state WHERE k='last'").fetchone()
        try:
            _STATE = json.loads(r["v"]) if r else {}
        except ValueError:
            print("[status] the stored update couldn't be read; waiting for Boltarr's next update")
            _STATE = {}
    return _STATE


def save_state(state: dict) -> None:
    global _STATE
    with _db() as c:                               # one transaction: a crash never leaves half an update
        c.execute("INSERT INTO state (k, v) VALUES ('last', ?) ON CONFLICT(k) DO UPDATE SET v=excluded.v",
                  (json.dumps(state),))
        c.commit()
    _STATE = state


# ── Security headers + optional name check ────────────────────────────────────
_CSP = ("default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; "
        "connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'")


@app.middleware("http")
async def security_headers(request: Request, call_next):
    if ALLOWED_HOSTS and request.url.path != "/healthz":
        host = (request.headers.get("host") or "").split(":")[0].lower()
        if host not in ALLOWED_HOSTS:
            return PlainTextResponse("This page isn't served under that name.", status_code=421)
    resp = await call_next(request)
    resp.headers["Content-Security-Policy"] = _CSP
    resp.headers["X-Content-Type-Options"] = "nosniff"
    resp.headers["X-Frame-Options"] = "DENY"
    resp.headers["Referrer-Policy"] = "no-referrer"
    resp.headers["Permissions-Policy"] = "geolocation=(), microphone=(), camera=(), payment=(), usb=()"
    resp.headers["Cross-Origin-Opener-Policy"] = "same-origin"
    resp.headers["Cross-Origin-Resource-Policy"] = "same-origin"
    return resp


@app.on_event("startup")
def _startup() -> None:
    init_db()
    if os.environ.get("STATUS_ADMIN_PASSWORD"):
        print("[status] STATUS_ADMIN_PASSWORD is no longer used: the page is managed from Boltarr → Settings → Status page.")


# ── Receiving Boltarr's update ────────────────────────────────────────────────
def _push_allowed(request: Request, authorization: str) -> None:
    if not PUSH_VIA_PROXY and any(h in request.headers for h in _PROXY_HEADERS):
        raise HTTPException(status_code=403, detail="push is LAN-only")
    if PUSH_FROM != "any":
        try:
            ip = ipaddress.ip_address((request.client.host if request.client else "") or "")
            ok = ip.is_private or ip.is_loopback or ip.is_link_local
        except ValueError:
            ok = False
        if not ok:
            raise HTTPException(status_code=403, detail="push is LAN-only")
    if not TOKEN or not hmac.compare_digest(authorization, f"Bearer {TOKEN}"):
        raise HTTPException(status_code=401, detail="unauthorized")


def _have() -> dict:
    with _db() as c:
        return {r["kind"]: r["hash"] for r in c.execute("SELECT kind, hash FROM assets")}


@app.post("/push")
async def push(request: Request, authorization: str = Header(default="")):
    _push_allowed(request, authorization)
    body = await request.body()
    if len(body) > PUSH_MAX:
        raise HTTPException(status_code=413, detail="payload too large")
    try:
        state = json.loads(body)
    except ValueError:
        raise HTTPException(status_code=400, detail="invalid json")
    if not isinstance(state, dict) or any(not isinstance(state.get(s, []), list) for s in (*SECTIONS, "incidents")):
        raise HTTPException(status_code=422, detail="not a Boltarr status update")   # the last good one stays
    state["_pushed_at"] = datetime.now(timezone.utc).isoformat()
    save_state(state)
    return {"ok": True, "format": FORMAT, "have": _have()}


@app.post("/push/asset/{kind}")
async def push_asset(kind: str, request: Request, authorization: str = Header(default=""),
                     content_type: str = Header(default="")):
    _push_allowed(request, authorization)
    if kind not in ("logo", "favicon"):
        raise HTTPException(status_code=404)
    mime = content_type.split(";")[0].strip().lower()
    data = await request.body()
    if mime not in ASSET_TYPES or not data or len(data) > ASSET_MAX:
        raise HTTPException(status_code=400, detail="not an allowed image")
    if mime == "image/svg+xml" and re.search(rb"<script|on\w+\s*=|javascript:|<foreignObject", data, re.I):
        raise HTTPException(status_code=400, detail="svg with code")
    h = hashlib.sha256(data).hexdigest()[:16]
    with _db() as c:
        c.execute("INSERT INTO assets (kind, mime, data, hash) VALUES (?,?,?,?) ON CONFLICT(kind) DO UPDATE SET "
                  "mime=excluded.mime, data=excluded.data, hash=excluded.hash", (kind, mime, data, h))
        c.commit()
    return {"ok": True, "hash": h}


@app.delete("/push/asset/{kind}")
async def delete_asset(kind: str, request: Request, authorization: str = Header(default="")):
    _push_allowed(request, authorization)
    with _db() as c:
        c.execute("DELETE FROM assets WHERE kind=?", (kind,))
        c.commit()
    return {"ok": True}


@app.get("/brand/{kind}")
def brand(kind: str):
    with _db() as c:
        r = c.execute("SELECT mime, data, hash FROM assets WHERE kind=?", (kind,)).fetchone()
    if r:
        mime, data, h = r["mime"], r["data"], r["hash"]
    else:                                          # an older Boltarr: the old admin panel's image, if any
        m = re.match(r"^data:(image/[a-z0-9.+-]+);base64,(.+)$", get_setting(kind, "") or "", re.S)
        if not m or m.group(1) not in ASSET_TYPES:
            raise HTTPException(status_code=404)
        mime, data = m.group(1), base64.b64decode(m.group(2))
        h = hashlib.sha256(data).hexdigest()[:16]
    return Response(data, media_type=mime, headers={"Cache-Control": "public, max-age=31536000, immutable", "ETag": f'"{h}"',
                                                    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'"})


# ── Building what visitors see ────────────────────────────────────────────────
def _ts(s):
    try:
        return datetime.fromisoformat(str(s).replace("Z", "+00:00")) if s else None
    except ValueError:
        return None


STALE_DEFAULT = 5


def staleness(state: dict, now=None):
    pushed = _ts(state.get("_pushed_at"))
    if not pushed:
        return None
    try:
        limit = min(1440, max(1, int(state.get("stale_after_minutes") or STALE_DEFAULT)))
    except (TypeError, ValueError):
        limit = STALE_DEFAULT
    age = ((now or datetime.now(timezone.utc)) - pushed).total_seconds()
    return {"minutes": int(age // 60), "since": state.get("_pushed_at")} if age >= limit * 60 else None


LEGACY_KEYS = {"brand_name": "", "brand_tagline": "", "footer_text": "Powered by Boltarr", "font": "system",
               "color_accent": "#eab308", "color_bg": "#0a0c11", "color_surface": "#14161f", "color_op": "#3fb950",
               "color_down": "#f85149", "color_maint": "#f59e0b", "color_unknown": "#7d8590",
               "grad_from": "", "grad_mid": "", "grad_to": ""}


def _legacy_look() -> dict:
    """An older Boltarr sends no look: keep the page looking as the old admin panel set it."""
    b = {k: (get_setting(k) or v) for k, v in LEGACY_KEYS.items()}
    custom = any(get_setting(k) for k in LEGACY_KEYS if k.startswith("color_"))
    stripe = [c for c in (b["grad_from"], b["grad_mid"], b["grad_to"]) if HEX.match(c or "")]
    look = {"name": b["brand_name"] or "Service Status", "tagline": b["brand_tagline"], "footer": b["footer_text"],
            "font": b["font"] if b["font"] in ("system", "inter", "cairo") else "system",
            "appearance": "dark" if custom else "auto", "theme": "custom" if custom else "default",
            "colours": {"page": b["color_bg"], "card": b["color_surface"], "text": "#e6edf3", "accent": b["color_accent"],
                        "up": b["color_op"], "down": b["color_down"], "partial": "#f0883e", "maint": b["color_maint"],
                        "unknown": b["color_unknown"]} if custom else {},
            "stripe": stripe, "stripe_where": "cards" if stripe else "none", "bars": "24h"}
    look["logo"] = "/brand/logo" if (get_setting("logo") or "").startswith("data:image/") else None
    look["favicon"] = "/brand/favicon" if (get_setting("favicon") or "").startswith("data:image/") else None
    return look


def _clean_look(raw: dict, have: dict) -> dict:
    """Only known keys and checked values reach the page (it never trusts the update blindly)."""
    out = {"name": str(raw.get("name") or "Service Status")[:60], "tagline": str(raw.get("tagline") or "")[:120],
           "footer": str(raw.get("footer") or "")[:200],
           "font": raw.get("font") if raw.get("font") in ("system", "inter", "cairo") else "system",
           "appearance": raw.get("appearance") if raw.get("appearance") in ("auto", "light", "dark") else "auto",
           "theme": str(raw.get("theme") or "default")[:20],
           "colours": {k: v for k, v in (raw.get("colours") or {}).items() if isinstance(v, str) and HEX.match(v)},
           "stripe": [c for c in (raw.get("stripe") or []) if isinstance(c, str) and HEX.match(c)][:3],
           "stripe_where": raw.get("stripe_where") if raw.get("stripe_where") in ("none", "top", "cards") else "none",
           "bars": raw.get("bars") if raw.get("bars") in ("1h", "24h", "7d", "30d") else "30d"}
    out["logo"] = f"/brand/logo?v={have['logo']}" if have.get("logo") and raw.get("logo_hash") else None
    out["favicon"] = f"/brand/favicon?v={have['favicon']}" if have.get("favicon") and raw.get("favicon_hash") else None
    return out


def _windows(state: dict):
    """Boltarr's planned maintenance: [(start, end, title, note, keys)]."""
    out = []
    for w in state.get("maintenance_windows") or []:
        if not isinstance(w, dict):
            continue
        su, eu = _ts(w.get("start")), _ts(w.get("end"))
        if su and eu and eu > su:
            out.append((su, eu, str(w.get("title") or "Maintenance")[:100], str(w.get("note") or "")[:500],
                        [k for k in (w.get("affects") or []) if isinstance(k, str)]))
    return out


def _slice_state(d: dict) -> str:
    if not isinstance(d, dict):
        return "empty"
    if d.get("pause") == "maint" or d.get("maint"):
        return "maint"
    if d.get("pause"):
        return "unknown"
    p = d.get("pct")
    if p is None:
        return "empty"
    return "up" if p >= 99.95 else "down" if p <= 0 else "partial"


def _note(n):
    if isinstance(n, dict) and n.get("text"):
        return {"text": str(n["text"])[:300], "at": n.get("at")}
    return None


def build_view(state: dict, now=None) -> dict:
    now = now or datetime.now(timezone.utc)
    new = state.get("format", 0) >= 2
    have = _have()
    look = _clean_look(state.get("look") or {}, have) if new else _legacy_look()
    if new:
        sections = SECTIONS                       # Boltarr only sends what you ticked
    else:                                          # an older Boltarr: never more than the old visibility allowed
        stored = {s: get_setting(f"vis_{s}") for s in SECTIONS}
        sections = tuple(s for s in SECTIONS if stored[s] == "public") if any(stored.values()) else ("services",)
    tzname = str(state.get("timezone") or "") or get_setting("timezone") or "UTC"
    try:
        tz = ZoneInfo(tzname)
    except Exception:
        tzname, tz = "UTC", ZoneInfo("UTC")
    stale = staleness(state, now)
    wins = _windows(state)
    active_keys = {k for su, eu, _, _, ks in wins if su <= now < eu for k in ks}
    window = look["bars"]
    titles = {"services": "Services", "hosts": "Devices", "networking": "Network"}
    groups, happening = [], []
    for s in SECTIONS:
        if s not in sections:
            continue
        items = []
        for it in state.get(s) or []:
            if not isinstance(it, dict):
                continue
            st = it.get("status") or "unknown"
            st = {"maintenance": "maint", "paused": "paused"}.get(st, st)
            if st == "down" and it.get("key") in active_keys:
                st = "maint"                        # planned work: not counted as "down"
            if st not in ("up", "down", "maint", "paused"):
                st = "unknown"
            if stale:
                st = "unknown"
            ticks = (it.get("ticks") or {}).get(window) or []
            up = (it.get("uptime") or {}).get(window)
            since = next((i.get("start") for i in it.get("incidents") or [] if isinstance(i, dict) and i.get("ongoing")), None)
            row = {"key": it.get("key"), "name": str(it.get("name") or "")[:80], "state": st,
                   "uptime": up if isinstance(up, (int, float)) else None,
                   "bars": [{"s": "unknown" if stale else _slice_state(d), "label": str((d or {}).get("date") or "")[:24]}
                            for d in ticks[-90:]],
                   "since": since, "until": it.get("until"), "reason": str(it.get("note") or "")[:200],
                   "owner_note": _note(it.get("owner_note")),
                   "incidents": [{"start": i.get("start"), "end": i.get("end"), "seconds": i.get("seconds"), "ongoing": bool(i.get("ongoing"))}
                                 for i in (it.get("incidents") or [])[:10] if isinstance(i, dict)]}
            items.append(row)
            if st in ("down", "maint") and not stale:
                happening.append(row)
        down = sum(1 for r in items if r["state"] == "down")
        summary = ("status unknown" if stale else f"{down} of {len(items)} down" if down
                   else f"all {len(items)} working" if items else "")
        if items:
            groups.append({"id": s, "title": titles[s], "summary": summary, "items": items})
    all_items = [r for g in groups for r in g["items"]]
    downs = [r for r in all_items if r["state"] == "down"]
    maints = [r for r in all_items if r["state"] == "maint"]
    if not all_items:
        health = {"state": "empty", "title": "Nothing to show yet" if not state.get("_pushed_at") else "Nothing is shared here yet"}
    elif stale:
        health = {"state": "unknown", "title": "Status unknown"}
    elif downs:
        health = {"state": "down", "title": f"{downs[0]['name']} is down" if len(downs) == 1 else f"{len(downs)} things are down"}
    elif maints:
        health = {"state": "maint", "title": "Planned maintenance in progress"}
    elif all(r["state"] in ("paused", "unknown") for r in all_items):
        health = {"state": "unknown", "title": "Status unknown"}
    else:
        health = {"state": "up", "title": "Everything is working"}
    names = {r["key"]: r["name"] for r in all_items}
    upcoming = [{"title": t, "note": n, "start": su.isoformat(), "end": eu.isoformat(),
                 "covers": [names[k] for k in ks if k in names]}
                for su, eu, t, n, ks in sorted(wins) if su > now and su < now + timedelta(days=90) and any(k in names for k in ks)][:12]
    running = [{"title": t, "note": n, "end": eu.isoformat(), "covers": [names[k] for k in ks if k in names]}
               for su, eu, t, n, ks in wins if su <= now < eu and any(k in names for k in ks)]
    notices = []
    if new:
        for n in state.get("notices") or []:
            if not isinstance(n, dict):
                continue
            sa, ea = _ts(n.get("starts_at")), _ts(n.get("ends_at"))
            if (sa and sa > now) or (ea and ea <= now):
                continue
            notices.append({"title": str(n.get("title") or "")[:120], "body": str(n.get("body") or "")[:600],
                            "kind": n.get("kind") if n.get("kind") in ("info", "maintenance", "critical") else "info",
                            "ends_at": n.get("ends_at")})
    visible_keys = set(names)
    past = [{"name": str(i.get("name") or "")[:80], "start": i.get("start"), "end": i.get("end"), "seconds": i.get("seconds"),
             "note": _note(i.get("owner_note"))}
            for i in state.get("incidents") or [] if isinstance(i, dict) and not i.get("ongoing")
            and (i.get("key") in visible_keys if i.get("key") else i.get("section", "services") in sections)][:15]
    off = tz.utcoffset(now.replace(tzinfo=None))
    return {"format": FORMAT, "look": look, "tz": tzname, "tz_label": tz.tzname(now.replace(tzinfo=None)) or "UTC",
            "tz_offset_min": int(off.total_seconds() // 60) if off else 0,
            "updated_at": state.get("updated_at"), "pushed_at": state.get("_pushed_at"), "stale": stale,
            "health": health, "happening": happening, "running": running, "notices": notices, "groups": groups,
            "upcoming": upcoming, "past": past, "needs_update": not new and bool(state.get("_pushed_at")),
            "bars_window": window}


@app.get("/data")
def data(request: Request):
    view = build_view(load_state())
    body = json.dumps(view, separators=(",", ":")).encode()
    etag = '"' + hashlib.sha256(body).hexdigest()[:20] + '"'
    if request.headers.get("if-none-match") == etag:
        return Response(status_code=304, headers={"ETag": etag, "Cache-Control": "no-cache"})
    headers = {"ETag": etag, "Cache-Control": "no-cache"}
    if "gzip" in (request.headers.get("accept-encoding") or "") and len(body) > 1200:
        return Response(gzip.compress(body, 6), media_type="application/json", headers={**headers, "Content-Encoding": "gzip", "Vary": "Accept-Encoding"})
    return Response(body, media_type="application/json", headers=headers)


# ── Files ─────────────────────────────────────────────────────────────────────
def _static(path: Path, media_type: str, long=False) -> Response:
    if not path.exists():
        raise HTTPException(status_code=404)
    return Response(path.read_bytes(), media_type=media_type,
                    headers={"Cache-Control": "public, max-age=31536000, immutable" if long else "no-cache"})


@app.get("/static/app.js")
def static_js(v: str = ""):
    return _static(STATIC_DIR / "app.js", "application/javascript", long=bool(v))


@app.get("/static/style.css")
def static_css(v: str = ""):
    return _static(STATIC_DIR / "style.css", "text/css", long=bool(v))


_FONT_FILES = {f"{n}.woff2" for n in ("inter-latin", "inter-latin-ext", "cairo-latin", "cairo-latin-ext", "cairo-arabic")}


@app.get("/static/fonts/{name}")
def static_font(name: str):
    if name not in _FONT_FILES:
        raise HTTPException(status_code=404)
    return _static(STATIC_DIR / "fonts" / name, "font/woff2", long=True)


@app.get("/static/boltarr-logo.svg")
def static_logo():
    return _static(STATIC_DIR / "boltarr-logo.svg", "image/svg+xml")


@app.get("/healthz", response_class=PlainTextResponse)
def healthz():
    """For outside monitors: 200 'ok' while Boltarr's updates are fresh, 503 when they stopped."""
    state = load_state()
    if not state.get("_pushed_at"):
        return PlainTextResponse("waiting for Boltarr", status_code=503)
    if staleness(state):
        return PlainTextResponse("stale", status_code=503)
    return PlainTextResponse("ok")


@app.get("/version")
def version():
    return {"format": FORMAT}


def _asset_version() -> str:
    h = hashlib.sha256()
    for f in ("app.js", "style.css"):
        p = STATIC_DIR / f
        if p.exists():
            h.update(p.read_bytes())
    return h.hexdigest()[:10]


@app.get("/", response_class=HTMLResponse)
def index():
    html = (BASE_DIR / "index.html").read_text(encoding="utf-8").replace("{{v}}", _asset_version())
    return HTMLResponse(html, headers={"Cache-Control": "no-cache"})
