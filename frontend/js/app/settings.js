// Boltarr — Settings page: tabs, save bar, AI, Security (strict-mode check), Backup & Restore.
// Part of the app split from app.js (F-08); files share globals and load in order (see index.html).

// ── AI Settings ───────────────────────────────────────────────────────────────

const PROVIDER_URLS = {
  ollama:    "http://localhost:11434",
  openai:    "https://api.openai.com/v1",
  anthropic: "",
};

const PROVIDER_KEY_PLACEHOLDER = {
  openai:    "sk-…",
  anthropic: "sk-ant-…",
};

// Fills a timezone list (Settings, or the welcome window when given)
function populateTimezones(sel = document.getElementById("setTimezone")) {
  if (!sel || sel.dataset.filled) return;
  let zones = [];
  try { zones = Intl.supportedValuesOf("timeZone"); } catch { zones = []; }
  sel.innerHTML = `<option value="">Server default (UTC)</option>` +
    zones.map(z => `<option value="${z}">${z}</option>`).join("");
  sel.dataset.filled = "1";
}

function updateTzPreview() {
  const tz = document.getElementById("setTimezone").value;
  const el = document.getElementById("setTzPreview");
  try {
    const t = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", timeZone: tz || undefined });
    el.textContent = `Current time: ${t}${tz ? " (" + tz + ")" : " (server)"}`;
  } catch { el.textContent = ""; }
}

// Load just the configured timezone at startup so all displayed times are right
// before Settings is ever opened.
async function loadAppTz() {
  try {
    const s = await api("GET", "/api/settings");
    APP_TZ = (s.general && s.general.timezone) || "";
  } catch (_) {}
}

// ── The Settings page (S-15) ──────────────────────────────────────────────────
// A page with tabs (General · Alerts · Monitoring · Status page · AI · Login & Security
// · Data). Every field keeps its id, so loading and saving work as before. A change in
// any tab shows the save bar; Login, Data, the Test buttons and AI-history cleaning act
// straight away and are marked data-nosave.

let currentSettingsTab = "general";
let settingsDirty = false;
let _shortNamesSaved = true;   // Short names as last loaded/saved: a change redraws every name (S-27)

function openSettings() { setTab("settings"); }

function setSettingsTab(tab) {
  currentSettingsTab = tab;
  if (tab === "statuspage") window.loadStatusPageSettings?.();     // status page bundle: Look, Notices, Visitors
  navNote();
  document.querySelectorAll("#panel-settings .set-pane").forEach(p => { p.hidden = p.id !== "set-pane-" + tab; });
  document.querySelectorAll("#panel-settings .svc-subtab").forEach(b => b.classList.remove("active"));
  document.getElementById("setTabBtn-" + tab)?.classList.add("active");
  document.getElementById("settingsPage").scrollTop = 0;
  if (tab === "alerts") renderAlertsOffSummary();
}

// S-36: devices you turned some alerts off for, one line at the top of Alerts (only when any)
function renderAlertsOffSummary() {
  const el = document.getElementById("alertsOffSummary");
  if (!el) return;
  const n = (typeof allHosts !== "undefined" ? allHosts : []).filter(h => alertsOff(h).length).length;
  const q = (typeof allServices !== "undefined" ? allServices : []).filter(s => s.alerts_quiet).length;   // Bundle 3
  el.hidden = !n && !q;
  const parts = [n ? `${n} device${n === 1 ? " has" : "s have"} some alerts turned off` : "",
                 q ? `${q} service${q === 1 ? " is" : "s are"} quiet (no instant alerts)` : ""].filter(Boolean);
  el.innerHTML = (n || q) ? `<span aria-hidden="true">🔕</span> ${parts.join("; ")}.
    ${n ? `<button type="button" class="btn" data-click="showAlertsOffHosts">Show ${n === 1 ? "the device" : "the devices"}</button>` : ""}
    ${q ? `<button type="button" class="btn" data-click="setTab" data-args='["services"]'>Show Services</button>` : ""}` : "";
}
function showAlertsOffHosts() {
  setTab("hosts");
  if (typeof setHostsTab === "function") setHostsTab("list");
  const sel = document.getElementById("classFilter");
  if (sel) { sel.value = "alertsoff"; sel.dispatchEvent(new Event("change", { bubbles: true })); }
}

function _setDirty(on) {
  settingsDirty = on;
  document.getElementById("settingsSaveBar").hidden = !on;
}

function _onSettingsEdit(e) {
  const t = e.target;
  if (!t.closest(".set-pane") || t.closest("[data-nosave]")) return;
  _setDirty(true);
}

// Leaving the page (another tab, or closing the browser tab) with changes not saved asks first.
// Asking waits for an answer, so this says "not now" and runs leave() if you choose to leave (S-34).
function settingsLeaveOk(leave) {
  if (!settingsDirty || !document.getElementById("panel-settings").classList.contains("active")) return true;
  askConfirm("You have unsaved changes in Settings", { text: "Leave without saving them?", button: "Leave without saving", danger: true })
    .then(ok => {
      if (!ok) return;
      loadSettings();                        // put the saved values back (and the page no longer counts as changed)
      leave();
    });
  return false;
}

function undoSettings() { loadSettings(); showToast("Changes undone"); }

document.addEventListener("DOMContentLoaded", () => {
  const page = document.getElementById("panel-settings");
  page.addEventListener("input", _onSettingsEdit);
  page.addEventListener("change", _onSettingsEdit);
  window.addEventListener("beforeunload", e => {
    if (settingsDirty) { e.preventDefault(); e.returnValue = ""; }
  });
});

// Fill every field from what's saved (on opening the page, and for Undo)
// F-49: which NEW devices alert, per network (subnets.new_host_alert; "" = the general setting)
const NEW_PER_NET = [["", "Use the general setting"], ["static", "Static hosts only"], ["dynamic", "Dynamic hosts only"],
                     ["all", "Every new device"], ["never", "Never"]];
let _newPerNetSaved = {};
async function loadNewPerNet() {
  const box = document.getElementById("setNewPerNet");
  if (!box) return;
  let nets = [];
  try { nets = await api("GET", "/api/subnets"); } catch { nets = []; }
  _newPerNetSaved = Object.fromEntries(nets.map(n => [n.id, n.new_host_alert || ""]));
  box.innerHTML = nets.length ? nets.map(n => `
    <div class="form-row per-net-row">
      <label for="newPerNet${n.id}">${escHtml(n.name || n.cidr)} <span class="mono per-net-cidr">${escHtml(n.cidr)}</span></label>
      <select id="newPerNet${n.id}" data-net="${n.id}" style="max-width:220px">
        ${NEW_PER_NET.map(([v, t]) => `<option value="${v}">${t}</option>`).join("")}
      </select>
    </div>`).join("") : `<p class="note">No networks yet — add one under Subnets.</p>`;
  // set as the value, not as the default: a choice you made then opens the "More options" fold
  nets.forEach(n => { const s = document.getElementById(`newPerNet${n.id}`); if (s) s.value = n.new_host_alert || ""; });
}
async function saveNewPerNet() {
  for (const sel of document.querySelectorAll("#setNewPerNet select[data-net]")) {
    const id = sel.dataset.net;
    if ((_newPerNetSaved[id] ?? "") === sel.value) continue;
    await api("PUT", `/api/subnets/${id}`, { new_host_alert: sel.value });
    _newPerNetSaved[id] = sel.value;
  }
}

