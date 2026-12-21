// Boltarr — SSH keys and per-host SSH access.
// Part of the app split from app.js (F-08); files share globals and load in order (see index.html).

// ── SSH Key Management ────────────────────────────────────────────────────────

let sshKeys = [];
let sshKeyVisible = new Set();

async function loadSshKeys() {
  sshKeys = await api("GET", "/api/ssh-keys");
  levelInUse("sshkeys", sshKeys.length > 0);
  renderSshKeys();
  renderSshFound(await api("GET", "/api/ssh-found").catch(() => []));
}

// S-35: keys devices reported that aren't in Boltarr, one row per key ("is my old
// phone's key anywhere?"). Only shown when there's something to show.
function renderSshFound(groups) {
  const el = document.getElementById("sshFoundList");
  if (!el) return;
  if (!Array.isArray(groups)) groups = [];
  el.hidden = !groups.length;
  if (!groups.length) { el.innerHTML = ""; return; }
  el.innerHTML = `<div class="ssh-found-overview-head">Keys found on devices, not in Boltarr${tipBtn("This is what each device reported the last time it ran the deploy command. Boltarr shows it as reported and doesn't check it.", "keys found on devices")}</div>` +
    groups.map(g => `<div class="ssh-found-row">
      <div class="ssh-found-name">${g.comment ? escHtml(g.comment) : '<span class="text-3">(no name)</span>'}
        <span class="mono text-3">${_sshType(g.type)} ${_sshFp(g.fp)}</span>
        ${g.cert_authority ? '<span class="ssh-tag warn">certificate authority</span>' : ""}
        <div class="text-3 ssh-also">On ${g.devices.length} device${g.devices.length === 1 ? "" : "s"}: ${g.devices.map(d =>
          `<button class="btn-link" data-click="openFoundDevice" data-args="${dargs(d.ip)}">${escHtml(_sshDevice(d.ip, d.label))}</button> (${escHtml(d.user)})${d.mark === "remove" ? ' <span class="ssh-tag warn">removed on the next run</span>' : ""}`).join(", ")}</div>
      </div></div>`).join("");
}

async function openFoundDevice(ip) {
  setTab("hosts");
  await showHostDetail(ip);
  switchDetailTab("ssh");
  loadHostSshSection(ip);
}

function renderSshKeys() {
  const el = document.getElementById("sshKeysList");
  if (!el) return;
  if (!sshKeys.length) {
    el.innerHTML = `<div style="font-size:12px;color:var(--text-3);padding:8px 0">No keys registered yet.</div>`;
    return;
  }
  el.innerHTML = sshKeys.map(k => {
    const visible  = sshKeyVisible.has(k.id);
    const preview  = visible ? k.public_key : (k.fingerprint || (k.public_key.substring(0, 40) + "…"));
    const eyeTitle = visible ? "Hide key" : "Show key";
    const eyeIcon  = visible ? "🙈" : "👁";
    return `
    <div class="ssh-key-row" id="sshkrow-${k.id}">
      <div class="ssh-key-info">
        <div class="ssh-key-name">${escHtml(k.name)}</div>
        <div class="ssh-key-preview mono" id="sshkprev-${k.id}">${escHtml(preview)}</div>
      </div>
      <div class="ssh-key-inline-actions">
        <button class="btn-icon" title="${eyeTitle}" data-click="toggleSshKeyView" data-args="[${k.id}]">${eyeIcon}</button>
        <button class="btn-icon" title="Copy key" data-click="copySshKey" data-args="[${k.id}]" aria-label="${escHtml(`Copy the key ${k.name}`)}">⎘</button>
        <button class="btn-icon btn-danger" title="Remove" data-click="deleteSshKey" data-args="[${k.id}]" aria-label="${escHtml(`Remove the key ${k.name}`)}">✕</button>
      </div>
      <div class="ssh-key-kebab-wrap">
        <button class="svc-kebab" data-click="toggleSshKeyMenu" data-args="[${k.id}]" title="Actions" aria-label="${escHtml(`Actions for the key ${k.name}`)}" aria-haspopup="true" aria-expanded="false">⋮</button>
        <div class="svc-menu" id="sshkmenu-${k.id}">
          <button class="svc-menu-item" data-click="sshKeyMenuView" data-args="[${k.id}]">${eyeIcon} ${eyeTitle}</button>
          <button class="svc-menu-item" data-click="sshKeyMenuCopy" data-args="[${k.id}]">⎘ Copy key</button>
          <button class="svc-menu-item danger" data-click="sshKeyMenuDelete" data-args="[${k.id}]">✕ Remove</button>
        </div>
      </div>
    </div>`;
  }).join("");
}

