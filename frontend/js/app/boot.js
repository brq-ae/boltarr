// Boltarr — Start-up and login state. Loads last: its DOMContentLoaded runs after the others.
// Part of the app split from app.js (F-08); files share globals and load in order (see index.html).

// ── Init ──────────────────────────────────────────────────────────────────────

async function initAiStatus() {
  try {
    const { llm, statuspage } = await api("GET", "/api/settings");
    updateAiStatusDot(llm.configured);
    setFeatureReady("sp", !!statuspage?.enabled);
  } catch (_) {}
}

document.addEventListener("DOMContentLoaded", () => { boot(); initAiStatus(); initViewLevel(); initWelcome(); colStore.load(); });


// ── Login ─────────────────────────────────────────────────────────────────────

let loginState = { enabled: false };

async function loadLoginState() {
  try { loginState = await api("GET", "/api/auth/status"); } catch (_) { return; }
  // Log out makes no sense when an outside login service signed you in
  document.getElementById("logoutBtn").hidden = !(loginState.enabled && !loginState.via_proxy);
  if (!loginState.enabled) showNoPasswordBanner();
  checkAddressGrace();
  refreshProblemCount();       // Bundle 2: the count + the alert line, then once a minute
  const bk = document.getElementById("backupLoginOff");
  if (bk) bk.hidden = !!loginState.enabled;
}

// Reminder while login is off; "Not now" hides it for 30 days on this browser
function showNoPasswordBanner() {
  try {
    const until = +localStorage.getItem("boltarrNoPwSnooze") || 0;
    if (Date.now() < until) return;
  } catch (_) {}
  if (document.querySelector(".nopw-banner")) return;
  const bar = document.createElement("div");
  bar.className = "restored-banner nopw-banner";
  bar.setAttribute("role", "status");
  bar.innerHTML = `<span>🔓 Login is off — any device on your Wi-Fi, including a kid's laptop, can see and change everything in Boltarr, including your saved tokens.</span>
    <button class="btn" style="font-size:12px" data-click="openLoginSettings">Set a password</button>
    <button class="btn-ghost" style="font-size:12px" data-click="snoozeNoPwBanner">Not now</button>`;
  bannerStack().prepend(bar);
}

function snoozeNoPwBanner() {
  try { localStorage.setItem("boltarrNoPwSnooze", String(Date.now() + 30 * 86400000)); } catch (_) {}
  document.querySelector(".nopw-banner")?.remove();
}

async function openLoginSettings() {
  document.querySelector(".nopw-banner")?.remove();
  setTab("settings");
  setSettingsTab("security");
  document.getElementById("loginNewPw")?.focus();
}

// The login-service fields are settings (saved with the Settings save bar); the rest of
// the Login part are actions with their own buttons. After an action (keepEdits) the
// login-service fields keep any change not saved yet.
let _loginProxySaved = null;
function loginProxyValues() {
  const $ = id => document.getElementById(id);
  return { trust_proxy: $("loginTrustProxy").checked, proxy_header: $("loginProxyHeader").value };
}
function loginProxyChanged() {
  return !!_loginProxySaved && JSON.stringify(loginProxyValues()) !== JSON.stringify(_loginProxySaved);
}

async function renderLoginSettings(keepEdits = false) {
  let s;
  try { s = await api("GET", "/api/auth/settings"); } catch (_) { return; }
  const $ = id => document.getElementById(id);
  $("loginOff").hidden = !!s.enabled;
  $("loginOn").hidden = !s.enabled;
  $("loginUserName").textContent = s.username || "admin";
  const edited = keepEdits && loginProxyChanged();
  _loginProxySaved = { trust_proxy: !!s.trust_proxy, proxy_header: s.proxy_header || "Remote-User" };
  levelInUse("proxy", _loginProxySaved.trust_proxy);
  if (!edited) {
    $("loginTrustProxy").checked = _loginProxySaved.trust_proxy;
    $("loginProxyHeader").value = _loginProxySaved.proxy_header;
  }
  const who = s.trusted_proxies ? s.trusted_proxies.split(",").map(x => x.trim()).filter(Boolean) : [];
  $("loginProxyWho").innerHTML = who.length
    ? `May say who is logged in: <span class="mono">${who.map(escHtml).join(", ")}</span> — change it under <a href="#" data-click="goReverseProxies">Reverse proxies</a>.`
    : `Which address may say who is logged in: add your login service under <a href="#" data-click="goReverseProxies">Reverse proxies</a> below and tick <b>may also say who is logged in</b>.`;
  renderApiKeys();
  renderProxies();
  renderAddresses();
  ["loginNewPw", "loginNewPw2", "loginCurPw", "loginChgPw", "loginChgPw2", "loginOffPw"].forEach(id => { $(id).value = ""; });
}