async function loadSettings() {
  _setDirty(false);
  _resetDataTab();
  renderLoginSettings();
  try {
    const { general, llm, notifications, telegram, statuspage, change_tracking, change_alerts, liveness, ip_history, ai_history, security, internet_check } = await api("GET", "/api/settings");
    const ic = internet_check || {};                                     // S-01: 🌐 Internet check
    document.getElementById("setInetOn").checked = !!ic.enabled;
    document.getElementById("setInetEvery").value = String(ic.interval_minutes || 1);
    document.getElementById("setInetTargets").value = ic.targets || "1.1.1.1, 9.9.9.9";
    document.getElementById("setStartPage").value = getStartPage();
    document.getElementById("setFrameOrigins").value = (security && security.frame_origins) || "";
    loadCspReports();
    populateTimezones();
    APP_TZ = (general && general.timezone) || "";
    document.getElementById("setTimezone").value = APP_TZ;
    document.getElementById("setShortNames").checked = _shortNamesSaved = general?.short_names !== false;
    updateTzPreview();
    document.getElementById("setProvider").value     = llm.provider || "none";
    document.getElementById("setBaseUrl").value      = llm.base_url || "";
    document.getElementById("setApiKey").value       = llm.api_key  || "";
    _SECRET_ORIG.ai = _aiAddr(llm.provider, llm.base_url);
    _SECRET_ORIG.aiKey = llm.api_key || "";
    document.getElementById("setModel").value        = llm.model    || "";
    fillModelSuggestions(AI_MODELS);
    const ah = ai_history || {};
    document.getElementById("setAiHistEnabled").checked = ah.enabled !== false;
    document.getElementById("setAiHistKeep").value      = ah.keep_per_item ?? 10;
    document.getElementById("setAiHistDays").value      = ah.keep_days ?? 90;
    aiHistoryChanged();
    cancelCleanAiHistory();
    loadAiHistory();
    document.getElementById("setTimeout").value      = llm.timeout      || 120;
    document.getElementById("setLongTimeout").value  = llm.long_timeout || 600;
    document.getElementById("setNumCtx").value       = llm.num_ctx ?? 8192;
    loadCtxInfo();
    onSettingsProviderChange();
    document.getElementById("setTestResult").style.display = "none";

    const n = notifications || {};
    document.getElementById("setNtfyEnabled").checked = !!n.enabled;
    document.getElementById("setNtfyServer").value    = n.server || "";
    document.getElementById("setNtfyTopic").value     = n.topic  || "";
    document.getElementById("setNtfyToken").value     = n.token  || "";
    _SECRET_ORIG.ntfy = (n.server || "").trim(); _SECRET_ORIG.ntfyKey = n.token || "";
    document.getElementById("setCheckSeconds").value  = n.check_seconds ?? 60;
    document.getElementById("setAlertAfter").value    = n.alert_after_minutes ?? 5;
    document.getElementById("setQuietEnabled").checked = !!n.quiet_enabled;
    document.getElementById("setSuppressHostDown").checked = n.suppress_when_host_down !== false;
    if (n.quiet_start) document.getElementById("setQuietStart").value = n.quiet_start;
    if (n.quiet_end)   document.getElementById("setQuietEnd").value   = n.quiet_end;
    onQuietToggle();
    document.getElementById("setNtfyTestResult").style.display = "none";

    const tg = telegram || {};
    document.getElementById("setTgEnabled").checked = !!tg.enabled;
    document.getElementById("setTgToken").value     = tg.token   || "";
    document.getElementById("setTgChat").value      = tg.chat_id || "";
    for (const id of ["setTgTestResult", "setTgFindResult"]) document.getElementById(id).style.display = "none";

    const sp = statuspage || {};
    document.getElementById("setSpEnabled").checked = !!sp.enabled;
    document.getElementById("setSpUrl").value   = sp.url   || "";
    document.getElementById("setSpToken").value = sp.token || "";
    document.getElementById("setSpStale").value = sp.stale_minutes || 5;
    loadMonitorHealth();
    _SECRET_ORIG.sp = (sp.url || "").trim(); _SECRET_ORIG.spKey = sp.token || "";
    secretMoveCheck();
    document.getElementById("setSpTestResult").style.display = "none";

    const ct = change_tracking || {};
    document.getElementById("setCtEnabled").checked          = !!ct.enabled;
    document.getElementById("setCtHostNew").checked          = ct.host_new         !== false;
    document.getElementById("setCtPortOpened").checked       = ct.port_opened      !== false;
    document.getElementById("setCtPortClosed").checked       = ct.port_closed      !== false;
    document.getElementById("setCtMacChanged").checked       = ct.mac_changed      !== false;
    document.getElementById("setCtHostnameChanged").checked  = ct.hostname_changed !== false;
    document.getElementById("setCtOffline").checked          = ct.host_offline     !== false;
    document.getElementById("setCtOnline").checked           = ct.host_online      !== false;
    document.getElementById("setCtRetention").value          = ct.retention_days ?? 90;

    const ih = ip_history || {};
    document.getElementById("setIphStale").value = ih.stale_days ?? 30;
    document.getElementById("setIphGone").value  = ih.gone_days ?? 60;

    const lv = liveness || {};
    document.getElementById("setLvEnabled").checked  = lv.enabled !== false;
    document.getElementById("setLvInterval").value   = lv.interval_minutes ?? 3;
    document.getElementById("setLvOfflineAfter").value = lv.offline_after ?? 3;

    await loadNewPerNet();                                               // F-49
    window.loadFoldMode?.();                                             // S-53
    window.loadAnnouncements?.();                                        // S-57
    const ca = change_alerts || {};
    document.getElementById("setCaEnabled").checked          = !!ca.enabled;
    document.getElementById("setCaScope").value              = ca.scope || "static";
    document.getElementById("setCaHostNew").checked          = ca.host_new         !== false;
    document.getElementById("setCaPortOpened").checked       = ca.port_opened      !== false;
    document.getElementById("setCaPortClosed").checked       = !!ca.port_closed;
    document.getElementById("setCaMacChanged").checked       = !!ca.mac_changed;
    document.getElementById("setCaMacShared").checked        = ca.mac_shared !== false;
    document.getElementById("setCaKeyRefused").checked       = ca.api_key_refused !== false;
    document.getElementById("setCaHostnameChanged").checked  = !!ca.hostname_changed;
    document.getElementById("setCaOffline").checked          = ca.host_offline     !== false;
    document.getElementById("setCaOnline").checked           = ca.host_online      !== false;
    document.getElementById("setCaIncludeMac").checked       = !!ca.include_mac;
    document.getElementById("setCaIncludeAliases").checked   = ca.include_aliases !== false;
    document.getElementById("setCaOnScan").checked           = ca.on_scan          !== false;
    document.getElementById("setCaDigest").checked           = ca.digest_enabled   !== false;
    document.getElementById("setCaDigestTime").value         = ca.digest_time || "08:00";
    document.getElementById("setCaDigestServices").checked   = ca.digest_services !== false;
    document.getElementById("setCaDigestAi").checked         = !!ca.digest_ai;
    needsInUse(document.getElementById("setCaDigestAi"), ca.digest_ai);   // keeps the AI summary line when it's on
    needsInUse(document.getElementById("setCaDigestAiModel"), ca.digest_ai);
    fillDigestModelSelect(ca.digest_ai_model || "");
    document.getElementById("digestPreview").hidden = true;
    levelInUse("frames", !!document.getElementById("setFrameOrigins").value.trim());
    document.querySelectorAll("#settingsPage [data-fold-form]").forEach(levelFoldForm);   // after the values are in
  } catch (e) { console.warn("Settings load:", e.message); }
  _setDirty(false);
}

// Digest AI model: "" = the default model from Settings → AI, or a model of its own
function fillDigestModelSelect(current) {
  const el = document.getElementById("setCaDigestAiModel");
  const def = AI_DEFAULT_MODEL ? ` (${AI_DEFAULT_MODEL.replace(":latest", "")})` : "";
  const models = [...AI_MODELS];
  if (current && !models.includes(current)) models.unshift(current);
  el.innerHTML = `<option value="">Default model${escHtml(def)}</option>` +
    models.map(m => `<option value="${escHtml(m)}">${escHtml(m.replace(":latest", ""))}</option>`).join("");
  el.value = current;
}