function toggleSshKeyView(id) {
  if (sshKeyVisible.has(id)) sshKeyVisible.delete(id);
  else sshKeyVisible.add(id);
  const k = sshKeys.find(k => k.id === id);
  if (!k) return;
  const visible = sshKeyVisible.has(id);
  const prev = document.getElementById(`sshkprev-${id}`);
  if (prev) {
    prev.textContent = visible ? k.public_key : (k.fingerprint || k.public_key.substring(0, 40) + "…");
    prev.classList.toggle("expanded", visible);
  }
  // update eye icon in both inline and menu
  const row = document.getElementById(`sshkrow-${id}`);
  if (!row) return;
  const eyeIcon  = visible ? "🙈" : "👁";
  const eyeTitle = visible ? "Hide key" : "Show key";
  const inlineEye = row.querySelector(".ssh-key-inline-actions button:first-child");
  if (inlineEye) { inlineEye.textContent = eyeIcon; inlineEye.title = eyeTitle; }
  const menuEye = row.querySelector(".svc-menu button:first-child");
  if (menuEye) menuEye.textContent = `${eyeIcon} ${eyeTitle}`;
}

async function copySshKey(id) {
  const k = sshKeys.find(k => k.id === id);
  if (!k) return;
  try {
    await copyText(k.public_key);
    showToast("Key copied to clipboard");
  } catch {
    showToast("Copy failed — try showing the key and copying manually");
  }
}

function toggleSshKeyMenu(id) {
  const menu = document.getElementById(`sshkmenu-${id}`);
  if (!menu) return;
  const wasOpen = menu.classList.contains("open");
  closeSshKeyMenus();
  if (!wasOpen) { menu.classList.add("open"); popMenu(menu, this?.classList?.contains("svc-kebab") ? this : menu.previousElementSibling); }
}

function closeSshKeyMenus() {
  document.querySelectorAll(".ssh-key-kebab-wrap .svc-menu.open").forEach(m => m.classList.remove("open"));
}

async function addSshKey() {
  const name = document.getElementById("sshKeyName").value.trim();
  const public_key = document.getElementById("sshKeyValue").value.trim();
  if (!name || !public_key) return showToast("Name and public key are required");
  try {
    await api("POST", "/api/ssh-keys", { name, public_key });
    document.getElementById("sshKeyName").value = "";
    document.getElementById("sshKeyValue").value = "";
    await refreshAfterSave(async () => { await loadSshKeys(); showToast("Key added"); });
  } catch (e) {
    showToast("Failed to add key: " + (e.message || "invalid format"));
  }
}

async function deleteSshKey(id) {
  if (!await askConfirm("Remove this key?", { text: "It will also remove all host access assignments for it.", button: "Remove", danger: true })) return;
  await api("DELETE", `/api/ssh-keys/${id}`);
  await loadSshKeys();
  showToast("Key removed");
}

// ── SSH Access section inside host detail panel ───────────────────────────────
// S-35: each user shows whether Boltarr's keys are on the device (as the deploy command
// last reported), and the other keys the device reported. Everything from the device is
// shown as plain text: it's what the device said, not checked.

let _sshStatus = {};          // ip → last /ssh-status answer
let _sshWatch = null;         // after Copy deploy cmd: { ip, user, done, until } while waiting for the report

function _sshFp(fp) { return fp ? "…" + escHtml(String(fp).slice(-6)) : ""; }
function _sshType(t) { return escHtml(String(t || "").replace(/^ssh-|@openssh\.com$/g, "").replace(/^ecdsa-sha2-/, "ecdsa ")); }
function _sshDevice(ip, label) {           // the same (short) name as everywhere else (S-27)
  const h = (typeof allHosts !== "undefined" ? allHosts : []).find(x => x.ip === ip);
  return (h && hostName(h)) || label || ip;
}
function _sshNames(list) { return list.map(n => `<strong>${escHtml(n)}</strong>`).join(", "); }

