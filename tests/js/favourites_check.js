// S-45: favourite devices on Home — where the block sits (right column, under the number boxes and
// above Least reliable; first on the right at Basic), one fact per tile, online first, the first 8 then
// "Show all N", the empty state, keyboard place kept across a refresh, and the ☆ Favourite button.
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
const now = Date.now(), iso = m => new Date(now - m * 60000).toISOString();
const sql = m => new Date(now - m * 60000).toISOString().slice(0, 19).replace("T", " ");

const OV = () => ({
  now: iso(0), headline: "down",
  counts: { devices: 25, home: 23, services: 12, up: 11, networks: 2 },
  attention: [{ kind: "service", id: 7, name: "Demo Plex", ip: "10.9.0.20", since: iso(12) }], attention_total: 1,
  quiet: [{ kind: "device", ip: "10.9.0.40", name: "Demo printer", days: 40, last_seen: sql(40 * 1440) }], quiet_total: 1, stale_days: 30,
  new: [{ ip: "10.9.0.87", name: "", vendor: "DemoMaker", first_seen: sql(60), private_mac: true }], new_total: 1,
  changes: [{ type: "host_outage", ip: "10.9.0.10", device: "Demo NAS", seconds: 240, ts: sql(30), old_value: sql(34) }], changes_total: 4,
  uptime: [{ id: 9, name: "Demo Immich", pct: 98.7 }], next_scans: [{ name: "Nightly", network: "Demo home", at: iso(-120) }],
  maintenance: [], internet: { enabled: false, state: "off" }, login_on: true, untyped: 3, untyped_fixed: 1,
  setup: { networks: 1, devices: 25, scan: null, watching: 12, alerts: true, internet: false },
});
const FAVS = [
  { ip: "10.9.0.10", name: "Demo NAS", state: "up", since: iso(12 * 1440), capped: false },
  { ip: "10.9.0.2", name: "Demo switch", state: "up", since: iso(45 * 1440), capped: true },
  { ip: "10.9.0.30", name: "Demo new", state: "unknown", since: null, capped: false },
  { ip: "10.9.0.31", name: "Demo phone", state: "away", since: sql(180), capped: false },
  { ip: "10.9.0.32", name: "Demo printer", state: "down", since: sql(25), capped: false },
  { ip: "10.9.0.33", name: "Demo UPS", state: "maint", since: null, capped: false },
];
let ov = { ...OV(), favourites: FAVS }, gotScript = 0, puts = [];

function load(hash, store = {}) {
  const vc = new VirtualConsole();
  vc.on("jsdomError", e => errors.push(String(e.message || e)));
  const dom = new JSDOM(html, { runScripts: "dangerously", pretendToBeVisual: true, url: "http://x.test/" + hash, virtualConsole: vc,
    beforeParse(w) {
      for (const [k, v] of Object.entries(store)) w.localStorage.setItem(k, v);
      w.TextDecoder = TextDecoder;
      w.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
      w.Element.prototype.scrollIntoView = () => {};
      w.ResizeObserver = class { observe() {} disconnect() {} };
      // no window.cytoscape: the map library must not be needed for Home
      const origAppend = w.HTMLHeadElement.prototype.appendChild;
      w.HTMLHeadElement.prototype.appendChild = function (n) {
        if (n.tagName === "SCRIPT" && /cytoscape/.test(n.src)) {
          gotScript++;
          const P = new Proxy(function () {}, { get: (t, k) => k === Symbol.iterator ? function* () {} : k === "length" ? 0
            : k === "then" || k === Symbol.toPrimitive ? undefined : P, apply: () => P });
          setTimeout(() => { w.cytoscape = P; n.onload && n.onload(); }, 10);
          return n;
        }
        return origAppend.call(this, n);
      };
      w.Response = Response;
      const j = v => new Response(JSON.stringify(v), { headers: { "content-type": "application/json", etag: '"demo"' } });
      w.fetch = async (u, o = {}) => { u = String(u);
        if (o.method === "PUT") { puts.push({ u, body: JSON.parse(o.body) }); return j({ ok: true }); }
        const hm = u.match(/\/api\/hosts\/(10\.9\.0\.\d+)$/);
        if (hm) return j({ id: 1, ip: hm[1], hostname: "Demo NAS", device_type: "nas", online: 1, favourite: 0, ports: [], alias_ports: [],
          aliases: [], alias_info: [], services: [], analyses: [], other_macs: [], runs_here: [], runs_on: null, can_run_on: false });
        if (/\/uptime/.test(u)) return j({ host_id: 1, uptime: {}, outages: [] });
        return u.includes("/api/overview") ? j(ov)
          : u.includes("/api/settings") ? j({ llm: { configured: false } })
          : u.includes("/api/auth/status") ? j({ enabled: false })
          : u.includes("/api/version") ? j({ version: "x" })
          : u.includes("/api/problems/summary") ? j({ open: 0, alerts: {} })
          : u.includes("/api/problems") ? j({ items: [], open: 0, live: {} })
          : u.includes("/api/graph") ? j({ nodes: [], edges: [] })
          : j(u.includes("config") ? {} : []); };
    } });
  return dom;
}

