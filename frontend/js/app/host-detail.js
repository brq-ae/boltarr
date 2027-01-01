// Boltarr — Host detail panel, bottom sheet, panel resize, add/edit host, ports, AI analysis.
// Part of the app split from app.js (F-08); files share globals and load in order (see index.html).

// ── Host detail ───────────────────────────────────────────────────────────────

// DHCP warnings for one host, at the top of its Info tab.
// S-38: the "made-up" (locally administered) bit of a MAC — VMs, containers, Unraid's vhost0, private Wi-Fi addresses
function _macIsMadeUp(mac) { const b = parseInt(String(mac || "").slice(0, 2), 16); return !isNaN(b) && !!(b & 2); }

let _conflictCheckOn = null;            // is arp-scan there? (asked once)
api("GET", "/api/conflict-check").then(r => { _conflictCheckOn = !!(r && r.available); }).catch(() => {});

// Every other MAC the device answers with, under its MAC
function otherMacsHtml(host) {
  const o = Array.isArray(host.other_macs) ? host.other_macs : [];
  if (!o.length) return "";
  return o.map(m => {
    const why = m.local
      ? "A made-up MAC (its second character is 2, 6, A or E). Usually a virtual network interface on the same machine — "
        + "for example Unraid's vhost0, a VM or a container. That's normal, not an IP conflict."
      : `Another real network card${m.vendor ? ` (${m.vendor})` : ""} answered for this address. If it's a second machine `
        + "on the same address, Boltarr warns about a possible IP conflict.";
    return `<div class="mac-also" data-tip-row>Also answers as <span class="mono">${escHtml(m.mac)}</span>${tipBtn(why, `the MAC ${m.mac}`)}</div>`;
  }).join("")
    + (_conflictCheckOn === false ? `<div class="mac-also" data-tip-row>Conflict check off: arp-scan isn't installed.${termTip("arp")}</div>` : "");
}

// "Possible IP conflict": two or more real network cards answered together, twice in a row
function conflictBox(host) {
  const c = host.ip_conflict;
  if (!c) return "";
  if (c.acked) return `<div class="mac-also">You marked ${c.macs.map(escHtml).join(" and ")} as one machine${
    c.ack_at ? ` on ${escHtml(fmtLocalStamp(c.ack_at))}` : ""} · <a href="#" data-click="conflictUnack" data-args="${dargs(host.ip)}">Undo</a></div>`;
  return `<div class="dhcp-warn-box" role="status"><div><strong>⚠ Possible IP conflict.</strong> Two network cards answer for
    ${escHtml(host.ip)} at the same time: ${c.macs.map(m => `<span class="mono">${escHtml(m)}</span>`).join(" and ")}.
    If these are two machines (for example a cloned VM), give one of them a different address. If it's one machine with
    two network cards, you can mark it as fine.</div>
    <button class="btn" style="font-size:11px;padding:4px 9px" data-click="conflictAck" data-args="${dargs(host.ip)}">It's one machine — stop warning</button></div>`;
}

async function conflictAck(ip) {
  try { await api("POST", `/api/hosts/${ip}/conflict-ack`); } catch (e) { return tell("Not saved", e.message); }
  showToast("Marked as one machine — it warns again if another network card joins");
  await loadHosts(); renderHostsTable(); showHostDetail(ip);
}

async function conflictUnack(ip) {
  try { await api("DELETE", `/api/hosts/${ip}/conflict-ack`); } catch (e) { return tell("Not saved", e.message); }
  await loadHosts(); renderHostsTable(); showHostDetail(ip);
}

function dhcpWarnBox(ip) {
  const w = (allHosts.find(h => h.ip === ip) || {}).dhcp_warnings || [];
  if (!w.length) return "";
  return `<div class="dhcp-warn-box">${w.map(x => `<div>⚠ ${escHtml(x.text)}</div>`).join("")}
    <button class="btn" data-dhcp-ignore="${escHtml(ip)}" style="font-size:11px;padding:4px 9px">Don't warn about this host</button></div>`;
}
document.addEventListener("click", async e => {
  const b = e.target.closest && e.target.closest("[data-dhcp-ignore]");
  if (!b) return;
  const ip = b.dataset.dhcpIgnore;
  await api("PUT", `/api/hosts/${ip}`, { no_dhcp_warn: true });
  b.closest(".dhcp-warn-box, .ssh-changing")?.remove();
  await loadHosts(); renderHostsTable();
  showToast("DHCP warnings off for this host (turn back on in Edit)");
});

// F-49: the network's name not confirmed by the router lately, earlier names, and one device's
// other addresses (same MAC). Plain visible lines: they're facts you may act on.
function nameUnconfirmed(h) { return !!(h.net_name_missing_since && !h.hostname_set && h.net_hostname); }
function nameNotesHtml(h) {
  const out = [];
  if (nameUnconfirmed(h))
    out.push(`<p class="note">Not confirmed by the router since ${escHtml(fmtLocalStamp(h.net_name_missing_since))} — cleared after 48 hours unless it comes back.</p>`);
  const old = [...new Set((h.name_history || []).map(n => n.name))].filter(n => n !== h.net_hostname);
  if (old.length) out.push(`<p class="note">Previously seen as: ${old.map(escHtml).join(", ")}</p>`);
  return out.join("");
}
function _ipLink(ip) {
  return `<button type="button" class="link-btn mono" data-click="showHostDetail" data-args="${dargs(ip)}">${escHtml(ip)}</button>`;
}
function movedNotesHtml(h) {
  if (h.moved_to) {
    const fi = h.fold_info;
    const btns = fi ? `<span class="fold-acts"><button type="button" class="btn btn-sm" data-click="foldThis" data-args="${dargs(h.ip, "fold")}">↪ Fold into ${escHtml(fi.into_name || fi.into)}</button>
      <button type="button" class="btn btn-sm" data-click="foldThis" data-args="${dargs(h.ip, "remove")}">Remove (start fresh)</button></span>` : "";
    return `<div class="note warn">This device moved to ${_ipLink(h.moved_to)} — this is an old address it left behind (same MAC). It's hidden from Hosts and Home; nothing was deleted.${btns}</div>`;
  }
  return _foldsHtml(h) + ((h.also_seen_at || []).length
    ? `<p class="note">Also seen at ${h.also_seen_at.map(_ipLink).join(", ")} — the same device (same MAC) used ${h.also_seen_at.length > 1 ? "these addresses" : "this address"} before.</p>` : "");
}
// S-53: old addresses folded (or removed) into this device, each with a dated Undo
function _foldsHtml(h) {
  const live = (h.folds || []).filter(f => f.can_undo);
  const former = (h.folds || []).filter(f => f.former && (f.former.name || f.former.notes));
  const day = shortDay;
  const left = ts => { const d = _toDate(ts); return d ? Math.ceil((d.getTime() - Date.now()) / 86400000) : 99; };
  // [ Undo │ ⓘ ] — one pill, two real buttons (a button can't hold a button); the deadline is in the ⓘ,
  // and shows by itself only in the last 14 days (owner + mini-debate 2026-12-29)
  return (live.length ? `<div class="note fold-note"><b>Old addresses tidied into this device:</b><ul class="fold-done">${live.map(f => {
      const n = left(f.undo_until);
      const what = f.mode === "remove" ? "Undo brings it back as its own row" : "Undo puts it back as its own row with its history";
      return `<li data-tip-row><span class="mono">${escHtml(f.old_ip)}</span> · ${f.mode === "remove" ? "removed" : "tidied"} ${escHtml(day(f.folded_at))}
       <span class="undo-pill" role="group" aria-label="Undo for ${escHtml(f.old_ip)}"><button type="button" class="undo-btn" data-click="foldUndo" data-args="${dargs(f.id, h.ip)}" aria-label="Undo tidying ${escHtml(f.old_ip)}">Undo</button>${tipBtn(`${what}. You can undo until ${day(f.undo_until)}; after that it stays.`, `undoing ${f.old_ip}`)}</span>
       ${n <= 14 ? `<span class="note warn fold-ends">${n <= 0 ? "Undo ends today" : `Undo ends in ${n} day${n === 1 ? "" : "s"}`}</span>` : ""}</li>`; }).join("")}</ul></div>` : "")
    + former.map(f => `<div class="note fold-note"><b>Former device at <span class="mono">${escHtml(f.old_ip)}</span></b> (that address belongs to another device now):
       ${f.former.name ? `name “${escHtml(f.former.name)}”` : ""}${f.former.notes ? `<pre class="fold-former">${escHtml(f.former.notes)}</pre>
       <button type="button" class="btn btn-sm" data-click="foldCopy" data-args="${dargs(f.former.notes)}">Copy the notes</button>` : ""}</div>`).join("");
}
async function foldThis(ip, mode) {
  const h = await api("GET", `/api/hosts/${ip}`).catch(() => null);
  const fi = h?.fold_info; if (!fi) return tell("Can't tidy this one", "It's no longer an old address of a device that moved.");
  const yours = (fi.yours || []).length ? `It holds ${fi.yours.join(", ")}: ${mode === "fold" ? "they move to the device" : "they'll be removed with it"}. ` : "";
  const text = mode === "fold"
    ? `${yours}Its earlier names, outages and notes move to ${fi.into_name || fi.into}, then this address row is removed so the next device that gets ${ip} starts clean. SSH keys for this address are cleared. You can undo it for 90 days from ${fi.into_name || fi.into}'s panel.`
    : `${yours}The row and its history are removed; ${fi.into_name || fi.into} itself isn't touched. SSH keys for this address are cleared. You can undo it for 90 days from ${fi.into_name || fi.into}'s panel.`;
  if (!await askConfirm(mode === "fold" ? `Fold ${ip} into ${fi.into_name || fi.into}?` : `Remove ${ip} and its history?`, { text, button: mode === "fold" ? "Fold" : "Remove" })) return;
  try { await api("POST", `/api/hosts/${ip}/fold`, { mode }); }
  catch (e) { return tell("Couldn't tidy it", e.message); }
  showToast(mode === "fold" ? `${ip} folded into ${fi.into_name || fi.into}` : `${ip} removed`);
  await refreshAfterSave(async () => { await _afterDeviceGone(); await showHostDetail(fi.into); });
}
async function foldUndo(id, ip) {
  let r;
  try { r = await api("POST", `/api/folds/${id}/undo`); } catch (e) { return tell("Couldn't undo it", e.message); }
  if (r.restored) showToast("Undone: the old address is back"); else tell("Partly undone", r.why);
  await refreshAfterSave(async () => { await _afterDeviceGone(); await showHostDetail(ip); });
}
async function foldCopy(text) {
  try { await navigator.clipboard.writeText(text); showToast("Notes copied"); } catch (_) { tell("Copy these notes", text); }
}