// Shows the digest as it would be sent right now (with the settings on screen,
// saved or not). Nothing is sent.
async function previewDigest() {
  const box = document.getElementById("digestPreview");
  const ai = document.getElementById("setCaDigestAi").checked;
  const model = document.getElementById("setCaDigestAiModel").value;
  const services = document.getElementById("setCaDigestServices").checked;
  box.hidden = false;
  box.innerHTML = `<div class="text-3">${ai ? "Asking the AI for a summary… (up to 60 seconds)" : "Building the preview…"}</div>`;
  try {
    const d = await api("POST", "/api/digest/preview", { ai, services, model });
    if (!d.title) {
      box.innerHTML = `<div class="text-3">Nothing to report from the last 24 hours, so no digest would be sent right now.</div>`;
      return;
    }
    const note = d.ai_error
      ? `<div class="digest-preview-note">AI summary left out: ${escHtml(d.ai_error)}</div>` : "";
    box.innerHTML = `${note}<div class="digest-preview-title">${escHtml(d.title)}</div>
      <pre class="digest-preview-body">${escHtml(d.body)}</pre>
      <p class="note">Preview only — nothing was sent.</p>`;
  } catch (e) {
    box.innerHTML = `<div class="digest-preview-note">Preview failed: ${escHtml(e.message)}</div>`;
  }
}

function onQuietToggle() {
  const on = document.getElementById("setQuietEnabled").checked;
  document.getElementById("setQuietRange").style.display = on ? "inline-flex" : "none";
}

// F-16: a hidden saved secret only goes to the address it was saved for. When the
// address changes and the secret wasn't retyped, a tick box asks to send it anyway.
const _SECRET_ORIG = {};
const _SECRET_FIELDS = {
  ai:   { row: "setKeyMoveRow",  ok: "setKeyMoveOk",  key: "setApiKey",
          addr: () => _aiAddr(document.getElementById("setProvider").value, document.getElementById("setBaseUrl").value) },
  ntfy: { row: "setNtfyMoveRow", ok: "setNtfyMoveOk", key: "setNtfyToken",
          addr: () => document.getElementById("setNtfyServer").value.trim() },
  sp:   { row: "setSpMoveRow",   ok: "setSpMoveOk",   key: "setSpToken",
          addr: () => document.getElementById("setSpUrl").value.trim() },
};
// Same rule as the server's _ai_addr: Anthropic always uses its own address.
function _aiAddr(provider, url) {
  provider = provider || "none";
  if (provider === "anthropic") return "anthropic";
  return `${provider}|${_normAddr(url || PROVIDER_URLS[provider] || "")}`;
}
const _normAddr = a => String(a || "").trim().replace(/\/+$/, "").toLowerCase();

function _secretMoving(name) {
  const f = _SECRET_FIELDS[name], saved = _SECRET_ORIG[name + "Key"];
  if (!saved || document.getElementById(f.key).value !== saved) return false;   // nothing saved, or retyped
  if (name === "ai" && document.getElementById("setProvider").value === "none") return false;
  return _normAddr(f.addr()) !== _normAddr(_SECRET_ORIG[name]);
}

function secretMoveCheck() {
  for (const name of Object.keys(_SECRET_FIELDS)) {
    const f = _SECRET_FIELDS[name], row = document.getElementById(f.row);
    if (!row) continue;
    const moving = _secretMoving(name);
    if (!moving) document.getElementById(f.ok).checked = false;
    row.hidden = !moving;
  }
}

// After a save: what the server now holds is the new "saved" address and secret.
function _rememberSecrets(saved) {
  if (!saved) return;
  const set = (id, v) => { const el = document.getElementById(id); el.value = v || ""; el.type = "password"; };
  if (saved.llm) {
    _SECRET_ORIG.ai = _aiAddr(saved.llm.provider, saved.llm.base_url);
    _SECRET_ORIG.aiKey = saved.llm.api_key || "";
    set("setApiKey", saved.llm.api_key);
  }
  if (saved.notifications) {
    _SECRET_ORIG.ntfy = (saved.notifications.server || "").trim();
    _SECRET_ORIG.ntfyKey = saved.notifications.token || "";
    set("setNtfyToken", saved.notifications.token);
  }
  if (saved.telegram) set("setTgToken", saved.telegram.token);
  if (saved.statuspage) {
    _SECRET_ORIG.sp = (saved.statuspage.url || "").trim();
    _SECRET_ORIG.spKey = saved.statuspage.token || "";
    set("setSpToken", saved.statuspage.token);
  }
  secretMoveCheck();
}

function _moveSecret(name) {
  return _secretMoving(name) && document.getElementById(_SECRET_FIELDS[name].ok).checked;
}

function _numCtxValue() {
  const n = parseInt(document.getElementById("setNumCtx").value);
  return Number.isNaN(n) ? 8192 : Math.max(0, n);
}

// What the model can read at most and how it's loaded now (Ollama only)
let _ctxInfo = null;
async function loadCtxInfo() {
  _ctxInfo = null;
  if (document.getElementById("setProvider").value === "ollama") {
    try { _ctxInfo = await api("GET", `/api/ai/context?model=${encodeURIComponent(document.getElementById("setModel").value.trim())}`); }
    catch (e) { _ctxInfo = { error: e.message }; }
  }
  showCtxInfo();
}

function _gb(bytes) { return (bytes / 1e9).toFixed(1) + " GB"; }

function showCtxInfo() {
  const el = document.getElementById("setCtxInfo");
  const i = _ctxInfo;
  if (!el) return;
  if (!i || !i.model || document.getElementById("setProvider").value !== "ollama") { el.hidden = true; return; }
  el.hidden = false;
  el.classList.remove("ctx-warn");
  if (i.error) { el.textContent = i.error; return; }
  const n = _numCtxValue(), fmt = x => Number(x).toLocaleString("en-US");
  const parts = [];
  if (i.max) parts.push(`This model can read up to <b>${fmt(i.max)}</b> tokens.`);
  if (n && i.max && n > i.max) {
    parts.push(`${fmt(n)} is more than that, so Ollama will use ${fmt(i.max)} at most.`);
    el.classList.add("ctx-warn");
  }
  const L = i.loaded;
  if (L && L.size) {
    const gpu = Math.round(100 * L.vram / L.size);
    let line = `Loaded now with ${fmt(L.context || 0)} tokens, using ${_gb(L.size)}`;
    line += gpu >= 100 ? ", all on the GPU." : gpu <= 0 ? ", all on the CPU (slow)." :
      `: ${gpu}% on the GPU, the rest on the CPU (slower). A smaller Context would fit the GPU.`;
    if (gpu < 100) el.classList.add("ctx-warn");
    if (L.context && n && L.context !== n) line += " A new size takes effect with the next question.";
    parts.push(line);
  } else {
    parts.push("It isn't loaded right now; Ollama loads it with the next question.");
  }
  // S-48: the facts and warnings stay visible; the advice on sizing is behind the ⓘ
  el.innerHTML = `<span data-tip-row>${parts.join(" ")}${tipBtn("The real limit is the memory on the Ollama machine: try a bigger size, then check it stays all on the GPU.", "the context size")}</span>`;
}

function onSettingsProviderChange() {
  const p = document.getElementById("setProvider").value;
  const urlRow = document.getElementById("setUrlRow");
  const keyRow = document.getElementById("setKeyRow");
  const urlInput = document.getElementById("setBaseUrl");
  const keyInput = document.getElementById("setApiKey");

  urlRow.style.display = (p === "ollama" || p === "openai") ? "" : "none";
  keyRow.style.display = (p === "openai" || p === "anthropic") ? "" : "none";
  document.getElementById("setCtxRow").style.display = p === "ollama" ? "" : "none";
  showCtxInfo();

  if (urlInput.value === "" || Object.values(PROVIDER_URLS).includes(urlInput.value)) {
    urlInput.value = PROVIDER_URLS[p] || "";
  }
  if (PROVIDER_KEY_PLACEHOLDER[p]) {
    keyInput.placeholder = PROVIDER_KEY_PLACEHOLDER[p];
  }
  secretMoveCheck();
}

// ── Security: strict mode (what the browser blocked / would block) ───────────────

