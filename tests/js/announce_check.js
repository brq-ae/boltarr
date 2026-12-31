// S-57 (debate + naming debate 2026-12-29, owner): 📣 Announcements — the Settings card (find, save, check,
// post with a preview), the tick on Maintenance and Notices (off by default, shown only when set up), 'Alerts: only you'.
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
const ANN = { enabled: true, channel_id: "-100777", channel_name: "Our home", bot_ready: true,
  recent: [{ id: 1, kind: "announce", text: "📣 Planned maintenance: Tuesday\nPower cut", state: "sent", sent_at: "2026-12-29 10:00:00" }] };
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
      if (u.endsWith("/api/announcements") && (!o || !o.method || o.method === "GET")) return j(ANN);
      if (u.endsWith("/api/announcements/find")) return j({ channel_id: "-100777", name: "Our home" });
      if (u.includes("/api/announcements")) return j({ ok: true, message: "Ready: Boltarr can post to “Our home”.", queued: true });
      if (u.includes("/api/statuspage/notices")) return j({ notices: [], id: 1 });
      if (u.includes("/api/maintenance-windows") || u.includes("/api/maintenance-series")) return j({ windows: [], series: [] });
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
        : j(u.includes("config") ? {} : []); };
  } });
const sent = [];
const w = dom.window, d = w.document;
(async () => {
  await sleep(700);
  require("./told")(w, errors);
  w.eval("askConfirm = async () => true");
  const $ = i => d.getElementById(i);
  check(/Alerts: only you/.test(d.body.innerHTML), "the private Alerts card says 'Alerts: only you'");
  check(/sent to everyone in your channel/.test($("annCard").textContent), "the card says Announcements go to everyone in the channel");
  check($("spNoticeAnnRow").hidden && $("maintAnnBox").hidden, "no 📣 tick anywhere until Announcements are set up");
  await w.loadAnnouncements(); await sleep(50);
  check(!$("spNoticeAnnRow").hidden && !$("spNoticeAnnounce").checked, "set up: the notice tick shows, off by default");
  check(!$("annPostBox").hidden && /Power cut|Planned maintenance/.test($("annRecent").textContent), "the post box and recent posts show");
  $("annChannel").value = ""; await w.annFind(); await sleep(50);
  check($("annChannel").value === "-100777" && /Our home/.test($("annFound").textContent), "Find my channel fills it in");
  sent.length = 0; await w.annSave(); await sleep(50);
  const put = sent.find(s => s[0] === "PUT" && s[1].endsWith("/api/announcements"));
  check(!!put && put[2].channel_id === "-100777" && put[2].enabled === true, "Save sends the channel");
  sent.length = 0; await w.annCheck(); await sleep(50);
  check(sent.some(s => s[1].endsWith("/api/announcements/check")) && /Ready/.test($("annStatus").textContent), "Check reports without posting");
  $("annText").value = "Plex is down, I'm on it"; w.annTextPreview();
  check($("annTextPreview").textContent === "📣 Plex is down, I'm on it", "the post shows exactly what everyone sees");
  sent.length = 0; await w.annPost(); await sleep(50);
  check(sent.some(s => s[1].endsWith("/api/announcements/post") && s[2].text === "Plex is down, I'm on it"), "Post announcement sends it");
  // the notice form sends the tick
  $("spNoticeTitle").value = "Wi-Fi changes Friday"; $("spNoticeAnnounce").checked = true;
  sent.length = 0; await w.spSaveNotice(); await sleep(50);
  const np = sent.find(s => s[1].endsWith("/api/statuspage/notices"));
  check(!!np && np[2].announce === true, "a notice can also be announced");
  check(!$("spNoticeAnnounce").checked, "…and the tick is off again for the next notice");
  // the maintenance form
  w.annMaintFill(null, false); await sleep(20);
  check(!$("maintAnnBox").hidden && !$("maintAnnounce").checked && $("maintAnnMore").hidden, "maintenance: the tick shows, off, details folded");
  $("maintStarts").value = "2030-01-07T06:45"; $("maintEnds").value = "2030-01-07T09:45";
  $("maintAnnounce").checked = true; $("maintAnnText").value = "Power cut"; w.annMaintPreview();
  check(!$("maintAnnMore").hidden && /Power cut/.test($("maintAnnPreview").textContent) && /Planned maintenance/.test($("maintAnnPreview").textContent), "ticked: the preview shows what everyone sees");
  w.annMaintFill({ announce: 1, announce_text: "x" }, true);
  check($("maintAnnBox").hidden, "not offered for repeating maintenance");
  check(!errors.length, "no errors" + (errors.length ? ": " + errors.slice(0, 3).join(" | ") : ""));
  console.log(fail ? `\n${fail} FAILED` : "\nALL PASSED");
  process.exit(fail ? 1 : 0);
})();
