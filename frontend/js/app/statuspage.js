// Boltarr — Settings → Status page: Look, Notices, What visitors see (status page bundle).
// The status page itself is display-only; everything visitors see is set here and pushed.
// Decided with the owner (planner: Statuspage-audit, Statuspage-design-debate): a readable default,
// but never forced — an owner's own colours stay; Boltarr only says "Hard to read" and offers a shade.

let spLook = null, spPresets = {}, spPrevState = "down", spOpenRow = null, spLookDirty = false;
let spEditingNotice = null;

const SP_DEFAULT_SETS = {          // the page's own checked sets for the "default" theme
  light: { page: "#f2f2f7", card: "#ffffff", text: "#1c1c1e", accent: "#a66b00", up: "#1a7f37", down: "#cf222e", partial: "#bc4c00", maint: "#8a6100", unknown: "#57606a" },
  dark:  { page: "#0b1016", card: "#172029", text: "#e8edf2", accent: "#e8b33a", up: "#3fb950", down: "#ff7b72", partial: "#f0883e", maint: "#e3b341", unknown: "#9198a1" },
};
const SP_ROWS = [
  ["page", "Page background", "The colour behind everything on the page."], ["card", "Cards", "The boxes your services sit in."], ["text", "Text", "Names and sentences."],
  ["accent", "Accent", "The logo tile, links and your notes."], ["up", "Working", "Working services show a ● in this colour."], ["down", "Down", "Down services show a ▲ in this colour."],
  ["partial", "Partial day", "History bars: a day with some downtime."], ["maint", "Maintenance", "Planned work shows a ■ in this colour."], ["unknown", "Unknown", "No news from Boltarr shows a ○ in this colour."],
];
const SP_STATE_KEYS = ["up", "down", "partial", "maint", "unknown"];
const SP_NAMES = { up: "Working", down: "Down", partial: "Partial", maint: "Maintenance", unknown: "Unknown" };
const SP_PALETTE = ["#eab308", "#f59e0b", "#f85149", "#3fb950", "#1a7f37", "#2f81f7", "#4d7ee0", "#2258c3", "#b392f0", "#f778ba", "#7d8590", "#e6edf3"];
const SP_PALETTE_BG = ["#0a0c11", "#0b1016", "#111827", "#14161f", "#172029", "#1c2128", "#ffffff", "#f6f8fa", "#f2f2f7", "#e5e7eb", "#1c1c1e", "#e6edf3"];

