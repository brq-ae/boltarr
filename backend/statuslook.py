"""The public status page, managed from Boltarr (status page bundle, 2026-12).

Decided with the owner (planner plans Statuspage-audit + Statuspage-design-debate): the status page
becomes display-only — no admin panel, no login on the internet. Everything visitors see is set
here, stored in Boltarr's database (so Boltarr's backup covers it) and pushed:

- look: name, tagline, footer, font (system / inter / cairo), appearance (auto / light / dark),
  a theme (default / blackgold / navy / light / custom), colours, the stripe (up to 3 colours, on
  the page top or on each card), logo + tab icon (uploaded here, sent only when they change).
  The default is checked for readability; an owner's own colours are never forced — Boltarr only
  advises (the Settings screen shows "Hard to read" and offers a readable shade).
- notices: plain-text messages with an optional start / end.
- incident notes: a short note on an item that is down or in maintenance ("We're on it").
- one switch for what visitors see: each service's / device's "public" tick (the status page's
  old section switches are gone). On the update that brings this, every DEVICE is unticked once.
"""
import hashlib
import json
import re
from datetime import datetime, timezone
from typing import Optional

from .database import get_conn

HEX = re.compile(r"^#[0-9a-fA-F]{6}$")
COLOUR_KEYS = ("page", "card", "text", "accent", "up", "down", "partial", "maint", "unknown")
FONTS = ("system", "inter", "cairo")
APPEARANCES = ("auto", "light", "dark")
STRIPE_WHERE = ("none", "top", "cards")
ASSET_KINDS = ("logo", "favicon")
ASSET_MAX = 256 * 1024
ASSET_TYPES = {"image/png", "image/jpeg", "image/webp", "image/svg+xml", "image/x-icon", "image/vnd.microsoft.icon"}
TEXT_MAX = {"name": 60, "tagline": 120, "footer": 200}
NOTICE_TITLE_MAX, NOTICE_BODY_MAX, NOTE_MAX = 120, 600, 300

# Ready-made themes. "default" follows each visitor's phone (its own checked light + dark sets on
# the page); the others are one fixed (dark or light) set the owner can start from.
PRESETS = {
    "default":   {"name": "Default", "sub": "Follows each visitor's phone, light or dark", "appearance": "auto", "colours": {}},
    "blackgold": {"name": "Black & gold", "sub": "Dark with gold", "appearance": "dark",
                  "colours": {"page": "#0a0c11", "card": "#14161f", "text": "#e6edf3", "accent": "#eab308", "up": "#3fb950",
                              "down": "#f85149", "partial": "#f0883e", "maint": "#f59e0b", "unknown": "#7d8590"},
                  "stripe": ["#ffbb00", "#000000", "#ffbb00"], "stripe_where": "cards"},
    "navy":      {"name": "Boltarr navy", "sub": "Matches Boltarr", "appearance": "dark",
                  "colours": {"page": "#0b1016", "card": "#172029", "text": "#e8edf2", "accent": "#e8b33a", "up": "#3fb950",
                              "down": "#ff7b72", "partial": "#f0883e", "maint": "#e3b341", "unknown": "#9198a1"}},
    "light":     {"name": "Classic light", "sub": "White and blue", "appearance": "light",
                  "colours": {"page": "#ffffff", "card": "#f6f8fa", "text": "#1f2328", "accent": "#0969da", "up": "#1a7f37",
                              "down": "#cf222e", "partial": "#bc4c00", "maint": "#9a6700", "unknown": "#57606a"}},
}
BARS = ("1h", "24h", "7d", "30d")
DEFAULT_LOOK = {"name": "Service Status", "tagline": "", "footer": "Powered by Boltarr", "font": "system",
                "appearance": "auto", "theme": "default", "colours": {}, "stripe": [], "stripe_where": "none", "bars": "30d"}


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


# ── Look ──────────────────────────────────────────────────────────────────────

def get_look() -> dict:
    with get_conn() as conn:
        row = conn.execute("SELECT v FROM status_look WHERE k='look'").fetchone()
        assets = {r["kind"]: r["hash"] for r in conn.execute("SELECT kind, hash FROM status_assets")}
    look = dict(DEFAULT_LOOK)
    if row:
        try:
            look.update(json.loads(row["v"]))
        except ValueError:
            pass
    look["logo_hash"] = assets.get("logo")
    look["favicon_hash"] = assets.get("favicon")
    return look


