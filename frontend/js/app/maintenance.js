// ── Planned maintenance (R-22; Bundle 3: its own tab + repeating windows) ─────
// Services → 🗓 Maintenance (a tab since Bundle 3): plan work ahead. The planning form is a
// pop-up, opened from the tab or from a device/service panel ("Plan maintenance for this"). While a window runs, Boltarr pauses the
// services it covers (no alerts, no downtime), holds its devices' offline alerts,
// and the status page shows it. Times are in Boltarr's timezone (Settings → General),
// the same zone the server reads them in.

let maintWindows = [];
let maintSeries = [];                       // Bundle 3: repeating windows (rules)
let maintEditing = null;                    // the window being edited (null = new)
let maintEditingSeries = null;              // the series being edited "every time"
let maintFromPanel = null;                  // the panel button the form was opened from (focus goes back)
const _maintOpenSeries = new Set();         // series rows opened to show their next runs
const maintPicked = { host: new Set(), svc: new Set() };

const MAINT_STATE = { planned: ["Planned", ""], active: ["In progress", " active"], done: ["Done", " done"] };

// "2026-11-22T02:00" (a local time from the server) → "Sat 22 Nov 02:00"
function _maintWhen(local) {
  const [d, t] = local.split("T"), [y, m, day] = d.split("-").map(Number);
  const wd = new Date(y, m - 1, day).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" });
  return `${wd} ${t}`;
}
function _maintSpan(w) {
  const same = w.starts_local.slice(0, 10) === w.ends_local.slice(0, 10);
  return `${_maintWhen(w.starts_local)} – ${same ? w.ends_local.slice(11) : _maintWhen(w.ends_local)}`;
}
// Now (+ minutes) as "YYYY-MM-DDTHH:MM" in Boltarr's timezone, for the form
function _maintLocalIn(minutes) {
  return fmtLocalStamp(new Date(Date.now() + minutes * 60000)).replace(" ", "T");
}
// A form time moved by some minutes (no timezone maths: the wall clock moves)
function _maintShift(local, minutes) {
  const [d, t] = local.split("T"), [y, m, day] = d.split("-").map(Number), [hh, mm] = t.split(":").map(Number);
  const x = new Date(Date.UTC(y, m - 1, day, hh, mm + minutes));
  return x.toISOString().slice(0, 16);
}

async function loadMaintWindows() {
  try { const r = await api("GET", "/api/maintenance-windows"); maintWindows = r.windows || []; maintSeries = r.series || []; }
  catch { maintWindows = []; maintSeries = []; }
  levelInUse("maint", maintWindows.some(w => w.state !== "done") || maintSeries.length > 0);
  renderMaintBanner();
}
function _maintTake(r) { maintWindows = r.windows || []; maintSeries = r.series || []; }

// One line above the Services table: what's running now, or the next one this week
function renderMaintBanner() {
  const el = document.getElementById("svcMaintBanner");
  if (!el) return;
  const now = maintWindows.filter(w => w.state === "active");
  const soon = maintWindows.filter(w => w.state === "planned" &&
    new Date(w.starts_at) - Date.now() < 7 * 86400000);
  const pick = now[0] || soon[0];
  if (!pick || currentSvcTab === "maintenance") { el.style.display = "none"; return; }
  const more = now.length + soon.length - 1;
  el.innerHTML = `🗓 <b>${pick.state === "active" ? "Maintenance in progress" : "Maintenance planned"}:</b> ` +
    `${escHtml(pick.title)} · ${escHtml(pick.state === "active" ? "until " + _maintWhen(pick.ends_local) : _maintSpan(pick))}` +
    (more > 0 ? ` <span class="maint-more">+${more} more</span>` : "");
  el.style.display = "";
}

// Old name, kept for callers (banner, search): opens the Maintenance tab
function openMaintModal() { setTab("services"); setSvcTab("maintenance"); }
async function loadMaintTab() {
  document.getElementById("maintTz").textContent = APP_TZ || "the server clock (set a timezone in Settings → General)";
  await loadMaintWindows();
  renderMaintList();
}
function closeMaintModal() {
  dialogClose(document.getElementById("maintModal"));
  const back = maintFromPanel; maintFromPanel = null;
  back?.focus?.();
}