// ── API keys (S-26, v0.33.0) ── made only while login is on; the key is shown once.
// "Only from" is optional: any address, the home network, or listed addresses/ranges.
let _apiKeysState = { proxies: false, def: "" };

function _onlyFromText(a) {
  return !a ? "From any address" : a === "home" ? "Only from the home network" : `Only from <span class="mono">${escHtml(a)}</span>`;
}

async function renderApiKeys() {
  let r;
  try { r = await api("GET", "/api/api-keys"); } catch (_) { return; }
  const $ = id => document.getElementById(id);
  if (!$("apiKeysList")) return;
  const keys = Array.isArray(r && r.keys) ? r.keys : [], loginOn = !!(r && r.login_on);
  _apiKeysState = { proxies: !!(r && r.proxies_listed), def: (r && r.default_allowed) || "" };
  $("apiKeysLoginOff").hidden = loginOn;
  $("apiKeysStillWork").hidden = loginOn || !keys.length;
  $("apiKeyNew").hidden = !loginOn;
  if ($("apiKeyIp") && !$("apiKeyIp").value) { $("apiKeyFrom").value = _apiKeysState.def === "home" ? "home" : "any"; apiKeyFromChange(); }
  levelInUse("apikeys", keys.length > 0);
  const when = ts => ts ? (fmtLocal(ts) || ts) : "";
  $("apiKeysList").innerHTML = keys.map(k => {
    const tags = (!k.enabled ? `<span class="api-key-tag warn">Switched off</span>` : "")
               + (k.expired ? `<span class="api-key-tag warn">Expired</span>` : "")
               + (k.stale && !k.expired ? `<span class="api-key-tag">Not used for 90 days</span>` : "");
    const meta = [_onlyFromText(k.allowed_ip), `made ${escHtml(when(k.created_at))}`,
                  k.last_used ? `last used ${escHtml(when(k.last_used))}${k.last_used_from ? ` from <span class="mono">${escHtml(k.last_used_from)}</span>` : ""}` : "never used yet",
                  k.expires_at ? `${k.expired ? "expired" : "expires"} ${escHtml(when(k.expires_at))}` : "never expires"];
    let refused = "";
    if (k.last_refused_from) {
      const n = k.refused_count || 1;
      refused = `<span class="api-key-refused">Refused from <span class="mono">${escHtml(k.last_refused_from)}</span> — ${n} time${n === 1 ? "" : "s"}, last ${escHtml(when(k.last_refused_at))}. Not in "Only from".`;
      if (k.refused_via_proxy && loginOn)
        refused += ` This looks like a reverse proxy passing requests on. <button class="btn" style="font-size:11px" data-click="addRefusedProxy"
          data-args='${JSON.stringify([k.last_refused_from]).replace(/'/g, "&#39;")}'>Add ${escHtml(k.last_refused_from)} as a reverse proxy…</button>`;
      refused += `</span>`;
    }
    const btns = (!k.enabled && loginOn ? `<button class="btn" style="font-size:11px" data-click="turnOnApiKey" data-args='[${k.id}]'>Turn on</button>` : "")
      + (loginOn ? `<button class="btn-ghost" style="font-size:11px" data-click="editApiKey" data-args='[${k.id}]' aria-label="Change Only from for ${escHtml(k.name)}">Edit</button>` : "")
      + `<button class="btn-ghost" style="font-size:11px" data-click="revokeApiKey" data-args='[${k.id}]' aria-label="Revoke ${escHtml(k.name)}">Revoke</button>`;
    return `<div class="api-key-row${k.enabled ? "" : " off"}" data-key="${k.id}" data-allowed="${escHtml(k.allowed_ip || "")}">
      <span class="api-key-name">${escHtml(k.name)}</span><span class="mono text-3">${escHtml(k.hint || "")}</span>${tags}
      <span class="api-key-btns">${btns}</span>
      <span class="api-key-meta">${meta.join(" · ")}</span>${refused}</div>`;
  }).join("");
}

