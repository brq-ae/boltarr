// Boltarr — Shared state, API wrapper, boot, sidebar, subnets, scan polling, models, tabs.
// Part of the app split from app.js (F-08); files share globals and load in order (see index.html).

let allHosts        = [];
let graphEdges      = [];
let subnets         = [];
let allServices     = [];
let allDependencies = [];
let allVlans        = [];
let hiddenSubnets   = new Set();
let activeRunId     = null;   // the scan started here (its bar + Stop)
let activeScanSubnet = null;   // subnet whose scan was started here (Subnets page shows Stop)
let pollTimer       = null;
let activeProbeRunId = null;   // a probe has its own bar, Stop and timer (F-34)
let probePollTimer  = null;
let sortCol         = "ip";
let sortDir         = 1;
let filterText      = "";
let classFilterVal  = "";   // "" | static | dynamic | unknown
let currentScanTab  = "run";
let scanProfiles    = [];
let APP_TZ          = "";   // configured IANA timezone (empty = browser-local)
let activeDetailTab = "info";
let currentSvcTab     = "list";
let svcHostFilterVal  = "";
let svcCy             = null;
let pickedContainerIp = null;
let bulkSelectedIps   = new Map();
let svcDetailId       = null;
let svcDetailStatus   = "unknown";
let expandedAliases   = new Set();

// ── Actions ───────────────────────────────────────────────────────────────────
// Replaces inline on…= handlers (F-08 part B) so the CSP can drop 'unsafe-inline'.
// An element names an action with data-click / data-change / data-input, plus
// optional data-args (a JSON array, see dargs()). The action runs with `this` = the
// element. data-self: run only when the click lands on the element itself (modal
// backdrops). data-stop: clicks on it never reach an action on an outer element
// (a checkbox or link inside a clickable row). The nearest action wins, so a button
// inside a clickable row runs only its own. Each app file registers its own
// actions with registerActions().
const ACTIONS = Object.create(null);
function registerActions(map) { Object.assign(ACTIONS, map); }
function dargs(...a) { return escHtml(JSON.stringify(a)); }   // for data-args="…"

// The name to show for a device: the server works it out (short names, S-27, set in
// Settings → General), so the app, the map and the alerts always agree. Export keeps h.hostname.
function hostName(h) { return (h && (h.display_name ?? h.hostname)) || ""; }
function svcHostName(s) { return (s && (s.host_display_name ?? s.hostname)) || ""; }

// F-20: the name the network reports for a host, when it differs from the name
// shown (a hover hint; "" when there's nothing different to show)
function netNameHint(h, shown = hostName(h)) {
  const n = (h && h.net_hostname) || "";
  return n && n !== shown ? n : "";
}
// S-48: in the device panel, a name you set that differs from the network's gets an ⓘ after it
// ("Discovered as: X"); it replaced the dotted underline + hover title. The Hosts table has an
// opt-in "Discovered as" column instead (no ⓘ in table rows).
function netNameTip(h, shown) {
  const n = netNameHint(h, shown);
  return n ? `<button type="button" class="tip tip-name" data-click="tip" aria-expanded="false" aria-label="${escHtml(`About the name ${shown || hostName(h) || h.ip}`)}"
    data-tip-text="${escHtml(`Discovered as: ${n}`)}"></button>` : "";
}

// A host's open ports on all its addresses; a second address's carry `addr` (F-24)
function hostOpenPorts(h) {
  return [...(h.ports || []).filter(p => p.state === "open"),
          ...(h.alias_ports || []).filter(p => p.state === "open")];
}
for (const [type, attr] of [["click", "data-click"], ["change", "data-change"], ["input", "data-input"]]) {
  document.addEventListener(type, e => {
    const el = e.target.closest && e.target.closest(`[${attr}],[data-stop]`);
    if (!el || !el.hasAttribute(attr) || (el.hasAttribute("data-self") && e.target !== el)) return;
    const fn = ACTIONS[el.getAttribute(attr)];
    if (!fn) return console.warn("Boltarr: unknown action", el.getAttribute(attr));
    if (el.tagName === "A") e.preventDefault();
    fn.apply(el, el.dataset.args ? JSON.parse(el.dataset.args) : []);
  });
}

