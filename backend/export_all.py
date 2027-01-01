"""Export everything (S-31, Bundle 4): all your data as plain files you can open without Boltarr.

One zip of CSV spreadsheets (Excel, Numbers, LibreOffice, any text editor) + a README that says
what each file holds. Separate from Backup, which is for restoring Boltarr, not for reading.

Safety rules (debate 2026-11-24):
- Every table and every setting is listed below as exported or left out, with a reason. A test
  (tests/test_export_all.py) fails when a new table, column or setting appears that isn't listed,
  so nothing new slips into (or out of) the export without a decision.
- Never: passwords, password hashes, tokens, keys, secrets (a column whose name looks like one is
  refused even if listed — except a PUBLIC key), the ntfy topic (on ntfy.sh the topic IS the password).
- Addresses that may carry a login (user:pass@ or ?token=) are scrubbed.
- AI history and the browser-block log are private/noise and stay out.
- Cells that a spreadsheet would run as a formula (= + - @ …) get a leading ' (as the Hosts export).
- Readable: names and addresses instead of internal id numbers.
"""
import csv
import io
import json
import re
import zipfile
from datetime import datetime, timezone

from .config import get_config
from .database import get_conn

# ── What is exported, table by table ─────────────────────────────────────────
# file name → (SQL, [(column in the result, header in the file)]). Each SQL reads one table
# (plus joins for readable names). Columns of a table not used here must be in LEFT_OUT_COLUMNS.
FILES = {
    "devices.csv": ("""
        SELECT h.*, (SELECT GROUP_CONCAT(m.mac, ' ') FROM host_macs m WHERE m.host_id=h.id AND m.mac != IFNULL(h.mac,'')) AS other_macs
        FROM hosts h ORDER BY h.ip""",
        [("ip", "IP address"), ("hostname", "Name"), ("vendor", "Maker"), ("device_type", "Type"), ("os_guess", "Operating system"),
         ("mac", "MAC address"), ("other_macs", "Other MACs seen"), ("notes", "Notes"),
         ("online", "Online now (1 = yes)"), ("first_seen", "First seen (UTC)"), ("last_seen", "Last seen (UTC)"),
         ("is_dhcp", "Dynamic address (1 = yes)"), ("static_override", "Static/dynamic set by you"), ("is_dns", "DNS server (1 = yes)"),
         ("has_wifi", "Has Wi-Fi (1 = yes)"), ("tier", "Map tier"), ("source", "Added by"),
         ("public", "On the status page (1 = yes)"), ("public_name", "Status page name"),
         ("hostname_set", "Name set by you (1 = yes)"), ("net_hostname", "Name the network reports"),
         ("vendor_set", "Maker set by you (1 = yes)"), ("net_vendor", "Maker the network reports"),
         ("os_set", "OS set by you (1 = yes)"), ("net_os", "OS the network reports"), ("mac_set", "MAC set by you (1 = yes)"),
         ("favourite", "Favourite on Home (1 = yes)"),
         ("net_name_checked_at", "Network name last confirmed (UTC)"), ("net_name_missing_since", "Network name not confirmed since (UTC)"),
         ("no_offline_alert", "No offline alerts (1 = yes)"), ("no_mac_alert", "No MAC alerts (1 = yes)"),
         ("no_dhcp_warn", "No DHCP warning (1 = yes)"), ("conflict_macs", "Possible IP conflict: MACs"),
         ("conflict_ack", "IP conflict: marked as one machine"), ("conflict_ack_at", "Marked at (UTC)"), ("conflict_ack_by", "Marked by")]),
    "device_macs.csv": ("""
        SELECT h.ip, m.* FROM host_macs m JOIN hosts h ON h.id = m.host_id ORDER BY h.ip, m.last_seen DESC""",
        [("ip", "Device IP"), ("mac", "MAC address"), ("vendor", "Maker"), ("first_seen", "First seen (UTC)"), ("last_seen", "Last seen (UTC)")]),
    "device_extra_addresses.csv": ("""
        SELECT h.ip AS device_ip, a.* FROM host_aliases a JOIN hosts h ON h.id = a.host_id ORDER BY h.ip, a.ip""",
        [("device_ip", "Device IP"), ("ip", "Also answers at"), ("online", "Online now (1 = yes)"), ("last_seen", "Last seen (UTC)"),
         ("ports_tracked", "Ports tracked (1 = yes)")]),
    "ports.csv": ("""
        SELECT h.ip, '' AS via, p.port, p.protocol, p.state, p.service, p.version, p.manual FROM ports p JOIN hosts h ON h.id = p.host_id
        UNION ALL
        SELECT h.ip, a.ip, ap.port, ap.protocol, ap.state, ap.service, ap.version, 0 FROM alias_ports ap
          JOIN host_aliases a ON a.id = ap.alias_id JOIN hosts h ON h.id = a.host_id
        ORDER BY 1, 3""",
        [("ip", "Device IP"), ("via", "On its extra address"), ("port", "Port"), ("protocol", "Protocol"), ("state", "State"),
         ("service", "Service"), ("version", "Version"), ("manual", "Added by you (1 = yes)")]),
    "links.csv": ("""
        SELECT c.*, (SELECT GROUP_CONCAT(v.tag || ' ' || IFNULL(v.name,''), ', ') FROM connection_vlans cv JOIN vlans v ON v.id = cv.vlan_id
                     WHERE cv.connection_id = c.id) AS vlan_list
        FROM connections c ORDER BY c.src_ip, c.dst_ip""",
        [("src_ip", "From"), ("dst_ip", "To"), ("type", "Kind"), ("label", "Label"), ("port_mode", "Port mode"), ("speed", "Speed"),
         ("tagged_only", "Tagged only (1 = yes)"), ("runs_on", "'To' runs on 'From' (1 = yes)"), ("vlan_list", "VLANs"),
         ("created_at", "Added (UTC)")]),
    "vlans.csv": ("SELECT * FROM vlans ORDER BY tag", [("tag", "VLAN tag"), ("name", "Name"), ("color", "Colour")]),
    "subnets.csv": ("SELECT * FROM subnets ORDER BY cidr",
        [("name", "Name"), ("cidr", "Network"), ("description", "Description"), ("dhcp_start", "DHCP pool start"),
         ("dhcp_end", "DHCP pool end"), ("pool_reported", "DHCP pool warned (1 = yes)"), ("map_hidden", "Hidden on the map (1 = yes)"),
         ("new_host_alert", "New-device alerts here (empty = general setting)"),
         ("dhcp_lease_s", "DHCP lease time in seconds (empty = 24 h assumed)"), ("dhcp_lease_src", "Lease time from (typed / detected)"),
         ("dhcp_lease_at", "Lease time set (UTC)"), ("created_at", "Added (UTC)")]),
    "name-history.csv": ("""
        SELECT h.ip, n.name, n.until, n.why FROM name_history n JOIN hosts h ON h.id = n.host_id ORDER BY h.ip, n.id""",
        [("ip", "Device IP"), ("name", "Earlier network name"), ("until", "Until (UTC)"), ("why", "Why it changed")]),
    "services.csv": ("""
        SELECT s.*, h.ip AS host_ip, h.hostname AS host_name FROM services s LEFT JOIN hosts h ON h.id = s.host_id ORDER BY s.name""",
        [("name", "Name"), ("host_ip", "Device IP"), ("host_name", "Device name"), ("port", "Port"), ("protocol", "Protocol"),
         ("check_type", "Check"), ("url", "Address"), ("accepted_codes", "Accepted answers"), ("description", "Description"),
         ("icon", "Icon"), ("container_ip", "Container IP"), ("status", "Status"),
         ("monitored", "Monitored (1 = yes)"), ("monitor_status", "Last check result"), ("monitor_last_check", "Last checked (UTC)"),
         ("monitor_last_change", "Last up/down change (UTC)"), ("monitor_fail_since", "Failing since (UTC)"),
         ("monitor_paused_at", "Paused at (UTC)"), ("monitor_resume_at", "Paused until (UTC)"), ("monitor_pause_reason", "Pause reason"),
         ("alerts_quiet", "Quiet: no instant alerts (1 = yes)"), ("public", "On the status page (1 = yes)"),
         ("public_name", "Status page name"), ("created_at", "Added (UTC)")]),
    "service_dependencies.csv": ("""
        SELECT a.name AS svc, b.name AS needs FROM service_dependencies d
          JOIN services a ON a.id = d.from_service_id JOIN services b ON b.id = d.to_service_id ORDER BY a.name""",
        [("svc", "Service"), ("needs", "Depends on")]),
    "maintenance.csv": ("""
        SELECT w.*, s.title AS series_title FROM maintenance_windows w LEFT JOIN maintenance_series s ON s.id = w.series_id
        ORDER BY w.starts_at DESC""",
        [("title", "Title"), ("note", "Note"), ("starts_at", "Starts (UTC)"), ("ends_at", "Ends (UTC)"), ("state", "State"),
         ("service_ids", "Services"), ("host_ids", "Devices"), ("series_title", "Part of repeating"),
         ("occurrence_date", "Repeat date"), ("detached", "Changed for this time only (1 = yes)"),
         ("announce", "Announced to your channel (1 = yes)"), ("announce_text", "What everyone sees"), ("announced_at", "Announced (UTC)"),
         ("created_at", "Added (UTC)")]),
    "maintenance_repeating.csv": ("SELECT * FROM maintenance_series ORDER BY title",
        [("title", "Title"), ("note", "Note"), ("start_time", "Starts at (local time)"), ("duration_min", "Lasts (minutes)"),
         ("recurrence", "Repeats"), ("weekdays", "Weekdays (0 = Monday)"), ("month_day", "Day of the month"), ("nth", "Which week"),
         ("nth_weekday", "Which weekday"), ("starts_on", "From"), ("until_date", "Until"), ("service_ids", "Services"),
         ("host_ids", "Devices"), ("skips", "Skipped dates"), ("created_at", "Added (UTC)")]),
    "scan_schedules.csv": ("""
        SELECT sc.*, sn.cidr AS subnet_cidr, p.name AS profile_name FROM scan_schedules sc
          LEFT JOIN subnets sn ON sn.id = sc.subnet_id LEFT JOIN scan_profiles p ON p.id = sc.profile_id ORDER BY sc.name""",
        [("name", "Name"), ("enabled", "On (1 = yes)"), ("subnet_cidr", "Network"), ("host_filter", "Devices"),
         ("profile_name", "Scan profile"), ("timing_type", "When"), ("interval_hours", "Every (hours)"),
         ("days_of_week", "Days (0 = Monday)"), ("at_time", "At (local time)"), ("window_start", "Only between: from"),
         ("window_end", "Only between: to"), ("silent", "No scan summary alert (1 = yes)"), ("last_run", "Last run (UTC)"),
         ("created_at", "Added (UTC)")]),
    "scan_profiles.csv": ("SELECT * FROM scan_profiles ORDER BY builtin DESC, name",
        [("name", "Name"), ("builtin", "Built in (1 = yes)"), ("options", "Options")]),
    "scans.csv": ("""
        SELECT r.*, sn.cidr AS subnet_cidr, sc.name AS schedule_name FROM scan_runs r
          LEFT JOIN subnets sn ON sn.id = r.subnet_id LEFT JOIN scan_schedules sc ON sc.id = r.schedule_id ORDER BY r.started_at DESC""",
        [("started_at", "Started (UTC)"), ("completed_at", "Finished (UTC)"), ("status", "Result"), ("type", "Kind"),
         ("subnet_cidr", "Network"), ("host_ip", "Device"), ("hosts_found", "Devices found"), ("schedule_name", "Schedule"),
         ("note", "Note"), ("problems", "Devices it couldn't scan")]),
    "changes.csv": ("SELECT * FROM change_events ORDER BY ts DESC",
        [("ts", "When (UTC)"), ("ip", "Device IP"), ("type", "Change"), ("port", "Port"), ("old_value", "Before"), ("new_value", "After")]),
    "device_online_history.csv": ("""
        SELECT h.ip, h.hostname, e.status, e.ts FROM host_events e JOIN hosts h ON h.id = e.host_id ORDER BY e.ts DESC""",
        [("ts", "When (UTC)"), ("ip", "Device IP"), ("hostname", "Device name"), ("status", "Became")]),
    "service_history.csv": ("""
        SELECT s.name, h.ip, e.status, e.ts FROM monitor_events e JOIN services s ON s.id = e.service_id
          LEFT JOIN hosts h ON h.id = s.host_id ORDER BY e.ts DESC""",
        [("ts", "When (UTC)"), ("name", "Service"), ("ip", "Device IP"), ("status", "Check result")]),
    "ssh_keys.csv": ("SELECT * FROM ssh_keys ORDER BY name",
        [("name", "Name"), ("public_key", "Public key"), ("fingerprint", "Fingerprint"), ("created_at", "Added (UTC)")]),
    "ssh_access.csv": ("""
        SELECT a.host_ip, a.username, k.name AS key_name, k.fingerprint, a.created_at FROM ssh_access a
          JOIN ssh_keys k ON k.id = a.ssh_key_id ORDER BY a.host_ip, a.username""",
        [("host_ip", "Device IP"), ("username", "User"), ("key_name", "Key"), ("fingerprint", "Fingerprint"), ("created_at", "Added (UTC)")]),
    "ssh_keys_found_on_devices.csv": ("""
        SELECT h.ip, f.* FROM ssh_found_keys f JOIN hosts h ON h.id = f.host_id ORDER BY h.ip, f.username""",
        [("ip", "Device IP"), ("username", "User"), ("key_type", "Key type"), ("fingerprint", "Fingerprint"), ("comment", "Comment"),
         ("has_options", "Has options (1 = yes)"), ("cert_authority", "Certificate authority (1 = yes)"),
         ("first_seen", "First seen (UTC)"), ("last_seen", "Last seen (UTC)")]),
    "ssh_key_marks.csv": ("""
        SELECT h.ip, m.* FROM ssh_key_marks m JOIN hosts h ON h.id = m.host_id ORDER BY h.ip, m.username""",
        [("ip", "Device IP"), ("username", "User"), ("fingerprint", "Fingerprint"), ("mark", "Marked as"), ("name", "Name"),
         ("created_at", "Marked (UTC)"), ("deleted_key", "Set by deleting the Boltarr key")]),
    "ssh_key_installs.csv": ("""
        SELECT h.ip, i.*, (SELECT GROUP_CONCAT(IFNULL(k.name, k.fingerprint), ', ') FROM ssh_install_keys k WHERE k.install_id = i.id) AS keys
        FROM ssh_installs i JOIN hosts h ON h.id = i.host_id ORDER BY i.sent_at DESC""",
        [("ip", "Device IP"), ("username", "User"), ("keys", "Keys"), ("sent_at", "Sent (UTC)"), ("done_at", "Done (UTC)"),
         ("sender", "Sent from"), ("add_only", "Add only (1 = yes)"), ("removed", "Removed"), ("not_removed", "Not removed"),
         ("unreadable", "Unreadable"), ("more_found", "More found"), ("reported_n", "Boltarr keys the device counted")]),
    "status_page_notices.csv": ("SELECT * FROM status_notices ORDER BY created_at DESC",
        [("title", "Title"), ("body", "Message"), ("kind", "Kind"), ("starts_at", "Shown from (UTC)"), ("ends_at", "Shown until (UTC)"),
         ("created_at", "Added (UTC)")]),
    "status_page_notes.csv": ("SELECT * FROM status_notes ORDER BY item_key",
        [("item_key", "Item"), ("text", "Note"), ("updated_at", "Written (UTC)")]),
    "status_page_look.csv": ("SELECT * FROM status_look ORDER BY k", [("k", "Setting"), ("v", "Value")]),
    "problems.csv": ("SELECT * FROM problems ORDER BY last_seen DESC",
        [("title", "Problem"), ("detail", "Details"), ("source", "Area"), ("count", "Times"), ("first_seen", "First (UTC)"),
         ("last_seen", "Last (UTC)"), ("resolved_at", "Worked again (UTC)"), ("dismissed_at", "Hidden (UTC)"), ("closed_how", "Closed how"),
         ("version", "Boltarr version")]),
    "api_keys.csv": ("SELECT * FROM api_keys ORDER BY name",
        [("name", "Name"), ("hint", "Ends in"), ("allowed_ip", "Only from"), ("enabled", "On (1 = yes)"), ("expires_at", "Expires (UTC)"),
         ("created_at", "Added (UTC)"), ("last_used", "Last used (UTC)"), ("last_used_from", "Last used from"),
         ("last_refused_from", "Last refused from"), ("last_refused_at", "Last refused (UTC)"), ("refused_count", "Times refused")]),
    "reverse_proxies.csv": ("SELECT * FROM trusted_proxies ORDER BY network",
        [("network", "Address"), ("may_set_user", "May say who is logged in (1 = yes)"), ("created_at", "Added (UTC)")]),
    "allowed_addresses.csv": ("SELECT * FROM allowed_hosts ORDER BY name",
        [("name", "Name Boltarr opens at"), ("source", "Added by"), ("added_at", "Added (UTC)")]),
}