function apiKeyFromChange() {
  const $ = id => document.getElementById(id);
  const v = $("apiKeyFrom").value;
  $("apiKeyIpRow").hidden = v !== "some";
  $("apiKeyFromHint").textContent =
      v === "any" ? (_apiKeysState.proxies ? "Any address — even through your reverse proxy from outside your home."
                                           : "The key works from anywhere that can reach Boltarr. It can only read, and you can revoke it any time.")
    : v === "home" ? (_apiKeysState.proxies ? "Home network (private addresses and your own IPv6 network) — the default, because a reverse proxy is listed, so Boltarr sees the real caller."
                                            : "Home network (private addresses and your own IPv6 network). Note: through a reverse proxy every caller looks like the proxy until you list it under Reverse proxies.")
    : "One or more addresses or ranges, separated by commas.";
}

function _apiKeyAllowedValue() {
  const $ = id => document.getElementById(id);
  const v = $("apiKeyFrom").value;
  return v === "any" ? "" : v === "home" ? "home" : $("apiKeyIp").value.trim();
}

async function createApiKey() {
  const $ = id => document.getElementById(id);
  const allowed = _apiKeyAllowedValue();
  if ($("apiKeyFrom").value === "some" && !allowed) return formMsg("apiKeyIp", "Enter the address (or range) the app connects from.");
  let res;
  try {
    res = await api("POST", "/api/api-keys", { name: $("apiKeyName").value.trim(), allowed,
                                               expires_days: +$("apiKeyExpires").value || null });
  } catch (e) { return formMsg($("apiKeyFrom").value === "some" ? "apiKeyIp" : "apiKeyName", e.message); }
  $("apiKeyName").value = ""; $("apiKeyIp").value = ""; $("apiKeyExpires").value = "";
  $("apiKeyValue").value = res.key;
  $("apiKeyShown").hidden = false;
  $("apiKeyValue").focus(); $("apiKeyValue").select();
  renderApiKeys();
}

async function copyApiKey() {
  try { await copyText(document.getElementById("apiKeyValue").value); showToast("Key copied"); }
  catch (_) { document.getElementById("apiKeyValue").select(); showToast("Copy failed — select the key and copy it by hand"); }
}

function doneApiKey() {
  document.getElementById("apiKeyValue").value = "";
  document.getElementById("apiKeyShown").hidden = true;
}

async function revokeApiKey(id) {
  const row = document.querySelector(`#apiKeysList [data-args='[${id}]']`)?.closest(".api-key-row");
  const name = row?.querySelector(".api-key-name")?.textContent || "This key";
  if (!await askConfirm(`Revoke "${name}"?`, { text: "It stops working at once, and can't be turned back on. The app will need a new key.",
                                               button: "Revoke", danger: true })) return;
  try { await api("DELETE", `/api/api-keys/${id}`); showToast("Key revoked"); }
  catch (e) { return tell("Key not revoked", e.message); }
  renderApiKeys();
}

async function editApiKey(id) {
  const row = document.querySelector(`#apiKeysList .api-key-row[data-key="${id}"]`);
  const name = row?.querySelector(".api-key-name")?.textContent || "this key";
  const now = row?.dataset.allowed || "";
  const v = await askText(`"Only from" for ${name}`, {
    text: "Leave empty for any address, type home for the home network, or list addresses/ranges separated by commas (e.g. 192.168.1.20, 10.0.10.0/24).",
    button: "Save", input: { value: now, placeholder: "empty = any address" } });
  if (v === null) return;
  try { await api("PATCH", `/api/api-keys/${id}`, { allowed: v.trim() }); showToast("Saved"); }
  catch (e) { return tell("Not saved", e.message); }
  renderApiKeys();
}