// S-32: something that acts as a button (role="button", e.g. Home's rows) works with Enter and Space too
document.addEventListener("keydown", e => {
  if ((e.key !== "Enter" && e.key !== " ") || e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
  const el = e.target;
  if (!el || el.getAttribute?.("role") !== "button" || !el.hasAttribute("data-click")) return;
  e.preventDefault();
  el.click();
});

// Escape closes the window on top, the same way its own Cancel / close button does
// (so each window's tidy-up still runs). Boxes that use Escape themselves (an
// inline edit, the search box) have already handled it.
document.addEventListener("keydown", e => {
  if (e.key !== "Escape" || e.defaultPrevented) return;
  const open = document.querySelectorAll(".modal-overlay.open");
  const top = open[open.length - 1];
  const close = top && (top.querySelector("[data-esc]") || top.querySelector('[data-click^="close"]'));   // data-esc: a window whose way out isn't "close…"
  if (!close) return;
  e.preventDefault();
  close.click();
});

// Tab stays inside the window on top that is marked aria-modal, like the browser's own popups (S-34)
document.addEventListener("keydown", e => {
  if (e.key !== "Tab") return;
  const open = document.querySelectorAll('.modal-overlay.open [aria-modal="true"]');
  const top = open[open.length - 1];
  if (!top) return;
  const f = _visibleFocusable(top);
  if (!f.length) return;
  const i = f.indexOf(document.activeElement);
  const next = e.shiftKey ? (i <= 0 ? f[f.length - 1] : null) : (i === -1 || i === f.length - 1 ? f[0] : null);
  if (next) { e.preventDefault(); next.focus(); }
});

// ── S-32: every window behaves as a window, whoever opens it ───────────────────────────────
// 17 of 23 windows were opened with classList.add("open") instead of dialogOpen(), so the keyboard
// stayed behind them and a screen reader kept reading the page. One central place now: each
// .modal gets role="dialog" + aria-modal + its title as its name (once, at start), and a watcher
// on every overlay's "open" class moves the keyboard in when it opens (unless the opener already
// put it inside) and back to where you were when it closes. dialogOpen/dialogClose keep working.
const _FOCUSABLE = 'button, input, select, textarea, a[href], summary, [tabindex]:not([tabindex="-1"])';
function _visibleFocusable(root) {
  // shown on screen; where there is no layout at all (tests), "not hidden" is the best we can know
  const layout = document.documentElement.getClientRects().length > 0;
  return [...root.querySelectorAll(_FOCUSABLE)].filter(x => !x.disabled && !x.closest("[hidden], [inert]")
    && (layout ? x.getClientRects().length > 0 : !x.closest('[style*="display:none"], [style*="display: none"]')));
}
let _dlgSeq = 0;
function _wireWindow(overlay) {
  if (overlay._wired) return;
  overlay._wired = true;
  const box = overlay.querySelector(":scope > .modal") || overlay.firstElementChild;
  if (box) {
    if (!box.getAttribute("role")) box.setAttribute("role", "dialog");
    box.setAttribute("aria-modal", "true");
    if (!box.hasAttribute("aria-labelledby") && !box.hasAttribute("aria-label")) {
      const t = box.querySelector(".modal-title, h1, h2, h3");
      if (t) { if (!t.id) t.id = `dlgTitle${++_dlgSeq}`; box.setAttribute("aria-labelledby", t.id); }
    }
  }
  let wasOpen = overlay.classList.contains("open");
  new MutationObserver(() => {
    const open = overlay.classList.contains("open");
    if (open === wasOpen) return;
    wasOpen = open;
    if (open) {
      if (!overlay._back) overlay._back = document.activeElement;        // dialogOpen sets it first
      requestAnimationFrame(() => {                                      // after the opener's own focus()
        if (!overlay.classList.contains("open") || overlay.contains(document.activeElement)) return;
        const f = _visibleFocusable(box || overlay);
        (f.find(x => /^(INPUT|SELECT|TEXTAREA)$/.test(x.tagName) && x.type !== "hidden") || f[0])?.focus();
      });
    } else {
      const back = overlay._back; overlay._back = null;
      const a = document.activeElement;
      if (!a || a === document.body || overlay.contains(a)) {
        if (back && back.isConnected && back.focus) back.focus(); else if (back) _focusPageFallback();
      }
    }
  }).observe(overlay, { attributes: true, attributeFilter: ["class"] });
}
function wireAllWindows() { document.querySelectorAll(".modal-overlay").forEach(_wireWindow); }

// ── S-32: the small ⋮ / ⋯ menus behave like the Columns ▾ menu ─────────────────────────────
// popMenu(menu, btn) after a menu opens: its button says it's open, the keyboard moves to the first
// item, and when the menu closes (however) the button says so. Esc closes it and goes back.
// S-32: "Skip to content" (a button: Boltarr's pages live in the #… part of the address)
function skipToMain() {
  const page = document.querySelector(".tab-panel.active");
  const first = page && _visibleFocusable(page)[0];
  (first || document.getElementById("mainContent"))?.focus();
}
function popMenu(menu, btn) {
  if (!menu || !btn) return;
  btn.setAttribute("aria-expanded", "true");
  if (menu.id) btn.setAttribute("aria-controls", menu.id);
  menu._btn = btn;
  if (!menu._watch) {
    menu._watch = new MutationObserver(() => {
      if (menu.classList.contains("open")) return;
      menu._btn?.setAttribute("aria-expanded", "false");
      if (menu.contains(document.activeElement) || document.activeElement === document.body) menu._btn?.focus();
    });
    menu._watch.observe(menu, { attributes: true, attributeFilter: ["class"] });
  }
  requestAnimationFrame(() => menu.querySelector("button:not([disabled]), a[href], input")?.focus({ preventScroll: true }));
}
document.addEventListener("keydown", e => {
  if (e.key !== "Escape" || e.defaultPrevented) return;
  const m = [...document.querySelectorAll(".svc-menu.open, .more-wrap .col-menu.open")].pop();
  if (!m) return;
  e.preventDefault();
  m.classList.remove("open");          // the watcher puts the keyboard back on its button
});
wireAllWindows();

// ── S-32: every label names its box ─────────────────────────────────────────────────────────
// ~180 labels sat next to their input without for=, so a screen reader said "edit text" and a
// click on the label did nothing. Link each label (not already linked, not wrapping its box) to
// the first box after it in the same row. If the label holds an ⓘ, the box is named by the
// label's words only (aria-labelledby), so it isn't read as "Subnet, What is Subnet?".
let _lblSeq = 0;
const _BOX = "input:not([type=hidden]):not([type=button]):not([type=submit]), select, textarea";
function labelFields(root = document) {
  // fast on a Pi / phone: one pass, and each label only looks at the elements right after it
  const taken = new Set([...root.querySelectorAll("label[for]")].map(l => l.htmlFor));
  root.querySelectorAll("label:not([for])").forEach(l => {
    const own = l.querySelector(_BOX);
    if (own) { _cleanLabelName(l, own); return; }                  // wraps its box
    let after = null;
    for (let n = l.nextElementSibling; n && !after; n = n.nextElementSibling) {
      if (n.tagName === "LABEL") break;                            // the next label's box isn't ours
      after = n.matches(_BOX) ? n : n.querySelector(_BOX);
    }
    if (!after || (after.id && taken.has(after.id)) || after.closest("label")
        || after.hasAttribute("aria-label") || after.hasAttribute("aria-labelledby")) return;
    if (!after.id) after.id = `fld${++_lblSeq}`;
    taken.add(after.id);
    l.htmlFor = after.id;
    _cleanLabelName(l, after);
  });
  root.querySelectorAll("label[for]").forEach(l => { if (l.querySelector(".tip")) { const b = document.getElementById(l.htmlFor); if (b) _cleanLabelName(l, b); } });
}
function _cleanLabelName(l, box) {
  if (!l.querySelector(".tip") || box.hasAttribute("aria-labelledby")) return;
  let words = l.querySelector(":scope > .lbl-words");
  if (!words) {
    words = document.createElement("span");
    words.className = "lbl-words";
    words.id = `lblw${++_lblSeq}`;
    const move = [...l.childNodes].filter(n => !(n.nodeType === 1 && (n.classList.contains("tip") || n.matches(_BOX))));
    if (!move.length) return;
    l.insertBefore(words, move[0]);                  // where the words were: a tick box stays first
    move.forEach(n => words.appendChild(n));
  }
  box.setAttribute("aria-labelledby", words.id);
}
labelFields();

// A window opens with focus inside it, and gives focus back to where you were when it closes (S-34)
function dialogOpen(overlay, focusEl) {
  overlay._back = document.activeElement;
  overlay.classList.add("open");
  focusEl.focus();
}
function dialogClose(overlay) {
  overlay.classList.remove("open");
  const back = overlay._back; overlay._back = null;
  if (back && back.isConnected && back.focus) back.focus();
  else if (back) _focusPageFallback();          // S-32: the button you came from was redrawn: back to the page
}
function _focusPageFallback() {
  const panel = document.querySelector("#hostDetail.open, #svcDetailPanel.open");
  const target = panel ? _visibleFocusable(panel)[0] : document.getElementById("topbarTitle");
  target?.focus({ preventScroll: true });
}

// ── Ask window (S-34) ─────────────────────────────────────────────────────────
// Boltarr's own "Are you sure?" instead of the browser's confirm()/prompt(): it matches
// the app, and the browser's "don't allow this page to create dialogs" can't silently
// turn every answer into No. askConfirm resolves true/false, askText the text or null.

let _ask = null;   // { resolve, input } while the window is open

function _askOpen(title, { text = "", button = "OK", danger = false, input = null, cancel = true, tick = null } = {}) {
  if (_ask) _askDone(null);   // a new question replaces one still open
  const $ = id => document.getElementById(id);
  $("askTitle").textContent = title;
  $("askText").textContent = text;
  $("askCancel").hidden = !cancel;
  const box = $("askInput"), ok = $("askOk");
  box.hidden = !input; box.value = (input && input.value) || ""; box.placeholder = (input && input.placeholder) || "";
  box.type = (input && input.type) || "text";                         // S-42: "password" for the re-ask
  box.autocomplete = box.type === "password" ? "current-password" : "off";
  ok.textContent = button;
  ok.className = "btn " + (danger ? "btn-danger" : "btn-primary");
  $("askTickRow").hidden = !tick;                                     // S-58: one optional tick ("also remove copies…")
  $("askTick").checked = !!(tick && tick.checked);
  $("askTickText").textContent = (tick && tick.label) || "";
  return new Promise(resolve => {
    _ask = { resolve, input: !!input };
    dialogOpen($("askModal"), input ? box : danger ? $("askCancel") : ok);   // a delete starts on Cancel
  });
}
function _askDone(answer) {
  if (!_ask) return;
  const { resolve } = _ask; _ask = null;
  dialogClose(document.getElementById("askModal"));
  resolve(answer);
}
function askConfirm(title, opts) { return _askOpen(title, opts).then(a => a === true); }
// The same, with one tick box: resolves { ok, ticked }.
function askConfirmTick(title, opts) {
  return _askOpen(title, opts).then(a => ({ ok: a === true, ticked: document.getElementById("askTick").checked }));
}
function askText(title, opts = {}) { return _askOpen(title, { ...opts, input: opts.input || {} }).then(a => typeof a === "string" ? a : null); }
// A message with only OK (S-34 step 2), for something that failed or needs reading:
// tell("Couldn't save the service", e.message). Resolves when it's closed.
function tell(title, text = "") { crumb(`${title}${text ? ": " + text : ""}`); return _askOpen(title, { text, cancel: false }).then(() => {}); }

// A problem with what's typed in a form, shown in red inside that form (S-34 step 2), not in
// a window: the form stays open and the field to fix gets the cursor. Gone as soon as you
// change something in the form, or close it. formMsg(fieldId, "") clears it.
function formMsg(fieldId, msg) {
  const field = document.getElementById(fieldId);
  if (!field) { if (msg) tell(msg); return; }
  const scope = field.closest(".modal, .set-card, .detail-tab-panel, #svcTopoToolbar, #svcDetailPanel") || field.parentElement;
  let el = scope.querySelector(".form-msg");
  if (!el) {
    if (!msg) return;
    el = document.createElement("div");
    el.className = "form-msg";
    el.setAttribute("role", "alert");          // screen readers read it out
    el.id = `formMsg${++_lblSeq}`;
    const clear = () => {                      // S-32: the field stops being marked wrong too
      el.textContent = "";
      scope.querySelectorAll('[aria-invalid="true"]').forEach(f => {
        f.removeAttribute("aria-invalid");
        const ids = (f.getAttribute("aria-describedby") || "").split(" ").filter(x => x && x !== el.id);
        ids.length ? f.setAttribute("aria-describedby", ids.join(" ")) : f.removeAttribute("aria-describedby");
      });
    };
    scope.addEventListener("input", clear); scope.addEventListener("change", clear);
    const overlay = scope.closest(".modal-overlay");
    if (overlay) new MutationObserver(() => { if (!overlay.classList.contains("open")) clear(); })
      .observe(overlay, { attributes: true, attributeFilter: ["class"] });
  }
  // Where: under a one-line form; above the buttons of the part of the window the field is in;
  // else under the field's row.
  const line = field.closest(".add-port-form, #linkHostsForm, .svc-detail-header");
  let spot = null;
  for (let n = field.parentElement; !line && n && scope.contains(n); n = n.parentElement) {
    const act = n.querySelector(":scope > .modal-actions") || n.querySelector(".modal-actions");
    if (act) { spot = act.parentElement === n ? () => act.before(el) : () => n.append(el); break; }
  }
  if (line) line.after(el); else if (spot) spot(); else (field.closest(".form-row") || field).after(el);
  el.textContent = msg;
  if (msg) {                                   // S-32: the message is tied to the field it's about
    field.setAttribute("aria-invalid", "true");
    const ids = new Set((field.getAttribute("aria-describedby") || "").split(" ").filter(Boolean));
    ids.add(el.id);
    field.setAttribute("aria-describedby", [...ids].join(" "));
    field.focus();
  }
}

function askOk() { _askDone(_ask && _ask.input ? document.getElementById("askInput").value : true); }
function closeAsk() { _askDone(null); }
document.addEventListener("keydown", e => { if (e.key === "Enter" && e.target.id === "askInput") { e.preventDefault(); askOk(); } });

// ── API ───────────────────────────────────────────────────────────────────────

// Every same-origin request carries X-Boltarr (the server refuses changes
// without it, which blocks forged requests from other sites), and a 401 means
// the login expired — go to the login page. Wraps window.fetch so graph.js and
// chat.js are covered too.
(() => {
  const realFetch = window.fetch.bind(window);
  window.fetch = async (input, opts = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url, location.href);
    if (url.origin === location.origin) {
      opts = { ...opts, headers: new Headers(opts.headers || {}) };
      opts.headers.set("X-Boltarr", "1");
    }
    const r = await realFetch(input, opts);
    if (r.status === 401 && url.origin === location.origin && url.pathname.startsWith("/api/")
        && !url.pathname.startsWith("/api/auth/")) {
      location.href = "/login.html" + (navValid(location.hash) ? location.hash : "");   // come back to this page
    }
    return r;
  };
})();

