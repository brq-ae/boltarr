// S-53 (debate 2026-12-29 + owner): tidying old addresses — the one-time note on Hosts, the review window
// (plain rows ticked, rows holding your things not), Fold/Remove on a moved row, dated Undo on the device.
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
const FOLDS = { asked: false, mode: "fold", snoozed_until: null, candidates: [
  { ip: "10.9.0.50", into: "10.9.0.60", into_name: "kids-tablet", yours: [], auto_ok: true },
  { ip: "10.9.0.51", into: "10.9.0.61", into_name: "dads-phone", yours: ["notes"], auto_ok: false }] };
const MOVED = { id: 50, ip: "10.9.0.50", hostname: "kids-tablet", moved_to: "10.9.0.60", fold_info: { into: "10.9.0.60", into_name: "kids-tablet", yours: [] }, ports: [], aliases: [], services: [], dhcp_warnings: [], other_macs: [], folds: [] };
const CUR = { id: 60, ip: "10.9.0.60", hostname: "kids-tablet", ports: [], aliases: [], services: [], dhcp_warnings: [], other_macs: [], also_seen_at: [],
  folds: [{ id: 7, old_ip: "10.9.0.49", folded_at: "2026-12-04 10:00:00", undo_until: "2027-03-04 10:00:00", can_undo: true, mode: "fold" },
          { id: 6, old_ip: "10.9.0.48", folded_at: "2026-11-01 10:00:00", undo_until: "2027-01-30 10:00:00", can_undo: false, undone_at: "2026-12-01", mode: "fold", former: { name: "old-phone", notes: "spare in drawer" } }] };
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
      if (u.endsWith("/api/folds") && (!o || !o.method || o.method === "GET")) return j(FOLDS);
      if (u.endsWith("/api/folds") && o.method === "POST") return j({ done: JSON.parse(o.body).ips, skipped: [] });
      if (/\/api\/hosts\/10\.9\.0\.50$/.test(u)) return j(MOVED);
      if (/\/api\/hosts\/10\.9\.0\.60$/.test(u)) return j(CUR);
      if (/\/api\/hosts\/10\.9\.0\.50\/fold$/.test(u)) return j({ ok: true, into: "10.9.0.60" });
      if (/\/api\/folds\/7\/undo$/.test(u)) return j({ restored: true });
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
  w.setTab("hosts"); await sleep(200);
  check(!d.getElementById("hostsKbHint").hidden, "the keyboard hint is there before any click (the table never jumps under the mouse)");
  const note = d.getElementById("foldNote");
  check(!note.hidden && /2 old addresses/.test(note.textContent), "Hosts asks once: '2 old addresses belong to devices that moved'");
  w.openFoldModal(); await sleep(50);
  const boxes = [...d.querySelectorAll("#foldRows input[type=checkbox]")];
  check(boxes.length === 2 && boxes[0].checked && !boxes[1].checked, "plain rows ticked, a row holding your notes isn't");
  check(/holds notes/.test(d.getElementById("foldRows").textContent), "it says what a row holds");
  check(d.querySelector('input[name="foldMode"][value="remove"]') && /Start fresh/.test(d.getElementById("foldModal").textContent), "the Start fresh choice is offered");
  d.querySelector('input[name="foldMode"][value="remove"]').checked = true;
  sent.length = 0; await w.foldGo(); await sleep(80);
  const post = sent.find(s => s[0] === "POST" && s[1].endsWith("/api/folds"));
  check(!!post && JSON.stringify(post[2].ips) === '["10.9.0.50"]' && post[2].mode === "remove", "only the ticked rows go, with the chosen mode");
  // a moved row's panel
  await w.showHostDetail("10.9.0.50"); await sleep(60);
  const acts = [...d.querySelectorAll('#hostDetail [data-click="foldThis"]')].map(b => b.textContent.trim());
  check(acts.length === 2 && /Fold into kids-tablet/.test(acts[0]) && /Remove/.test(acts[1]), "a moved row offers Fold into <device> and Remove");
  sent.length = 0; await w.foldThis("10.9.0.50", "fold"); await sleep(80);
  check(sent.some(s => s[0] === "POST" && s[1].endsWith("/api/hosts/10.9.0.50/fold") && s[2].mode === "fold"), "Fold asks, then folds");
  // the current device's panel
  await w.showHostDetail("10.9.0.60"); await sleep(60);
  const t = d.getElementById("hostDetail").textContent;
  check(/Old addresses tidied into this device/.test(t) && /10\.9\.0\.49/.test(t), "the device lists what was tidied into it");
  const pill = d.querySelector(".undo-pill");
  check(!!pill && pill.querySelector(".undo-btn") && pill.querySelector("button.tip"), "[ Undo │ ⓘ ] is one pill with two real buttons");
  check(/You can undo until/.test(pill.querySelector("button.tip").dataset.tipText), "the ⓘ says until when");
  check(/Undo ends in|Undo ends today/.test(t) === false, "no countdown while the deadline is far away");
  check(!!d.querySelector('[data-click="foldUndo"][aria-label="Undo tidying 10.9.0.49"]'), "Undo says which address");
  check(/Former device at/.test(t) && /spare in drawer/.test(t), "an undone fold whose address is taken stays readable");
  sent.length = 0; await w.foldUndo(7, "10.9.0.60"); await sleep(80);
  check(sent.some(s => s[0] === "POST" && s[1].endsWith("/api/folds/7/undo")), "Undo calls the server");
  // L jumps to the list (not while typing; follows the one-key setting)
  w.hideHostDetail?.(); w.setTab("hosts"); await sleep(80);
  d.getElementById("tableFilter").focus();
  d.getElementById("tableFilter").dispatchEvent(new w.KeyboardEvent("keydown", { key: "l", bubbles: true }));
  check(d.activeElement === d.getElementById("tableFilter"), "typing an L in the filter box stays typing");
  d.body.focus(); d.activeElement?.blur?.();
  d.dispatchEvent(new w.KeyboardEvent("keydown", { key: "l", bubbles: true }));
  check(d.activeElement?.classList?.contains("host-row"), "L jumps to the list");
  check(/Press L to jump to the list/.test(d.getElementById("hostsKbHint").textContent), "the hint line says so");
  w.localStorage.setItem("boltarr.slashSearch", "off"); d.activeElement.blur();
  d.dispatchEvent(new w.KeyboardEvent("keydown", { key: "l", bubbles: true }));
  check(!d.activeElement?.classList?.contains("host-row"), "one-key shortcuts off: L does nothing");
  w.localStorage.removeItem("boltarr.slashSearch");
  check(!errors.length, "no errors" + (errors.length ? ": " + errors.slice(0, 3).join(" | ") : ""));
  console.log(fail ? `\n${fail} FAILED` : "\nALL PASSED");
  process.exit(fail ? 1 : 0);
})();