// ── Colour maths (readability = WCAG contrast) ────────────────────────────────
function _lum(h) {
  const n = parseInt(h.slice(1), 16), f = c => { c /= 255; return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); };
  return 0.2126 * f(n >> 16) + 0.7152 * f((n >> 8) & 255) + 0.0722 * f(n & 255);
}
function spContrast(a, b) { const A = _lum(a), B = _lum(b); return (Math.max(A, B) + 0.05) / (Math.min(A, B) + 0.05); }
function _hue(h) {
  const n = parseInt(h.slice(1), 16), r = (n >> 16) / 255, g = ((n >> 8) & 255) / 255, b = (n & 255) / 255;
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
  if (d < 0.08) return -1;
  const x = mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return (x * 60 + 360) % 360;
}
const _hex = (r, g, b) => "#" + [r, g, b].map(v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0")).join("");
function spNudge(hex, bg) {           // the nearest shade that reads well on this background
  const n = parseInt(hex.slice(1), 16); let r = n >> 16, g = (n >> 8) & 255, b = n & 255; const up = _lum(bg) < 0.2;
  for (let i = 0; i < 40 && spContrast(_hex(r, g, b), bg) < 4.5; i++) {
    if (up) { r += (255 - r) * 0.08; g += (255 - g) * 0.08; b += (255 - b) * 0.08; } else { r *= 0.92; g *= 0.92; b *= 0.92; }
  }
  return _hex(r, g, b);
}
function _hexA(h, a) { const n = parseInt(h.slice(1), 16); return `rgba(${n >> 16},${(n >> 8) & 255},${n & 255},${a})`; }

// The colours in use right now (default theme: the dark set when it's forced dark, else light)
function spColoursNow() {
  if (!spLook) return SP_DEFAULT_SETS.light;
  if (spLook.theme === "default") return SP_DEFAULT_SETS[spLook.appearance === "dark" ? "dark" : "light"];
  return { ...SP_DEFAULT_SETS.dark, ...spLook.colours };
}

// ── Load / render ─────────────────────────────────────────────────────────────
async function loadStatusPageSettings() {
  try {
    const r = await api("GET", "/api/statuspage/look");
    if (!r || !r.look) return;
    spLook = r.look; spPresets = r.presets || {};
  } catch (e) { return; }
  spLookDirty = false;
  _spFillForm(); renderSpLook(); loadSpNotices(); loadSpVisitors();
}
function _spFillForm() {
  const $ = id => document.getElementById(id);
  $("spName").value = spLook.name || ""; $("spTagline").value = spLook.tagline || ""; $("spFooter").value = spLook.footer || "";
  $("spFont").value = spLook.font || "system"; $("spAppearance").value = spLook.appearance || "auto";
  $("spBars").value = spLook.bars || "30d";
}
function _spReadForm() {
  const $ = id => document.getElementById(id);
  spLook.name = $("spName").value; spLook.tagline = $("spTagline").value; spLook.footer = $("spFooter").value;
  spLook.font = $("spFont").value; spLook.appearance = $("spAppearance").value;
  spLook.bars = $("spBars").value;
}
function spLookEdited() { _spReadForm(); _spDirty(); renderSpPreview(); }
function _spDirty() {
  spLookDirty = true;
  const s = document.getElementById("spLookState");
  if (s) s.textContent = "Not saved yet";
}

function renderSpLook() {
  const themes = document.getElementById("spThemes");
  if (!themes || !spLook) return;
  const tiles = Object.entries(spPresets).map(([id, p]) => {
    const set = id === "default" ? SP_DEFAULT_SETS.light : p.colours;
    const on = spLook.theme === id;
    return `<button type="button" class="sp-theme${on ? " on" : ""}" role="radio" aria-checked="${on}" data-click="spPickTheme" data-args="${dargs(id)}">
      <span class="sp-sw">${[set.page, set.card, set.up, set.down].map(c => `<i style="background:${c}"></i>`).join("")}</span>
      <b>${escHtml(p.name)}</b><span class="text-3">${escHtml(p.sub)}</span></button>`;
  });
  const customOn = spLook.theme === "custom";
  tiles.push(`<button type="button" class="sp-theme${customOn ? " on" : ""}" role="radio" aria-checked="${customOn}" data-click="spPickTheme" data-args='["custom"]'>
      <span class="sp-sw">${["page", "card", "up", "down"].map(k => `<i style="background:${spColoursNow()[k]}"></i>`).join("")}</span>
      <b>Custom</b><span class="text-3">Your own colours</span></button>`);
  themes.innerHTML = tiles.join("");
  renderSpColours(); renderSpAssets(); renderSpPreview();
}

function renderSpColours() {
  const el = document.getElementById("spColours");
  const C = spColoursNow();
  if (spLook.theme === "default") {
    el.innerHTML = `<p class="sp-note note">The default uses checked colours for light and dark and follows each visitor's phone.
      To change colours, pick another theme or <a href="#" data-click="spPickTheme" data-args='["custom"]'>Custom</a>.</p>`;
    return;
  }
  const rows = SP_ROWS.map(([k, label, hint]) => {
    const hex = C[k];
    let chip = "", tone = "ok", suggest = "";
    if (k === "card" || k === "page") {
      const c = spContrast(C.text, C.card);
      if (k === "card") { chip = c >= 4.5 ? "Text reads well" : "Text hard to read"; tone = c >= 4.5 ? "ok" : "bad"; }
    } else if (k === "text") {
      const c = spContrast(hex, C.card); chip = c >= 4.5 ? "Easy to read" : "Hard to read"; tone = c >= 4.5 ? "ok" : "bad";
      if (c < 4.5) suggest = spNudge(hex, C.card);
    } else {
      const c = spContrast(hex, C.card);
      if (c < 3) { tone = "bad"; chip = "Hard to read"; suggest = spNudge(hex, C.card); }
      else if (c < 4.5) { tone = "warn"; chip = "A bit faint"; suggest = spNudge(hex, C.card); }
      else chip = "Easy to read";
      if (SP_STATE_KEYS.includes(k) && tone === "ok") {
        const h = _hue(hex);
        const clash = SP_STATE_KEYS.find(o => o !== k && h >= 0 && _hue(C[o]) >= 0 &&
          Math.min(Math.abs(_hue(C[o]) - h), 360 - Math.abs(_hue(C[o]) - h)) < 20 && !(k === "partial" || o === "partial"));
        if (clash) { tone = "warn"; chip = "Looks like " + SP_NAMES[clash]; }
      }
    }
    const open = spOpenRow === k;
    const pal = (k === "page" || k === "card") ? SP_PALETTE_BG : SP_PALETTE;
    return `<div class="sp-crow">
      <div class="sp-crow-main">
        <label class="sp-swatch" style="background:${hex}" title="Pick any colour"><input type="color" value="${hex}" aria-label="${escHtml(label)} colour" data-change="spColourInput" data-args="${dargs(k)}"></label>
        <div class="sp-crow-text"><div>${escHtml(label)}${tipBtn(hint, label)}</div></div>
        <span class="mono sp-hex">${hex}</span>
        ${chip ? `<span class="sp-chip sp-${tone}">${escHtml(chip)}</span>` : ""}
        <button type="button" class="btn" data-click="spToggleRow" data-args="${dargs(k)}" aria-expanded="${open}">${open ? "Done" : "Change"}</button>
      </div>
      ${open ? `<div class="sp-crow-more">
        <div class="sp-pal">${pal.map(p => `<button type="button" class="sp-pal-sw${p === hex ? " on" : ""}" style="background:${p}" aria-label="${p}" data-click="spSetColour" data-args="${dargs(k, p)}"></button>`).join("")}</div>
        ${suggest ? `<div class="sp-suggest">Easier to read, same feel: <button type="button" class="sp-use" style="background:${suggest};color:${_lum(suggest) > 0.3 ? "#000" : "#fff"}" data-click="spSetColour" data-args="${dargs(k, suggest)}">Use ${suggest}</button> <span class="text-3">or keep yours — it's your page.</span></div>` : ""}
      </div>` : ""}
    </div>`;
  });
  const st = spLook.stripe || [];
  rows.push(`<div class="sp-crow"><div class="sp-crow-main">
      <div class="sp-stripe-sw" style="background:${st.length ? `linear-gradient(90deg, ${st.join(", ")})` : "transparent"}"></div>
      <div class="sp-crow-text"><div>Stripe</div><div class="note" style="margin:0">Optional, up to 3 colours</div></div>
      ${[0, 1, 2].map(i => `<label class="sp-swatch sm" style="background:${st[i] || "transparent"}" title="Stripe colour ${i + 1}"><input type="color" value="${st[i] || "#ffbb00"}" aria-label="Stripe colour ${i + 1}" data-change="spStripeInput" data-args="[${i}]"></label>`).join("")}
      <select data-change="spStripeWhere" aria-label="Where the stripe goes">
        ${[["none", "No stripe"], ["top", "Across the top"], ["cards", "On top of each card"]].map(([v, t]) => `<option value="${v}"${(spLook.stripe_where || "none") === v ? " selected" : ""}>${t}</option>`).join("")}
      </select></div></div>`);
  el.innerHTML = `<div class="sp-colours">${rows.join("")}</div>`;
}

function renderSpAssets() {
  const el = document.getElementById("spAssets");
  const one = (kind, label, hash) => `<div class="sp-asset">
      <div class="sp-asset-img">${hash ? `<img src="/api/statuspage/asset/${kind}?h=${hash}" alt="">` : `<span class="text-3">none</span>`}</div>
      <div><div>${label}</div><div class="note" style="margin:0">PNG, JPG, WebP, SVG or ICO · up to 256 KB</div>
        <label class="btn" style="font-size:11px">Choose…<input type="file" accept="image/png,image/jpeg,image/webp,image/svg+xml,image/x-icon,.ico" class="sr-only" data-change="spUploadAsset" data-args="${dargs(kind)}"></label>
        ${hash ? `<button type="button" class="btn-ghost" style="font-size:11px" data-click="spRemoveAsset" data-args="${dargs(kind)}">Remove</button>` : ""}</div></div>`;
  el.innerHTML = one("logo", "Logo", spLook.logo_hash) + one("favicon", "Tab icon", spLook.favicon_hash);
}

function _spShape(kind, c, s) {
  const b = `width:${s}px;height:${s}px;flex-shrink:0;box-sizing:border-box;`;
  if (kind === "up") return `${b}border-radius:50%;background:${c}`;
  if (kind === "down") return `${b}background:${c};clip-path:polygon(50% 4%,100% 96%,0 96%)`;
  if (kind === "maint") return `${b}border-radius:3px;background:${c}`;
  return `${b}border-radius:50%;border:2px solid ${c}`;
}
function renderSpPreview() {
  const el = document.getElementById("spPreview");
  if (!el || !spLook) return;
  const C = spColoursNow(), st = spPrevState, unk = st === "unknown", down = st === "down";
  const col = k => unk ? C.unknown : C[k];
  const sec = _lum(C.card) < 0.2 ? "#9aa0aa" : "#6c6c70";
  const stripe = (spLook.stripe || []).length ? `linear-gradient(90deg, ${spLook.stripe.join(", ")})` : "";
  const where = spLook.stripe_where || "none";
  const cardTop = where === "cards" && stripe ? `border-top:3px solid transparent;border-image:${stripe} 1;` : "";
  const W = { "1h": "last hour", "24h": "24 hours", "7d": "7 days", "30d": "30 days" }[spLook.bars || "30d"];
  const list = [["Jellyfin", "up", `99.98% · ${W}`, [], []], ["Plex", down ? "down" : "up", down ? "Down since 14:02" : `99.4% · ${W}`, down ? [29] : [], [12]],
                ["Home Assistant", down ? "maint" : "up", down ? "Maintenance until 16:00" : `100% · ${W}`, [], []], ["Immich", "up", `99.2% · ${W}`, [], [24, 27]]];
  const head = unk ? "unknown" : down ? "down" : "up";
  const rows = list.map(([n, k, pct, o, p]) => `<div class="spv-row" style="border-bottom:0.5px solid ${_hexA(C.text, 0.12)}">
      <div class="spv-line"><i style="${_spShape(unk ? "unknown" : k, col(k), 10)}"></i><span>${n}</span><b style="color:${col(k)}">${unk ? "Unknown" : SP_NAMES[k]}</b></div>
      <div style="color:${sec};font-size:11px">${unk ? "Last seen working 13:37" : pct}</div>
      <div class="spv-bars">${Array.from({ length: 30 }, (_, d) => `<i style="background:${unk ? C.unknown : o.includes(d) ? C.down : p.includes(d) ? C.partial : C.up}"></i>`).join("")}</div></div>`).join("");
  const font = spLook.font === "inter" ? "Inter, system-ui, sans-serif" : spLook.font === "cairo" ? "Cairo, system-ui, sans-serif" : "-apple-system, BlinkMacSystemFont, 'Segoe UI', system-ui, sans-serif";
  el.innerHTML = `<div class="spv" style="background:${C.page};color:${C.text};font-family:${font}">
    ${where === "top" && stripe ? `<div style="height:4px;background:${stripe}"></div>` : ""}
    <div class="spv-brand">${spLook.logo_hash ? `<img src="/api/statuspage/asset/logo?h=${spLook.logo_hash}" alt="">` : `<i style="background:${C.accent}"></i>`}
      <div><b>${escHtml(spLook.name || "Service Status")}</b>${spLook.tagline ? `<div style="color:${sec};font-size:11px">${escHtml(spLook.tagline)}</div>` : ""}</div></div>
    <div class="spv-head" style="background:${_hexA(C[head], 0.14)};${unk ? `border:1.5px dashed ${C.unknown};` : ""}">
      <div class="spv-line"><i style="${_spShape(head, C[head], 18)}"></i><b style="font-size:15px">${unk ? "Status unknown" : down ? "Plex is down" : "Everything is working"}</b></div>
      <div style="color:${sec};font-size:11px;margin-left:26px">${unk ? "Last update 25 min ago" : "Updated 1 min ago"}</div></div>
    ${down ? `<div class="spv-h2">Happening now</div><div class="spv-card" style="background:${C.card};${cardTop}"><div class="spv-row">
      <div class="spv-line"><i style="${_spShape("down", C.down, 10)}"></i><span><b>Plex</b></span><b style="color:${C.down}">Down</b></div>
      <div class="spv-quote" style="border-left-color:${C.accent};background:${_hexA(C.accent, 0.1)}">“Swapping a disk — back by 18:00.”</div></div></div>` : ""}
    ${unk ? "" : `<div class="spv-card spv-notice" style="background:${C.card};border-left:3px solid ${C.accent}"><b>New router on Friday</b><div style="color:${sec};font-size:11px">Short drops 09:00–10:00.</div></div>`}
    <div class="spv-h2">${unk ? "Services — status unknown" : down ? "Services — 1 of 4 down" : "Services — all 4 working"}</div>
    <div class="spv-card" style="background:${C.card};${cardTop}">${rows}</div>
    <div style="color:${sec};font-size:10px;text-align:center;padding:10px 0 12px">${escHtml(spLook.footer || "")}</div></div>`;
}

// ── Actions ───────────────────────────────────────────────────────────────────
function spPickTheme(id) {
  if (id === "custom") {
    if (spLook.theme !== "custom") spLook.colours = { ...spColoursNow() };
    spLook.theme = "custom";
    if (spLook.appearance === "auto") spLook.appearance = _lum(spLook.colours.page) < 0.2 ? "dark" : "light";
  } else {
    const p = spPresets[id] || {};
    spLook.theme = id; spLook.colours = { ...(p.colours || {}) }; spLook.appearance = p.appearance || "auto";
    if (p.stripe) { spLook.stripe = [...p.stripe]; spLook.stripe_where = p.stripe_where || "top"; }
  }
  spOpenRow = null;
  document.getElementById("spAppearance").value = spLook.appearance;
  _spDirty(); renderSpLook();
}
function _spCustomFromHere() {            // changing one colour of a preset makes it your own
  if (spLook.theme !== "custom") { spLook.colours = { ...spColoursNow() }; spLook.theme = "custom"; }
}
function spSetColour(k, hex) {
  _spCustomFromHere(); spLook.colours[k] = hex; _spDirty(); renderSpLook();
}
function spColourInput(k) { spSetColour(k, this.value.toLowerCase()); }
function spToggleRow(k) { spOpenRow = spOpenRow === k ? null : k; renderSpColours(); }
function spStripeInput(i) {
  const st = [...(spLook.stripe || [])];
  while (st.length < i) st.push(this.value);
  st[i] = this.value.toLowerCase();
  spLook.stripe = st.slice(0, 3);
  if ((spLook.stripe_where || "none") === "none") spLook.stripe_where = "top";
  _spDirty(); renderSpColours(); renderSpPreview();
}
function spStripeWhere() {
  spLook.stripe_where = this.value;
  if (this.value === "none") spLook.stripe = [];
  else if (!(spLook.stripe || []).length) spLook.stripe = ["#ffbb00", "#000000", "#ffbb00"];
  _spDirty(); renderSpColours(); renderSpPreview();
}
function spPreviewState(s) {
  spPrevState = s;
  document.querySelectorAll('#spLookCard .sp-seg button').forEach(b => b.setAttribute("aria-pressed", String(JSON.parse(b.dataset.args)[0] === s)));
  renderSpPreview();
}
async function spSaveLook() {
  _spReadForm();
  const body = { ...spLook }; delete body.logo_hash; delete body.favicon_hash;
  if (body.theme === "default") body.colours = {};
  try {
    const r = await api("PUT", "/api/statuspage/look", { look: body });
    spLook = r.look;
  } catch (e) { return tell("Look not saved", e.message); }
  spLookDirty = false;
  document.getElementById("spLookState").textContent = "";
  showToast("Saved — your status page updates within a minute");
  renderSpLook();
}
async function spResetLook() {
  if (!await askConfirm("Go back to the default look?", { text: "Your colours and stripe are cleared (name, logo and notices stay). Press Save look to keep it.", button: "Use the default" })) return;
  spLook.theme = "default"; spLook.colours = {}; spLook.stripe = []; spLook.stripe_where = "none"; spLook.appearance = "auto";
  document.getElementById("spAppearance").value = "auto";
  _spDirty(); renderSpLook();
}
function spUploadAsset(kind) {
  const f = this.files && this.files[0];
  if (!f) return;
  if (f.size > 256 * 1024) return tell("Image too big", "Up to 256 KB — make it smaller first.");
  const rd = new FileReader();
  rd.onload = async () => {
    const data = String(rd.result).split(",")[1] || "";
    const mime = f.type || (f.name.endsWith(".ico") ? "image/x-icon" : "");
    try {
      const r = await api("POST", `/api/statuspage/asset/${kind}`, { mime, data });
      spLook[kind + "_hash"] = r.hash;
    } catch (e) { return tell("Image not saved", e.message); }
    showToast(kind === "logo" ? "Logo saved" : "Tab icon saved");
    renderSpAssets(); renderSpPreview();
  };
  rd.readAsDataURL(f);
}
async function spRemoveAsset(kind) {
  try { await api("DELETE", `/api/statuspage/asset/${kind}`); } catch (e) { return tell("Not removed", e.message); }
  spLook[kind + "_hash"] = null;
  renderSpAssets(); renderSpPreview();
}

// ── Notices ───────────────────────────────────────────────────────────────────
let spNotices = [];
async function loadSpNotices() {
  try { spNotices = ((await api("GET", "/api/statuspage/notices")) || {}).notices || []; } catch (_) { spNotices = []; }
  renderSpNotices();
}
function renderSpNotices() {
  const el = document.getElementById("spNotices");
  if (!el) return;
  const now = new Date().toISOString();
  const kinds = { info: "Info", maintenance: "Maintenance", critical: "Important" };
  el.innerHTML = spNotices.length ? `<ul class="sp-notices">${spNotices.map(n => {
    const over = n.ends_at && n.ends_at <= now, later = n.starts_at && n.starts_at > now;
    const when = [n.starts_local ? "from " + n.starts_local.replace("T", " ") : "", n.ends_local ? "until " + n.ends_local.replace("T", " ") : ""].filter(Boolean).join(" ");
    return `<li class="sp-notice${over ? " over" : ""}"><div><b>${escHtml(n.title)}</b> <span class="sp-chip">${kinds[n.kind] || n.kind}</span>
        <span class="text-3">${over ? "· ended" : later ? "· not shown yet" : "· shown now"}${when ? " · " + escHtml(when) : ""}</span>
        ${n.body ? `<div class="text-3">${escHtml(n.body)}</div>` : ""}</div>
      <span class="sp-notice-btns"><button class="btn" data-click="spEditNotice" data-args="[${n.id}]">✎ Edit</button>
      <button class="btn-ghost btn-danger" data-click="spDeleteNotice" data-args="[${n.id}]">Delete</button></span></li>`;
  }).join("")}</ul>` : `<p class="sp-note note">No notices.</p>`;
}
function spEditNotice(id) {
  const n = spNotices.find(x => x.id === id);
  if (!n) return;
  spEditingNotice = id;
  const $ = i => document.getElementById(i);
  $("spNoticeTitle").value = n.title; $("spNoticeBody").value = n.body || ""; $("spNoticeKind").value = n.kind;
  $("spNoticeStarts").value = n.starts_local || ""; $("spNoticeEnds").value = n.ends_local || "";
  $("spNoticeSaveBtn").textContent = "Save notice"; $("spNoticeCancel").hidden = false;
  $("spNoticeTitle").focus();
}
function spCancelNotice() {
  spEditingNotice = null;
  ["spNoticeTitle", "spNoticeBody", "spNoticeStarts", "spNoticeEnds"].forEach(i => { document.getElementById(i).value = ""; });
  const ann = document.getElementById("spNoticeAnnounce"); if (ann) ann.checked = false;   // off by default, every time
  document.getElementById("spNoticeKind").value = "info";
  document.getElementById("spNoticeSaveBtn").textContent = "Add notice";
  document.getElementById("spNoticeCancel").hidden = true;
}
async function spSaveNotice() {
  const $ = i => document.getElementById(i);
  const body = { title: $("spNoticeTitle").value, body: $("spNoticeBody").value, kind: $("spNoticeKind").value,
                 starts: $("spNoticeStarts").value || null, ends: $("spNoticeEnds").value || null,
                 announce: !!$("spNoticeAnnounce")?.checked };          // S-57
  try {
    const r = spEditingNotice ? await api("PUT", `/api/statuspage/notices/${spEditingNotice}`, body)
                              : await api("POST", "/api/statuspage/notices", body);
    spNotices = r.notices || [];
  } catch (e) { return tell("Notice not saved", e.message); }
  showToast(spEditingNotice ? "Notice saved" : "Notice added — visitors see it within a minute");
  spCancelNotice(); renderSpNotices();
}
async function spDeleteNotice(id) {
  const n = spNotices.find(x => x.id === id);
  if (!await askConfirm(`Delete the notice "${n ? n.title : ""}"?`, { button: "Delete", danger: true })) return;
  try { spNotices = (await api("DELETE", `/api/statuspage/notices/${id}`)).notices || []; } catch (e) { return tell("Not deleted", e.message); }
  renderSpNotices();
}

// ── What visitors see ─────────────────────────────────────────────────────────
let spVis = null;
async function loadSpVisitors() {
  try { spVis = await api("GET", "/api/statuspage/visitors"); } catch (_) { return; }
  if (!spVis || !spVis.counts) { spVis = null; return; }
  renderSpVisitors();
}
function renderSpVisitors() {
  const el = document.getElementById("spVisitors");
  if (!el || !spVis) return;
  const c = spVis.counts;
  const nm = x => x.public_name || x.name || x.hostname || x.ip;
  // Polish bundle: a redraw (after each tick) keeps open groups open, their scroll and your place
  const was = {};
  el.querySelectorAll("details[data-group]").forEach(d => { was[d.dataset.group] = { open: d.open, top: d.querySelector(".sp-vlist")?.scrollTop || 0 }; });
  const focused = el.contains(document.activeElement) ? document.activeElement.getAttribute("data-args") : null;
  const group = (key, title, items, kind) => `<details class="sp-vgroup" data-group="${key}"${was[key]?.open ? " open" : ""}><summary><b>${title}</b> <span class="text-3">${c[key]} of ${items.length} shown</span></summary>
      <div class="sp-vbtns"><button class="btn" data-click="spGroupPublic" data-args="${dargs(key, true)}">Show all</button>
        <button class="btn" data-click="spGroupPublic" data-args="${dargs(key, false)}">Hide all</button></div>
      <div class="sp-vlist">${items.map(x => `<label><input type="checkbox" ${x.public ? "checked" : ""} data-change="spItemPublic" data-args="${dargs(kind, kind === "svc" ? x.id : x.ip)}"> ${escHtml(nm(x))}</label>`).join("") || '<span class="text-3">None yet.</span>'}</div></details>`;
  el.innerHTML = `<p class="sp-visline">Visitors see: <b>${c.services}</b> service${c.services === 1 ? "" : "s"}, <b>${c.devices}</b> device${c.devices === 1 ? "" : "s"}, <b>${c.network}</b> network device${c.network === 1 ? "" : "s"}.</p>
    ${group("services", "Services", spVis.services, "svc")}${group("devices", "Devices", spVis.devices, "host")}${group("network", "Network equipment", spVis.network, "host")}`;
  el.querySelectorAll("details[data-group]").forEach(d => { const l = d.querySelector(".sp-vlist"); if (l && was[d.dataset.group]) l.scrollTop = was[d.dataset.group].top; });
  if (focused) [...el.querySelectorAll("[data-args]")].find(x => x.getAttribute("data-args") === focused)?.focus({ preventScroll: true });
}
async function spGroupPublic(group, on) {
  if (on && !await askConfirm(`Show every item in ${group === "network" ? "Network equipment" : group === "devices" ? "Devices" : "Services"} on your public status page?`,
      { text: "Anyone on the internet who opens your status page will see their names and whether they're up.", button: "Show them" })) return;
  try { spVis = await api("POST", "/api/statuspage/visitors", { group, public: on }); } catch (e) { return tell("Not changed", e.message); }
  showToast(on ? "Shown on your status page" : "Hidden from your status page", 6000, { label: "Undo", run: () => spGroupPublicNoAsk(group, !on) });
  renderSpVisitors();
}
async function spGroupPublicNoAsk(group, on) {
  try { spVis = await api("POST", "/api/statuspage/visitors", { group, public: on }); } catch (e) { return tell("Not changed", e.message); }
  renderSpVisitors();
}
async function spItemPublic(kind, id) {
  const on = this.checked;
  try {
    if (kind === "svc") await api("POST", `/api/services/${id}/public`, { enabled: on });
    else await api("PUT", `/api/hosts/${id}`, { set_public: true, public: on });
  } catch (e) { this.checked = !on; return tell("Not changed", e.message); }
  loadSpVisitors();
}

// ── "We're on it": a note for status page visitors, on a public service / device ──
// Shown next to it on the status page while it's down or in maintenance; cleared when it's back up.
function spNoteHtml(key, publicOn) {
  if (!publicOn) return "";
  return `<div class="sp-itemnote" data-key="${escHtml(key)}">
    <label for="spNote-${escHtml(key)}">Note for status page visitors${tipBtn("Visitors see it next to this item while it's down or in maintenance. It's cleared when it's back up.", "the note for visitors")}</label>
    <div class="sp-itemnote-row"><input type="text" id="spNote-${escHtml(key)}" maxlength="300" placeholder="We're on it — back by 18:00">
      <button type="button" class="btn" data-click="spSaveItemNote" data-args="${dargs(key)}">Save note</button></div></div>`;
}
async function spFillItemNote(key) {
  const inp = document.getElementById(`spNote-${key}`);
  if (!inp) return;
  try { const r = await api("GET", `/api/statuspage/notes/${key}`); inp.value = r.note ? r.note.text : ""; } catch (_) {}
}
async function spSaveItemNote(key) {
  const inp = document.getElementById(`spNote-${key}`);
  try { await api("PUT", `/api/statuspage/notes/${key}`, { text: inp.value }); }
  catch (e) { return tell("Note not saved", e.message); }
  showToast(inp.value.trim() ? "Note saved — visitors see it within a minute" : "Note removed");
}

registerActions({
  spLookEdited, spPickTheme, spSetColour, spColourInput, spToggleRow, spStripeInput, spStripeWhere, spPreviewState,
  spSaveLook, spResetLook, spUploadAsset, spRemoveAsset, spEditNotice, spCancelNotice, spSaveNotice, spDeleteNotice,
  spGroupPublic, spItemPublic, spSaveItemNote,
});
window.loadStatusPageSettings = loadStatusPageSettings;
