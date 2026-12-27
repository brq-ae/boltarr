"""S-50: the Home layout is saved in Boltarr (debate 2026-12-25 + owner 2026-12-26) as card ids only —
two columns for big screens, one order for the phone-sized screen. "Needs attention", "Finish setting
up" and the no-type reminder can never be hidden. Reset = back to the default."""
import pytest

from backend.database import get_conn


@pytest.fixture(autouse=True)
def _clean(client):
    yield
    with get_conn() as conn:
        conn.execute("DELETE FROM ui_layout WHERE tbl='home'")
        conn.commit()


GOOD = {"v": 1, "wide": {"cols": [["att", "new"], ["fav", "tiles", "map"]], "hidden": ["map"]},
        "narrow": {"order": ["att", "fav", "new"], "hidden": []}}


def test_save_read_and_reset(client):
    assert "home" not in client.get("/api/ui/layout").json()
    r = client.put("/api/ui/layout/home", json=GOOD)
    assert r.status_code == 200, r.text
    assert client.get("/api/ui/layout").json()["home"] == GOOD
    only_wide = {"v": 1, "wide": GOOD["wide"]}                 # the phone order follows the big screen
    client.put("/api/ui/layout/home", json=only_wide)
    assert client.get("/api/ui/layout").json()["home"] == only_wide
    assert client.delete("/api/ui/layout/home").status_code == 200
    assert "home" not in client.get("/api/ui/layout").json()


@pytest.mark.parametrize("bad", [
    {"wide": {"cols": [["att"], ["fav"]], "hidden": ["att"]}},           # Needs attention can't be hidden
    {"narrow": {"order": ["fav"], "hidden": ["setup"]}},                  # nor Finish setting up
    {"wide": {"cols": [["att"], ["fav"]], "hidden": ["untyped"]}},        # nor the no-type reminder
    {"wide": {"cols": [["att", "fav"], ["fav"]]}},                        # a card in two places
    {"wide": {"cols": [["att"], ["Fav;drop"]]}},                          # not a card name
    {"wide": {"cols": [["att"], ["fav"], ["new"]]}},                      # three columns
    {"wide": {"cols": [[f"c{chr(97 + i % 26)}{chr(97 + i // 26)}" for i in range(31)], []]}},   # too many
    {"v": 2},
])
def test_bad_layouts_are_refused(client, bad):
    assert client.put("/api/ui/layout/home", json=bad).status_code == 422
    assert "home" not in client.get("/api/ui/layout").json()


def test_table_layouts_still_work_and_home_is_not_a_table(client):
    r = client.put("/api/ui/layout/hosts", json={"widths": {"mac": 1.2}})
    assert r.status_code == 200
    assert client.get("/api/ui/layout").json()["hosts"]["widths"] == {"mac": 1.2}
    with get_conn() as conn:
        conn.execute("DELETE FROM ui_layout WHERE tbl='hosts'")
        conn.commit()