async function showHostDetail(ip) {
  hideSvcDetail();
  let host;
  try { host = await api("GET", `/api/hosts/${ip}`); }
  catch (e) {
    if (!/not found/i.test(e.message)) throw e;
    // deleted since this list was drawn (maybe on another screen): say so and refresh what shows it
    showToast(`${ip} is no longer in Boltarr — it was deleted, maybe on another screen`, 8000);
    _afterDeviceGone();
    return;
  }
  if ((host.services || []).some(s => s.monitored)) startMonitorPolling();   // its service states stay live
  const panel = document.getElementById("hostDetail");
  const dt = host.device_type || "unknown";

  const sheetLabel = (hostName(host) && !host.ip.startsWith('node-'))
    ? `${host.ip} · ${hostName(host)}` : (host.ip.startsWith('node-') ? (hostName(host) || '(no IP)') : host.ip);

  panel.innerHTML = `
    <div class="panel-resize-grip" title="Drag to resize"></div>
    <div class="sheet-handle" id="sheetHandle">
      <div class="sheet-pill"></div>
      <div class="sheet-handle-row">
        <span class="sheet-handle-label mono">${escHtml(sheetLabel)}${alertsOff(host).length ? `<span class="alert-off sheet-alert-off" id="sheetAlertsOff" aria-hidden="true" title="Alerts off: ${alertsOff(host).join(", ")}"> 🔕</span>` : ""}${host.maintenance ? `<span class="alert-off sheet-alert-off" aria-hidden="true" title="In planned maintenance"> 🛠</span>` : ""}</span>
        <button type="button" class="sheet-handle-hint" id="sheetHint" data-click="cycleSheetState" aria-expanded="false" aria-label="Show more of the device panel">tap to expand</button>
        <button class="btn-ghost sheet-close" data-click="hideHostDetail" aria-label="Close" style="font-size:17px;padding:1px 6px;line-height:1;flex-shrink:0">×</button>
      </div>
    </div>
    <div class="detail-header">
      <div>
        <div class="detail-ip">${escHtml(host.ip.startsWith("node-") ? (hostName(host) || "(no IP)") : host.ip)}</div>
        <div id="detailNameBox">${_detailNameHtml(host)}</div>
      </div>
      <span class="tag tag-${escHtml(dt)}" id="detailTypeTag" style="font-size:11px">${escHtml(dt)}</span>
      ${favStarHtml(host)}
      <div class="detail-header-right">
        <select id="analyzeModel" aria-label="AI model for Analyze" data-needs="ai" style="font-size:11px;padding:4px 7px;background:var(--surface2);border:1px solid var(--border);color:var(--text-2);border-radius:var(--radius-sm)"></select>
        <button class="btn btn-primary" style="font-size:11px;padding:5px 10px" data-needs="ai" data-click="analyzeHost" data-args="${dargs(ip)}">Analyze</button>
        <button class="btn" style="font-size:11px;padding:5px 10px" data-click="openEditHost" data-args="${dargs(ip)}">Edit</button>
        <button class="btn" style="font-size:11px;padding:5px 10px" data-click="openMergeHost" data-args="${dargs(ip)}" data-lvl="a">⇌ Merge</button>
        <select id="probeProfile" data-lvl="i" title="Scan profile for the probe" style="font-size:11px;padding:4px 6px;background:var(--surface2);border:1px solid var(--border);color:var(--text-2);border-radius:var(--radius-sm)">${_probeProfileOptions()}</select>
        <button class="btn" style="font-size:11px;padding:5px 10px" data-click="probeHost" data-args="${dargs(ip)}" data-lvl="i">⟳ Probe</button>
        <button class="btn btn-danger" style="font-size:11px;padding:5px 10px" data-click="deleteHost" data-args="${dargs(ip)}" data-more="Delete host">Delete</button>
        <div class="more-wrap"><button class="btn more-btn" style="font-size:11px;padding:5px 10px" data-click="toggleMoreMenu" title="More" aria-label="More">⋯</button><div class="col-menu"></div></div>
        <button class="btn-ghost" data-click="hideHostDetail" aria-label="Close the device panel" title="Close" style="font-size:18px;padding:2px 8px">×</button>
      </div>
    </div>

    <div class="detail-tabs">
      <button class="detail-tab active" data-tab="info" data-click="switchDetailTab" data-args='["info"]'>Info</button>
      <button class="detail-tab" data-tab="links" data-click="switchDetailTab" data-args='["links"]'>Links (${countLinks(ip)})</button>
      <button class="detail-tab" data-tab="ports" data-click="switchDetailTab" data-args='["ports"]'>Ports (${(host.ports||[]).length + (host.alias_ports||[]).length})</button>
      <button class="detail-tab" data-tab="services" data-click="switchDetailTab" data-args='["services"]'>Services (${(host.services||[]).length})</button>
      <button class="detail-tab${host.analyses?.length ? " lvl-inuse" : ""}" data-tab="analysis" data-needs="ai" data-click="switchDetailTab" data-args='["analysis"]'>Analysis</button>
      <button class="detail-tab" data-tab="ssh" data-lvl="a" data-click="detailTabSsh" data-args="${dargs(ip)}">SSH</button>
      <button class="detail-tab" data-tab="changes" data-click="detailTabChanges" data-args="${dargs(ip)}">Changes</button>
    </div>

    <div class="detail-body">
      <!-- Info tab -->
      <div class="detail-tab-panel active" id="dtab-info">
        ${dhcpWarnBox(ip)}
        ${conflictBox(host)}
        ${movedNotesHtml(host)}
        <div class="info-grid">
          <div class="info-field"><label>IP Address${termTip("ip")}</label><span class="mono">${escHtml(host.ip)}</span></div>
          <div class="info-field"><label>MAC Address${termTip("mac")}</label><span class="mono">${escHtml(host.mac||"—")}</span>${otherMacsHtml(host)}</div>
          <div class="info-field"><label>Vendor</label><span>${escHtml(host.vendor||"—")}</span></div>
          <div class="info-field"><label>Hostname</label><span id="detailNameField"${nameUnconfirmed(host) ? ' class="name-unconfirmed"' : ""}>${escHtml(host.hostname||"—")}</span>${netNameTip(host, host.hostname)}${nameNotesHtml(host)}</div>
          <div class="info-field"><label>OS / Firmware</label><span>${escHtml(host.os_guess||"—")}</span></div>
          <div class="info-field"><label>Device Type</label><span id="detailTypeField">${escHtml(deviceTypeLabel(host.device_type||"unknown"))}</span>${tipBtn(deviceTypeHint(host.device_type), "Device type")}</div>
          <div id="runsOnFields" style="display:contents">${runsOnFieldHtml(host)}</div>
          <div class="info-field"><label>First Seen</label><span class="mono">${escHtml(fmtLocalStamp(host.first_seen) || "—")}</span></div>
          <div class="info-field"><label>Last Seen</label><span class="mono">${escHtml(fmtLocalStamp(host.last_seen) || "—")}</span></div>
        </div>
        ${host.ip.startsWith("node-") ? "" : `
        <div class="host-uptime-section">
          <div style="display:flex;align-items:center;gap:8px;margin-bottom:6px">
            <span style="font-size:10px;font-weight:600;text-transform:uppercase;letter-spacing:.06em;color:var(--text-3)">Liveness</span>
            <span style="font-size:11px">${livenessDot(host.online, false)}${host.online===1?"online":host.online===0?"offline":"unknown"}</span>
          </div>
          <div class="alerts-off-line" id="alertsOffLine" ${alertsOff(host).length ? "" : "hidden"}>${alertsOffLineHtml(host)}</div>
          ${host.online === 0 && !host.no_offline_alert ? `<div class="away-line" id="awayLine">Not important to know when it's away (say, a printer you only use now and then)?
            <button type="button" class="btn" data-click="setAwayQuiet" data-args="${dargs(host.ip)}">Don't tell me when this device is away</button></div>` : ""}
          ${host.maintenance ? `<div class="alerts-off-line" role="status" data-tip-row><span aria-hidden="true">🛠</span> In planned maintenance: <strong>${escHtml(host.maintenance.title)}</strong>
            until ${escHtml(fmtLocal(host.maintenance.ends_at) || host.maintenance.ends_at)}.${tipBtn("Its offline/online alerts are held while the maintenance runs, so a planned restart doesn't wake you.", "planned maintenance")}</div>` : ""}
          <div id="hostMaintNext">${host.maintenance ? "" : maintNextFor("host", host.id)}</div>
          <button class="btn maint-plan-btn" data-lvl="i" style="font-size:11px;padding:4px 10px;margin-top:6px"
                  data-click="maintPlanFor" data-args="${dargs("host", host.id)}">🗓 Plan maintenance for this</button>
          ${typeof spNoteHtml === "function" ? spNoteHtml(`host-${host.id}`, !!host.public) : ""}
          <div id="hostUptime-${ip.replace(/\./g,'_')}"><span style="font-size:11px;color:var(--text-3)">Loading…</span></div>
        </div>`}
        ${(host.aliases||[]).length ? `
        <div class="aliases-row" id="aliases-row-${ip.replace(/\./g,'_')}">
          <span style="font-size:10px;font-weight:600;text-transform:uppercase;letter-spacing:.06em;color:var(--text-3)">Additional IPs</span>
          <div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:5px">
            ${(host.aliases||[]).map(a => `
              <span class="alias-chip" title="${escHtml(aliasSeenTitle(host, a))}">
                ${aliasDot(host, a)}<span class="mono">${escHtml(a)}</span>
                <button class="btn-ghost" style="padding:0 3px;font-size:11px;line-height:1" data-click="removeAlias" data-args="${dargs(ip, a)}" title="Remove alias" aria-label="${escHtml(`Remove the second address ${a}`)}">×</button>
              </span>`).join("")}
          </div>
        </div>` : ""}
        ${host.notes ? `<div class="notes-box">${escHtml(host.notes)}</div>` : ""}
      </div>

      <!-- Links tab -->
      <div class="detail-tab-panel" id="dtab-links">
        ${buildLinksTab(ip, host.tier)}
      </div>

      <!-- Ports tab -->
      <div class="detail-tab-panel" id="dtab-ports">
        <div class="ports-list">
          ${_portsByAddress(host, ip)}
        </div>
        <div class="add-port-form">
          <div class="field"><label>Port</label><input type="number" id="newPort" placeholder="8080" class="mono"></div>
          <div class="field"><label>Proto</label><select id="newProto" class="sel-proto"><option>tcp</option><option>udp</option></select></div>
          <div class="field"><label>Service</label><input type="text" id="newService" placeholder="http" class="inp-svc"></div>
          <div class="field"><label>Version</label><input type="text" id="newVersion" placeholder="nginx 1.24" class="inp-ver"></div>
          <button class="btn btn-primary" style="font-size:11px;align-self:flex-end" data-click="addPort" data-args="${dargs(ip)}">+ Add</button>
        </div>
      </div>

      <!-- Services tab -->
      <div class="detail-tab-panel" id="dtab-services">
        <div class="svc-list" id="dtab-svc-list-${ip.replace(/\./g,'_')}">
          ${(host.services||[]).length ? (host.services||[]).map(s => svcRowHTML(s, ip)).join("") :
            `<div style="padding:14px 10px;font-size:12px;color:var(--text-3)">No services yet.</div>`}
        </div>
        <div class="add-port-form">
          <div class="field"><label>Name</label><input type="text" id="newSvcName" placeholder="e.g. Plex"></div>
          <div class="field"><label>Port</label><input type="number" id="newSvcPort" placeholder="8080" class="mono" data-input="hostSvcPortTyped" data-args="${dargs(ip)}"></div>
          <div class="field"><label>Status</label>
            <select id="newSvcStatus">
              <option value="unknown">Unknown</option>
              <option value="running">Running</option>
              <option value="stopped">Stopped</option>
            </select>
          </div>
          <div class="field" style="flex:2"><label>URL</label><input type="text" id="newSvcUrl" placeholder="http://…" data-input="svcUrlTyped"></div>
          <button class="btn btn-primary" style="font-size:11px;align-self:flex-end" data-click="addServiceToHost" data-args="${dargs(ip)}">+ Add</button>
        </div>
      </div>

      <!-- SSH tab -->
      <div class="detail-tab-panel" id="dtab-ssh" style="padding:10px 0"></div>

      <!-- Changes tab -->
      <div class="detail-tab-panel" id="dtab-changes" style="padding:10px 0">
        <div id="hostChanges-${ip.replace(/\./g,'_')}"><span style="font-size:11px;color:var(--text-3)">Loading…</span></div>
      </div>

      <!-- Analysis tab -->
      <div class="detail-tab-panel" id="dtab-analysis">
        <div id="analysisResult">
          ${host.analyses?.length
            ? _analysisHtml(host.analyses[0], host.analyses.slice(1))
            : `<div style="padding:16px 0;font-size:12px;color:var(--text-3)">No analysis yet. Click Analyze to ask the AI.</div>`
          }
        </div>
      </div>
    </div>
  `;

  fillModelSelect(document.getElementById("analyzeModel"));

  panel.dataset.ip = ip;
  // S-32: a named region; opened from a focused button/row anywhere, the keyboard moves in, and
  // goes back there when it closes (the Hosts table's own Enter path keeps its row handling)
  panel.setAttribute("role", "region");
  panel.setAttribute("aria-label", `Device ${hostName(host) ? `${hostName(host)} (${host.ip})` : host.ip}`);
  const opener = document.activeElement;
  const fromOutside = opener && opener !== document.body && !panel.contains(opener);
  if (fromOutside && !panel.classList.contains("open") && typeof _hostOpenedFromRow !== "undefined" && !_hostOpenedFromRow) {
    panel._back = opener;
    requestAnimationFrame(() => { if (panel.classList.contains("open") && !panel.contains(document.activeElement)) _focusIntoPanel(); });
  }
  panel.classList.add("open");
  markCurrentTabs();
  initSheetDrag();
  makeDesktopResizable(panel, "host");
  if (!host.ip.startsWith("node-")) loadHostUptime(ip);
  if (host.public && typeof spFillItemNote === "function") spFillItemNote(`host-${host.id}`);
  if (!host.ip.startsWith("node-")) api("GET", `/api/hosts/${ip}/ssh-access`).then(a => markSshTabInUse(ip, a.length > 0)).catch(() => {});
  // Open on the tab last picked (until the page reloads), so switching hosts
  // keeps you on e.g. Analysis. SSH and Changes load their content on demand.
  if (isLevelHidden(document.querySelector(`.detail-tab[data-tab="${activeDetailTab}"]`))) activeDetailTab = "info";   // hidden at this level
  if (activeDetailTab !== "info" && document.getElementById(`dtab-${activeDetailTab}`)) {
    if (activeDetailTab === "ssh") loadHostSshSection(ip);
    if (activeDetailTab === "changes") loadHostChanges(ip);
    switchDetailTab(activeDetailTab);
  }
}

