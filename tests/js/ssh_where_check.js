// S-58 (debate 2026-12-31 + owner): the SSH Keys page says where each key is (as devices last
// reported), keys deleted from Boltarr stay listed, the ✕ warning names the devices, and a device on a
// changing address warns before you plan keys for it.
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
const HOSTS = [{ id: 1, ip: "10.9.0.20", hostname: "pve-box", device_type: "server", classification: "static", online: 1, ports: [], aliases: [], dhcp_warnings: [], services: [] },
  { id: 2, ip: "10.9.0.60", hostname: "kids-tablet", device_type: "tablet", classification: "dynamic", no_dhcp_warn: 0, online: 1, ports: [], aliases: [], dhcp_warnings: [], services: [] }];
const KEYS = [{ id: 7, name: "laptop", public_key: "ssh-ed25519 AAAA laptop", fingerprint: "SHA256:aaa" },
              { id: 8, name: "phone", public_key: "ssh-ed25519 BBBB phone", fingerprint: "SHA256:bbb" }];
const dev = (ip, label, user, state, x = {}) => ({ ip, label, user, state, date: state === "planned" ? null : "2026-12-12 10:00:00", old: false,
  gone: false, changing: false, other_sender: false, count_off: false, waiting: false, ...x });
const OVER = { old_days: 90, found: [], keys: [
  { id: 7, name: "laptop", fp: "SHA256:aaa", same_as: [], devices: [
    dev("10.9.0.60", "kids-tablet", "pi", "planned", { changing: true }),
    dev("10.9.0.20", "pve-box", "root", "reported", { old: true }),
    dev("10.9.0.20", "pve-box", "admin", "hand"),
    dev("10.9.0.21", "nas-01", "root", "reported", { count_off: true }),
    dev("10.9.0.22", "media", "root", "reported"),
    dev("10.9.0.23", "printer-box", "root", "reported"),
    dev("10.9.0.77", "10.9.0.77", "root", "planned", { gone: true }) ] },
  { id: 8, name: "phone", fp: "SHA256:bbb", same_as: [], devices: [] }],
  deleted: [{ fp: "SHA256:ccc", name: "old laptop", devices: [dev("10.9.0.20", "pve-box", "root", "removing")] }] };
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
      if (u.endsWith("/api/ssh-overview")) return j(OVER);
      if (u.endsWith("/deploy-link")) return j({ command: "sudo sh -c 'demo'", preview: { install: [], remove_boltarr: [], remove_found: [] }, expires_in: 600, path: "/api/deploy-keys/x" });
      if (u.endsWith("/api/ssh-keys")) return j(KEYS);
      if (u.includes("/ssh-access") || u.includes("/ssh-status")) return j([]);
      if (/\/api\/hosts\/10\.9\.0\.60$/.test(u)) return j(HOSTS[1]);
      if (/\/api\/hosts\/10\.9\.0\.20$/.test(u)) return j(HOSTS[0]);
      return u.endsWith("/api/hosts") ? j(HOSTS)
        : u.includes("/api/settings") ? j({ llm: { configured: false } })
        : u.includes("/api/auth/status") ? j({ enabled: false })
        : u.includes("/api/version") ? j({ version: "x" })
        : u.includes("/api/graph") ? j({ nodes: [], edges: [] })
        : u.includes("/api/dhcp-warnings") ? j({ hosts: {}, pools: [] })
        : j(u.includes("config") ? {} : []); };
  } });