function _sshStateLine(st) {
  const when = fmtLocal(st.done_at), sent = fmtLocal(st.sent_at);
  const marked = st.found.filter(f => f.mark === "remove").length;
  if (st.state === "up_to_date")
    return `<div class="ssh-state ok">✓ Keys installed ${escHtml(when)} (${st.installed} key${st.installed === 1 ? "" : "s"})</div>`;
  if (st.state === "unconfirmed")
    return `<div class="ssh-state warn">Sent ${escHtml(sent)}, not confirmed. Run the deploy command again.</div>`;
  if (st.state === "none")
    return `<div class="ssh-state">No install recorded yet. Run the deploy command to install the keys and check this device.</div>`;
  const why = [];
  if (st.added.length) why.push(`${_sshNames(st.added)} added since`);
  if (st.gone.length) why.push(`${_sshNames(st.gone)} removed in Boltarr but still on the device`);
  if (marked) why.push(`${marked} key${marked === 1 ? "" : "s"} you asked to remove`);
  return `<div class="ssh-state warn">⚠ Out of date: ${why.join(" · ")}. Run the deploy command again.
    <span class="text-3">(Last installed ${escHtml(when)}.)</span></div>`;
}

function _sshFoundRow(ip, user, f) {
  const name = f.comment ? escHtml(f.comment) : '<span class="text-3">(no name)</span>';
  const tags = (f.cert_authority ? ` <span class="ssh-tag warn">certificate authority</span>${tipBtn("This line trusts every key signed by this certificate authority, not just one key.", "certificate authority")}` : "")
             + (f.has_options && !f.cert_authority ? ` <span class="ssh-tag">extra settings</span>${tipBtn("This line has extra settings (like from= or command=) that Boltarr never sees.", "extra settings")}` : "");
  const also = f.also_on.length ? `<div class="text-3 ssh-also">Also on ${f.also_on.map(o => escHtml(_sshDevice(o.ip, o.label))).join(", ")}</div>` : "";
  const a = dargs(ip, user, f.fp);
  let actions;
  if (f.mark === "remove")
    actions = `<span class="ssh-tag warn">Removed on the next run</span> <button class="btn-ghost" data-click="markFoundKey" data-args="${dargs(ip, user, f.fp, null)}">Undo</button>`;
  else
    actions = `<button class="btn-ghost" data-click="markFoundKey" data-args="${dargs(ip, user, f.fp, "known")}">I know this one</button>
      <button class="btn-ghost btn-danger" data-click="markFoundKey" data-args="${dargs(ip, user, f.fp, "remove")}">Remove from device</button>
      ${f.has_options || f.cert_authority ? "" : `<button class="btn-link" data-click="adoptFoundKey" data-args="${a}">Add to Boltarr…</button>`}`;
  return `<div class="ssh-found-row">
    <div class="ssh-found-name" data-tip-row>${name} <span class="mono text-3">${_sshType(f.type)} ${_sshFp(f.fp)}</span>${tags}${also}</div>
    <div class="ssh-found-actions">${actions}</div></div>`;
}

