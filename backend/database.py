import os
import sqlite3
from pathlib import Path

# Data lives in <repo>/data by default; BOLTARR_DATA_DIR overrides it (holds the
# DB and config.yaml) — handy for a preview instance or a custom deployment path.
_DATA_DIR = Path(os.environ.get("BOLTARR_DATA_DIR") or (Path(__file__).parent.parent / "data"))
DB_PATH = _DATA_DIR / "boltarr.db"


def get_conn(path=None):
    path = Path(path) if path else DB_PATH
    path.parent.mkdir(exist_ok=True)
    conn = sqlite3.connect(path, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA foreign_keys=ON")
    return conn


class MigrationError(RuntimeError):
    """A database upgrade step failed for a reason other than "already done" (F-37)."""


# The only errors an upgrade step may skip: the column/table/index is already there.
_ALREADY_DONE = ("duplicate column name", "already exists")


def _migrate(conn, sql: str) -> bool:
    """Run one upgrade step. True = it ran now, False = it was already done."""
    try:
        conn.execute(sql)
        conn.commit()
        return True
    except sqlite3.OperationalError as e:
        if any(m in str(e).lower() for m in _ALREADY_DONE):
            return False
        first = " ".join(sql.split())[:90]
        raise MigrationError(f"Boltarr couldn't upgrade its database: {e} (step: {first}). "
                             "Nothing after this step was changed — restore a backup or report this.") from e


def init_db(path=None):
    """Create/upgrade the schema (idempotent, additive only). path = another DB
    file (a backup being checked before restore); default = the live DB."""
    with get_conn(path) as conn:
        conn.executescript("""
            CREATE TABLE IF NOT EXISTS subnets (
                id          INTEGER PRIMARY KEY AUTOINCREMENT,
                name        TEXT NOT NULL,
                cidr        TEXT NOT NULL UNIQUE,
                description TEXT,
                created_at  TEXT DEFAULT (datetime('now'))
            );

            CREATE TABLE IF NOT EXISTS scan_runs (
                id           INTEGER PRIMARY KEY AUTOINCREMENT,
                subnet_id    INTEGER REFERENCES subnets(id) ON DELETE CASCADE,
                started_at   TEXT DEFAULT (datetime('now')),
                completed_at TEXT,
                status       TEXT DEFAULT 'running',
                hosts_found  INTEGER DEFAULT 0
            );

            CREATE TABLE IF NOT EXISTS hosts (
                id          INTEGER PRIMARY KEY AUTOINCREMENT,
                ip          TEXT NOT NULL UNIQUE,
                mac         TEXT,
                hostname    TEXT,
                os_guess    TEXT,
                device_type TEXT,
                vendor      TEXT,
                notes       TEXT,
                first_seen  TEXT DEFAULT (datetime('now')),
                last_seen   TEXT DEFAULT (datetime('now'))
            );

            CREATE TABLE IF NOT EXISTS ports (
                id       INTEGER PRIMARY KEY AUTOINCREMENT,
                host_id  INTEGER REFERENCES hosts(id) ON DELETE CASCADE,
                port     INTEGER NOT NULL,
                protocol TEXT NOT NULL DEFAULT 'tcp',
                state    TEXT,
                service  TEXT,
                version  TEXT,
                manual   INTEGER NOT NULL DEFAULT 0,
                UNIQUE(host_id, port, protocol)
            );

            CREATE TABLE IF NOT EXISTS llm_analyses (
                id         INTEGER PRIMARY KEY AUTOINCREMENT,
                host_id    INTEGER REFERENCES hosts(id) ON DELETE CASCADE,
                model      TEXT,
                analysis   TEXT,
                created_at TEXT DEFAULT (datetime('now'))
            );

            CREATE TABLE IF NOT EXISTS connections (
                id         INTEGER PRIMARY KEY AUTOINCREMENT,
                src_ip     TEXT NOT NULL,
                dst_ip     TEXT NOT NULL,
                type       TEXT NOT NULL DEFAULT 'wired',
                label      TEXT,
                created_at TEXT DEFAULT (datetime('now')),
                UNIQUE(src_ip, dst_ip)
            );

            CREATE TABLE IF NOT EXISTS services (
                id          INTEGER PRIMARY KEY AUTOINCREMENT,
                host_id     INTEGER REFERENCES hosts(id) ON DELETE CASCADE,
                name        TEXT NOT NULL,
                description TEXT,
                port        INTEGER,
                protocol    TEXT NOT NULL DEFAULT 'tcp',
                status      TEXT NOT NULL DEFAULT 'unknown',
                url         TEXT,
                icon        TEXT,
                created_at  TEXT DEFAULT (datetime('now'))
            );

            CREATE TABLE IF NOT EXISTS vlans (
                id    INTEGER PRIMARY KEY AUTOINCREMENT,
                tag   INTEGER NOT NULL UNIQUE,
                name  TEXT NOT NULL,
                color TEXT NOT NULL DEFAULT '#888888'
            );

            CREATE TABLE IF NOT EXISTS connection_vlans (
                connection_id INTEGER REFERENCES connections(id) ON DELETE CASCADE,
                vlan_id       INTEGER REFERENCES vlans(id) ON DELETE CASCADE,
                PRIMARY KEY (connection_id, vlan_id)
            );

            CREATE TABLE IF NOT EXISTS host_aliases (
                id      INTEGER PRIMARY KEY AUTOINCREMENT,
                host_id INTEGER NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
                ip      TEXT NOT NULL UNIQUE
            );

            CREATE TABLE IF NOT EXISTS ssh_keys (
                id          INTEGER PRIMARY KEY AUTOINCREMENT,
                name        TEXT NOT NULL,
                public_key  TEXT NOT NULL,
                fingerprint TEXT,
                created_at  TEXT DEFAULT (datetime('now'))
            );

            CREATE TABLE IF NOT EXISTS ssh_access (
                id         INTEGER PRIMARY KEY AUTOINCREMENT,
                ssh_key_id INTEGER NOT NULL REFERENCES ssh_keys(id) ON DELETE CASCADE,
                host_ip    TEXT NOT NULL,
                username   TEXT NOT NULL DEFAULT 'root',
                created_at TEXT DEFAULT (datetime('now')),
                UNIQUE(ssh_key_id, host_ip, username)
            );
        """)

        # Migrate existing DBs that predate new columns
        for sql in [
            "ALTER TABLE hosts ADD COLUMN notes TEXT",
            "ALTER TABLE ports ADD COLUMN manual INTEGER NOT NULL DEFAULT 0",
            "ALTER TABLE connections ADD COLUMN port_mode TEXT",
            "ALTER TABLE hosts ADD COLUMN pos_x REAL",
            "ALTER TABLE hosts ADD COLUMN pos_y REAL",
            "ALTER TABLE hosts ADD COLUMN tier INTEGER",
            "ALTER TABLE connections ADD COLUMN speed TEXT",
            "ALTER TABLE connections ADD COLUMN tagged_only INTEGER NOT NULL DEFAULT 0",
            "ALTER TABLE hosts ADD COLUMN port_count INTEGER NOT NULL DEFAULT 1",
            "ALTER TABLE hosts ADD COLUMN has_wifi INTEGER NOT NULL DEFAULT 0",
            "ALTER TABLE hosts ADD COLUMN is_dhcp INTEGER NOT NULL DEFAULT 0",
            "ALTER TABLE hosts ADD COLUMN dhcp_pool TEXT",
            "ALTER TABLE hosts ADD COLUMN is_dns INTEGER NOT NULL DEFAULT 0",
            "ALTER TABLE hosts ADD COLUMN source TEXT NOT NULL DEFAULT 'scanned'",
            "ALTER TABLE scan_runs ADD COLUMN type TEXT NOT NULL DEFAULT 'scan'",
            "ALTER TABLE scan_runs ADD COLUMN host_ip TEXT",
            "ALTER TABLE services ADD COLUMN container_ip TEXT",
            "ALTER TABLE services ADD COLUMN monitored INTEGER NOT NULL DEFAULT 0",
            "ALTER TABLE services ADD COLUMN monitor_status TEXT DEFAULT 'unknown'",
            "ALTER TABLE services ADD COLUMN monitor_last_check TEXT",
            "ALTER TABLE services ADD COLUMN monitor_last_change TEXT",
            "ALTER TABLE services ADD COLUMN monitor_fail_since TEXT",
            "ALTER TABLE services ADD COLUMN monitor_alerted INTEGER NOT NULL DEFAULT 0",
            "ALTER TABLE services ADD COLUMN public INTEGER NOT NULL DEFAULT 0",
            "ALTER TABLE services ADD COLUMN public_name TEXT",
            "ALTER TABLE services ADD COLUMN check_type TEXT",   # http | tcp | icmp | NULL(auto-infer)
            "ALTER TABLE services ADD COLUMN monitor_resume_at TEXT",   # paused until (UTC ISO); NULL = no end
            # DHCP range lives on the subnet (one range per subnet for now; multi-pool
            # per subnet can be added later if requested). Hosts are classified static/
            # dynamic by whether their IP falls in it; static_override forces a value.
            "ALTER TABLE subnets ADD COLUMN dhcp_start TEXT",
            "ALTER TABLE subnets ADD COLUMN dhcp_end TEXT",
            "ALTER TABLE hosts ADD COLUMN static_override TEXT",  # NULL=auto | 'static' | 'dynamic'
            # Alias IPs are pinged on their own (F-10): each keeps its own liveness
            "ALTER TABLE host_aliases ADD COLUMN online INTEGER",
            "ALTER TABLE host_aliases ADD COLUMN miss_count INTEGER NOT NULL DEFAULT 0",
            "ALTER TABLE host_aliases ADD COLUMN last_seen TEXT",
            """CREATE TABLE IF NOT EXISTS monitor_events (
                id         INTEGER PRIMARY KEY AUTOINCREMENT,
                service_id INTEGER NOT NULL REFERENCES services(id) ON DELETE CASCADE,
                status     TEXT NOT NULL,          -- 'up' | 'down'
                ts         TEXT NOT NULL           -- UTC ISO8601
            )""",
            "CREATE INDEX IF NOT EXISTS idx_monitor_events_svc_ts ON monitor_events(service_id, ts)",
            """CREATE TABLE IF NOT EXISTS service_dependencies (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                from_service_id INTEGER NOT NULL REFERENCES services(id) ON DELETE CASCADE,
                to_service_id   INTEGER NOT NULL REFERENCES services(id) ON DELETE CASCADE,
                UNIQUE(from_service_id, to_service_id)
            )""",
            # Reusable scan profiles (options as JSON). Built-ins are seeded below
            # and can't be deleted; users add their own. Used by manual scans,
            # per-host probes, and (later) scheduled scans.
            """CREATE TABLE IF NOT EXISTS scan_profiles (
                id       INTEGER PRIMARY KEY AUTOINCREMENT,
                name     TEXT NOT NULL UNIQUE,
                builtin  INTEGER NOT NULL DEFAULT 0,
                options  TEXT NOT NULL DEFAULT '{}'
            )""",
            # Change-tracking log: what a scan found different vs. the last known
            # state. type: host_new | port_opened | port_closed | mac_changed |
            # hostname_changed. Pruned to a configurable retention window.
            """CREATE TABLE IF NOT EXISTS change_events (
                id        INTEGER PRIMARY KEY AUTOINCREMENT,
                ts        TEXT NOT NULL,
                ip        TEXT NOT NULL,
                type      TEXT NOT NULL,
                port      INTEGER,
                old_value TEXT,
                new_value TEXT
            )""",
            "CREATE INDEX IF NOT EXISTS idx_change_events_ts ON change_events(ts)",
            "CREATE INDEX IF NOT EXISTS idx_change_events_ip ON change_events(ip, ts)",
            "ALTER TABLE change_events ADD COLUMN run_id INTEGER",   # groups events by scan run
            "ALTER TABLE hosts ADD COLUMN no_mac_alert INTEGER NOT NULL DEFAULT 0",  # per-IP MAC-alert opt-out
            # Liveness (ping tier): online = 1/0/NULL(unknown); miss_count tracks
            # consecutive missed sweeps; no_offline_alert opts a host out of offline alerts.
            "ALTER TABLE hosts ADD COLUMN online INTEGER",
            "ALTER TABLE hosts ADD COLUMN miss_count INTEGER NOT NULL DEFAULT 0",
            "ALTER TABLE hosts ADD COLUMN no_offline_alert INTEGER NOT NULL DEFAULT 0",
            # Scheduled scans. A schedule = target (subnet all/one × host filter) +
            # timing (interval hours OR weekly days+time) + a scan profile. The
            # scheduler loop runs due schedules through the normal scan engine.
            """CREATE TABLE IF NOT EXISTS scan_schedules (
                id             INTEGER PRIMARY KEY AUTOINCREMENT,
                name           TEXT NOT NULL,
                enabled        INTEGER NOT NULL DEFAULT 1,
                subnet_id      INTEGER REFERENCES subnets(id) ON DELETE CASCADE,  -- NULL = all subnets
                host_filter    TEXT NOT NULL DEFAULT 'all',   -- all | static | dynamic | unknown
                profile_id     INTEGER REFERENCES scan_profiles(id) ON DELETE SET NULL,
                timing_type    TEXT NOT NULL DEFAULT 'interval',  -- interval | weekly
                interval_hours REAL,                          -- for timing_type=interval
                days_of_week   TEXT,                           -- weekly: CSV of 0-6 (Mon=0..Sun=6)
                at_time        TEXT,                           -- weekly: 'HH:MM' local
                last_run       TEXT,                           -- ISO of last fire
                created_at     TEXT DEFAULT (datetime('now'))
            )""",
            "ALTER TABLE scan_runs ADD COLUMN schedule_id INTEGER",   # which schedule triggered it (NULL = manual)
            "ALTER TABLE scan_runs ADD COLUMN note TEXT",             # e.g. skip reason
            # Active window: a schedule only fires between window_start and window_end
            # (local 'HH:MM'; both NULL = always). Gates automatic firing, not Run now.
            "ALTER TABLE scan_schedules ADD COLUMN window_start TEXT",
            "ALTER TABLE scan_schedules ADD COLUMN window_end TEXT",
            # Silent schedule: records changes as usual but sends no per-scan alert
            # (its changes still appear in the daily digest).
            "ALTER TABLE scan_schedules ADD COLUMN silent INTEGER NOT NULL DEFAULT 0",
            # DHCP warnings (dhcp_check.py): per-host opt-out, and what the daily
            # digest already reported (so each warning is sent once)
            "ALTER TABLE hosts ADD COLUMN no_dhcp_warn INTEGER NOT NULL DEFAULT 0",
            "ALTER TABLE hosts ADD COLUMN dhcp_reported TEXT",
            "ALTER TABLE subnets ADD COLUMN pool_reported INTEGER NOT NULL DEFAULT 0",
            # Subnets page (v0.24.0): hidden on the Topology map, remembered across reloads
            "ALTER TABLE subnets ADD COLUMN map_hidden INTEGER NOT NULL DEFAULT 0",
            # Host up/down history (liveness), for host uptime %/outages — mirrors
            # monitor_events for services. status: 'up' | 'down'.
            """CREATE TABLE IF NOT EXISTS host_events (
                id      INTEGER PRIMARY KEY AUTOINCREMENT,
                host_id INTEGER NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
                status  TEXT NOT NULL,
                ts      TEXT NOT NULL
            )""",
            "CREATE INDEX IF NOT EXISTS idx_host_events_host_ts ON host_events(host_id, ts)",
            # Which hosts appear on the public status page (Phase 3).
            "ALTER TABLE hosts ADD COLUMN public INTEGER NOT NULL DEFAULT 0",
            "ALTER TABLE hosts ADD COLUMN public_name TEXT",
            # What the browser blocked (enforced policy) or would block under the
            # strict, no-inline-code policy (report-only). See security.py.
            """CREATE TABLE IF NOT EXISTS csp_reports (
                id         INTEGER PRIMARY KEY AUTOINCREMENT,
                mode       TEXT NOT NULL,
                directive  TEXT NOT NULL,
                blocked    TEXT NOT NULL DEFAULT '',
                source     TEXT NOT NULL DEFAULT '',
                line       INTEGER NOT NULL DEFAULT 0,
                sample     TEXT NOT NULL DEFAULT '',
                count      INTEGER NOT NULL DEFAULT 1,
                first_seen TEXT NOT NULL,
                last_seen  TEXT NOT NULL
            )""",
            # Outage explanations (v0.25.0, AI Tier 3): every run is kept (history);
            # the newest one for an outage is shown. kind = 'service' | 'host'.
            """CREATE TABLE IF NOT EXISTS ai_explanations (
                id           INTEGER PRIMARY KEY AUTOINCREMENT,
                kind         TEXT NOT NULL,
                target_id    INTEGER NOT NULL,
                outage_start TEXT NOT NULL,
                facts        TEXT NOT NULL DEFAULT '[]',
                summary      TEXT,
                model        TEXT,
                ai_error     TEXT,
                created_at   TEXT DEFAULT (datetime('now'))
            )""",
            "CREATE INDEX IF NOT EXISTS idx_ai_explanations_target ON ai_explanations(kind, target_id)",
            # AI actions record (v0.26.0): each Do it (done/failed) and Cancel on a chat
            # action card. item = "host:<id>" | "service:<id>" | "subnet:<id>" | "other",
            # for keep-N-per-item. Kept and cleaned up by the AI history settings.
            """CREATE TABLE IF NOT EXISTS ai_action_log (
                id         INTEGER PRIMARY KEY AUTOINCREMENT,
                item       TEXT NOT NULL DEFAULT 'other',
                action     TEXT NOT NULL,
                title      TEXT NOT NULL,
                detail     TEXT,
                result     TEXT NOT NULL,
                message    TEXT,
                model      TEXT,
                asked      TEXT,
                created_at TEXT DEFAULT (datetime('now'))
            )""",
            # Daily digests that carried an AI summary (v0.25.0), for "Past digests".
            # Kept and cleaned up by the AI history settings (backend/ai_history.py).
            """CREATE TABLE IF NOT EXISTS ai_digests (
                id         INTEGER PRIMARY KEY AUTOINCREMENT,
                title      TEXT NOT NULL,
                body       TEXT NOT NULL,
                summary    TEXT,
                model      TEXT,
                created_at TEXT DEFAULT (datetime('now'))
            )""",
            # v0.27.0 (F-17): 1 = this host's "went offline" alert really went out
            # (or is waiting in alert_queue), so its services' down-alerts may be held.
            "ALTER TABLE hosts ADD COLUMN offline_alerted INTEGER NOT NULL DEFAULT 0",
            # v0.27.0 (F-28): a pause (not "monitoring off"): when it started and the
            # optional reason, which the status page shows as Maintenance.
            "ALTER TABLE services ADD COLUMN monitor_paused_at TEXT",
            "ALTER TABLE services ADD COLUMN monitor_pause_reason TEXT",
            # v0.27.0 (F-29): HTTP replies that count as up, e.g. "200-299" or "200,404";
            # NULL = any reply below 500.
            "ALTER TABLE services ADD COLUMN accepted_codes TEXT",
            # v0.27.0 (F-17/F-27): alerts held back by quiet hours or a failed send,
            # sent later as one summary. reason = 'quiet' | 'failed'.
            """CREATE TABLE IF NOT EXISTS alert_queue (
                id     INTEGER PRIMARY KEY AUTOINCREMENT,
                ts     TEXT NOT NULL,
                reason TEXT NOT NULL,
                line   TEXT NOT NULL
            )""",
            # v0.27.0 (F-34): hosts a scan couldn't finish, as JSON [{ip, error}]
            # (the run still completes: "completed with problems").
            "ALTER TABLE scan_runs ADD COLUMN problems TEXT",
            # v0.27.0 (F-24): a host's second address keeps its own ports, so the
            # two addresses are never compared with each other. ports_tracked = 1
            # once this address has been scanned on its own (the first look is
            # the baseline, not "ports opened").
            """CREATE TABLE IF NOT EXISTS alias_ports (
                id       INTEGER PRIMARY KEY AUTOINCREMENT,
                alias_id INTEGER NOT NULL REFERENCES host_aliases(id) ON DELETE CASCADE,
                port     INTEGER NOT NULL,
                protocol TEXT NOT NULL DEFAULT 'tcp',
                state    TEXT,
                service  TEXT,
                version  TEXT,
                UNIQUE(alias_id, port, protocol)
            )""",
            "ALTER TABLE host_aliases ADD COLUMN ports_tracked INTEGER NOT NULL DEFAULT 0",
            # v0.27.0 (F-42): indexes for the lookups that scan the whole table
            "CREATE INDEX IF NOT EXISTS idx_scan_runs_started ON scan_runs(started_at)",
            "CREATE INDEX IF NOT EXISTS idx_scan_runs_subnet_status ON scan_runs(subnet_id, status)",
            "CREATE INDEX IF NOT EXISTS idx_change_events_run ON change_events(run_id)",
            "CREATE INDEX IF NOT EXISTS idx_services_host ON services(host_id)",
            "CREATE INDEX IF NOT EXISTS idx_host_aliases_host ON host_aliases(host_id)",
            # v0.27.0 (F-20): a name / vendor / OS you set stays — scans keep what the
            # network reports in net_* (shown as a hover hint) and only fill fields you
            # haven't set. Names already in Boltarr count as yours (left as they are).
            ("ALTER TABLE hosts ADD COLUMN hostname_set INTEGER NOT NULL DEFAULT 0",
             "UPDATE hosts SET hostname_set=1 WHERE hostname IS NOT NULL AND hostname != ''"),
            "ALTER TABLE hosts ADD COLUMN net_hostname TEXT",
            ("ALTER TABLE hosts ADD COLUMN vendor_set INTEGER NOT NULL DEFAULT 0",
             "UPDATE hosts SET vendor_set=1 WHERE source='manual' AND vendor IS NOT NULL AND vendor != ''"),
            "ALTER TABLE hosts ADD COLUMN net_vendor TEXT",
            ("ALTER TABLE hosts ADD COLUMN os_set INTEGER NOT NULL DEFAULT 0",
             "UPDATE hosts SET os_set=1 WHERE source='manual' AND os_guess IS NOT NULL AND os_guess != ''"),
            "ALTER TABLE hosts ADD COLUMN net_os TEXT",
            # v0.28.0 (R-22): planned maintenance. Times in UTC; service_ids/host_ids are
            # JSON lists (a device covers all its services); state planned|active|done.
            """CREATE TABLE IF NOT EXISTS maintenance_windows (
                id          INTEGER PRIMARY KEY AUTOINCREMENT,
                title       TEXT NOT NULL,
                note        TEXT NOT NULL DEFAULT '',
                starts_at   TEXT NOT NULL,
                ends_at     TEXT NOT NULL,
                service_ids TEXT NOT NULL DEFAULT '[]',
                host_ids    TEXT NOT NULL DEFAULT '[]',
                state       TEXT NOT NULL DEFAULT 'planned',
                created_at  TEXT DEFAULT (datetime('now'))
            )""",
            # the window that paused this service (cleared when you change it by hand)
            "ALTER TABLE services ADD COLUMN maint_window_id INTEGER",
            "ALTER TABLE services ADD COLUMN alerts_quiet INTEGER NOT NULL DEFAULT 0",   # Bundle 3 (R-19) 🔕 quiet
            # S-44: a Virtual link can mean "dst runs on src" (a container/VM on its host). One stored
            # thing — the link on the map IS the "runs on" — and one host per container/VM.
            "ALTER TABLE connections ADD COLUMN runs_on INTEGER NOT NULL DEFAULT 0",
            "CREATE UNIQUE INDEX IF NOT EXISTS idx_conn_runs_on_child ON connections(dst_ip) WHERE runs_on=1",
            # S-45: a favourite device gets a tile on Home (shared by every browser, kept in backups)
            "ALTER TABLE hosts ADD COLUMN favourite INTEGER NOT NULL DEFAULT 0",
            # F-49: is the network's name still confirmed by the router's DNS? (backend/identity.py)
            "ALTER TABLE hosts ADD COLUMN net_name_checked_at TEXT",
            "ALTER TABLE hosts ADD COLUMN net_name_missing_since TEXT",
            "ALTER TABLE hosts ADD COLUMN net_name_missing_scans INTEGER NOT NULL DEFAULT 0",
            """CREATE TABLE IF NOT EXISTS name_history (
                id      INTEGER PRIMARY KEY AUTOINCREMENT,
                host_id INTEGER NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
                name    TEXT NOT NULL,
                until   TEXT NOT NULL,
                why     TEXT
            )""",
            "CREATE INDEX IF NOT EXISTS idx_name_history_host ON name_history(host_id)",
            # F-49: which new devices alert on this network ('' = the general setting)
            "ALTER TABLE subnets ADD COLUMN new_host_alert TEXT",
            # S-55: how long the router lends an address (seconds; NULL = assumed 24 h), and where it came from
            "ALTER TABLE subnets ADD COLUMN dhcp_lease_s INTEGER",
            "ALTER TABLE subnets ADD COLUMN dhcp_lease_src TEXT",      # typed | detected
            "ALTER TABLE subnets ADD COLUMN dhcp_lease_at TEXT",
            # S-53: folding a device's old address rows into its current row, with a 90-day undo
            """CREATE TABLE IF NOT EXISTS fold_log (
                id           INTEGER PRIMARY KEY AUTOINCREMENT,
                folded_at    TEXT NOT NULL,
                old_ip       TEXT NOT NULL,
                old_host_id  INTEGER NOT NULL,
                into_host_id INTEGER,
                how          TEXT NOT NULL,
                mode         TEXT NOT NULL,
                snapshot     TEXT NOT NULL,
                undone_at    TEXT
            )""",
            "CREATE INDEX IF NOT EXISTS idx_fold_log_into ON fold_log(into_host_id)",
            "ALTER TABLE host_events ADD COLUMN folded_from INTEGER",
            "ALTER TABLE name_history ADD COLUMN folded_from INTEGER",
            # S-57: 📣 Announcements to everyone in the owner's Telegram channel (announce.py)
            """CREATE TABLE IF NOT EXISTS announce_outbox (
                id          INTEGER PRIMARY KEY AUTOINCREMENT,
                key         TEXT NOT NULL UNIQUE,
                kind        TEXT NOT NULL,
                text        TEXT NOT NULL,
                due_at      TEXT NOT NULL,
                state       TEXT NOT NULL DEFAULT 'pending',
                ref_window  INTEGER,
                edit_of     INTEGER,
                tg_msg_id   INTEGER,
                tries       INTEGER NOT NULL DEFAULT 0,
                last_error  TEXT,
                created_at  TEXT NOT NULL,
                sent_at     TEXT
            )""",
            "CREATE INDEX IF NOT EXISTS idx_announce_due ON announce_outbox(state, due_at)",
            "ALTER TABLE maintenance_windows ADD COLUMN announce INTEGER NOT NULL DEFAULT 0",
            "ALTER TABLE maintenance_windows ADD COLUMN announce_text TEXT",
            "ALTER TABLE maintenance_windows ADD COLUMN announced_at TEXT",
            # Bundle 3 (R-24): repeating maintenance. The rule lives here; tick() keeps real
            # maintenance_windows rows for the next 35 days (series_id + occurrence_date).
            """CREATE TABLE IF NOT EXISTS maintenance_series (
                id           INTEGER PRIMARY KEY AUTOINCREMENT,
                title        TEXT NOT NULL,
                note         TEXT NOT NULL DEFAULT '',
                start_time   TEXT NOT NULL,                -- HH:MM, local wall clock (Settings timezone)
                duration_min INTEGER NOT NULL,             -- end = start + this (safe across clock changes)
                recurrence   TEXT NOT NULL,                -- weekly | monthly_date | monthly_nth
                weekdays     TEXT NOT NULL DEFAULT '',     -- weekly: '0,6' (Mon=0)
                month_day    INTEGER,                      -- monthly_date: 1-31 (past the month's end = its last day)
                nth          INTEGER,                      -- monthly_nth: 1-4, -1 = last
                nth_weekday  INTEGER,                      -- monthly_nth: 0-6 (Mon=0)
                starts_on    TEXT NOT NULL,                -- first local date it may run
                until_date   TEXT,                         -- last local date it may run (NULL = no end)
                service_ids  TEXT NOT NULL DEFAULT '[]',
                host_ids     TEXT NOT NULL DEFAULT '[]',
                skips        TEXT NOT NULL DEFAULT '[]',   -- local dates skipped once (never re-created)
                created_at   TEXT DEFAULT (datetime('now'))
            )""",
            "ALTER TABLE maintenance_windows ADD COLUMN series_id INTEGER",
            "ALTER TABLE maintenance_windows ADD COLUMN occurrence_date TEXT",
            "ALTER TABLE maintenance_windows ADD COLUMN detached INTEGER NOT NULL DEFAULT 0",   # changed "this time only"
            # Status page bundle: the status page is managed from Boltarr (statuslook.py)
            "CREATE TABLE IF NOT EXISTS status_look (k TEXT PRIMARY KEY, v TEXT NOT NULL)",
            """CREATE TABLE IF NOT EXISTS status_assets (
                kind TEXT PRIMARY KEY, mime TEXT NOT NULL, data BLOB NOT NULL, hash TEXT NOT NULL)""",
            """CREATE TABLE IF NOT EXISTS status_notices (
                id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '',
                kind TEXT NOT NULL DEFAULT 'info', starts_at TEXT, ends_at TEXT, created_at TEXT NOT NULL)""",
            """CREATE TABLE IF NOT EXISTS status_notes (
                item_key TEXT PRIMARY KEY, text TEXT NOT NULL, updated_at TEXT NOT NULL)""",
            "CREATE UNIQUE INDEX IF NOT EXISTS idx_maint_occurrence ON maintenance_windows(series_id, occurrence_date)",
            # S-35: SSH key installs that report back (ssh_deploy.py). Small settings of the
            # install itself (ssh_tag = the random mark on lines Boltarr writes).
            "CREATE TABLE IF NOT EXISTS app_meta (k TEXT PRIMARY KEY, v TEXT)",
            # the latest run of the deploy command per device + user (sent = downloaded, done = reported back)
            """CREATE TABLE IF NOT EXISTS ssh_installs (
                id          INTEGER PRIMARY KEY AUTOINCREMENT,
                host_id     INTEGER NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
                username    TEXT NOT NULL,
                sent_at     TEXT,
                done_at     TEXT,
                sender      TEXT,
                add_only    INTEGER NOT NULL DEFAULT 0,
                removed     TEXT,
                not_removed TEXT,
                unreadable  INTEGER NOT NULL DEFAULT 0,
                more_found  INTEGER NOT NULL DEFAULT 0,
                UNIQUE(host_id, username)
            )""",
            # which of Boltarr's keys that run put on the device
            """CREATE TABLE IF NOT EXISTS ssh_install_keys (
                install_id  INTEGER NOT NULL REFERENCES ssh_installs(id) ON DELETE CASCADE,
                fingerprint TEXT NOT NULL,
                name        TEXT
            )""",
            # other keys the device reported (type + key code + name + flags; never option text)
            """CREATE TABLE IF NOT EXISTS ssh_found_keys (
                id             INTEGER PRIMARY KEY AUTOINCREMENT,
                host_id        INTEGER NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
                username       TEXT NOT NULL,
                fingerprint    TEXT NOT NULL,
                key_type       TEXT NOT NULL,
                blob           TEXT NOT NULL,
                comment        TEXT NOT NULL DEFAULT '',
                has_options    INTEGER NOT NULL DEFAULT 0,
                cert_authority INTEGER NOT NULL DEFAULT 0,
                first_seen     TEXT,
                last_seen      TEXT,
                UNIQUE(host_id, username, fingerprint)
            )""",
            # S-17: your table layout (column widths as a scale of the normal width, and the
            # columns you hid, showed or pinned), one row per table, so it follows you to every device
            """CREATE TABLE IF NOT EXISTS ui_layout (
                tbl     TEXT PRIMARY KEY,
                data    TEXT NOT NULL,
                updated TEXT
            )""",
            # your choice for a found key: 'known' (I know this one) or 'remove' (next run removes it)
            """CREATE TABLE IF NOT EXISTS ssh_key_marks (
                id          INTEGER PRIMARY KEY AUTOINCREMENT,
                host_id     INTEGER NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
                username    TEXT NOT NULL,
                fingerprint TEXT NOT NULL,
                mark        TEXT NOT NULL,
                blob        TEXT,
                name        TEXT,
                created_at  TEXT DEFAULT (datetime('now')),
                UNIQUE(host_id, username, fingerprint)
            )""",
            # S-26: read-only API keys for other apps. Only the key's SHA-256 is kept;
            # revoking deletes the row (see api_keys.py)
            """CREATE TABLE IF NOT EXISTS api_keys (
                id          INTEGER PRIMARY KEY AUTOINCREMENT,
                name        TEXT NOT NULL,
                key_hash    TEXT NOT NULL UNIQUE,
                hint        TEXT,
                allowed_ip  TEXT NOT NULL,
                enabled     INTEGER NOT NULL DEFAULT 1,
                expires_at  TEXT,
                created_at  TEXT,
                last_used   TEXT
            )""",
            # v0.33.0: where a key was last used / refused from, and the expiry warning
            "ALTER TABLE api_keys ADD COLUMN last_used_from TEXT",
            "ALTER TABLE api_keys ADD COLUMN last_refused_from TEXT",
            "ALTER TABLE api_keys ADD COLUMN last_refused_at TEXT",
            "ALTER TABLE api_keys ADD COLUMN refused_count INTEGER NOT NULL DEFAULT 0",
            "ALTER TABLE api_keys ADD COLUMN refused_via_proxy INTEGER NOT NULL DEFAULT 0",
            "ALTER TABLE api_keys ADD COLUMN expiry_warned INTEGER NOT NULL DEFAULT 0",
            # S-39: an alert went out because this key keeps being refused (reset when it works again)
            "ALTER TABLE api_keys ADD COLUMN refused_alerted INTEGER NOT NULL DEFAULT 0",
            # v0.33.0: reverse proxies (see proxies.py). may_set_user = also trusted to
            # say who is logged in (the login-service header)
            """CREATE TABLE IF NOT EXISTS trusted_proxies (
                id           INTEGER PRIMARY KEY AUTOINCREMENT,
                network      TEXT NOT NULL UNIQUE,
                may_set_user INTEGER NOT NULL DEFAULT 0,
                created_at   TEXT
            )""",
            # v0.34.0 (S-38): every MAC a device answered with (hosts.mac = the primary);
            # mac_set = a MAC you typed; conflict_* = the arp-scan "two cards at once" state
            """CREATE TABLE IF NOT EXISTS host_macs (
                host_id    INTEGER NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
                mac        TEXT NOT NULL,
                vendor     TEXT,
                first_seen TEXT,
                last_seen  TEXT,
                PRIMARY KEY (host_id, mac)
            )""",
            "CREATE INDEX IF NOT EXISTS idx_host_macs_mac ON host_macs(mac)",
            "ALTER TABLE hosts ADD COLUMN mac_set INTEGER NOT NULL DEFAULT 0",
            "ALTER TABLE hosts ADD COLUMN conflict_macs TEXT",
            "ALTER TABLE hosts ADD COLUMN conflict_count INTEGER NOT NULL DEFAULT 0",
            "ALTER TABLE hosts ADD COLUMN conflict_since TEXT",
            "ALTER TABLE hosts ADD COLUMN conflict_ack TEXT",
            "ALTER TABLE hosts ADD COLUMN conflict_ack_at TEXT",
            "ALTER TABLE hosts ADD COLUMN conflict_ack_by TEXT",
            # v0.35.0 (S-37): names Boltarr opens at besides IPs / local names, and names it refused
            """CREATE TABLE IF NOT EXISTS allowed_hosts (
                name     TEXT PRIMARY KEY,
                added_at TEXT,
                source   TEXT
            )""",
            """CREATE TABLE IF NOT EXISTS refused_hosts (
                name       TEXT PRIMARY KEY,
                peer       TEXT,
                first_seen TEXT,
                last_seen  TEXT,
                count      INTEGER NOT NULL DEFAULT 0,
                grace      INTEGER NOT NULL DEFAULT 0
            )""",
            # Bundle 2 (S-30): what Boltarr tried to do for you and couldn't (problems.py)
            """CREATE TABLE IF NOT EXISTS problems (
                id           INTEGER PRIMARY KEY AUTOINCREMENT,
                key          TEXT NOT NULL,
                source       TEXT NOT NULL,
                kind         TEXT NOT NULL,
                title        TEXT NOT NULL,
                detail       TEXT,
                big          INTEGER NOT NULL DEFAULT 0,
                count        INTEGER NOT NULL DEFAULT 1,
                first_seen   TEXT NOT NULL,
                last_seen    TEXT NOT NULL,
                resolved_at  TEXT,
                dismissed_at TEXT,
                context      TEXT,
                version      TEXT
            )""",
            "CREATE INDEX IF NOT EXISTS idx_problems_open ON problems(resolved_at, dismissed_at, last_seen)",
            "ALTER TABLE problems ADD COLUMN closed_how TEXT",      # fixed | quiet | gone | dismissed
            "ALTER TABLE problems ADD COLUMN ref TEXT",             # JSON: numeric ids / a page name (where it happened)
            "CREATE INDEX IF NOT EXISTS idx_monitor_events_ts ON monitor_events(ts)",
            # you dismissed it (hidden); it shows again, marked, if it's refused again
            "ALTER TABLE refused_hosts ADD COLUMN dismissed INTEGER NOT NULL DEFAULT 0",
            "ALTER TABLE refused_hosts ADD COLUMN came_back INTEGER NOT NULL DEFAULT 0",
            # S-58: how many Boltarr keys the device counted in its file after the run (vs how many were sent)
            "ALTER TABLE ssh_installs ADD COLUMN reported_n INTEGER",
            # S-58: a "remove" mark set by deleting a Boltarr key (its name), so the page lists the copy with that key
            "ALTER TABLE ssh_key_marks ADD COLUMN deleted_key TEXT",
        ]:
            if isinstance(sql, tuple):            # (step, one-time follow-up when the step ran now)
                if _migrate(conn, sql[0]):
                    _migrate(conn, sql[1])
            else:
                _migrate(conn, sql)

        # Seed built-in scan profiles (idempotent).
        import json as _json
        for _name, _opts in [
            ("Quick",    {"ports": "none"}),                 # discovery only (-sn)
            ("Standard", {}),                                # top-1000 + version + OS (defaults)
            ("Full",     {"ports": "all"}),                  # all ports + version + OS
        ]:
            try:
                conn.execute("INSERT OR IGNORE INTO scan_profiles (name, builtin, options) VALUES (?, 1, ?)",
                             (_name, _json.dumps(_opts)))
            except Exception:
                pass
        conn.commit()
