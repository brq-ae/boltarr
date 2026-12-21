// S-17: column widths (drag / double-click / keyboard / Columns ▾ → Column widths…), kept
// in Boltarr with the columns you hid, showed or pinned, so they follow you to every
// device. Sortable headers work from the keyboard, and the resize line never sorts.
const BOLTARR = require("path").resolve(__dirname, "../..");   // the repo root (tests/js/..)
const { JSDOM } = require("jsdom");
const fs = require("fs");
const html = fs.readFileSync(`${BOLTARR}/frontend/index.html`, "utf8");
const body = html.slice(html.indexOf("<body"), html.indexOf("<script src=\"/js/graph.js\""));
let fail = 0;
const check = (ok, msg) => { console.log(`${ok ? "ok  " : "FAIL"}  ${msg}`); if (!ok) fail++; };
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function page({ server = {}, local = {}, fine = true, width = 1400 }) {
  const dom = new JSDOM(body + "</body>", { runScripts: "outside-only", pretendToBeVisual: true, url: "http://x.test/" });
  const w = dom.window, d = w.document;
  if (d.readyState !== "complete") await new Promise(r => w.addEventListener("load", r));
  w.TextDecoder = TextDecoder; w.CSS = { escape: s => String(s) };
  w.matchMedia = q => ({ matches: /pointer: fine|hover: hover/.test(q) ? fine : false, addEventListener() {}, removeEventListener() {} });
  w.HTMLElement.prototype.scrollIntoView = function () {};
  w.ResizeObserver = class { observe() {} disconnect() {} };
  w.requestAnimationFrame = f => setTimeout(f, 0); w.cancelAnimationFrame = id => clearTimeout(id);
  w.localStorage.setItem("boltarr.viewLevel", "advanced");
  for (const [k, v] of Object.entries(local)) w.localStorage.setItem(k, JSON.stringify(v));
  ["hostsTable", "servicesTable", "subnetsTable"].forEach(id =>
    Object.defineProperty(d.getElementById(id).parentElement, "clientWidth", { get: () => width }));
  const sent = [];
  const store = JSON.parse(JSON.stringify(server));
  w.fetch = async (u, o = {}) => {
    const m = o.method || "GET", url = new URL(u, "http://x.test"), path = url.pathname;
    const j = r => new Response(JSON.stringify(r), { headers: { "content-type": "application/json" } });
    if (m !== "GET") sent.push([m, path + url.search, o.body ? JSON.parse(o.body) : null]);
    if (path === "/api/ui/layout" && m === "GET") return j(store);
    const lm = path.match(/^\/api\/ui\/layout\/(\w+)$/);
    if (lm && m === "PUT") {
      const b = JSON.parse(o.body);
      if (url.searchParams.get("if_empty") && store[lm[1]]) return j({ saved: false, layout: store[lm[1]] });
      store[lm[1]] = b; return j({ saved: true, layout: b });
    }
    if (path === "/api/hosts") return j([{ id: 1, ip: "10.17.0.1", hostname: "demo-a", mac: "02:00:00:00:00:01", ports: [], online: 1 }]);
    if (path === "/api/graph") return j({ nodes: [], edges: [] });
    if (path === "/api/settings") return j({ general: {}, llm: {}, statuspage: {}, notifications: {}, change_tracking: {}, liveness: {}, ip_history: {}, ai_history: {}, security: {}, change_alerts: {} });
    if (path === "/api/auth/status") return j({ enabled: false });
    if (path === "/api/ui/welcome") return j({ show: false });
    return j([]);
  };
  w.cytoscape = () => new Proxy({}, { get: () => () => ({}) });
  w.eval(fs.readFileSync(`${BOLTARR}/frontend/js/level.js`, "utf8"));
  w.eval(["markdown", "export", "chat", "peek", ...require("./appfiles"), "fitcols", "search"].map(f => fs.readFileSync(`${BOLTARR}/frontend/js/${f}.js`, "utf8")).join("\n;\n")
    + "\n;window.__sort = () => sortCol; window.__colStore = colStore;");   // (top-level let stays inside that eval)
  d.dispatchEvent(new w.Event("DOMContentLoaded"));
  await sleep(400);
  const $ = s => d.querySelector(s);
  const key = (el, k, extra = {}) => el.dispatchEvent(new w.KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...extra }));
  return { w, d, $, sent, store, key };
}