function _sshFoundHTML(ip, st) {
  const mine = st.found.filter(f => f.boltarr_key);
  const other = st.found.filter(f => !f.boltarr_key && f.mark !== "known");
  const known = st.found.filter(f => !f.boltarr_key && f.mark === "known");
  if (!st.done_at && !st.found.length) return "";
  const parts = [];
  for (const f of mine) {
    const k = f.boltarr_key;
    parts.push(f.granted_here
      ? `<div class="ssh-found-note note"><strong>${escHtml(k.name)}</strong> is also here with extra settings; left as it is.</div>`
      : `<div class="ssh-found-note"><strong>${escHtml(k.name)}</strong> is on this device but not assigned to ${escHtml(st.user)} here.
           <button class="btn-ghost" data-click="assignFoundKey" data-args="${dargs(ip, st.user, k.id)}">Assign here</button></div>`);
  }
  const extra = [];
  if (st.unreadable) extra.push(`${st.unreadable} line${st.unreadable === 1 ? "" : "s"} Boltarr couldn't read`);
  if (st.more_found) extra.push(`${st.more_found} more not shown`);
  const head = other.length
    ? `Also on this device, not from Boltarr: ${other.length} key${other.length === 1 ? "" : "s"}`
    : "No other keys on this device ✓";
  return `<div class="ssh-found">
    <div class="ssh-found-head">${head}${tipBtn(`Seen when the deploy command last ran${st.done_at ? ", " + fmtLocal(st.done_at) : ""}. The device reports this itself; Boltarr doesn't check it.`, "keys on this device")}</div>
    ${parts.join("")}
    ${other.map(f => _sshFoundRow(ip, st.user, f)).join("")}
    ${known.length ? `<details class="ssh-known"><summary>${known.length} key${known.length === 1 ? "" : "s"} you marked as known</summary>
      ${known.map(f => `<div class="ssh-found-row"><div class="ssh-found-name">${f.comment ? escHtml(f.comment) : '<span class="text-3">(no name)</span>'}
        <span class="mono text-3">${_sshType(f.type)} ${_sshFp(f.fp)}</span></div>
        <div class="ssh-found-actions"><button class="btn-ghost" data-click="markFoundKey" data-args="${dargs(ip, st.user, f.fp, null)}">Not known</button></div></div>`).join("")}
      </details>` : ""}
    ${extra.length ? `<div class="note ssh-found-extra">${escHtml(extra.join(" · "))}</div>` : ""}
  </div>`;
}

function _sshResultsHTML(st) {
  const out = [];
  for (const r of st.removed) out.push(`<div class="ssh-state ok">✓ ${escHtml(r.name)} removed ${escHtml(fmtLocal(st.done_at))}</div>`);
  for (const r of st.not_removed) out.push(`<div class="ssh-state warn">⚠ ${escHtml(r.name)} is still on the device: ${escHtml(r.why)}.</div>`);
  for (const n of st.broken) out.push(`<div class="ssh-state warn">⚠ <strong>${escHtml(n)}</strong> isn't a valid public key, so it can't be installed. Remove it and add it again.</div>`);
  if (st.add_only) out.push(`<div class="ssh-state note">The key file on this device is a link to another file, so the command only adds keys there, never removes.</div>`);
  if (st.sender) out.push(`<div class="ssh-state note">The last report came from ${escHtml(st.sender)}, not this device's address.</div>`);
  return out.join("");
}

