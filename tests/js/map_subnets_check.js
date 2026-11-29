// S-19: Topology → Subnets ▾ shows or hides whole subnets without leaving the map: the
// same saved switch as the 👁 on the Subnets page, and the button says how many are hidden.
const BOLTARR = require("path").resolve(__dirname, "../..");   // the repo root (tests/js/..)
const { JSDOM } = require("jsdom");
const fs = require("fs");
const html = fs.readFileSync(`${BOLTARR}/frontend/index.html`, "utf8");
const body = html.slice(html.indexOf("<body"), html.indexOf("<script src=\"/js/graph.js\""));
let fail = 0;
const check = (ok, msg) => { console.log(`${ok ? "ok  " : "FAIL"}  ${msg}`); if (!ok) fail++; };
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const dom = new JSDOM(body + "</body>", { runScripts: "outside-only", pretendToBeVisual: true, url: "http://x.test/" });
  const w = dom.window, d = w.document;
  if (d.readyState !== "complete") await new Promise(r => w.addEventListener("load", r));
  w.TextDecoder = TextDecoder; w.CSS = { escape: s => String(s) };
  w.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  w.HTMLElement.prototype.scrollIntoView = function () {};
  w.ResizeObserver = class { observe() {} disconnect() {} };
  w.localStorage.setItem("boltarr.viewLevel", "basic");
  const sent = [];
  const SUBNETS = [{ id: 1, name: "Home LAN", cidr: "10.19.1.0/24", map_hidden: 0 },
                   { id: 2, name: "<b>IoT</b>", cidr: "10.19.2.0/24", map_hidden: 1 }];
  w.fetch = async (u, o = {}) => {
    const m = o.method || "GET", path = new URL(u, "http://x.test").pathname;
    const j = r => new Response(JSON.stringify(r), { headers: { "content-type": "application/json" } });
    if (m !== "GET") sent.push([m, path, o.body ? JSON.parse(o.body) : null]);
    if (path === "/api/subnets" && m === "GET") return j(SUBNETS);
    if (path === "/api/subnets/summary") return j([{ id: 1, hosts: 12, online: 9 }, { id: 2, hosts: 30, online: 28 }]);
    if (path === "/api/graph") return j({ nodes: [], edges: [] });
    if (path === "/api/settings") return j({ general: {}, llm: {}, statuspage: {}, notifications: {}, change_tracking: {}, liveness: {}, ip_history: {}, ai_history: {}, security: {}, change_alerts: {} });
    if (path === "/api/auth/status") return j({ enabled: false });
    if (path === "/api/ui/welcome") return j({ show: false });
    if (m !== "GET") return j({ ok: true });
    return j([]);
  };
  w.cytoscape = () => new Proxy({}, { get: () => () => ({}) });
  w.eval(fs.readFileSync(`${BOLTARR}/frontend/js/level.js`, "utf8"));
  w.eval(["markdown", "export", "chat", "peek", ...require("./appfiles"), "fitcols", "search"].map(f => fs.readFileSync(`${BOLTARR}/frontend/js/${f}.js`, "utf8")).join("\n;\n")
    + "\n;window.__hidden = () => [...hiddenSubnets];");
  d.dispatchEvent(new w.Event("DOMContentLoaded"));
  await sleep(500);
  await w.loadSubnets(); await w.loadSubnetSummary(); await sleep(50);
  const $ = s => d.querySelector(s), btn = $("#mapSubnetsBtn"), menu = $("#mapSubnetsMenu");
  const row = id => menu.querySelector(`.ms-row[data-id="${id}"]`);

  check(btn && !btn.closest("[data-lvl]") && !btn.hasAttribute("data-lvl"), "the map has a Subnets ▾ button, at every view level (Basic too)");
  check(btn.textContent === "⊞ Subnets (1 hidden) ▾" && btn.classList.contains("has-hidden"), "the button says how many subnets are hidden");
  check(row(1).getAttribute("aria-pressed") === "true" && row(2).getAttribute("aria-pressed") === "false"
    && /hidden on the map/.test(row(2).getAttribute("aria-label")) && /12/.test(row(1).textContent), "one row per subnet: shown / hidden, with its device count");
  check(!menu.querySelector("b") && row(2).textContent.includes("<b>IoT</b>"), "a subnet's name stays text");
  check(btn.getAttribute("aria-controls") === "mapSubnetsMenu" && btn.getAttribute("aria-expanded") === "false", "the button says what it opens");
  btn.click(); await sleep(30);
  check(menu.classList.contains("open") && btn.getAttribute("aria-expanded") === "true" && menu.contains(d.activeElement), "it opens and the focus moves in");
  sent.length = 0;
  row(1).focus(); row(1).click(); await sleep(30);
  check(w.__hidden().includes(1) && sent.some(s => s[0] === "PUT" && s[1] === "/api/subnets/1" && s[2].map_hidden === true),
    "clicking a row hides that subnet and saves it (the same switch as the Subnets page)");
  check(btn.textContent === "⊞ Subnets (2 hidden) ▾" && row(1).classList.contains("off") && menu.classList.contains("open") && d.activeElement === row(1),
    "the button and row update; the menu stays open and keeps the focus on that row");
  check($("#subnet-tr-1 .sub-eye")?.classList.contains("off"), "the Subnets page shows it hidden too");
  sent.length = 0;
  menu.querySelector(".ms-all").click(); await sleep(30);
  check(!w.__hidden().length && sent.filter(s => s[2] && s[2].map_hidden === false).length === 2 && btn.textContent === "⊞ Subnets ▾" && !btn.classList.contains("has-hidden"),
    "Show all brings every subnet back (and the button loses its count)");
  check(menu.querySelector(".ms-all").getAttribute("aria-disabled") === "true", "…then Show all has nothing to do");
  d.activeElement.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); await sleep(20);
  check(!menu.classList.contains("open") && d.activeElement === btn, "Escape closes it and the focus goes back to the button");

  console.log(fail ? `\n${fail} FAILED` : "\nALL PASSED");
  process.exit(fail ? 1 : 0);
})();