async function loadCspReports() {
  const sum = document.getElementById("cspSummary"), list = document.getElementById("cspList");
  let rows = [], status = { strict: true };
  try {
    [rows, status] = await Promise.all([api("GET", "/api/security/reports"), api("GET", "/api/security/status")]);
  } catch (_) { sum.textContent = "Couldn't load the report."; return; }
  if (!status.strict) document.getElementById("cspModeText").textContent =
    "Strict mode is off (BOLTARR_ALLOW_INLINE_SCRIPTS is set). Your browser blocks nothing and only reports what strict mode would block.";
  // A frame block is the protection working (another site tried to embed Boltarr),
  // never a broken Boltarr page — so it gets its own calm line, not the red warning.
  const isFrame  = r => r.directive === "frame-ancestors";
  const framed   = rows.filter(r => r.mode === "enforced" && isFrame(r));
  const enforced = rows.filter(r => r.mode === "enforced" && !isFrame(r));
  const strict   = rows.filter(r => r.mode !== "enforced");
  const parts = [];
  if (enforced.length) parts.push(`<span style="color:var(--red-text)">⚠ ${enforced.length} thing${enforced.length === 1 ? "" : "s"} blocked by the current rules — something may not work</span>`);
  if (framed.length) {
    const times = framed.reduce((n, r) => n + r.count, 0);
    parts.push(`<span style="color:var(--text-2)">🛡 A site was stopped from showing Boltarr in a frame (×${times}). If that was your dashboard, add it under Allowed dashboards.</span>`);
  }
  if (strict.length) parts.push(status.strict
    ? `${strict.length} old report${strict.length === 1 ? "" : "s"} from before strict mode (safe to clear)`
    : `${strict.length} place${strict.length === 1 ? "" : "s"} would be blocked in strict mode`);
  if (!rows.length) parts.push(status.strict ? "Nothing blocked." : "Nothing reported yet — use Boltarr normally and check back.");
  sum.innerHTML = parts.join("<br>");
  list.innerHTML = rows.length ? rows.slice(0, 100).map(r => {
    const where = r.source ? `${r.source.replace(location.origin, "")}${r.line ? ":" + r.line : ""}` : "";
    return `<div class="csp-row${r.mode === "enforced" && !isFrame(r) ? " csp-enforced" : ""}">
      <span class="mono">${escHtml(r.directive)}</span>
      <span class="mono text-3">${escHtml(r.sample || r.blocked || "")}</span>
      <span class="text-3">${escHtml(where)} · ×${r.count}</span></div>`;
  }).join("") : "";
  document.getElementById("cspListBtn").hidden = !rows.length;
}

function toggleCspList() {
  const list = document.getElementById("cspList");
  list.hidden = !list.hidden;
  document.getElementById("cspListBtn").textContent = list.hidden ? "Show details" : "Hide details";
}

async function clearCspReports() {
  await api("DELETE", "/api/security/reports");
  loadCspReports();
}

// What each section's fields hold right now — used by Save and by that section's Test button
function _llmPayload() {
  return {
    provider:     document.getElementById("setProvider").value,
    base_url:     document.getElementById("setBaseUrl").value.trim(),
    api_key:      document.getElementById("setApiKey").value,
    model:        document.getElementById("setModel").value.trim(),
    timeout:      parseInt(document.getElementById("setTimeout").value) || 120,
    long_timeout: parseInt(document.getElementById("setLongTimeout").value) || 600,
    num_ctx:      _numCtxValue(),
    move_secret:  _moveSecret("ai"),
  };
}
function _ntfyPayload() {
  return {
    enabled: document.getElementById("setNtfyEnabled").checked,
    server:  document.getElementById("setNtfyServer").value.trim(),
    topic:   document.getElementById("setNtfyTopic").value.trim(),
    token:   document.getElementById("setNtfyToken").value,
    check_seconds: Math.max(15, Math.min(600, parseInt(document.getElementById("setCheckSeconds").value) || 60)),
    alert_after_minutes: parseInt(document.getElementById("setAlertAfter").value) || 0,
    quiet_enabled: document.getElementById("setQuietEnabled").checked,
    quiet_start:   document.getElementById("setQuietStart").value,
    quiet_end:     document.getElementById("setQuietEnd").value,
    suppress_when_host_down: document.getElementById("setSuppressHostDown").checked,
    move_secret: _moveSecret("ntfy"),
  };
}
function _tgPayload() {
  return {
    enabled: document.getElementById("setTgEnabled").checked,
    token:   document.getElementById("setTgToken").value.trim(),
    chat_id: document.getElementById("setTgChat").value.trim(),
  };
}
function _spPayload() {
  return {
    enabled: document.getElementById("setSpEnabled").checked,
    url:     document.getElementById("setSpUrl").value.trim(),
    token:   document.getElementById("setSpToken").value,
    stale_minutes: _staleMinutes(),
    move_secret: _moveSecret("sp"),
  };
}

// Save every tab at once (the save bar)
async function saveSettings() {
  const payload = _llmPayload();
  const ctPayload = {
    enabled:          document.getElementById("setCtEnabled").checked,
    host_new:         document.getElementById("setCtHostNew").checked,
    port_opened:      document.getElementById("setCtPortOpened").checked,
    port_closed:      document.getElementById("setCtPortClosed").checked,
    mac_changed:      document.getElementById("setCtMacChanged").checked,
    hostname_changed: document.getElementById("setCtHostnameChanged").checked,
    host_offline:     document.getElementById("setCtOffline").checked,
    host_online:      document.getElementById("setCtOnline").checked,
    retention_days:   parseInt(document.getElementById("setCtRetention").value) || 90,
  };
  const lvPayload = {
    enabled:          document.getElementById("setLvEnabled").checked,
    interval_minutes: parseInt(document.getElementById("setLvInterval").value) || 3,
    offline_after:    parseInt(document.getElementById("setLvOfflineAfter").value) || 3,
  };
  const caPayload = {
    enabled:          document.getElementById("setCaEnabled").checked,
    scope:            document.getElementById("setCaScope").value,
    host_new:         document.getElementById("setCaHostNew").checked,
    port_opened:      document.getElementById("setCaPortOpened").checked,
    port_closed:      document.getElementById("setCaPortClosed").checked,
    mac_changed:      document.getElementById("setCaMacChanged").checked,
    mac_shared:       document.getElementById("setCaMacShared").checked,
    api_key_refused:  document.getElementById("setCaKeyRefused").checked,
    hostname_changed: document.getElementById("setCaHostnameChanged").checked,
    host_offline:     document.getElementById("setCaOffline").checked,
    host_online:      document.getElementById("setCaOnline").checked,
    include_mac:      document.getElementById("setCaIncludeMac").checked,
    include_aliases:  document.getElementById("setCaIncludeAliases").checked,
    on_scan:          document.getElementById("setCaOnScan").checked,
    digest_enabled:   document.getElementById("setCaDigest").checked,
    digest_time:      document.getElementById("setCaDigestTime").value,
    digest_services:  document.getElementById("setCaDigestServices").checked,
    digest_ai:        document.getElementById("setCaDigestAi").checked,
    digest_ai_model:  document.getElementById("setCaDigestAiModel").value,
  };
  const generalPayload = { timezone: document.getElementById("setTimezone").value,
                           short_names: document.getElementById("setShortNames").checked };
  try {
    // One request: the server checks every section and saves all or nothing
    const saved = await api("PUT", "/api/settings/all", {
      general:         generalPayload,
      llm:             payload,
      notifications:   _ntfyPayload(),
      telegram:        _tgPayload(),
      statuspage:      _spPayload(),
      change_tracking: ctPayload,
      liveness:        lvPayload,
      ip_history: {
        stale_days: parseInt(document.getElementById("setIphStale").value, 10) || 30,
        gone_days:  parseInt(document.getElementById("setIphGone").value, 10)  || 60,
      },
      change_alerts:   caPayload,
      ai_history:      _aiHistoryPayload(),
      security:        { frame_origins: document.getElementById("setFrameOrigins").value.trim() },
      internet_check:  { enabled: document.getElementById("setInetOn").checked,
                         interval_minutes: parseInt(document.getElementById("setInetEvery").value, 10) || 1,
                         targets: document.getElementById("setInetTargets").value.trim() || "1.1.1.1, 9.9.9.9" },
    });
    APP_TZ = generalPayload.timezone;
    _rememberSecrets(saved);   // the new addresses are now the saved ones (F-16)
    try { await saveNewPerNet(); }    // F-49: each network's choice lives on the network itself
    catch (e) {
      tell("Everything else was saved, but not the per-network new-device choices", "Settings → Alerts → New devices, per network:\n\n" + e.message);
      return;
    }
    try { await saveLoginProxy(); }   // Login & Security → Login service in front (its own server part)
    catch (e) {
      tell("Everything else was saved, but not the login service settings", "Settings → Login & Security → Login service in front:\n\n" + e.message);
      return;                           // the save bar stays, so they can be fixed and saved
    }
    _setDirty(false);
    refreshAfterSave(loadAiHistory);
    await refreshAfterSave(loadModels);
    updateAiStatusDot(payload.provider !== "none");
    setFeatureReady("sp", !!saved.statuspage?.enabled);
    // times may now render in a different zone — refresh the visible time views
    if (document.getElementById("scan-panel-history")?.style.display !== "none") refreshAfterSave(loadScans);
    if (document.getElementById("scan-panel-changes")?.style.display !== "none") refreshAfterSave(loadChanges);
    if (document.getElementById("scan-panel-schedules")?.style.display !== "none") refreshAfterSave(loadSchedules);
    if (currentHostsTab === "iphistory" && document.getElementById("panel-hosts").classList.contains("active")) refreshAfterSave(loadIpHistory);
    if (generalPayload.short_names !== _shortNamesSaved) {   // every device name may look different now (S-27)
      _shortNamesSaved = generalPayload.short_names;
      refreshAfterSave(async () => { await Promise.all([loadHosts(), loadServicesData()]); renderHostsTable(); await loadGraph(); });
    }
    showToast("Settings saved");
  } catch (e) {
    tell("Settings not saved", "Nothing was changed.\n\n" + e.message);
  }
}