async function loadHostUptime(ip) {
  const el = document.getElementById(`hostUptime-${ip.replace(/\./g, "_")}`);
  if (!el) return;
  try {
    const d = await api("GET", `/api/hosts/${ip}/uptime`);
    const stat = (label, u) =>
      !u ? `<div class="uptime-stat"><span class="val" style="color:var(--text-3)">—</span><span class="lbl">${escHtml(label)}</span></div>`
         : `<div class="uptime-stat"><span class="val ${_uptimeClass(u.pct)}">${u.pct.toFixed(2)}%</span><span class="lbl">${escHtml(label)}</span></div>`;
    const rows = `<div class="uptime-row">${stat("24 h", d.uptime["24h"])}${stat("7 days", d.uptime["7d"])}${stat("30 days", d.uptime["30d"])}</div>`;
    const outages = outageListHtml("host", d.host_id, d.outages);
    el.innerHTML = rows + outages + `<div class="uptime-reset" data-lvl="i"><button class="btn-ghost" data-click="resetHostUptime" data-args="${dargs(ip)}">↺ Reset uptime</button></div>`;
    maybeAutoExplain("host", el, ip);
  } catch {
    el.innerHTML = `<span style="font-size:11px;color:var(--text-3)">No uptime data yet.</span>`;
    maybeAutoExplain("host", null);
  }
}