async function addRefusedProxy(addr) {
  if (!await askConfirm(`Add ${addr} as a reverse proxy?`, {
      text: `Only do this if ${addr} is your reverse proxy (Nginx Proxy Manager, Traefik, Caddy…). Boltarr will then believe the `
          + `address it passes on for every request — so anything at ${addr} could claim to be any device. `
          + `Someone holding a leaked key can cause this same message, so check the address first.`,
      button: "Add as reverse proxy" })) return;
  try { await api("POST", "/api/proxies", { network: addr }); showToast(`${addr} added as a reverse proxy`); }
  catch (e) { return tell("Not added", e.message); }
  renderProxies(); renderApiKeys();
}

// ── Reverse proxies (v0.33.0) ── one list; each entry may also say who is logged in
async function renderProxies() {
  let r;
  try { r = await api("GET", "/api/proxies"); } catch (_) { return; }
  const $ = id => document.getElementById(id);
  if (!$("proxiesList")) return;
  const items = Array.isArray(r && r.items) ? r.items : [], loginOn = !!(r && r.login_on);
  $("proxiesLoginOff").hidden = loginOn;
  $("proxyNew").hidden = !loginOn;
  levelInUse("proxies", items.length > 0);
  $("proxiesList").innerHTML = items.map(p => `<div class="api-key-row">
      <span class="api-key-name mono">${escHtml(p.network)}</span>${p.wide ? `<span class="api-key-tag warn">Whole range</span>` : ""}
      <span class="api-key-btns"><button class="btn-ghost" style="font-size:11px" data-click="removeProxy" data-args='[${p.id}]'
        aria-label="Remove ${escHtml(p.network)}">Remove</button></span>
      <label class="api-key-meta" style="display:flex;gap:6px;align-items:center;cursor:pointer">
        <input type="checkbox" ${p.may_set_user ? "checked" : ""} ${loginOn ? "" : "disabled"} data-change="proxyMayUser" data-args='[${p.id}]'
          style="accent-color:var(--accent)"> may also say who is logged in (a login service like Authelia)</label>
      ${p.wide ? `<span class="api-key-refused">Every device in this range can claim any address${p.may_set_user ? " and say who is logged in" : ""}. Use the proxy's own address if you can.</span>` : ""}
    </div>`).join("");
}

async function addProxy() {
  const $ = id => document.getElementById(id);
  const v = $("proxyAddr").value.trim();
  if (!v) return formMsg("proxyAddr", "Enter the reverse proxy's IP address.");
  if (v.includes("/") && !/\/(32|128)$/.test(v) && !await askConfirm(`${v} is a whole range`, {
      text: "Every device in it will be able to claim any address. Use the proxy's own address if you can.", button: "Add the range" })) return;
  try { await api("POST", "/api/proxies", { network: v }); }
  catch (e) { return formMsg("proxyAddr", e.message); }
  $("proxyAddr").value = "";
  renderProxies(); renderApiKeys(); renderLoginSettings(true);
}

async function proxyMayUser(id) {
  const el = this;                                   // the tick box (actions run with this = the element)
  try { await api("PATCH", `/api/proxies/${id}`, { may_set_user: el.checked }); }
  catch (e) { el.checked = !el.checked; return tell("Not changed", e.message); }
  renderLoginSettings(true);
}

async function removeProxy(id) {
  if (!await askConfirm("Remove this reverse proxy?", {
      text: "Requests through it will show the proxy's address again, so API keys limited to other addresses stop working through it.",
      button: "Remove", danger: true })) return;
  try { await api("DELETE", `/api/proxies/${id}`); } catch (e) { return tell("Not removed", e.message); }
  renderProxies(); renderApiKeys(); renderLoginSettings(true);
}

// ── Addresses Boltarr opens at (S-37) ── allowed by you, never learned from a login
async function renderAddresses() {
  let r;
  try { r = await api("GET", "/api/addresses"); } catch (_) { return; }
  const $ = id => document.getElementById(id);
  if (!$("addrAllowed") || !r) return;
  const allowed = Array.isArray(r.allowed) ? r.allowed : [], refused = Array.isArray(r.refused) ? r.refused : [];
  $("addrEnvOff").hidden = !r.off_by_env;
  levelInUse("addresses", allowed.length > 0 || refused.length > 0);
  const when = ts => ts ? (fmtLocal(ts) || ts) : "";
  $("addrAllowed").innerHTML = allowed.map(a => `<div class="api-key-row"><span class="api-key-name mono">${escHtml(a.name)}</span>
      <span class="api-key-btns"><button class="btn-ghost" style="font-size:11px" data-click="removeAddress" data-args="${dargs(a.name)}"
        aria-label="Remove ${escHtml(a.name)}">Remove</button></span>
      <span class="api-key-meta">${a.source === "you" ? "allowed by you" : escHtml(a.source || "")} · ${escHtml(when(a.added_at))}</span></div>`).join("");
  $("addrRefusedWrap").hidden = !refused.length;
  $("addrRefused").innerHTML = refused.map(x => `<div class="api-key-row"><span class="api-key-name mono">${escHtml(x.name)}</span>
      <span class="api-key-btns">
        ${x.bridge ? `<button class="btn" style="font-size:11px" data-click="listRefusedProxy" data-args="${dargs(x.peer)}">List ${escHtml(x.peer)} as a reverse proxy</button>` : ""}
        <button class="btn" style="font-size:11px" data-click="allowRefused" data-args="${dargs(x.name)}">Allow</button>
        <button class="btn-ghost" style="font-size:11px" data-click="dismissRefused" data-args="${dargs(x.name)}"
          title="Dismiss — it stays refused" aria-label="Dismiss ${escHtml(x.name)} (it stays refused)">✕</button></span>
      <span class="api-key-meta">from <span class="mono">${escHtml(x.peer || "?")}</span>${x.bridge ? " (a Docker network on this machine)" : ""} ·
        ${x.count} time${x.count === 1 ? "" : "s"} · first ${escHtml(when(x.first_seen))} · last ${escHtml(when(x.last_seen))}</span>
      ${x.came_back ? `<span class="api-key-refused">Came back after you dismissed it.</span>` : ""}</div>`).join("");
}

async function addAddress() {
  const box = document.getElementById("addrNew");
  if (!box.value.trim()) return formMsg("addrNew", "Type the address you use to open Boltarr, like boltarr.example.com.");
  try { await api("POST", "/api/addresses", { name: box.value.trim() }); }
  catch (e) { return formMsg("addrNew", e.message); }
  box.value = ""; showToast("Address allowed"); renderAddresses();
}

async function allowRefused(name) {
  if (!await askConfirm(`Allow ${name}?`, {
      text: `Only if YOU type ${name} into your browser to open Boltarr. If you don't recognise it, it may be a website `
          + "trying to reach Boltarr through your browser — leave it refused.", button: "Allow" })) return;
  try { await api("POST", "/api/addresses", { name }); } catch (e) { return tell("Not allowed", e.message); }
  showToast(`${name} allowed`); renderAddresses();
}