# Tables the export reads (a file may join several) → the table's columns NOT in any file, with why.
LEFT_OUT_COLUMNS = {
    "name_history": {"id": "internal number", "host_id": "shown as the device IP", "folded_from": "internal link (undo of a fold)"},
    "hosts": {"id": "internal number", "pos_x": "map position", "pos_y": "map position", "port_count": "worked out from ports.csv",
              "miss_count": "internal counter", "dhcp_pool": "worked out", "dhcp_reported": "internal flag",
              "offline_alerted": "internal flag", "conflict_count": "internal counter", "conflict_since": "internal",
              "net_name_missing_scans": "internal counter"},
    "host_macs": {"host_id": "shown as the device IP"},
    "host_aliases": {"id": "internal number", "host_id": "shown as the device IP", "miss_count": "internal counter"},
    "ports": {"id": "internal number", "host_id": "shown as the device IP"},
    "alias_ports": {"id": "internal number", "alias_id": "shown as the extra address"},
    "connections": {"id": "internal number"},
    "connection_vlans": {"connection_id": "joined into links.csv", "vlan_id": "joined into links.csv"},
    "vlans": {"id": "internal number"},
    "subnets": {"id": "internal number"},
    "services": {"id": "internal number", "host_id": "shown as the device IP", "monitor_alerted": "internal flag",
                 "maint_window_id": "internal link"},
    "service_dependencies": {"id": "internal number", "from_service_id": "shown as names", "to_service_id": "shown as names"},
    "maintenance_windows": {"id": "internal number", "series_id": "shown as the repeating title"},
    "maintenance_series": {"id": "internal number"},
    "scan_schedules": {"id": "internal number", "subnet_id": "shown as the network", "profile_id": "shown as the profile name"},
    "scan_profiles": {"id": "internal number"},
    "scan_runs": {"id": "internal number", "subnet_id": "shown as the network", "schedule_id": "shown as the schedule name"},
    "change_events": {"id": "internal number", "run_id": "internal link"},
    "host_events": {"id": "internal number", "host_id": "shown as the device IP", "folded_from": "internal link (undo of a fold)"},
    "monitor_events": {"id": "internal number", "service_id": "shown as the service name"},
    "ssh_keys": {"id": "internal number"},
    "ssh_access": {"id": "internal number", "ssh_key_id": "shown as the key name"},
    "ssh_found_keys": {"id": "internal number", "host_id": "shown as the device IP", "blob": "the raw key (the fingerprint identifies it)"},
    "ssh_key_marks": {"id": "internal number", "host_id": "shown as the device IP", "blob": "the raw key (the fingerprint identifies it)"},
    "ssh_installs": {"id": "internal number", "host_id": "shown as the device IP"},
    "ssh_install_keys": {"install_id": "joined into ssh_key_installs.csv", "fingerprint": "joined", "name": "joined"},
    "status_notices": {"id": "internal number"},
    "status_notes": {},
    "status_look": {},
    "problems": {"id": "internal number", "key": "internal", "kind": "internal", "big": "internal",
                 "context": "the last pop-up messages, kept for bug reports", "ref": "internal link"},
    "api_keys": {"id": "internal number", "key_hash": "SECRET: never exported", "refused_via_proxy": "internal flag",
                 "expiry_warned": "internal flag", "refused_alerted": "internal flag"},
    "trusted_proxies": {"id": "internal number"},
    "allowed_hosts": {},
}