// Ports tab (F-24): a host with a second address shows each address's ports
// under its own heading; the second address's come from scans only.
function _portsByAddress(host, ip) {
  const main = host.ports || [], second = host.alias_ports || [];
  const row = (p, removable) => `
    <div class="port-row">
      <span class="port-num">${escHtml(p.port)}/${escHtml(p.protocol)}</span>
      <span class="port-svc">${escHtml(p.service||"unknown")}</span>
      <span class="port-ver">${escHtml(p.version||"")}</span>
      ${p.manual ? '<span class="port-manual-tag">manual</span>' : p.state && p.state !== "open" ? `<span class="port-manual-tag">${escHtml(p.state)}</span>` : '<span></span>'}
      ${removable ? `<button class="btn-ghost btn-danger" data-click="deletePort" data-args="${dargs(p.id, ip)}" aria-label="${escHtml(`Delete port ${p.port}`)}" title="Delete" style="font-size:12px;padding:2px 6px">✕</button>` : "<span></span>"}
    </div>`;
  const none = `<div style="padding:16px 10px;font-size:12px;color:var(--text-3)">No ports detected.</div>`;
  if (!second.length && !(host.aliases || []).length) return main.length ? main.map(p => row(p, true)).join("") : none;
  const head = (label, addr) => `<div class="ports-addr-head">${label} <span class="mono">${escHtml(addr)}</span></div>`;
  const byAddr = {};
  second.forEach(p => (byAddr[p.addr] = byAddr[p.addr] || []).push(p));
  return head("Main address", ip) + (main.length ? main.map(p => row(p, true)).join("") : none) +
    (host.aliases || []).map(a => head("Second address", a) +
      ((byAddr[a] || []).length ? byAddr[a].map(p => row(p, false)).join("")
        : `<div style="padding:10px;font-size:12px;color:var(--text-3)">No ports detected yet — it's scanned on its own from now on.</div>`)).join("");
}

function switchDetailTab(name) {
  activeDetailTab = name;
  document.querySelectorAll(".detail-tab").forEach(t =>
    t.classList.toggle("active", t.dataset.tab === name)
  );
  document.querySelectorAll(".detail-tab-panel").forEach(p =>
    p.classList.toggle("active", p.id === `dtab-${name}`)
  );
  markCurrentTabs();
}

// The SSH tab is Advanced, but shows (tagged) on a device with SSH access set up
// S-36: which alerts are off for this device, with one named button per switch to turn
// it back on (one click: turning alerts on only lowers risk)
const _ALERT_SWITCHES = [["no_offline_alert", "offline/online"], ["no_mac_alert", "MAC-change"]];
function alertsOffLineHtml(h) {
  const l = alertsOff(h);
  if (!l.length) return "";
  return `<span aria-hidden="true">🔕</span> Alerts off: ${l.join(", ")}.${h.no_offline_alert ? ` <span class="alerts-off-warn">Boltarr won't tell you when it's away: no phone alerts, and it isn't listed on Home.</span>` : ""}
    <span class="alerts-off-btns">${_ALERT_SWITCHES.filter(([k]) => h[k]).map(([k, label]) =>
      `<button type="button" class="btn" data-click="turnAlertBackOn" data-args="${dargs(h.ip, k)}">Turn ${label} alerts back on</button>`).join("")}</span>`;
}
// S-01: "This device doesn't matter to me" — the same switch as "no offline alerts", one meaning:
// "I don't need to know when this one is away" (no phone alerts, not listed on Home). Stays until you undo it.
// ── S-45: ☆ Favourite → a tile on Home. The label stays "Favourite"; aria-pressed says on/off ──
function favStarHtml(host) {
  const on = !!host.favourite;
  return `<button type="button" class="fav-star" id="favStar" aria-pressed="${on}" data-click="toggleFavourite" data-args="${dargs(host.ip)}"
    title="${on ? "On Home as a favourite. Tap to remove it" : "Show this device on Home"}"><span aria-hidden="true">${on ? "★" : "☆"}</span> Favourite</button>`;
}
async function toggleFavourite(ip) {
  const b = document.getElementById("favStar"), on = b?.getAttribute("aria-pressed") !== "true";
  try { await api("PUT", `/api/hosts/${encodeURIComponent(ip)}`, { favourite: on }); }
  catch (e) { return tell("Couldn't change it", e.message); }
  const h = allHosts.find(x => x.ip === ip);
  if (h) h.favourite = on ? 1 : 0;
  if (b && document.getElementById("hostDetail")?.dataset.ip === ip) {
    b.setAttribute("aria-pressed", String(on)); b.querySelector("span").textContent = on ? "★" : "☆";
    b.title = on ? "On Home as a favourite. Tap to remove it" : "Show this device on Home";
  }
  const name = (h && hostName(h)) || ip;
  showToast(on ? `${name} added to your favourites on Home` : `${name} removed from your favourites`, 6000);
  window.loadHome?.(true);
}

async function setAwayQuiet(ip) {
  try { await api("PUT", `/api/hosts/${encodeURIComponent(ip)}`, { no_offline_alert: true }); }
  catch (e) { return tell("Couldn't change it", e.message); }
  const h = allHosts.find(x => x.ip === ip);
  if (h) h.no_offline_alert = 1;
  document.getElementById("awayLine")?.remove();
  const line = document.getElementById("alertsOffLine");
  if (line && h) { line.innerHTML = alertsOffLineHtml(h); line.hidden = false; }
  showToast(`Boltarr won't tell you when ${(h && hostName(h)) || ip} is away`, 8000,
    { label: "Undo", run: () => turnAlertBackOn(ip, "no_offline_alert") });
  renderHostsTable();
  window.loadHome?.(true);
}

async function turnAlertBackOn(ip, field) {
  try { await api("PUT", `/api/hosts/${encodeURIComponent(ip)}`, { [field]: false }); }
  catch (e) { return tell("Couldn't turn the alerts back on", e.message); }
  const h = allHosts.find(x => x.ip === ip);
  if (h) h[field] = 0;
  const line = document.getElementById("alertsOffLine");
  if (line && h) {
    line.innerHTML = alertsOffLineHtml(h);
    line.hidden = !alertsOff(h).length;
    if (!alertsOff(h).length) document.getElementById("sheetAlertsOff")?.remove();   // the phone bar's 🔕 too
    (line.querySelector("button") || document.querySelector("#hostDetail .detail-tab.active") || document.getElementById("hostDetail"))?.focus?.();
  }
  const label = (_ALERT_SWITCHES.find(([k]) => k === field) || [])[1] || "";
  showToast(`${label.charAt(0).toUpperCase() + label.slice(1)} alerts are on again for ${(h && hostName(h)) || ip}`);
  renderHostsTable();
  window.loadHome?.(true);
}

function markSshTabInUse(ip, on) {
  const t = document.querySelector('.detail-tab[data-tab="ssh"]');
  if (!t || document.getElementById("hostDetail")?.dataset.ip !== ip) return;
  t.classList.toggle("lvl-inuse", on);
  t.querySelector(".lvl-tag")?.remove();
  if (on) t.appendChild(levelTag("a"));
  if (!on && t.classList.contains("active") && isLevelHidden(t)) t.classList.add("lvl-visit");   // removed the last one while on it: stay
}

// S-44: the machine's address under "Runs on" shows at Advanced only — redraw when the level changes
onLevelChange(() => {
  const box = document.getElementById("runsOnFields");
  if (box && _runsOnHost && document.getElementById("hostDetail")?.dataset.ip === _runsOnHost.ip) box.innerHTML = runsOnFieldHtml(_runsOnHost);
});

// On the SSH tab when the level hides it: back to Info
onLevelChange(() => {
  const t = document.querySelector(".detail-tab.active");
  if (t && isLevelHidden(t)) switchDetailTab("info");
});

function hideHostDetail() {
  const panel = document.getElementById("hostDetail");
  const wasIn = panel.contains(document.activeElement);
  panel.classList.remove("open", "sheet-half", "sheet-full");
  if (!document.getElementById("panel-services")?.classList.contains("active")) stopMonitorPolling();
  window.hostsAfterDetailClose?.();          // keyboard users go back to the row they opened it from
  const back = panel._back; panel._back = null;   // S-32: or to wherever else they opened it from
  if (back && back.isConnected && wasIn && (document.activeElement === document.body || panel.contains(document.activeElement))) back.focus();
}

