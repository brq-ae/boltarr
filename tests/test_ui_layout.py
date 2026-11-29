"""S-17: your table layout (column widths as a scale of the normal width, and the columns
you hid, showed or pinned) is kept in Boltarr, one row per table, checked on the way in."""
from backend.database import get_conn


def _clear():
    with get_conn() as c:
        c.execute("DELETE FROM ui_layout"); c.commit()


def test_save_and_read_back(client):
    _clear()
    assert client.get("/api/ui/layout").json() == {}
    r = client.put("/api/ui/layout/hosts", json={"widths": {"mac": 1.5, "ip": 1.0, "notes": 0.834}, "hidden": ["os", "os"],
                                                  "shown": ["notes"], "pinned": ["vendor"]})
    assert r.status_code == 200
    got = client.get("/api/ui/layout").json()["hosts"]
    assert got["widths"] == {"mac": 1.5, "notes": 0.83}          # 1.0 is "normal": not kept; steps of 1 %
    assert got["hidden"] == ["os"] and got["shown"] == ["notes"] and got["pinned"] == ["vendor"]
    client.put("/api/ui/layout/hosts", json={"widths": {"mac": 99, "seen": 0.1}})
    assert client.get("/api/ui/layout").json()["hosts"]["widths"] == {"mac": 3.0, "seen": 0.5}   # 0.5–3×
    _clear()


def test_refuses_what_isnt_a_layout(client):
    assert client.put("/api/ui/layout/passwords", json={}).status_code == 404
    assert client.put("/api/ui/layout/hosts", json={"hidden": ["<script>"]}).status_code == 422
    assert client.put("/api/ui/layout/hosts", json={"widths": {"Bad-Key": 1.2}}).status_code == 422
    assert client.put("/api/ui/layout/hosts", json={"hidden": [f"c{i}" for i in range(21)]}).status_code == 422
    assert client.put("/api/ui/layout/hosts", json={"widths": {"mac": "wide"}}).status_code == 422
    assert client.put("/api/ui/layout/hosts", content=b'{"widths": {"mac": NaN}}',
                      headers={"Content-Type": "application/json"}).status_code == 422
    assert client.get("/api/ui/layout").json().get("hosts") is None


def test_first_browser_copies_up_once(client):
    _clear()
    first = client.put("/api/ui/layout/services?if_empty=true", json={"hidden": ["url"]}).json()
    assert first["saved"] and first["layout"]["hidden"] == ["url"]
    second = client.put("/api/ui/layout/services?if_empty=true", json={"hidden": ["pub"]}).json()
    assert not second["saved"] and second["layout"]["hidden"] == ["url"]       # later browsers get what Boltarr has
    client.put("/api/ui/layout/services", json={"hidden": ["pub"]})           # a normal save replaces it
    assert client.get("/api/ui/layout").json()["services"]["hidden"] == ["pub"]
    _clear()