function _covers(w) {
  return [...w.host_names.map(n => `${escHtml(n)} <span class="maint-dim">(all its services)</span>`),
          ...w.service_names.map(escHtml)].join(", ");
}

function _runRow(w, inSeries) {
  const [label, cls] = MAINT_STATE[w.state] || [w.state, ""];
  const btns = w.state === "active"
    ? `<button class="btn" data-click="maintExtend" data-args="${dargs(w.id, 30)}" title="End 30 minutes later">+30 min</button>
       <button class="btn" data-click="maintExtend" data-args="${dargs(w.id, 60)}" title="End an hour later">+1 h</button>
       <button class="btn" data-click="maintEdit" data-args="[${w.id}]">✎ Edit</button>
       <button class="btn btn-primary" data-click="maintDone" data-args="[${w.id}]" title="End it now: monitoring resumes">✓ Done</button>`
    : w.state === "planned"
    ? `<button class="btn" data-click="maintEdit" data-args="[${w.id}]">✎ ${inSeries ? "Change" : "Edit"}</button>
       ${w.series_id ? `<button class="btn" data-click="maintSkip" data-args="[${w.id}]">Skip this one</button>`
                     : `<button class="btn btn-danger" data-click="maintDelete" data-args="[${w.id}]">Delete</button>`}`
    : `<button class="btn" data-click="maintDelete" data-args="[${w.id}]" title="Remove it from this list">Remove</button>`;
  return `<li class="maint-item${cls}">
    <div class="maint-item-head">
      <span class="maint-state${cls}">${label}</span>
      ${inSeries ? "" : `<span class="maint-title">${escHtml(w.title)}</span>`}
      <span class="maint-when">${escHtml(_maintSpan(w))}${w.detached ? ` <span class="maint-dim">(changed)</span>` : ""}</span>
    </div>
    ${inSeries ? "" : `<div class="maint-covers">${_covers(w) || '<span class="maint-dim">Nothing left to cover</span>'}
      <span class="maint-dim">· ${w.covered_count} service${w.covered_count === 1 ? "" : "s"}</span></div>`}
    ${w.note && !inSeries ? `<div class="maint-note">${escHtml(w.note)}</div>` : ""}
    <div class="maint-btns">${btns}</div>
  </li>`;
}

function _seriesRow(sr) {
  const runs = maintWindows.filter(w => w.series_id === sr.id && w.state === "planned");
  const open = _maintOpenSeries.has(sr.id);
  return `<li class="maint-item maint-series">
    <div class="maint-item-head">
      <span class="maint-state">🔁 Repeating</span>
      <span class="maint-title">${escHtml(sr.title)}</span>
    </div>
    <div class="maint-when">${escHtml(sr.text)}${sr.next_local ? ` · next: ${escHtml(_maintWhen(sr.next_local))}` : ""}</div>
    <div class="maint-covers">${_covers(sr) || '<span class="maint-dim">Nothing left to cover</span>'}
      <span class="maint-dim">· ${sr.covered_count} service${sr.covered_count === 1 ? "" : "s"}</span></div>
    ${sr.note ? `<div class="maint-note">${escHtml(sr.note)}</div>` : ""}
    ${sr.upcoming_skips.length ? `<div class="maint-dim">Skipped: ${sr.upcoming_skips.map(d =>
        `${escHtml(_maintWhen(d + "T00:00").slice(0, -6))} <button class="btn-ghost" data-click="maintUnskip" data-args="${dargs(sr.id, d)}">undo</button>`).join(", ")}</div>` : ""}
    <div class="maint-btns">
      <button class="btn" data-click="maintToggleRuns" data-args="[${sr.id}]" aria-expanded="${open}">${open ? "Hide" : "Show"} the next runs (${runs.length})</button>
      <button class="btn" data-click="maintEditSeries" data-args="[${sr.id}]">✎ Edit (every time)</button>
      <button class="btn btn-danger" data-click="maintDeleteSeries" data-args="[${sr.id}]">Delete</button>
    </div>
    ${open ? `<ul class="maint-runs">${runs.map(w => _runRow(w, true)).join("") || '<li class="maint-dim">None in the next 5 weeks.</li>'}</ul>` : ""}
  </li>`;
}