// ── Bottom sheet (mobile host detail) ─────────────────────────────────────────

function setSheetState(state) {
  const panel = document.getElementById("hostDetail");
  const hint  = document.getElementById("sheetHint");
  panel.classList.remove("sheet-half", "sheet-full");
  if (state === "half") panel.classList.add("sheet-half");
  else if (state === "full") panel.classList.add("sheet-full");
  if (hint) {                                  // S-32: a real button, so the keyboard and screen readers can expand it too
    hint.textContent = state === "peek" ? "tap to expand" : state === "half" ? "more" : "less";
    hint.setAttribute("aria-expanded", String(state !== "peek"));
    hint.setAttribute("aria-label", state === "full" ? "Show less of the device panel" : "Show more of the device panel");
  }
}

function cycleSheetState() {
  const panel = document.getElementById("hostDetail");
  if (panel.classList.contains("sheet-full"))      setSheetState("peek");
  else if (panel.classList.contains("sheet-half")) setSheetState("full");
  else                                              setSheetState("half");
}

// ── Desktop: drag the top grip to resize a detail panel (remembered) ──────────
let _panelResize = null;
function makeDesktopResizable(panel, key, cssVar) {
  if (!panel || window.innerWidth <= 799) return;   // mobile has its own sheet drag
  const saved = localStorage.getItem("boltarr-panel-h-" + key);
  if (saved) panel.style.height = saved;
  const grip = panel.querySelector(".panel-resize-grip");
  if (!grip) return;
  grip.onmousedown = e => {
    e.preventDefault();
    _panelResize = { panel, key, startY: e.clientY, startH: panel.getBoundingClientRect().height };
    document.body.style.userSelect = "none";
  };
}
document.addEventListener("mousemove", e => {
  if (!_panelResize) return;
  const { panel, startY, startH } = _panelResize;
  const h = Math.max(220, Math.min(startH + (startY - e.clientY), window.innerHeight * 0.92));
  panel.style.height = h + "px";   // dragging up grows the panel
});
document.addEventListener("mouseup", () => {
  if (!_panelResize) return;
  localStorage.setItem("boltarr-panel-h-" + _panelResize.key, _panelResize.panel.style.height);
  _panelResize = null;
  document.body.style.userSelect = "";
});

function initSheetDrag() {
  if (window.innerWidth > 799) return;
  const panel  = document.getElementById("hostDetail");
  const handle = document.getElementById("sheetHandle");
  if (!handle) return;

  let startY = 0, startTY = 0, moved = false, dragging = false;

  function getTY() {
    const t = getComputedStyle(panel).transform;
    if (!t || t === "none") return 0;
    const m = t.match(/matrix\([^)]+\)/);
    if (m) return parseFloat(t.split(",")[5]) || 0;
    return 0;
  }

  function onDragStart(clientY) {
    startY  = clientY;
    startTY = getTY();
    moved   = false;
    dragging = true;
    panel.style.transition = "none";
  }

  function onDragMove(clientY) {
    if (!dragging) return;
    const dy = clientY - startY;
    if (Math.abs(dy) > 4) moved = true;
    const h = panel.offsetHeight;           // the panel's real height (CSS keeps it under the top bar)
    const clamped = Math.max(0, Math.min(startTY + dy, h - 48));
    panel.style.transform = `translateY(${clamped}px)`;
  }

  function onDragEnd() {
    if (!dragging) return;
    dragging = false;
    if (!moved) {
      panel.style.transition = "";
      panel.style.transform  = "";
      cycleSheetState();
      return;
    }
    const current = getTY();
    const h = panel.offsetHeight;           // the panel's real height (CSS keeps it under the top bar)
    const snaps = [
      { y: 0,      state: "full" },
      { y: h / 2,  state: "half" },
      { y: h - 48, state: "peek" },
    ];
    const nearest = snaps.reduce((a, b) =>
      Math.abs(a.y - current) < Math.abs(b.y - current) ? a : b
    );
    panel.style.transition = "transform 0.35s cubic-bezier(0.32,0.72,0,1)";
    panel.style.transform  = `translateY(${nearest.y}px)`;
    setTimeout(() => {
      panel.style.transition = "";
      panel.style.transform  = "";
      setSheetState(nearest.state);
    }, 360);
  }

  // Touch
  // A tap on a button in the handle (the ×) is that button's, not "tap to expand".
  handle.addEventListener("touchstart", e => { if (!e.target.closest("button")) onDragStart(e.touches[0].clientY); }, { passive: true });
  handle.addEventListener("touchmove",  e => onDragMove(e.touches[0].clientY),  { passive: true });
  handle.addEventListener("touchend",   onDragEnd);

  // Mouse
  handle.addEventListener("mousedown", e => { if (e.target.closest("button")) return; e.preventDefault(); onDragStart(e.clientY); });
  document.addEventListener("mousemove", e => onDragMove(e.clientY));
  document.addEventListener("mouseup",   onDragEnd);
}

// ── Add host ──────────────────────────────────────────────────────────────────

function openAddHost() {
  ["addHostIp","addHostHostname","addHostMac","addHostVendor","addHostOs","addHostNotes"]
    .forEach(id => { const el = document.getElementById(id); if (el) el.value = ""; });
  const sel = document.getElementById("addHostDeviceType");
  if (sel) {
    sel.innerHTML = deviceTypeOptions("unknown");
  }
  document.getElementById("addHostModal").classList.add("open");
}
function closeAddHost() {
  document.getElementById("addHostModal").classList.remove("open");
}
async function saveAddHost() {
  const payload = {
    ip:          document.getElementById("addHostIp").value.trim() || null,
    hostname:    document.getElementById("addHostHostname").value.trim() || null,
    mac:         document.getElementById("addHostMac").value.trim() || null,
    vendor:      document.getElementById("addHostVendor").value.trim() || null,
    os_guess:    document.getElementById("addHostOs").value.trim() || null,
    device_type: document.getElementById("addHostDeviceType").value,
    notes:       document.getElementById("addHostNotes").value.trim() || null,
  };
  if (!payload.ip && !payload.hostname) return formMsg("addHostIp", "Enter an IP address or a hostname (or both).");
  try {
    await api("POST", "/api/hosts", payload);
    closeAddHost();
    await refreshAfterSave(async () => { await loadHosts(); renderHostsTable(); await loadGraph(); });
  } catch (e) { tell("Couldn't add the device", e.message); }
}

// ── Edit host ─────────────────────────────────────────────────────────────────


async function openEditHost(ip) {
  const host = await api("GET", `/api/hosts/${ip}`);
  document.getElementById("editIp").value         = ip;   // original IP (the key)
  const ipNew = document.getElementById("editIpNew");
  const synthetic = ip.startsWith("node-");
  ipNew.value = synthetic ? "" : ip;
  ipNew.disabled = synthetic;                             // placeholder nodes have no real IP
  ipNew.placeholder = synthetic ? "(placeholder node)" : "192.168.1.50";
  document.getElementById("editHostname").value   = host.hostname || "";
  document.getElementById("editMac").value        = host.mac || "";
  document.getElementById("editVendor").value     = host.vendor || "";
  document.getElementById("editOs").value         = host.os_guess || "";
  // F-20: name / vendor / OS are only sent when changed — sending one makes it
  // "yours" (scans stop changing it), so an untouched field must stay the network's
  for (const id of ["editHostname", "editVendor", "editOs"]) {
    const el = document.getElementById(id);
    el.dataset.orig = el.value;
  }
  document.getElementById("editHostname").placeholder = host.net_hostname
    ? `empty = the network's name (${host.net_hostname})` : "e.g. main-router";
  const why = "What the device calls itself on the network. A name you type here is shown instead, with an ⓘ after it "
            + "that gives this one. Leave the box empty to use the network's name.";
  document.getElementById("editNetName").innerHTML = host.net_hostname
    ? `Network name: <b>${escHtml(host.net_hostname)}</b>${tipBtn(why, "Network name")}`
    : "The network hasn't reported a name for this device.";
  document.getElementById("editNotes").value      = host.notes || "";
  document.getElementById("editTierL1").checked   = host.tier === 1;
  document.getElementById("editPortCount").value  = host.port_count || 1;
  document.getElementById("editHasWifi").checked  = !!host.has_wifi;
  document.getElementById("editIsDns").checked    = !!host.is_dns;
  document.getElementById("editIsDhcp").checked   = !!host.is_dhcp;
  document.getElementById("editDhcpPool").value   = host.dhcp_pool || "";
  document.getElementById("editStaticOverride").value = host.static_override || "";
  document.getElementById("editNoMacAlert").checked   = !!host.no_mac_alert;
  document.getElementById("editNoOfflineAlert").checked = !!host.no_offline_alert;
  document.getElementById("editNoDhcpWarn").checked = !!host.no_dhcp_warn;
  document.getElementById("editPublic").checked = !!host.public;
  needsInUse(document.getElementById("editPublic"), host.public);
  document.getElementById("editPublicName").value = host.public_name || "";
  onEditPublicToggle();
  document.getElementById("editDhcpPoolRow").style.display = host.is_dhcp ? "" : "none";
  const sel = document.getElementById("editDeviceType");
  sel.innerHTML = deviceTypeOptions(host.device_type);
  const hint = document.getElementById("editTypeHint");
  if (hint) hint.textContent = deviceTypeHint(host.device_type);
  levelFoldForm(document.querySelector("#editModal .modal"));   // rare fields fold below Advanced
  document.getElementById("editModal").classList.add("open");
}
function closeEditHost() {
  document.getElementById("editModal").classList.remove("open");
}