function generateStatusToken() {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes).map(b => b.toString(16).padStart(2, "0")).join("");
  const el = document.getElementById("setSpToken");
  el.type = "text";                        // reveal so it can be copied
  el.value = "boltarr_status_" + hex;
  el.focus(); el.select();
  _setDirty(true);
  showToast("Token generated — Save here, and put the same value in the status app's .env");
}

async function testStatusPush() {
  const resultEl = document.getElementById("setSpTestResult");
  resultEl.style.display = "";
  resultEl.className = "settings-test-result";
  resultEl.textContent = "Pushing…";
  try {
    // pushes with what's on screen; nothing is saved until Save
    const r = await api("POST", "/api/statuspage/test", _spPayload());
    if (r.ok) {
      resultEl.className = "settings-test-result ok";
      resultEl.textContent = "✓ Pushed to the status app";
    } else {
      resultEl.className = "settings-test-result err";
      resultEl.textContent = "✗ " + (r.error || "failed");
    }
  } catch (e) {
    resultEl.className = "settings-test-result err";
    resultEl.textContent = "✗ " + e.message;
  }
  loadMonitorHealth();
}

async function testNotification() {
  const resultEl = document.getElementById("setNtfyTestResult");
  resultEl.style.display = "";
  resultEl.className = "settings-test-result";
  resultEl.textContent = "Sending…";
  try {
    const result = await api("POST", "/api/notifications/test", _ntfyPayload());
    if (result.ok) {
      resultEl.className = "settings-test-result ok";
      resultEl.textContent = "✓ Sent — check your phone";
    } else {
      resultEl.className = "settings-test-result err";
      resultEl.textContent = "✗ " + (result.error || "failed");
    }
  } catch (e) {
    resultEl.className = "settings-test-result err";
    resultEl.textContent = "✗ " + e.message;
  }
  loadMonitorHealth();
}

// S-24: Telegram (Settings → Alerts)
function _resultLine(id, ok, text) {
  const el = document.getElementById(id);
  el.style.display = "";
  el.className = "settings-test-result" + (ok === true ? " ok" : ok === false ? " err" : "");
  el.textContent = text;
}

async function testTelegram() {
  _resultLine("setTgTestResult", null, "Sending…");
  try {
    const r = await api("POST", "/api/notifications/telegram/test", _tgPayload());
    _resultLine("setTgTestResult", r.ok, r.ok ? "✓ Sent — check Telegram" : "✗ " + (r.error || "failed"));
  } catch (e) {
    _resultLine("setTgTestResult", false, "✗ " + e.message);
  }
  loadMonitorHealth();
}

async function findTelegramChat() {
  _resultLine("setTgFindResult", null, "Looking…");
  try {
    const r = await api("POST", "/api/notifications/telegram/find-chat", _tgPayload());
    if (!r.ok) return _resultLine("setTgFindResult", false, "✗ " + (r.error || "failed"));
    const chat = document.getElementById("setTgChat");
    chat.value = r.chat_id;
    chat.dispatchEvent(new Event("input", { bubbles: true }));   // counts as an unsaved change
    const found = r.type === "private" ? `your chat${r.name ? ` with ${r.name}` : ""}`
      : `the ${r.type === "channel" ? "channel" : "group"}${r.name ? ` "${r.name}"` : ""}`;
    _resultLine("setTgFindResult", true, `✓ Found ${found}. Send a test, then Save.`);
  } catch (e) {
    _resultLine("setTgFindResult", false, "✗ " + e.message);
  }
}

// ── AI history (Settings → AI) ───────────────────────────────────────────────

function _aiHistoryPayload() {
  const keep = parseInt(document.getElementById("setAiHistKeep").value, 10);
  const days = parseInt(document.getElementById("setAiHistDays").value, 10);
  return {
    enabled:       document.getElementById("setAiHistEnabled").checked,
    keep_per_item: Math.max(1, isNaN(keep) ? 10 : keep),
    keep_days:     Math.max(0, isNaN(days) ? 90 : days),
  };
}

// The warning under the tick follows what's on screen (before Save)
function aiHistoryChanged() {
  const { enabled, keep_days } = _aiHistoryPayload();
  const note = document.getElementById("aiHistOffNote");
  note.hidden = enabled;
  note.textContent = keep_days
    ? `⚠ Saving is off: nothing new is saved, and your saved results are hidden. They'll still be deleted after ${keep_days} days (set above). Turn saving back on to see them again, or click Clean history to delete them now.`
    : "⚠ Saving is off: nothing new is saved, and your saved results are hidden. They're kept until you click Clean history. Turn saving back on to see them again.";
}

// The saved count next to Clean history, and the past digests under Preview
async function loadAiHistory() {
  try {
    const { count } = await api("GET", "/api/ai-history");
    document.getElementById("aiHistCount").textContent =
      count ? `${count} saved result${count === 1 ? "" : "s"}` : "Nothing saved";
    document.getElementById("aiHistConfirmText").textContent =
      `Delete all ${count} saved AI result${count === 1 ? "" : "s"}? This can't be undone.`;
  } catch (e) { document.getElementById("aiHistCount").textContent = ""; }
  try {
    const { digests } = await api("GET", "/api/digest/history");
    document.getElementById("pastDigests").innerHTML = digests.length
      ? `<details class="ai-earlier"><summary>Past digests (${digests.length})</summary>${digests.map(d => `
          <div class="ai-earlier-item">
            <div class="analysis-meta">${escHtml(aiMeta(d))}</div>
            <div class="digest-preview-title">${escHtml(d.title)}</div>
            <div class="explain-text">${escHtml(d.summary || "")}</div>
            <details class="ai-earlier-full"><summary>Full digest</summary>
              <pre class="digest-preview-body">${escHtml(d.body)}</pre></details>
          </div>`).join("")}</details>`
      : "";
  } catch (e) { document.getElementById("pastDigests").innerHTML = ""; }
  try {
    const { actions } = await api("GET", "/api/ai-actions/log");
    document.getElementById("aiActionsLog").innerHTML = actions.length
      ? `<details class="ai-earlier"><summary>AI actions (${actions.length})</summary>${actions.map(_aiLogItemHtml).join("")}</details>`
      : `<p class="note">AI actions: none recorded yet.</p>`;
  } catch (e) { document.getElementById("aiActionsLog").innerHTML = ""; }
}

const _AI_LOG_RESULT = { done: ["✓ Done", "ai-action-ok"], failed: ["✕ Failed", "ai-action-fail"], cancelled: ["Cancelled", "text-3"] };