function renderMaintList() {
  const el = document.getElementById("maintList");
  if (!el) return;
  const tz = document.getElementById("maintTz");
  if (tz) tz.textContent = APP_TZ || "the server clock (set a timezone in Settings → General)";
  const running = maintWindows.filter(w => w.state === "active");
  const oneOffs = maintWindows.filter(w => w.state === "planned" && !w.series_id);
  const done = maintWindows.filter(w => w.state === "done");
  const group = (title, html) => html ? `<h2 class="maint-group">${title}</h2><ul class="maint-list">${html}</ul>` : "";
  const out = group("Running now", running.map(w => _runRow(w, false)).join(""))
    + group("Repeating", maintSeries.map(_seriesRow).join(""))
    + group("Upcoming", oneOffs.map(w => _runRow(w, false)).join(""))
    + (done.length ? `<details class="maint-done"><summary>Done in the last 14 days (${done.length})</summary>
        <ul class="maint-list">${done.map(w => _runRow(w, false)).join("")}</ul></details>` : "");
  el.innerHTML = out || `<div class="maint-empty">Nothing planned. Press ＋ Plan maintenance — it can repeat, e.g. every Sunday.</div>`;
}

// ── The form (a pop-up) ───────────────────────────────────────────────────────

function maintNew() { _maintOpenForm(null); }
function maintEdit(id) { _maintOpenForm(maintWindows.find(w => w.id === id) || null); }
function maintEditSeries(id) {
  const sr = maintSeries.find(x => x.id === id);
  if (!sr) return;
  const next = maintWindows.find(w => w.series_id === id && w.state !== "done");
  _maintOpenForm(next || null, sr, true);
}
// "🗓 Plan maintenance for this" in a device / service panel: the form opens on top of it
function maintPlanFor(kind, id) {
  maintFromPanel = document.activeElement;
  _maintOpenForm(null, null, false, kind === "host" ? { host: [id] } : { svc: [id] });
}

function _pad(n) { return String(n).padStart(2, "0"); }

async function _maintOpenForm(w, sr = null, everyTime = false, preset = null) {
  maintEditing = w;
  maintEditingSeries = sr || (w && w.series_id ? maintSeries.find(x => x.id === w.series_id) || null : null);
  if (!allHosts.length) { try { allHosts = await api("GET", "/api/hosts"); } catch {} }
  if (!allServices.length) { try { allServices = await api("GET", "/api/services"); } catch {} }
  if (!maintSeries.length && !maintWindows.length) await loadMaintWindows();
  const active = w && w.state === "active";
  const inSeries = !!maintEditingSeries;
  document.getElementById("maintModalTitle").textContent = w || sr ? "🗓 Edit maintenance" : "🗓 Plan maintenance";
  const src = everyTime && sr ? sr : w;
  document.getElementById("maintTitle").value = src ? src.title : "";
  document.getElementById("maintNote").value = src ? src.note : "";
  if (window.loadAnnouncements && !window._annLoaded) { await loadAnnouncements(); window._annLoaded = true; }
  window.annMaintFill?.(w, inSeries);                                 // S-57: 📣 announce (off by default)
  const start = Math.ceil(Date.now() / 3600000) * 3600000;           // the next full hour
  document.getElementById("maintStarts").value = w ? w.starts_local : _maintLocalIn((start - Date.now()) / 60000);
  document.getElementById("maintEnds").value = w ? w.ends_local : _maintLocalIn((start - Date.now()) / 60000 + 60);
  document.getElementById("maintStarts").disabled = active;
  maintPicked.host = new Set(src ? src.host_ids : (preset?.host || []));
  maintPicked.svc = new Set(src ? src.service_ids : (preset?.svc || []));
  for (const kind of ["host", "svc"]) {
    document.getElementById(kind === "host" ? "maintHostFilter" : "maintSvcFilter").value = "";
    renderMaintPick(kind, active);
  }
  // This time only / Every time — one form, a real choice (radio buttons)
  const scope = document.getElementById("maintScope");
  scope.hidden = !(inSeries && w && !active);
  if (!scope.hidden) {
    document.getElementById("maintScopeDate").textContent = _maintWhen(w.starts_local).slice(0, -6);
    document.getElementById("maintScopeRule").textContent = maintEditingSeries.text;
    scope.querySelector(`input[value="${everyTime ? "all" : "one"}"]`).checked = true;
  }
  _maintFillRepeat(inSeries ? maintEditingSeries : null);
  const box = document.getElementById("maintRepeatBox");
  box.hidden = !!(active || (w && !w.series_id));       // a one-off being edited stays a one-off
  box.open = inSeries && everyTime;
  _maintScopeShowRepeat();
  document.getElementById("maintActiveHint").style.display = active ? "" : "none";
  dialogOpen(document.getElementById("maintModal"), document.getElementById("maintTitle"));
  if (preset) {
    const n = (preset.host || []).map(id => hostName(allHosts.find(h => h.id === id) || {}) || "").concat(
              (preset.svc || []).map(id => (allServices.find(s => s.id === id) || {}).name || "")).filter(Boolean);
    const live = document.getElementById("appLive");
    if (live && n.length) live.textContent = `${n.join(", ")} ticked`;
  }
}
function maintCancelForm() { closeMaintModal(); }

