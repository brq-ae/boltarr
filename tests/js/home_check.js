// S-01 Home: opens first, the answer sentence, Basic vs Intermediate blocks, "Name it" is the only
// row action, the brand-new-install checklist, the per-browser start page (an address always wins),
// and the map library loads only when the map is opened.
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
const now = Date.now(), iso = m => new Date(now - m * 60000).toISOString();
const sql = m => new Date(now - m * 60000).toISOString().slice(0, 19).replace("T", " ");

const OV = () => ({
  now: iso(0), headline: "down",
  counts: { devices: 25, home: 23, services: 12, up: 11, networks: 2 },
  attention: [{ kind: "service", id: 7, name: "Demo Plex", ip: "10.9.0.20", since: iso(12) }], attention_total: 1,
  quiet: [{ kind: "device", ip: "10.9.0.40", name: "Demo printer", days: 40, last_seen: sql(40 * 1440) }], quiet_total: 1, stale_days: 30,
  new: [{ ip: "10.9.0.87", name: "", vendor: "DemoMaker", first_seen: sql(60), private_mac: true }], new_total: 1,
  changes: [{ type: "host_outage", ip: "10.9.0.10", device: "Demo NAS", seconds: 240, ts: sql(30), old_value: sql(34) }], changes_total: 4,
  uptime: [{ id: 9, name: "Demo Immich", pct: 98.7 }], next_scans: [{ name: "Nightly", network: "Demo home", at: iso(-120) }],
  maintenance: [], internet: { enabled: false, state: "off" }, login_on: true, untyped: 3, untyped_fixed: 1,
  setup: { networks: 1, devices: 25, scan: null, watching: 12, alerts: true, internet: false },
});
let ov = OV(), gotScript = 0;

function load(hash, store = {}) {
  const vc = new VirtualConsole();
  vc.on("jsdomError", e => errors.push(String(e.message || e)));
  const dom = new JSDOM(html, { runScripts: "dangerously", pretendToBeVisual: true, url: "http://x.test/" + hash, virtualConsole: vc,
    beforeParse(w) {
      for (const [k, v] of Object.entries(store)) w.localStorage.setItem(k, v);
      w.TextDecoder = TextDecoder;
      w.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
      w.Element.prototype.scrollIntoView = () => {};
      w.ResizeObserver = class { observe() {} disconnect() {} };
      // no window.cytoscape: the map library must not be needed for Home
      const origAppend = w.HTMLHeadElement.prototype.appendChild;
      w.HTMLHeadElement.prototype.appendChild = function (n) {
        if (n.tagName === "SCRIPT" && /cytoscape/.test(n.src)) {
          gotScript++;
          const P = new Proxy(function () {}, { get: (t, k) => k === Symbol.iterator ? function* () {} : k === "length" ? 0
            : k === "then" || k === Symbol.toPrimitive ? undefined : P, apply: () => P });
          setTimeout(() => { w.cytoscape = P; n.onload && n.onload(); }, 10);
          return n;
        }
        return origAppend.call(this, n);
      };
      w.Response = Response;
      const j = v => new Response(JSON.stringify(v), { headers: { "content-type": "application/json", etag: '"demo"' } });
      w.fetch = async u => { u = String(u);
        return u.includes("/api/overview") ? j(ov)
          : u.includes("/api/settings") ? j({ llm: { configured: false } })
          : u.includes("/api/auth/status") ? j({ enabled: false })
          : u.includes("/api/version") ? j({ version: "x" })
          : u.includes("/api/problems/summary") ? j({ open: 0, alerts: {} })
          : u.includes("/api/problems") ? j({ items: [], open: 0, live: {} })
          : u.includes("/api/graph") ? j({ nodes: [], edges: [] })
          : j(u.includes("config") ? {} : []); };
    } });
  return dom;
}

