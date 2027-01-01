// S-35: the device's SSH tab shows whether Boltarr's keys are installed (as the deploy
// command last reported) and the other keys the device reported, with I know this one /
// Remove from device / Add to Boltarr / Assign here. Text from the device stays text.
const BOLTARR = require("path").resolve(__dirname, "../..");   // the repo root (tests/js/..)
const { JSDOM } = require("jsdom");
const fs = require("fs");
const html = fs.readFileSync(`${BOLTARR}/frontend/index.html`, "utf8");
const body = html.slice(html.indexOf("<body"), html.indexOf("<script src=\"/js/graph.js\""));
let fail = 0;
const check = (ok, msg) => { console.log(`${ok ? "ok  " : "FAIL"}  ${msg}`); if (!ok) fail++; };
const sleep = ms => new Promise(r => setTimeout(r, ms));

const IP = "10.35.1.10";
const found = (over) => ({ fp: "SHA256:abcdefghijkl", type: "ssh-ed25519", comment: "", has_options: false, cert_authority: false,
  first_seen: "2026-11-01 10:00:00", also_on: [], boltarr_key: null, granted_here: false, mark: null, ...over });
const STATUS = [
  { user: "root", state: "up_to_date", granted: 1, broken: [], done_at: "2026-11-28 14:02:00", sent_at: "2026-11-28 14:02:00",
    installed: 1, added: [], gone: [], add_only: false, removed: [{ name: "sold-laptop", fp: "SHA256:x", lines: 1 }], not_removed: [],
    unreadable: 1, more_found: 0, sender: null, found: [
      found({ fp: "SHA256:unknown0001", comment: '<img src=x onerror="window.__xss=1">', also_on: [{ ip: "10.35.1.11", label: "demo-pi.lan.example.com" }, { ip: "10.35.1.12", label: "demo-nas" }] }),
      found({ fp: "SHA256:theca0000001", comment: "the-ca", has_options: true, cert_authority: true }),
      found({ fp: "SHA256:spare0000001", comment: "spare-copy", boltarr_key: { id: 3, name: "Spare" } }),
      found({ fp: "SHA256:work00000001", comment: "k1", has_options: true, boltarr_key: { id: 1, name: "Work laptop" }, granted_here: true }),
      found({ fp: "SHA256:known0000001", comment: "my-desktop", mark: "known" }),
      found({ fp: "SHA256:oldphone0001", comment: "old-phone", mark: "remove" }),
    ] },
  { user: "pi", state: "out_of_date", granted: 1, broken: ["Broken key"], done_at: "2026-11-20 09:00:00", sent_at: "2026-11-20 09:00:00",
    installed: 2, added: ["Laptop"], gone: ["Phone"], add_only: true, removed: [], not_removed: [{ name: "x-key", fp: "SHA256:y", why: "it is still in the file" }],
    unreadable: 0, more_found: 0, sender: "10.35.9.9", found: [] },
  { user: "backup", state: "unconfirmed", granted: 0, broken: [], done_at: null, sent_at: "2026-11-28 15:00:00", installed: 0, added: [], gone: [],
    add_only: false, removed: [], not_removed: [], unreadable: 0, more_found: 0, sender: null, found: [] },
  { user: "git", state: "none", granted: 1, broken: [], done_at: null, sent_at: null, installed: 0, added: [], gone: [],
    add_only: false, removed: [], not_removed: [], unreadable: 0, more_found: 0, sender: null, found: [] },
];
const ACCESS = [{ id: 1, ssh_key_id: 1, username: "root", name: "Work laptop", fingerprint: "SHA256:work00000001" },
                { id: 2, ssh_key_id: 4, username: "pi", name: "Laptop", fingerprint: "SHA256:lap" },
                { id: 3, ssh_key_id: 1, username: "git", name: "Work laptop", fingerprint: "SHA256:work00000001" }];
let OVERVIEW = [{ fp: "SHA256:unknown0001", type: "ssh-ed25519", comment: "<b>bold</b>", cert_authority: false,
                  devices: [{ ip: IP, label: "demo-box", user: "root", mark: null }, { ip: "10.35.1.11", label: "demo-pi", user: "pi", mark: "remove" }] }];

