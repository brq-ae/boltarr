// Boltarr — Home (S-01, debate + owner decisions 2026-12-19). The answer first, then what needs you.
// One read-only request (/api/overview), refreshed once a minute only while Home is on screen
// (304 when nothing changed). Fixed block order that never jumps; ≤ 5 rows per list + "See all".
// Only one action on Home rows: "Name it" on a new device. Everything else opens the real page.
// Basic: the answer, needs attention, new devices, the map link. Intermediate/Advanced add number
// boxes, recent changes, least reliable services, coming up. Advanced also shows addresses.

let _home = null, _homeTag = null, _homeLoading = false;
const _HOME_NOTE = "boltarr.homeNoteSeen", _SETUP_SKIP = "boltarr.setupSkips", _TIP_NOTE = "boltarr.tipNoteSeen", _RENAME_NOTE = "boltarr.levelRenameSeen";

function _homeLvl() { const l = viewLevel(); return l === "basic" ? 0 : l === "intermediate" ? 1 : 2; }
function _homeIp(ip) { return ip && _homeLvl() === 2 ? ` <span class="mono home-ip">${escHtml(ip)}</span>` : ""; }
function _homeSince(ts) {         // whole minutes: "12m", "14h 13m" (seconds are noise on Home)
  const d = _toDate(ts); return d ? fmtDur(Math.max(60, Math.round((Date.now() - d.getTime()) / 60000) * 60)) : "";
}
function _homeGet(key) { try { return localStorage.getItem(key); } catch (_) { return null; } }
function _homeSet(key, v) { try { localStorage.setItem(key, v); } catch (_) {} }
// Login off: the first "Needs attention" row (after a new install's checklist), hidden 30 days by "Not now"
function _loginRow(d) {
  if (d.login_on) return false;
  const until = +(_homeGet("boltarrNoPwSnooze") || 0);
  return !(Date.now() < until);
}
function _skips() { try { return JSON.parse(_homeGet(_SETUP_SKIP) || "[]"); } catch (_) { return []; } }

async function loadHome(quiet = false) {
  if (_homeLoading) return;
  _homeLoading = true;
  try {
    const r = await fetch("/api/overview", { headers: _homeTag ? { "If-None-Match": _homeTag } : {} });
    if (r.status === 304 && _home) return;
    if (!r.ok) throw new Error(apiErrorText(await r.text()));
    _homeTag = r.headers.get("etag");
    _home = await r.json();
    renderHome();
  } catch (e) {
    if (!quiet || !_home) document.getElementById("homePage").innerHTML =
      `<p class="home-error">Couldn't load Home: ${escHtml(e.message)}. <button class="btn" data-click="loadHome">Try again</button></p>`;
  } finally { _homeLoading = false; }
}
// The existing once-a-minute tick (scans.js) calls this; it only does something while Home is on screen
function homeTick() {
  if (_arr) return;                                  // S-50: nothing moves under you while arranging
  if (!document.hidden && document.getElementById("panel-home")?.classList.contains("active")) loadHome(true);
}

// ── The answer ────────────────────────────────────────────────────────────────
function _homeAnswer(d) {
  const c = d.counts, net = d.internet || {};
  const homeLine = `${c.home} of ${c.devices} devices home${c.services ? ` · ${c.up} of ${c.services} services up` : ""}`;
  if (d.headline === "internet") {
    const t = _toDate(net.since);
    return { cls: "net", mark: "!", title: `Your internet is down${t ? ` since ${fmtLocal(net.since)} (${_homeSince(net.since)})` : ""}`,
             sub: `Your devices at home are fine (${homeLine}). Phone alerts may wait until it's back.`, go: "internet" };
  }
  if (d.headline === "down") {
    const a = d.attention[0];
    const title = d.attention_total > 1 ? `${d.attention_total} things need your attention`
      : a.kind === "service" ? `${a.name} is down${a.since ? ` (${_homeSince(a.since)})` : ""}`
      : `${a.name} is offline${a.last_seen ? ` (${_homeSince(a.last_seen)})` : ""}`;
    return { cls: "bad", mark: "!", title, sub: homeLine, go: "attention" };
  }
  let sub = _loginRow(d) ? "Your network is fine · Login is off, see below" : "Nothing needs you right now";
  if (net.state === "ok") sub += ` · Internet up, checked ${_ago(net.checked_at)}`;
  else if (net.enabled && net.state === "unknown") sub += " · Internet check: waiting for its first result";
  const title = c.devices ? `All good: ${c.home} device${c.home === 1 ? "" : "s"} home${c.services ? `, ${c.up} service${c.up === 1 ? "" : "s"} up` : ""}`
    : "All good";
  return { cls: "ok", mark: "✓", title, sub };
}

// ── Blocks ────────────────────────────────────────────────────────────────────
function _homeBlock(id, title, body, more = "") {
  return `<section class="home-block" aria-labelledby="hb-${id}"><header><h2 id="hb-${id}">${title}</h2>${more}</header>${body}</section>`;
}
function _homeMore(label, click, args) {
  return `<button type="button" class="home-more" data-click="${click}" data-args="${dargs(...args)}">${label}</button>`;
}
function _homeRow(shape, title, sub, click, args, extra = "", when = "") {
  return `<div class="home-row" role="button" tabindex="0" data-click="${click}" data-args="${dargs(...args)}">
    <span class="home-sh ${shape}" aria-hidden="true"></span>
    <span class="home-txt"><span class="home-t">${title}</span>${sub ? `<span class="home-s">${sub}</span>` : ""}</span>
    ${when ? `<span class="home-when">${when}</span>` : ""}${extra}</div>`;
}