function _maintFillRepeat(sr) {
  document.getElementById("maintRepKind").value = sr ? sr.recurrence : "";
  document.querySelectorAll('input[name="maintRepDay"]').forEach(c => { c.checked = sr ? sr.weekdays_list.includes(+c.value) : false; });
  document.getElementById("maintRepDayNum").value = sr && sr.month_day ? sr.month_day : 1;
  document.getElementById("maintRepNthNum").value = sr && sr.nth ? sr.nth : 1;
  document.getElementById("maintRepNthDay").value = sr && sr.nth_weekday != null ? sr.nth_weekday : 6;
  document.getElementById("maintRepUntil").value = sr && sr.until_date ? sr.until_date : "";
  maintRepeatChanged();
}
function _maintScopeShowRepeat() {
  const scope = document.getElementById("maintScope");
  if (scope.hidden) return;
  const all = scope.querySelector('input[value="all"]').checked;
  document.getElementById("maintRepeatBox").hidden = !all;          // "this time only" can't change the rule
}
document.addEventListener("change", e => { if (e.target.name === "maintScope") _maintScopeShowRepeat(); });

function maintRepeatChanged() {
  const kind = document.getElementById("maintRepKind").value;
  document.getElementById("maintRepWeekly").hidden = kind !== "weekly";
  document.getElementById("maintRepMonthDay").hidden = kind !== "monthly_date";
  document.getElementById("maintRepNth").hidden = kind !== "monthly_nth";
  document.getElementById("maintRepUntilRow").hidden = !kind;
  document.getElementById("maintRepHint").hidden = !kind;
  const WD = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
  let txt = "never";
  if (kind === "weekly") {
    const d = [...document.querySelectorAll('input[name="maintRepDay"]:checked')].map(c => WD[+c.value]);
    txt = d.length ? "every " + d.join(", ") : "every week (tick the days)";
  } else if (kind === "monthly_date") txt = `every month on day ${document.getElementById("maintRepDayNum").value}`;
  else if (kind === "monthly_nth") txt = `every month on the ${document.getElementById("maintRepNthNum").selectedOptions[0].text.toLowerCase()} ` +
    document.getElementById("maintRepNthDay").selectedOptions[0].text;
  const until = document.getElementById("maintRepUntil").value;
  document.getElementById("maintRepeatSummary").textContent = txt + (kind && until ? `, until ${until}` : "");
}

function _maintRepeatBody() {
  const kind = document.getElementById("maintRepKind").value;
  if (!kind) return null;
  return {
    kind,
    weekdays: [...document.querySelectorAll('input[name="maintRepDay"]:checked')].map(c => +c.value),
    month_day: +document.getElementById("maintRepDayNum").value || null,
    nth: +document.getElementById("maintRepNthNum").value,
    nth_weekday: +document.getElementById("maintRepNthDay").value,
    until: document.getElementById("maintRepUntil").value || null,
  };
}