async function dismissRefused(name) {
  try { await api("DELETE", `/api/addresses/refused/${encodeURIComponent(name)}`); } catch (e) { return tell("Not dismissed", e.message); }
  showToast(`${name} dismissed — it stays refused, and shows again if it comes back`);
  renderAddresses();
}

async function removeAddress(name) {
  if (!await askConfirm(`Remove ${name}?`, {
      text: `Boltarr will stop opening at ${name} while there's no password (with login on, only its login screen). `
          + "You can allow it again any time — opening Boltarr by its IP address always works.",
      button: "Remove", danger: true })) return;
  try { await api("DELETE", `/api/addresses/${encodeURIComponent(name)}`); } catch (e) { return tell("Not removed", e.message); }
  renderAddresses();
}

async function listRefusedProxy(peer) { await addRefusedProxy(peer); renderAddresses(); }

// One release of grace (S-37): a proxy in Docker on this machine that isn't listed yet
async function checkAddressGrace() {
  let r;
  try { r = await api("GET", "/api/addresses/here"); } catch (_) { return; }
  if (!r || !r.grace || document.querySelector(".addr-grace-banner")) return;
  const bar = document.createElement("div");
  bar.className = "restored-banner addr-grace-banner";
  bar.setAttribute("role", "status");
  const date = r.grace_until ? (fmtLocal(r.grace_until) || r.grace_until) : "soon";
  bar.innerHTML = `<span>⚠ From ${escHtml(date)}, Boltarr will only open at addresses you've allowed. You opened it at
      <strong>${escHtml(r.name)}</strong> through <span class="mono">${escHtml(r.peer)}</span>, a Docker network on this machine.</span>
    <button class="btn" style="font-size:12px" data-click="listGraceProxy" data-args="${dargs(r.peer)}">List it as a reverse proxy</button>`;
  bannerStack().prepend(bar);
}

