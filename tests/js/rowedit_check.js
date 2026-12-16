// S-40 (Bundle 3): edit a whole Hosts row from the keyboard — F2, Tab through the visible fields
// (never waits for the server), ONE save for the row, one Undo, a bad MAC keeps the row open,
// Escape puts a field back / closes, Tab past the last field returns to the row (not the next device).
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
let HOSTS = [
  { id: 1, ip: "10.40.0.5", hostname: "demo-nas", mac: "", vendor: "", device_type: "server", os_guess: "", notes: "", online: 1, ports: [], aliases: [], dhcp_warnings: [] },
  { id: 2, ip: "10.40.0.6", hostname: "demo-cam", mac: "", vendor: "", device_type: "camera", os_guess: "", notes: "", online: 1, ports: [], aliases: [], dhcp_warnings: [] }];
const puts = []; let failNext = false;
const vc = new VirtualConsole();
vc.on("jsdomError", e => { if (!/navigation/.test(String(e.message))) errors.push(String(e.message || e)); });
const dom = new JSDOM(html, { runScripts: "dangerously", pretendToBeVisual: true, url: "http://x.test/#hosts", virtualConsole: vc,
  beforeParse(w) {
    w.TextDecoder = TextDecoder;
    w.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
    w.Element.prototype.scrollIntoView = () => {};
    const P = new Proxy(function () {}, { get: (t, k) => k === Symbol.iterator ? function* () {} : k === "length" ? 0
      : k === "then" || k === Symbol.toPrimitive ? undefined : P, apply: () => P });
    w.cytoscape = P;
    w.ResizeObserver = class { observe() {} disconnect() {} };
    const j = (v, status = 200) => new w.Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
    w.Response = Response;
    w.fetch = async (u, o = {}) => { u = String(u);
      if (o.method === "PUT" && u.includes("/api/hosts/")) {
        if (failNext) { failNext = false; return j({ detail: "Demo failure" }, 500); }
        const body = JSON.parse(o.body); puts.push(body);
        const h = HOSTS.find(x => u.endsWith(x.ip)); Object.assign(h, body);
        return j(h);
      }
      return u.endsWith("/api/hosts") ? j(HOSTS)
        : u.includes("/api/settings") ? j({ llm: { configured: false } })
        : u.includes("/api/auth/status") ? j({ enabled: false })
        : u.includes("/api/problems") ? j({ items: [], open: 0, alerts_broken: false, alerts: {}, live: {} })
        : u.includes("/api/graph") ? j({ nodes: [], edges: [] })
        : j(u.includes("config") ? {} : []); };
  } });
const w = dom.window, d = w.document;
const key = (el, k, opts = {}) => el.dispatchEvent(new w.KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...opts }));
const row = ip => [...d.querySelectorAll("#hostsTable tbody tr.host-row")].find(tr => JSON.parse(tr.dataset.args)[0] === ip);
const type = (el, v) => { el.value = v; el.dispatchEvent(new w.Event("input", { bubbles: true })); };
(async () => {
  await sleep(700);
  w.setTab("hosts"); await sleep(100);
  let tr = row("10.40.0.5"); tr.focus();
  key(tr, "F2"); await sleep(30);
  const boxes = [...tr.querySelectorAll("[data-row-key]")];
  check(boxes.map(b => b.dataset.rowKey).join(",") === "hostname,mac,vendor,device_type,static_override,os_guess,notes",
        "F2: name → MAC → maker → type → static/dynamic → OS → notes");
  check(d.activeElement === boxes[0] && /Name of 10\.40\.0\.5, field 1 of 7/.test(boxes[0].getAttribute("aria-label")), "starts on the name, labelled 'field 1 of 7'");
  type(boxes[0], "Demo NAS");
  check(boxes[0].closest("td").classList.contains("row-changed-cell"), "a changed field shows •");
  boxes[3].value = "router"; boxes[3].dispatchEvent(new w.Event("change", { bubbles: true })); await sleep(30);
  check(puts.length === 0 && tr.querySelector("[data-row-key]"), "changing the type dropdown doesn't save by itself");
  type(boxes[1], "aa:bb:cc:dd:ee:4z");
  key(boxes[1], "Enter"); await sleep(30);
  check(puts.length === 0 && boxes[1].getAttribute("aria-invalid") === "true" && d.activeElement === boxes[1], "a bad MAC: not saved, the row stays open on the MAC");
  type(boxes[1], "AA:BB:CC:DD:EE:40");
  key(boxes[6], "Tab"); await sleep(80);                 // past the last field
  check(puts.length === 1, "Tab past the last field saves the row ONCE");
  check(JSON.stringify(puts[0]) === JSON.stringify({ hostname: "Demo NAS", mac: "aa:bb:cc:dd:ee:40", device_type: "router" }), "…only the changed fields: " + JSON.stringify(puts[0]));
  check(!d.querySelector("#hostsTable [data-row-key]"), "…and the row closes");
  check((d.getElementById("_toast")?.textContent || "").includes("Saved 3 changes"), "one 'Saved 3 changes · Undo'");
  d.querySelector("#_toast .toast-action")?.click(); await sleep(80);
  check(puts.length === 2 && puts[1].device_type === "server" && puts[1].hostname === "" && puts[1].mac === "", "Undo puts the whole row back in one go: " + JSON.stringify(puts[1]));
  // Escape: puts the field back, then closes without saving
  tr = row("10.40.0.6"); tr.focus(); key(tr, "F2"); await sleep(30);
  let b = tr.querySelector('[data-row-key="vendor"]'); b.focus(); type(b, "Demo maker");
  key(b, "Escape"); await sleep(10);
  check(b.value === "" && !b.classList.contains("row-changed"), "Escape puts the field back");
  key(b, "Escape"); await sleep(30);
  check(!d.querySelector("#hostsTable [data-row-key]") && puts.length === 2, "Escape again closes the row without saving");
  // A failed save keeps what you typed
  tr = row("10.40.0.6"); tr.focus(); key(tr, "F2"); await sleep(30);
  b = tr.querySelector('[data-row-key="notes"]'); type(b, "rack 2"); failNext = true;
  key(b, "Enter"); await sleep(80);
  check(tr.querySelector('[data-row-key="notes"]')?.value === "rack 2" && d.activeElement === tr.querySelector('[data-row-key="notes"]'),
        "a failed save: the row stays open with what you typed, cursor on it");
  key(tr.querySelector('[data-row-key="notes"]'), "Enter"); await sleep(80);
  check(puts.length === 3 && puts[2].notes === "rack 2", "…and the next Enter saves it");
  check(!errors.length, `no script errors${errors.length ? ": " + errors.slice(0, 3).join(" | ") : ""}`);
  console.log(fail ? `\n${fail} FAILED` : "\nALL PASSED");
  process.exit(fail ? 1 : 0);
})();