function renderMaintPick(kind, locked = maintEditing && maintEditing.state === "active") {
  const box = document.getElementById(kind === "host" ? "maintHostPick" : "maintSvcPick");
  const q = document.getElementById(kind === "host" ? "maintHostFilter" : "maintSvcFilter").value.trim().toLowerCase();
  const perHost = {};
  allServices.forEach(s => { perHost[s.host_id] = (perHost[s.host_id] || 0) + 1; });
  const items = kind === "host"
    ? allHosts.filter(h => !String(h.ip).startsWith("node-")).sort((a, b) => cmpIp(a.ip, b.ip)).map(h => ({
        id: h.id, text: `${hostName(h) || h.ip} ${h.hostname || ""} ${h.ip}`,
        html: `${escHtml(hostName(h) || h.ip)} <span class="maint-dim mono">${escHtml(h.ip)}</span>` +
              (perHost[h.id] ? ` <span class="maint-dim">· ${perHost[h.id]} service${perHost[h.id] === 1 ? "" : "s"}</span>` : "") }))
    : [...allServices].sort((a, b) => a.name.localeCompare(b.name)).map(s => ({
        id: s.id, text: `${s.name} ${s.hostname || ""} ${s.ip}`,
        html: `${escHtml(s.name)} <span class="maint-dim">on ${escHtml(svcHostName(s) || s.ip)}</span>` }));
  const set = maintPicked[kind];
  // picked ones first, so they stay in view
  const shown = items.filter(i => set.has(i.id) || !q || i.text.toLowerCase().includes(q))
                     .sort((a, b) => set.has(b.id) - set.has(a.id));
  box.innerHTML = shown.length ? shown.map(i => `<label class="maint-pick-row">
      <input type="checkbox" ${set.has(i.id) ? "checked" : ""} ${locked ? "disabled" : ""}
             data-change="maintPickToggle" data-args="${dargs(kind, i.id)}"> ${i.html}</label>`).join("")
    : `<div class="maint-dim" style="padding:6px 8px">No matches.</div>`;
  document.getElementById(kind === "host" ? "maintHostCount" : "maintSvcCount").textContent =
    set.size ? `${set.size} picked` : "";
}

async function maintSave() {
  const body = {
    title: document.getElementById("maintTitle").value,
    note: document.getElementById("maintNote").value,
    starts: document.getElementById("maintStarts").value,
    ends: document.getElementById("maintEnds").value,
    host_ids: [...maintPicked.host],
    service_ids: [...maintPicked.svc],
    announce: !!document.getElementById("maintAnnounce")?.checked,               // S-57
    announce_text: document.getElementById("maintAnnText")?.value || "",
  };
  const scope = document.getElementById("maintScope");
  const everyTime = maintEditingSeries && (scope.hidden ? !maintEditing : scope.querySelector('input[value="all"]').checked);
  if (!maintEditing || everyTime) body.repeat = _maintRepeatBody();
  let msg;
  try {
    let r;
    if (everyTime) {
      if (!body.repeat) return tell("Maintenance not saved", "To stop it repeating, delete the repeating window instead.");
      r = await api("PUT", `/api/maintenance-series/${maintEditingSeries.id}`, body); msg = "Saved — every time";
    } else if (maintEditing) {
      r = await api("PUT", `/api/maintenance-windows/${maintEditing.id}`, body);
      msg = maintEditing.series_id ? "Saved — this time only" : "Maintenance saved";
    } else {
      r = await api("POST", "/api/maintenance-windows", body);
      msg = body.repeat ? "Planned — it repeats" : "Maintenance planned";
    }
    _maintTake(r);
  } catch (e) {
    tell("Maintenance not saved", e.message);
    return;
  }
  const fromPanel = !!maintFromPanel;
  closeMaintModal();
  showToast(fromPanel ? `${msg} · see it in Maintenance` : msg, 6000,
            fromPanel ? { label: "Open Maintenance", run: openMaintModal } : null);
  renderMaintList();
  _maintAfterChange();
}

// ── List buttons ──────────────────────────────────────────────────────────────

