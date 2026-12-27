// S-50 (debate 2026-12-25 + owner 2026-12-26): arrange Home — one card list, a saved layout of ids, move/hide
// buttons with names + focus kept, Needs attention never hidden and always first, phone order follows the
// big screen until arranged there, Done saves once, Cancel changes nothing.
const BOLTARR = require("path").resolve(__dirname, "../..");   // the repo root (tests/js/..)
const { JSDOM, VirtualConsole } = require("jsdom");
const fs = require("fs");
const ROOT = `${BOLTARR}/frontend`;
let html = fs.readFileSync(`${ROOT}/index.html`, "utf8");
html = html.replace(/<script src="\/vendor\/[^"]+"><\/script>/g, "");
html = html.replace(/<script src="\/js\/([^"]+)"><\/script>/g, (_, f) =>
  `<script>${fs.readFileSync(`${ROOT}/js/${f}`, "utf8").replace(/<\/script>/g, "<\\/script>")}</script>`);
html = html.replace(/<link[^>]+stylesheet[^>]*>/g, "");
let fail = 0; const errors = [];
const check = (ok, msg) => { console.log(`${ok ? "ok  " : "FAIL"}  ${msg}`); if (!ok) fail++; };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const HOSTS = [{ id: 1, ip: "10.9.0.20", hostname: "pve-box", device_type: "server", classification: "static", online: 1, notes: "https://wiki.example/pve", ports: [{ id: 41, port: 22, protocol: "tcp", state: "open", service: "ssh" }], aliases: ["10.9.0.21"], dhcp_warnings: [], services: [] },
  { id: 2, ip: "10.9.0.30", hostname: "nas-01", device_type: "nas", online: 0, ports: [], aliases: [], dhcp_warnings: [], services: [] }];
const IPH = { counts: { in_use: 1, recent: 1, stale: 0, gone: 0, never: 0 }, subnet: { cidr: "10.9.0.0/24" }, has_pool: false, stale_days: 30, gone_days: 90,
  ips: [{ ip: "10.9.0.20", status: "in_use", host_ip: "10.9.0.20", online: 1 }, { ip: "10.9.0.30", status: "recent", host_ip: "10.9.0.30", days: 3, last_seen: "2026-01-01 00:00:00" }] };
const OV = { counts: { devices: 4, home: 3, services: 2, up: 2, networks: 1 }, setup: { devices: 4, networks: 1 }, attention: [], attention_total: 0, quiet: [], quiet_total: 0,
  new: [{ ip: "10.9.0.40", name: "phone", first_seen: "2026-01-01 00:00:00" }], new_total: 1, changes: [], changes_total: 0,
  favourites: [{ ip: "10.9.0.20", name: "pve-box", state: "up" }], uptime: [{ id: 1, name: "Proxmox", pct: 99.1 }],
  next_scans: [{ name: "Nightly", network: "lab", at: "2030-01-01 00:00:00" }], maintenance: [], untyped: 0, login_on: true, internet: {} };