// All top lines share one strip (Bundle 2 round 2). S-01 top-lines debate: the strip sits IN the page,
// under the top bar, and pushes the page down; windows and the phone device panel sit above it, so it
// never covers them. One line shows at a time (most serious first), the rest fold into "N more ▾".
// A line that turns up while you're busy waits until you change page or stop touching for 2 s.
function bannerStack() {
  let s = document.getElementById("bannerStack");
  if (!s) {
    s = document.createElement("div"); s.id = "bannerStack"; s.className = "banner-stack folded";
    s.setAttribute("aria-label", "Notices");
    (document.querySelector(".content") || document.body).prepend(s);
    _stripObs = new MutationObserver(_stripArrange);
    _stripObs.observe(s, { childList: true });
  }
  return s;
}
const _STRIP_RANK = [".alerts-broken-banner.banner-red", ".alerts-broken-banner", ".addr-grace-banner", ".restored-banner"];
let _stripBusy = false, _lastInput = 0, _stripObs = null;
const _bootAt = Date.now();
["pointerdown", "keydown", "wheel", "touchstart"].forEach(t => document.addEventListener(t, () => { _lastInput = Date.now(); }, { capture: true, passive: true }));
function _stripRank(el) { const i = _STRIP_RANK.findIndex(sel => el.matches(sel)); return i < 0 ? 9 : i; }
function _stripArrange(muts) {
  if (_stripBusy) return;
  _stripBusy = true;
  try {
    const s = document.getElementById("bannerStack");
    // a line added while you're busy waits (never moves the page under your finger)
    for (const m of muts || []) for (const n of m.addedNodes) {
      if (n.classList?.contains("restored-banner") && Date.now() - _bootAt > 3000 && Date.now() - _lastInput < 2000) {
        n.dataset.held = "1";
        _stripRelease();
      }
    }
    const now = [...s.querySelectorAll(":scope > .restored-banner")];
    const lines = [...now].sort((a, b) => _stripRank(a) - _stripRank(b));
    if (lines.some((l, i) => l !== now[i])) lines.forEach(l => s.appendChild(l));   // move only when the order is wrong
    const shown = lines.filter(l => !l.dataset.held);
    shown.forEach((l, i) => l.classList.toggle("strip-extra", i > 0));
    let more = s.querySelector(":scope > .strip-more");
    if (shown.length > 1) {
      if (!more) { more = document.createElement("button"); more.type = "button"; more.className = "strip-more"; more.dataset.click = "toggleStrip"; }
      if (s.lastElementChild !== more) s.appendChild(more);
      const open = !s.classList.contains("folded");
      more.textContent = open ? "Show fewer ▴" : `${shown.length - 1} more notice${shown.length > 2 ? "s" : ""} ▾`;
      more.setAttribute("aria-expanded", String(open));
    } else more?.remove();
  } finally {
    _stripObs?.takeRecords();                 // our own moves above must not wake the watcher again
    _stripBusy = false;
  }
}
let _stripTimer = null;
function _stripRelease(now = false) {
  clearTimeout(_stripTimer);
  const s = document.getElementById("bannerStack");
  if (!s || !s.querySelector("[data-held]")) return;
  if (now || Date.now() - _lastInput >= 2000) {
    s.querySelectorAll("[data-held]").forEach(l => delete l.dataset.held);
    _stripArrange();
  } else _stripTimer = setTimeout(() => _stripRelease(), 500);
}
function toggleStrip() { bannerStack().classList.toggle("folded"); _stripArrange(); }
// The map keeps the right size when the strip changes the page's height (no re-layout, devices stay put)
if (window.ResizeObserver) {
  let _rz = 0;
  new ResizeObserver(() => {
    if (_rz) return;
    _rz = requestAnimationFrame(() => {
      _rz = 0;
      try { if (typeof cy !== "undefined" && cy) cy.resize(); } catch (_) {}
      try { if (typeof svcCy !== "undefined" && svcCy) svcCy.resize(); } catch (_) {}
    });
  }).observe(document.querySelector(".content") || document.body);
}

// ── Polish bundle (S-41): swipe a top line or a pop-up message away on a phone ──
// Right or up, like iPhone notifications: it follows the finger, goes past ~1/3 of its width
// (or a short flick up) and does exactly what its own button does (× = hidden for an hour,
// Not now = 30 days, Got it). A line without a dismiss button can't be swiped away. Touch only;
// the buttons stay for mouse, keyboard and screen readers. Reduce Motion: no sliding.
const _SWIPE_BTN = '[data-click="hideAlertsBanner"], [data-click="snoozeNoPwBanner"], [data-click="dismissLevelNote"], [data-click="dismissParent"]';
function _swipeTarget(el) {
  const toast = el.closest?.("#_toast.toast-show");
  if (toast) return { el: toast, done: () => { clearTimeout(toast._hide); _toastHide(toast); } };
  const bar = el.closest?.("#bannerStack .restored-banner");
  const btn = bar?.querySelector(_SWIPE_BTN);
  return btn ? { el: bar, done: () => btn.click() } : null;
}
document.addEventListener("pointerdown", e => {
  if (e.pointerType !== "touch") return;
  const t = _swipeTarget(e.target);
  if (!t) return;
  const el = t.el, x0 = e.clientX, y0 = e.clientY, w = el.offsetWidth || 300;
  const calm = matchMedia("(prefers-reduced-motion: reduce)").matches;
  let dx = 0, dy = 0, dir = null;
  const move = ev => {
    if (ev.pointerId !== e.pointerId) return;
    dx = ev.clientX - x0; dy = ev.clientY - y0;
    if (!dir && Math.hypot(dx, dy) > 10) dir = Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? "right" : null) : (dy < 0 ? "up" : null);
    if (!dir || calm) return;
    const d = dir === "right" ? Math.max(0, dx) : Math.max(0, -dy);
    el.style.transition = "none";
    el.style.transform = dir === "right" ? `translateX(${d}px)` : `translateY(${-d}px)`;
    el.style.opacity = String(Math.max(0.2, 1 - d / w));
  };
  const end = ev => {
    if (ev.pointerId !== e.pointerId) return;
    document.removeEventListener("pointermove", move); document.removeEventListener("pointerup", end); document.removeEventListener("pointercancel", end);
    const gone = ev.type === "pointerup" && (dir === "right" ? dx > w / 3 : dir === "up" ? -dy > 40 : false);
    if (dir) {                                     // a swipe isn't a tap (only the click that ends it)
      const until = Date.now() + 400;
      document.addEventListener("click", c => { if (c.isTrusted && Date.now() < until) { c.stopPropagation(); c.preventDefault(); } }, { capture: true, once: true });
    }
    const reset = () => { el.style.transition = el.style.transform = el.style.opacity = ""; };
    if (!gone) {
      if (calm) return reset();
      el.style.transition = "transform .25s cubic-bezier(.2,.9,.3,1.2), opacity .25s";
      el.style.transform = ""; el.style.opacity = "";
      return setTimeout(reset, 260);
    }
    if (calm) { reset(); return t.done(); }
    el.style.transition = "transform .18s ease-out, opacity .18s";
    el.style.transform = dir === "right" ? `translateX(${w}px)` : "translateY(-120%)";
    el.style.opacity = "0";
    setTimeout(() => { t.done(); reset(); }, 180);
  };
  document.addEventListener("pointermove", move); document.addEventListener("pointerup", end); document.addEventListener("pointercancel", end);
}, { passive: true });

