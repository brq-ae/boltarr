"""S-31 Export everything: readable files, never a secret, and every table/column/setting decided."""
import csv
import io
import zipfile

from backend import config, export_all
from backend.database import get_conn


def _zip(client):
    r = client.get("/api/export/all")
    assert r.status_code == 200 and r.headers["content-type"] == "application/zip"
    assert "boltarr-export-" in r.headers["content-disposition"]
    return zipfile.ZipFile(io.BytesIO(r.content))


def test_every_table_column_and_setting_is_decided(client):
    """A new table, column or setting fails here until it's listed as exported or left out (with why)."""
    with get_conn() as conn:
        tables = [r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")]
        exported_cols = {c for _, cols in export_all.FILES.values() for c, _ in cols}
        for t in tables:
            assert t in export_all.LEFT_OUT_TABLES or t in export_all.LEFT_OUT_COLUMNS, \
                f"table {t}: add it to export_all.LEFT_OUT_TABLES or export it (and list its left-out columns)"
            if t in export_all.LEFT_OUT_TABLES:
                continue
            for (col,) in [(r[1],) for r in conn.execute(f"PRAGMA table_info({t})")]:
                assert col in exported_cols or col in export_all.LEFT_OUT_COLUMNS[t], \
                    f"{t}.{col}: export it in a file or add it to LEFT_OUT_COLUMNS['{t}'] with why"
    for section, keys in config._DEFAULTS.items():
        assert section in export_all.SETTINGS, f"settings section {section}: decide in export_all.SETTINGS"
        for k in keys:
            assert k in export_all.SETTINGS[section], f"setting {section}.{k}: decide in export_all.SETTINGS"


def test_no_secret_ever_reaches_the_export(client):
    cfg = config.get_config()
    old = {k: dict(cfg.get(k) or {}) for k in ("llm", "notifications", "telegram", "statuspage", "auth")}
    cfg["llm"].update(api_key="sk-demo-SECRET-llm-1234", base_url="https://alice:demopass@ai.example.com/v1?token=demotok99")
    cfg["notifications"].update(topic="demo-secret-topic-77", token="tk_demo_SECRET_ntfy")
    cfg["telegram"].update(token="123456:DEMO-SECRET-tg", chat_id="987654321")
    cfg["statuspage"].update(token="demo-SECRET-statustoken")
    cfg["auth"].update(password_hash="pbkdf2$demo$SECRET-HASH", secret="demo-SECRET-signing")
    config.save_config(cfg)
    with get_conn() as conn:
        hid = conn.execute("INSERT INTO hosts (ip, hostname, notes) VALUES ('10.77.0.5', 'demo-export', '=HYPERLINK(\"http://x\")')").lastrowid
        sid = conn.execute("INSERT INTO services (host_id, name, url) VALUES (?, 'Demo export svc', 'http://bob:hunter2demo@10.77.0.5:8080/?api_key=DEMOKEY42&x=1')",
                           (hid,)).lastrowid
        conn.execute("INSERT INTO api_keys (name, key_hash, hint, allowed_ip, created_at) VALUES ('demo export key', 'DEMO-KEYHASH-SECRET', 'abcd', '', '2026-12-18')")
        conn.commit()
    try:
        z = _zip(client)
        blob = b"".join(z.read(n) for n in z.namelist()).decode("utf-8")
        for secret in ("sk-demo-SECRET-llm-1234", "demopass", "demotok99", "demo-secret-topic-77", "tk_demo_SECRET_ntfy",
                       "DEMO-SECRET-tg", "987654321", "demo-SECRET-statustoken", "SECRET-HASH", "demo-SECRET-signing",
                       "hunter2demo", "DEMOKEY42", "DEMO-KEYHASH-SECRET"):
            assert secret not in blob, secret
        assert "README.txt" in z.namelist() and "settings.csv" in z.namelist()
        rows = list(csv.DictReader(io.StringIO(z.read("devices.csv").decode("utf-8-sig"))))
        demo = next(r for r in rows if r["IP address"] == "10.77.0.5")
        assert demo["Notes"].startswith("'=")                            # a spreadsheet won't run it as a formula
        svc = next(r for r in csv.DictReader(io.StringIO(z.read("services.csv").decode("utf-8-sig"))) if r["Name"] == "Demo export svc")
        assert svc["Device IP"] == "10.77.0.5" and "<hidden>" in svc["Address"] and "x=1" in svc["Address"]
        sett = {(r["Section"], r["Setting"]) for r in csv.DictReader(io.StringIO(z.read("settings.csv").decode("utf-8-sig")))}
        assert ("llm", "model") in sett and ("llm", "api_key") not in sett and ("notifications", "topic") not in sett
    finally:
        with get_conn() as conn:
            conn.execute("DELETE FROM services WHERE id=?", (sid,))
            conn.execute("DELETE FROM hosts WHERE id=?", (hid,))
            conn.execute("DELETE FROM api_keys WHERE name='demo export key'")
            conn.commit()
        cfg = config.get_config(); cfg.update(old); config.save_config(cfg)


def test_secret_looking_columns_are_refused_even_if_listed():
    assert not export_all._safe_header("key_hash") and not export_all._safe_header("password_hash")
    assert not export_all._safe_header("token") and export_all._safe_header("public_key")
    assert all(export_all._safe_header(c) for _, cols in export_all.FILES.values() for c, _ in cols)


def test_url_scrubbing():
    s = export_all.scrub_url
    assert s("https://u:p@h/x") == "https://<user>:<hidden>@h/x"
    assert s("http://h/?token=abc&x=1") == "http://h/?token=<hidden>&x=1"
    assert s("http://h:8080/") == "http://h:8080/"
