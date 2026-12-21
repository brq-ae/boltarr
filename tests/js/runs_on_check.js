// S-44: "Runs on" in a container/VM's panel, "Running on this machine" on its host, the picker
// (suggestion with its reason → Yes; else a searchable list), Forget after a week offline, and
// Home's "offline, along with 12 containers and 2 VMs".
const BOLTARR = require("path").resolve(__dirname, "../..");
const { JSDOM, VirtualConsole } = require("jsdom");
const fs = require("fs");
const ROOT = `${BOLTARR}/frontend`;
let html = fs.readFileSync(`${ROOT}/index.html`, "utf8");
html = html.replace(/<script src="\/vendor\/[^"]+"><\/script>/g, "");
html = html.replace(/<script src="\/js\/([^"]+)"><\/script>/g, (_, f) =>
  `<script>${fs.readFileSync(`${ROOT}/js/${f}`, "utf8").replace(/<\/script>/g, "<\\/script>")}</script>`);
html = html.replace(/<link[^>]+stylesheet[^>]*>/g, "");
let fail = 0; const errors = [], calls = [];
const check = (ok, msg) => { console.log(`${ok ? "ok  " : "FAIL"}  ${msg}`); if (!ok) fail++; };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const ago = d => new Date(Date.now() - d * 864e5).toISOString().slice(0, 19).replace("T", " ");

const base = { ports: [], alias_ports: [], aliases: [], alias_info: [], services: [], analyses: [], other_macs: [] };
const HOSTS = {
  "10.9.4.31": { ...base, id: 31, ip: "10.9.4.31", hostname: "plex", device_type: "container", online: 0, last_seen: ago(9), can_run_on: true,
    runs_on: { ip: "10.9.4.5", name: "demo-unraid", online: 0 }, runs_here: [] },
  "10.9.4.33": { ...base, id: 33, ip: "10.9.4.33", hostname: "old-vm", device_type: "vm", online: 1, last_seen: ago(0), can_run_on: true, runs_on: null, runs_here: [] },
  "10.9.4.5": { ...base, id: 5, ip: "10.9.4.5", hostname: "demo-unraid", device_type: "server", online: 1, last_seen: ago(0), can_run_on: false, runs_on: null,
    runs_here: [{ ip: "10.9.4.31", name: "plex", device_type: "container", online: 0 }, { ip: "10.9.4.32", name: "sonarr", device_type: "container", online: 1 },
                { ip: "10.9.4.34", name: "ha", device_type: "vm", online: 1 }] },
};
const vc = new VirtualConsole();
vc.on("jsdomError", e => errors.push(String(e.message || e)));
const dom = new JSDOM(html, { runScripts: "dangerously", pretendToBeVisual: true, url: "http://x.test/", virtualConsole: vc,
  beforeParse(w) {
    w.TextDecoder = TextDecoder;
    w.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
    w.Element.prototype.scrollIntoView = () => {};
    const P = new Proxy(function () {}, { get: (t, k) => k === Symbol.iterator ? function* () {} : k === "length" ? 0
      : k === "then" || k === Symbol.toPrimitive ? undefined : P, apply: () => P });
    w.cytoscape = P;
    w.ResizeObserver = class { observe() {} disconnect() {} };
    w.confirm = () => true; w.alert = m => errors.push("alert: " + m); w.CSS = { escape: s => String(s) };
    w.Response = Response;
    const j = v => new w.Response(JSON.stringify(v), { headers: { "content-type": "application/json" } });
    w.fetch = async (u, o = {}) => { u = String(u);
      const body = o.body ? JSON.parse(o.body) : null;
      if (o.method && o.method !== "GET") calls.push({ m: o.method, u, body });
      const hm = u.match(/\/api\/hosts\/(10\.9\.4\.\d+)$/);
      if (hm && (!o.method || o.method === "GET")) return j(HOSTS[hm[1]]);
      if (u.includes("/api/runs-on/choices")) return j({ choices: [
        { ip: "10.9.4.5", name: "demo-unraid", device_type: "server", online: 1, note: "Demo Plex here checks this address" },
        { ip: "10.9.4.6", name: "demo-proxmox", device_type: "server", online: 1, note: "runs 6 in this network" },
        { ip: "10.9.4.40", name: "demo-pc", device_type: "pc", online: 1, note: "" }] });
      if (u.endsWith("/api/runs-on/map")) return j({ "10.9.4.31": "10.9.4.5", "10.9.4.32": "10.9.4.6" });
      if (u.endsWith("/api/runs-on/bulk")) return j({ ok: true, done: body.children, skipped: [] });
      if (u.endsWith("/api/runs-on")) return j({ ok: true, runs_on: { ip: body.host, name: "demo-unraid" } });
      if (u.endsWith("/api/hosts")) return j(Object.values(HOSTS).concat([{ ...base, id: 32, ip: "10.9.4.32", hostname: "sonarr", device_type: "container", online: 1 },
        { ...base, id: 6, ip: "10.9.4.6", hostname: "demo-proxmox", device_type: "server", online: 1 }]));
      if (/\/uptime/.test(u)) return j({ host_id: 1, uptime: {}, outages: [] });
      if (o.method === "POST" || o.method === "PUT" || o.method === "DELETE") return j({ ok: true });
      return u.endsWith("/api/settings") ? j({ general: {}, llm: {}, notifications: {}, statuspage: {}, change_tracking: {},
          change_alerts: {}, liveness: {}, ip_history: {}, ai_history: {}, security: {} })
        : u.includes("/api/auth/status") ? j({ enabled: false })
        : u.includes("/api/graph") ? j({ nodes: [], edges: [] })
        : u.includes("/api/version") ? j({ version: "x" })
        : j(u.includes("config") || u.includes("/api/ai-history") ? {} : []); };
  } });
