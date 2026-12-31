"""Test setup: point Boltarr at a throwaway data dir *before* importing it, and
keep the background loops (liveness, monitor, scheduler) off."""
import os
import sys
import tempfile
from pathlib import Path

import pytest

_DATA = tempfile.mkdtemp(prefix="boltarr-test-")
# An existing config.yaml means "not a fresh install", so the first-run
# password screen doesn't gate the tests (test_auth.py covers that path).
Path(_DATA, "config.yaml").write_text("{}\n")
os.environ["BOLTARR_DATA_DIR"] = _DATA
os.environ["BOLTARR_DISABLE_LOOPS"] = "1"
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from fastapi.testclient import TestClient  # noqa: E402

from backend.main import app  # noqa: E402


@pytest.fixture(scope="session")
def client():
    # Boltarr's own pages always send X-Boltarr (core.js); tests do the same.
    with TestClient(app, headers={"X-Boltarr": "1"}) as c:
        yield c


@pytest.fixture(scope="session")
def data_dir():
    return Path(_DATA)


def fake_ntfy(monkeypatch, out=None, ok=True):
    """Pretend ntfy is set up and record what Boltarr sends (ok=False = it fails)."""
    from backend import notify
    out = [] if out is None else out
    monkeypatch.setattr(notify, "is_on", lambda: True)
    monkeypatch.setattr(notify, "_fail_mono", 0.0)
    monkeypatch.setattr(notify, "send", lambda **kw: (out.append(kw), (ok, "" if ok else "demo: connection refused"))[1])
    return out


@pytest.fixture(autouse=True)
def _no_real_dns(monkeypatch):
    """F-49: scans ask the router's DNS again about every address. Tests never reach a real
    network: every lookup "fails" (= changes nothing) unless a test sets identity._ptr itself."""
    from backend import identity
    monkeypatch.setattr(identity, "_ptr", lambda ip: (identity.FAIL, None))


@pytest.fixture(autouse=True)
def _no_real_dhcp(monkeypatch):
    """S-55: "Ask the router" sends a real DHCP Discover. Tests never do: no server answers unless a
    test sets identity._dhcp_discover itself."""
    from backend import identity
    monkeypatch.setattr(identity, "_dhcp_discover", lambda: "")


@pytest.fixture(autouse=True)
def _no_background_announcements(monkeypatch):
    """S-57: saving queues a post and sends it in a background thread; tests send explicitly
    (announce.flush()) so they never race that thread."""
    from backend import announce
    monkeypatch.setattr(announce, "flush_soon", lambda: None)