(async () => {
  const dom = new JSDOM(body + "</body>", { runScripts: "outside-only", pretendToBeVisual: true, url: "http://x.test/" });
  const w = dom.window, d = w.document;
  if (d.readyState !== "complete") await new Promise(r => w.addEventListener("load", r));
  w.TextDecoder = TextDecoder; w.CSS = { escape: s => String(s) };
  w.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  w.HTMLElement.prototype.scrollIntoView = function () {};
  w.localStorage.setItem("boltarr.viewLevel", "advanced");
  w.alert = () => {}; w.confirm = () => true;
  const sent = [];
  w.fetch = async (u, o = {}) => {
    const m = o.method || "GET", path = u.replace(/^.*?(\/api)/, "$1").split("?")[0];
    if (m !== "GET") sent.push([m, decodeURIComponent(path), o.body ? JSON.parse(o.body) : null]);
    const j = r => new Response(JSON.stringify(r), { headers: { "content-type": "application/json" } });
    if (path.endsWith("/ssh-status")) return j(STATUS);
    if (path.endsWith("/ssh-access")) return j(ACCESS);
    if (path === "/api/ssh-keys") return j([{ id: 1, name: "Work laptop", public_key: "ssh-ed25519 AAAA", fingerprint: "x" }]);
    if (path === "/api/ssh-overview") return j({ keys: [], deleted: [], found: OVERVIEW });   // S-58: the found list comes with the overview
    if (path === "/api/hosts") return j([{ id: 1, ip: IP, hostname: "demo-box", ports: [] },
                                         { id: 2, ip: "10.35.1.11", hostname: "demo-pi.lan.example.com", display_name: "demo-pi", ports: [] }]);
    if (path === "/api/graph") return j({ nodes: [], edges: [] });
    if (path === "/api/settings") return j({ general: {}, llm: {}, statuspage: {}, notifications: {}, change_tracking: {}, liveness: {}, ip_history: {}, ai_history: {}, security: {}, change_alerts: {} });
    if (path === "/api/auth/status") return j({ enabled: false });
    if (path === "/api/ui/welcome") return j({ show: false });
    if (m !== "GET") return j({ ok: true });
    return j([]);
  };
  w.cytoscape = () => new Proxy({}, { get: () => () => ({}) });
  w.eval(fs.readFileSync(`${BOLTARR}/frontend/js/level.js`, "utf8"));
  w.eval(["markdown", "export", "chat", "peek", ...require("./appfiles"), "fitcols", "search"].map(f => fs.readFileSync(`${BOLTARR}/frontend/js/${f}.js`, "utf8")).join("\n;\n"));
  d.dispatchEvent(new w.Event("DOMContentLoaded"));
  await sleep(300);
  await w.loadHosts?.();
  d.body.insertAdjacentHTML("beforeend", '<div id="dtab-ssh"></div>');
  await w.loadHostSshSection(IP); await sleep(30);
  const $ = id => d.getElementById(id);
  const group = u => d.querySelector(`#dtab-ssh .ssh-user-group[data-user="${u}"]`);
  const txt = u => group(u)?.textContent.replace(/\s+/g, " ") || "";

  check(["backup", "git", "pi", "root"].every(u => group(u)), "a group per user, including one with no keys from Boltarr (backup)");
  check(/✓ Keys installed .*\(1 key\)/.test(txt("root")), "up to date: ✓ installed, date, number of keys");
  check(/⚠ Out of date: Laptop added since · Phone removed in Boltarr but still on the device/.test(txt("pi")), "out of date: which key was added and which removed");
  check(/Sent .* not confirmed\. Run the deploy command again/.test(txt("backup")), "sent but no report: not confirmed");
  check(/No install recorded yet/.test(txt("git")), "never run: no install recorded yet (neutral)");
  check(/No keys from Boltarr for backup/.test(txt("backup")), "a user with no keys says the next run removes the old ones");
  check(/✓ sold-laptop removed/.test(txt("root")) && /⚠ x-key is still on the device: it is still in the file/.test(txt("pi")), "removal results: removed / still there and why");
  check(/Broken key isn't a valid public key/.test(txt("pi")), "a saved key that isn't valid is named");
  check(/link to another file/.test(txt("pi")) && /came from 10\.35\.9\.9/.test(txt("pi")), "add-only device and a report from another address are explained");

  // found keys
  const r = group("root");
  const foundTip = r.querySelector(".ssh-found-head .tip")?.dataset.tipText || "";   // S-48: the background is behind the ⓘ
  check(/Also on this device, not from Boltarr: 3 keys/.test(txt("root")) && /doesn't check it/.test(foundTip) && /deploy command last ran/.test(foundTip),
    "found keys: how many, how old, and that the device said so (not checked)");
  check(!r.querySelector("img") && w.__xss === undefined && r.textContent.includes('<img src=x onerror="window.__xss=1">'), "a device's key name stays text");
  check(/Also on demo-pi, demo-nas/.test(txt("root")), "the same key on other devices is named");
  check(/Spare is on this device but not assigned to root here/.test(txt("root")) && r.querySelector('[data-click="assignFoundKey"]'), "a key that's in Boltarr: Assign here");
  check(/Work laptop is also here with extra settings; left as it is/.test(txt("root")), "Boltarr's own key with extra settings: left as it is");
  const caRow = [...r.querySelectorAll(".ssh-found-row")].find(x => /the-ca/.test(x.textContent));
  check(caRow && /certificate authority/.test(caRow.textContent) && !caRow.querySelector('[data-click="adoptFoundKey"]'), "a certificate authority is marked and can't be added");
  const known = r.querySelector("details.ssh-known");
  check(known && !known.open && /1 key you marked as known/.test(known.textContent) && /my-desktop/.test(known.textContent), "keys marked as known are folded away");
  const oldRow = [...r.querySelectorAll(".ssh-found-row")].find(x => /old-phone/.test(x.textContent));
  check(oldRow && /Removed on the next run/.test(oldRow.textContent) && oldRow.querySelector('[data-click="markFoundKey"]').textContent === "Undo", "a key marked for removal says so, with Undo");
  check(/1 line Boltarr couldn't read/.test(txt("root")), "lines the device couldn't send are counted");

  // actions
  const unk = [...r.querySelectorAll(".ssh-found-row")].find(x => /onerror/.test(x.textContent));
  sent.length = 0;
  [...unk.querySelectorAll("button")].find(b => b.textContent === "I know this one").click(); await sleep(30);
  check(sent.some(s => s[0] === "PUT" && s[1] === `/api/hosts/${IP}/ssh-found/root` && s[2].mark === "known" && s[2].fingerprint === "SHA256:unknown0001"), "I know this one is saved");
  sent.length = 0;
  [...group("root").querySelectorAll(".ssh-found-row")].find(x => /onerror/.test(x.textContent)).querySelector(".btn-danger").click(); await sleep(30);
  check(sent.some(s => s[0] === "PUT" && s[2].mark === "remove") && /next deploy run/.test($("_toast")?.textContent || ""), "Remove from device is saved, and says the next run does it");
  sent.length = 0;
  group("root").querySelector('[data-click="assignFoundKey"]').click(); await sleep(30);
  check(sent.some(s => s[0] === "POST" && s[1] === `/api/hosts/${IP}/ssh-access` && s[2].ssh_key_id === 3 && s[2].username === "root"), "Assign here gives that key to this user");
  // Add to Boltarr: behind a confirm that warns and names where it came from
  sent.length = 0;
  [...group("root").querySelectorAll(".ssh-found-row")].find(x => /onerror/.test(x.textContent)).querySelector('[data-click="adoptFoundKey"]').click(); await sleep(30);
  const ask = $("askModal");
  check(ask.classList.contains("open") && /Only add this if you know whose key it is/.test($("askText").textContent)
    && /SHA256:unknown0001/.test($("askText").textContent) && /Reported by: demo-box \(root\)/.test($("askText").textContent)
    && /isn't given to any device/.test($("askText").textContent), "Add to Boltarr asks first: whose key, fingerprint, which device, not assigned");
  check(!sent.length, "…nothing is added before you answer");
  $("askInput").value = "Dad's laptop"; $("askOk").click(); await sleep(40);
  check(sent.some(s => s[0] === "POST" && s[1] === "/api/ssh-keys/from-found" && s[2].name === "Dad's laptop" && s[2].fingerprint === "SHA256:unknown0001"), "…then adds it with your name");

  // SSH Keys page: the overview
  await w.loadSshKeys(); await sleep(20);
  const ov = $("sshFoundList");
  check(ov && !ov.hidden && /Keys found on devices, not in Boltarr/.test(ov.textContent) && /On 2 devices: demo-box \(root\), demo-pi \(pi\)/.test(ov.textContent.replace(/\s+/g, " "))
    && /removed on the next run/.test(ov.textContent), "SSH Keys page: each found key with the devices it's on");
  check(!ov.querySelector("b") && ov.textContent.includes("<b>bold</b>"), "…names stay text there too");
  OVERVIEW = []; await w.loadSshKeys(); await sleep(20);
  check(ov.hidden, "…and it's hidden when there's nothing to show");

  console.log(fail ? `\n${fail} FAILED` : "\nALL PASSED");
  process.exit(fail ? 1 : 0);
})();