const SVCS = [{ id: 1, name: "Proxmox", ip: "10.9.0.20", host_id: 1, port: 8006, protocol: "tcp", status: "up", url: "http://10.9.0.20:8006", monitored: 0 }];
const KEYS = [{ id: 7, name: "laptop", public_key: "ssh-ed25519 AAAA laptop", fingerprint: "SHA256:x" }];
const ACCESS = [{ id: 3, key_id: 7, name: "laptop", username: `o'brien"x`, fingerprint: "SHA256:x" }];
const SCHED = [{ id: 5, name: "Nightly", enabled: 1, target_type: "all", interval_hours: 24, profile_name: "Quick" }];
const SCANS = [{ id: 9, status: "done", target: "10.9.0.0/24", started_at: "2026-01-01 00:00:00" }];
const EVS = [{ id: 1, type: "new_host", ip: "10.9.0.20", ts: "2026-01-01 00:00:00" }];
const warns = [];
const vc = new VirtualConsole();
vc.on("warn", (...a) => warns.push(a.join(" ")));
vc.on("jsdomError", e => errors.push(String(e.message || e)));
vc.on("error", e => errors.push(String(e)));
const dom = new JSDOM(html, { runScripts: "dangerously", pretendToBeVisual: true, url: "http://x.test/", virtualConsole: vc,
  beforeParse(w) {
    w.TextDecoder = TextDecoder;
    w.CSS = { escape: x => String(x) };
    w.__narrow = false; w.matchMedia = q => ({ get matches() { return q.includes("860") ? w.__narrow : false; }, addEventListener() {}, removeEventListener() {} });
    try { w.localStorage.setItem("boltarr.viewLevel", "advanced"); w.localStorage.setItem("boltarr.homeNoteSeen", "1"); w.localStorage.setItem("boltarr.levelRenameSeen", "1"); } catch (_) {}
    w.Element.prototype.scrollIntoView = () => {};
    // Fake Cytoscape: every property/call returns itself (empty, iterable, never a promise)
    const P = new Proxy(function () {}, { get: (t, k) => k === Symbol.iterator ? function* () {} : k === "length" ? 0
      : k === "then" || k === Symbol.toPrimitive ? undefined : P, apply: () => P });
    w.cytoscape = P;
    w.ResizeObserver = class { observe() {} disconnect() {} };
    const j = v => new w.Response(JSON.stringify(v), { headers: { "content-type": "application/json" } });
    w.Response = Response;
    w.fetch = async (u, o) => { u = String(u); if (o && o.method && o.method !== "GET") sent.push([o.method, u, o.body ? JSON.parse(o.body) : null]);
      if (u.includes("/api/ui/layout/home")) return j({ saved: true });
      return u.endsWith("/api/hosts") ? j(HOSTS) : u.endsWith("/api/services") ? j(SVCS)
        : /\/api\/hosts\/10\.9\.0\.20$/.test(u) ? j(HOSTS[0])
        : u.includes("/api/dhcp-warnings") ? j({ hosts: {}, pools: [] })
        : u.includes("/api/settings") ? j({ llm: { configured: false } })
        : u.includes("/api/auth/status") ? j({ enabled: false })
        : u.includes("/api/version") ? j({ version: "x" })
        : u.endsWith("/api/subnets") ? j([{ id: 1, name: "lab", cidr: "10.9.0.0/24" }])
        : u.includes("/ip-history") ? j(IPH)
        : u.includes("/api/ssh-keys") ? j(KEYS)
        : u.includes("/api/graph") ? j({ nodes: [], edges: [] })
        : u.includes("/api/overview") ? j(OV)
        : u.endsWith("/api/ui/layout") ? j({})
        : j(u.includes("config") ? {} : []); };
  } });