async function _maintAct(promise, toast) {
  try { _maintTake(await promise); }
  catch (e) { tell("Couldn't change the maintenance", e.message); return; }
  if (toast) showToast(toast);
  renderMaintList();
  _maintAfterChange();
}
function maintExtend(id, minutes) {
  const w = maintWindows.find(x => x.id === id);
  if (!w) return;
  _maintAct(api("PUT", `/api/maintenance-windows/${id}`, {
    title: w.title, note: w.note, starts: w.starts_local, ends: _maintShift(w.ends_local, minutes),
    host_ids: w.host_ids, service_ids: w.service_ids }), `Now ends ${minutes === 60 ? "an hour" : minutes + " minutes"} later`);
}
function maintDone(id) {
  _maintAct(api("POST", `/api/maintenance-windows/${id}/done`), "Maintenance ended — monitoring resumes");
}
async function maintDelete(id) {
  const w = maintWindows.find(x => x.id === id);
  if (w && w.state === "planned" && !await askConfirm(`Delete the planned maintenance "${w.title}"?`, { button: "Delete", danger: true })) return;
  _maintAct(api("DELETE", `/api/maintenance-windows/${id}`), w && w.state === "planned" ? "Deleted" : "");
}
function maintSkip(id) {
  const w = maintWindows.find(x => x.id === id);
  _maintAct(api("POST", `/api/maintenance-windows/${id}/skip`), w ? `Skipped ${_maintWhen(w.starts_local).slice(0, -6)}` : "Skipped");
}
function maintUnskip(sid, day) {
  _maintAct(api("POST", `/api/maintenance-series/${sid}/unskip`, { date: day }), "Back on");
}
async function maintDeleteSeries(id) {
  const sr = maintSeries.find(x => x.id === id);
  if (!sr || !await askConfirm(`Delete the repeating maintenance "${sr.title}"?`,
      { text: "All its planned runs go. A run happening right now carries on until it ends.", button: "Delete", danger: true })) return;
  _maintAct(api("DELETE", `/api/maintenance-series/${id}`), "Deleted");
}
function maintToggleRuns(id) {
  _maintOpenSeries.has(id) ? _maintOpenSeries.delete(id) : _maintOpenSeries.add(id);
  renderMaintList();
  document.querySelector(`[data-click="maintToggleRuns"][data-args="[${id}]"]`)?.focus();
}

// For the device / service panels: the next window covering this device or service
function maintNextFor(kind, id) {
  const svcOf = w => kind === "svc"
    ? w.service_ids.includes(id) || (allServices.find(s => s.id === id) && w.host_ids.includes(allServices.find(s => s.id === id).host_id))
    : w.host_ids.includes(id);
  const w = maintWindows.filter(x => x.state !== "done" && svcOf(x)).sort((a, b) => a.starts_at.localeCompare(b.starts_at))[0];
  if (!w) return "";
  const sr = w.series_id ? maintSeries.find(x => x.id === w.series_id) : null;
  return `<div class="alerts-off-line maint-next-line"><span aria-hidden="true">🛠</span> ${w.state === "active" ? "In maintenance now" : "Next maintenance"}:
    ${escHtml(_maintWhen(w.starts_local))}${sr ? ` <span class="maint-dim">(${escHtml(sr.text.charAt(0).toLowerCase() + sr.text.slice(1))})</span>` : ""} — ${escHtml(w.title)}</div>`;
}

// Services start/stop pausing with a window: refresh the table and the banner
async function _maintAfterChange() {
  renderMaintBanner();
  levelInUse("maint", maintWindows.some(w => w.state !== "done") || maintSeries.length > 0);
  if (document.getElementById("panel-services")?.classList.contains("active")) {
    await loadServicesData();
    renderServicesTable();
  }
  _refreshPanelMaint();
}
// An open device / service panel: its "Next maintenance" line follows what you just planned
function _refreshPanelMaint() {
  for (const [line, kind] of [["hostMaintNext", "host"], ["svcDetailMaintNext", "svc"]]) {
    const el = document.getElementById(line);
    const btn = el?.parentElement?.querySelector('[data-click="maintPlanFor"]');
    if (!el || !btn?.dataset.args) continue;
    const id = JSON.parse(btn.dataset.args)[1];
    if (kind === "host" && el.previousElementSibling?.textContent.includes("In planned maintenance")) continue;
    el.innerHTML = maintNextFor(kind, id);
  }
}

registerActions({
  openMaintModal, closeMaintModal, maintNew, maintEdit, maintEditSeries, maintCancelForm, maintSave,
  maintExtend, maintDone, maintDelete, maintSkip, maintUnskip, maintDeleteSeries, maintToggleRuns, maintPlanFor,
  maintRepeatChanged,
  maintFilterPick: kind => renderMaintPick(kind),
  maintPickToggle: function (kind, id) {
    maintPicked[kind][this.checked ? "add" : "delete"](id);
    document.getElementById(kind === "host" ? "maintHostCount" : "maintSvcCount").textContent =
      maintPicked[kind].size ? `${maintPicked[kind].size} picked` : "";
  },
});