// Why Boltarr expects it home: its type ("A NAS is expected to be on all the time"), or, untyped, its fixed address
function _homeWhy(a) {
  if (a.runs_on) return `Runs on ${escHtml(a.runs_on)}`;                       // S-44
  if (a.host_unset) return "Which machine was it on? Open it to set it";
  return (a.type || "unknown") === "unknown" ? "It has a fixed address, so Boltarr expects it to be home"
    : `${escHtml(deviceTypeLabel(a.type).replace(/ \(.*\)$/, ""))} is a type that should always be on`;
}
// S-44: "Unraid is offline, along with 12 containers and 2 VMs"
function _homeWith(w) {
  if (!w) return "";
  const p = [w.containers ? `${w.containers} container${w.containers === 1 ? "" : "s"}` : "", w.vms ? `${w.vms} VM${w.vms === 1 ? "" : "s"}` : ""].filter(Boolean);
  return p.length ? `, along with ${p.join(" and ")}` : "";
}
function _homeAttention(d) {
  const rows = d.attention.map(a => a.kind === "service"
    ? _homeRow("down", `${escHtml(a.name)} is down${_homeIp(a.ip)}`, "Not answering", "homeOpenService", [a.id], "", a.since ? _homeSince(a.since) : "")
    : _homeRow("down", `${escHtml(a.name)} is offline${_homeWith(a.with)}${_homeIp(a.ip)}`, _homeWhy(a), "homeOpenDevice", [a.ip], "", a.last_seen ? _homeSince(a.last_seen) : ""));
  const quiet = d.quiet.map(q => _homeRow("gone", `${escHtml(q.name)} hasn't been seen for ${q.days} days${_homeIp(q.ip)}`,
    `${_homeWhy(q)}. Not important? Open it and choose “Don't tell me when this device is away”.`,
    "homeOpenDevice", [q.ip]));
  const more = d.attention_total + d.quiet_total > rows.length + quiet.length
    ? _homeMore(`All ${d.attention_total + d.quiet_total} →`, "setTab", ["hosts"]) : "";
  const login = _loginRow(d) ? `<div class="home-row home-login" role="group" aria-label="Login is off">
      <span class="home-sh lock" aria-hidden="true">🔓</span>
      <span class="home-txt"><span class="home-t">Login is off</span>
        <span class="home-s">Any device on your Wi-Fi, including a kid's laptop, can see and change everything in Boltarr, including your saved tokens.</span></span>
      <span class="home-acts-inline"><button type="button" class="btn btn-primary" data-click="openLoginSettings">Set a password</button>
        <button type="button" class="btn" data-click="homeLoginNotNow">Not now</button></span></div>` : "";
  return _homeBlock("att", "Needs attention", (login + rows.join("") + quiet.join("")) || `<p class="home-calm">Nothing needs you.</p>`, more);
}

function _homeNew(d) {
  if (!d.new.length) return _homeBlock("new", "New on your network · last 24 h", `<p class="home-calm neutral">No new devices.</p>`);
  const rows = d.new.map(n => _homeRow("new", `${escHtml(n.vendor ? `${n.vendor} device` : n.name || n.ip)}${_homeIp(n.ip)}`,
    `Joined ${fmtLocal(n.first_seen)}${n.private_mac ? ". Probably a phone with a private Wi-Fi address, so it may show up as new again." : ""}`,
    "homeOpenDevice", [n.ip], `<button type="button" class="btn btn-primary home-name" data-click="homeNameDevice" data-args="${dargs(n.ip)}" data-stop>Name it</button>`));
  return _homeBlock("new", "New on your network · last 24 h", rows.join(""),
    d.new_total > d.new.length ? _homeMore(`All ${d.new_total} →`, "setTab", ["hosts"]) : "");
}

// Plain words: the device's name first, then what happened (only what Boltarr saw)
function homeChangeText(e) {
  const who = escHtml(e.device || e.ip || "");
  switch (e.type) {
    case "host_outage":   return `${who} was offline for ${fmtDur(e.seconds || 0)}`;
    case "host_offline":  return `${who} went offline${e.ongoing ? " (still offline)" : ""}`;
    case "host_online":   return `${who} is back online`;
    case "host_new":      return `A new device joined${e.device ? `: ${who}` : ""}`;
    case "internet_outage": return `The internet was down for ${fmtDur(e.seconds || 0)}`;
    case "internet_down": return `The internet went down${e.ongoing ? " (still down)" : ""}`;
    case "internet_up":   return "The internet is back";
  }
  const m = _CHANGE_META[e.type];
  const text = m ? m.text(e) : escHtml(String(e.type).replace(/_/g, " "));
  return e.type.startsWith("service_") ? text : `${who ? who + ": " : ""}${text}`;
}
function _homeChanges(d) {
  const rows = d.changes.map(e => _homeRow("chg", homeChangeText(e) + _homeIp(e.ip), "",
    e.ip ? "homeOpenDevice" : "homeOpenActivity", [e.ip || ""], "", _homeShort(e.ts)));
  return _homeBlock("chg", "Recent changes · last 24 h", rows.join("") || `<p class="home-calm neutral">Nothing changed.</p>`,
    d.changes_total > d.changes.length ? _homeMore(`+${d.changes_total - d.changes.length} more in Activity →`, "homeOpenActivity", [""])
      : _homeMore("Activity →", "homeOpenActivity", [""]));
}
function _homeShort(ts) {
  const d = _toDate(ts); if (!d) return "";
  const today = new Date().toDateString() === d.toDateString();
  return today ? d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", timeZone: APP_TZ || undefined }) : fmtLocal(ts);
}