function _aiLogItemHtml(a) {
  const [label, cls] = _AI_LOG_RESULT[a.result] || [a.result, "text-3"];
  const detail = (a.detail || []).map(([k, v]) =>
    `<div class="ai-action-row"><span class="text-3">${escHtml(k)}</span><span>${escHtml(v)}</span></div>`).join("");
  return `<div class="ai-earlier-item ai-log-item">
      <div class="analysis-meta">${escHtml(aiMeta(a))}</div>
      <div class="ai-log-head"><span class="ai-action-title">${escHtml(a.title)}</span><span class="${cls}">${escHtml(label)}</span></div>
      ${detail}
      ${a.result === "failed" && a.message ? `<div class="ai-action-fail">${escHtml(a.message)}</div>` : ""}
      ${a.asked ? `<div class="text-3 ai-log-asked">You asked: “${escHtml(a.asked)}”</div>` : ""}
    </div>`;
}

function askCleanAiHistory()    { document.getElementById("aiHistConfirm").hidden = false; }
function cancelCleanAiHistory() { document.getElementById("aiHistConfirm").hidden = true; }

async function cleanAiHistory() {
  try {
    const { deleted } = await api("POST", "/api/ai-history/clean");
    cancelCleanAiHistory();
    // the Analyze Network window may still show a deleted result
    const net = document.getElementById("networkAnalysisResult");
    if (net && net.dataset.state === "shown") {
      delete net.dataset.state;
      net.innerHTML = `<div style="padding:20px 0;font-size:12px;color:var(--text-3);text-align:center">Click "Run Analysis" to analyze the full network with AI.</div>`;
    }
    showToast(`Deleted ${deleted} saved AI result${deleted === 1 ? "" : "s"}`);
    refreshAfterSave(loadAiHistory);
  } catch (e) { showToast("Clean history failed: " + e.message); }
}

// Suggestions under the Default Model box: the AI server's models. The box still
// takes any typed name, for models the server doesn't list.
function fillModelSuggestions(models) {
  const list = document.getElementById("setModelList");
  if (!list) return;
  list.innerHTML = (models || []).map(m => `<option value="${escHtml(m)}"></option>`).join("");
}

async function testLLMConnection() {
  const resultEl = document.getElementById("setTestResult");
  resultEl.style.display = "";
  resultEl.className = "settings-test-result";
  resultEl.textContent = "Testing…";
  try {
    // tests what's on screen; nothing is saved until Save
    const result = await api("POST", "/api/settings/test", _llmPayload());
    if (result.ok) {
      resultEl.classList.add("test-ok");
      const mList = result.models?.length ? result.models.slice(0,5).join(", ") : "no models listed";
      resultEl.textContent = `✓ Connected. Models: ${mList}`;
      fillModelSuggestions(result.models || []);
    } else {
      resultEl.classList.add("test-fail");
      resultEl.textContent = `✗ ${result.error}`;
    }
  } catch (e) {
    resultEl.classList.add("test-fail");
    resultEl.textContent = `✗ ${e.message}`;
  }
}

function updateAiStatusDot(configured) {
  const dot = document.getElementById("aiStatusDot");
  if (!dot) return;
  dot.className = "ai-status-dot " + (configured ? "ai-status-ok" : "ai-status-none");
  const word = configured ? "AI set up" : "AI not set up";        // S-48: the colour's meaning, in words
  dot.title = word;
  const sr = dot.querySelector(".sr-only");
  if (sr) sr.textContent = word; else dot.insertAdjacentHTML("beforeend", `<span class="sr-only">${word}</span>`);
  setFeatureReady("ai", configured);
}

// F-27: the "may be out of date" minutes (1–1440; empty or bad -> 5).
function _staleMinutes() {
  const n = parseInt(document.getElementById("setSpStale").value, 10);
  return Number.isFinite(n) ? Math.min(1440, Math.max(1, n)) : 5;
}

// F-27: the last ntfy send and status-page push, so a failure isn't silent.
function _healthText(h, okWord) {
  if (!h) return null;
  const failed = h.last_error && (!h.last_ok || h.last_error_at > h.last_ok);
  if (failed) return { bad: true, text: `Last ${okWord} failed ${fmtLocal(h.last_error_at)}: ${h.last_error}` };
  if (h.last_ok) return { bad: false, text: `Last ${okWord} OK ${fmtLocal(h.last_ok)}${_agoNote(h.last_ok)}` };
  return null;
}
// Polish bundle (F-47): "(3 min ago)" so a stuck push shows at a glance
function _agoNote(ts) {
  const m = (Date.now() - Date.parse(ts)) / 60000;
  return Number.isFinite(m) && m >= 0 && m < 1440 ? ` (${_ago(ts)})` : "";
}
// …and the line keeps itself current while Settings → Status page is open (it used to show the
// time from when you opened Settings, so working pushes looked stuck).
setInterval(() => {
  if (!document.hidden && currentSettingsTab === "statuspage"
      && document.getElementById("panel-settings")?.classList.contains("active")) loadMonitorHealth();
}, 30000);
async function loadMonitorHealth() {
  let d;
  try { d = await api("GET", "/api/monitor/health"); } catch { return; }
  const show = (id, r, extra) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.hidden = !r && !extra;
    el.classList.toggle("bad", !!(r && r.bad));
    el.textContent = [r && r.text, extra].filter(Boolean).join(" · ");
  };
  const held = d.held_alerts ? `${d.held_alerts} alert${d.held_alerts > 1 ? "s" : ""} waiting to be sent` : "";
  show("setNtfyHealth", _healthText(d.notify, "send"), held);
  show("setTgHealth", _healthText(d.telegram, "send"));
  show("setSpHealth", _healthText(d.push, "push"));
}

// ms: how long it stays; give errors longer so they can be read (F-44)
// ── Messages at the top (S-34; S-32 keyboard + screen readers) ──────────────────────────────
// The message box exists from the start (an empty role="status"), so screen readers announce even
// the first message. Mouse over it OR keyboard focus in it keeps it on screen. Hiding removes its
// buttons, so an old, invisible Undo can't be pressed. Alt+U runs the Undo of the message showing.
// S-32: the "/" search key, per browser (search.js reads it on each key press)
function setSlashSearch() {
  const on = !!this.checked;
  try { localStorage.setItem("boltarr.slashSearch", on ? "on" : "off"); } catch (_) {}
  document.querySelectorAll(".kb-l").forEach(x => { x.hidden = !on; });   // the hint only offers L when it works
  const k = document.querySelector(".gs-kbd"); if (k) k.hidden = !on;
}
function _syncSlashBox() {
  const b = document.getElementById("setSlashSearch");
  if (b) { let v = null; try { v = localStorage.getItem("boltarr.slashSearch"); } catch (_) {} b.checked = v !== "off"; }
}
if (document.readyState !== "loading") _syncSlashBox(); else document.addEventListener("DOMContentLoaded", _syncSlashBox);