(async () => {
  let dom = load("", { "boltarr.viewLevel": "intermediate" }), w = dom.window, d = w.document;
  await sleep(700);
  const block = () => d.querySelector('section[aria-labelledby="hb-fav"]');
  const right = () => d.querySelectorAll("#homePage .home-col")[1];
  // S-50: each card sits in its own .home-card box (data-card = its id) so it can be arranged
  const order = () => [...right().children].map(x => { const c = x.firstElementChild; return c?.getAttribute("aria-labelledby") || c?.className || x.className; });
  check(block() && block().closest(".home-col") === right(), "favourites sit in Home's right column");
  const o = order();
  check(o.indexOf("home-tiles") === 0 && o.indexOf("hb-fav") === 1 && o.indexOf("hb-up") === 2, "…under the number boxes, above Least reliable: " + o.join(" > "));
  const tiles = [...block().querySelectorAll("ul.fav-tiles > li > button.fav-tile")];
  check(tiles.length === 6, "one real button per favourite, in a list");
  const txt = tiles.map(t => t.textContent.replace(/\s+/g, " ").trim());
  check(/Demo NAS, Online · up 12 days/.test(txt[0]) && /Demo switch, Online · up 30\+ days/.test(txt[1]), "online first: " + txt.slice(0, 2).join(" | "));
  check(/Not checked yet/.test(txt[2]) && /Away for 3 h/.test(txt[3]) && /Offline for 25 min/.test(txt[4]) && /In maintenance/.test(txt[5]),
    "facts: not checked / away / offline / maintenance (server order kept)");
  check(tiles[4].querySelector(".home-sh.down") && tiles[3].querySelector(".home-sh.gone") && tiles[0].querySelector(".home-sh.fav-up"),
    "each state has its own shape, not colour alone");
  check(!block().querySelector(".fav-ip"), "no addresses below Advanced");
  check(/^★ Favourites$/.test(block().querySelector("h2").textContent) && block().querySelector("h2 span[aria-hidden]"), "heading, its star hidden from screen readers");

  // keyboard place across a refresh: same device in Needs attention and as a tile
  ov = { ...ov, attention: [{ kind: "device", ip: "10.9.0.32", name: "Demo printer", days: 0, last_seen: sql(25), type: "printer" }], attention_total: 1 };
  await w.loadHome(); await sleep(10);
  let t = [...d.querySelectorAll(".fav-tile")].find(x => /Demo printer/.test(x.textContent)); t.focus();
  w.renderHome(); await sleep(10);
  check(d.activeElement.classList.contains("fav-tile") && /Demo printer/.test(d.activeElement.textContent), "a refresh keeps focus on the tile, not the Needs attention row");

  // tap → the device panel
  t = [...d.querySelectorAll(".fav-tile")][0];
  t.dispatchEvent(new w.MouseEvent("click", { bubbles: true })); await sleep(80);
  check(d.getElementById("hostDetail").dataset.ip === "10.9.0.10", "tapping a tile opens the device");
  const star = d.getElementById("favStar");
  check(star && star.getAttribute("aria-pressed") === "false" && /☆\s*Favourite/.test(star.textContent), "the panel has ☆ Favourite (not pressed)");
  star.dispatchEvent(new w.MouseEvent("click", { bubbles: true })); await sleep(60);
  check(puts.some(p => /10\.9\.0\.10$/.test(p.u) && p.body.favourite === true), "…a tap saves it");
  check(star.getAttribute("aria-pressed") === "true" && /★\s*Favourite/.test(star.textContent), "…and shows ★ Favourite (the word stays)");
  check(/added to your favourites/.test(d.getElementById("_toast")?.textContent || ""), "…with a short message");

  // Advanced: addresses; Basic: first in the right column
  w.setViewLevel("advanced"); await sleep(20);
  check(block().querySelectorAll(".fav-ip").length === 6, "Advanced: each tile shows its address");
  w.setViewLevel("basic"); await sleep(20);
  check(right().firstElementChild?.dataset.card === "fav", "Basic: favourites are first in the right column");

  // more than 8
  ov = { ...ov, favourites: Array.from({ length: 11 }, (_, i) => ({ ip: `10.9.0.${100 + i}`, name: `Demo ${String(i).padStart(2, "0")}`, state: "up", since: iso(60), capped: false })) };
  await w.loadHome(); await sleep(10);
  check(block().querySelectorAll(".fav-tile").length === 8, "11 favourites: the first 8 show");
  const all = block().querySelector('[data-click="homeFavAll"]');
  check(all && all.textContent === "Show all 11", "…with 'Show all 11'");
  all.dispatchEvent(new w.MouseEvent("click", { bubbles: true })); await sleep(10);
  check(block().querySelectorAll(".fav-tile").length === 11 && block().querySelector('[data-click="homeFavAll"]').textContent === "Show fewer", "…which shows them all");

  // none yet
  ov = { ...ov, favourites: [] }; await w.loadHome(); await sleep(10);
  check(/No favourites yet\. Open a device and tap Favourite \(☆\)/.test(block().textContent), "empty: says how to add one");

  check(errors.length === 0, "no script errors" + (errors.length ? ": " + errors.join(" | ") : ""));
  console.log(fail ? `${fail} FAILED` : "all passed");
  process.exit(fail ? 1 : 0);
})();
