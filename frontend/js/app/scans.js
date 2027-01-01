// Boltarr — Scans tab: Run / Scan Log, change-tracking feed, scan schedules.
// Part of the app split from app.js (F-08); files share globals and load in order (see index.html).

// ── Scans ─────────────────────────────────────────────────────────────────────

// ── Scan tab: Run/Scan Log sub-tabs + nmap builder ─────────────────────────────

async function loadScansTab() {
  populateScanTarget();
  await loadScanProfiles();
  applyScanProfile();          // apply the currently-selected profile → fills fields + preview
  await loadScans();
}

function setScanTab(tab) {
  currentScanTab = tab;
  document.getElementById("scan-panel-run").style.display       = tab === "run"       ? "" : "none";
  document.getElementById("scan-panel-schedules").style.display = tab === "schedules" ? "" : "none";
  document.getElementById("scan-panel-history").style.display   = tab === "history"   ? "" : "none";
  if (tab === "changes") { setTab("activity"); setActTab("changes"); return; }   // Changes moved to Activity (Bundle 2)
  document.querySelectorAll("#panel-scans .svc-subtab").forEach(b => b.classList.remove("active"));
  document.getElementById(`scanTabBtn-${tab}`)?.classList.add("active");
  levelVisit(document.getElementById(`scanTabBtn-${tab}`));
  navNote();
  if (tab === "schedules") loadSchedules();
  if (tab === "history")   loadScans();   // always refresh (picks up running scans/probes + starts the live poll)
}


// ── Change-tracking feed ──────────────────────────────────────────────────────

const _CHANGE_META = {
  host_new:         { icon: "✦", cls: "chg-new",    text: e => (e.old_value
      ? `A new device took over this address (the lease of ${escHtml(e.old_value)} ran out)`   // S-55
      : "New host discovered") +
    (e.new_value ? ` — open ports ${escHtml(String(e.new_value).split(",").join(", "))}` : "") },
  address_folded:   { icon: "↪", cls: "chg-id",     text: e => e.new_value ? `Old address tidied into ${escHtml(e.new_value)} (the same device moved there). Changes below this line belong to that device; a device that gets this address next starts fresh.` : "Old address removed (start fresh). Changes below this line belong to the earlier device." },
  address_reused:   { icon: "⇄", cls: "chg-id",     text: e => `Address now used by ${escHtml(e.new_value||"?")}, a device seen before (the lease of ${escHtml(e.old_value||"?")} ran out) — the name and notes here may belong to the earlier device` },
  port_opened:      { icon: "▲", cls: "chg-open",   text: e => `Port ${escHtml(e.port)} opened` },
  port_closed:      { icon: "▼", cls: "chg-closed", text: e => `Port ${escHtml(e.port)} closed` },
  mac_changed:      { icon: "⇄", cls: "chg-id",     text: e => `MAC changed: ${escHtml(e.old_value||"?")} → ${escHtml(e.new_value||"?")}` },
  mac_added:        { icon: "+", cls: "chg-id",     text: e => `Also answers as ${escHtml(e.new_value||"?")}` +
    (String(e.new_value || "").split(",").every(m => _macIsMadeUp(m.trim())) ? " (made-up MAC — often a virtual interface, e.g. Unraid's vhost0)" : "") },
  ip_conflict:      { icon: "⚠", cls: "chg-closed", text: e => `Possible IP conflict: two network cards answer at once (${escHtml(e.new_value||"?")})` },
  mac_shared:       { icon: "⚠", cls: "chg-closed", text: e => `Answered with the network card of ${escHtml(e.old_value||"?")} (${escHtml(e.new_value||"?")}) — something may be pretending to be this router` },
  hostname_changed: { icon: "⇄", cls: "chg-id",     text: e => `Hostname: ${escHtml(e.old_value||"?")} → ${escHtml(e.new_value||"?")}` },
  service_down:     { icon: "●", cls: "chg-closed", text: e => `Service ${escHtml(e.new_value||"?")} went down${e.port ? ` (port ${escHtml(e.port)})` : ""}${e.ongoing ? " — still down" : ""}` },
  service_outage:   { icon: "◐", cls: "chg-id",     text: e => `Service ${escHtml(e.new_value||"?")} was down ${e.seconds != null ? fmtDur(e.seconds) : ""}` +
    ` (${escHtml(_hm(e.old_value))}–${escHtml(_hm(e.ts))})` },
  service_up:       { icon: "●", cls: "chg-new",    text: e => `Service ${escHtml(e.new_value||"?")} is back up` },
  host_outage:      { icon: "◐", cls: "chg-id",     text: e => `Was offline for ${e.seconds != null ? fmtDur(e.seconds) : ""} (${escHtml(_hm(e.old_value))}–${escHtml(_hm(e.ts))})` },
  internet_down:    { icon: "🌐", cls: "chg-closed", text: e => `The internet went down${e.ongoing ? " — still down" : ""}` },
  internet_up:      { icon: "🌐", cls: "chg-new",    text: () => "The internet is back" },
  internet_outage:  { icon: "🌐", cls: "chg-id",     text: e => `The internet was down ${e.seconds != null ? fmtDur(e.seconds) : ""} (${escHtml(_hm(e.old_value))}–${escHtml(_hm(e.ts))})` },
  host_offline:     { icon: "●", cls: "chg-closed", text: e => `Went offline${e.ongoing ? " — still offline" : ""}` },
  host_online:      { icon: "●", cls: "chg-new",    text: () => "Back online" },
};

// A change row in the global feed: open that host, or say it's gone (deleted since)
async function openChangeHost(ip) {
  try { await showHostDetail(ip); }
  catch { showToast(`${ip} is no longer in Boltarr`); }
}

function changeEventHTML(e, showIp = true) {
  const m = _CHANGE_META[e.type] || { icon: "•", cls: "", text: () => escHtml(String(e.type).replace(/_/g, " ")) };
  const when = fmtLocal(e.ts);
  // In the global feed the row is clickable → jump to that host's panel.
  const click = showIp && e.ip ? ` style="cursor:pointer" data-click="openChangeHost" data-args="${dargs(e.ip)}" title="Open ${escHtml(e.ip)}"` : "";
  const ipPart = showIp && e.ip ? `<span style="color:var(--accent)">${escHtml(e.ip)}</span> · ` : "";   // internet rows have no device
  return `<div class="chg-row"${click}>
    <span class="chg-icon ${m.cls}">${m.icon}</span>
    <div style="flex:1;min-width:0">
      <div style="font-size:12px">${m.text(e)}</div>
      <div class="mono" style="font-size:10px;color:var(--text-3);margin-top:1px">${ipPart}${when}</div>
    </div>
  </div>`;
}

async function loadChanges() {
  const el = document.getElementById("changesList");
  const cnt = document.getElementById("changesCount");
  try {
    const evs = await api("GET", `/api/change-events?limit=300${_changesKind ? "&kind=" + _changesKind : ""}`);
    if (cnt) cnt.textContent = `${evs.length} change${evs.length === 1 ? "" : "s"}`;
    el.innerHTML = evs.length
      ? evs.map(e => changeEventHTML(e, true)).join("")
      : `<div style="padding:40px;text-align:center;color:var(--text-3);font-size:12px">No changes recorded yet — run a scan.</div>`;
  } catch { el.innerHTML = ""; }
}