// ── Bundle 2: what happened just before a failure, and failures only the browser sees ──
// The last 10 messages that popped up are kept (in memory) and sent with a recorded failure,
// so a bug report shows the steps that led to it. Success messages are never stored on their own.
const _crumbs = [];
function crumb(text) {
  const t = new Date().toTimeString().slice(0, 8);
  _crumbs.push(`${t} ${String(text || "").slice(0, 160)}`);
  if (_crumbs.length > 10) _crumbs.shift();
}
const _reported = {};
function reportProblem(title, detail = "") {
  const now = Date.now();
  if (_reported[title] && now - _reported[title] < 60000) return;     // once a minute per kind
  _reported[title] = now;
  fetch("/api/problems", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ title, detail: String(detail).slice(0, 1000), where: (document.querySelector(".tab-panel.active")?.id || "").replace("panel-", ""),
                           context: _crumbs.slice() }) })
    .then(() => window.refreshProblemCount?.()).catch(() => {});
}
window.addEventListener("error", e => {
  if (!e.message || !e.filename) return;                                  // "Script error." etc.
  try { const u = new URL(e.filename, location.href);                     // only Boltarr's own files —
        if (u.origin !== location.origin || !u.pathname.startsWith("/js/")) return; } catch (_) { return; }   // not browser add-ons
  reportProblem("A part of the page failed", `${e.message} (${String(e.filename || "").split("/").pop()}:${e.lineno || "?"})`);
});
window.addEventListener("unhandledrejection", e => {
  const m = (e.reason && (e.reason.message || String(e.reason))) || "unknown";
  if (/^Failed to fetch|NetworkError|Load failed|ResizeObserver|extension/i.test(m)) return;   // api() reports fetch failures itself
  reportProblem("A part of the page failed", m);
});

// S-42: Boltarr asks for your password again before the few things you can't undo (Restore,
// factory reset, a backup without a password, reverse proxies / login service, new API keys).
// One re-typed password unlocks them for 5 minutes. Signed in through a login service, you
// type CONFIRM instead (Boltarr never sees that password). Resolves to extra headers, or null.
async function confirmRisky(kind) {
  if (kind === "word") {
    const w = await askText("Type CONFIRM to go ahead", { text: "This can't be undone, so Boltarr checks it's really you.",
      button: "Go ahead", input: { placeholder: "CONFIRM" } });
    return w && w.trim().toUpperCase() === "CONFIRM" ? { "X-Boltarr-Confirm": "CONFIRM" } : null;
  }
  let note = "";
  for (;;) {
    const pw = await askText("Type your password again", {
      text: (note ? note + "\n\n" : "") + "This can't be undone, so Boltarr checks it's really you. You won't be asked again for 5 minutes.",
      button: "Continue", input: { type: "password", placeholder: "Your Boltarr password" } });
    if (pw === null) return null;
    const r = await fetch("/api/auth/confirm", { method: "POST", headers: { "Content-Type": "application/json" },
                                                 body: JSON.stringify({ password: pw }) });
    if (r.ok) return {};
    note = "⚠ " + apiErrorText(await r.text());
  }
}
// fetch() that answers Boltarr's "type your password again" (428) once, then tries again
async function fetchConfirmed(path, opts = {}) {
  const r = await fetch(path, opts);
  if (r.status !== 428) return r;
  const extra = await confirmRisky(r.headers.get("x-boltarr-confirm"));
  if (!extra) throw Object.assign(new Error("Cancelled — nothing was changed"), { cancelled: true });
  return fetch(path, { ...opts, headers: { ...(opts.headers || {}), ...extra } });
}

async function api(method, path, body) {
  const opts = { method, headers: {} };
  if (body !== undefined) {
    opts.headers["Content-Type"] = "application/json";
    opts.body = JSON.stringify(body);
  }
  let r;
  try { r = await fetchConfirmed(path, opts); }
  catch (e) {                                   // no answer at all (a cancelled re-ask isn't a failure)
    if (!e.cancelled && !String(path).startsWith("/api/problems")) reportProblem("Boltarr didn't answer", `${method} ${String(path).split("?")[0]}: ${e.message}`);
    throw e;
  }
  if (r.status >= 500 && !String(path).startsWith("/api/problems"))   // Boltarr failed (not your typing)
    reportProblem(`Boltarr failed a request (${r.status})`, `${method} ${String(path).split("?")[0]}`);
  if (!r.ok) throw new Error(apiErrorText(await r.text()));
  const text = await r.text();          // 204 "done" answers have no body
  return text ? JSON.parse(text) : null;
}

// Refresh the screen after a change that worked. If only this refresh fails, say so:
// the change was made, so it must not look like an error (F-45). Keep the change itself
// outside, so a failed change still shows its own error.
async function refreshAfterSave(fn) {
  try { await fn(); }
  catch (_) { showToast("Done, but couldn't refresh the page. Refresh to see the change.", 10000); }
}

// FastAPI errors arrive as {"detail": "..."} or a list of field errors — show
// the readable part, not the raw JSON.
function apiErrorText(text) {
  try {
    const d = JSON.parse(text).detail;
    if (typeof d === "string") return d;
    if (Array.isArray(d)) return d.map(x => {
      const where = (x.loc || []).slice(1).join(".");
      const msg = String(x.msg || "").replace(/^Value error, /, "");
      return where ? `${where}: ${msg}` : msg;
    }).join("\n");
  } catch (_) {}
  return text;
}

// S-01: the map's drawing library (372 KB) loads the first time a map is drawn, not at start-up,
// so Boltarr opens faster (Home doesn't need it). Same file as before, from /vendor (CSP 'self').
let _cyLoading = null;
function ensureCytoscape() {
  if (window.cytoscape) return Promise.resolve();
  return _cyLoading || (_cyLoading = new Promise((ok, fail) => {
    const s = document.createElement("script");
    s.src = "/vendor/cytoscape.min.js";
    s.onload = () => ok();
    s.onerror = () => { _cyLoading = null; fail(new Error("Couldn't load the map")); };
    document.head.appendChild(s);
  }));
}

// ── Device types: the ONE list in the browser (types debate; same as backend/device_types.py, a test
// keeps them equal). "always" = Boltarr expects it on all the time (offline = listed on Home);
// "comes" = offline is normal daily life (its alerts, if on, are unchanged).
const DEVICE_TYPE_INFO = [
  ["router", "Router", "always"], ["gateway", "Gateway", "always"], ["modem", "Modem (internet box)", "always"],
  ["firewall", "Firewall", "always"], ["switch", "Switch", "always"], ["unmanaged-switch", "Switch (simple, no settings)", "always"],
  ["ap", "Access point (Wi-Fi)", "always"], ["server", "Server", "always"], ["nas", "NAS (storage)", "always"],
  ["vm", "VM (virtual machine)", "always"], ["container", "Container", "always"], ["camera", "Camera (wired, always on)", "always"],
  ["ups", "UPS (battery backup)", "always"], ["hub", "Hub (smart-home bridge)", "always"],
  ["pc", "PC", "comes"], ["workstation", "Workstation", "comes"], ["laptop", "Laptop", "comes"], ["phone", "Phone", "comes"],
  ["tablet", "Tablet", "comes"], ["tv", "TV / media player", "comes"], ["console", "Game console", "comes"],
  ["printer", "Printer", "comes"], ["iot", "Smart home (plugs, bulbs, sensors)", "comes"], ["unknown", "Unknown", "comes"],
];
const DEVICE_TYPES = DEVICE_TYPE_INFO.map(t => t[0]);
function deviceTypeLabel(t) { return (DEVICE_TYPE_INFO.find(x => x[0] === t) || [t, t || "unknown"])[1]; }
// <option>s in two headed groups, so the rule is visible where you pick the type
function deviceTypeOptions(selected) {
  const grp = (g, title) => `<optgroup label="${title}">${DEVICE_TYPE_INFO.filter(x => x[2] === g).map(([k, l]) =>
    `<option value="${k}"${k === (selected || "unknown") ? " selected" : ""}>${escHtml(l)}</option>`).join("")}</optgroup>`;
  return grp("always", "Always on — listed on Home if offline") + grp("comes", "Comes and goes — offline is normal");
}
function deviceTypeHint(t) {
  if (!t || t === "unknown") return "Unknown: counts as always on if it has a fixed address. Pick a type so Boltarr knows.";
  return (DEVICE_TYPE_INFO.find(x => x[0] === t) || [])[2] === "always"
    ? "Boltarr expects this to be on all the time: it's listed on Home if it's offline."
    : "Offline is normal for this type: never listed as a problem. You still get its alerts.";
}