# Whole tables left out, with why.
LEFT_OUT_TABLES = {
    "announce_outbox": "posts waiting for or sent to your announcement channel (temporary queue)",
    "fold_log": "undo snapshots of folded old addresses (kept 90 days; the history itself is exported with the device)",
    "ai_action_log": "AI history is private (it can quote anything you asked)",
    "ai_digests": "AI history is private",
    "ai_explanations": "AI history is private",
    "llm_analyses": "AI history is private",
    "csp_reports": "a technical log of things the browser blocked",
    "refused_hosts": "a technical log of names Boltarr refused",
    "alert_queue": "alerts waiting to be sent (temporary)",
    "app_meta": "Boltarr's own bookkeeping",
    "ui_layout": "column widths and order on your screen",
    "status_assets": "your status page logo and tab icon (images)",
}

# Settings (config.yaml), section → {setting: exported?}. True = in settings.csv; a string = left out, with why.
SETTINGS = {
    "general": {"timezone": True, "short_names": True},
    "llm": {"provider": True, "base_url": True, "api_key": "SECRET", "model": True, "timeout": True, "long_timeout": True, "num_ctx": True},
    "notifications": {"enabled": True, "server": True, "topic": "SECRET: on ntfy.sh the topic is the password", "token": "SECRET"},
    "telegram": {"enabled": True, "token": "SECRET", "chat_id": "private: identifies your Telegram chat"},
    "monitoring": {"check_seconds": True, "alert_after_minutes": True, "quiet_enabled": True, "quiet_start": True, "quiet_end": True,
                   "suppress_when_host_down": True},
    "statuspage": {"enabled": True, "url": True, "token": "SECRET", "stale_minutes": True},
    "liveness": {"enabled": True, "interval_minutes": True, "offline_after": True},
    "change_tracking": {k: True for k in ("enabled", "host_new", "port_opened", "port_closed", "mac_changed", "hostname_changed",
                                          "host_offline", "host_online", "retention_days")},
    "change_alerts": {**{k: True for k in ("enabled", "scope", "host_new", "port_opened", "port_closed", "mac_changed", "mac_shared",
                                           "api_key_refused", "hostname_changed", "host_offline", "host_online", "include_mac",
                                           "include_aliases", "on_scan", "digest_enabled", "digest_time", "digest_services",
                                           "digest_ai", "digest_ai_model")}, "last_digest": "internal: when the last digest went out"},
    "ai_history": {"enabled": True, "keep_per_item": True, "keep_days": True},
    "ip_history": {"stale_days": True, "gone_days": True},
    "internet_check": {"enabled": True, "interval_minutes": True, "targets": True},
    "auth": {"enabled": True, "username": True, "password_hash": "SECRET", "secret": "SECRET", "session_days": True,
             "setup_pending": "internal", "trust_proxy": True, "proxy_header": True, "trusted_proxies": "old setting (see reverse_proxies.csv)"},
    "security": {"frame_origins": True},
    "ui": {"start_level": True, "welcome_done": "internal"},
}