function _homeTiles(d) {
  const c = d.counts;
  const t = (n, label, tab) => `<button type="button" class="home-tile" data-click="setTab" data-args="${dargs(tab)}"><b>${n}</b><span>${label}</span></button>`;
  return `<div class="home-tiles">${t(`${c.home} / ${c.devices}`, "devices home", "hosts")}${t(`${c.up} / ${c.services}`, "services up", "services")}${t(c.networks, c.networks === 1 ? "network" : "networks", "subnets")}</div>`;
}
// ── S-45: favourite devices, a glance board (debate + owner decisions 2026-12-19) ──
// Not a problem list: just "which of my favourites are online". Online first, then the rest, by name.
// The first 8, then "Show all N". Times arrive absolute; "up 12 days" is worked out here.
const FAV_FIRST = 8;
let _favAll = false;
function _favDays(ts) {
  const t = _toDate(ts); if (!t) return "";
  const m = Math.max(1, Math.round((Date.now() - t.getTime()) / 60000));
  if (m < 60) return `${m} min`;
  const h = Math.round(m / 60); if (h < 48) return `${h} h`;
  const dd = Math.round(h / 24); return `${dd} day${dd === 1 ? "" : "s"}`;
}
function _favFact(f) {
  if (f.state === "up") return f.capped ? "Online · up 30+ days" : f.since ? `Online · up ${_favDays(f.since)}` : "Online";
  if (f.state === "down") return f.since ? `Offline for ${_favDays(f.since)}` : "Offline";
  if (f.state === "away") return f.since ? `Away for ${_favDays(f.since)}` : "Away";
  if (f.state === "maint") return "In maintenance";
  return "Not checked yet";
}
const _FAV_SHAPE = { up: "fav-up", down: "down", away: "gone", unknown: "gone", maint: "fav-maint" };
function _homeFavs(d) {
  const favs = d.favourites || [];
  if (!favs.length) return _homeBlock("fav", `<span aria-hidden="true">★ </span>Favourites`,
    `<p class="home-calm neutral">No favourites yet. Open a device and tap <b>Favourite (☆)</b> next to its name to see it here.</p>`);
  const shown = _favAll ? favs : favs.slice(0, FAV_FIRST);
  const adv = _homeLvl() === 2;
  const tiles = shown.map(f => `<li><button type="button" class="fav-tile ${f.state}" data-click="homeOpenDevice" data-args="${dargs(f.ip)}" data-fkey="fav">
      <span class="fav-nm"><span class="home-sh ${_FAV_SHAPE[f.state] || "gone"}" aria-hidden="true">${f.state === "maint" ? "🛠" : ""}</span>${escHtml(f.name)}</span><span class="fav-st"><span class="sr-only">, </span>${escHtml(_favFact(f))}</span>${adv ? `<span class="fav-ip mono"><span class="sr-only">, </span>${escHtml(f.ip)}</span>` : ""}</button></li>`).join("");
  const more = favs.length > FAV_FIRST ? `<button type="button" class="home-more" data-click="homeFavAll">${_favAll ? "Show fewer" : `Show all ${favs.length}`}</button>` : "";
  return _homeBlock("fav", `<span aria-hidden="true">★ </span>Favourites`, `<ul class="fav-tiles">${tiles}</ul>`, more);
}
function homeFavAll() { _favAll = !_favAll; renderHome(); document.querySelector('[data-click="homeFavAll"]')?.focus({ preventScroll: true }); }

function _homeUptime(d) {
  if (!d.uptime.length) return "";
  const rows = d.uptime.map(u => `<div class="home-row" role="button" tabindex="0" data-click="homeOpenService" data-args="${dargs(u.id)}">
    <span class="home-txt"><span class="home-t">${escHtml(u.name)}</span></span>
    <span class="home-bar" aria-hidden="true"><i style="width:${Math.max(4, Math.min(100, (u.pct - 90) * 10))}%"></i></span>
    <span class="home-pct">${u.pct}%</span></div>`).join("");
  return _homeBlock("up", "Least reliable · last 7 days", rows, _homeMore("All services →", "setTab", ["services"]));
}
function _homeComing(d) {
  const rows = [
    ...d.next_scans.map(s => _homeRow("plain", `Next scan: ${escHtml(s.name)}`, `${escHtml(s.network)} · ${fmtRelFuture(s.at)} (${fmtLocal(s.at)})`, "homeOpenSchedules", [""])),
    ...d.maintenance.map(m => _homeRow("plain", `${m.state === "active" ? "Maintenance now" : "Maintenance"}: ${escHtml(m.title)}`,
      `${fmtLocal(m.starts_at)} – ${fmtLocal(m.ends_at)}`, "homeOpenMaintenance", [""])),
  ];
  return rows.length ? _homeBlock("next", "Coming up", rows.join("")) : "";
}