// ── Boot ──────────────────────────────────────────────────────────────────────

let _bootDataIn = false;          // S-01: the map (start page or bookmark) waits for the data (F-13)
async function boot() {
  navStart();                                  // Bundle 2: open the page in the address (bookmark / refresh)
  if (document.getElementById("panel-home")?.classList.contains("active")) window.loadHome?.();   // S-01: first, on its own
  // Hooked up first, so they work while start-up is still loading (F-43)
  document.getElementById("backupForm").addEventListener("submit", doBackup);
  document.getElementById("restorePwBox").addEventListener("submit", e => {
    e.preventDefault();
    _checkRestoreFile(document.getElementById("restorePw").value);
  });
  // The AI model list can be slow (it asks the AI provider), so it loads in the
  // background instead of holding up the first screen.
  loadModels();
  try {
    await Promise.all([loadAppTz(), loadSubnets(), loadHosts(), loadServicesData(), loadVlans(), loadScanProfiles()]);
    _bootDataIn = true;
    renderHostsTable();
    await loadScans();
    // The page opens on Topology. Draw the map now that the data is in, but only if you are
    // still there: never pull you off a page you picked while this loaded (F-43).
    if (document.getElementById("panel-topology").classList.contains("active")) loadGraph();
  } catch (_) {
    // One failed load must not leave the page half started (F-44)
    showToast("Couldn't load everything. Refresh the page to try again.", 10000);
  } finally {
    _bootDataIn = true;                       // a failed load must not leave the map unable to draw later
    showRestoredBanner();
    loadLoginState();
    api("GET", "/api/version").then(d => {
      const el = document.getElementById("appVersion");
      if (el && d.version) el.textContent = "v" + d.version;
    }).catch(() => {});
  }
}

// ── Sidebar ───────────────────────────────────────────────────────────────────

// S-32: on a phone (narrow screen) the closed menu is off-screen, so it's inert — out of the Tab
// order and not read. ☰ says whether it's open; opening puts the keyboard in it, Esc closes it.
const _phoneMenu = window.matchMedia ? window.matchMedia("(max-width: 799px)") : { matches: false };
function _syncSidebar() {
  const sb = document.getElementById("sidebar"), open = sb.classList.contains("open");
  sb.inert = !!_phoneMenu.matches && !open;
  document.getElementById("menuBtn")?.setAttribute("aria-expanded", String(open && !!_phoneMenu.matches));
}
function toggleSidebar() {
  const sb = document.getElementById("sidebar");
  if (sb.classList.contains("open")) return closeSidebar();
  sb.classList.add("open");
  document.getElementById("sidebarOverlay").classList.add("visible");
  _syncSidebar();
  if (_phoneMenu.matches) requestAnimationFrame(() => (sb.querySelector(".sidebar-nav-item.active") || sb.querySelector("button"))?.focus());
}
function closeSidebar() {
  const sb = document.getElementById("sidebar"), wasIn = sb.contains(document.activeElement);
  sb.classList.remove("open");
  document.getElementById("sidebarOverlay").classList.remove("visible");
  _syncSidebar();
  if (wasIn && _phoneMenu.matches) document.getElementById("menuBtn")?.focus();
}
document.addEventListener("keydown", e => {
  if (e.key !== "Escape" || e.defaultPrevented || !_phoneMenu.matches) return;
  if (!document.getElementById("sidebar")?.classList.contains("open") || document.querySelector(".modal-overlay.open")) return;
  e.preventDefault();
  closeSidebar();
});
_phoneMenu.addEventListener?.("change", _syncSidebar);
if (document.getElementById("sidebar")) _syncSidebar(); else document.addEventListener("DOMContentLoaded", _syncSidebar);

// ── Subnets ───────────────────────────────────────────────────────────────────

async function loadSubnets() {
  subnets = await api("GET", "/api/subnets");
  window.subnets = subnets;
  hiddenSubnets = new Set(subnets.filter(s => s.map_hidden).map(s => s.id));   // saved per subnet
  levelInUse("dhcp", subnets.some(s => s.dhcp_start && s.dhcp_end));
  renderSubnetList();
  loadSubnetSummary();
}

function toggleSubnetVisibility(subnetId) {
  const hide = !hiddenSubnets.has(subnetId);
  if (hide) hiddenSubnets.add(subnetId); else hiddenSubnets.delete(subnetId);
  renderSubnetList();
  if (typeof applySubnetVisibility === "function") applySubnetVisibility();
  api("PUT", `/api/subnets/${subnetId}`, { map_hidden: hide }).catch(() => {});   // remembered after a reload
}

// Delete subnet window (S-33). Its devices stay unless you tick the box; the server
// lists only devices in no other subnet, so a device another subnet still covers stays.
let _delSubnet = null;   // { id, ips } of the subnet the window is open for

async function deleteSubnet(id, name) {
  const n = (subnetSummary[id] || {}).schedules || 0;
  const scheds = n ? ` and its ${n} scan schedule${n === 1 ? "" : "s"}` : "";
  _delSubnet = { id, ips: [] };
  document.getElementById("delSubnetTitle").textContent = `Delete subnet "${name}"?`;
  document.getElementById("delSubnetText").textContent =
    `The subnet entry, its scan history${scheds} are deleted. Its devices stay in Boltarr unless you tick the box below.`;
  const row = document.getElementById("delSubnetHostsRow"), box = document.getElementById("delSubnetHosts");
  row.hidden = true; box.checked = false;
  _delSubnetBtnText();
  document.getElementById("delSubnetBtn").disabled = false;
  const win = document.getElementById("delSubnetModal");
  dialogOpen(win, win.querySelector('[data-click="closeDeleteSubnet"]'));
  try {
    const { ips } = await api("GET", `/api/subnets/${id}/own-hosts`);
    if (!_delSubnet || _delSubnet.id !== id || !ips.length) return;   // closed, or nothing to offer
    _delSubnet.ips = ips;
    document.getElementById("delSubnetHostsLabel").textContent =
      `Also delete the ${ips.length} device${ips.length === 1 ? "" : "s"} only in this subnet, with their ports, links, services and notes. This can't be undone.`;
    row.hidden = false;
  } catch (_) { /* no tick box: the subnet can still be deleted on its own */ }
}

function _delSubnetBtnText() {
  const n = document.getElementById("delSubnetHosts").checked ? _delSubnet.ips.length : 0;
  document.getElementById("delSubnetBtn").textContent =
    n ? `Delete subnet and ${n} device${n === 1 ? "" : "s"}` : "Delete subnet";
}

function closeDeleteSubnet() {
  dialogClose(document.getElementById("delSubnetModal"));
  _delSubnet = null;
}

async function confirmDeleteSubnet() {
  const { id, ips: own } = _delSubnet;
  const ips = document.getElementById("delSubnetHosts").checked ? own : [];
  const btn = document.getElementById("delSubnetBtn");
  btn.disabled = true;
  try { await api("DELETE", `/api/subnets/${id}`); }
  catch (e) { btn.disabled = false; return tell("Couldn't delete the subnet", e.message); }
  closeDeleteSubnet();
  subnets = subnets.filter(s => s.id !== id);
  hiddenSubnets.delete(id);
  renderSubnetList();
  if (!ips.length) return;
  try { await api("DELETE", "/api/hosts", { ips }); }
  catch (e) { return tell("The subnet was deleted, but its devices couldn't be", e.message); }
  await refreshAfterSave(async () => { await loadHosts(); renderHostsTable(); await loadGraph(); });
  showToast(`Deleted the subnet and ${ips.length} device${ips.length === 1 ? "" : "s"}`);
}

function _subnetFields(s) {
  document.getElementById("subnetEditId").value    = s ? s.id : "";
  document.getElementById("subnetName").value      = s ? (s.name || "") : "";
  document.getElementById("subnetCidr").value      = s ? (s.cidr || "") : "";
  document.getElementById("subnetDesc").value      = s ? (s.description || "") : "";
  document.getElementById("subnetDhcpStart").value = s ? (s.dhcp_start || "") : "";
  document.getElementById("subnetDhcpEnd").value   = s ? (s.dhcp_end || "") : "";
  _setLeaseField(s ? s.dhcp_lease_s : null, s ? s.dhcp_lease_src : null);
  const note = document.getElementById("subnetLeaseNote");
  note.hidden = true; note.className = "note"; note.textContent = "";
  document.getElementById("subnetLeaseRow").classList.toggle("lvl-inuse", !!(s && s.dhcp_lease_s));   // yours stays in view
  document.getElementById("subnetModalTitle").textContent = s ? "Edit Subnet" : "Add Subnet";
  document.getElementById("subnetSaveBtn").textContent    = s ? "Save" : "Add Subnet";
}