async function loadHostSshSection(ip) {
  const [access, keys, got] = await Promise.all([
    api("GET", `/api/hosts/${ip}/ssh-access`),
    api("GET", `/api/ssh-keys`),
    api("GET", `/api/hosts/${encodeURIComponent(ip)}/ssh-status`).catch(() => []),
  ]);
  const status = Array.isArray(got) ? got : [];     // no status: the tab still works as before
  _sshStatus[ip] = status;
  markSshTabInUse(ip, access.length > 0 || status.length > 0);

  const el = document.getElementById("dtab-ssh");
  if (!el) return;

  const byUser = {};
  for (const st of status) byUser[st.user] = { st, entries: [] };
  for (const a of access) (byUser[a.username] ||= { st: null, entries: [] }).entries.push(a);

  const usersHTML = Object.entries(byUser).sort(([a], [b]) => a.localeCompare(b)).map(([user, { st, entries }]) => {
    const rows = entries.map(a => `
      <div style="display:flex;align-items:center;gap:8px;padding:4px 0;border-bottom:1px solid var(--border)">
        <div style="flex:1;font-size:12px;color:var(--text)">${escHtml(a.name)}</div>
        <div style="font-size:10px;font-family:monospace;color:var(--text-3);flex:2;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escHtml(a.fingerprint || "")}</div>
        <button class="btn-ghost btn-danger" style="font-size:11px;padding:2px 6px" data-click="removeHostSshAccess" data-args="${dargs(a.id, ip)}" title="Take this key off" aria-label="Take ${escHtml(a.name)} off ${escHtml(user)}">✕</button>
      </div>`).join("");
    return `
      <div class="ssh-user-group" data-user="${escHtml(user)}" style="margin-bottom:16px">
        <div style="display:flex;align-items:center;gap:8px;margin-bottom:6px;flex-wrap:wrap">
          <span style="font-size:11px;font-weight:600;color:var(--accent);font-family:monospace">${escHtml(user)}</span>
          <button class="btn" style="font-size:10px;padding:2px 8px" data-click="copySshCurl" data-args="${dargs(ip, user)}" >Copy deploy cmd</button>
          <button class="btn" style="font-size:10px;padding:2px 8px" data-click="downloadAuthorizedKeys" data-args="${dargs(ip, user)}">Download</button>
        </div>
        <p class="note" data-tip-row>Run the copied command on the device as root or with sudo, within 10 minutes.${tipBtn(`The command installs these keys in ${user}'s ~/.ssh/authorized_keys and reports back. Download gives only Boltarr's keys for ${user} as a file, and isn't recorded as installed.`, "Copy deploy cmd and Download")}</p>
        ${st ? _sshStateLine(st) + _sshResultsHTML(st) : ""}
        <div class="ssh-run-preview" hidden></div>
        <textarea class="ssh-cmd-box mono" readonly hidden rows="4"></textarea>
        ${rows || `<div class="note" style="padding:4px 0">No keys from Boltarr for ${escHtml(user)}. The next run removes the ones it installed before.</div>`}
        ${st ? _sshFoundHTML(ip, st) : ""}
      </div>`;
  }).join("");

  const keyOptions = keys.map(k => `<option value="${k.id}">${escHtml(k.name)}</option>`).join("");

  el.innerHTML = `
    ${usersHTML || `<div style="font-size:12px;color:var(--text-3);padding:8px 0;margin-bottom:12px">No SSH access configured for this host yet.</div>`}
    <div style="background:var(--surface2);border:1px solid var(--border);border-radius:var(--radius-sm);padding:10px;display:flex;gap:8px;align-items:flex-end;flex-wrap:wrap">
      <div class="field" style="flex:2;min-width:120px">
        <label style="font-size:10px">Key${termTip("ssh-key")}</label>
        <select id="sshAccessKey" style="width:100%">
          ${keyOptions || '<option value="">— no keys registered —</option>'}
        </select>
      </div>
      <div class="field" style="flex:1;min-width:80px">
        <label style="font-size:10px">Username</label>
        <input type="text" id="sshAccessUser" value="root" placeholder="root" style="width:100%">
      </div>
      <button class="btn btn-primary" style="font-size:11px;padding:5px 10px;white-space:nowrap" data-click="addHostSshAccess" data-args="${dargs(ip)}">+ Grant Access</button>
    </div>
  `;
}

async function addHostSshAccess(ip) {
  const keyEl = document.getElementById("sshAccessKey");
  const userEl = document.getElementById("sshAccessUser");
  const ssh_key_id = parseInt(keyEl?.value);
  const username = userEl?.value.trim();
  if (!ssh_key_id || !username) return showToast("Select a key and enter a username");
  try {
    await api("POST", `/api/hosts/${ip}/ssh-access`, { ssh_key_id, username });
    await refreshAfterSave(() => loadHostSshSection(ip));
  } catch (e) {
    showToast("Already assigned");
  }
}

async function removeHostSshAccess(accessId, ip) {
  await api("DELETE", `/api/ssh-access/${accessId}`);
  await loadHostSshSection(ip);
}

async function assignFoundKey(ip, user, keyId) {
  try {
    await api("POST", `/api/hosts/${ip}/ssh-access`, { ssh_key_id: keyId, username: user });
    await refreshAfterSave(() => loadHostSshSection(ip));
  } catch (e) { tell("Couldn't assign the key", e.message); }
}

async function markFoundKey(ip, user, fp, mark) {
  try {
    await api("PUT", `/api/hosts/${encodeURIComponent(ip)}/ssh-found/${encodeURIComponent(user)}`, { fingerprint: fp, mark });
    await refreshAfterSave(() => loadHostSshSection(ip));
    if (mark === "remove") showToast("Marked: the next deploy run on this device removes it");
  } catch (e) { tell("Couldn't save that", e.message); }
}

async function adoptFoundKey(ip, user, fp) {
  const st = (_sshStatus[ip] || []).find(s => s.user === user);
  const f = st && st.found.find(x => x.fp === fp);
  if (!f) return;
  const host = (allHosts || []).find(h => h.ip === ip);
  const name = await askText("Add this key to Boltarr?", {
    text: `Only add this if you know whose key it is. Boltarr can't check where it came from.\n\n` +
          `Fingerprint: ${f.fp}\nReported by: ${(host && hostName(host)) || ip} (${user})\n\n` +
          `It isn't given to any device until you choose. Name it:`,
    input: { value: f.comment || "", placeholder: "e.g. Dad's laptop" }, button: "Add key" });
  if (name == null) return;
  if (!name.trim()) return tell("The key needs a name");
  try {
    await api("POST", "/api/ssh-keys/from-found", { ip, user, fingerprint: fp, name: name.trim() });
    await refreshAfterSave(async () => { await loadHostSshSection(ip); showToast(`Added "${name.trim()}" to your keys`); });
  } catch (e) { tell("Couldn't add the key", e.message); }
}

