import copy
import os
import threading
from pathlib import Path
from datetime import datetime
try:
    from zoneinfo import ZoneInfo
except Exception:   # pragma: no cover
    ZoneInfo = None
import yaml

_DATA_DIR = Path(os.environ.get("BOLTARR_DATA_DIR") or (Path(__file__).parent.parent / "data"))
CONFIG_PATH = _DATA_DIR / "config.yaml"

_DEFAULTS: dict = {
    # General app settings. `timezone` is an IANA name (e.g. "Europe/London"); empty
    # means the server's own clock. It drives all time-of-day logic — schedule
    # fire times, quiet hours, the daily digest — and how times are displayed.
    "general": {
        "timezone": "",
        "short_names": True,   # show "phone-1" for "phone-1.lan.example.com" (S-27)
    },
    "llm": {
        "provider": "none",   # none | ollama | openai | anthropic
        "base_url": "",       # ollama: http://localhost:11434  openai-compat: https://api.openai.com/v1
        "api_key": "",        # openai / anthropic
        "model": "",
        "timeout": 120,
        "long_timeout": 600,
        # Ollama only: how much text (tokens) the model may read at once. Ollama's own
        # default is small (often 4096), which silently cuts off the chat's network
        # notes on bigger networks. 0 = leave it to Ollama.
        "num_ctx": 8192,
    },
    # ntfy push notifications. Real values live in data/config.yaml (gitignored),
    # never here — keep these generic so nothing private is committed.
    "notifications": {
        "enabled": False,
        "server": "",         # e.g. https://ntfy.sh or your self-hosted ntfy
        "topic": "",          # the ntfy topic (channel) to publish to
        "token": "",          # optional ntfy access token, if the server needs auth
    },
    # Telegram alerts (S-24): the same alerts as ntfy, sent to a chat by your own bot.
    # Boltarr only sends; it never reads the chat (except "Find my chat ID", on request).
    "telegram": {
        "enabled": False,
        "token": "",          # the bot token from @BotFather (secret; hidden in Settings)
        "chat_id": "",        # where alerts go: your chat with the bot, or a group
    },
    # Service-monitor behaviour.
    "monitoring": {
        # How often each monitored service is probed, in seconds. Also drives the
        # per-minute "1 hour" tick bar on the status page. Clamped 15–600.
        "check_seconds": 60,
        # Minutes a service must be continuously down before a down-alert fires.
        "alert_after_minutes": 5,
        # Global quiet window (do-not-disturb): alerts are muted during it, in
        # local time. Anything still down when it ends alerts then.
        "quiet_enabled": False,
        "quiet_start": "",    # "HH:MM"
        "quiet_end": "",      # "HH:MM"
        # When a host is offline, suppress its services' down-alerts (you get the
        # single host-offline alert from liveness instead of a flood).
        "suppress_when_host_down": True,
    },
    # Public status page push (LAN → separate status container). Real values
    # live in data/config.yaml (gitignored) — keep generic here.
    "statuspage": {
        "enabled": False,
        "url": "",            # base URL of the status app, e.g. http://192.168.1.20:12102
        "token": "",          # shared secret; sent as Bearer on /push
        # Minutes without an update before the status page shows "may be out of
        # date" (F-27). Sent with every push.
        "stale_minutes": 5,
    },
    # Host liveness (ping tier): an nmap -sn sweep every interval to detect
    # online/offline of known hosts.
    "liveness": {
        "enabled": True,
        "interval_minutes": 3,
        "offline_after": 3,     # consecutive missed sweeps before 'offline'
    },
    # Scan change-tracking: which changes to record, and how long to keep them.
    "change_tracking": {
        "enabled": True,
        "host_new": True,
        "port_opened": True,
        "port_closed": True,
        "mac_changed": True,
        "hostname_changed": True,
        "host_offline": True,
        "host_online": True,
        "retention_days": 90,
    },
    # Change alerts: which recorded changes also notify (ntfy). New-host and
    # MAC-change alerts are scoped to static IPs. Delivered as a per-scan summary
    # and/or a daily digest.
    "change_alerts": {
        "enabled": True,
        "scope": "static",         # which hosts alert: static | dynamic | all (unknown never alerts)
        "host_new": True,          # per-type alert toggles
        "port_opened": True,
        "port_closed": False,
        "mac_changed": False,
        "mac_shared": True,        # S-38: your router answered by another device's card (any scope)
        "api_key_refused": True,   # S-39: a valid API key refused 3 times in a row (its app stopped getting data)
        "hostname_changed": False,
        "host_offline": True,      # immediate, static-scoped
        "host_online": True,
        "include_mac": False,      # attach the device MAC to offline/online alerts
        "include_aliases": True,   # alias IPs going offline/online alert too
        "on_scan": True,           # send a summary when a scan finishes
        "digest_enabled": True,    # daily morning digest
        "digest_time": "08:00",
        "digest_services": True,   # list monitored-service outages in the digest
        "digest_ai": False,        # add a short AI summary at the top of the digest
        "digest_ai_model": "",     # "" = the default model from Settings → AI
        "last_digest": "",         # runtime: last digest sent (ISO)
    },
    # AI history (v0.25.0): whether AI results (host Analyze, Analyze Network,
    # outage Explain, digest summaries) are saved, and how long. Off = nothing saved
    # and saved results hidden; the clean-up rules still apply.
    "ai_history": {
        "enabled": True,
        "keep_per_item": 10,       # newest N per host / outage / network / digest
        "keep_days": 90,           # 0 = no time limit
    },
    # IP History: how long a static-range IP must go unseen before it reads as
    # stale (probably free) and gone (safe to reuse).
    "ip_history": {
        "stale_days": 30,
        "gone_days": 60,
    },
    # Internet check (S-01): off by default. Briefly connects to these PUBLIC addresses (no data,
    # no name lookups) to tell "the internet is down" from "my stuff is down" on Home.
    "internet_check": {
        "enabled": False,
        "interval_minutes": 1,     # 1 | 5 | 15 | 60
        "targets": "1.1.1.1, 9.9.9.9",
    },
    # Login (off until a password is set; see backend/auth.py)
    "auth": {
        "enabled": False,
        "username": "admin",
        "password_hash": "",
        "secret": "",              # signs session cookies; rotating it logs everyone out
        "session_days": 60,        # S-42: no longer read; auth.SESSION_DAYS (60 days from the last visit) rules
        "setup_pending": False,    # fresh install: show "create password" first
        "trust_proxy": False,      # an auth proxy in front (Authelia/Authentik) logs users in
        "proxy_header": "Remote-User",
        "trusted_proxies": "",     # IPs/CIDRs allowed to send that header, comma-separated
    },
    # Browser security headers (see backend/security.py)
    "security": {
        "frame_origins": "",       # dashboards allowed to show Boltarr in a frame, e.g. "https://homarr.lan"
    },
    # Screen options (S-15). Each browser keeps its own view level; a browser that
    # has none yet starts on `start_level`, decided once: an install that already
    # had devices or networks (an upgrade) starts on "advanced", an empty one on "basic".
    "ui": {
        "start_level": "",         # basic | intermediate | advanced; "" = not decided yet
        "welcome_done": False,     # the welcome window (U-01) was finished or skipped
    },
}