function onEditPublicToggle() {
  document.getElementById("editPublicNameRow").style.display =
    document.getElementById("editPublic").checked ? "" : "none";
}
// ── S-44: which machine a container or VM runs on ─────────────────────────────
// One stored thing (a Virtual link marked "runs on"); shown here next to Device type. The host's name
// opens its panel; its address shows at Advanced only (same rule as Home).
function _daysOff(h) { const d = _toDate(h.last_seen); return d ? Math.floor((Date.now() - d.getTime()) / 86400000) : null; }
let _runsOnHost = null;                   // the open panel's device, to redraw these fields on a level change
function runsOnFieldHtml(host) {
  _runsOnHost = host;
  const adv = viewLevel() === "advanced", out = [];
  if (host.can_run_on) {
    const r = host.runs_on, typeWord = (host.device_type === "vm" ? "VM" : "container");
    out.push(`<div class="info-field runs-on-field"><label>Runs on${tipBtn("A container is an app running inside another machine, like Plex on your NAS; a VM is a whole computer running inside another one. Containers that share their machine's own address show as its ports and services instead.", "Runs on")}</label>${r
      ? `<span>${livenessDot(r.online, false)}<button type="button" class="link-btn" data-click="showHostDetail" data-args="${dargs(r.ip)}">${escHtml(r.name)} →</button>
          <button type="button" class="link-btn run-change" data-click="openRunsOn" data-args="${dargs(host.ip)}">Change</button></span>
         ${adv ? `<span class="mono run-ip">${escHtml(r.ip)}</span>` : ""}
         ${r.online === 0 && host.online === 0 ? `<span class="type-hint note">${escHtml(r.name)} is offline, so this ${typeWord} is too.</span>` : ""}`
      : `<span>? <button type="button" class="link-btn" data-click="openRunsOn" data-args="${dargs(host.ip)}">Which machine is this on?</button></span>`}
      ${host.online === 0 && (_daysOff(host) ?? 0) >= 7 ? `<span class="type-hint note">Offline ${_daysOff(host)} days. Gone for good?
        <button type="button" class="link-btn run-forget" data-click="deleteHost" data-args="${dargs(host.ip)}">Forget it</button></span>` : ""}</div>`);
  }
  const kids = host.runs_here || [];
  const canHost = (host.device_type || "unknown") !== "container" && !host.ip.startsWith("node-");
  const addBtn = canHost ? `<button type="button" class="link-btn run-change" data-click="openRunsHere" data-args="${dargs(host.ip)}">Add what runs here…</button>` : "";
  if (!kids.length && canHost && ["server", "nas", "vm"].includes(host.device_type)) {
    out.push(`<div class="info-field runs-on-field"><label>Running on this machine</label><span>Nothing yet ${addBtn}</span></div>`);
  }
  if (kids.length) {
    const c = kids.filter(k => k.device_type !== "vm").length, v = kids.length - c, off = kids.filter(k => k.online === 0).length;
    const words = [c ? `${c} container${c === 1 ? "" : "s"}` : "", v ? `${v} VM${v === 1 ? "" : "s"}` : ""].filter(Boolean).join(", ");
    out.push(`<div class="info-field runs-on-field"><label>Running on this machine</label>
      <span><button type="button" class="link-btn" data-click="toggleRunsHere" aria-expanded="false">${words} →</button>${addBtn}</span>
      ${off ? `<span class="type-hint note">${off} of them ${off === 1 ? "is" : "are"} offline.</span>` : ""}
      <div class="runs-here-list" id="runsHereList" hidden>${kids.map(k => `<div class="runs-here-row">
        <span>${livenessDot(k.online, false)}<button type="button" class="link-btn" data-click="showHostDetail" data-args="${dargs(k.ip)}">${escHtml(k.name)}</button>
        ${adv ? `<span class="mono run-ip">${escHtml(k.ip)}</span>` : ""}</span>
        ${k.online === 0 ? `<button type="button" class="link-btn run-forget" data-click="deleteHost" data-args="${dargs(k.ip)}">Forget</button>` : ""}</div>`).join("")}</div></div>`);
  }
  return out.join("");
}
function toggleRunsHere() {
  const l = document.getElementById("runsHereList"); if (!l) return;
  l.hidden = !l.hidden; this.setAttribute?.("aria-expanded", String(!l.hidden));
}

// "Which machine is this on?" — ONE list, never a guess, nothing pre-picked (S-44 debate, owner chose E).
// Relevant machines come first with a plain fact ("Plex here checks this address", "runs 6 in this network").
let _runsOnFor = null, _runsOnChoices = [];
async function openRunsOn(ip) {
  _runsOnFor = ip;
  let d;
  try { d = await api("GET", `/api/runs-on/choices?child=${encodeURIComponent(ip)}`); } catch (e) { return tell("Couldn't load the machines", e.message); }
  _runsOnChoices = d.choices || [];
  const h = (allHosts.find(x => x.ip === ip) || {});
  document.getElementById("runsOnTitle").textContent = `Which machine is ${hostName(h) || ip} on?`;
  document.getElementById("runsOnSearch").value = "";
  _renderRunsOnList("");
  dialogOpen(document.getElementById("runsOnModal"), document.getElementById("runsOnSearch"));
}
function _renderRunsOnList(q) {
  q = (q || "").toLowerCase();
  const rows = _runsOnChoices.filter(c => !q || c.name.toLowerCase().includes(q) || c.ip.includes(q)).slice(0, 60);
  document.getElementById("runsOnList").innerHTML = rows.map(c => `<button type="button" class="runs-on-choice" data-click="runsOnPick" data-args="${dargs(c.ip)}">
      ${livenessDot(c.online, false)}<span class="run-name">${escHtml(c.name)}${c.note ? `<span class="run-note">${escHtml(c.note)}</span>` : ""}</span>
      <span class="mono run-ip">${escHtml(c.ip)}</span><span class="run-type">${escHtml(deviceTypeLabel(c.device_type))}</span></button>`).join("") || `<p class="note" style="margin:6px 2px">No machine matches.</p>`;
}
function runsOnSearchTyped() { _renderRunsOnList(this.value); }
async function runsOnPick(hostIp) {
  const child = _runsOnFor;
  let before = null;                       // what was there, so Undo puts exactly that back
  try { before = (await api("GET", `/api/hosts/${child}`)).runs_on?.ip || null; } catch (_) {}
  try { await api("PUT", "/api/runs-on", { child, host: hostIp }); }
  catch (e) { return tell("Couldn't set it", e.message); }
  closeRunsOn();
  const name = hostName(allHosts.find(x => x.ip === hostIp)) || hostIp;
  showToast(`Runs on ${name} — shown on the map too`, 20000, [{ label: "Undo", run: async () => {
    try {
      if (before) await api("PUT", "/api/runs-on", { child, host: before });
      else await api("DELETE", `/api/runs-on/${encodeURIComponent(child)}`);
    } catch (e) { return tell("Couldn't undo it", e.message); }
    showHostDetail(child);
    if (document.getElementById("panel-topology")?.classList.contains("active")) loadGraph();
    window.loadHome?.(true);
  } }, { label: `Set more on ${name}…`, run: () => openRunsHere(hostIp) }]);   // S-44: setting many, for the machine just chosen
  showHostDetail(child);
  if (document.getElementById("panel-topology")?.classList.contains("active")) loadGraph();
  window.loadHome?.(true);
}
function closeRunsOn() { dialogClose(document.getElementById("runsOnModal")); }