function _toastBox() {
  let t = document.getElementById("_toast");
  if (t) return t;
  t = document.createElement("div");
  t.id = "_toast";
  t.className = "toast";
  t.setAttribute("role", "status");   // screen readers announce each message
  const hold = () => { t._hover = true; clearTimeout(t._hide); };
  const go = () => {
    if (t.matches(":hover") || t.contains(document.activeElement)) return;
    t._hover = false;
    clearTimeout(t._hide);
    t._hide = setTimeout(() => _toastHide(t), 2000);
  };
  t.addEventListener("mouseenter", hold); t.addEventListener("focusin", hold);
  t.addEventListener("mouseleave", go);   t.addEventListener("focusout", () => setTimeout(go, 0));
  document.body.appendChild(t);
  return t;
}
function _toastHide(t) {
  t.classList.remove("toast-show");
  t.querySelectorAll(".toast-action").forEach(b => b.remove());
  t._undo = null;
}
function showToast(msg, ms = 4000, action = null) {   // action = {label, run} (e.g. Undo), or a list of them
  if (typeof crumb === "function") crumb(msg);          // Bundle 2: kept for "what happened just before"
  const t = _toastBox();
  t.textContent = msg;
  t._undo = null;
  for (const a of (Array.isArray(action) ? action : action ? [action] : [])) {
    const b = document.createElement("button");
    b.type = "button"; b.className = "toast-action"; b.textContent = a.label;
    b.addEventListener("click", () => { _toastHide(t); a.run(); });
    t.append(" ", b);
    if (a.label === "Undo" && !t._undo) t._undo = b;
  }
  if (t._undo) t.insertAdjacentHTML("beforeend", '<span class="sr-only"> (Alt+U to undo)</span>');
  t.classList.add("toast-show");
  // a message you can undo glows for 2 s, so it's noticed (S-44); not with "reduce motion"
  t.classList.remove("toast-glow");
  if (action) { void t.offsetWidth; t.classList.add("toast-glow"); }
  clearTimeout(t._hide);
  if (!t._hover) t._hide = setTimeout(() => _toastHide(t), ms);
}
document.addEventListener("keydown", e => {
  if (!e.altKey || e.ctrlKey || e.metaKey || (e.key !== "u" && e.key !== "U" && e.code !== "KeyU")) return;
  const t = document.getElementById("_toast");
  if (!t || !t.classList.contains("toast-show") || !t._undo) return;
  e.preventDefault();
  t._undo.click();
});
if (document.body) _toastBox(); else document.addEventListener("DOMContentLoaded", _toastBox);


// ── Backup & Restore ─────────────────────────────────────────────────────────

// Data tab back to its starting state (on opening Settings)
function _resetDataTab() {
  const $ = id => document.getElementById(id);
  $("backupProtect").checked = true;
  $("backupPw").value = ""; $("backupPw2").value = "";
  $("backupErr").textContent = "";
  onBackupProtectChange();
  if (!restoreToken) $("restoreBox").hidden = true;
  $("resetKeepSettings").checked = true;
  $("resetConfirm").value = "";
  onResetConfirmInput();
}

// "download a backup of the current data" (from the Restore part): go to Backup
function focusBackup() {
  document.getElementById("backupForm").scrollIntoView({ block: "start", behavior: "smooth" });
  document.getElementById("backupPw").focus();
}

function onBackupProtectChange() {
  const on = document.getElementById("backupProtect").checked;
  document.getElementById("backupPwRows").hidden = !on;
  document.getElementById("backupNoPwWarn").hidden = on;
}

// S-31: everything as readable spreadsheets (no secrets), separate from Backup
async function exportEverything() {
  const btn = document.getElementById("exportAllBtn"), err = document.getElementById("exportAllErr");
  err.textContent = ""; btn.disabled = true; btn.textContent = "Preparing…";
  try {
    const r = await fetch("/api/export/all");
    if (!r.ok) throw new Error(apiErrorText(await r.text()));
    const name = (r.headers.get("content-disposition") || "").match(/filename=([^;]+)/)?.[1] || "boltarr-export.zip";
    const url = URL.createObjectURL(await r.blob());
    const a = document.createElement("a");
    a.href = url; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    showToast("Export downloaded");
  } catch (e) {
    err.textContent = "Export failed: " + e.message;
  } finally {
    btn.disabled = false; btn.textContent = "📄 Download export";
  }
}

async function doBackup(e) {
  e?.preventDefault();
  const $ = id => document.getElementById(id);
  const protect = $("backupProtect").checked, pw = $("backupPw").value;
  $("backupErr").textContent = "";
  if (protect) {
    if (pw.length < 8) return void ($("backupErr").textContent = "Password must be at least 8 characters.");
    if (pw !== $("backupPw2").value) return void ($("backupErr").textContent = "The two passwords don't match.");
  }
  $("backupGoBtn").disabled = true;
  try {
    const r = await fetchConfirmed("/api/backup", { method: "POST", headers: { "Content-Type": "application/json" },
                                           body: JSON.stringify({ password: protect ? pw : null }) });
    if (!r.ok) throw new Error(apiErrorText(await r.text()));
    const name = (r.headers.get("content-disposition") || "").match(/filename=([^;]+)/)?.[1] || "boltarr-backup.zip";
    const url = URL.createObjectURL(await r.blob());
    const a = document.createElement("a");
    a.href = url; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    $("backupPw").value = ""; $("backupPw2").value = "";
    showToast(protect ? "Protected backup downloaded" : "Backup downloaded");
  } catch (err) {
    $("backupErr").textContent = "Backup failed: " + err.message;
  } finally {
    $("backupGoBtn").disabled = false;
  }
}

// Restore is two steps: upload + check (nothing changes, the summary is shown),
// then apply. The apply runs in place on the server — no restart — and the
// page reloads itself afterwards, then shows a "restored" banner.
let restoreToken = null;

function _uploadWithProgress(url, file, onPct, password) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", url);
    xhr.setRequestHeader("X-Boltarr", "1");
    xhr.upload.onprogress = e => { if (e.lengthComputable) onPct(Math.round(e.loaded / e.total * 100)); };
    xhr.onload = () => {
      let body = null;
      try { body = JSON.parse(xhr.responseText); } catch (_) {}
      if (xhr.status >= 200 && xhr.status < 300) return resolve(body);
      const d = body && body.detail;
      const err = new Error(d && d.message ? d.message : (apiErrorText(xhr.responseText) || `Upload failed (${xhr.status})`));
      err.code = d && d.code;
      reject(err);
    };
    xhr.onerror = () => reject(new Error("Upload failed — check the connection"));
    const form = new FormData();
    form.append("file", file);
    if (password) form.append("password", password);
    xhr.send(form);
  });
}

let restoreFile = null;

async function restoreBackup(input) {
  const file = input.files[0];
  input.value = "";
  if (!file) return;
  if (restoreToken) api("DELETE", `/api/restore/${restoreToken}`).catch(() => {});
  restoreToken = null;
  restoreFile = file;
  document.getElementById("restoreFileName").textContent = file.name;
  document.getElementById("restoreBox").hidden = false;
  await _checkRestoreFile();
}

async function _checkRestoreFile(password) {
  const $ = id => document.getElementById(id);
  $("restoreUpload").hidden = false;
  $("restorePwBox").hidden = true;
  $("restoreSummary").hidden = true;
  $("restoreGoBtn").disabled = true;
  const setPct = p => { $("restoreUploadBar").style.width = p + "%"; $("restoreUploadPct").textContent = p < 100 ? `${p}%` : "Checking backup…"; };
  setPct(0);
  try {
    const chk = await _uploadWithProgress("/api/restore/check", restoreFile, setPct, password);
    restoreToken = chk.token;
    showRestoreSummary(chk);
  } catch (e) {
    if (e.code === "password_required" || e.code === "wrong_password") {
      $("restoreUpload").hidden = true;
      $("restorePwMsg").textContent = e.code === "wrong_password"
        ? "That password didn't work — try again." : "This backup is password-protected.";
      $("restorePwBox").hidden = false;
      $("restorePw").value = "";
      $("restorePw").focus();
      return;
    }
    $("restoreBox").hidden = true;
    tell("This backup can't be restored", "Nothing was changed.\n\n" + e.message);
  }
}

function _cmpVersion(a, b) {
  const pa = String(a).split(".").map(Number), pb = String(b).split(".").map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  return 0;
}