function openAddSubnet() {
  closeSidebar();
  _subnetFields(null);
  document.getElementById("subnetModal").classList.add("open");
  setTimeout(() => document.getElementById("subnetName").focus(), 50);
}
function openEditSubnet(id) {
  const s = subnets.find(x => x.id === id);
  if (!s) return;
  closeSidebar();
  _subnetFields(s);
  document.getElementById("subnetModal").classList.add("open");
}
function closeAddSubnet() {
  document.getElementById("subnetModal").classList.remove("open");
  document.getElementById("subnetLeaseRow").classList.remove("lvl-inuse");   // "in use" was for that network only
}
// S-55: the network's DHCP lease time. Blank = 24 h assumed (what Boltarr did before). "Ask the router"
// fills the field from the router's own answer; nothing is saved until you press Save.
let _leaseSrc = "typed";
const _LEASE_CHOICES = ["3600", "7200", "43200", "86400", "604800"];
function _setLeaseField(seconds, src) {
  const sel = document.getElementById("subnetLease"), hrs = document.getElementById("subnetLeaseHours");
  const v = seconds ? String(seconds) : "";
  const other = !!v && !_LEASE_CHOICES.includes(v);
  sel.value = other ? "other" : v;
  hrs.value = other ? String(Math.round(seconds / 360) / 10) : "";
  hrs.hidden = !other;
  document.getElementById("subnetLeaseUnit").hidden = !other;
  _leaseSrc = src || "typed";
}
function subnetLeaseChanged() {
  const other = document.getElementById("subnetLease").value === "other";
  document.getElementById("subnetLeaseHours").hidden = !other;
  document.getElementById("subnetLeaseUnit").hidden = !other;
  if (other) document.getElementById("subnetLeaseHours").focus();
  _leaseSrc = "typed";
}
// seconds, null (not set) or false (an "Other" value that isn't a number of hours ≥ 1)
function _leaseValue() {
  const v = document.getElementById("subnetLease").value;
  if (!v) return null;
  if (v !== "other") return parseInt(v, 10);
  const h = parseFloat(document.getElementById("subnetLeaseHours").value);
  return h >= 1 && h <= 8760 ? Math.round(h * 3600) : false;
}
function _leaseWords(s) {
  return s % 86400 === 0 ? `${s / 86400} day${s === 86400 ? "" : "s"}` : `${Math.round(s / 360) / 10} hour${s === 3600 ? "" : "s"}`;
}
async function askRouterLease() {
  const btn = document.getElementById("subnetAskRouter"), note = document.getElementById("subnetLeaseNote");
  const cidr = document.getElementById("subnetCidr").value.trim();
  if (!cidr) return formMsg("subnetCidr", "Enter the subnet's address range first.");
  btn.disabled = true; btn.textContent = "Asking…";
  note.hidden = false; note.className = "note"; note.textContent = "Asking the router (about 10 seconds)…";
  try {
    const r = await api("POST", "/api/subnets/ask-router", {
      cidr, dhcp_start: document.getElementById("subnetDhcpStart").value.trim() || null,
      dhcp_end: document.getElementById("subnetDhcpEnd").value.trim() || null });
    const parts = [];
    if (r.ok) {
      _setLeaseField(r.lease_s, "detected");
      parts.push(`Your router says ${_leaseWords(r.lease_s)}. Press Save to keep it.`);
    } else parts.push(r.note);
    if (r.two_servers) parts.push(`Two DHCP servers answered (${r.servers.join(", ")}). Usually only one should hand out addresses — check that only your router does.`);
    note.className = r.two_servers ? "note warn" : "note";
    note.textContent = parts.join(" ");
  } catch (e) {
    note.className = "note warn"; note.textContent = "Couldn't ask the router: " + e.message;
  } finally { btn.disabled = false; btn.textContent = "Ask the router"; }
}

async function saveSubnet() {
  const id   = document.getElementById("subnetEditId").value;
  const name = document.getElementById("subnetName").value.trim();
  const cidr = document.getElementById("subnetCidr").value.trim();
  const desc = document.getElementById("subnetDesc").value.trim();
  const dhcp_start = document.getElementById("subnetDhcpStart").value.trim();
  const dhcp_end   = document.getElementById("subnetDhcpEnd").value.trim();
  const lease = _leaseValue();
  if (lease === false) return formMsg("subnetLeaseHours", "Enter the lease time in hours, at least 1.");
  if (!name) return formMsg("subnetName", "Enter a name for the subnet.");
  if (!cidr) return formMsg("subnetCidr", "Enter the subnet's address range, e.g. 192.168.1.0/24.");
  if ((dhcp_start && !dhcp_end) || (!dhcp_start && dhcp_end))
    return formMsg(dhcp_start ? "subnetDhcpEnd" : "subnetDhcpStart", "Enter both ends of the DHCP range, or leave both empty.");
  try {
    if (id) {
      await api("PUT", `/api/subnets/${id}`, { name, cidr, description: desc, dhcp_start, dhcp_end,
                                               dhcp_lease_s: lease || 0, dhcp_lease_src: _leaseSrc });
    } else {
      await api("POST", "/api/subnets", { name, cidr, description: desc, dhcp_start, dhcp_end,
                                          dhcp_lease_s: lease || null, dhcp_lease_src: _leaseSrc });
    }
    closeAddSubnet();
    await refreshAfterSave(async () => {
      await loadSubnets();
      await loadHosts(); renderHostsTable();   // classification may have changed
    });
  } catch (e) { tell("Couldn't save the subnet", e.message); }
}

// ── Scanning ──────────────────────────────────────────────────────────────────

async function triggerScan(subnetId) {
  try {
    const { run_id } = await api("POST", `/api/scan/${subnetId}`);
    activeRunId = run_id;
    activeScanSubnet = subnetId;
    renderSubnetList();           // the row's Scan turns into Stop
    startPolling(subnetId);
  } catch (e) {
    tell("Couldn't start the scan", e.message);
  }
}

async function stopScan() {
  if (!activeRunId) return;
  try {
    await api("POST", `/api/scan/${activeRunId}/cancel`);
  } catch (_) {}
}

async function stopProbe() {
  if (!activeProbeRunId) return;
  try {
    await api("POST", `/api/scan/${activeProbeRunId}/cancel`);
  } catch (_) {}
}

// Options for the per-host probe profile picker (excludes discovery-only "Quick").
function _probeProfileOptions() {
  const usable = scanProfiles.filter(p => (p.options || {}).ports !== "none");
  return usable.map(p =>
    `<option value="${p.id}"${p.name === "Standard" ? " selected" : ""}>${escHtml(p.name)}</option>`
  ).join("") || `<option value="">Standard</option>`;
}

async function probeHost(ip) {
  try {
    const sel = document.getElementById("probeProfile");
    const p = scanProfiles.find(x => String(x.id) === (sel ? sel.value : ""));
    const opts = p ? (p.options || {}) : {};
    const { run_id } = await api("POST", `/api/hosts/${ip}/probe`, opts);
    showToast(`Probing ${ip}…`);
    startProbePolling(run_id, ip);
    refreshAfterSave(loadScans);   // show the probe in Scan Log live (like a scan), not only when done
  } catch (e) {
    tell("Couldn't check the device", e.message);
  }
}

function startProbePolling(run_id, ip) {
  activeProbeRunId = run_id;
  const overlay = document.getElementById("probeProgress");
  document.getElementById("probeBar").style.width = "0%";
  document.getElementById("probeLabel").textContent = `Probing ${ip}…`;
  overlay.classList.add("visible");
  clearInterval(probePollTimer);
  probePollTimer = setInterval(async () => {
    let job;
    try { job = await api("GET", `/api/scan/${run_id}/status`); } catch { return; }
    document.getElementById("probeBar").style.width = (job.status === "completed" ? 100 : 50) + "%";
    document.getElementById("probeLabel").textContent =
      job.status === "completed" ? `Probe of ${ip} done` :
      job.status === "cancelled" ? "Probe stopped" :
      job.status === "error"     ? "Probe failed: " + (job.error || job.note || "?") : `Probing ${ip}…`;
    if (["completed", "error", "cancelled"].includes(job.status)) {
      clearInterval(probePollTimer);
      if (activeProbeRunId === run_id) activeProbeRunId = null;
      setTimeout(() => { if (!activeProbeRunId) overlay.classList.remove("visible"); }, 3000);
      if (job.status === "completed") {
        showToast(`Probe of ${ip} complete`);
        await loadHosts();
        renderHostsTable();
        await loadGraph();
        const detail = document.getElementById("hostDetail");
        if (detail.classList.contains("open")) await showHostDetail(ip);
        await loadScans();
      } else if (job.status === "error") {
        showToast("Probe failed: " + (job.error || job.note || "unknown error"));
        await loadScans();
      }
    }
  }, 1500);
}