# Parsed config is cached in memory and re-read only when config.yaml changes on
# disk (mtime/size), so hot paths — e.g. one lookup per recorded change event —
# don't re-parse YAML. Callers get a deep copy, so mutating it can't corrupt the cache.
_cache_lock = threading.Lock()
_cache: tuple | None = None          # (file signature, cfg)


def _file_sig():
    try:
        st = CONFIG_PATH.stat()
        return (st.st_mtime_ns, st.st_size)
    except FileNotFoundError:
        return None


def get_config() -> dict:
    global _cache
    sig = _file_sig()
    with _cache_lock:
        if _cache is not None and _cache[0] == sig:
            return copy.deepcopy(_cache[1])
    cfg = _load_config()
    with _cache_lock:
        _cache = (sig, cfg)
    return copy.deepcopy(cfg)


def invalidate_config_cache() -> None:
    global _cache
    with _cache_lock:
        _cache = None


def _load_config() -> dict:
    cfg: dict = {
        "general": dict(_DEFAULTS["general"]),
        "llm": dict(_DEFAULTS["llm"]),
        "notifications": dict(_DEFAULTS["notifications"]),
        "telegram": dict(_DEFAULTS["telegram"]),
        "monitoring": dict(_DEFAULTS["monitoring"]),
        "statuspage": dict(_DEFAULTS["statuspage"]),
        "liveness": dict(_DEFAULTS["liveness"]),
        "change_tracking": dict(_DEFAULTS["change_tracking"]),
        "change_alerts": dict(_DEFAULTS["change_alerts"]),
        "ip_history": dict(_DEFAULTS["ip_history"]),
        "ai_history": dict(_DEFAULTS["ai_history"]),
        "auth": dict(_DEFAULTS["auth"]),
        "security": dict(_DEFAULTS["security"]),
        "ui": dict(_DEFAULTS["ui"]),
    }
    if CONFIG_PATH.exists():
        with open(CONFIG_PATH) as f:
            raw = yaml.safe_load(f) or {}
        if "general" in raw:
            cfg["general"].update({k: v for k, v in raw["general"].items() if v is not None})
        if "llm" in raw:
            cfg["llm"].update({k: v for k, v in raw["llm"].items() if v is not None})
        if "notifications" in raw:
            cfg["notifications"].update({k: v for k, v in raw["notifications"].items() if v is not None})
        if "telegram" in raw:
            cfg["telegram"].update({k: v for k, v in raw["telegram"].items() if v is not None})
        if "monitoring" in raw:
            cfg["monitoring"].update({k: v for k, v in raw["monitoring"].items() if v is not None})
        if "statuspage" in raw:
            cfg["statuspage"].update({k: v for k, v in raw["statuspage"].items() if v is not None})
        if "liveness" in raw:
            cfg["liveness"].update({k: v for k, v in raw["liveness"].items() if v is not None})
        if "change_tracking" in raw:
            cfg["change_tracking"].update({k: v for k, v in raw["change_tracking"].items() if v is not None})
        if "change_alerts" in raw:
            cfg["change_alerts"].update({k: v for k, v in raw["change_alerts"].items() if v is not None})
        if "ip_history" in raw:
            cfg["ip_history"].update({k: v for k, v in raw["ip_history"].items() if v is not None})
        if "ai_history" in raw:
            cfg["ai_history"].update({k: v for k, v in raw["ai_history"].items() if v is not None})
        if "auth" in raw:
            cfg["auth"].update({k: v for k, v in raw["auth"].items() if v is not None})
        if "security" in raw:
            cfg["security"].update({k: v for k, v in raw["security"].items() if v is not None})
        if "ui" in raw:
            cfg["ui"].update({k: v for k, v in raw["ui"].items() if v is not None})

    # Env vars override file — useful for Docker deployments
    env_map = {
        "LLM_PROVIDER":     "provider",
        "LLM_BASE_URL":     "base_url",
        "LLM_API_KEY":      "api_key",
        "LLM_MODEL":        "model",
        "LLM_TIMEOUT":      "timeout",
        "LLM_LONG_TIMEOUT": "long_timeout",
        "LLM_NUM_CTX":      "num_ctx",
    }
    for env_key, cfg_key in env_map.items():
        val = os.environ.get(env_key)
        if val:
            cfg["llm"][cfg_key] = int(val) if cfg_key in ("timeout", "long_timeout", "num_ctx") else val

    # ntfy env overrides
    ntfy_env = {
        "NTFY_SERVER": "server",
        "NTFY_TOPIC":  "topic",
        "NTFY_TOKEN":  "token",
    }
    for env_key, cfg_key in ntfy_env.items():
        val = os.environ.get(env_key)
        if val:
            cfg["notifications"][cfg_key] = val
    if os.environ.get("NTFY_ENABLED"):
        cfg["notifications"]["enabled"] = os.environ["NTFY_ENABLED"].lower() in ("1", "true", "yes", "on")

    # Telegram env overrides
    for env_key, cfg_key in {"TELEGRAM_BOT_TOKEN": "token", "TELEGRAM_CHAT_ID": "chat_id"}.items():
        val = os.environ.get(env_key)
        if val:
            cfg["telegram"][cfg_key] = val
    if os.environ.get("TELEGRAM_ENABLED"):
        cfg["telegram"]["enabled"] = os.environ["TELEGRAM_ENABLED"].lower() in ("1", "true", "yes", "on")

    if os.environ.get("MONITOR_ALERT_MINUTES"):
        try:
            cfg["monitoring"]["alert_after_minutes"] = int(os.environ["MONITOR_ALERT_MINUTES"])
        except ValueError:
            pass
    if os.environ.get("MONITOR_QUIET_ENABLED"):
        cfg["monitoring"]["quiet_enabled"] = os.environ["MONITOR_QUIET_ENABLED"].lower() in ("1", "true", "yes", "on")
    if os.environ.get("MONITOR_QUIET_START"):
        cfg["monitoring"]["quiet_start"] = os.environ["MONITOR_QUIET_START"]
    if os.environ.get("MONITOR_QUIET_END"):
        cfg["monitoring"]["quiet_end"] = os.environ["MONITOR_QUIET_END"]

    # status page push env overrides
    if os.environ.get("STATUSPAGE_ENABLED"):
        cfg["statuspage"]["enabled"] = os.environ["STATUSPAGE_ENABLED"].lower() in ("1", "true", "yes", "on")
    if os.environ.get("STATUSPAGE_URL"):
        cfg["statuspage"]["url"] = os.environ["STATUSPAGE_URL"]
    if os.environ.get("STATUSPAGE_TOKEN"):
        cfg["statuspage"]["token"] = os.environ["STATUSPAGE_TOKEN"]

    return cfg