def clean_look(data: dict) -> dict:
    """Check a look sent from Settings. Raises ValueError with a plain message."""
    out = dict(DEFAULT_LOOK)
    for k, mx in TEXT_MAX.items():
        v = str(data.get(k, out[k]) or "").strip()
        if len(v) > mx:
            raise ValueError(f"The {k} can be up to {mx} characters")
        out[k] = v
    if not out["name"]:
        out["name"] = DEFAULT_LOOK["name"]
    if data.get("font", "system") not in FONTS:
        raise ValueError("Pick a font from the list")
    out["font"] = data.get("font", "system")
    if data.get("appearance", "auto") not in APPEARANCES:
        raise ValueError("Pick light, dark or follow the device")
    out["appearance"] = data.get("appearance", "auto")
    theme = data.get("theme", "default")
    if theme not in PRESETS and theme != "custom":
        raise ValueError("Unknown theme")
    out["theme"] = theme
    cols = data.get("colours") or {}
    if not isinstance(cols, dict):
        raise ValueError("Colours must be a list of name → #rrggbb")
    clean = {}
    for k, v in cols.items():
        if k not in COLOUR_KEYS:
            continue
        if not isinstance(v, str) or not HEX.match(v):
            raise ValueError(f"'{v}' isn't a colour like #1a7f37")
        clean[k] = v.lower()
    if theme == "custom" and set(clean) != set(COLOUR_KEYS):
        raise ValueError("A custom theme needs every colour set")
    out["colours"] = clean if theme != "default" else {}
    stripe = data.get("stripe") or []
    if not isinstance(stripe, list) or len(stripe) > 3 or any(not isinstance(c, str) or not HEX.match(c) for c in stripe):
        raise ValueError("The stripe takes up to 3 colours like #ffbb00")
    out["stripe"] = [c.lower() for c in stripe]
    where = data.get("stripe_where", "none")
    if where not in STRIPE_WHERE:
        raise ValueError("Stripe: none, top or cards")
    out["stripe_where"] = where if out["stripe"] else "none"
    if data.get("bars", "30d") not in BARS:
        raise ValueError("History bars: last hour, 24 hours, 7 days or 30 days")
    out["bars"] = data.get("bars", "30d")
    return out


def save_look(look: dict) -> dict:
    with get_conn() as conn:
        conn.execute("INSERT INTO status_look (k, v) VALUES ('look', ?) ON CONFLICT(k) DO UPDATE SET v=excluded.v",
                     (json.dumps(look),))
        conn.commit()
    return get_look()


# ── Logo / tab icon ───────────────────────────────────────────────────────────

def save_asset(kind: str, mime: str, data: bytes) -> str:
    if kind not in ASSET_KINDS:
        raise ValueError("Only a logo or a tab icon")
    if mime not in ASSET_TYPES:
        raise ValueError("Use a PNG, JPG, WebP, SVG or ICO image")
    if not data:
        raise ValueError("The file is empty")
    if len(data) > ASSET_MAX:
        raise ValueError(f"The image can be up to {ASSET_MAX // 1024} KB — make it smaller first")
    if mime == "image/svg+xml" and re.search(rb"<script|on\w+\s*=|javascript:|<foreignObject", data, re.I):
        raise ValueError("This SVG contains code — save it again as a plain image (PNG works everywhere)")
    h = hashlib.sha256(data).hexdigest()[:16]
    with get_conn() as conn:
        conn.execute("INSERT INTO status_assets (kind, mime, data, hash) VALUES (?,?,?,?) "
                     "ON CONFLICT(kind) DO UPDATE SET mime=excluded.mime, data=excluded.data, hash=excluded.hash",
                     (kind, mime, data, h))
        conn.commit()
    return h


def get_asset(kind: str) -> Optional[dict]:
    with get_conn() as conn:
        r = conn.execute("SELECT kind, mime, data, hash FROM status_assets WHERE kind=?", (kind,)).fetchone()
    return dict(r) if r else None


def delete_asset(kind: str) -> None:
    with get_conn() as conn:
        conn.execute("DELETE FROM status_assets WHERE kind=?", (kind,))
        conn.commit()


# ── Notices ───────────────────────────────────────────────────────────────────

NOTICE_KINDS = ("info", "maintenance", "critical")


def clean_notice(data: dict) -> dict:
    title = str(data.get("title") or "").strip()
    body = str(data.get("body") or "").strip()
    if not title:
        raise ValueError("Give the notice a title")
    if len(title) > NOTICE_TITLE_MAX or len(body) > NOTICE_BODY_MAX:
        raise ValueError(f"Title up to {NOTICE_TITLE_MAX} characters, text up to {NOTICE_BODY_MAX}")
    kind = data.get("kind") or "info"
    if kind not in NOTICE_KINDS:
        raise ValueError("Kind: info, maintenance or critical")
    return {"title": title, "body": body, "kind": kind,
            "starts_at": data.get("starts_at") or None, "ends_at": data.get("ends_at") or None}


def list_notices() -> list:
    with get_conn() as conn:
        return [dict(r) for r in conn.execute("SELECT * FROM status_notices ORDER BY COALESCE(starts_at, created_at) DESC")]


