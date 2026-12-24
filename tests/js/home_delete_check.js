// Owner 2026-12-24: deleting a device from a panel opened on HOME left it in the Hosts list (and its row
// wouldn't open). Delete = gone everywhere at once: Hosts, Home, the map.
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
    w.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
    w.Element.prototype.scrollIntoView = () => {};
    // Fake Cytoscape: every property/call returns itself (empty, iterable, never a promise)
    const P = new Proxy(function () {}, { get: (t, k) => k === Symbol.iterator ? function* () {} : k === "length" ? 0
      : k === "then" || k === Symbol.toPrimitive ? undefined : P, apply: () => P });
    w.cytoscape = P;
    w.ResizeObserver = class { observe() {} disconnect() {} };
    const j = v => new w.Response(JSON.stringify(v), { headers: { "content-type": "application/json" } });
    w.Response = Response;
    w.fetch = async (u, o) => { u = String(u); if (o && o.method && o.method !== "GET") sent.push([o.method, u, o.body ? JSON.parse(o.body) : null]);
      if (o && o.method === "DELETE" && /\/api\/hosts\/10\.9\.0\.30$/.test(u)) { HOSTS.splice(1, 1); return j({ ok: true }); }
      return u.endsWith("/api/hosts") ? j(HOSTS) : u.endsWith("/api/services") ? j(SVCS)
        : /\/api\/hosts\/10\.9\.0\.20$/.test(u) ? j(HOSTS[0]) : /\/api\/hosts\/10\.9\.0\.30$/.test(u) ? (HOSTS[1] ? j(HOSTS[1]) : new w.Response('{"detail":"Host not found"}', { status: 404 }))
        : /\/api\/hosts\/10\.9\.0\.\d+$/.test(u) ? new w.Response('{"detail":"Host not found"}', { status: 404 })
        : u.includes("/api/overview") ? (homeCalls++, j({ counts: { devices: HOSTS.length }, attention: [], quiet: [], new: [], changes: [], favourites: [], setup: {} }))
        : u.includes("/api/dhcp-warnings") ? j({ hosts: {}, pools: [] })
        : u.includes("/api/settings") ? j({ llm: { configured: false } })
        : u.includes("/api/auth/status") ? j({ enabled: false })
        : u.includes("/api/version") ? j({ version: "x" })
        : u.endsWith("/api/subnets") ? j([{ id: 1, name: "lab", cidr: "10.9.0.0/24" }])
        : u.includes("/ip-history") ? j(IPH)
        : u.includes("/api/ssh-keys") ? j(KEYS)
        : u.includes("/api/graph") ? j({ nodes: [], edges: [] })
        : j(u.includes("config") ? {} : []); };
  } });
const sent = []; let homeCalls = 0;
const w = dom.window, d = w.document;
(async () => {
  await sleep(600);
  require("./told")(w, errors);
  const rows = () => [...d.querySelectorAll("#hostsTable tbody tr")].map(r => r.dataset.args || r.textContent).join(" ");
  w.setTab("hosts"); await sleep(100);
  check(rows().includes("10.9.0.30"), "before: 10.9.0.30 is in the Hosts list");
  w.setTab("home"); await sleep(100);                       // the owner's way: Home → the device's card → panel → Delete
  w.eval("askConfirm = async () => true");
  await w.showHostDetail("10.9.0.30"); await sleep(50);
  homeCalls = 0;
  await w.deleteHost("10.9.0.30"); await sleep(150);
  const homeAfterDelete = homeCalls;
  check(!w.eval("allHosts").some(h => h.ip === "10.9.0.30"), "deleted: gone from the app's device list");
  w.setTab("hosts"); await sleep(150);
  check(!rows().includes("10.9.0.30"), "deleted: gone from the Hosts table");
  // Home is redrawn after the delete (its card mustn't linger)
  w.setTab("hosts"); await sleep(50);
  // Another screen deleted 10.9.0.20 while this one still shows it: opening Hosts fetches a fresh list,
  // and a row that is gone says so (and refreshes) instead of doing nothing
  w.eval("allHosts = allHosts.concat([{ id: 9, ip: '10.9.0.99', hostname: 'ghost', ports: [], aliases: [], dhcp_warnings: [] }]); renderHostsTable()");
  check(rows().includes("10.9.0.99"), "a stale row is shown (deleted elsewhere)");
  const toasts = []; w.eval("window._t = showToast"); w.showToast = (m) => toasts.push(m); w.eval("showToast = window.showToast");
  await w.showHostDetail("10.9.0.99"); await sleep(150);
  check(toasts.some(t => /no longer in Boltarr/.test(t)), "clicking it says it's no longer in Boltarr");
  check(!rows().includes("10.9.0.99"), "…and the list is refreshed without it");
  w.eval("allHosts = allHosts.concat([{ id: 9, ip: '10.9.0.99', hostname: 'ghost', ports: [], aliases: [], dhcp_warnings: [] }]); renderHostsTable()");
  w.setTab("home"); await sleep(50); w.setTab("hosts"); await sleep(150);
  check(!rows().includes("10.9.0.99"), "opening the Hosts page fetches a fresh list");
  check(homeAfterDelete > 0, "Home was refreshed after the delete");
  check(!errors.length, "no errors" + (errors.length ? ": " + errors.slice(0, 3).join(" | ") : ""));
  console.log(fail ? `\n${fail} FAILED` : "\nALL PASSED");
  process.exit(fail ? 1 : 0);
})();
