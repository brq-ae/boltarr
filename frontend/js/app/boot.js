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
  bar.innerHTML = `<span>🔓 Login is off — anyone on your network can see and change everything in Boltarr, including your saved tokens.</span>
    <button class="btn" style="font-size:12px" data-click="openLoginSettings">Set a password</button>
    <button class="btn-ghost" style="font-size:12px" data-click="snoozeNoPwBanner">Not now</button>`;
  document.body.prepend(bar);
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
  return { trust_proxy: $("loginTrustProxy").checked, trusted_proxies: $("loginProxies").value,
           proxy_header: $("loginProxyHeader").value };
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
  _loginProxySaved = { trust_proxy: !!s.trust_proxy, trusted_proxies: s.trusted_proxies || "",
                       proxy_header: s.proxy_header || "Remote-User" };
  levelInUse("proxy", _loginProxySaved.trust_proxy);
  if (!edited) {
    $("loginTrustProxy").checked = _loginProxySaved.trust_proxy;
    $("loginProxies").value = _loginProxySaved.trusted_proxies;
    $("loginProxyHeader").value = _loginProxySaved.proxy_header;
  }
  loginProxyCheck();
  renderApiKeys();
  ["loginNewPw", "loginNewPw2", "loginCurPw", "loginChgPw", "loginChgPw2", "loginOffPw"].forEach(id => { $(id).value = ""; });
}

// ── API keys (S-26) ── made only while login is on; the key is shown once
async function renderApiKeys() {
  let r;
  try { r = await api("GET", "/api/api-keys"); } catch (_) { return; }
  const $ = id => document.getElementById(id);
  if (!$("apiKeysList")) return;
  const keys = Array.isArray(r && r.keys) ? r.keys : [], loginOn = !!(r && r.login_on);
  $("apiKeysLoginOff").hidden = loginOn;
  $("apiKeysStillWork").hidden = loginOn || !keys.length;
  $("apiKeyNew").hidden = !loginOn;
  levelInUse("apikeys", keys.length > 0);
  const when = ts => ts ? (fmtLocal(ts) || ts) : "";
  $("apiKeysList").innerHTML = keys.map(k => {
    const tags = (!k.enabled ? `<span class="api-key-tag warn">Switched off</span>` : "")
               + (k.expired ? `<span class="api-key-tag warn">Expired</span>` : "");
    const meta = [`From <span class="mono">${escHtml(k.allowed_ip)}</span>`, `made ${escHtml(when(k.created_at))}`,
                  k.last_used ? `last used ${escHtml(when(k.last_used))}` : "never used yet",
                  k.expires_at ? `${k.expired ? "expired" : "expires"} ${escHtml(when(k.expires_at))}` : "never expires"];
    const on = !k.enabled && loginOn
      ? `<button class="btn" style="font-size:11px" data-click="turnOnApiKey" data-args='[${k.id}]'>Turn on</button>` : "";
    return `<div class="api-key-row${k.enabled ? "" : " off"}">
      <span class="api-key-name">${escHtml(k.name)}</span><span class="mono text-3">${escHtml(k.hint || "")}</span>${tags}
      <span class="api-key-btns">${on}<button class="btn-ghost" style="font-size:11px" data-click="revokeApiKey"
        data-args='[${k.id}]' aria-label="Revoke ${escHtml(k.name)}">Revoke</button></span>
      <span class="api-key-meta">${meta.join(" · ")}</span></div>`;
  }).join("");
}

async function createApiKey() {
  const $ = id => document.getElementById(id);
  const ip = $("apiKeyIp").value.trim();
  if (!ip) return formMsg("apiKeyIp", "Enter the IP address of the app that will use this key.");
  let res;
  try {
    res = await api("POST", "/api/api-keys", { name: $("apiKeyName").value.trim(), ip,
                                               expires_days: +$("apiKeyExpires").value || null });
  } catch (e) { return formMsg("apiKeyIp", e.message); }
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

// F-35: a whole range (e.g. 172.18.0.0/16) trusts every device in it — say so under the box.
function loginProxyCheck() {
  const box = document.getElementById("loginProxies"), warn = document.getElementById("loginProxiesWarn");
  if (!box || !warn) return;
  const wide = box.value.split(/[,\n]/).map(x => x.trim()).filter(x => {
    const m = x.match(/\/(\d+)$/);
    return m && +m[1] < (x.includes(":") ? 128 : 32);
  });
  warn.textContent = wide.length ? `${wide.join(", ")} ${wide.length > 1 ? "are whole ranges" : "is a whole range"}: every device ` +
    `or container in it is trusted to say who is logged in. Use the login service's own IP (e.g. 172.18.0.5) if you can.` : "";
  warn.hidden = !wide.length;
}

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
                  createApiKey, copyApiKey, doneApiKey, revokeApiKey, turnOnApiKey });
