// Bundle 2: Back/Forward inside Boltarr — each page and its tab is ONE history step (#page/tab),
// a strict list for addresses, unsaved Settings asks first, refresh/bookmark opens the page.
const BOLTARR = require("path").resolve(__dirname, "../..");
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

function load(hash) {
  const vc = new VirtualConsole();
  vc.on("jsdomError", e => errors.push(String(e.message || e)));
  const dom = new JSDOM(html, { runScripts: "dangerously", pretendToBeVisual: true, url: "http://x.test/" + hash, virtualConsole: vc,
    beforeParse(w) {
      w.TextDecoder = TextDecoder;
      w.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
      w.Element.prototype.scrollIntoView = () => {};
      const P = new Proxy(function () {}, { get: (t, k) => k === Symbol.iterator ? function* () {} : k === "length" ? 0
        : k === "then" || k === Symbol.toPrimitive ? undefined : P, apply: () => P });
      w.cytoscape = P;
      w.ResizeObserver = class { observe() {} disconnect() {} };
      const j = v => new w.Response(JSON.stringify(v), { headers: { "content-type": "application/json" } });
      w.Response = Response;
      w.fetch = async u => { u = String(u);
        return u.includes("/api/settings") ? j({ llm: { configured: false } })
          : u.includes("/api/auth/status") ? j({ enabled: false })
          : u.includes("/api/version") ? j({ version: "x" })
          : u.includes("/api/problems/summary") ? j({ open: 0, alerts_broken: false, alerts: {} })
          : u.includes("/api/problems") ? j({ items: [], open: 0, live: {} })
          : u.includes("/api/graph") ? j({ nodes: [], edges: [] })
          : j(u.includes("config") ? {} : []); };
    } });
  return dom;
}
const back = async w => { w.history.back(); await sleep(120); };

(async () => {
  let dom = load(""), w = dom.window, d = w.document;
  await sleep(600);
  const len0 = w.history.length;
  check(w.location.hash === "" && w.document.title.includes("Boltarr"), "start-up adds no step");

  // one click = one step; the same place again adds none
  d.querySelector('.sidebar-nav-item[data-tab="activity"]').click(); await sleep(50);
  check(w.location.hash === "#activity/changes" && w.history.length === len0 + 1, "Activity = one step (#activity/changes)");
  d.getElementById("actTabBtn-problems").click(); await sleep(50);
  check(w.location.hash === "#activity/problems" && w.history.length === len0 + 2, "Problems tab = one more step");
  d.getElementById("actTabBtn-problems").click(); await sleep(50);
  check(w.history.length === len0 + 2, "clicking the same tab again adds nothing");
  check(d.title === "Problems · Activity — Boltarr", "the browser tab names the page: " + d.title);

  // "take me there" then Back
  w.goProblem("alerts.ntfy"); await sleep(80);
  check(w.location.hash === "#settings/alerts" && w.history.length === len0 + 3, "Check ntfy settings = ONE step (#settings/alerts)");
  await back(w);
  check(w.location.hash === "#activity/problems" && d.getElementById("panel-activity").classList.contains("active")
        && d.getElementById("act-panel-problems").style.display === "", "Back returns to Activity → Problems");
  check(w.history.length === len0 + 3, "Back adds no step");
  check(d.activeElement === d.getElementById("topbarTitle"), "after Back the cursor is on the page heading");
  w.history.forward(); await sleep(120);
  check(w.location.hash === "#settings/alerts" && !d.getElementById("set-pane-alerts").hidden, "Forward goes to Settings → Alerts again");

  // unsaved Settings: Back asks; Cancel keeps you (and the address) on Settings
  w.eval("_setDirty(true)");
  await back(w);
  check(d.getElementById("askModal").classList.contains("open"), "Back with unsaved Settings asks first");
  check(w.location.hash === "#settings/alerts", "…and the address stays on Settings while it asks");
  d.getElementById("askCancel").click(); await sleep(80);
  check(d.getElementById("panel-settings").classList.contains("active") && w.location.hash === "#settings/alerts", "Cancel keeps you on Settings");
  await back(w);
  d.getElementById("askOk").click(); await sleep(250);
  check(d.getElementById("panel-activity").classList.contains("active"), "Leave without saving goes back");

  // refresh / bookmark: opens that page, no step added; garbage → the default page, nothing shown from it
  dom = load("#scans/schedules"); w = dom.window; d = w.document; await sleep(600);
  check(d.getElementById("panel-scans").classList.contains("active") && d.getElementById("scan-panel-schedules").style.display === "",
        "opening #scans/schedules shows Scans → Schedules");
  dom = load("#settings/<img src=x onerror=alert(1)>"); w = dom.window; d = w.document; await sleep(600);
  check(d.getElementById("panel-topology").classList.contains("active") && !d.querySelector("img[src=x]"), "a made-up address opens Topology, nothing from it on the page");
  check(w.location.hash === "#topology", "…and the address is cleaned");
  dom = load("#evil"); w = dom.window; d = w.document; await sleep(600);
  check(d.getElementById("panel-topology").classList.contains("active"), "#evil opens Topology");

  check(!errors.length, `no script errors${errors.length ? ": " + errors.slice(0, 3).join(" | ") : ""}`);
  console.log(fail ? `\n${fail} FAILED` : "\nALL PASSED");
  process.exit(fail ? 1 : 0);
})();