async function clearChanges() {
  if (!await askConfirm("Clear the entire change log?", { button: "Clear", danger: true })) return;
  await api("DELETE", "/api/change-events");
  loadChanges();
}

async function loadHostChanges(ip) {
  const el = document.getElementById(`hostChanges-${ip.replace(/\./g, "_")}`);
  if (!el) return;
  try {
    const evs = await api("GET", `/api/change-events?ip=${encodeURIComponent(ip)}&limit=30`);
    el.innerHTML = evs.length
      ? evs.map(e => changeEventHTML(e, false)).join("")
      : `<span style="font-size:11px;color:var(--text-3)">No changes recorded.</span>`;
  } catch { el.innerHTML = ""; }
}

function populateScanTarget() {
  const sel = document.getElementById("scanTarget");
  if (!sel) return;
  const cur = sel.value;
  sel.innerHTML = subnets.map(s => `<option value="${s.id}">${escHtml(s.name)} — ${escHtml(s.cidr)}</option>`).join("")
    || `<option value="">No subnets — add one first</option>`;
  if (cur && sel.querySelector(`option[value="${cur}"]`)) sel.value = cur;
  sel.onchange = updateScanPreview;
}

async function loadScanProfiles() {
  scanProfiles = await api("GET", "/api/scan-profiles");
  const sel = document.getElementById("scanProfile");
  if (!sel) return;
  const cur = sel.value;
  sel.innerHTML = scanProfiles.map(p => `<option value="${p.id}">${escHtml(p.name)}${p.builtin ? "" : " ·custom"}</option>`).join("");
  if (cur && sel.querySelector(`option[value="${cur}"]`)) sel.value = cur;
  else { const std = scanProfiles.find(p => p.name === "Standard"); if (std) sel.value = String(std.id); }
}

function _scanOptsFromFields() {
  const o = _scanOptsShown();
  // A field your level hides never sends a value left over from a higher level: it
  // uses the chosen profile's own setting instead.
  const p = _scanProfileOpts(), hid = id => isLevelHidden(document.getElementById(id));
  if (hid("scanPorts"))  Object.assign(o, { ports: p.ports, top_n: p.top_n, port_range: p.port_range || "" });
  if (hid("scanSv"))     Object.assign(o, { sv: !!p.sv, os: !!p.os, pn: !!p.pn, udp: !!p.udp });
  if (hid("scanTiming")) o.timing = p.timing || "T4";
  if (hid("scanScripts")) o.scripts = p.scripts || "";
  if (hid("scanHostTimeout")) o.host_timeout = p.host_timeout ?? 15;
  return o;
}
function _scanOptsShown() {
  return {
    ports:      document.getElementById("scanPorts").value,
    top_n:      parseInt(document.getElementById("scanTopN").value) || 100,
    port_range: document.getElementById("scanPortRange").value.trim(),
    sv:         document.getElementById("scanSv").checked,
    os:         document.getElementById("scanOs").checked,
    timing:     document.getElementById("scanTiming").value,
    pn:         document.getElementById("scanPn").checked,
    udp:        document.getElementById("scanUdp").checked,
    scripts:    document.getElementById("scanScripts").value.trim(),
    host_timeout: _hostTimeoutField(),
  };
}
function _hostTimeoutField() {
  const v = document.getElementById("scanHostTimeout").value.trim();
  const n = parseInt(v, 10);
  return v === "" || isNaN(n) ? 15 : Math.max(0, Math.min(1440, n));
}

function _scanTargetCidr() {
  const id = parseInt(document.getElementById("scanTarget").value);
  const s = subnets.find(x => x.id === id);
  return s ? s.cidr : "TARGET";
}

function syncScanConditional() {
  const p = document.getElementById("scanPorts").value;
  document.getElementById("scanTopN").style.display      = p === "topN"   ? "" : "none";
  document.getElementById("scanPortRange").style.display = p === "custom" ? "" : "none";
}
function onScanFieldChange() { syncScanConditional(); updateScanPreview(); }

let _scanPreviewTimer = null;
function updateScanPreview() {
  clearTimeout(_scanPreviewTimer);
  _scanPreviewTimer = setTimeout(async () => {
    try {
      const { command } = await api("POST", `/api/scan/preview?target=${encodeURIComponent(_scanTargetCidr())}`, _scanOptsFromFields());
      document.getElementById("scanPreview").textContent = command;
    } catch { /* ignore */ }
  }, 120);
}

const _SCAN_DEFAULTS = { ports:"top1000", top_n:100, port_range:"", sv:true, os:true, timing:"T4", pn:false, udp:false, scripts:"", host_timeout:15 };
function _scanProfileOpts() {
  const p = scanProfiles.find(x => String(x.id) === document.getElementById("scanProfile").value);
  return { ..._SCAN_DEFAULTS, ...((p && p.options) || {}) };
}

function applyScanProfile() {
  const sel = document.getElementById("scanProfile");
  const p = scanProfiles.find(x => String(x.id) === sel.value);
  document.getElementById("scanProfileDelete").style.display = (p && !p.builtin) ? "" : "none";
  if (!p) { updateScanPreview(); return; }
  const o = _scanProfileOpts();
  document.getElementById("scanPorts").value     = o.ports;
  document.getElementById("scanTopN").value      = o.top_n;
  document.getElementById("scanPortRange").value = o.port_range || "";
  document.getElementById("scanSv").checked      = !!o.sv;
  document.getElementById("scanOs").checked      = !!o.os;
  document.getElementById("scanTiming").value    = o.timing || "T4";
  document.getElementById("scanPn").checked      = !!o.pn;
  document.getElementById("scanUdp").checked     = !!o.udp;
  document.getElementById("scanScripts").value   = o.scripts || "";
  document.getElementById("scanHostTimeout").value = o.host_timeout ?? 15;
  syncScanConditional();
  updateScanPreview();
}

async function saveScanProfile() {
  const name = await askText("Name this scan profile", { button: "Save", input: { placeholder: "e.g. Quick ports" } });
  if (!name || !name.trim()) return;
  try {
    const p = await api("POST", "/api/scan-profiles", { name: name.trim(), options: _scanOptsFromFields() });
    await refreshAfterSave(async () => {
      await loadScanProfiles();
      document.getElementById("scanProfile").value = String(p.id);
      applyScanProfile();
      showToast("Profile saved");
    });
  } catch (e) { tell("Couldn't save the profile", e.message); }
}

async function deleteScanProfile() {
  const sel = document.getElementById("scanProfile");
  const p = scanProfiles.find(x => String(x.id) === sel.value);
  if (!p || p.builtin) return;
  if (!await askConfirm(`Delete profile "${p.name}"?`, { button: "Delete", danger: true })) return;
  try {
    await api("DELETE", `/api/scan-profiles/${p.id}`);
    await refreshAfterSave(async () => { await loadScanProfiles(); applyScanProfile(); });
  } catch (e) { tell("Couldn't delete the profile", e.message); }
}