// "Add what runs here…": tick many containers/VMs at once (S-44, instead of one panel each)
let _runsHereFor = null;
async function openRunsHere(hostIp) {
  _runsHereFor = hostIp;
  let map = {};
  try { map = await api("GET", "/api/runs-on/map"); } catch (e) { return tell("Couldn't load", e.message); }
  const name = ip => hostName(allHosts.find(x => x.ip === ip)) || ip;
  const rows = allHosts.filter(h => ["container", "vm"].includes(h.device_type) && h.ip !== hostIp)
    .sort((a, b) => (map[a.ip] ? 1 : 0) - (map[b.ip] ? 1 : 0) || name(a.ip).localeCompare(name(b.ip)));
  document.getElementById("runsHereTitle").textContent = `What runs on ${name(hostIp)}?`;
  document.getElementById("runsHereRows").innerHTML = rows.length ? rows.map(h => `<label class="runs-here-pick">
      <input type="checkbox" value="${escHtml(h.ip)}" ${map[h.ip] === hostIp ? "checked disabled" : ""}>
      ${livenessDot(h.online, false)}<span>${escHtml(name(h.ip))}</span><span class="mono run-ip">${escHtml(h.ip)}</span>
      <span class="run-type">${map[h.ip] === hostIp ? "already here" : map[h.ip] ? "now on " + escHtml(name(map[h.ip])) : h.device_type === "vm" ? "VM" : "container"}</span></label>`).join("")
    : `<p class="note">No devices have the type Container or VM yet. Give them that type in their Edit window first.</p>`;
  document.getElementById("runsHereSearch").value = "";
  dialogOpen(document.getElementById("runsHereModal"), document.getElementById("runsHereSearch"));
}
// Search hides rows that don't match; ticks on hidden rows are kept (they're still saved)
function runsHereSearchTyped() {
  const q = this.value.trim().toLowerCase();
  document.querySelectorAll("#runsHereRows label").forEach(l => { l.hidden = !!q && !l.textContent.toLowerCase().includes(q); });
}
async function saveRunsHere() {
  const ips = [...document.querySelectorAll("#runsHereRows input:checked:not([disabled])")].map(i => i.value);
  if (!ips.length) return closeRunsHere();
  let r;
  try { r = await api("POST", "/api/runs-on/bulk", { children: ips, host: _runsHereFor }); } catch (e) { return tell("Couldn't save", e.message); }
  closeRunsHere();
  const n = r.done.length;
  showToast(`${n} set to run on ${hostName(allHosts.find(x => x.ip === _runsHereFor)) || _runsHereFor}` + (r.skipped.length ? ` · ${r.skipped.length} skipped` : ""), 6000);
  if (r.skipped.length) tell("Some weren't set", r.skipped.map(x => `${x.ip}: ${x.why}`).join("\n"));
  showHostDetail(_runsHereFor);
  if (document.getElementById("panel-topology")?.classList.contains("active")) loadGraph();
  window.loadHome?.(true);
}
function closeRunsHere() { dialogClose(document.getElementById("runsHereModal")); }

// A device was deleted (here or elsewhere): every screen that lists devices is redrawn
async function _afterDeviceGone() {
  await loadHosts(); renderHostsTable();
  window.loadHome?.(true);
  if (document.getElementById("panel-topology")?.classList.contains("active")) await loadGraph();
}

async function deleteHost(ip) {
  const label = ip.startsWith("node-") ? "this device" : ip;
  // S-58: Boltarr forgets which keys were on it, but they stay on the machine
  const keys = [...((await sshKeysOn([ip]))[ip] || [])];
  const text = keys.length ? `It had the SSH key${keys.length > 1 ? "s" : ""} ${_sshAnd(keys)}. Deleting it here forgets that, but the keys stay on the machine.` : undefined;
  if (!await askConfirm(`Delete ${label} and all its connections?`, { text, button: "Delete", danger: true })) return;
  try {
    await api("DELETE", `/api/hosts/${ip}`);
    hideHostDetail();
    await refreshAfterSave(_afterDeviceGone);
  } catch (e) { tell("Couldn't delete the device", e.message); }
}

function openMergeHost(ip) {
  const others = allHosts.filter(h => h.ip !== ip);
  if (!others.length) return tell("Nothing to merge with", "There are no other devices yet.");
  const sel = document.getElementById("mergeTargetIp");
  sel.innerHTML = others.map(h =>
    `<option value="${escHtml(h.ip)}">${h.ip.startsWith("node-") ? "" : escHtml(h.ip) + " — "}${escHtml(hostName(h) || h.device_type || "unknown")}</option>`
  ).join("");
  document.getElementById("mergePrimaryIp").value = ip;
  const primaryLabel = document.getElementById("mergePrimaryLabel");
  const me = allHosts.find(h => h.ip === ip);
  primaryLabel.textContent = (hostName(me) || ip) + (hostName(me) ? ` (${ip})` : "");
  document.getElementById("mergeModal").classList.add("open");
}

function closeMergeHost() {
  document.getElementById("mergeModal").classList.remove("open");
}

async function saveMergeHost() {
  const ip      = document.getElementById("mergePrimaryIp").value;
  const mergeIp = document.getElementById("mergeTargetIp").value;
  if (!await askConfirm(`Merge ${mergeIp} into ${ip}?`, { text: `The host at ${mergeIp} will be deleted. Its connections, ports, and services will transfer to ${ip}.`, button: "Merge", danger: true })) return;
  try {
    const host = await api("POST", `/api/hosts/${ip}/merge`, { merge_ip: mergeIp });
    closeMergeHost();
    await refreshAfterSave(async () => {
      await loadHosts(); renderHostsTable(); await loadGraph();
      await showHostDetail(ip);
    });
  } catch (e) { tell("Couldn't merge the devices", e.message); }
}

async function removeAlias(ip, aliasIp) {
  if (!await askConfirm(`Remove alias ${aliasIp} from ${ip}?`, { text: `Future scans of ${aliasIp} will create a new host record.`, button: "Remove", danger: true })) return;
  try {
    await api("DELETE", `/api/hosts/${ip}/aliases/${aliasIp}`);
    await refreshAfterSave(async () => { await loadHosts(); renderHostsTable(); await showHostDetail(ip); });
  } catch (e) { tell("Couldn't remove the second address", e.message); }
}
async function saveHostEdit() {
  const originalIp = document.getElementById("editIp").value;
  const ipField    = document.getElementById("editIpNew");
  const newIp      = ipField.disabled ? originalIp : ipField.value.trim();
  // If the IP was changed, rename first (cascades everywhere); abort save on failure.
  if (newIp && newIp !== originalIp) {
    try {
      await api("POST", `/api/hosts/${encodeURIComponent(originalIp)}/rename`, { new_ip: newIp });
    } catch (e) {
      tell("Couldn't change the IP", e.message);
      return;
    }
  }
  const ip = (newIp && newIp !== originalIp) ? newIp : originalIp;
  const payload = {
    mac:         document.getElementById("editMac").value.trim() || null,
    device_type: document.getElementById("editDeviceType").value,
    notes:       document.getElementById("editNotes").value.trim() || null,
    set_tier:    true,
    tier:        document.getElementById("editTierL1").checked ? 1 : null,
    port_count:  parseInt(document.getElementById("editPortCount").value) || 1,
    has_wifi:    document.getElementById("editHasWifi").checked,
    is_dns:      document.getElementById("editIsDns").checked,
    is_dhcp:     document.getElementById("editIsDhcp").checked,
    set_dhcp:    true,
    dhcp_pool:   document.getElementById("editDhcpPool").value.trim() || null,
    set_static_override: true,
    static_override:     document.getElementById("editStaticOverride").value || null,
    no_mac_alert:        document.getElementById("editNoMacAlert").checked,
    no_offline_alert:    document.getElementById("editNoOfflineAlert").checked,
    no_dhcp_warn:        document.getElementById("editNoDhcpWarn").checked,
    set_public:          true,
    public:              document.getElementById("editPublic").checked,
    public_name:         document.getElementById("editPublicName").value.trim() || null,
  };
  for (const [id, key] of [["editHostname", "hostname"], ["editVendor", "vendor"], ["editOs", "os_guess"]]) {
    const el = document.getElementById(id), v = el.value.trim();
    if (v !== (el.dataset.orig || "").trim()) payload[key] = v || null;     // F-20: only what you changed
  }
  try {
    await api("PUT", `/api/hosts/${ip}`, payload);
    closeEditHost();
    await refreshAfterSave(async () => {
      await loadHosts(); renderHostsTable(); await loadGraph();
      await showHostDetail(ip);
    });
  } catch (e) { tell("Couldn't save the device", e.message); }
}

// ── Ports ─────────────────────────────────────────────────────────────────────

async function addPort(ip) {
  const port    = parseInt(document.getElementById("newPort").value);
  const proto   = document.getElementById("newProto").value;
  const service = document.getElementById("newService").value.trim() || null;
  const version = document.getElementById("newVersion").value.trim() || null;
  if (!port || port < 1 || port > 65535) return formMsg("newPort", "Enter a port number from 1 to 65535.");
  try {
    await api("POST", `/api/hosts/${ip}/ports`, { port, protocol: proto, service, version });
    await refreshAfterSave(async () => {
      await loadHosts(); renderHostsTable();
      await showHostDetail(ip);
      switchDetailTab("ports");
    });
  } catch (e) { tell("Couldn't add the port", e.message); }
}

