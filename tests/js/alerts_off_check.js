// S-36: a device's alerts you turned off show where you look: 🔕 next to its status dot
// in Hosts (words for screen readers), a line in its panel with a named button per switch
// to turn it back on, a Hosts filter and a line in Settings → Alerts. The status dot
// itself is spoken now too.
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
  w.localStorage.setItem("boltarr.viewLevel", "advanced");
  const HOSTS = [
    { id: 1, ip: "10.36.0.1", hostname: "demo-cam", online: 0, ports: [], no_offline_alert: 1, no_mac_alert: 0, no_dhcp_warn: 0 },
    { id: 2, ip: "10.36.0.2", hostname: "demo-phone", online: 1, ports: [], no_offline_alert: 0, no_mac_alert: 1, no_dhcp_warn: 0 },
    { id: 3, ip: "10.36.0.3", hostname: "demo-both", online: 1, ports: [], no_offline_alert: 1, no_mac_alert: 1, no_dhcp_warn: 1 },
    { id: 4, ip: "10.36.0.4", hostname: "demo-dhcp-only", online: null, ports: [], no_offline_alert: 0, no_mac_alert: 0, no_dhcp_warn: 1 },
    { id: 5, ip: "10.36.0.5", hostname: "demo-plain", online: 1, ports: [], no_offline_alert: 0, no_mac_alert: 0, no_dhcp_warn: 0 },
  ];
  const sent = [];
  w.fetch = async (u, o = {}) => {
    const m = o.method || "GET", path = decodeURIComponent(new URL(u, "http://x.test").pathname);
    const j = r => new Response(JSON.stringify(r), { headers: { "content-type": "application/json" } });
    if (m !== "GET") sent.push([m, path, o.body ? JSON.parse(o.body) : null]);
    const hm = path.match(/^\/api\/hosts\/(10\.36\.0\.\d)$/);
    if (hm && m === "GET") return j({ ...HOSTS.find(h => h.ip === hm[1]), aliases: [], services: [] });
    if (path === "/api/hosts") return j(HOSTS);
    if (path === "/api/graph") return j({ nodes: [], edges: [] });
    if (path === "/api/settings") return j({ general: {}, llm: {}, statuspage: {}, notifications: {}, change_tracking: {}, liveness: {}, ip_history: {}, ai_history: {}, security: {}, change_alerts: {} });
    if (path === "/api/auth/status") return j({ enabled: false });
    if (path === "/api/ui/welcome") return j({ show: false });
    if (/uptime/.test(path)) return j({ uptime: {}, outages: [] });
    if (m !== "GET") return j({ ok: true });
    return j([]);
  };
  w.cytoscape = () => new Proxy({}, { get: () => () => ({}) });
  w.eval(fs.readFileSync(`${BOLTARR}/frontend/js/level.js`, "utf8"));
  w.eval(["markdown", "export", "chat", "peek", ...require("./appfiles"), "fitcols", "search"].map(f => fs.readFileSync(`${BOLTARR}/frontend/js/${f}.js`, "utf8")).join("\n;\n"));
  d.dispatchEvent(new w.Event("DOMContentLoaded"));
  await sleep(400);
  await w.loadHosts(); w.renderHostsTable(); await sleep(30);
  const $ = s => d.querySelector(s);
  const ipCell = ip => [...d.querySelectorAll("#hostsTable tbody tr")].find(tr => tr.dataset.args && tr.dataset.args.includes(ip))?.querySelector(".td-ip");

  check(ipCell("10.36.0.1").querySelector(".alert-off") && /Alerts off: offline\/online/.test(ipCell("10.36.0.1").querySelector(".alert-off").title),
    "offline/online alerts off: 🔕 next to the status dot, the tooltip says which");
  check(/Alerts off: MAC change/.test(ipCell("10.36.0.2").querySelector(".alert-off")?.title || ""), "MAC-change alerts off: 🔕 too");
  check(/offline\/online, MAC change/.test(ipCell("10.36.0.3").querySelector(".alert-off")?.title || "") && ipCell("10.36.0.3").querySelectorAll(".alert-off").length === 1,
    "both off: one 🔕 naming both");
  check(!ipCell("10.36.0.4").querySelector(".alert-off") && !ipCell("10.36.0.5").querySelector(".alert-off"), "DHCP warnings off only, or nothing off: no 🔕");
  const bell = ipCell("10.36.0.1").querySelector(".alert-off");
  check(bell.getAttribute("aria-hidden") === "true" && !bell.hasAttribute("tabindex") && bell.nextElementSibling.classList.contains("sr-only")
    && /Alerts off: offline\/online/.test(bell.nextElementSibling.textContent), "the 🔕 is for the eye; screen readers hear the words (and it's not an extra Tab stop)");
  const dot = ipCell("10.36.0.1").querySelector(".live-dot");
  check(dot.getAttribute("aria-hidden") === "true" && dot.nextElementSibling.classList.contains("sr-only") && dot.nextElementSibling.textContent === "Offline, "
    && /Status unknown/.test(ipCell("10.36.0.4").textContent), "the status dot is spoken too: 'Offline', 'Online', 'Status unknown'");

  // filter
  const sel = $("#classFilter");
  sel.value = "alertsoff"; sel.dispatchEvent(new w.Event("change", { bubbles: true })); await sleep(20);
  const shown = [...d.querySelectorAll("#hostsTable tbody tr")].map(tr => JSON.parse(tr.dataset.args)[0]);
  check(shown.join() === "10.36.0.1,10.36.0.2,10.36.0.3", `the '🔕 Alerts off' filter lists exactly those devices (${shown})`);
  sel.value = ""; sel.dispatchEvent(new w.Event("change", { bubbles: true }));

  // device panel
  await w.showHostDetail("10.36.0.3"); await sleep(60);
  const line = $("#alertsOffLine");
  check(line && !line.hidden && /Alerts off: offline\/online, MAC change\./.test(line.textContent) && /won't tell you when it's away: no phone alerts, and it isn't listed on Home/.test(line.textContent),
    "the device panel says which alerts are off, and that you won't be told when it's away (S-01 wording)");
  check(/🔕/.test($("#sheetAlertsOff")?.textContent || "") && $("#sheetAlertsOff").getAttribute("aria-hidden") === "true",
    "on a phone the panel's small bar shows 🔕 too, before you expand it");
  const btns = [...line.querySelectorAll("button")].map(b => b.textContent);
  check(btns.join(" | ") === "Turn offline/online alerts back on | Turn MAC-change alerts back on", "one clearly named button per switch");
  check(!/Online,|Offline,/.test($("#hostDetail .host-uptime-section span[style]")?.textContent || ""), "the panel's dot isn't spoken twice (the word is already written there)");
  sent.length = 0;
  line.querySelector("button").click(); await sleep(40);
  check(sent.some(s => s[0] === "PUT" && s[1] === "/api/hosts/10.36.0.3" && s[2].no_offline_alert === false && Object.keys(s[2]).length === 1),
    "one click turns offline/online alerts back on (saves just that switch)");
  check(!/A real outage/.test(line.textContent) && /Alerts off: MAC change\./.test(line.textContent) && d.activeElement === line.querySelector("button")
    && /Offline\/online alerts are on again for demo-both/.test($("#_toast")?.textContent || ""), "the line updates, focus stays on the next button, a note confirms it");
  check(/Alerts off: MAC change\./.test(ipCell("10.36.0.3").querySelector(".alert-off").title), "…and the 🔕 in the list follows");
  line.querySelector("button").click(); await sleep(40);
  check(line.hidden && !ipCell("10.36.0.3").querySelector(".alert-off") && !$("#sheetAlertsOff"), "all back on: the line and the 🔕 go away (the phone bar's too)");

  // Settings → Alerts
  w.setTab("settings"); w.setSettingsTab("alerts"); await sleep(20);
  const sum = $("#alertsOffSummary");
  check(!sum.hidden && /2 devices have some alerts turned off/.test(sum.textContent) && sum.hasAttribute("data-lvl"), "Settings → Alerts: '2 devices have some alerts turned off' (from Intermediate)");
  sum.querySelector("button").click(); await sleep(40);
  check($("#panel-hosts").classList.contains("active") && $("#classFilter").value === "alertsoff", "Show them: the Hosts list, filtered to those devices");
  // Edit wording
  check(/for this device/.test($("#editNoMacAlert").parentElement.textContent) && /Don't tell me when this device is away/.test($("#editNoOfflineAlert").parentElement.textContent), "the Edit window says 'device' (S-01: 'Don't tell me when this device is away')");

  console.log(fail ? `\n${fail} FAILED` : "\nALL PASSED");
  process.exit(fail ? 1 : 0);
})();