async function runScanFromBuilder() {
  const id = parseInt(document.getElementById("scanTarget").value);
  if (!id) return formMsg("scanTarget", "Pick the subnet to scan.");
  try {
    const { run_id } = await api("POST", `/api/scan/${id}`, _scanOptsFromFields());
    activeRunId = run_id;
    startPolling(id);
    setScanTab("history");
    await refreshAfterSave(async () => { await loadScans(); showToast("Scan started"); });
  } catch (e) { tell("Couldn't start the scan", e.message); }
}

async function loadScans() {
  const scans = await api("GET", "/api/scans");
  const wrap = document.getElementById("scansWrap");
  if (!scans.length) {
    wrap.innerHTML = `<div style="padding:40px;text-align:center;color:var(--text-3);font-size:12px">No scans yet.</div>`;
    return;
  }
  wrap.innerHTML = `
    <div class="scans-toolbar" data-lvl="a">
      <label style="display:flex;align-items:center;gap:6px;font-size:11px;color:var(--text-2);cursor:pointer">
        <input type="checkbox" id="scansSelectAll" data-change="scansToggleAllBox" style="accent-color:var(--accent)">
        Select all
      </label>
      <button class="btn btn-danger" style="font-size:11px;padding:4px 10px" data-click="scansDeleteSelected">Delete selected</button>
    </div>
    ${scans.map(s => {
      const isProbe = s.type === "probe";
      const target = isProbe
        ? `<span class="mono" style="color:var(--accent)">${escHtml(s.host_ip || "?")}</span>`
        : `${escHtml(s.subnet_name || "?")} <span class="mono" style="color:var(--text-3);font-weight:400">${escHtml(s.cidr || "")}</span>`;
      const started = fmtLocal(s.started_at);
      const running = s.status === "running";
      const waiting = s.status === "queued";            // a scheduled scan waiting its turn (F-34)
      const probs = s.problems || [];
      const live = s.live_status || (running ? "starting" : s.status);
      const pct = s.progress || 0;
      const runLabel = live === "discovering" ? "discovering…"
        : live === "scanning" ? `scanning ${pct}%`
        : live === "starting" ? "starting…" : "running…";
      const bits = waiting
        ? [started, `<span style="color:var(--text-2)">waiting for the scan before it to finish</span>`]
        : s.status === "skipped"
        ? [started, `<span style="color:var(--yellow)">skipped${s.note ? ": " + escHtml(s.note) : ""}</span>`]
        : s.status === "error" && s.note
        ? [started, `<span style="color:var(--red-text)">error: ${escHtml(s.note)}</span>`]
        : running
        ? [started, `${runLabel} · <span class="scan-elapsed" data-started="${_ts(s.started_at)}">${fmtDur((Date.now() - _ts(s.started_at)) / 1000)}</span>`]
        : [started, `${s.hosts_found || 0} hosts`, scanDurationHTML(s),
           s.status === "cancelled" && s.note ? escHtml(s.note) : ""].filter(Boolean);
      const detail = (isProbe ? "probe · " : "") + bits.join(" · ");
      const progressBar = running
        ? `<div class="scan-progress"><div class="scan-progress-fill" style="width:${pct}%"></div></div>`
        : "";
      // "completed with problems": which hosts nmap couldn't finish, and why (F-34)
      const problemList = probs.length
        ? `<details class="scan-problems"><summary>⚠ ${probs.length} host${probs.length > 1 ? "s" : ""} couldn't be scanned</summary>
             ${probs.map(p => `<div><span class="mono">${escHtml(p.ip || "?")}</span> — ${escHtml(p.error || "")}</div>`).join("")}
           </details>`
        : running && s.problem_count
        ? `<div class="scan-problems-live">⚠ ${s.problem_count} host${s.problem_count > 1 ? "s" : ""} couldn't be scanned so far</div>`
        : "";
      const typeBadge = isProbe
        ? `<span class="tag" style="background:oklch(40% 0.1 280);color:oklch(80% 0.1 280);font-size:10px">probe</span>`
        : s.schedule_name
        ? `<span class="tag" style="background:oklch(38% 0.09 200);color:oklch(82% 0.1 200);font-size:10px" title="Scheduled: ${escHtml(s.schedule_name)}">⏱ ${escHtml(s.schedule_name)}</span>`
        : `<span class="tag" style="background:var(--surface2);color:var(--text-3);font-size:10px">scan</span>`;
      const statusTag = running
        ? `<span class="tag tag-running" style="font-size:10px">${live === "scanning" ? "scanning" : "running"}</span>`
        : waiting
        ? `<span class="tag tag-queued" style="font-size:10px">waiting</span>`
        : probs.length && s.status === "completed"
        ? `<span class="tag tag-problems" style="font-size:10px" title="${escHtml(s.note || "")}">completed with problems</span>`
        : `<span class="tag tag-${escHtml(s.status)}" style="font-size:10px">${escHtml(s.status)}</span>`;
      const cancelBtn = running || waiting
        ? `<button class="btn-ghost" style="font-size:11px;padding:2px 7px;flex-shrink:0;color:var(--yellow)" data-click="cancelScanRun" data-args="[${s.id}]" title="${waiting ? "Don't run it" : "Stop"}">■</button>`
        : "";
      // A running scan can't be deleted (it would carry on unseen) — stop it first (F-34)
      const deleteBtn = running || waiting
        ? `<button class="btn-ghost" style="font-size:12px;padding:2px 7px;flex-shrink:0;opacity:.35;cursor:not-allowed" disabled title="Stop it first, then delete" aria-label="Delete (stop it first)">✕</button>`
        : `<button class="btn-ghost btn-danger" data-lvl="i" style="font-size:12px;padding:2px 7px;flex-shrink:0" data-click="deleteScanRun" data-args="[${s.id}]" title="Delete" aria-label="${escHtml(`Delete the scan from ${started}`)}">✕</button>`;
      return `
        <div class="scan-card" id="scan-card-${s.id}">
          <input type="checkbox" class="scan-checkbox" data-lvl="a" data-id="${s.id}" aria-label="${escHtml(`Select the scan from ${started}`)}" style="accent-color:var(--accent);flex-shrink:0" data-change="scansUpdateBulkBtn">
          <div class="scan-indicator ${waiting ? "queued" : probs.length && s.status === "completed" ? "problems" : live}"></div>
          <div style="flex:1;min-width:0">
            <div style="font-weight:500;font-size:12px">${target}</div>
            <div class="mono" style="font-size:10px;color:var(--text-3);margin-top:2px">${detail}</div>
            ${progressBar}
            ${problemList}
          </div>
          ${typeBadge}
          ${statusTag}
          ${cancelBtn}
          ${deleteBtn}
        </div>`;
    }).join("")}`;

  _openScanRun();
  // Auto-refresh while any scan is still running so progress stays live.
  _scheduleScansPoll(scans.some(s => s.status === "running" || s.status === "queued"));
}

let _scansPollTimer = null;
function _scheduleScansPoll(anyRunning) {
  clearTimeout(_scansPollTimer);
  if (!anyRunning) return;
  _scansPollTimer = setTimeout(() => {
    // only keep polling while the Scan Log sub-tab is visible
    if (document.getElementById("scan-panel-history")?.style.display !== "none") loadScans();
  }, 2000);
}

async function cancelScanRun(id) {
  try { await api("POST", `/api/scan/${id}/cancel`); } catch (_) {}
  await loadScans();
}

// Parse a backend timestamp: ISO-with-offset as-is, or SQLite "Y-m-d H:M:S" (UTC).
function _toDate(ts) {
  if (!ts) return null;
  return new Date(/[TZ+]/.test(ts) ? ts : ts.replace(" ", "T") + "Z");
}
function _ts(s) { const d = _toDate(s); return d ? d.getTime() : null; }
// "20 Dec" (the year only when it isn't this year): full timestamps read like a log file
function shortDay(ts) {
  const d = _toDate(ts); if (!d) return "";
  return d.toLocaleDateString([], { day: "numeric", month: "short", ...(d.getFullYear() !== new Date().getFullYear() ? { year: "numeric" } : {}), timeZone: APP_TZ || undefined });
}

// Relative time until a future timestamp, e.g. "in 8h 32m" / "due now".
function fmtRelFuture(ts) {
  const d = _toDate(ts);
  if (!d) return "";
  let s = (d.getTime() - Date.now()) / 1000;
  if (s <= 30) return "due now";
  return `in ${fmtDur(s < 86400 ? Math.round(s / 60) * 60 : Math.round(s / 3600) * 3600)}`;   // to the minute / hour
}

// Show a stored (UTC) timestamp in the configured timezone (APP_TZ), else browser-local.
function fmtLocal(ts) {
  const d = _toDate(ts);
  if (!d) return "";
  return d.toLocaleString([], {
    month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
    timeZone: APP_TZ || undefined,
  });
}

// Just the clock time "14:02" in the same timezone (polish bundle: outage rows in Changes)
function _hm(ts) {
  const d = _toDate(ts);
  return d && !isNaN(d) ? d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", timeZone: APP_TZ || undefined }) : "";
}

// Full stamp "2026-11-14 18:05" in the same timezone (sortable look, for Last/First seen)
function fmtLocalStamp(ts) {
  const d = _toDate(ts);
  if (!d || isNaN(d)) return "";
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", {
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
    hourCycle: "h23", timeZone: APP_TZ || undefined }).formatToParts(d).map(x => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
}

// A length of time, the same way everywhere: "45s", "3m 12s", "2h 5m", "2d 4h"
// (the two largest units; a zero second unit is left out: "3m", "2h")
function fmtDur(secs) {
  secs = Math.max(0, Math.round(secs));
  const d = Math.floor(secs / 86400), h = Math.floor(secs / 3600) % 24, m = Math.floor(secs / 60) % 60, s = secs % 60;
  const [a, b] = d ? [d + "d", h && h + "h"] : h ? [h + "h", m && m + "m"] : m ? [m + "m", s && s + "s"] : [s + "s", 0];
  return b ? `${a} ${b}` : a;
}

function scanDurationHTML(s) {
  const start = _ts(s.started_at);
  if (!start) return "";
  if (s.status === "running") {
    return `<span class="scan-elapsed" data-started="${start}">running… ${fmtDur((Date.now() - start) / 1000)}</span>`;
  }
  const end = _ts(s.completed_at);
  if (!end || ["skipped", "cancelled", "error"].includes(s.status)) return "";
  return `took ${fmtDur((end - start) / 1000)}`;
}

// Tick the live elapsed timer on running Scan Log rows once a second. Only the
// elapsed span is updated; the "scanning N%" label is refreshed by the 2s poll.
setInterval(() => {
  document.querySelectorAll(".scan-elapsed[data-started]").forEach(el => {
    el.textContent = fmtDur((Date.now() - parseInt(el.dataset.started)) / 1000);
  });
}, 1000);

function scansToggleAll(checked) {
  document.querySelectorAll(".scan-checkbox").forEach(cb => cb.checked = checked);
  scansUpdateBulkBtn();
}

function scansUpdateBulkBtn() {
  const allCbs = document.querySelectorAll(".scan-checkbox");
  const allSelectAll = document.getElementById("scansSelectAll");
  if (allSelectAll) {
    const checkedCount = document.querySelectorAll(".scan-checkbox:checked").length;
    allSelectAll.checked = checkedCount === allCbs.length && allCbs.length > 0;
    allSelectAll.indeterminate = checkedCount > 0 && checkedCount < allCbs.length;
  }
}

async function deleteScanRun(id) {
  if (!await askConfirm("Delete this scan/probe record?", { button: "Delete", danger: true })) return;
  try { await api("DELETE", `/api/scans/${id}`); }
  catch (e) { showToast(e.message); return loadScans(); }
  document.getElementById(`scan-card-${id}`)?.remove();
  if (!document.querySelector(".scan-card")) await loadScans();
}

async function scansDeleteSelected() {
  const ids = Array.from(document.querySelectorAll(".scan-checkbox:checked")).map(cb => parseInt(cb.dataset.id));
  if (!ids.length) return showToast("Nothing selected");
  if (!await askConfirm(`Delete ${ids.length} record${ids.length > 1 ? "s" : ""}?`, { button: "Delete", danger: true })) return;
  const r = await api("DELETE", "/api/scans", { ids });
  if (r && r.kept_running) showToast(`${r.kept_running} running scan${r.kept_running > 1 ? "s were" : " was"} kept — stop ${r.kept_running > 1 ? "them" : "it"} first`);
  await loadScans();
}

// ── Scan schedules ────────────────────────────────────────────────────────────

const _DAY_NAMES = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
let scanSchedules = [];

function _schedTimingText(s) {
  const win = s.window_start && s.window_end ? ` · only ${escHtml(s.window_start)}–${escHtml(s.window_end)}` : "";
  if (s.timing_type === "interval") {
    const h = escHtml(String(s.interval_hours));
    const base = `every ${h === "1" ? "hour" : h + " hours"}`;
    return (s.at_time ? `${base} from ${escHtml(s.at_time)}` : base) + win;
  }
  const days = (s.days_of_week || "").split(",").filter(d => d !== "");
  const label = days.length === 7 ? "daily"
    : days.map(d => _DAY_NAMES[+d]).join(", ");
  return `${escHtml(label)} at ${escHtml(s.at_time || "?")}${win}`;
}

function _schedTargetText(s) {
  const where = s.subnet_id ? escHtml(s.subnet_name || `subnet ${s.subnet_id}`) : "All subnets";
  const filt = s.host_filter === "all" ? "whole range" : `${escHtml(s.host_filter)} only`;
  return `${where} · ${filt}`;
}

async function loadSchedules() {
  const wrap = document.getElementById("schedulesWrap");
  if (!scanProfiles || !scanProfiles.length) { try { await loadScanProfiles(); } catch {} }
  scanSchedules = await api("GET", "/api/scan-schedules");
  levelInUse("schedules", scanSchedules.length > 0);
  if (!scanSchedules.length) {
    wrap.innerHTML = `<div style="padding:40px;text-align:center;color:var(--text-3);font-size:12px">No schedules yet — create one to run scans automatically.</div>`;
    return;
  }
  wrap.innerHTML = scanSchedules.map(s => {
    const last = s.last_run ? `last run ${fmtLocal(s.last_run)}` : "never run yet";
    const next = !s.enabled ? `<span style="color:var(--text-3)">next run — paused</span>`
      : s.next_run ? `next run <span style="color:var(--accent)">${fmtLocal(s.next_run)} · ${fmtRelFuture(s.next_run)}</span>`
      : (s.window_start && s.window_end) ? `<span style="color:var(--yellow)">never — active window excludes all run times</span>`
      : `next run —`;
    return `
      <div class="scan-card" style="align-items:center">
        <label class="switch" title="${s.enabled ? "Enabled" : "Disabled"}" style="flex-shrink:0">
          <input type="checkbox" ${s.enabled ? "checked" : ""} data-change="toggleScheduleBox" data-args="[${s.id}]" aria-label="${escHtml(`Schedule ${s.name} on`)}">
          <span class="switch-slider"></span>
        </label>
        <div style="flex:1;min-width:0">
          <div style="font-weight:500;font-size:12px">${escHtml(s.name)}${s.silent ? ` <span title="Silent schedule" aria-label="Silent schedule">🔕</span>${tipBtn("This schedule records changes but sends no alert. They still show in the daily digest.", "silent schedules")}` : ""}${s.enabled ? "" : ` <span style="color:var(--text-3);font-weight:400">(paused)</span>`}</div>
          <div class="mono" style="font-size:10px;color:var(--text-3);margin-top:2px">
            ${_schedTargetText(s)} · ${escHtml(s.profile_name || "no profile")} · ${_schedTimingText(s)}
          </div>
          <div style="font-size:10px;color:var(--text-3);margin-top:1px">${last} · ${next}</div>
        </div>
        <button class="btn" style="font-size:11px;padding:3px 9px;flex-shrink:0" data-click="runScheduleNow" data-args="[${s.id}]" title="Run now">▶ Run now</button>
        <button class="btn-ghost" style="font-size:12px;padding:2px 7px;flex-shrink:0" data-click="editSchedule" data-args="[${s.id}]" title="Edit" aria-label="${escHtml(`Edit the schedule ${s.name}`)}">✎</button>
        <button class="btn-ghost btn-danger" style="font-size:12px;padding:2px 7px;flex-shrink:0" data-click="deleteSchedule" data-args="[${s.id}]" title="Delete" aria-label="${escHtml(`Delete the schedule ${s.name}`)}">✕</button>
      </div>`;
  }).join("");
}

function openScheduleEditor(sched) {
  // Subnet dropdown: All + each subnet
  document.getElementById("schedSubnet").innerHTML =
    `<option value="">All subnets</option>` +
    subnets.map(s => `<option value="${s.id}">${escHtml(s.name)} — ${escHtml(s.cidr)}</option>`).join("");
  // Profile dropdown (built-ins + custom)
  document.getElementById("schedProfile").innerHTML =
    (scanProfiles || []).map(p => `<option value="${p.id}">${escHtml(p.name)}${p.builtin ? "" : " ·custom"}</option>`).join("");
  // Day checkboxes
  document.getElementById("schedDays").innerHTML = _DAY_NAMES.map((d, i) =>
    `<label><input type="checkbox" class="sched-day" value="${i}"> ${d}</label>`).join("");

  const s = sched || {};
  document.getElementById("scheduleModalTitle").textContent = sched ? "Edit schedule" : "New schedule";
  document.getElementById("schedSaveBtn").textContent       = sched ? "Save" : "Create";
  document.getElementById("schedEditId").value  = sched ? s.id : "";
  document.getElementById("schedName").value    = s.name || "";
  document.getElementById("schedSubnet").value  = s.subnet_id || "";
  document.getElementById("schedFilter").value  = s.host_filter || "all";
  if (s.profile_id) document.getElementById("schedProfile").value = String(s.profile_id);
  document.getElementById("schedEnabled").checked = sched ? !!s.enabled : true;
  document.getElementById("schedSilent").checked  = !!s.silent;

  const timing = s.timing_type || "interval";
  document.querySelector(`input[name="schedTiming"][value="${timing}"]`).checked = true;
  document.getElementById("schedInterval").value = s.interval_hours || 6;
  document.getElementById("schedAnchor").value = (s.timing_type === "interval" ? s.at_time : "") || "";
  const days = (s.days_of_week || "").split(",").filter(d => d !== "");
  document.querySelectorAll(".sched-day").forEach(cb => { cb.checked = days.includes(cb.value); });
  document.getElementById("schedAtTime").value = s.at_time || "03:00";
  document.getElementById("schedWinStart").value = s.window_start || "";
  document.getElementById("schedWinEnd").value   = s.window_end || "";

  onSchedFilterChange();
  onSchedTimingChange();
  levelFoldForm(document.querySelector("#scheduleModal .modal"));
  document.getElementById("scheduleModal").classList.add("open");
}

function editSchedule(id) {
  openScheduleEditor(scanSchedules.find(s => s.id === id));
}

function closeScheduleEditor() {
  document.getElementById("scheduleModal").classList.remove("open");
}

function onSchedFilterChange() {
  const filtered = document.getElementById("schedFilter").value !== "all";
  document.getElementById("schedFilterNote").style.display = filtered ? "" : "none";
}

function onSchedTimingChange() {
  const t = document.querySelector('input[name="schedTiming"]:checked').value;
  document.getElementById("schedIntervalRow").style.display = t === "interval" ? "" : "none";
  document.getElementById("schedAnchorRow").style.display   = t === "interval" ? "" : "none";
  document.getElementById("schedWeeklyRows").style.display  = t === "weekly"   ? "" : "none";
}

async function saveSchedule() {
  const id = document.getElementById("schedEditId").value;
  const timing = document.querySelector('input[name="schedTiming"]:checked').value;
  const days = Array.from(document.querySelectorAll(".sched-day:checked")).map(cb => cb.value);
  const payload = {
    name:           document.getElementById("schedName").value.trim(),
    enabled:        document.getElementById("schedEnabled").checked,
    subnet_id:      document.getElementById("schedSubnet").value ? parseInt(document.getElementById("schedSubnet").value) : null,
    host_filter:    document.getElementById("schedFilter").value,
    profile_id:     document.getElementById("schedProfile").value ? parseInt(document.getElementById("schedProfile").value) : null,
    timing_type:    timing,
    interval_hours: timing === "interval" ? parseFloat(document.getElementById("schedInterval").value) : null,
    days_of_week:   timing === "weekly" ? days.join(",") : null,
    at_time:        timing === "weekly" ? document.getElementById("schedAtTime").value
                                        : (document.getElementById("schedAnchor").value || null),
    window_start:   document.getElementById("schedWinStart").value || null,
    window_end:     document.getElementById("schedWinEnd").value || null,
    silent:         document.getElementById("schedSilent").checked,
  };
  if (!payload.name) return showToast("Give the schedule a name");
  if (timing === "interval" && !(payload.interval_hours > 0)) return showToast("Interval must be greater than 0");
  if (timing === "weekly" && !days.length) return showToast("Pick at least one day");
  if (!!payload.window_start !== !!payload.window_end) return showToast("Set both window times, or leave both empty");
  try {
    if (id) await api("PUT", `/api/scan-schedules/${id}`, payload);
    else    await api("POST", "/api/scan-schedules", payload);
    closeScheduleEditor();
    await refreshAfterSave(async () => { await loadSchedules(); showToast(id ? "Schedule saved" : "Schedule created"); });
  } catch (e) { showToast("Failed: " + e.message); }
}

async function toggleSchedule(id, enabled) {
  const s = scanSchedules.find(x => x.id === id);
  if (!s) return;
  await api("PUT", `/api/scan-schedules/${id}`, { ...s, enabled,
    subnet_id: s.subnet_id, profile_id: s.profile_id });
  await loadSchedules();
}

async function deleteSchedule(id) {
  if (!await askConfirm("Delete this schedule?", { button: "Delete", danger: true })) return;
  await api("DELETE", `/api/scan-schedules/${id}`);
  await loadSchedules();
}

async function runScheduleNow(id) {
  try {
    const r = await api("POST", `/api/scan-schedules/${id}/run`);
    const started = (r.started || []).length, queued = (r.queued || []).length, skipped = (r.skipped || []).length;
    const plural = n => n > 1 ? "s" : "";
    const parts = [];
    if (started) parts.push(`Started ${started} scan${plural(started)}`);
    if (queued)  parts.push(started ? `${queued} waiting in line` : `Queued ${queued} scan${plural(queued)}: waiting for the running scan to finish`);
    if (skipped) parts.push(`${skipped} skipped (already running or no matching hosts)`);
    showToast(parts.length ? parts.join(", ") + (started || queued ? " — see Scan Log" : "") : "Nothing to run");
    if (started || queued) {
      setScanTab("history");     // jump to Scan Log so progress is visible
      await refreshAfterSave(loadScans);
    } else {
      await refreshAfterSave(loadSchedules);
    }
  } catch (e) { showToast("Failed: " + e.message); }
}


// ── Activity (Bundle 2): Changes | Problems ───────────────────────────────────
let currentActTab = "changes";
function setActTab(tab, focus = false) {
  currentActTab = tab;
  document.getElementById("scan-panel-changes").style.display = tab === "changes" ? "" : "none";
  document.getElementById("act-panel-problems").style.display = tab === "problems" ? "" : "none";
  ["changes", "problems"].forEach(t => {
    const b = document.getElementById(`actTabBtn-${t}`);
    b?.classList.toggle("active", t === tab);
    b?.setAttribute("aria-selected", String(t === tab));
    b?.setAttribute("tabindex", t === tab ? "0" : "-1");
  });
  if (focus) document.getElementById(`actTabBtn-${tab}`)?.focus();
  navNote();
  if (tab === "changes") loadChanges();
  else loadProblems();
}
function loadActivity() { setActTab(currentActTab); }
// Real tabs: ← → Home End move between Changes and Problems
document.addEventListener("keydown", e => {
  const b = e.target.closest?.('#panel-activity [role="tab"]');
  if (!b || !["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return;
  e.preventDefault();
  const order = ["changes", "problems"], i = order.indexOf(currentActTab);
  const next = e.key === "Home" ? 0 : e.key === "End" ? 1 : (i + (e.key === "ArrowRight" ? 1 : -1) + 2) % 2;
  setActTab(order[next], true);
});

// Changes filter: All · Devices · Services
let _changesKind = "";
function setChangesKind(kind) {
  _changesKind = kind;
  document.querySelectorAll("#changesFilter [data-kind]").forEach(b => b.setAttribute("aria-pressed", String(b.dataset.kind === kind)));
  loadChanges();
}

function _when(ts) { return ts ? (fmtLocal(ts) || ts) : ""; }
function _ago(ts) {
  const t = Date.parse(ts); if (!t) return "";
  const m = Math.round((Date.now() - t) / 60000);
  return m < 1 ? "just now" : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : _when(ts);
}

// "Take me there": the server says WHAT a problem is about (a place name + a number);
// only the places on this fixed list can be opened.
const PROBLEM_GO = {
  "alerts.ntfy":     { label: "Check ntfy settings",        go: () => _goSetting("#setNtfyCard") },
  "alerts.telegram": { label: "Check Telegram settings",    go: () => _goSetting("#setTgCard") },
  "alerts":          { label: "Check alert settings",       go: () => _goSetting("#setNtfyCard") },
  "statuspage":      { label: "Check status page settings", go: () => _goSetting("#setSpCard") },
  "ai":              { label: "Check AI settings",          go: () => _goSetting("#setAiCard") },
  "data":            { label: "Open Backup & Restore",      go: () => _goSetting("#setRestoreCard") },
  "security":        { label: "Open API keys",              go: () => _goSetting("#setApiKeysSection") },
  "services":        { label: "Open Services",              go: () => setTab("services") },
  "subnets":         { label: "Open Subnets",               go: () => setTab("subnets") },
  "subnet":          { label: "Open this subnet",           go: id => { setTab("subnets"); if (Number.isInteger(id)) showSubnetHosts(id); } },
  "schedule":        { label: "Open this scan schedule",    go: id => { setTab("scans"); setScanTab("schedules"); if (Number.isInteger(id)) editSchedule(id); } },
  "scanlog":         { label: "Open the Scan log",          go: () => { setTab("scans"); setScanTab("history"); } },
  "scanrun":         { label: "Open this scan in the Scan log", go: id => {
    _wantScanRun = id; setTab("scans"); setScanTab("history"); } },   // the Scan log points at it once drawn
  "page":            { label: "Open that page",             go: (_, page) => setTab(page) },
  "internet":        { label: "Check the internet check",   go: () => _goSetting("#setInetCard") },
};
const _PAGES = ["home", "topology", "hierarchy", "services", "hosts", "subnets", "activity", "scans", "sshkeys", "settings", "search"];
// "Open this scan in the Scan log": loadScans() calls this after every draw while a run is wanted
// (opening Scans draws the log more than once), so a later redraw can't wipe it. The run's problem
// list opens and the card is pointed at; after 1.5 s it lets go.
let _wantScanRun = null, _wantFound = false, _wantTimer = null;
function _openScanRun() {
  const id = _wantScanRun;
  if (id == null) return;
  if (!_wantTimer) _wantTimer = setTimeout(() => {
    if (!_wantFound) showToast("That scan is no longer in the Scan log — showing the latest scans", 7000);
    _wantScanRun = null; _wantFound = false; _wantTimer = null;
  }, 1500);
  const card = document.getElementById(`scan-card-${id}`);
  if (!card) return;
  _wantFound = true;
  card.querySelector("details.scan-problems")?.setAttribute("open", "");
  card.scrollIntoView?.({ block: "center" });
  card.classList.remove("lvl-flash"); void card.offsetWidth; card.classList.add("lvl-flash");
  card.setAttribute("tabindex", "-1");
  card.focus({ preventScroll: true });
}
function _goOk(g) {
  if (!g || !PROBLEM_GO[g.place]) return false;
  return g.place !== "page" || _PAGES.includes(g.page);
}
function goProblem(place, id, page) {
  const g = PROBLEM_GO[place];
  if (!g || (place === "page" && !_PAGES.includes(page))) return;
  g.go(id == null ? null : Number(id), page);
  // the keyboard cursor lands where you were taken (the card's heading, or the page)
  requestAnimationFrame(() => {
    const at = document.querySelector(".lvl-flash .set-card-title, .lvl-flash") ||
               document.querySelector(".tab-panel.active h2, .tab-panel.active .svc-subtab.active");
    if (at) { if (!at.matches("button, a, input, select, textarea")) at.setAttribute("tabindex", "-1"); at.focus({ preventScroll: true }); }
  });
}
function _goButton(g, primary) {
  if (!_goOk(g)) return "";
  return `<button class="btn${primary ? " btn-primary" : ""}" style="font-size:11px" data-click="goProblem"
            data-args="${dargs(g.place, g.id ?? null, g.page ?? null)}">${escHtml(PROBLEM_GO[g.place].label)} →</button>`;
}

function _closedText(p) {
  const at = escHtml(_when(p.resolved_at || p.last_seen));
  if (p.closed_how === "quiet") return `○ Not seen since ${escHtml(_when(p.last_seen))}`;
  if (p.closed_how === "gone") return `○ No longer applies (switched off or removed) · ${at}`;
  return `✓ Fixed itself ${at}`;
}

async function loadProblems() {
  const list = document.getElementById("problemsList");
  if (!list) return;
  let r;
  try { r = await api("GET", "/api/problems"); }
  catch (e) { list.innerHTML = `<div class="prob-empty">Couldn't load problems: ${escHtml(e.message)}</div>`; return; }
  const items = Array.isArray(r && r.items) ? r.items : [];
  const live = (r && r.live) || {};
  const lines = [];
  if (live.held_alerts) lines.push(escHtml(`🔔 ${live.held_alerts} alert${live.held_alerts === 1 ? " is" : "s are"} held back.`)
    + tipBtn("Quiet hours or a failed send held them back. They go out together as one summary later.", "held-back alerts"));
  if (live.csp_blocks) lines.push(escHtml(`🛡 The browser blocked something ${live.csp_blocks} time${live.csp_blocks === 1 ? "" : "s"} — see Settings → Login & Security → Strict mode.`));
  document.getElementById("problemsLive").innerHTML = lines.map(l => `<div class="problems-live-line" data-tip-row>${l}</div>`).join("");
  const open = items.filter(p => p.open), closed = items.filter(p => !p.open);
  document.getElementById("problemsCountText").textContent =
    open.length ? `${open.length} need${open.length === 1 ? "s" : ""} attention` : items.length ? "Nothing needs attention — the ones below are fixed or gone quiet." : "";
  const row = p => {
    const tid = `prob-t-${p.id}`;
    let state;
    if (p.open && p.retried) state = `<span class="prob-state prob-open">⚠ Still failing · last tried ${escHtml(_ago(p.last_seen))}</span>`;
    else if (p.open) state = `<span class="prob-state prob-once">Happened ${p.count}× · last ${escHtml(_ago(p.last_seen))} · clears after a quiet day</span>`;
    else state = `<span class="prob-state ${p.closed_how === "fixed" || !p.closed_how ? "prob-ok" : "prob-quiet"}">${_closedText(p)}</span>`;
    const times = `${p.count} time${p.count === 1 ? "" : "s"} · first ${escHtml(_when(p.first_seen))}${p.open ? "" : ` · last ${escHtml(_when(p.last_seen))}`}`;
    const ctx = (p.context || []).length ? `<details class="prob-ctx"><summary>What happened just before</summary>
        <ol>${p.context.map(c => `<li class="mono">${escHtml(c)}</li>`).join("")}</ol></details>` : "";
    const hide = p.open && p.source !== "alerts" ? `<button class="btn-ghost" style="font-size:11px" data-click="dismissProblem" data-args="${dargs(p.id)}"
        aria-describedby="${tid}">${p.retried ? "Hide until it happens again" : "Hide"}</button>`
      : p.open && p.source === "alerts" ? `<p class="note prob-why" data-tip-row style="flex-basis:100%;margin:0">Can't be hidden: fix it in Settings → Alerts, or switch this channel off there if you don't use it.${
          tipBtn("A broken alert channel means your phone may not hear about outages, so it stays until an alert goes through. The × on the warning at the top hides that warning for up to an hour.", "why this can't be hidden")}</p>` : "";
    return `<li class="prob-row" data-pid="${p.id}">
      <div class="prob-head"><h3 class="prob-title" id="${tid}">${p.big && p.open ? "⚠ " : ""}${escHtml(p.title)}</h3>${state}</div>
      ${p.detail ? `<div class="prob-detail">${escHtml(p.detail)}</div>` : ""}
      <div class="prob-meta">${times}</div>${ctx}
      <div class="prob-btns">${p.open ? _goButton(p.go, true) : ""}
        <button class="btn" style="font-size:11px" data-click="openProblemReport" data-args="${dargs(p.id)}" aria-describedby="${tid}">Copy for a bug report</button>
        ${hide}</div></li>`;
  };
  list.innerHTML = items.length
    ? (open.length ? `<h2 class="prob-group">Needs attention</h2><ul class="prob-list">${open.map(row).join("")}</ul>` : "")
      + (closed.length ? `<h2 class="prob-group">Fixed recently</h2><ul class="prob-list">${closed.map(row).join("")}</ul>` : "")
    : `<div class="prob-empty">No problems — everything Boltarr tried worked.</div>`;
  _showProblemCount(r);
}