function showRestoreSummary(chk) {
  const $ = id => document.getElementById(id);
  const b = chk.backup, cur = chk.current;
  $("restoreDate").textContent = fmtLocal(b.created_at) || b.created_at;
  $("restoreVersion").textContent = b.version ? `v${b.version}` : "unknown (older backup)";
  $("restoreSettings").textContent = b.has_settings ? "Yes — settings are replaced too" : "No — current settings are kept";
  $("restoreProtected").textContent = b.protected ? "Yes 🔒" : "No";
  const rows = [["Hosts", "hosts"], ["Services", "services"], ["Subnets", "subnets"], ["Links", "connections"]];
  $("restoreCompare").innerHTML = rows.map(([label, k]) => {
    const now = cur[k] ?? "—", after = b.counts[k] ?? "—";
    const diff = typeof now === "number" && typeof after === "number" && now !== after ? " restore-diff" : "";
    return `<tr><td>${label}</td><td class="mono">${now}</td><td class="mono${diff}">${after}</td></tr>`;
  }).join("");
  // S-26: keys are never taken from a backup; say what happens to them
  const kNow = cur.api_keys || 0, kOld = b.counts.api_keys || 0;
  const keysLine = kNow ? `API keys: your ${kNow} current key${kNow === 1 ? " is" : "s are"} kept as ${kNow === 1 ? "it is" : "they are"} (keys are never taken from a backup).`
                 : kOld ? `API keys: ${kOld} key${kOld === 1 ? "" : "s"} from the backup come${kOld === 1 ? "s" : ""} back switched off. Turn on the ones you still use in Settings → Login & Security.`
                 : "";
  $("restoreKeys").textContent = keysLine; $("restoreKeys").hidden = !keysLine;
  // S-37: the login and the SSH keys — today's stay; the backup's login only with its password
  const lg = chk.login || {};
  $("restoreLogin").textContent = lg.mode === "kept" ? "Your login stays as it is now (username, password and login service)." : "";
  $("restoreLogin").hidden = lg.mode !== "kept";
  $("restoreLoginAsk").hidden = lg.mode !== "backup_has_login";
  if (lg.mode === "backup_has_login") { $("restoreLoginUser").textContent = lg.username || "admin"; $("restoreLoginPw").value = ""; }
  const ssh = chk.ssh || {};
  const sshLine = ssh.today ? `Your SSH keys stay as they are now (${ssh.today}). Keys you've removed since the backup won't come back, and won't be put on devices again.`
                : ssh.backup ? `${ssh.backup} SSH key${ssh.backup === 1 ? "" : "s"} come${ssh.backup === 1 ? "s" : ""} back from the backup: ${(ssh.from_backup || []).join(", ")}.` : "";
  $("restoreSsh").textContent = sshLine; $("restoreSsh").hidden = !sshLine;
  const back = chk.brings_back || [];
  const what = "tokens (ntfy, Telegram, status page, AI key)";
  const backLine = back.length ? `⚠ This backup also brings back its own ${what}. If you changed any since ${fmtLocal(b.created_at) || b.created_at}, change them again after restoring.` : "";
  $("restoreBringsBack").textContent = backLine; $("restoreBringsBack").hidden = !backLine;
  let note = "";
  if (chk.scan_running) note = "⏳ A scan is running. Wait for it to finish (or cancel it) before restoring.";
  else if (b.version && _cmpVersion(b.version, chk.current_version) > 0)
    note = `This backup was made by a newer Boltarr (v${b.version}) than this one (v${chk.current_version}). It will usually work, but update Boltarr first if you can.`;
  else if (b.version && _cmpVersion(b.version, chk.current_version) < 0)
    note = `Made by an older Boltarr (v${b.version}) — it's upgraded automatically while restoring.`;
  $("restoreNote").textContent = note;
  $("restoreNote").hidden = !note;
  $("restoreUpload").hidden = true;
  $("restoreSummary").hidden = false;
  $("restoreGoBtn").disabled = !!chk.scan_running;
}

function cancelRestore() {
  if (restoreToken) api("DELETE", `/api/restore/${restoreToken}`).catch(() => {});
  restoreToken = null;
  restoreFile = null;
  document.getElementById("restoreBox").hidden = true;
}

function _restoreStep(name, state) {   // state: active | done | fail
  const li = document.querySelector(`#restoreSteps [data-step="${name}"]`);
  if (li) li.className = state;
}

async function applyRestore() {
  if (!restoreToken) return;
  const $ = id => document.getElementById(id);
  const token = restoreToken;
  // S-37: a backup with its own login, onto a Boltarr without a password
  let body = {};
  if (!$("restoreLoginAsk").hidden) {
    const mode = (document.querySelector('input[name="restoreLoginMode"]:checked') || {}).value || "with";
    if (mode === "with" && !$("restoreLoginPw").value)
      return formMsg("restoreLoginPw", "Type the login password from that backup, or choose to restore without its login.");
    body = { login: mode, password: mode === "with" ? $("restoreLoginPw").value : "" };
  }
  $("restoreBox").hidden = true;
  $("restoreSteps").querySelectorAll("li").forEach(li => li.className = "");
  $("restoreOverlayTitle").textContent = "Restoring…";
  $("restoreOverlayMsg").textContent = "";
  $("restoreOverlayClose").hidden = true;
  $("restoreOverlay").hidden = false;
  _restoreStep("upload", "done");
  _restoreStep("restore", "active");
  window.onbeforeunload = () => "A restore is in progress.";
  try {
    const res = await api("POST", `/api/restore/${token}`, body);
    restoreToken = null;
    _restoreStep("restore", "done");
    _restoreStep("monitor", "active");
    await new Promise(r => setTimeout(r, 600));   // loops resume as the request returns
    _restoreStep("monitor", "done");
    _restoreStep("reload", "active");
    $("restoreOverlayTitle").textContent = "✅ Restore complete";
    try { sessionStorage.setItem("boltarrRestored", res.backup.created_at); } catch (_) {}
    window.onbeforeunload = null;
    for (let n = 3; n > 0; n--) {
      $("restoreOverlayMsg").textContent = `Reloading in ${n}…`;
      await new Promise(r => setTimeout(r, 1000));
    }
    location.reload();
  } catch (e) {
    window.onbeforeunload = null;
    if (/login password/.test(e.message || "")) {        // wrong backup login password: nothing changed, try again
      $("restoreOverlay").hidden = true;
      $("restoreBox").hidden = false;
      return formMsg("restoreLoginPw", e.message);
    }
    _restoreStep("restore", "fail");
    $("restoreOverlayTitle").textContent = "Restore didn't happen";
    $("restoreOverlayMsg").textContent = e.message + " Your data is unchanged.";
    $("restoreOverlayClose").hidden = false;
  }
}

function closeRestoreOverlay() {
  document.getElementById("restoreOverlay").hidden = true;
}

// After the post-restore reload: a banner saying which backup is now loaded
function showRestoredBanner() {
  let ts = null;
  try { ts = sessionStorage.getItem("boltarrRestored"); sessionStorage.removeItem("boltarrRestored"); } catch (_) {}
  if (!ts) return;
  const bar = document.createElement("div");
  bar.className = "restored-banner";
  bar.setAttribute("role", "status");
  bar.innerHTML = `<span>✅ Restored from the backup made <strong>${escHtml(fmtLocal(ts) || ts)}</strong>.</span>
    <button class="btn-ghost" aria-label="Dismiss" data-click="dismissParent">×</button>`;
  bannerStack().prepend(bar);
}

function onResetConfirmInput() {
  document.getElementById("resetConfirmBtn").disabled =
    document.getElementById("resetConfirm").value.trim() !== "DELETE";
}
async function doFactoryReset() {
  if (document.getElementById("resetConfirm").value.trim() !== "DELETE") return;
  const keep = document.getElementById("resetKeepSettings").checked;
  try {
    await api("POST", "/api/factory-reset", { keep_settings: keep });
    await tell("Factory reset complete", keep ? "" : "Settings were reset to defaults too.");
    location.reload();
  } catch (e) { tell("Factory reset failed", e.message); }
}

registerActions({ setSlashSearch,
  showAlertsOffHosts,
  openSettings, setSettingsTab, undoSettings, previewDigest,
  saveSettings: () => saveSettings(), updateTzPreview, toggleCspList, clearCspReports,
  aiHistoryChanged, askCleanAiHistory, cancelCleanAiHistory, cleanAiHistory,
  onSettingsProviderChange, testLLMConnection, onQuietToggle, testNotification, testTelegram, findTelegramChat, showCtxInfo,
  generateStatusToken, testStatusPush, secretMoveCheck,
  onResetConfirmInput, doFactoryReset, focusBackup, exportEverything,
  onBackupProtectChange, cancelRestore, applyRestore, closeRestoreOverlay,
  pickRestoreFile:    () => document.getElementById("restoreInput").click(),
  restoreBackupInput: function () { restoreBackup(this); },
  dismissParent:      function () { this.parentElement.remove(); },
});