(async () => {
  // ── Boltarr's layout is used; widths are a scale of the normal width ─────────
  let p = await page({ server: { hosts: { widths: { mac: 1.5 }, hidden: ["os"], shown: [], pinned: [] } },
                       local: { "boltarr.hostsHiddenCols": ["notes"] } });
  const { $, d, w } = p;
  check($("#hostsTable th.col-mac").style.width === "225px", "MAC at 1.5× its normal 150px = 225px");
  check($("#hostsTable").classList.contains("hide-os") && !$("#hostsTable").classList.contains("hide-notes"),
    "Boltarr's choices win over this browser's old copy (no silent merge)");
  check(w.localStorage.getItem("boltarr.hostsColWidths") === '{"mac":1.5}' && w.localStorage.getItem("boltarr.hostsHiddenCols") === '["os"]',
    "…and this browser keeps a copy, to draw tables before Boltarr answers");
  check(!p.sent.some(s => s[1].includes("if_empty")), "nothing copied up when Boltarr already has a layout");

  // lines: one after every column you can size; the last column you see fills the rest
  const h = $("#hostsTable th.col-mac > .col-resize");
  check(h && !h.hidden && h.getAttribute("role") === "separator" && h.tabIndex === 0 && h.hasAttribute("data-stop")
    && /Width of MAC/.test(h.getAttribute("aria-label")) && h.getAttribute("aria-valuetext") === "MAC 150%",
    "a line after MAC: a keyboard separator that never sorts, read out as 'MAC 150%'");
  const hh = $("#hostsTable th.col-host > .col-resize");
  check(hh && !hh.hidden, "Hostname has a line and a width like any other column (no 'auto' column in the middle)");
  check(!$("#hostsTable th.td-check > .col-resize") && $("#hostsTable th.col-notes").style.width === ""
    && $("#hostsTable th.col-notes > .col-resize").hidden, "the last column (Notes) fills the rest: no width, no line");

  // keyboard: a line changes only the column on its left; the ones after it slide along
  w.__colStore.setWidths("hostsTable", {}); w.fitColumns("hostsTable");
  const px = sel => parseInt($(sel).style.width);
  p.sent.length = 0;
  p.key(hh, "ArrowLeft"); p.key(hh, "ArrowLeft");
  check(Math.abs(px("#hostsTable th.col-host") - 108) <= 1 && px("#hostsTable th.col-mac") === 150 && px("#hostsTable th.td-ip") === 180,
    "← ← narrows Hostname by 32px; MAC and IP keep their widths (MAC just moves left)");
  await sleep(700);
  const puts = p.sent.filter(s => s[0] === "PUT" && s[1] === "/api/ui/layout/hosts");
  check(puts.length === 1 && Math.abs(puts[0][2].widths.host - 0.775) < 0.01 && Object.keys(puts[0][2].widths).length === 1, "one save after you finish");
  p.key(hh, "Home");
  check(px("#hostsTable th.col-host") === 140, "Home: back to its normal width");
  for (const k of ["td-ip", "col-host", "col-mac"]) { const x = $(`#hostsTable th.${k} > .col-resize`); for (let i = 0; i < 10; i++) p.key(x, "ArrowLeft"); }
  check(px("#hostsTable th.td-ip") === 90 && px("#hostsTable th.col-host") === 70 && px("#hostsTable th.col-mac") === 75,
    "squeeze: every column down to half its normal width, packed to the left");
  w.__colStore.setWidths("hostsTable", {}); w.fitColumns("hostsTable");

  // the line never sorts; the header label is a button that does
  const sortBefore = w.__sort();
  h.click(); await sleep(20);
  check(w.__sort() === sortBefore, "clicking the resize line doesn't sort");
  const vb = $("#hostsTable th.col-vendor > .th-sort");
  check(vb && vb.tagName === "BUTTON" && vb.textContent.trim() === "Vendor", "a sortable header's label is a button (the keyboard can reach it)");
  vb.click(); await sleep(20);
  check(w.__sort() === "vendor" && $("#hostsTable th.col-vendor").getAttribute("aria-sort") === "ascending"
    && !$("#hostsTable th.td-ip").hasAttribute("aria-sort"), "…pressing it sorts, and screen readers hear 'ascending'");

  // Columns ▾: one row per column: show · pin · width
  const menu = $("#colMenu");
  const rows = [...menu.querySelectorAll(":scope > .cm-row")].map(r => r.dataset.col);
  check(rows.join(",") === "ip,host,netname,mac,vendor,type,os,ports,seen,notes", `one row per column, in table order (${rows})`);
  const row = k => menu.querySelector(`.cm-row[data-col="${k}"]`);
  check(!row("ip").querySelector("input") && row("ip").querySelector(".cw-ctl") && row("host").querySelector("input") && row("host").querySelector(".cw-ctl")
    && !row("host").classList.contains("is-filler"), "IP: width only (always shown); Hostname: show and width like the rest");
  check(row("notes").classList.contains("is-filler") && /fills the rest/.test(row("notes").textContent), "the last column's row says it fills the rest");
  check(row("mac").querySelector("label > input") && !row("mac").querySelector("label button") && row("mac").querySelector(":scope > .col-pin")
    && row("mac").querySelector(".col-pin").getAttribute("aria-label") === "Pin MAC", "pin and width buttons sit beside the checkbox's label, not inside it; the pin says which column");
  const foot = menu.querySelector(":scope > .col-menu-foot");
  check(foot === menu.lastElementChild && menu.querySelector(":scope > .cm-head") === menu.firstElementChild && /Column choices apply on all your devices/.test(foot.textContent),
    "a header row (Column · Pin · Width) first, Reset widths and 'apply on all your devices' last");
  w.syncLevelColMenu("hostsTable");
  check(menu.lastElementChild === foot && menu.firstElementChild.classList.contains("cm-head") && menu.children[1] === row("ip"), "…and they stay in place when the menu is re-sorted");
  const plus = row("mac").querySelector("[data-cw='+']");
  plus.click(); plus.click();
  check(row("mac").querySelector(".cw-val").textContent === "120%" && $("#hostsTable th.col-mac").style.width === "180px"
    && menu.querySelector(".cm-status").textContent === "MAC 120%", "Wider (+) without dragging, and one spoken line says 'MAC 120%'");
  foot.querySelector(".cw-reset").click();
  check(row("mac").querySelector(".cw-val").textContent === "100%" && $("#hostsTable th.col-mac").style.width === "150px", "Reset widths");
  const minus = row("mac").querySelector("[data-cw='-']");
  minus.focus(); for (let i = 0; i < 8; i++) minus.click();
  check(minus.getAttribute("aria-disabled") === "true" && !minus.disabled && d.activeElement === minus && row("mac").querySelector(".cw-val").textContent === "50%",
    "at the smallest width − says so but keeps the focus (no lost keyboard place)");
  foot.querySelector(".cw-reset").click();

  // pins: with a mouse a sized column counts as pinned; explicit pins save to Boltarr
  plus.click();
  const macPin = row("mac").querySelector(".col-pin");
  check(macPin.classList.contains("on") && /set its width/.test(macPin.title), "with a mouse, a column you sized shows as pinned (and says why)");
  p.sent.length = 0; row("notes").querySelector(".col-pin").click(); await sleep(700);
  check(p.sent.some(s => s[1] === "/api/ui/layout/hosts" && s[2].pinned.includes("notes")), "a 📌 pin is saved in Boltarr too");

  // the drop-down: says it's open, focus moves in, Escape closes and gives focus back
  const btn = $("#colMenuBtn");
  check(btn.getAttribute("aria-controls") === "colMenu" && btn.getAttribute("aria-expanded") === "false", "the Columns ▾ button says what it opens, and that it's closed");
  btn.click(); await sleep(30);
  check(menu.classList.contains("open") && btn.getAttribute("aria-expanded") === "true" && menu.contains(d.activeElement), "opening it moves the focus into it");
  d.activeElement.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); await sleep(30);
  check(!menu.classList.contains("open") && btn.getAttribute("aria-expanded") === "false" && d.activeElement === btn, "Escape closes it and the focus goes back to the button");
  btn.click(); await sleep(30);
  const outside = $("#hostsSearch") || d.querySelector("input:not(#colMenu input)");
  menu.querySelector(".cm-row input").dispatchEvent(new w.FocusEvent("focusout", { bubbles: true, relatedTarget: outside }));
  check(!menu.classList.contains("open"), "tabbing out of it closes it");

  // narrow window: MAC (sized) stays with a mouse
  const narrow = await page({ server: { hosts: { widths: { mac: 1.2 }, hidden: [], shown: [], pinned: [] } }, width: 700 });
  check(!narrow.$("#hostsTable").classList.contains("auto-mac"), "narrow window with a mouse: the column you sized doesn't auto-hide");
  // phone: no fine pointer → sized isn't pinned, so no sideways scroll comes back
  const phone = await page({ server: { hosts: { widths: { mac: 1.2 }, hidden: [], shown: [], pinned: [] } }, width: 700, fine: false });
  check(phone.$("#hostsTable").classList.contains("auto-mac"), "on a phone a sized column can still hide (only 📌 keeps it)");
  check(phone.$("#hostsTable th.col-mac").style.width === "180px", "…and when it shows, it has your width");

  // ── First time on this version: this browser's choices are copied up once ────
  const first = await page({ server: {}, local: { "boltarr.svcHiddenCols": ["url"], "boltarr.hostsPinnedCols": ["vendor"] } });
  const ups = first.sent.filter(s => s[1].includes("if_empty=true"));
  check(ups.some(s => s[1].startsWith("/api/ui/layout/services") && s[2].hidden[0] === "url")
    && ups.some(s => s[1].startsWith("/api/ui/layout/hosts") && s[2].pinned[0] === "vendor")
    && !ups.some(s => s[1].startsWith("/api/ui/layout/subnets")), "your current choices are copied into Boltarr once (only tables with any)");
  check(/follow you on every device/.test(first.$("#_toast")?.textContent || ""), "…and Boltarr says so");
  const fresh = await page({ server: {} });
  check(!fresh.sent.length && !fresh.$("#_toast")?.classList.contains("toast-show"), "nothing to copy: nothing sent, no message");

  // ── Subnets joins the fitting, with its own Columns ▾ (widths) ───────────────
  const s = p.$("#subnetsTable");
  check(s.classList.contains("fit-cols"), "Subnets fits its columns like Hosts and Services");
  const line = k => s.querySelector(`th.col-sub-${k} > .col-resize`);
  check(["name", "cidr", "pool", "hosts"].every(k => line(k) && !line(k).hidden) && line("scan").hidden && line("act").hidden,
    "…a line after each column you can size; Last scan fills the rest (Map and Scan have fixed widths)");
  check(p.$("#subColMenu .cm-row[data-col='pool'] .cw-ctl") && !p.$("#subColMenu .cm-row input"), "…and its own Columns ▾ with widths (nothing to hide there)");
  const sub = await page({ width: 360 });
  check(["auto-pool", "auto-scan", "auto-cidr"].every(c => sub.$("#subnetsTable").classList.contains(c)) && parseInt(sub.$("#subnetsTable").style.minWidth) <= 360,
    "on a 360px phone Subnets hides columns until it fits (no sideways scroll)");

  console.log(fail ? `\n${fail} FAILED` : "\nALL PASSED");
  process.exit(fail ? 1 : 0);
})();