async function dismissProblem(id) {
  const li = document.querySelector(`.prob-row[data-pid="${id}"]`);
  const nextId = (li?.nextElementSibling || li?.previousElementSibling)?.dataset.pid;
  try { await api("POST", `/api/problems/${id}/dismiss`); } catch (e) { return tell("Not hidden", e.message); }
  await loadProblems();
  // keep the keyboard cursor in the list (next row), not back at the top of the page
  const to = nextId && document.querySelector(`.prob-row[data-pid="${nextId}"] [data-click="dismissProblem"], .prob-row[data-pid="${nextId}"] button`);
  (to || document.getElementById("problemsCountText"))?.focus?.();
  showToast("Hidden — it comes back if it happens again", 8000, { label: "Undo", run: async () => {
    try { await api("POST", `/api/problems/${id}/undismiss`); } catch (e) { return tell("Not brought back", e.message); }
    loadProblems();
  } });
}

// The count on Activity (sidebar, phone bar, the Problems tab) = open problems you can act on.
// The alert line shows only while alerts can't be sent: red when nothing gets through,
// amber naming the channel when another one still works.
let _bannerKey = "";
// × on the alert line: hidden for this visit until the message changes, or for an hour at most
// (a tab left open for days must not hide it for days). Page memory only — nothing is stored.
const BANNER_HIDE_MS = 60 * 60 * 1000;          // not below 30 minutes (debate 2026-12-13)
let _bannerHidden = null;                       // {key, until}
let _lastSummary = null;
function hideAlertsBanner() {
  _bannerHidden = { key: _bannerKey, until: Date.now() + BANNER_HIDE_MS };
  document.querySelector(".alerts-broken-banner")?.remove();
  const nav = [...document.querySelectorAll('.sidebar-nav-item[data-tab="activity"], .bottom-nav-btn[data-tab="activity"]')]
    .find(el => el.offsetParent !== null) || document.querySelector('.sidebar-nav-item[data-tab="activity"]');
  (nav || document.getElementById("topbarTitle"))?.focus({ preventScroll: true });
  const live = document.getElementById("appLive");
  if (live) { live.textContent = ""; setTimeout(() => { live.textContent = "Warning hidden. It comes back if anything changes, or in an hour."; }, 50); }
  setTimeout(() => _showProblemCount(_lastSummary), BANNER_HIDE_MS + 1000);
}
function _showProblemCount(s) {
  _lastSummary = s;
  const n = (s && s.open) || 0;
  for (const id of ["navProblemsCount", "bottomProblemsCount", "problemsTabCount"]) {
    const el = document.getElementById(id);
    if (!el) continue;
    el.innerHTML = n ? `<span aria-hidden="true">${n}</span><span class="sr-only">, ${n} open problem${n === 1 ? "" : "s"}</span>` : "";
    el.hidden = !n;
  }
  const a = (s && s.alerts) || {};
  let bar = document.querySelector(".alerts-broken-banner");
  if (!(s && s.alerts_broken)) { bar?.remove(); _bannerKey = ""; _bannerHidden = null; return; }   // fixed
  const failing = (a.failing || []).join(" and ") || "Alerts";
  const working = (a.working || []).join(" and ");
  const key = JSON.stringify([a.all_down, failing, working, a.go]);
  if (bar && key === _bannerKey) return;           // same message: leave it (no repeat announcement)
  let quiet = false;                               // back only because the hour is up: don't interrupt
  if (_bannerHidden) {
    if (_bannerHidden.key === key && Date.now() < _bannerHidden.until) return;   // still hidden
    quiet = _bannerHidden.key === key;
    _bannerHidden = null;
  }
  _bannerKey = key;
  bar?.remove();
  bar = document.createElement("div");
  bar.className = `restored-banner alerts-broken-banner ${a.all_down ? "banner-red" : "banner-amber"}`;
  bar.setAttribute("role", quiet ? "status" : "alert");
  const text = a.all_down
    ? `⚠ Alerts aren't being sent — your phone won't hear about outages until this is fixed.`
    : `⚠ ${escHtml(failing)} alerts aren't being sent — ${escHtml(working)} still works.`;
  bar.innerHTML = `<span>${text}</span>${_goButton({ place: PROBLEM_GO[a.go] ? a.go : "alerts" }, true)}
    <button class="btn" style="font-size:12px" data-click="openProblems">See Problems</button>
    <button class="btn-ghost banner-x" data-click="hideAlertsBanner" aria-label="Hide this warning"
            title="Hide this warning">×</button>`;
  bannerStack().prepend(bar);
}
async function refreshProblemCount() {
  try { _showProblemCount(await api("GET", "/api/problems/summary")); } catch (_) {}
}
// once a minute, only while this browser tab is visible (and straight away when it comes back)
setInterval(() => { if (!document.hidden) { refreshProblemCount(); window.homeTick?.(); } }, 60000);   // S-01: Home rides this tick
document.addEventListener("visibilitychange", () => { if (!document.hidden) refreshProblemCount(); });
function openProblems() {
  setTab("activity"); setActTab("problems");
  document.getElementById("actTabBtn-problems")?.focus();
}

