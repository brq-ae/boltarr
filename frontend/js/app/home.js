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
  const left = _homeAttention(d) + _homeNew(d) + (lvl ? _homeChanges(d) : "");
  // Types debate: a calm nudge, so a NAS left "unknown" can't silently miss Home (at Basic only when it matters)
  const untyped = d.untyped && (lvl || d.untyped_fixed) ? `<p class="home-maplink">${d.untyped} device${d.untyped === 1 ? " has" : "s have"} no type,
      so Boltarr can't tell if ${d.untyped === 1 ? "it" : "they"} should always be on.
      <button type="button" class="home-more" data-click="homeOpenUntyped">Give ${d.untyped === 1 ? "it" : "them"} a type →</button></p>` : "";
  // S-45: favourites under the number boxes, above Least reliable (owner); at Basic first on the right
  const right = (lvl ? _homeTiles(d) + _homeFavs(d) + _homeUptime(d) + _homeComing(d) : _homeFavs(d)) + _homeSetup(d, false) + untyped
    + `<p class="home-maplink">Your network map is one click away. <button type="button" class="home-more" data-click="openTopology">Open the map →</button></p>`;
  // Keep the keyboard place across a refresh (rows are redrawn). The same device can be in two blocks
  // (a favourite tile and a Needs attention row), so the key is the block + the action + its arguments.
  const key = x => `${x.closest("section")?.getAttribute("aria-labelledby") || ""}|${x.getAttribute("data-click")}|${x.getAttribute("data-args")}`;
  const ae = document.activeElement;
  const f = ae && el.contains(ae) && ae.hasAttribute("data-args") ? key(ae) : null;
  el.innerHTML = note + answer + `<div class="home-cols"><div class="home-col">${left}</div><div class="home-col">${right}</div></div>`;
  if (f) [...el.querySelectorAll("[data-args]")].find(x => key(x) === f)?.focus({ preventScroll: true });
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
});