const w = dom.window, d = w.document, $ = id => d.getElementById(id);
const click = el => el.dispatchEvent(new w.MouseEvent("click", { bubbles: true }));
const field = label => [...d.querySelectorAll("#dtab-info .info-field")].find(f => f.querySelector("label")?.textContent.trim().startsWith(label));

(async () => {
  await sleep(700);
  require("./told")(w, errors);
  await w.loadHosts(); await sleep(20);

  // ── a container whose host is offline ──
  d.documentElement.setAttribute("data-level", "basic");
  await w.showHostDetail("10.9.4.31"); await sleep(40);
  let f = field("Runs on");
  check(f && /demo-unraid →/.test(f.textContent), "container panel: 'Runs on: demo-unraid →' next to Device type");
  check(f && f.parentElement.previousElementSibling?.querySelector("label")?.textContent.trim() === "Device Type", "…right after Device type");
  check(f && !f.querySelector(".run-ip"), "…no address at Basic");
  check(f && /demo-unraid is offline, so this container is too/.test(f.textContent), "…says why it's offline");
  check(f && /Offline 9 days\. Gone for good\?/.test(f.textContent) && f.querySelector('[data-click="deleteHost"]'), "…offers Forget it after a week offline");
  check(f.querySelector('[data-click="showHostDetail"]')?.dataset.args.includes("10.9.4.5"), "…the name opens the host's panel");
  check(f.querySelector("label .tip") && /app running inside another machine/.test(f.querySelector("label .tip").dataset.tipText), "…an ⓘ explains what a container is");
  d.documentElement.setAttribute("data-level", "advanced");
  await w.showHostDetail("10.9.4.31"); await sleep(40);
  check(/10\.9\.4\.5/.test(field("Runs on").querySelector(".run-ip")?.textContent || ""), "…its address shows at Advanced");
  w.setViewLevel ? w.setViewLevel("basic") : d.documentElement.setAttribute("data-level", "basic");
  if (!w.setViewLevel) w.eval("_levelHooks.forEach(f => f())");
  await sleep(20);
  check(!field("Runs on").querySelector(".run-ip"), "…and goes at once when the level changes with the panel open");
  d.documentElement.setAttribute("data-level", "advanced");

  // ── not set yet: one list, never a guess (S-44 debate → E) ──
  await w.showHostDetail("10.9.4.33"); await sleep(40);
  f = field("Runs on");
  check(f && /\? Which machine is this on\?/.test(f.textContent.replace(/\s+/g, " ")), "not set: '? Which machine is this on?'");
  check(!/Gone for good/.test(f.textContent), "…no Forget for a device that's online");
  click(f.querySelector('[data-click="openRunsOn"]')); await sleep(40);
  check($("runsOnTitle").textContent === "Which machine is old-vm on?", "the picker asks about this device by name");
  check(!$("runsOnSuggest") && !$("runsOnYes") && !/Probably/.test($("runsOnModal").textContent), "…no 'Probably', no Yes button");
  const rows = () => [...d.querySelectorAll("#runsOnList .runs-on-choice")];
  check(rows().length === 3 && d.activeElement === $("runsOnSearch"), "…the whole list straight away, cursor in the search box");
  check(/demo-unraid\s*Demo Plex here checks this address/.test(rows()[0].textContent) && /runs 6 in this network/.test(rows()[1].textContent)
    && !rows()[2].querySelector(".run-note"), "…plain facts on the relevant machines, nothing on the rest");
  $("runsOnSearch").value = "prox"; $("runsOnSearch").dispatchEvent(new w.Event("input", { bubbles: true })); await sleep(10);
  check(rows().length === 1 && /demo-proxmox/.test(rows()[0].textContent), "…search narrows it");
  click(rows()[0]); await sleep(60);
  const put = calls.find(c => c.m === "PUT" && c.u.endsWith("/api/runs-on"));
  check(put && put.body.child === "10.9.4.33" && put.body.host === "10.9.4.6", "a tap on a row sets it");
  const toast = $("_toast"), btns = [...toast.querySelectorAll(".toast-action")].map(b => b.textContent);
  check(/Runs on demo-proxmox/.test(toast.textContent) && btns.join("|") === "Undo|Set more on demo-proxmox…", "…a message with Undo and 'Set more on demo-proxmox…'");
  check(toast.classList.contains("toast-glow"), "…which glows to be noticed");
  click(toast.querySelectorAll(".toast-action")[1]); await sleep(60);
  check(/What runs on demo-proxmox\?/.test($("runsHereTitle").textContent), "'Set more…' opens that machine's tick list");
  w.closeRunsHere();

  // ── the host's panel ──
  await w.showHostDetail("10.9.4.5"); await sleep(40);
  f = field("Running on this machine");
  check(f && /2 containers, 1 VM →/.test(f.textContent), "host panel: 'Running on this machine: 2 containers, 1 VM →'");
  check(/1 of them is offline/.test(f.textContent), "…says how many are offline");
  check($("runsHereList").hidden, "…list closed at first");
  click(f.querySelector('[data-click="toggleRunsHere"]')); await sleep(10);
  check(!$("runsHereList").hidden && $("runsHereList").querySelectorAll(".runs-here-row").length === 3, "…opens the list");
  check($("runsHereList").querySelectorAll('[data-click="deleteHost"]').length === 1, "…Forget only on the offline one");

  // ── Add what runs here… ──
  click(f.querySelector('[data-click="openRunsHere"]')); await sleep(60);
  const picks = [...d.querySelectorAll("#runsHereRows label")];
  check(picks.length === 3, "Add what runs here: every container/VM listed");
  const plexBox = picks.find(p => /plex/.test(p.textContent)).querySelector("input");
  check(plexBox.checked && plexBox.disabled, "…one already here is ticked");
  check(/now on demo-proxmox/.test(picks.find(p => /sonarr/.test(p.textContent)).textContent), "…one on another machine says where");
  check(d.activeElement === $("runsHereSearch"), "…a search box, cursor in it");
  picks.find(p => /old-vm/.test(p.textContent)).querySelector("input").checked = true;
  $("runsHereSearch").value = "sonarr"; $("runsHereSearch").dispatchEvent(new w.Event("input", { bubbles: true })); await sleep(10);
  check(picks.filter(p => !p.hidden).length === 1 && /sonarr/.test(picks.find(p => !p.hidden).textContent), "…search narrows the list");
  click(d.querySelector('[data-click="saveRunsHere"]')); await sleep(60);
  const bulk = calls.find(c => c.u.endsWith("/api/runs-on/bulk"));
  check(bulk && JSON.stringify(bulk.body) === JSON.stringify({ children: ["10.9.4.33"], host: "10.9.4.5" }), "…Save sends only the newly ticked, in one call");

  // ── Home ──
  check(w._homeWith({ containers: 12, vms: 2 }) === ", along with 12 containers and 2 VMs" && w._homeWith({ containers: 1, vms: 0 }) === ", along with 1 container", "Home: 'offline, along with 12 containers and 2 VMs'");
  check(/Runs on demo-unraid/.test(w._homeWhy({ runs_on: "demo-unraid", type: "container" })), "Home: a container's line says where it runs");

  check(errors.length === 0, "no script errors" + (errors.length ? ": " + errors.join(" | ") : ""));
  console.log(fail ? `${fail} FAILED` : "all passed");
  process.exit(fail ? 1 : 0);
})();
