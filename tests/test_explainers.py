"""S-48: the one way to explain things (deep debate + owner decisions 2026-12-20; rules in js/app/tips.js).

Needed-to-act text is a visible .note; background goes behind ONE ⓘ (.tip) that unfolds; terms get the
same ⓘ (GLOSSARY). These checks keep it that way for every future change: no hover-tooltip explanations,
no hand-styled grey text, every explainer class styled, every ⓘ wired right, every glossary entry short
and starting with what an acronym stands for."""
import re
from pathlib import Path

FRONT = Path(__file__).resolve().parent.parent / "frontend"
APP = FRONT / "js" / "app"
SOURCES = [FRONT / "index.html", *sorted(APP.glob("*.js")), FRONT / "js" / "graph.js", FRONT / "js" / "search.js"]
CSS = (FRONT / "css" / "style.css").read_text()
TIPS = (APP / "tips.js").read_text()


def _text(p):
    return p.read_text()


def _glossary():
    block = TIPS[TIPS.index("const GLOSSARY = {"):TIPS.index("\n};", TIPS.index("const GLOSSARY = {"))]
    out = {}
    for m in re.finditer(r'"([a-z-]+)":\s*\{\s*term:\s*"([^"]+)"(?:,\s*full:\s*"([^"]+)")?,\s*def:\s*"((?:[^"\\]|\\.)+)"\s*\}', block):
        out[m.group(1)] = {"term": m.group(2), "full": m.group(3), "def": m.group(4)}
    return out


def _sentences(t):
    t = re.sub(r"\b(e\.g|i\.e|etc)\.", "x", t)
    t = re.sub(r"\d\.\d", "0", t)                   # 192.168.1.20, 99.5%
    t = re.sub(r"\.\w", "x", t)                     # nas.lan, example.com
    return [s for s in re.split(r"[.!?](?:\s|$)", t.strip()) if s.strip()]


def test_glossary_entries_are_short_and_plain():
    g = _glossary()
    assert len(g) >= 25, f"glossary looks unparsed: {len(g)} entries"
    for key, e in g.items():
        text = f"{e['term']}{' (' + e['full'] + ')' if e['full'] else ''}: {e['def']}"
        assert len(e["def"]) <= 240, f"{key}: definition longer than 240 characters"
        assert len(_sentences(e["def"])) <= 2, f"{key}: more than 2 sentences"
        assert "simply" not in text.lower() and " just " not in text.lower(), f"{key}: no 'simply/just'"
        # an acronym says what it stands for (owner: "I forget what an acronym stands for")
        acr = re.fullmatch(r"([A-Z]{2,5})(?:\s.*)?", e["term"])
        if acr and acr.group(1) not in ("IP", "TCP", "HTTP", "HTTPS"):
            assert e["full"], f"{key}: an acronym needs its full name"


def test_every_tip_key_exists_and_every_term_is_used():
    g = _glossary()
    used = set()
    for p in SOURCES:
        for m in re.finditer(r'data-tip="([a-z-]+)"|termTip\("([a-z-]+)"\)', _text(p)):
            k = m.group(1) or m.group(2)
            assert k in g, f"{p.name}: unknown glossary key {k!r}"
            used.add(k)
    unused = set(g) - used
    assert not unused, f"glossary terms never shown anywhere (add them where they first appear, or drop them): {sorted(unused)}"


def test_every_tip_button_is_wired_and_labelled():
    for p in SOURCES:
        s = _text(p)
        for m in re.finditer(r'<button[^>]*class="tip\b[^"]*"[^>]*>', s):
            b = m.group(0)
            if "${" in b and "data-tip" not in b:      # a template helper builds the rest
                continue
            assert 'type="button"' in b and 'data-click="tip"' in b and 'aria-expanded="false"' in b, f"{p.name}: ⓘ not wired: {b[:120]}"
            assert re.search(r'aria-label="(\$\{escHtml\(`)?(About|What is) ', b), f"{p.name}: ⓘ needs aria-label 'About …' / 'What is …?': {b[:120]}"
            assert "data-tip" in b, f"{p.name}: ⓘ without text: {b[:120]}"
            assert " title=" not in b, f"{p.name}: an ⓘ never has a hover title: {b[:120]}"
        for m in re.finditer(r'data-tip-text="([^"]*)"', s):
            t = m.group(1)
            if "${" in t:
                continue
            assert len(t) <= 300, f"{p.name}: ⓘ text over 300 characters: {t[:80]}…"
            assert len(_sentences(t)) <= 2, f"{p.name}: ⓘ text over 2 sentences: {t[:80]}…"


def test_no_hand_styled_grey_text():
    """Grey explanation text uses .note — never inline font sizes/colours on a <p> (they drifted into 15 looks)."""
    bad = []
    for p in SOURCES:
        for m in re.finditer(r'<p\b[^>]*style="[^"]*(font-size:\s*1[0-2]px|color:\s*var\(--text-3\))[^"]*"', _text(p)):
            bad.append(f"{p.name}: {m.group(0)[:90]}")
    assert not bad, "use class=\"note\" instead:\n" + "\n".join(bad)


def test_explainer_classes_have_css():
    """.settings-hint and .set-hint had no CSS for months (white text). Any *-hint/*-note/*-intro/*-help used must exist."""
    used = set()
    for p in SOURCES:
        for m in re.finditer(r'class="([^"$]*)"', _text(p)):
            used |= {c for c in m.group(1).split() if re.search(r"-(hint|note|intro|help)$", c) or c in ("note",)}
    missing = [c for c in sorted(used) if not re.search(r"\." + re.escape(c) + r"\b", CSS)]
    assert not missing, f"explainer classes without CSS: {missing}"


def test_no_hover_tooltip_explanations():
    """A title="" may only NAME something (≤ 5 words): explanations live in an ⓘ or a visible .note (hover doesn't exist on phones)."""
    long = []
    for p in SOURCES:
        for m in re.finditer(r'\stitle="([^"]*)"', _text(p)):
            t = m.group(1)
            if "${" in t:
                continue                       # a value echo (full text of a cut-off cell), checked by eye
            if len(t.split()) > 5:
                long.append(f"{p.name}: {t[:70]}")
    assert not long, "hover-tooltip explanations:\n" + "\n".join(long)


def test_old_explainer_styles_are_gone():
    for p in SOURCES:
        s = _text(p)
        for old in ("hint-q", "has-net-name", "net-name-line", "toggleNetNameWhy", "settings-hint", "set-hint\"", "hint-link"):
            assert old not in s, f"{p.name}: old explainer style {old!r}"