def get_llm_config() -> dict:
    return get_config()["llm"]


def get_monitoring_config() -> dict:
    return get_config()["monitoring"]


def get_check_seconds() -> int:
    """Service-probe interval in seconds. Precedence: env MONITOR_CHECK_SECONDS >
    monitoring.check_seconds config > 60. Always clamped to 15–600."""
    raw = os.environ.get("MONITOR_CHECK_SECONDS")
    if raw is None:
        raw = get_monitoring_config().get("check_seconds", 60)
    try:
        v = int(raw)
    except (TypeError, ValueError):
        v = 60
    return max(15, min(600, v))


def get_statuspage_config() -> dict:
    return get_config()["statuspage"]


def get_change_tracking_config() -> dict:
    return get_config()["change_tracking"]


def get_change_alerts_config() -> dict:
    return get_config()["change_alerts"]


def get_ip_history_config() -> dict:
    return get_config()["ip_history"]


def get_ai_history_config() -> dict:
    return get_config()["ai_history"]


def get_liveness_config() -> dict:
    return get_config()["liveness"]


def get_notifications_config() -> dict:
    return get_config()["notifications"]


def get_telegram_config() -> dict:
    return get_config()["telegram"]


def get_timezone():
    """Configured IANA timezone as a ZoneInfo, or None to use the server clock."""
    name = (get_config().get("general", {}) or {}).get("timezone", "")
    if name and ZoneInfo is not None:
        try:
            return ZoneInfo(name)
        except Exception:
            pass
    return None


def local_now() -> datetime:
    """Now in the configured timezone (aware); naive server-local if unset."""
    tz = get_timezone()
    return datetime.now(tz) if tz else datetime.now()


def save_config(cfg: dict) -> None:
    _DATA_DIR.mkdir(parents=True, exist_ok=True)
    # Write a temp file next to it, then swap it in — a crash mid-write can
    # never leave a truncated config.yaml behind.
    tmp = CONFIG_PATH.with_name(CONFIG_PATH.name + ".tmp")
    with open(tmp, "w") as f:
        yaml.dump(cfg, f, default_flow_style=False, allow_unicode=True, sort_keys=False)
        f.flush()
        os.fsync(f.fileno())
    try:
        os.replace(tmp, CONFIG_PATH)
    except OSError:
        # config.yaml bind-mounted as a single file can't be swapped — write in place
        tmp.unlink(missing_ok=True)
        with open(CONFIG_PATH, "w") as f:
            yaml.dump(cfg, f, default_flow_style=False, allow_unicode=True, sort_keys=False)
    invalidate_config_cache()