(async () => {
  // Opens on Home, the answer first; the map library isn't loaded
  let dom = load("", { "boltarr.viewLevel": "intermediate" }), w = dom.window, d = w.document;
  await sleep(700);
  check(d.getElementById("panel-home").classList.contains("active") && w.location.hash === "", "Boltarr opens on Home");
  check(/Demo Plex is down \(12m\)/.test(d.getElementById("homeTitle").textContent), "the answer: " + d.getElementById("homeTitle").textContent);
  check(/Demo printer hasn't been seen for 40 days/.test(d.getElementById("homePage").textContent), "a quiet fixed-address device is listed");
  check(/private Wi-Fi address/.test(d.getElementById("homePage").textContent), "a private Wi-Fi address gets its note");
  check(/Demo NAS was offline for 4m/.test(d.getElementById("homePage").textContent), "changes in plain words: Demo NAS was offline for 4m");
  check(d.querySelectorAll(".home-tile").length === 3 && /Demo Immich/.test(d.getElementById("homePage").textContent),
    "Intermediate: number boxes and least reliable");
  check(d.querySelectorAll("#homePage button.home-name").length === 1 &&
    [...d.querySelectorAll("#homePage .home-row button")].every(b => b.classList.contains("home-name")), "the only row action is Name it");
  check(gotScript === 0 && !w.cytoscape, "the map library isn't loaded for Home");
  check(/3 devices have no type/.test(d.getElementById("homePage").textContent) && !!d.querySelector('[data-click="homeOpenUntyped"]'),
    "a calm line: 3 devices have no type, with Give them a type");

  // Basic hides the extra blocks (and redraws when the level changes)
  w.setViewLevel("basic"); await sleep(50);
  check(!d.querySelector(".home-tile") && !/Recent changes/.test(d.getElementById("homePage").textContent)
    && /New on your network/.test(d.getElementById("homePage").textContent), "Basic: no number boxes or changes, still new devices");

  // Opening the map loads the library once
  w.setTab("topology"); await sleep(200);
  check(gotScript === 1 && !!w.cytoscape, "opening the map loads its library (once)");
  w.setTab("home"); w.setTab("topology"); await sleep(100);
  check(gotScript === 1, "…and not again");

  // The start page: per browser; an address always wins; Back has no unseen Home
  dom = load("", { "boltarr.startPage": "services" }); w = dom.window; d = w.document; await sleep(500);
  check(d.getElementById("panel-services").classList.contains("active") && w.location.hash.startsWith("#services"),
    "start page = Services opens Services");
  check(w.history.length === 1, "…without an extra Back step");
  dom = load("#topology", { "boltarr.startPage": "services" }); w = dom.window; d = w.document; await sleep(500);
  check(d.getElementById("panel-topology").classList.contains("active"), "a #topology bookmark still opens the map");
  dom = load("", { "boltarr.startPage": "nonsense" }); w = dom.window; d = w.document; await sleep(500);
  check(d.getElementById("panel-home").classList.contains("active"), "an unknown start page falls back to Home");

  // A brand-new install: the checklist
  ov = { ...OV(), setup: { networks: 1, devices: 0, scan: { found: 12, done: 3, status: "scanning" }, watching: 0, alerts: false, internet: false } };
  dom = load(""); w = dom.window; d = w.document; await sleep(500);
  const txt = d.getElementById("homePage").textContent;
  check(/Let's get Boltarr going/.test(txt) && /Scanning… found 12 so far/.test(txt), "a new install shows the checklist with scan progress");
  check(d.querySelectorAll(".home-skip").length === 4, "the four optional steps can be skipped (password, watch, alerts, internet)");
  d.querySelector('.home-skip[data-args*="inet"]').click(); await sleep(20);
  check(JSON.parse(w.localStorage.getItem("boltarr.setupSkips")).includes("inet"), "Skip is remembered in this browser");

  // Login off: the first Needs attention row (Set a password / Not now) — no floating bar
  ov = { ...OV(), login_on: false };
  dom = load(""); w = dom.window; d = w.document; await sleep(500);
  check(!!d.querySelector(".home-login") && !d.querySelector(".nopw-banner"), "login off: a Needs attention row, no floating bar");
  d.querySelector('.home-login [data-click="homeLoginNotNow"]').click(); await sleep(20);
  check(!d.querySelector(".home-login") && +w.localStorage.getItem("boltarrNoPwSnooze") > Date.now(), "Not now hides that row for 30 days");

  // An answer Home doesn't understand: a calm message, no crash
  ov = []; dom = load(""); w = dom.window; d = w.document; await sleep(500);
  check(/Couldn't load Home/.test(d.getElementById("homePage").textContent), "an odd answer shows Couldn't load Home");

  check(!errors.length, "no page errors" + (errors.length ? ": " + errors.slice(0, 3).join(" | ") : ""));
  console.log(fail ? `\n${fail} FAILED` : "\nall passed");
  process.exit(fail ? 1 : 0);
})();