// Same rule as the server: a username can't carry quotes or spaces into the command (F-25).
const SSH_USER_RE = /^[A-Za-z_][A-Za-z0-9_.-]{0,31}$/;

function _sshPreviewText(p) {
  const out = [`Installs ${p.install.length} key${p.install.length === 1 ? "" : "s"} from Boltarr`];
  if (p.remove_boltarr.length) out.push(`removes ${p.remove_boltarr.join(", ")} (taken away in Boltarr)`);
  if (p.remove_found.length) out.push(`removes ${p.remove_found.join(", ")} (you asked)`);
  let t = "This run: " + out.join("; ") + ".";
  if (p.remove_boltarr.length || p.remove_found.length) t += " Make sure you can still log in another way (another key or a password).";
  return t;
}

async function copySshCurl(ip, user) {
  if (!SSH_USER_RE.test(user)) return tell("This username can't go into a command", `Remove "${user}" and add it again.`);
  let link;
  try {
    link = await api("POST", `/api/hosts/${encodeURIComponent(ip)}/deploy-link`, { user, origin: location.origin });
  } catch (e) { return tell("Couldn't make the deploy command", e.message); }
  const group = this && this.closest ? this.closest(".ssh-user-group") : document.querySelector(`#dtab-ssh .ssh-user-group[data-user="${CSS.escape(user)}"]`);
  const box = group?.querySelector(".ssh-cmd-box"), pv = group?.querySelector(".ssh-run-preview");
  if (pv) { pv.textContent = _sshPreviewText(link.preview); pv.hidden = false; }
  try {
    await copyText(link.command);
    if (box) box.hidden = true;
    showToast(`Copied: run it on the device within 10 minutes (it works once). Boltarr shows the result here.`);
  } catch (e) {                      // the browser wouldn't copy: show it to select by hand
    if (box) { box.hidden = false; box.value = link.command; box.focus(); box.select(); }
    showToast(box ? "Couldn't copy: the command is shown below; select it and copy" : "Couldn't copy the command");
  }
  _sshWatchFor(ip, user);
}

// After copying, look for the device's report for up to 10 minutes while this tab is open.
function _sshWatchFor(ip, user) {
  const st = (_sshStatus[ip] || []).find(s => s.user === user);
  _sshWatch = { ip, user, done: st ? st.done_at : null, until: Date.now() + 600000 };
  setTimeout(_sshWatchTick, 4000);
}
async function _sshWatchTick() {
  const w = _sshWatch;
  if (!w || Date.now() > w.until) return;
  const open = document.getElementById("hostDetail")?.dataset.ip === w.ip && document.querySelector('.detail-tab[data-tab="ssh"].active');
  if (!open) { _sshWatch = null; return; }
  try {
    const status = await api("GET", `/api/hosts/${encodeURIComponent(w.ip)}/ssh-status`);
    const st = status.find(s => s.user === w.user);
    if (st && st.done_at && st.done_at !== w.done && _sshWatch === w) {
      _sshWatch = null;
      await loadHostSshSection(w.ip);
      showToast(st.not_removed.length ? `The device reported back, but ${st.not_removed.length} key(s) couldn't be removed` : "The device reported back: keys installed ✓");
      return;
    }
  } catch (_) {}
  if (_sshWatch === w) setTimeout(_sshWatchTick, 4000);
}

async function downloadAuthorizedKeys(ip, user) {
  const text = await fetch(`/api/hosts/${encodeURIComponent(ip)}/authorized-keys?user=${encodeURIComponent(user)}`).then(r => r.text());
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type: "text/plain" }));
  a.download = "authorized_keys";
  a.click();
}

registerActions({
  addSshKey, toggleSshKeyView, copySshKey, deleteSshKey, toggleSshKeyMenu,
  sshKeyMenuView:   id => { closeSshKeyMenus(); toggleSshKeyView(id); },
  sshKeyMenuCopy:   id => { closeSshKeyMenus(); copySshKey(id); },
  sshKeyMenuDelete: id => { closeSshKeyMenus(); deleteSshKey(id); },
  removeHostSshAccess, copySshCurl, downloadAuthorizedKeys, addHostSshAccess,
  assignFoundKey, markFoundKey, adoptFoundKey, openFoundDevice,
});