function startPolling(subnetId) {
  const overlay = document.getElementById("scanProgress");
  overlay.classList.add("visible");
  clearInterval(pollTimer);
  pollTimer = setInterval(async () => {
    const runId = activeRunId;
    if (!runId) return;
    let job;
    try { job = await api("GET", `/api/scan/${runId}/status`); } catch { return; }
    const pct = job.progress || 0;
    const probs = job.problems ? ` — ${job.problems} with problems` : "";
    document.getElementById("progressBar").style.width = pct + "%";
    document.getElementById("progressLabel").textContent =
      job.status === "discovering" ? "Discovering…" :
      job.status === "scanning"    ? `Scanning ${pct}%${probs}` :
      job.status === "completed"   ? `Done — ${job.total || 0} hosts${probs}` :
      job.status === "cancelled"   ? "Scan stopped" :
      job.status === "error"       ? "Error: " + (job.error || job.note || "?") : job.status;
    const prog = document.getElementById(`subnet-prog-${subnetId}`);
    if (prog) prog.textContent = job.status === "scanning" ? `${pct}%` : "";

    if (["completed", "error", "cancelled"].includes(job.status)) {
      clearInterval(pollTimer);
      activeScanSubnet = null;
      loadSubnetSummary();          // Stop turns back into Scan; last scan updates
      setTimeout(() => overlay.classList.remove("visible"), 3000);
      await loadHosts();
      renderHostsTable();
      await loadGraph();
      await loadScans();
      activeRunId = null;
    }
  }, 1500);
}


// ── Models ────────────────────────────────────────────────────────────────────

// Every model picker (chat, host Analyze, Analyze Network) starts on the
// default model from Settings → AI and can be changed per use.
let AI_MODELS = [], AI_DEFAULT_MODEL = "";

function fillModelSelect(el) {
  if (!el) return;
  el.innerHTML = "";
  AI_MODELS.forEach(m => {
    const opt = document.createElement("option");
    opt.value = m;
    opt.textContent = m.replace(":latest","");
    opt.selected = m === AI_DEFAULT_MODEL;
    el.appendChild(opt);
  });
}

async function loadModels() {
  try {
    const { models, default: def } = await api("GET", "/api/models");
    AI_MODELS = models || [];
    AI_DEFAULT_MODEL = def || "";
    fillModelSelect(document.getElementById("chatModel"));
    const net = document.getElementById("netAnalyzeModel");
    if (net) net.innerHTML = "";     // refilled next time Analyze Network opens
  } catch (e) { console.warn("Models:", e.message); }
}

// ── AI history ────────────────────────────────────────────────────────────────

// "Earlier (N) ▾" under an AI result: older saved runs (Settings → AI → AI history).
// renderItem(x) gives one entry's HTML; each entry gets a "when · model" line.
function aiEarlierHtml(items, renderItem) {
  if (!items || !items.length) return "";
  return `<details class="ai-earlier"><summary>Earlier (${items.length})</summary>${items.map(x =>
    `<div class="ai-earlier-item"><div class="analysis-meta">${escHtml(aiMeta(x))}</div>${renderItem(x)}</div>`
  ).join("")}</details>`;
}

// "12 Nov, 08:00 · qwen3:14b" for a saved AI result (created_at is UTC)
function aiMeta(x) {
  return [x.created_at ? fmtLocal(x.created_at) : "", (x.model || "").replace(":latest", "")]
    .filter(Boolean).join(" · ");
}

// ── Tabs ──────────────────────────────────────────────────────────────────────

const TAB_TITLES = { home: "Home", topology: "Topology", hosts: "Hosts", subnets: "Subnets", scans: "Scans", activity: "Activity", hierarchy: "Topology", services: "Services", sshkeys: "SSH Keys", settings: "Settings", search: "Search" };
// Hierarchy is a sub-tab of Topology (Graph | Hierarchy): its own panel, but the
// nav highlights Topology, and Topology reopens whichever view was used last.
const NAV_TAB = { hierarchy: "topology" };
let lastTopoView = "topology";

function openTopology() {
  const hier = document.querySelector('#panel-topology .svc-subtab[data-args=\'["hierarchy"]\']');
  setTab(lastTopoView === "hierarchy" && isLevelHidden(hier) ? "topology" : lastTopoView);
}

function setTab(name) {
  if (name !== "settings" && !settingsLeaveOk(() => setTab(name))) return;   // unsaved Settings changes: ask first
  const wasOn = document.getElementById("panel-" + name)?.classList.contains("active");
  if (!wasOn) window.endLevelFound?.();   // a feature opened from search shows only for that visit
  if (name === "topology" || name === "hierarchy") lastTopoView = name;
  const nav = NAV_TAB[name] || name;
  document.querySelectorAll(".tab-panel").forEach(p => p.classList.remove("active"));
  document.querySelectorAll(".sidebar-nav-item").forEach(t => t.classList.remove("active"));
  document.querySelectorAll(".bottom-nav-btn").forEach(t => t.classList.remove("active"));

  document.getElementById("panel-" + name).classList.add("active");
  document.querySelector(`.sidebar-nav-item[data-tab="${nav}"]`)?.classList.add("active");
  document.querySelector(`.bottom-nav-btn[data-tab="${nav}"]`)?.classList.add("active");
  levelVisit(document.querySelector(`.sidebar-nav-item[data-tab="${nav}"]`));
  if (name === "hierarchy") levelVisit(document.querySelector("#panel-hierarchy .svc-subtab.active"));

  const title = document.getElementById("topbarTitle");
  if (title) title.textContent = TAB_TITLES[name] || name;
  // S-32: the menu item of the page you're on says so, and a screen reader hears the page change
  document.querySelectorAll(".sidebar-nav-item, .bottom-nav-btn").forEach(t => t.removeAttribute("aria-current"));
  document.querySelector(`.sidebar-nav-item[data-tab="${nav}"]`)?.setAttribute("aria-current", "page");
  document.querySelector(`.bottom-nav-btn[data-tab="${nav}"]`)?.setAttribute("aria-current", "page");
  if (!wasOn && _bootDataIn) { const live = document.getElementById("appLive"); if (live) { live.textContent = ""; setTimeout(() => { live.textContent = `${TAB_TITLES[name] || name} page`; }, 30); } }

  closeSidebar();
  _stripRelease(true);                       // a held line shows when you change page
  if (name === "home")      window.loadHome?.();
  if (name === "hosts" && !wasOn && _bootDataIn) {          // a change made on another screen shows up here too
    loadHosts().then(renderHostsTable).catch(() => {});
    window.loadFoldNote?.();                                  // S-53: old addresses to tidy (asked once)
  }
  if (name === "topology" && _bootDataIn) loadGraph();   // during start-up, boot() draws it once the data is in (F-13)
  if (name === "scans")     loadScansTab();
  if (name === "hierarchy") loadHierarchy();
  if (name === "services")  loadServicesTab();
  if (name === "sshkeys")   loadSshKeys();
  if (name === "subnets")   loadSubnetSummary();
  if (name === "settings" && !wasOn) loadSettings();   // clicking Settings again keeps your unsaved changes
  if (name === "search")    window.renderSearchPage?.();
  if (name === "activity")  window.loadActivity?.();

  // Live monitor dots only need refreshing while the Services tab is open
  if (name === "services" && currentSvcTab !== "maintenance") startMonitorPolling();
  else if (!document.getElementById("hostDetail")?.classList.contains("open")) stopMonitorPolling();   // an open device panel keeps it
  navNote();
}

// ── Back / Forward (Bundle 2): every page and its tab is a step in the browser's history ──
// The address ends in #page or #page/tab (e.g. #activity/problems). Setters only call navNote();
// one write happens after the whole click (so setTab + a sub-tab = ONE step), and none when
// nothing changed. Back/Forward and opening a link go through a strict list — nothing from the
// address is ever put on the page. Pop-ups, the device panel and filters are not steps.
const NAV = {
  home: {}, topology: {}, hierarchy: {}, subnets: {}, sshkeys: {}, search: {},
  hosts:    { subs: { list: "List", iphistory: "IP History" }, cur: () => currentHostsTab, set: t => setHostsTab(t) },
  services: { subs: { list: "List", topology: "Topology", maintenance: "Maintenance" }, cur: () => currentSvcTab, set: t => setSvcTab(t) },
  scans:    { subs: { run: "Run", schedules: "Schedules", history: "Scan Log" }, cur: () => currentScanTab, set: t => setScanTab(t) },
  activity: { subs: { changes: "Changes", problems: "Problems" }, cur: () => currentActTab, set: t => setActTab(t) },
  settings: { subs: { general: "General", alerts: "Alerts", monitoring: "Monitoring", statuspage: "Status page",
                      ai: "AI", security: "Login & Security", data: "Data" }, cur: () => currentSettingsTab, set: t => setSettingsTab(t) },
};
const _NAV_DEFAULT = "home";              // S-01: Boltarr opens on Home
let _navQueued = false, _navReady = false, _navLeaveOk = false;
try { history.scrollRestoration = "manual"; } catch (_) {}