const sent = [];
const w = dom.window, d = w.document;
(async () => {
  await sleep(700);
  require("./told")(w, errors);
  let asked = null;
  w.eval("askConfirm = async (t, o) => { window.__asked = [t, o && o.text]; return true; }");
  w.eval("askConfirmTick = async (t, o) => { window.__asked = [t, o && o.text, o && o.tick]; return { ok: true, ticked: true }; }");
  w.setTab("sshkeys"); await w.loadSshKeys(); await sleep(60);
  const rows = [...d.querySelectorAll("#sshKeysList .ssh-key-row")];
  const lap = rows[0], lis = [...lap.querySelectorAll("ul.ssh-where-list > li")];
  check(/On 6 devices/.test(lap.querySelector(".ssh-where-head").textContent), "a real heading: 'On 6 devices' (by device, not device+user)");
  check(lis.length === 5, "the list folds after 5");
  const more = lap.querySelector(".ssh-where-more");
  check(more && more.textContent === "Show all 7" && more.getAttribute("aria-expanded") === "false", "'Show all 7' says how many and that it's folded");
  const txt = lap.textContent;
  check(/planned, command not run yet/.test(txt) && /address can change/.test(txt), "a planned key on a changing address says both, in words");
  check(/reported (12 Dec|Dec 12)/.test(txt) && /old report/.test(txt), "a report says its date, and when it's old");
  check(/added by hand, seen (12 Dec|Dec 12)/.test(txt), "a copy added by hand says so");
  check(/count didn't match/.test(txt), "a report whose count didn't match says so");
  const btn = lis[0].querySelector("button.ssh-where-dev");
  check(btn && btn.getAttribute("aria-label") === "Open kids-tablet's SSH tab (user pi)", "each device is a button that says where it goes, with the user");
  check(!/✓/.test(txt), "never a bare ✓");
  w.toggleSshWhere(7); await sleep(20);
  const lap2 = d.querySelector("#sshKeysList .ssh-key-row");
  check(lap2.querySelectorAll("ul.ssh-where-list > li").length === 7 && lap2.querySelector(".ssh-where-more").getAttribute("aria-expanded") === "true", "Show all unfolds the rest");
  check(/address no longer a device/.test(lap2.textContent) && !lap2.querySelector('li:last-child button.ssh-where-dev'), "a plan on an address that is no longer a device shows, not as a link");
  check(/Not on any device yet/.test(rows[1].textContent), "a key on no device says so");
  const del = d.querySelector(".ssh-deleted");
  check(del && /Deleted from Boltarr, still on devices/.test(del.textContent) && /old laptop/.test(del.textContent) && /removed on the next run/.test(del.textContent), "a key deleted from Boltarr stays listed where it still is");
  check(d.querySelector('[data-click="toggleSshKeyView"]').getAttribute("aria-label") === "Show key laptop", "the 👁 button says which key");
  // ✕ names the devices
  sent.length = 0; await w.deleteSshKey(7); await sleep(40);
  const [title, text] = w.__asked || [];
  check(title === "Remove laptop?" && /Still on pve-box \(root\), nas-01 \(root\), media \(root\) and 1 more/.test(text || "") && /doesn't take it off them/.test(text || ""), "✕ says where the key still is and that removing here doesn't take it off");
  const tick = (w.__asked || [])[2] || {};
  check(tick.checked === true && /Also remove the copies added by hand \(on pve-box \(admin\)\) the next time the command runs there/.test(tick.label || ""),
        "✕ offers to remove copies added by hand too, ticked");
  check(sent.some(s => s[0] === "DELETE" && s[1].endsWith("/api/ssh-keys/7?also_hand=true")), "ticked: the server is told to mark them");
  check(/only this key/.test(text || ""), "✕ says the next run takes only this key off");
  // "removed on the next run": a Copy command button right there
  await w.loadSshKeys(); await sleep(30);
  const cp = d.querySelector('.ssh-deleted [data-click="sshWhereCopy"]');
  check(cp && cp.getAttribute("aria-label") === "Copy the deploy command for pve-box (user root)", "a key waiting to be removed has Copy command on its row");
  check(d.querySelectorAll('#sshKeysList [data-click="sshWhereCopy"]').length === 1, "only rows waiting for removal have it");
  sent.length = 0; cp.click(); await sleep(80);
  check(sent.some(s => s[0] === "POST" && s[1].endsWith("/api/hosts/10.9.0.20/deploy-link") && s[2].user === "root"), "Copy command makes that device's command");
  // the device's SSH tab on a changing address
  await w.showHostDetail("10.9.0.60"); await sleep(60); await w.loadHostSshSection("10.9.0.60"); await sleep(40);
  const warn = d.querySelector("#dtab-ssh .ssh-changing");
  check(!!warn && /This device's address can change/.test(warn.textContent) && warn.querySelector("button.tip"), "a changing address warns in the SSH tab, with one ⓘ");
  const form = d.querySelector('#dtab-ssh [data-click="addHostSshAccess"]');
  check(warn && form && (warn.compareDocumentPosition(form) & w.Node.DOCUMENT_POSITION_FOLLOWING), "the warning comes before + Grant Access");
  check(!warn.querySelector("[role=status],[aria-live]"), "static text, not a live region");
  sent.length = 0; warn.querySelector("[data-dhcp-ignore]").click(); await sleep(80);
  check(sent.some(s => s[0] === "PUT" && s[1].endsWith("/api/hosts/10.9.0.60") && s[2].no_dhcp_warn === true), "'I've reserved it' turns the device's DHCP warnings off");
  check(!d.querySelector("#dtab-ssh .ssh-changing"), "…and the warning goes");
  await w.showHostDetail("10.9.0.20"); await sleep(60); await w.loadHostSshSection("10.9.0.20"); await sleep(40);
  check(!d.querySelector("#dtab-ssh .ssh-changing"), "a fixed address: no warning");
  // deleting a device that has keys says so
  w.__asked = null; await w.deleteHost("10.9.0.20"); await sleep(60);
  check(/It had the SSH keys laptop and old laptop/.test((w.__asked || [])[1] || "") && /keys stay on the machine/.test((w.__asked || [])[1] || ""), "deleting a device says which keys it had, and that they stay on it");
  check(!errors.length, "no errors" + (errors.length ? ": " + errors.slice(0, 3).join(" | ") : ""));
  console.log(fail ? `\n${fail} FAILED` : "\nALL PASSED");
  process.exit(fail ? 1 : 0);
})();