async function listGraceProxy(peer) {
  try { await api("POST", "/api/proxies", { network: peer }); }
  catch (e) { return tell("Not added", e.message + " — open Boltarr by its IP address and add it under Settings → Login & Security → Reverse proxies."); }
  document.querySelector(".addr-grace-banner")?.remove();
  showToast(`${peer} listed as a reverse proxy`);
}

function goReverseProxies() {
  document.getElementById("setProxiesSection")?.scrollIntoView({ behavior: "smooth", block: "start" });
  document.getElementById("proxyAddr")?.focus({ preventScroll: true });
}

async function turnOnApiKey(id) {
  try { await api("POST", `/api/api-keys/${id}/on`); showToast("Key turned on"); }
  catch (e) { return tell("Key not turned on", e.message); }
  renderApiKeys();
}

async function enableLogin() {
  const $ = id => document.getElementById(id);
  const pw = $("loginNewPw").value;
  if (pw !== $("loginNewPw2").value) return formMsg("loginNewPw2", "The two passwords don't match.");
  try {
    await api("POST", "/api/auth/setup", { username: $("loginNewUser").value.trim() || "admin", password: pw });
  } catch (e) { return tell("Login not turned on", e.message); }
  showToast("Login is on — this browser stays signed in");
  await renderLoginSettings(true);
  await loadLoginState();
}

async function changeLoginPassword() {
  const $ = id => document.getElementById(id);
  if ($("loginChgPw").value !== $("loginChgPw2").value) return formMsg("loginChgPw2", "The two new passwords don't match.");
  try {
    await api("POST", "/api/auth/password", { current: $("loginCurPw").value, new: $("loginChgPw").value });
  } catch (e) { return tell("Password not changed", e.message); }
  showToast("Password changed");
  await renderLoginSettings(true);
}

function loginProxyCheck() {}   // v0.33.0: the address field moved to Reverse proxies (kept for old callers)

// Saved by the Settings save bar (saveSettings), only when changed
async function saveLoginProxy() {
  if (!loginProxyChanged()) return;
  await api("PUT", "/api/auth/settings", loginProxyValues());
  await renderLoginSettings();
}

async function disableLogin() {
  try {
    await api("POST", "/api/auth/disable", { password: document.getElementById("loginOffPw").value });
  } catch (e) { return tell("Login is still on", e.message); }
  showToast("Login is off");
  await renderLoginSettings(true);
  await loadLoginState();
}

async function logout() {
  try { await api("POST", "/api/auth/logout"); } catch (_) {}
  location.href = "/login.html";
}

registerActions({ enableLogin, changeLoginPassword, loginProxyCheck, disableLogin, logout, openLoginSettings, snoozeNoPwBanner,
                  createApiKey, copyApiKey, doneApiKey, revokeApiKey, turnOnApiKey, editApiKey, addRefusedProxy,
                  apiKeyFromChange, addProxy, proxyMayUser, removeProxy, goReverseProxies,
                  addAddress, allowRefused, removeAddress, listRefusedProxy, listGraceProxy, dismissRefused });
