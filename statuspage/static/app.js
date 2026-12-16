// Boltarr status page — display-only visitor page (status page bundle).
// Everything shown comes from /data, which Boltarr fills. Text from the data is only ever set as
// text (never as HTML), and colours are applied as CSS variables, so the strict page rules hold.
"use strict";

const $ = id => document.getElementById(id);
const WINDOW_WORDS = { "1h": "last hour", "24h": "24 hours", "7d": "7 days", "30d": "30 days" };
const STATE_WORDS = { up: "Working", down: "Down", maint: "Maintenance", paused: "Paused", unknown: "Unknown" };
const COLOUR_VARS = ["page", "card", "text", "accent", "up", "down", "partial", "maint", "unknown"];
let view = null, lastTitle = null, fails = 0, lastOk = null;
const open = new Set();                       // rows opened to show their outages (kept across refreshes)

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

// ── Time, in Boltarr's timezone ───────────────────────────────────────────────
function fmt(iso, opts) {
  if (!iso) return "";
  try { return new Intl.DateTimeFormat(undefined, { timeZone: view.tz, ...opts }).format(new Date(iso)); }
  catch (_) { return new Date(iso).toLocaleString(); }
}
const hm = iso => fmt(iso, { hour: "2-digit", minute: "2-digit" });
const dayHm = iso => fmt(iso, { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
function sameDay(a, b) { return fmt(a, { year: "numeric", month: "2-digit", day: "2-digit" }) === fmt(b, { year: "numeric", month: "2-digit", day: "2-digit" }); }
function dur(sec) {
  sec = Math.max(0, Math.round(sec || 0));
  const d = Math.floor(sec / 86400), h = Math.floor(sec % 86400 / 3600), m = Math.floor(sec % 3600 / 60);
  return d ? `${d} d ${h} h` : h ? `${h} h ${m} min` : `${Math.max(1, m)} min`;
}
function ago(iso) {
  if (!iso) return "never";
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  return s < 90 ? "just now" : s < 3600 ? `${Math.round(s / 60)} min ago` : s < 86400 ? `${Math.round(s / 3600)} h ago` : dayHm(iso);
}

// ── The look ──────────────────────────────────────────────────────────────────
function lum(h) {
  const n = parseInt(h.slice(1), 16), f = c => { c /= 255; return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); };
  return 0.2126 * f(n >> 16) + 0.7152 * f((n >> 8) & 255) + 0.0722 * f(n & 255);
}
function rgba(h, a) { const n = parseInt(h.slice(1), 16); return `rgba(${n >> 16}, ${(n >> 8) & 255}, ${n & 255}, ${a})`; }
function applyLook(look) {
  const root = document.documentElement, st = root.style;
  COLOUR_VARS.forEach(k => st.removeProperty("--" + k));
  ["--line", "--shadow", "--cardborder"].forEach(k => st.removeProperty(k));
  const c = look.colours || {};
  const custom = look.theme !== "default" && COLOUR_VARS.every(k => c[k]);
  if (custom) {
    COLOUR_VARS.forEach(k => st.setProperty("--" + k, c[k]));
    const dark = lum(c.page) < 0.2;
    st.setProperty("--line", rgba(c.text, dark ? 0.10 : 0.14));
    st.setProperty("--shadow", dark ? "none" : "0 1px 2px rgba(0,0,0,.06)");
    st.setProperty("--cardborder", dark ? rgba(c.text, 0.07) : "transparent");
    root.setAttribute("data-appearance", dark ? "dark" : "light");
  } else if (look.appearance === "light" || look.appearance === "dark") {
    root.setAttribute("data-appearance", look.appearance);
  } else root.removeAttribute("data-appearance");
  root.setAttribute("data-font", look.font || "system");
  const stripe = look.stripe || [];
  if (stripe.length && look.stripe_where !== "none") {
    st.setProperty("--stripe", `linear-gradient(90deg, ${stripe.join(", ")})`);
    root.setAttribute("data-stripe", look.stripe_where);
  } else { st.removeProperty("--stripe"); root.removeAttribute("data-stripe"); }
  $("stripeTop").hidden = !(stripe.length && look.stripe_where === "top");
  $("title").textContent = look.name || "Service Status";
  document.title = look.name || "Service Status";
  $("tagline").textContent = look.tagline || ""; $("tagline").hidden = !look.tagline;
  $("footText").textContent = look.footer || "";
  const img = $("logoImg");
  if (look.logo) { if (img.getAttribute("src") !== look.logo) img.src = look.logo; img.alt = ""; img.hidden = false; $("logoTile").hidden = true; }
  else { img.hidden = true; $("logoTile").hidden = false; }
  $("favicon").href = look.favicon || "/static/boltarr-logo.svg";
}

// ── Pieces ────────────────────────────────────────────────────────────────────
function shape(state, big) { return el("span", `shape sh-${state}${big ? " lg" : ""}`); }
function quote(note) {
  const q = el("blockquote", "quote", `“${note.text}”`);
  if (note.at) { q.append(" "); q.append(el("span", "at", `— ${hm(note.at)}`)); }
  return q;
}
function metaFor(r) {
  if (r.state === "down") return r.since ? `Down since ${hm(r.since)} · ${dur((Date.now() - new Date(r.since)) / 1000)}` : "Down";
  if (r.state === "maint") return [r.until ? `Maintenance until ${sameDay(r.until, new Date().toISOString()) ? hm(r.until) : dayHm(r.until)}` : "Planned maintenance", r.reason].filter(Boolean).join(" · ");
  if (r.state === "paused") return "Paused" + (r.reason ? " · " + r.reason : "");
  if (r.state === "unknown" && view.stale) return `Last known ${view.stale.since ? "at " + hm(view.stale.since) : ""}`.trim();
  return r.uptime != null ? `${r.uptime.toFixed(r.uptime >= 99.995 ? 0 : 2)}% · ${WINDOW_WORDS[view.bars_window]}` : WINDOW_WORDS[view.bars_window];
}
function barsSummary(r) {
  const bad = r.bars.filter(b => b.s === "down" || b.s === "partial").length;
  return bad ? `Problems in ${bad} of ${r.bars.length} parts of the ${WINDOW_WORDS[view.bars_window]}` : `No problems in the ${WINDOW_WORDS[view.bars_window]}`;
}

function itemRow(r, withBars) {
  const li = el("li", "row");
  const id = "o-" + (r.key || r.name).replace(/[^a-z0-9-]/gi, "");
  const head = el("button", "row-head");
  head.type = "button"; head.dataset.key = r.key || r.name;
  head.setAttribute("aria-expanded", String(open.has(head.dataset.key)));
  head.setAttribute("aria-controls", id);
  head.append(shape(r.state), el("span", "row-name", r.name), el("span", `row-word w-${r.state}`, STATE_WORDS[r.state] || r.state));
  li.append(head, el("div", "row-meta", metaFor(r)));
  if (r.owner_note && (r.state === "down" || r.state === "maint")) li.append(quote(r.owner_note));
  if (withBars && r.bars.length) {
    const bars = el("div", "bars");
    bars.setAttribute("aria-hidden", "true");
    r.bars.forEach(b => { const i = el("i", "b-" + b.s); if (b.label) i.title = b.label; bars.append(i); });
    li.append(bars, el("span", "sr-only", barsSummary(r)));
  }
  const outs = el("ul", "outages"); outs.id = id;
  const list = (r.incidents || []).filter(i => i.start);
  if (list.length) list.forEach(i => outs.append(el("li", null,
    `${i.ongoing ? "Down since" : "Down"} ${dayHm(i.start)}${i.ongoing ? "" : " for " + dur(i.seconds)}`)));
  else outs.append(el("li", null, "No outages recorded recently."));
  outs.hidden = !open.has(head.dataset.key);
  li.append(outs);
  head.addEventListener("click", () => {
    const k = head.dataset.key, on = !open.has(k);
    on ? open.add(k) : open.delete(k);
    head.setAttribute("aria-expanded", String(on)); outs.hidden = !on;
  });
  return li;
}

// ── Render ────────────────────────────────────────────────────────────────────
function render() {
  const keep = document.activeElement && document.activeElement.dataset ? document.activeElement.dataset.key : null;
  applyLook(view.look);
  const h = view.health;
  $("health").className = `health health-${h.state}`;
  $("healthShape").className = `shape lg sh-${h.state === "empty" ? "empty" : h.state}`;
  $("healthTitle").textContent = h.title;
  $("healthSub").textContent = view.stale ? `Last update ${ago(view.stale.since)} — Boltarr hasn't sent news since ${hm(view.stale.since)}`
    : h.state === "empty" ? "" : `Updated ${ago(view.pushed_at)} · ${view.tz_label}`;
  if (lastTitle !== null && lastTitle !== h.title) $("live").textContent = h.title;      // say it once when it changes
  lastTitle = h.title;

  $("happening").hidden = !view.happening.length;
  $("happeningList").replaceChildren(...view.happening.map(r => itemRow(r, false)));

  $("notices").hidden = !view.notices.length;
  $("notices").replaceChildren(...view.notices.map(n => {
    const c = el("div", `card notice ${n.kind}`);
    c.append(el("div", "notice-title", n.title));
    if (n.body) c.append(el("div", "notice-body", n.body));
    return c;
  }));

  $("groups").replaceChildren(...view.groups.map(g => {
    const s = el("section", "block");
    const t = el("h2", "block-title", g.title + " ");
    t.append(el("span", "muted", "— " + g.summary));
    const ul = el("ul", "card list");
    g.items.forEach(r => ul.append(itemRow(r, true)));
    s.append(t, ul);
    return s;
  }));

  $("upcoming").hidden = !view.upcoming.length;
  $("upcomingList").replaceChildren(...view.upcoming.map(u => {
    const li = el("li", "row");
    const head = el("div", "row-head"); head.append(shape("maint"), el("span", "row-name", u.title));
    const end = sameDay(u.start, u.end) ? hm(u.end) : dayHm(u.end);
    li.append(head, el("div", "row-meta", [`${dayHm(u.start)}–${end}`, u.covers.join(", ")].filter(Boolean).join(" · ")));
    if (u.note) li.append(el("div", "row-meta", u.note));
    return li;
  }));

  $("pastList").replaceChildren(...(view.past.length ? view.past.map(p => {
    const li = el("li", "row");
    li.append(el("div", "row-name", `${p.name} was down for ${dur(p.seconds)}`), el("div", "row-meta", dayHm(p.start)));
    if (p.note) li.append(quote(p.note));
    return li;
  }) : [el("li", "empty-line", "No incidents recently.")]));

  $("footTz").textContent = `Times in ${view.tz_label}${view.tz && view.tz !== view.tz_label ? " (" + view.tz.replace(/_/g, " ") + ")" : ""}`;
  $("footUpdate").hidden = !view.needs_update;
  if (keep) document.querySelector(`.row-head[data-key="${CSS.escape(keep)}"]`)?.focus({ preventScroll: true });
}

// ── Refresh: every minute while the page is visible ──────────────────────────
async function load() {
  try {
    const r = await fetch("/data", { cache: "no-cache" });
    if (!r.ok) throw new Error(r.status);
    view = await r.json();
    fails = 0; lastOk = new Date();
    $("refreshNote").hidden = true;
    render();
  } catch (_) {
    if (++fails >= 2 && lastOk) {
      $("refreshNote").textContent = `Couldn't refresh — showing what was known at ${lastOk.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}.`;
      $("refreshNote").hidden = false;
    }
  }
}
load();
setInterval(() => { if (!document.hidden) load(); }, 60000);
document.addEventListener("visibilitychange", () => { if (!document.hidden) load(); });