// ── A brand-new install: a short checklist (every step but the scan can be skipped) ──
function _homeSetup(d, full) {
  const s = d.setup, skip = _skips();
  const steps = [
    { id: "net", done: s.networks > 0, title: "Add your network", sub: s.networks ? "Done" : "Tell Boltarr which network to look at.",
      act: `<button class="btn btn-primary" data-click="openWelcome">Add my network</button>` },
    { id: "scan", done: s.devices > 0, title: "Find my devices",
      sub: s.scan ? `Scanning… found ${s.scan.found} so far` : s.devices ? `Found ${s.devices} devices` : "Boltarr looks for every device on your network. It takes a few minutes.",
      act: s.scan ? "" : `<button class="btn btn-primary" data-click="homeFirstScan" ${s.networks ? "" : "disabled"}>Find my devices</button>`,
      hint: s.networks && !s.devices && !s.scan ? `Nothing found after a scan? Boltarr probably can't see your network from inside Docker. <a href="https://github.com/brq-ae/boltarr/wiki/Troubleshooting" target="_blank" rel="noopener">How to fix it</a>` : "" },
    { id: "login", done: s.login, optional: true, title: "Protect Boltarr with a password",
      sub: "Anyone on your Wi-Fi can change things right now. You type it once on each device.",
      act: `<button class="btn" data-click="openLoginSettings">Set a password</button>` },
    { id: "watch", done: s.watching > 0, optional: true, title: "Keep an eye on something important (like Plex or the NAS)",
      sub: "Optional. Boltarr checks it every minute and tells you when it stops.", act: `<button class="btn" data-click="setTab" data-args='["services"]'>Choose…</button>` },
    { id: "alerts", done: s.alerts, optional: true, title: "Send a message to my phone when something breaks",
      sub: "Optional. Works with ntfy or Telegram.", act: `<button class="btn" data-click="homeOpenAlerts">Set up</button>` },
    { id: "inet", done: s.internet, optional: true, title: "Tell me when the internet is down",
      sub: "Optional. Boltarr will briefly connect to a public address (1.1.1.1) once a minute. Nothing about your network is sent.",
      act: `<button class="btn" data-click="homeInternetOn">Turn on</button>` },
  ];
  const open = steps.filter(x => !x.done && !skip.includes(x.id));
  if (!full && !open.length) return "";
  const nowId = open[0]?.id;
  const list = (full ? steps : open).map((x, i) => `<div class="home-step ${x.done ? "done" : x.id === nowId ? "now" : "later"}">
      <span class="home-n" aria-hidden="true">${x.done ? "✓" : i + 1}</span><span class="home-st">${escHtml(x.title)}</span>
      <span class="home-sd">${x.sub}</span>${x.hint ? `<span class="home-sd">${x.hint}</span>` : ""}
      ${x.done ? "" : `<span class="home-acts">${x.act}${x.optional ? `<button type="button" class="home-skip" data-click="homeSkipStep" data-args="${dargs(x.id)}">Skip</button>` : ""}</span>`}</div>`).join("");
  return full
    ? `<section class="home-setup" aria-labelledby="hb-setup"><h2 id="hb-setup">Let's get Boltarr going</h2>
        <p>One step at a time. You can skip the optional ones and come back later.</p>${list}
        <p class="home-maplink">Want to look around first? <button type="button" class="home-more" data-click="openTopology">Open the map</button></p></section>`
    : _homeBlock("setup", "Finish setting up", list);
}