function navParse(hash) {          // "#activity/problems" → {page, sub} | null (only known names)
  const m = /^#([a-z]+)(?:\/([a-z]+))?$/.exec(hash || "");
  if (!m || !Object.prototype.hasOwnProperty.call(NAV, m[1])) return null;
  const n = NAV[m[1]];
  if (m[2] && !(n.subs && Object.prototype.hasOwnProperty.call(n.subs, m[2]))) return null;
  return { page: m[1], sub: m[2] || null };
}
function navValid(hash) { return !!navParse(hash); }
function _navPage() { return (document.querySelector(".tab-panel.active")?.id || "").replace("panel-", "") || _NAV_DEFAULT; }
function navCurrent() {
  const page = _navPage(), n = NAV[page] || {};
  const sub = n.subs && n.cur ? n.cur() : null;
  return "#" + page + (sub && n.subs[sub] ? "/" + sub : "");
}
function _navTitle() {
  const p = navParse(navCurrent());
  if (!p) return;
  const page = p.page === "hierarchy" ? "Hierarchy · Topology" : (TAB_TITLES[p.page] || p.page);
  const sub = p.sub ? NAV[p.page].subs[p.sub] : "";
  document.title = `${sub ? sub + " · " : ""}${page} — Boltarr`;
  const h = document.getElementById("topbarTitle");          // screen readers hear the tab too
  if (h) h.innerHTML = escHtml(TAB_TITLES[p.page] || p.page) + (sub ? `<span class="sr-only"> · ${escHtml(sub)}</span>` : "");
}
// S-32: a sub-tab bar says which tab is on (not only by colour). Activity's real tablist has its own.
function markCurrentTabs() {
  document.querySelectorAll(".svc-subtab:not([role=tab]), .detail-tab:not([role=tab])").forEach(t => {
    if (t.classList.contains("active")) t.setAttribute("aria-current", "true"); else t.removeAttribute("aria-current");
  });
}
function navNote() {
  if (_navQueued) return;
  _navQueued = true;
  queueMicrotask(() => {
    _navQueued = false;
    markCurrentTabs();
    _navTitle();
    const want = navCurrent();
    const have = location.hash || "#" + _NAV_DEFAULT;
    if (want === have) return;
    try { history[_navReady ? "pushState" : "replaceState"](null, "", want); } catch (_) {}
  });
}
// Show a step without adding one (Back/Forward, a link, start-up)
function navApply(hash) {
  const p = navParse(hash) || { page: _NAV_DEFAULT, sub: null };
  if (_navPage() !== p.page) setTab(p.page);
  if (p.sub) {
    NAV[p.page].set(p.sub);
    levelVisit(document.querySelector(`#panel-${p.page} .svc-subtab[data-args='["${p.sub}"]']`));
  }
  if (!navParse(hash)) try { history.replaceState(null, "", "#" + p.page); } catch (_) {}
  _navTitle();
}
window.addEventListener("popstate", () => {
  // Bundle 3: Back closes a pop-up window first (its own Cancel/close runs), page stays put
  const openWin = [...document.querySelectorAll(".modal-overlay.open")].filter(m => m.id !== "askModal").pop();
  if (openWin) {
    try { history.pushState(null, "", navCurrent()); } catch (_) {}
    (openWin.querySelector('[data-click^="close"]') || openWin.querySelector('[data-click*="Cancel"]'))?.click();
    if (openWin.classList.contains("open")) dialogClose(openWin);
    return;
  }
  const p = navParse(location.hash) || { page: _NAV_DEFAULT };
  // Unsaved Settings: put the Settings step back at once (address = screen), then ask
  if (!_navLeaveOk && p.page !== "settings" && typeof settingsDirty !== "undefined" && settingsDirty
      && _navPage() === "settings") {
    const to = location.hash;
    try { history.pushState(null, "", navCurrent()); } catch (_) {}
    askConfirm("You have unsaved changes in Settings", { text: "Leave without saving them?", button: "Leave without saving", danger: true })
      .then(ok => { if (!ok) return; _navLeaveOk = true; history.back(); void to; });
    return;
  }
  const leaving = _navLeaveOk;
  _navLeaveOk = false;
  if (leaving) { _setDirty(false); loadSettings(); }
  navApply(location.hash);
  document.getElementById("topbarTitle")?.focus({ preventScroll: true });   // say where you landed
  _navScrollBack(location.hash);
});

// Polish bundle: Back/Forward bring you back to where you were on that page. Each page step
// keeps the scroll of whatever scrolled inside it (this browser tab only). A list that is still
// loading gets a few more tries over ~1 s; the moment you scroll or press a key, it stops.
const _navScroll = {};
function _navScrollKey(el) {
  if (el.id) return "#" + el.id;
  const host = el.parentElement?.closest("[id]");
  const cls = [...el.classList].find(c => /^[a-z][\w-]*$/i.test(c));
  return host && cls ? `#${host.id} .${cls}` : null;
}
document.addEventListener("scroll", e => {
  const el = e.target === document ? document.scrollingElement : e.target;
  if (!el || !(el === document.scrollingElement || el.closest?.(".tab-panel.active"))) return;
  const key = el === document.scrollingElement ? "@page" : _navScrollKey(el);
  if (!key) return;
  const step = location.hash || "#" + _NAV_DEFAULT;
  (_navScroll[step] = _navScroll[step] || {})[key] = el.scrollTop;
}, { capture: true, passive: true });
function _navScrollBack(step) {
  const saved = _navScroll[step || "#" + _NAV_DEFAULT];
  if (!saved) return;
  let stop = false;
  const quit = () => { stop = true; };
  ["wheel", "touchstart", "keydown", "mousedown"].forEach(t => window.addEventListener(t, quit, { once: true, capture: true }));
  const put = () => {
    if (stop) return;
    for (const [key, top] of Object.entries(saved)) {
      const el = key === "@page" ? document.scrollingElement : document.querySelector(key);
      if (el && Math.abs(el.scrollTop - top) > 2) el.scrollTop = top;
    }
  };
  [0, 120, 400, 1000].forEach(ms => setTimeout(put, ms));
}
// S-01: the page Boltarr opens on, per browser (Settings → General → Start page), Home by default.
// An address always wins (a bookmark to #topology still opens the map). A page your view level
// hides falls back to Home.
const START_KEY = "boltarr.startPage", START_PAGES = ["home", "topology", "services", "hosts", "activity"];
function getStartPage() {
  let p = null;
  try { p = localStorage.getItem(START_KEY); } catch (_) {}
  return START_PAGES.includes(p) ? p : "home";
}
function setStartPage() {
  const v = this && this.value;
  if (!START_PAGES.includes(v)) return;
  try { localStorage.setItem(START_KEY, v); } catch (_) {}
  showToast(`Boltarr will open on ${({ home: "Home", topology: "the map" })[v] || TAB_TITLES[v]} in this browser`);
}

// Start-up: open the page in the address (a bookmark / refresh), never adding a step
function navStart() {
  if (location.hash && location.hash !== "#" + _NAV_DEFAULT) navApply(location.hash);
  else {
    const p = getStartPage();
    const btn = document.querySelector(`.sidebar-nav-item[data-tab="${p}"]`);
    if (p !== "home" && !(btn && isLevelHidden(btn))) {
      navApply("#" + p);
      try { history.replaceState(null, "", "#" + p); } catch (_) {}   // Back never lands on an unseen Home
    } else _navTitle();
  }
  setTimeout(() => { _navReady = true; }, 0);      // after start-up's own switches
}

// ── Legend toggle ─────────────────────────────────────────────────────────────

function toggleLegend() {
  const items    = document.getElementById("legendItems");
  const chevron  = document.getElementById("legendChevron");
  const collapsed = items.classList.toggle("collapsed");
  chevron.textContent = collapsed ? "▾" : "▴";
  chevron.closest("button")?.setAttribute("aria-expanded", String(!collapsed));
}


registerActions({ subnetLeaseChanged, askRouterLease });   // S-55
registerActions({
  openTopology, setTab, toggleSidebar, closeSidebar, toggleChat, toggleLegend, stopScan, stopProbe,
  openAddSubnet, closeAddSubnet, saveSubnet, toggleSubnetVisibility,
  closeDeleteSubnet, confirmDeleteSubnet, delSubnetTick: _delSubnetBtnText, askOk, closeAsk,
  openEditSubnet, triggerScan, setStartPage, toggleStrip,
  printPage: () => window.print(), skipToMain,
});