async function deletePort(portId, ip) {
  if (!await askConfirm("Delete this port?", { button: "Delete", danger: true })) return;
  await api("DELETE", `/api/ports/${portId}`);
  await loadHosts(); renderHostsTable();
  await showHostDetail(ip);
  switchDetailTab("ports");
}

// ── LLM analysis ─────────────────────────────────────────────────────────────

// One analysis (host or network) plus its earlier saved runs
function _analysisHtml(a, earlier) {
  return `<div class="analysis-meta">${escHtml(aiMeta(a))}</div>
    <div class="analysis-box md">${renderMarkdown(a.analysis)}</div>
    ${aiEarlierHtml(earlier, x => `<div class="analysis-box md">${renderMarkdown(x.analysis)}</div>`)}`;
}

function _detailNameHtml(host) {
  if (host.ip.startsWith("node-")) return "";
  if (!hostName(host)) return "";
  // F-49: a network name the router no longer confirms — italic + "not confirmed" (the title is already grey)
  const doubt = nameUnconfirmed(host);              // only ever the network's name (a typed one is never doubted)
  return `<div class="detail-hostname" data-tip-row><span${doubt ? ' class="name-unconfirmed"' : ""}>${escHtml(hostName(host))}</span>${doubt ? '<span class="name-doubt"> · not confirmed</span>' : ""}${netNameTip(host)}</div>`;
}

// A name changed somewhere else (the Hosts table pen): update the open panel in place
function refreshDetailName(host) {
  const panel = document.getElementById("hostDetail");
  if (!host || !panel.classList.contains("open") || panel.dataset.ip !== host.ip) return;
  const box = document.getElementById("detailNameBox");
  if (box) box.innerHTML = _detailNameHtml(host);
  const old = document.getElementById("detailNameField");
  if (old) {
    old.nextElementSibling?.classList.contains("tip-name") && old.nextElementSibling.remove();
    old.parentElement.querySelector(".tip-body")?.remove();
    old.outerHTML = `<span id="detailNameField"${nameUnconfirmed(host) ? ' class="name-unconfirmed"' : ""}>${escHtml(host.hostname || "—")}</span>${netNameTip(host, host.hostname)}`;
  }
}

function _showDetailType(dt) {
  if (!dt) return;
  const tag = document.getElementById("detailTypeTag");
  if (tag) { tag.className = `tag tag-${dt}`; tag.textContent = dt; }
  const field = document.getElementById("detailTypeField");
  if (field) {
    field.textContent = deviceTypeLabel(dt);
    const t = field.nextElementSibling;
    if (t?.classList.contains("tip")) {
      if (t.getAttribute("aria-expanded") === "true") tip.call(t);        // fold the old text first
      t.dataset.tipText = deviceTypeHint(dt);
    }
  }
}

async function analyzeHost(ip) {
  const model = document.getElementById("analyzeModel")?.value
             || AI_DEFAULT_MODEL;
  const resultDiv = document.getElementById("analysisResult");
  resultDiv.innerHTML = '<div class="analysis-box" style="color:var(--text-3)">Analyzing…</div>';
  switchDetailTab("analysis");
  try {
    const data = await api("POST", `/api/hosts/${ip}/analyze`, { model });
    resultDiv.innerHTML = _analysisHtml({ ...data, created_at: new Date().toISOString() }, data.earlier);
    _showDetailType(data.device_type);     // F-21: Analyze may have filled in an unknown type
    await loadHosts(); renderHostsTable(); await loadGraph();
  } catch (e) {
    resultDiv.innerHTML = `<div class="analysis-box" style="color:var(--red-text)">Error: ${escHtml(e.message)}</div>`;
  }
}

async function openNetworkAnalysis() {
  const modal = document.getElementById("networkAnalysisModal");
  const modelSel = document.getElementById("netAnalyzeModel");
  if (modelSel && !modelSel.options.length) fillModelSelect(modelSel);
  modal.classList.add("open");
  // Show the last saved analysis (AI history), unless one is running or showing
  const resultDiv = document.getElementById("networkAnalysisResult");
  if (resultDiv.dataset.state) return;
  try {
    const { analyses } = await api("GET", "/api/analyze/network");
    if (analyses.length && !resultDiv.dataset.state) {
      resultDiv.dataset.state = "shown";
      resultDiv.innerHTML = _analysisHtml(analyses[0], analyses.slice(1));
    }
  } catch (e) { /* keep the "Click Run Analysis" hint */ }
}

function closeNetworkAnalysis() {
  document.getElementById("networkAnalysisModal").classList.remove("open");
}

async function runNetworkAnalysis() {
  const model = document.getElementById("netAnalyzeModel")?.value
             || AI_DEFAULT_MODEL;
  const resultDiv = document.getElementById("networkAnalysisResult");
  resultDiv.dataset.state = "running";
  resultDiv.innerHTML = '<div class="analysis-box" style="color:var(--text-3)">Analyzing full network… this may take a moment.</div>';
  try {
    const data = await api("POST", "/api/analyze/network", { model });
    resultDiv.dataset.state = "shown";
    resultDiv.innerHTML = _analysisHtml({ ...data, created_at: new Date().toISOString() }, data.earlier);
  } catch (e) {
    delete resultDiv.dataset.state;
    resultDiv.innerHTML = `<div class="analysis-box" style="color:var(--red-text)">Error: ${escHtml(e.message)}</div>`;
  }
}

// ── Graph ─────────────────────────────────────────────────────────────────────

async function loadGraph() {
  const [{ nodes, edges, fold }] = await Promise.all([api("GET", "/api/graph"), ensureCytoscape()]);
  graphEdges = edges || [];
  if (typeof renderGraph === "function") renderGraph(nodes, edges, fold);
  if (!_runsOnOffered && (edges || []).some(e => e.data.type === "virtual" && !e.data.runs_on)) { _runsOnOffered = true; offerOldLinks(false); }
}

// S-44: Virtual links drawn before "runs on" existed are never changed silently. Offered once
// (a ticked list); "Not now" never asks again. The map's right-click menu offers it again.
let _runsOnOffered = false, _oldLinkItems = [];
async function offerOldLinks(always = true) {
  let d;
  try { d = await api("GET", "/api/runs-on/candidates"); } catch (_) { return; }
  if (!d.items.length) { if (always) showToast("No old Virtual links look like a container or VM on its machine."); return; }
  if (d.offer_done && !always) return;
  _oldLinkItems = d.items;
  document.getElementById("oldLinksRows").innerHTML = d.items.map(i => `<label class="runs-here-pick">
      <input type="checkbox" value="${i.id}" checked><span><b>${escHtml(i.child_name)}</b> runs on <b>${escHtml(i.host_name)}</b></span></label>`).join("");
  dialogOpen(document.getElementById("oldLinksModal"), document.querySelector("#oldLinksModal .btn-primary"));
}
async function saveOldLinks(use) {
  const ids = use ? [...document.querySelectorAll("#oldLinksRows input:checked")].map(i => +i.value) : [];
  try { const r = await api("POST", "/api/runs-on/adopt", { ids }); if (r.adopted) showToast(`${r.adopted} now drawn inside their machine`); }
  catch (e) { return tell("Couldn't save", e.message); }
  dialogClose(document.getElementById("oldLinksModal"));
  if (use) loadGraph();
}
function useOldLinks() { saveOldLinks(true); }
function skipOldLinks() { saveOldLinks(false); }


// Types debate: the hint under Device type says which group the chosen type is in
function editTypeChanged() { const h = document.getElementById("editTypeHint"); if (h) h.textContent = deviceTypeHint(this.value); }

// Edit host: the DHCP pool fields only show for a DHCP server.
function editDhcpToggled() {
  document.getElementById("editDhcpPoolRow").style.display = this.checked ? "" : "none";
}

registerActions({ foldThis, foldUndo, foldCopy });   // S-53
registerActions({
  conflictAck, conflictUnack,
  turnAlertBackOn, setAwayQuiet, editTypeChanged,
  toggleFavourite,
  cycleSheetState,
  openRunsOn, toggleRunsHere, openRunsHere, saveRunsHere, closeRunsHere, runsHereSearchTyped, useOldLinks, skipOldLinks, runsOnSearchTyped, runsOnPick, closeRunsOn,
  openNetworkAnalysis, runNetworkAnalysis, closeNetworkAnalysis,
  showHostDetail, hideHostDetail, analyzeHost, openEditHost, openMergeHost, probeHost, deleteHost,
  switchDetailTab, removeAlias, deletePort, addPort,
  openAddHost, closeAddHost, saveAddHost, closeMergeHost, saveMergeHost,
  closeEditHost, saveHostEdit, onEditPublicToggle, editDhcpToggled,
  detailTabSsh:     ip => { switchDetailTab("ssh"); loadHostSshSection(ip); },
  detailTabChanges: ip => { switchDetailTab("changes"); loadHostChanges(ip); },
  hostSvcPortTyped: function (ip) { autoFillSvcUrl(ip, this.value, "newSvcUrl"); },
});