function renderHome() {
  const el = document.getElementById("homePage"), d = _home;
  if (!el || !d) return;
  if (!d.counts || !d.setup || !Array.isArray(d.attention)) {        // an answer Home doesn't understand
    el.innerHTML = `<p class="home-error">Couldn't load Home. <button class="btn" data-click="loadHome">Try again</button></p>`; return;
  }
  if (!d.setup.devices) { el.innerHTML = _homeSetup(d, true); return; }
  const lvl = _homeLvl(), a = _homeAnswer(d);
  // One note, not several (top-lines debate): "now opens on Home", plus the old view-level note when it's still due
  const lvlNote = window._levelNoteWanted && !_homeGet("boltarr.levelNoteSeen") && viewLevel() === "advanced";   // it says "you're on Advanced"
  const homeNote = !_homeGet(_HOME_NOTE);
  // S-48: at Basic only, once — how to read Boltarr's explanations (owner: off at Intermediate/Advanced)
  const tipNote = viewLevel() === "basic" && !_homeGet(_TIP_NOTE);
  // S-21: once, in a browser that used Boltarr before (it pressed "Got it" on an earlier note), say the new names
  const renameNote = !_homeGet(_RENAME_NOTE) && !!(_homeGet(_HOME_NOTE) || _homeGet("boltarr.levelNoteSeen"));
  const note = homeNote || lvlNote || tipNote || renameNote ? `<div class="home-note" role="status"><span>✨ ${homeNote ? `<b>New: Boltarr now opens on Home.</b> Prefer to start somewhere else, like the map or Services?
      Pick it in <button type="button" class="home-more" data-click="homeOpenStartPage">Settings → General → Start page</button>.` : ""}
      ${lvlNote ? ` <b>View levels:</b> you're on Full, so everything looks as before. Try Simple for a simpler view, under View at the bottom of the side menu (☰ on a phone).` : ""}
      ${renameNote ? ` <b>New names for the views:</b> Basic, Intermediate and Advanced are now called Simple, Homelab and Full. Nothing else changed.` : ""}
      ${tipNote ? ` <b>Tip:</b> tap <span class="tip tip-demo" aria-hidden="true"></span> next to anything to see what it means.` : ""}</span>
      <button class="btn" data-click="homeNoteSeen">Got it</button></div>` : "";
  const answer = `<section class="home-answer ${a.cls}" aria-labelledby="homeTitle">
      <span class="home-mark" aria-hidden="true">${a.mark}</span>
      <h1 id="homeTitle">${escHtml(a.title)}</h1><p>${escHtml(a.sub)}</p></section>`;
  // S-50: the cards come from ONE list (HOME_CARDS) placed by your saved layout (homeResolve)
  const cols = _homeCols(d, lvl);
  // Keep the keyboard place across a refresh (rows are redrawn). The same device can be in two blocks
  // (a favourite tile and a Needs attention row), so the key is the card + the action + its arguments.
  const key = x => `${x.closest("[data-card]")?.dataset.card || ""}|${x.getAttribute("data-click")}|${x.getAttribute("data-args")}`;
  const ae = document.activeElement;
  const f = ae && el.contains(ae) && ae.hasAttribute("data-args") ? key(ae) : null;
  el.innerHTML = (_arr ? _arrBar() : note) + answer
    + `<div class="home-cols${cols.length === 1 ? " one" : ""}${_arr ? " arranging" : ""}">${cols.map((c, i) => `<div class="home-col" data-col="${i}">${c}</div>`).join("")}</div>`
    + (_arr ? _arrHidden(d, lvl) : `<p class="home-arrange-line"><button type="button" class="home-more" data-click="homeArrange">✎ Arrange Home</button></p>`);
  if (f) [...el.querySelectorAll("[data-args]")].find(x => key(x) === f)?.focus({ preventScroll: true });
  if (_arr) _arrWireDrag(el);
}

// ── S-50: arrange Home (debate 2026-12-25 + owner 2026-12-26) ─────────────────
// ONE list of cards. A saved layout holds only their ids, so a card added in a later version lands
// after its default neighbour; a card a view level hides keeps its place and comes back to it.
// "Needs attention" can't be hidden and is always first in its column; "Finish setting up" and the
// no-type reminder can't be hidden (they go away on their own). Wide = 2 columns, narrow (the one-
// column screen, ≤ 860 px like the CSS) = one order that follows wide until you arrange it there.
function _homeUntyped(d, lvl) {     // Types debate: a calm nudge, so a NAS left "unknown" can't silently miss Home
  return d.untyped && (lvl || d.untyped_fixed) ? `<p class="home-maplink">${d.untyped} device${d.untyped === 1 ? " has" : "s have"} no type,
      so Boltarr can't tell if ${d.untyped === 1 ? "it" : "they"} should always be on.
      <button type="button" class="home-more" data-click="homeOpenUntyped">Give ${d.untyped === 1 ? "it" : "them"} a type →</button></p>` : "";
}
const HOME_CARDS = [
  { id: "att",     col: 0, name: "Needs attention", first: true, keep: true, draw: d => _homeAttention(d) },
  { id: "new",     col: 0, name: "New on your network", draw: d => _homeNew(d) },
  { id: "chg",     col: 0, name: "Recent changes", lvl: 1, draw: d => _homeChanges(d) },
  { id: "tiles",   col: 1, name: "Number boxes", lvl: 1, draw: d => _homeTiles(d) },
  { id: "fav",     col: 1, name: "Favourites", draw: d => _homeFavs(d) },
  { id: "up",      col: 1, name: "Least reliable", lvl: 1, draw: d => _homeUptime(d) },
  { id: "next",    col: 1, name: "Coming up", lvl: 1, draw: d => _homeComing(d) },
  { id: "setup",   col: 1, name: "Finish setting up", keep: true, draw: d => _homeSetup(d, false) },
  { id: "untyped", col: 1, name: "Devices with no type", keep: true, draw: (d, lvl) => _homeUntyped(d, lvl) },
  { id: "map",     col: 1, name: "Map link", draw: () => `<p class="home-maplink">Your network map is one click away. <button type="button" class="home-more" data-click="openTopology">Open the map →</button></p>` },
];
const _CARD = Object.fromEntries(HOME_CARDS.map(c => [c.id, c]));
const _HOME_LAYOUT_KEY = "boltarr.homeLayout";
let _homeLayout = (() => { try { return JSON.parse(localStorage.getItem(_HOME_LAYOUT_KEY) || "null"); } catch (_) { return null; } })();
let _arr = null;            // while arranging: { draft, before, narrow }
const _narrowMq = window.matchMedia ? window.matchMedia("(max-width: 860px)") : null;
function _isNarrow() { return !!_narrowMq?.matches; }
_narrowMq?.addEventListener?.("change", () => { if (_home && !_arr) renderHome(); });
function homeLayoutLoaded(l) {   // from levels.js: Boltarr's copy wins over this browser's
  _homeLayout = l && typeof l === "object" ? l : null;
  try { localStorage.setItem(_HOME_LAYOUT_KEY, JSON.stringify(_homeLayout)); } catch (_) {}
  if (_home && !_arr) renderHome();
}

// The pure part (tested on its own): a saved layout + the card list → { cols: [[ids]…], hidden: [ids] }
function homeResolve(layout, narrow) {
  const known = id => !!_CARD[id];
  const defWide = [0, 1].map(i => HOME_CARDS.filter(c => c.col === i).map(c => c.id));
  const clean = list => [...new Set((Array.isArray(list) ? list : []).filter(known))];
  const w = layout?.wide;
  let cols = Array.isArray(w?.cols) && w.cols.length === 2 ? w.cols.map(clean) : defWide.map(c => [...c]);
  const seen = new Set();
  cols = cols.map(c => c.filter(id => !seen.has(id) && seen.add(id)));
  for (const [i, c] of HOME_CARDS.entries()) {            // a card the saved layout doesn't know yet (newer version)
    if (cols.some(x => x.includes(c.id))) continue;
    const before = HOME_CARDS.slice(0, i).reverse().find(p => p.col === c.col && cols.some(x => x.includes(p.id)));
    const ci = before ? cols.findIndex(x => x.includes(before.id)) : c.col;
    const at = before ? cols[ci].indexOf(before.id) + 1 : cols[ci].length;
    cols[ci].splice(at, 0, c.id);
  }
  const firstUp = c => c.includes("att") ? ["att", ...c.filter(x => x !== "att")] : c;
  cols = cols.map(firstUp);
  const okHide = list => clean(list).filter(id => !_CARD[id].keep);
  let hidden = okHide(w?.hidden);
  if (narrow) {
    const n = layout?.narrow;
    let order = Array.isArray(n?.order) ? clean(n.order) : [...cols[0], ...cols[1]];
    for (const id of [...cols[0], ...cols[1]]) if (!order.includes(id)) order.push(id);   // anything new: at its place in wide order
    cols = [firstUp(order)];
    if (n) hidden = okHide(n.hidden);
  }
  return { cols, hidden };
}

function _homeCols(d, lvl) {
  const narrow = _arr ? _arr.narrow : _isNarrow();
  const r = homeResolve(_arr ? _arr.draft : _homeLayout, narrow);
  return r.cols.map((ids, ci) => ids.map((id, i) => {
    const c = _CARD[id];
    if ((c.lvl || 0) > lvl || (!_arr && r.hidden.includes(id))) return "";
    if (_arr && r.hidden.includes(id)) return "";
    const html = c.draw(d, lvl);
    if (!html) return "";
    return `<div class="home-card" data-card="${id}"${_arr && !_coarse() ? ' draggable="true"' : ""}>${_arr ? _arrTools(id, ci, ids, r, d, lvl) : ""}${html}</div>`;
  }).join(""));
}

// ── Arranging ──
function _coarse() { return !!window.matchMedia?.("(pointer: coarse)").matches; }
function _drawn(id, d, lvl) { const c = _CARD[id]; return (c.lvl || 0) <= lvl && !!c.draw(d, lvl); }
function _arrBar() {
  return `<div class="home-arrange-bar" role="region" aria-label="Arranging Home">
      <span><b>Arranging Home</b> · ${_arr.narrow ? "the phone-sized layout. Your big-screen layout isn't changed." : "the big-screen layout."}
        ${_coarse() ? "Use the arrows to move a card." : "Drag a card, or use its arrows."}</span>
      <span class="home-arrange-acts"><button type="button" class="btn" data-click="homeArrangeReset">Reset to default</button>
        <button type="button" class="btn" data-click="homeArrangeCancel">Cancel</button>
        <button type="button" class="btn btn-primary" data-click="homeArrangeDone">Done</button></span></div>`;
}
function _arrTools(id, ci, ids, r, d, lvl) {
  const c = _CARD[id], name = escHtml(c.name);
  const vis = ids.filter(x => !r.hidden.includes(x) && _drawn(x, d, lvl));
  const pos = vis.indexOf(id);
  const upOk = !c.first && pos > (vis[0] === "att" ? 1 : 0), downOk = !c.first && pos < vis.length - 1;
  const b = (act, label, txt, ok = true) => `<button type="button" class="btn btn-sm home-tool" data-click="${act}" data-args="${dargs(id)}" aria-label="${label}"${ok ? "" : " disabled"}>${txt}</button>`;
  return `<div class="home-tools" role="group" aria-label="Move ${name}">
      ${b("homeCardUp", `Move ${name} up`, "↑", upOk)}${b("homeCardDown", `Move ${name} down`, "↓", downOk)}
      ${_arr.narrow ? "" : b("homeCardSide", `Move ${name} to the ${ci === 0 ? "right" : "left"} column`, "⇄")}
      ${c.keep ? "" : b("homeCardHide", `Hide ${name}`, "Hide")}</div>`;
}
function _arrHidden(d, lvl) {
  const r = homeResolve(_arr.draft, _arr.narrow);
  const rows = r.hidden.filter(id => (_CARD[id].lvl || 0) <= lvl).map(id =>
    `<li>${escHtml(_CARD[id].name)} <button type="button" class="btn btn-sm" data-click="homeCardShow" data-args="${dargs(id)}" aria-label="Show ${escHtml(_CARD[id].name)}">Show</button></li>`).join("");
  return `<section class="home-hidden" aria-labelledby="hb-hidden"><h2 id="hb-hidden">Hidden cards</h2>${rows ? `<ul>${rows}</ul>` : `<p class="note">None. Use “Hide” on a card you don't need.</p>`}</section>`;
}
// The draft as plain lists for the side being arranged
function _arrSide() {
  const r = homeResolve(_arr.draft, _arr.narrow);
  return { cols: r.cols.map(c => [...c]), hidden: [...r.hidden] };
}
function _arrStore(side) {
  const dr = _arr.draft = { ...(_arr.draft || {}), v: 1 };
  if (_arr.narrow) dr.narrow = { order: side.cols[0], hidden: side.hidden };
  else {
    dr.wide = { cols: side.cols, hidden: side.hidden };
    if (!dr.narrow) delete dr.narrow;           // the phone order keeps following the big screen
  }
}
function _arrSay(id) {
  const side = _arrSide(), d = _home, lvl = _homeLvl();
  const ci = side.cols.findIndex(c => c.includes(id));
  const vis = side.cols[ci].filter(x => !side.hidden.includes(x) && _drawn(x, d, lvl));
  const where = _arr.narrow ? "" : `${ci === 0 ? "left" : "right"} column, `;
  _homeAnnounce(`${_CARD[id].name}: ${where}${vis.indexOf(id) + 1} of ${vis.length}`);
}
function _homeAnnounce(t) {
  const live = document.getElementById("appLive");
  if (live) { live.textContent = ""; setTimeout(() => { live.textContent = t; }, 30); }
}
function _arrRedraw(focusAct, id) {
  renderHome();
  const want = document.querySelector(`.home-tool[data-click="${focusAct}"][data-args='${JSON.stringify([id])}']`);
  const alt = want && !want.disabled ? want : document.querySelector(`[data-card="${id}"] .home-tool:not([disabled])`);
  (alt || document.querySelector('[data-click="homeArrangeDone"]'))?.focus({ preventScroll: false });
}
// Move a card one VISIBLE step (skipping cards this view level or an empty block doesn't draw)
function _arrStep(id, dir) {
  const side = _arrSide(), d = _home, lvl = _homeLvl();
  const col = side.cols.find(c => c.includes(id));
  const i = col.indexOf(id);
  const vis = (x) => !side.hidden.includes(x) && _drawn(x, d, lvl);
  let j = i + dir;
  while (j >= 0 && j < col.length && !vis(col[j])) j += dir;
  if (j < 0 || j >= col.length || col[j] === "att") return;
  col.splice(i, 1); col.splice(j, 0, id);
  _arrStore(side); _arrRedraw(dir < 0 ? "homeCardUp" : "homeCardDown", id); _arrSay(id);
}
function homeCardUp(id) { _arrStep(id, -1); }
function homeCardDown(id) { _arrStep(id, +1); }
function homeCardSide(id) {
  const side = _arrSide();
  const from = side.cols.findIndex(c => c.includes(id));
  side.cols[from] = side.cols[from].filter(x => x !== id);
  side.cols[1 - from].push(id);
  _arrStore(side); _arrRedraw("homeCardSide", id); _arrSay(id);
}
function homeCardHide(id) {
  const side = _arrSide();
  if (_CARD[id].keep || side.hidden.includes(id)) return;
  side.hidden.push(id);
  _arrStore(side); renderHome();
  document.querySelector(`[data-click="homeCardShow"][data-args='${JSON.stringify([id])}']`)?.focus({ preventScroll: false });
  _homeAnnounce(`${_CARD[id].name} hidden. It's listed under Hidden cards.`);
}
function homeCardShow(id) {
  const side = _arrSide();
  side.hidden = side.hidden.filter(x => x !== id);
  _arrStore(side); _arrRedraw("homeCardUp", id);
  _homeAnnounce(`${_CARD[id].name} shown again`);
}
// Drop a card at a place (drag): into column ci, before card `beforeId` (null = at the end)
function _arrPlace(id, ci, beforeId) {
  if (id === beforeId) return;
  const side = _arrSide();
  side.cols = side.cols.map(c => c.filter(x => x !== id));
  const col = side.cols[ci] || side.cols[0];
  const at = beforeId ? col.indexOf(beforeId) : -1;
  col.splice(at < 0 ? col.length : at, 0, id);
  _arrStore(side); renderHome(); _arrSay(id);
}
// Drag (mouse only): the WHOLE Home page is the drop area. The column is the one under the pointer
// (or the nearest), and the spot is before the first card whose middle is below the pointer — so a
// drop above a column's first card (over the answer, or under the sticky bar) still lands at its top.
let _dragId = null;
function _dropSpot(el, e) {
  const cols = [...el.querySelectorAll(".home-col")];
  if (!cols.length) return null;
  const dist = c => { const r = c.getBoundingClientRect(); return e.clientX < r.left ? r.left - e.clientX : e.clientX > r.right ? e.clientX - r.right : 0; };
  const colEl = cols.reduce((a, c) => dist(c) < dist(a) ? c : a);
  const cards = [...colEl.querySelectorAll(":scope > .home-card:not(.dragging)")];
  const before = cards.find(c => { const r = c.getBoundingClientRect(); return e.clientY < r.top + r.height / 2; }) || null;
  return { colEl, before };
}
function _clearDropMarks(el) { el.querySelectorAll(".drop-before,.drop-end").forEach(x => x.classList.remove("drop-before", "drop-end")); }
function _arrWireDrag(el) {
  if (_coarse()) return;
  el.querySelectorAll(".home-card[draggable]").forEach(card => {
    card.addEventListener("dragstart", e => { _dragId = card.dataset.card; card.classList.add("dragging");
      try { e.dataTransfer.setData("text/plain", _dragId); e.dataTransfer.effectAllowed = "move"; } catch (_) {} });
    card.addEventListener("dragend", () => { card.classList.remove("dragging"); _clearDropMarks(el); _dragId = null; });
  });
  if (el.dataset.dragWired) return;           // the page itself is wired once (it outlives each redraw)
  el.dataset.dragWired = "1";
  el.addEventListener("dragover", e => {
    if (!_arr || !_dragId) return;
    const spot = _dropSpot(el, e); if (!spot) return;
    e.preventDefault();
    _clearDropMarks(el);
    if (spot.before) spot.before.classList.add("drop-before"); else spot.colEl.classList.add("drop-end");
  });
  el.addEventListener("drop", e => {
    if (!_arr || !_dragId) return;
    const spot = _dropSpot(el, e); if (!spot) return;
    e.preventDefault();
    const id = _dragId; _dragId = null;
    _arrPlace(id, +spot.colEl.dataset.col, spot.before ? spot.before.dataset.card : null);
  });
}
function homeArrange() {
  const narrow = _isNarrow();
  const copy = JSON.parse(JSON.stringify(_homeLayout || { v: 1 }));
  _arr = { draft: copy, before: JSON.parse(JSON.stringify(copy)), narrow };
  renderHome();
  document.querySelector('[data-click="homeArrangeDone"]')?.focus({ preventScroll: false });
  _homeAnnounce(`Arranging Home${narrow ? ", the phone-sized layout" : ""}. Each card has buttons to move or hide it.`);
}
function _arrEnd(msg) {
  _arr = null; renderHome();
  document.querySelector('[data-click="homeArrange"]')?.focus({ preventScroll: true });
  if (msg) _homeAnnounce(msg);
}
function homeArrangeCancel() { _arrEnd("Nothing changed"); }
function homeArrangeReset() {
  const dr = _arr.draft;
  if (_arr.narrow) delete dr.narrow; else { delete dr.wide; }
  renderHome();
  document.querySelector('[data-click="homeArrangeReset"]')?.focus({ preventScroll: true });
  _homeAnnounce(_arr.narrow ? "Phone layout back to following the big screen. Press Done to keep it, or Cancel." : "Back to the default layout. Press Done to keep it, or Cancel.");
}
async function homeArrangeDone() {
  const dr = _arr.draft || {};
  try {
    if (!dr.wide && !dr.narrow) await api("DELETE", "/api/ui/layout/home");
    else await api("PUT", "/api/ui/layout/home", { v: 1, ...(dr.wide ? { wide: dr.wide } : {}), ...(dr.narrow ? { narrow: dr.narrow } : {}) });
  } catch (e) { return tell("Couldn't save the Home layout", e.message + "\n\nYou're still arranging: try Done again, or Cancel."); }
  _homeLayout = (dr.wide || dr.narrow) ? dr : null;
  try { localStorage.setItem(_HOME_LAYOUT_KEY, JSON.stringify(_homeLayout)); } catch (_) {}
  _arrEnd(); showToast("Home layout saved. It follows you on every device.");
}
onLevelChange(() => { if (_home) renderHome(); });