# A column or setting with one of these in its name is never exported (a public key is fine).
_SECRET_NAME = re.compile(r"(password|passwd|secret|token|api_?key|hash)", re.I)
_PUBLIC_OK = {"public_key"}
# Addresses that may carry a login: user:pass@ and ?token= / &key= style parts.
_URL_LOGIN = re.compile(r"(?i)(\w+://)[^/\s:@]+:[^/\s@]+@")
_URL_SECRET = re.compile(r"(?i)([?&](?:token|key|api_?key|apikey|password|passwd|secret|auth|access_token)=)[^&#\s]+")


def scrub_url(v):
    if not isinstance(v, str) or not v:
        return v
    return _URL_SECRET.sub(r"\1<hidden>", _URL_LOGIN.sub(r"\1<user>:<hidden>@", v))


def _cell(v):
    """As the Hosts export: a leading ' stops a spreadsheet from running a cell as a formula."""
    if v is None:
        return ""
    if isinstance(v, (int, float)) and not isinstance(v, bool):
        return v
    s = str(v)
    return "'" + s if s[:1] in ("=", "+", "-", "@", "\t", "\r") else s


def _safe_header(col: str) -> bool:
    return col in _PUBLIC_OK or not _SECRET_NAME.search(col)


def _csv(rows, cols) -> bytes:
    buf = io.StringIO()
    w = csv.writer(buf)
    w.writerow([h for _, h in cols])
    for r in rows:
        w.writerow([_cell(scrub_url(r[c]) if isinstance(r[c], str) else r[c]) for c, _ in cols])
    return ("﻿" + buf.getvalue()).encode("utf-8")      # BOM: Excel opens UTF-8 names correctly