const sent = [];
const w = dom.window, d = w.document;
const cards = col => [...d.querySelectorAll(`.home-col[data-col="${col}"] > .home-card`)].map(c => c.dataset.card);
(async () => {
  await sleep(700);
  require("./told")(w, errors);
  w.setTab("home"); await sleep(200);
  // ── the pure rules ──
  const R = (l, n) => w.homeResolve(l, n);
  const def = R(null, false);
  check(JSON.stringify(def.cols) === JSON.stringify([["att", "new", "chg"], ["tiles", "fav", "up", "next", "setup", "untyped", "map"]]), "no layout = today's Home");
  const saved = { v: 1, wide: { cols: [["new", "att", "gone_card"], ["fav", "tiles"]], hidden: ["att", "up"] } };
  const r = R(saved, false);
  check(r.cols[0][0] === "att", "Needs attention is always first in its column");
  check(!r.cols.flat().includes("gone_card"), "a card the app no longer has is dropped");
  check(r.cols[0].includes("chg") && r.cols[1].indexOf("up") === r.cols[1].indexOf("fav") + 1, "cards missing from the saved layout land after their default neighbour (Least reliable after Favourites)");
  check(!r.hidden.includes("att") && r.hidden.includes("up"), "Needs attention can't be hidden; others can");
  const n = R(saved, true);
  check(n.cols.length === 1 && JSON.stringify(n.cols[0]) === JSON.stringify([...r.cols[0], ...r.cols[1]]), "the phone order follows the big screen until it's arranged");
  const n2 = R({ ...saved, narrow: { order: ["fav", "att", "new"], hidden: [] } }, true);
  check(n2.cols[0][0] === "att" && n2.cols[0][1] === "fav" && n2.cols[0].length === 10, "an arranged phone order is kept (Needs attention first, the rest appended)");
  // ── arranging with buttons ──
  check(!!d.querySelector('[data-click="homeArrange"]'), "Home has an Arrange Home button");
  check(!d.querySelector(".home-tools"), "no move buttons until you arrange");
  w.homeArrange(); await sleep(50);
  check(!!d.querySelector(".home-arrange-bar") && d.activeElement?.dataset.click === "homeArrangeDone", "arranging shows the bar, focus on Done");
  const tools = [...d.querySelectorAll(".home-tool")];
  check(tools.length > 10 && tools.every(b => /^(Move|Hide) /.test(b.getAttribute("aria-label") || "")), "every move button says what it does");
  check(!d.querySelector('[data-card="att"] [data-click="homeCardHide"]'), "Needs attention has no Hide");
  check(d.querySelector('[data-card="att"] [data-click="homeCardUp"]').disabled && d.querySelector('[data-card="att"] [data-click="homeCardDown"]').disabled, "Needs attention can't leave the top of its column");
  const right0 = cards(1);
  w.eval('ACTIONS.homeCardUp("fav")'); await sleep(60);
  check(cards(1).indexOf("fav") === right0.indexOf("fav") - 1, "↑ moves Favourites up one");
  check(d.activeElement?.classList.contains("home-tool") && d.activeElement?.closest("[data-card]")?.dataset.card === "fav" && !d.activeElement.disabled, "focus stays on the card's buttons (↓ when ↑ is now off at the top)");
  w.eval('ACTIONS.homeCardUp("next")'); await sleep(60);
  check(d.activeElement?.dataset.click === "homeCardUp" && d.activeElement?.closest("[data-card]")?.dataset.card === "next", "focus stays on the very button you pressed (↑)");
  w.eval('ACTIONS.homeCardSide("fav")'); await sleep(60);
  check(cards(0).at(-1) === "fav", "⇄ moves Favourites to the other column");
  w.eval('ACTIONS.homeCardHide("up")'); await sleep(60);
  check(!cards(1).includes("up") && !!d.querySelector('[data-click="homeCardShow"]'), "Hide moves a card to Hidden cards");
  // drag (mouse): place a card before another
  w.eval('_arrPlace("map", 1, "tiles")'); await sleep(40);
  check(cards(1)[0] === "map", "dragging places a card where it's dropped");
  sent.length = 0;
  await w.homeArrangeDone(); await sleep(60);
  const put = sent.find(s => s[0] === "PUT" && s[1].includes("/api/ui/layout/home"));
  check(!!put && put[2].wide.hidden.includes("up") && put[2].wide.cols[0].includes("fav") && !put[2].narrow, "Done saves once: the big-screen layout, the phone order still follows it");
  check(!d.querySelector(".home-tools") && cards(0).includes("fav") && !cards(1).includes("up"), "after Done the new layout shows");
  // Cancel changes nothing
  w.homeArrange(); await sleep(40); w.eval('ACTIONS.homeCardSide("fav")'); await sleep(40);
  sent.length = 0; w.homeArrangeCancel(); await sleep(40);
  check(cards(0).includes("fav") && !sent.length, "Cancel puts it back and saves nothing");
  // Reset → Done = DELETE
  w.homeArrange(); await sleep(40); w.homeArrangeReset(); await sleep(40);
  sent.length = 0; await w.homeArrangeDone(); await sleep(60);
  check(sent.some(s => s[0] === "DELETE" && s[1].includes("/api/ui/layout/home")) && cards(1)[0] === "tiles", "Reset then Done = the default Home");
  // the phone-sized screen: its own order, the big screen untouched
  w.homeLayoutLoaded({ v: 1, wide: { cols: [["att", "new", "chg"], ["fav", "tiles", "up", "next", "setup", "untyped", "map"]], hidden: [] } });
  w.__narrow = true; w.renderHome(); await sleep(40);
  check(d.querySelectorAll(".home-col").length === 1, "a phone-sized screen draws one column");
  w.homeArrange(); await sleep(40);
  check(/phone-sized/.test(d.querySelector(".home-arrange-bar").textContent) && !d.querySelector('[data-click="homeCardSide"]'), "arranging on a phone says so and has no ⇄");
  w.eval('ACTIONS.homeCardUp("fav")'); w.eval('ACTIONS.homeCardUp("fav")'); await sleep(40);
  sent.length = 0; await w.homeArrangeDone(); await sleep(60);
  const put2 = sent.find(s => s[0] === "PUT");
  check(!!put2 && put2[2].narrow.order[1] === "fav" && put2[2].wide.cols[1][0] === "fav" && put2[2].wide.cols[0][0] === "att", "the phone order is saved on its own; the big-screen layout is unchanged");
  // a view level that hides a card keeps its place
  w.__narrow = false; w.setViewLevel("basic"); await sleep(60);
  check(!cards(1).includes("tiles") && cards(1)[0] === "fav", "Simple hides the number boxes; Favourites first on the right");
  w.setViewLevel("advanced"); await sleep(60);
  check(cards(1)[1] === "tiles", "back on Full, the number boxes return to their place");
  check(!errors.length, "no errors" + (errors.length ? ": " + errors.slice(0, 3).join(" | ") : ""));
  console.log(fail ? `\n${fail} FAILED` : "\nALL PASSED");
  process.exit(fail ? 1 : 0);
})();