def save_notice(nid: Optional[int], n: dict) -> int:
    with get_conn() as conn:
        if nid is None:
            nid = conn.execute("INSERT INTO status_notices (title, body, kind, starts_at, ends_at, created_at) "
                               "VALUES (?,?,?,?,?,?)", (n["title"], n["body"], n["kind"], n["starts_at"], n["ends_at"], _now())).lastrowid
        else:
            if not conn.execute("UPDATE status_notices SET title=?, body=?, kind=?, starts_at=?, ends_at=? WHERE id=?",
                                (n["title"], n["body"], n["kind"], n["starts_at"], n["ends_at"], nid)).rowcount:
                raise KeyError(nid)
        conn.commit()
    return nid


def delete_notice(nid: int) -> bool:
    with get_conn() as conn:
        n = conn.execute("DELETE FROM status_notices WHERE id=?", (nid,)).rowcount
        conn.commit()
    return n > 0


def notices_for_push() -> list:
    """Notices visitors should see now or soon: not ended. Plain text only."""
    now = _now()
    return [{"title": n["title"], "body": n["body"], "kind": n["kind"], "starts_at": n["starts_at"], "ends_at": n["ends_at"]}
            for n in list_notices() if not n["ends_at"] or n["ends_at"] > now][:20]


# ── Incident notes ("We're on it") ────────────────────────────────────────────

def get_note(key: str) -> Optional[dict]:
    with get_conn() as conn:
        r = conn.execute("SELECT * FROM status_notes WHERE item_key=?", (key,)).fetchone()
    return dict(r) if r else None


def set_note(key: str, text: str) -> Optional[dict]:
    """One current note per item (svc-N / host-N); empty text removes it."""
    if not re.match(r"^(svc|host)-\d+$", key or ""):
        raise ValueError("Unknown item")
    text = (text or "").strip()
    if len(text) > NOTE_MAX:
        raise ValueError(f"A note can be up to {NOTE_MAX} characters")
    with get_conn() as conn:
        if not text:
            conn.execute("DELETE FROM status_notes WHERE item_key=?", (key,))
        else:
            conn.execute("INSERT INTO status_notes (item_key, text, updated_at) VALUES (?,?,?) ON CONFLICT(item_key) "
                         "DO UPDATE SET text=excluded.text, updated_at=excluded.updated_at", (key, text, _now()))
        conn.commit()
    return get_note(key)


def notes_by_key() -> dict:
    with get_conn() as conn:
        return {r["item_key"]: {"text": r["text"], "at": r["updated_at"]} for r in conn.execute("SELECT * FROM status_notes")}


def clear_note_when_back(conn, key: str) -> None:
    """The item is up again: its 'We're on it' note has done its job."""
    conn.execute("DELETE FROM status_notes WHERE item_key=?", (key,))


# ── What visitors see ─────────────────────────────────────────────────────────

NETWORKING = {"router", "gateway", "switch", "unmanaged-switch", "firewall", "ap"}


def visitors() -> dict:
    with get_conn() as conn:
        svc = [dict(r) for r in conn.execute("SELECT id, name, public_name, public FROM services ORDER BY name")]
        hosts = [dict(r) for r in conn.execute("SELECT id, ip, hostname, public_name, device_type, public FROM hosts "
                                               "WHERE ip NOT LIKE 'node-%' ORDER BY hostname, ip")]
    devices = [h for h in hosts if (h.get("device_type") or "") not in NETWORKING]
    network = [h for h in hosts if (h.get("device_type") or "") in NETWORKING]
    return {"services": svc, "devices": devices, "network": network,
            "counts": {"services": sum(1 for s in svc if s["public"]), "devices": sum(1 for h in devices if h["public"]),
                       "network": sum(1 for h in network if h["public"])}}


def set_group_public(group: str, on: bool) -> int:
    with get_conn() as conn:
        if group == "services":
            n = conn.execute("UPDATE services SET public=?", (1 if on else 0,)).rowcount
        elif group in ("devices", "network"):
            q = ",".join("?" * len(NETWORKING))
            cond = f"device_type IN ({q})" if group == "network" else f"(device_type IS NULL OR device_type NOT IN ({q}))"
            n = conn.execute(f"UPDATE hosts SET public=? WHERE ip NOT LIKE 'node-%' AND {cond}",
                             (1 if on else 0, *NETWORKING)).rowcount
        else:
            raise ValueError("Unknown group")
        conn.commit()
    return n


def untick_devices_once(conn) -> None:
    """The update that moves the status page into Boltarr takes every device off it once (owner
    2026-12-15): the old page hid whole sections, so a ticked device could be hidden there; with one
    switch it would suddenly show. Services keep their ticks (that section was public by default)."""
    if conn.execute("SELECT 1 FROM app_meta WHERE k='statuspage_devices_unticked'").fetchone():
        return
    conn.execute("UPDATE hosts SET public=0")
    conn.execute("INSERT OR REPLACE INTO app_meta (k, v) VALUES ('statuspage_devices_unticked', ?)", (_now(),))
