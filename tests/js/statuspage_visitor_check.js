// Status page bundle: the display-only visitor page. Self-contained (a fake /data, as the
// server builds it). Checks text stays text, the owner's colours/stripe, Happening now,
// the screen-reader line, tap-to-open outages surviving a refresh, focus kept, stale grey.
const BOLTARR = require("path").resolve(__dirname, "../..");
const { JSDOM, VirtualConsole } = require("jsdom");
const fs = require("fs");
const ROOT = `${BOLTARR}/statuspage`;
let html = fs.readFileSync(`${ROOT}/index.html`, "utf8");
html = html.replace(/<script src="\/static\/app.js[^"]*"><\/script>/,
  `<script>${fs.readFileSync(`${ROOT}/static/app.js`, "utf8").replace(/<\/script>/g, "<\\/script>")}</script>`);
html = html.replace(/<link[^>]+stylesheet[^>]*>/g, "");
let fail = 0; const errors = [];
const check = (ok, msg) => { console.log(`${ok ? "ok  " : "FAIL"}  ${msg}`); if (!ok) fail++; };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const now = Date.now(), iso = m => new Date(now + m * 60000).toISOString();
const bars = n => Array.from({ length: n }, (_, i) => ({ s: i === 3 ? "partial" : "up", label: `Dec ${i + 1}` }));
const row = (key, name, state, extra = {}) => ({ key, name, state, uptime: 99.5, bars: bars(30), since: null, until: null,
  reason: "", owner_note: null, incidents: [{ start: iso(-3000), end: iso(-2900), seconds: 6000, ongoing: false }], ...extra });
let DATA;
const base = () => ({
  format: 2, tz: "Europe/London", tz_label: "GMT", tz_offset_min: 0, pushed_at: iso(0), stale: null, needs_update: false, bars_window: "30d",
  look: { name: "Demo <i>Status</i>", tagline: "Demo family", footer: "Demo footer", font: "system", appearance: "auto", theme: "custom",
          colours: { page: "#0a0c11", card: "#14161f", text: "#e6edf3", accent: "#eab308", up: "#2258c3", down: "#f85149",
                     partial: "#f0883e", maint: "#f59e0b", unknown: "#7d8590" },
          stripe: ["#ffbb00", "#000000", "#ffbb00"], stripe_where: "cards", logo: null, favicon: null },
  health: { state: "up", title: "Everything is working" }, happening: [], running: [],
  notices: [{ title: "Demo notice", body: "<img src=x onerror=alert(1)>", kind: "info" }],
  groups: [{ id: "services", title: "Services", summary: "all 2 working", items: [row("svc-1", "Demo web", "up"), row("svc-2", "Demo media", "up")] }],
  upcoming: [], past: [] });
const vc = new VirtualConsole();
vc.on("jsdomError", e => errors.push(String(e.message || e)));
const dom = new JSDOM(html, { runScripts: "dangerously", pretendToBeVisual: true, url: "http://sp.test/", virtualConsole: vc,
  beforeParse(w) {
    w.fetch = async () => ({ ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(DATA)) });
    if (!w.CSS) w.CSS = {}; if (!w.CSS.escape) w.CSS.escape = s => String(s).replace(/["\\]/g, "\\$&");
  } });
const w = dom.window, d = w.document, $ = id => d.getElementById(id);
(async () => {
  DATA = base();
  await sleep(300);
  const root = d.documentElement;
  check($("title").textContent === "Demo <i>Status</i>" && !$("title").querySelector("i"), "the name is shown as text");
  check(!d.querySelector("#notices img") && /onerror/.test($("notices").textContent), "a notice's HTML stays text");
  check(root.style.getPropertyValue("--up") === "#2258c3" && root.getAttribute("data-appearance") === "dark", "the owner's colours apply (dark page)");
  check(root.getAttribute("data-stripe") === "cards" && $("stripeTop").hidden, "the stripe goes on the cards, not the top");
  check($("happening").hidden && $("healthTitle").textContent === "Everything is working", "nothing happening: section hidden");
  check($("live").textContent === "", "the screen-reader line stays quiet on first load");
  check(d.querySelectorAll(".bars i").length === 60 && d.querySelector(".bars").getAttribute("aria-hidden") === "true"
    && /Problems in 1 of 30/.test(d.querySelector(".bars + .sr-only").textContent), "bars are drawn, with a spoken summary");

  const head = d.querySelector('.row-head[data-key="svc-1"]');
  head.focus(); head.click();
  check(head.getAttribute("aria-expanded") === "true" && !$(head.getAttribute("aria-controls")).hidden, "tapping a row opens its outages");

  DATA = base();
  DATA.health = { state: "down", title: "Demo web is down" };
  DATA.groups[0].items[0] = row("svc-1", "Demo web", "down", { since: iso(-30), owner_note: { text: "Demo: back soon", at: iso(-5) } });
  DATA.happening = [DATA.groups[0].items[0]];
  await w.eval("load()"); await sleep(50);
  check(!$("happening").hidden && /Demo: back soon/.test($("happeningList").textContent), "Happening now shows the item and the note");
  check($("live").textContent === "Demo web is down", "the change is announced once");
  const again = d.querySelector('#groups .row-head[data-key="svc-1"]');
  check(again.getAttribute("aria-expanded") === "true", "the opened row stays open after a refresh");
  check(d.activeElement && d.activeElement.dataset.key === "svc-1", "keyboard place is kept after a refresh");
  check(d.querySelector("#groups .w-down") && /Down since/.test(d.querySelector("#groups .row-meta").textContent), "down row: word + since");

  DATA = base();
  DATA.stale = { minutes: 20, since: iso(-20) }; DATA.health = { state: "unknown", title: "Status unknown" };
  DATA.groups[0].items = DATA.groups[0].items.map(r => ({ ...r, state: "unknown", bars: r.bars.map(b => ({ ...b, s: "unknown" })) }));
  await w.eval("load()"); await sleep(50);
  check($("health").className.includes("health-unknown") && !d.querySelector("#groups .b-up") && !d.querySelector("#groups .w-up"),
    "stale: grey everywhere, nothing green");
  check(/hasn't sent news/.test($("healthSub").textContent), "stale: says when Boltarr last sent news");

  DATA = base(); DATA.needs_update = true; DATA.look = { ...DATA.look, theme: "default", colours: {} };
  await w.eval("load()"); await sleep(50);
  check(!$("footUpdate").hidden && !root.style.getPropertyValue("--up"), "older Boltarr: update hint, default colours");

  check(!errors.length, "no page errors" + (errors.length ? ": " + errors.join(" | ") : ""));
  console.log(fail ? `\n${fail} FAILED` : "\nall passed");
  process.exit(fail ? 1 : 0);
})();