// ── Where each row goes ───────────────────────────────────────────────────────
function homeOpenService(id) { setTab("services"); showSvcDetail(id); }
function homeOpenDevice(ip) { if (ip) showHostDetail(ip).catch(() => showToast(`${ip} is no longer in Boltarr`)); }
function homeNameDevice(ip) { openEditHost(ip); }
function homeOpenActivity() { setTab("activity"); setActTab("changes"); }
function homeOpenSchedules() { setTab("scans"); setScanTab("schedules"); }
function homeOpenMaintenance() { setTab("services"); setSvcTab("maintenance"); }
function homeOpenAlerts() { setTab("settings"); setSettingsTab("alerts"); }
function homeOpenUntyped() {
  setTab("hosts"); setHostsTab("list");
  const f = document.getElementById("classFilter");
  if (f) { f.value = "notype"; f.dispatchEvent(new Event("change")); }
}
function homeOpenStartPage() { setTab("settings"); setSettingsTab("general"); document.getElementById("setStartCard")?.scrollIntoView({ block: "center" }); }
function homeNoteSeen() { _homeSet(_HOME_NOTE, "1"); _homeSet(_RENAME_NOTE, "1"); if (viewLevel() === "basic") _homeSet(_TIP_NOTE, "1"); _homeSet("boltarr.levelNoteSeen", "1"); window._levelNoteWanted = false; renderHome(); }
function homeLoginNotNow() { snoozeNoPwBanner(); renderHome(); }
function homeSkipStep(id) { const s = _skips(); if (!s.includes(id)) s.push(id); _homeSet(_SETUP_SKIP, JSON.stringify(s)); renderHome(); }
async function homeFirstScan() {
  const subs = (typeof subnets !== "undefined" ? subnets : []);
  if (!subs.length) return openWelcome();
  try { await api("POST", `/api/scan/${subs[0].id}`, {}); showToast("Looking for your devices…"); }
  catch (e) { return tell("Couldn't start the scan", e.message); }
  setTimeout(() => loadHome(true), 1500);
}
async function homeInternetOn() {
  try {
    const saved = await api("PUT", "/api/settings/all", { internet_check: { enabled: true } });
    // only say it's on when Boltarr's own answer says so (v0.41.1)
    if (!saved?.internet_check?.enabled) return tell("Couldn't turn on the internet check", "Boltarr didn't keep the setting. Try Settings → Monitoring → 🌐 Internet check.");
    showToast("Internet check is on: Boltarr will tell you when the internet is down");
  } catch (e) { return tell("Couldn't turn on the internet check", e.message); }
  loadHome(true);
}

registerActions({
  loadHome: () => loadHome(), homeOpenService, homeOpenDevice, homeNameDevice, homeOpenActivity, homeOpenSchedules,
  homeOpenMaintenance, homeOpenAlerts, homeOpenStartPage, homeNoteSeen, homeSkipStep, homeFirstScan, homeInternetOn, homeLoginNotNow, homeOpenUntyped, homeFavAll,
  homeArrange, homeArrangeCancel, homeArrangeReset, homeArrangeDone, homeCardUp, homeCardDown, homeCardSide, homeCardHide, homeCardShow,
});
