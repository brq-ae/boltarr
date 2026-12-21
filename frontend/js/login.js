// Boltarr login / first-run setup page
(async () => {
  const $ = id => document.getElementById(id);
  const post = async (path, body) => {
    const r = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json", "X-Boltarr": "1" },
                                  body: JSON.stringify(body || {}) });
    let d = {};
    try { d = await r.json(); } catch (_) {}
    if (!r.ok) throw new Error(typeof d.detail === "string" ? d.detail : "Something went wrong");
    return d;
  };
  // back to the page you were on (#page/tab only — never another site)
  const home = () => { location.href = "/" + (/^#[a-z]+(\/[a-z]+)?$/.test(location.hash) ? location.hash : ""); };

  let st;
  try { st = await (await fetch("/api/auth/status")).json(); } catch (_) { st = {}; }
  if (st.setup_pending) {
    $("setupForm").hidden = false;
    $("suPw").focus();
  } else if (st.enabled && !st.logged_in) {
    $("loginForm").hidden = false;
    $("lgUser").focus();          // username first, then Tab to the password (muscle memory)
  } else {
    return home();      // already in, or login is off
  }

  $("loginForm").addEventListener("submit", async e => {
    e.preventDefault();
    $("lgErr").textContent = ""; $("lgPw").removeAttribute("aria-invalid");
    $("lgBtn").disabled = true;
    try {
      await post("/api/auth/login", { username: $("lgUser").value, password: $("lgPw").value, remember: $("lgRemember").checked });
      home();
    } catch (err) {
      $("lgErr").textContent = err.message; $("lgPw").setAttribute("aria-invalid", "true");   // S-32
      $("lgPw").select();
    } finally {
      $("lgBtn").disabled = false;
    }
  });

  // S-42: one field, username already filled in, "Suggest one", the reset command with Copy
  const copy = async (text, btn) => {
    let ok = false;
    try { await navigator.clipboard.writeText(text); ok = true; } catch (_) {
      const t = document.createElement("textarea");              // plain http: no clipboard API
      t.value = text; t.setAttribute("readonly", ""); t.style.position = "fixed"; t.style.opacity = "0";
      document.body.appendChild(t); t.select();
      try { ok = document.execCommand("copy"); } catch (_) {}
      t.remove();
    }
    const was = btn.textContent;
    btn.textContent = ok ? "Copied" : "Select it and copy";
    setTimeout(() => { btn.textContent = was; }, 2000);
  };
  $("suUserChange").addEventListener("click", () => {
    $("suUserRow").hidden = false; $("suUserChange").parentElement.hidden = true; $("suUser").select();
  });
  $("suSuggest").addEventListener("click", () => {
    const abc = "abcdefghjkmnpqrstuvwxyz23456789", n = new Uint32Array(16);
    crypto.getRandomValues(n);
    const pw = [0, 4, 8, 12].map(i => [...n.slice(i, i + 4)].map(x => abc[x % abc.length]).join("")).join("-");
    $("suPw").value = pw;
    $("suSuggestedText").textContent = pw;
    $("suSuggested").hidden = false;
  });
  $("suCopyPw").addEventListener("click", () => copy($("suSuggestedText").textContent, $("suCopyPw")));
  $("suCopyReset").addEventListener("click", () => copy($("suResetCmd").textContent, $("suCopyReset")));

  $("setupForm").addEventListener("submit", async e => {
    e.preventDefault();
    $("suErr").textContent = ""; $("suPw").removeAttribute("aria-invalid");
    if ($("suPw").value.length < 8) { $("suErr").textContent = "The password needs at least 8 characters."; $("suPw").setAttribute("aria-invalid", "true"); $("suPw").focus(); return; }
    $("suBtn").disabled = true;
    try {
      await post("/api/auth/setup", { username: $("suUser").value.trim() || "admin", password: $("suPw").value,
                                      remember: $("suRemember").checked });
      home();
    } catch (err) {
      $("suErr").textContent = err.message; $("suPw").setAttribute("aria-invalid", "true");
    } finally {
      $("suBtn").disabled = false;
    }
  });

  $("suSkip").addEventListener("click", async () => {
    try { await post("/api/auth/skip-setup"); } catch (_) {}
    home();
  });
})();