def _names(conn):
    """Readable names for the id lists in maintenance rows."""
    svc = {r[0]: r[1] for r in conn.execute("SELECT id, name FROM services")}
    host = {r[0]: r[1] or r[2] for r in conn.execute("SELECT id, ip, hostname FROM hosts")}
    host_ip = {r[0]: r[1] for r in conn.execute("SELECT id, ip FROM hosts")}
    return svc, host, host_ip


def _id_list(raw, names) -> str:
    try:
        ids = json.loads(raw or "[]")
    except ValueError:
        return ""
    return ", ".join(str(names.get(i, f"(deleted #{i})")) for i in ids if isinstance(i, int))


def settings_rows() -> list:
    cfg = get_config()
    rows = []
    for section, keys in SETTINGS.items():
        for k, ok in keys.items():
            if ok is True and _safe_header(k):
                v = (cfg.get(section) or {}).get(k)
                rows.append({"section": section, "setting": k,
                             "value": scrub_url(v) if isinstance(v, str) else json.dumps(v) if isinstance(v, (bool, list, dict)) else v})
    return rows


def _readme(counts: dict, version: str) -> bytes:
    now = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M UTC")
    lines = [f"Boltarr export — made {now} by Boltarr {version}", "",
             "All your Boltarr data as spreadsheets (CSV). Open them in Excel, Numbers, LibreOffice or any text editor.",
             "Times are in UTC (world time). '1 = yes' columns: 1 means yes, 0 or empty means no.",
             "This is for reading and keeping, not for restoring: to move or restore Boltarr, use Settings → Data → Backup.", "",
             "Not included, on purpose:",
             "- passwords, tokens, keys and other secrets (your AI key, ntfy/Telegram/status page tokens, the ntfy topic, API key codes);",
             "- AI history (it can quote anything you asked), and Boltarr's technical logs;",
             "- logins inside addresses are replaced with <hidden>.",
             "It still holds your network map (addresses, names, MACs, notes). Keep it somewhere private.", "",
             "Files:"]
    for name, n in counts.items():
        lines.append(f"- {name}: {n} row{'s' if n != 1 else ''}")
    return ("\n".join(lines) + "\n").encode("utf-8")


def build_zip(version: str) -> bytes:
    out = io.BytesIO()
    counts = {}
    with get_conn() as conn, zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
        svc, host, host_ip = _names(conn)
        for name, (sql, cols) in FILES.items():
            assert all(_safe_header(c) for c, _ in cols), name          # belt and braces: never a secret column
            rows = [dict(r) for r in conn.execute(sql)]
            if name in ("maintenance.csv", "maintenance_repeating.csv"):
                for r in rows:
                    r["service_ids"] = _id_list(r.get("service_ids"), svc)
                    r["host_ids"] = _id_list(r.get("host_ids"), host)
            z.writestr(name, _csv(rows, cols))
            counts[name] = len(rows)
        srows = settings_rows()
        z.writestr("settings.csv", _csv(srows, [("section", "Section"), ("setting", "Setting"), ("value", "Value")]))
        counts["settings.csv"] = len(srows)
        z.writestr("README.txt", _readme(counts, version))
    return out.getvalue()