// Copy for a bug report: see it first; addresses and names left out unless you choose
let _reportFor = null, _reportTitle = "";
async function openProblemReport(id) {
  _reportFor = id;
  document.getElementById("problemReportReal").checked = false;
  document.getElementById("problemReportGh").hidden = true;
  await _fillProblemReport();
  dialogOpen(document.getElementById("problemReportModal"), document.getElementById("problemReportText"));
}
async function _fillProblemReport() {
  const real = document.getElementById("problemReportReal").checked;
  const q = new URLSearchParams({ real: real ? "true" : "false", browser: navigator.userAgent.slice(0, 150) });
  if (_reportFor) q.set("ids", String(_reportFor));
  try {
    const r = await api("GET", `/api/problems/report?${q}`);
    document.getElementById("problemReportText").value = r.text;
    _reportTitle = r.title || "Problems report";
  } catch (e) { document.getElementById("problemReportText").value = "Couldn't build the report: " + e.message; }
}
async function problemReportRealChange() {
  document.getElementById("problemReportGh").hidden = true;
  await _fillProblemReport();
}
async function copyProblemReport() {
  const t = document.getElementById("problemReportText");
  try { await copyText(t.value); showToast("Copied — paste it into your bug report"); }
  catch (_) { t.select(); showToast("Copy failed — select the text and copy it by hand"); }
  const gh = document.getElementById("problemReportGh");
  gh.href = "https://github.com/brq-ae/boltarr/issues/new?title=" + encodeURIComponent(_reportTitle);   // the title only
  gh.hidden = false;
}
function closeProblemReport() { dialogClose(document.getElementById("problemReportModal")); }

window.loadActivity = loadActivity;
window.refreshProblemCount = refreshProblemCount;

registerActions({
  setScanTab, applyScanProfile, deleteScanProfile, onScanFieldChange, updateScanPreview,
  saveScanProfile, runScanFromBuilder, openScheduleEditor, clearChanges,
  onSchedFilterChange, onSchedTimingChange, closeScheduleEditor, saveSchedule,
  scansDeleteSelected, scansUpdateBulkBtn, cancelScanRun, deleteScanRun,
  runScheduleNow, editSchedule, deleteSchedule, openChangeHost,
  setActTab, setChangesKind, goProblem, hideAlertsBanner, dismissProblem, openProblems, openProblemReport, problemReportRealChange, copyProblemReport, closeProblemReport,
  scansToggleAllBox: function () { scansToggleAll(this.checked); },
  toggleScheduleBox: function (id) { toggleSchedule(id, this.checked); },
});
