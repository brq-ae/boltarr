// Global search (S-04): the top-bar box. Finds hosts (IP, alias IPs, hostname,
// MAC, vendor, type, OS, notes, open-port services) and services (name,
// description, port, URL, host) in the data already loaded, and opens the match.
// "+N more" opens that tab filtered by the same text (same matching rules).
// "See all results" (or Shift+Enter) opens the Search page: every match, no limit.
// Below your level's view, a Features group lists what the level hides (levels.js).
// Shortcuts: "/" (not while typing in a field) and Ctrl/⌘+K.

(function () {
  const PER_GROUP = 8;
  let items = [], active = -1, lastQ = "";

  const $ = id => document.getElementById(id);
  const isPhone = () => window.matchMedia("(max-width: 799px)").matches;

  // Show where the text matched, with the matching part bold.
  function mark(text, q) {
    const t = String(text ?? ""), i = t.toLowerCase().indexOf(q);
    if (i < 0 || !q) return escHtml(t);
    return escHtml(t.slice(0, i)) + "<b>" + escHtml(t.slice(i, i + q.length)) + "</b>" + escHtml(t.slice(i + q.length));
  }

  // Lower = better: exact IP / name, then starts-with, then anywhere.
  function hostRank(h, q) {
    const ip = (h.ip || "").toLowerCase(), name = (h.hostname || "").toLowerCase();   // the full name: "phone-1" still matches
    if (ip === q || name === q || (h.aliases || []).includes(q)) return 0;
    if (ip.startsWith(q) || name.startsWith(q)) return 1;
    if (ip.includes(q) || name.includes(q)) return 2;
    return 3;
  }
  function svcRank(s, q) {
    const n = (s.name || "").toLowerCase();
    if (n === q || String(s.port || "") === q) return 0;
    if (n.startsWith(q)) return 1;
    return n.includes(q) ? 2 : 3;
  }

  // The field that matched, shown under the name ("MAC aa:bb…", "alias 10.0.0.5").
  function hostWhy(h, q) {
    if (netNameHint(h) && h.net_hostname.toLowerCase().includes(q) && !(h.hostname || "").toLowerCase().includes(q))
      return `network name ${mark(h.net_hostname, q)}`;
    const alias = (h.aliases || []).find(a => a.includes(q));
    if (alias && !(h.ip || "").includes(q)) return `alias ${mark(alias, q)}`;
    for (const [k, label] of [["mac", "MAC"], ["vendor", ""], ["device_type", ""], ["os_guess", "OS"], ["notes", "note"]]) {
      if ((h[k] || "").toLowerCase().includes(q)) return (label ? label + " " : "") + mark(h[k], q);
    }
    const p = hostOpenPorts(h).find(p => (p.service || "").toLowerCase().includes(q));
    if (p) return `port ${escHtml(p.port)} ${mark(p.service, q)}${p.addr ? " on " + escHtml(p.addr) : ""}`;
    if (h.mac && typeof _hexOnly === "function" && _hexOnly(h.mac).includes(_hexOnly(q))) return `MAC ${escHtml(h.mac)}`;
    return [h.vendor, h.device_type].filter(Boolean).map(escHtml).join(" · ");
  }

  function results(q) {
    const hosts = allHosts.filter(h => hostMatches(h, q))
      .sort((a, b) => hostRank(a, q) - hostRank(b, q) || cmpIp(a.ip, b.ip) || hostName(a).localeCompare(hostName(b)));
    const svcs = allServices.filter(s => svcMatches(s, q))
      .sort((a, b) => svcRank(a, q) - svcRank(b, q) || (a.name || "").localeCompare(b.name || ""));
    const feats = window.levelFeatureMatches ? levelFeatureMatches(q) : [];
    return { hosts, svcs, feats };
  }

  // One result row, shared by the drop-down and the Search page.
  function hostRow(h, q, i, page) {
    const synthetic = String(h.ip).startsWith("node-");
    const title = synthetic ? `${mark(hostName(h) || "(no IP)", q)} <span class="gs-dim">no IP</span>`
      : `<span class="mono">${mark(h.ip, q)}</span>${hostName(h) ? ` · <span>${mark(hostName(h), q)}</span>` : ""}`;
    const meta = page && h.device_type ? `<span class="tag tag-${escHtml(h.device_type)}">${escHtml(h.device_type)}</span>` : "";
    return `<div class="gs-item" role="option" data-i="${i}">${synthetic ? "" : livenessDot(h.online)}
      <div class="gs-text"><div class="gs-title">${title}</div><div class="gs-why">${hostWhy(h, q)}</div></div>${meta}</div>`;
  }
  function featRow(f, q, i) {
    return `<div class="gs-item" role="option" data-i="${i}"><span class="gs-feat-ico" aria-hidden="true">◇</span>
      <div class="gs-text"><div class="gs-title">${mark(f.name, q)} <span class="lvl-tag">${escHtml(f.tag)}</span></div>${f.where ? `<div class="gs-why">${escHtml(f.where)}</div>` : ""}</div></div>`;
  }
  function featGroup(feats, q, list, limit) {
    if (!feats.length) return "";
    let html = `<div class="gs-group">Features <span>${feats.length}</span></div>`;
    feats.slice(0, limit).forEach(f => { list.push({ kind: "feat", i: f.i }); html += featRow(f, q, list.length - 1); });
    return html;
  }
  function svcRow(s, q, i) {
    const where = `${mark(s.ip, q)}${s.port ? ":" + mark(String(s.port), q) : ""}${svcHostName(s) ? " · " + mark(svcHostName(s), q) : ""}`;
    return `<div class="gs-item" role="option" data-i="${i}">${svcIconHTML(s.name, 18)}
      <div class="gs-text"><div class="gs-title">${mark(s.name, q)}</div><div class="gs-why mono">${where}</div></div></div>`;
  }

  function render() {
    const box = $("gsResults"), raw = $("gsInput").value.trim(), q = raw.toLowerCase();
    lastQ = raw;
    items = []; active = -1;
    if (!q) { box.hidden = true; box.innerHTML = ""; $("gsInput").setAttribute("aria-expanded", "false"); return; }
    const { hosts, svcs, feats } = results(q);
    let html = "";
    if (hosts.length) {
      html += `<div class="gs-group">Hosts <span>${hosts.length}</span></div>`;
      hosts.slice(0, PER_GROUP).forEach(h => {
        items.push({ kind: "host", ip: h.ip });
        html += hostRow(h, q, items.length - 1);
      });
      if (hosts.length > PER_GROUP) {
        items.push({ kind: "more-hosts" });
        html += `<div class="gs-item gs-more" role="option" data-i="${items.length - 1}">+${hosts.length - PER_GROUP} more hosts — show all in Hosts</div>`;
      }
    }
    if (svcs.length) {
      html += `<div class="gs-group">Services <span>${svcs.length}</span></div>`;
      svcs.slice(0, PER_GROUP).forEach(s => {
        items.push({ kind: "svc", id: s.id });
        html += svcRow(s, q, items.length - 1);
      });
      if (svcs.length > PER_GROUP) {
        items.push({ kind: "more-svcs" });
        html += `<div class="gs-item gs-more" role="option" data-i="${items.length - 1}">+${svcs.length - PER_GROUP} more services — show all in Services</div>`;
      }
    }
    html += featGroup(feats, q, items, PER_GROUP);
    if (html) {
      items.push({ kind: "page" });
      const total = hosts.length + svcs.length + feats.length;
      html += `<div class="gs-item gs-more gs-all" role="option" data-i="${items.length - 1}">See ${total === 1 ? "1 result" : `all ${total} results`} on the Search page <span class="gs-dim">Shift+Enter</span></div>`;
    }
    box.innerHTML = html || `<div class="gs-empty">No host or service matches “${escHtml(raw)}”.</div>`;
    box.hidden = false;
    $("gsInput").setAttribute("aria-expanded", "true");
    if (items.length) setActive(0);
  }

  function setActive(i) {
    const els = $("gsResults").querySelectorAll(".gs-item");
    els.forEach((e, k) => { e.classList.remove("active"); e.id = e.id || `gsOpt${k}`; e.setAttribute("aria-selected", "false"); });
    active = i;
    const el = els[i];
    if (el) { el.classList.add("active"); el.setAttribute("aria-selected", "true"); el.scrollIntoView({ block: "nearest" }); }
    // S-32: a screen reader follows the highlighted result while the keyboard stays in the box
    if (el) $("gsInput").setAttribute("aria-activedescendant", el.id); else $("gsInput").removeAttribute("aria-activedescendant");
  }

  function close(clear) {
    $("gsResults").hidden = true;
    $("gsInput").removeAttribute("aria-activedescendant");
    $("gsInput").setAttribute("aria-expanded", "false");
    if (clear) $("gsInput").value = "";
    document.querySelector(".gsearch").classList.remove("open");
    $("gsInput").blur();
  }

  function pick(i) {
    const it = items[i];
    if (!it) return;
    const q = lastQ;
    close(true);
    if (it.kind === "host") showHostDetail(it.ip);
    else if (it.kind === "svc") showSvcDetail(it.id);
    else if (it.kind === "feat") openLevelFeature(it.i);
    else if (it.kind === "more-hosts") {
      setTab("hosts"); setHostsTab("list");
      $("classFilter").value = ""; classFilterVal = "";
      $("tableFilter").value = q; filterText = q;
      renderHostsTable();
    } else if (it.kind === "more-svcs") {
      setTab("services"); setSvcTab("list");
      $("svcHostFilter").value = ""; svcHostFilterVal = "";
      $("serviceFilter").value = q; svcFilterText = q;
      renderServicesTable();
    } else if (it.kind === "page") openPage(q);
  }

  // ── Search page: every match, no limit ──
  let pageItems = [];
  function openPage(q) {
    close(true);
    $("spInput").value = q || "";
    setTab("search");
    $("spInput").focus();
  }
  function renderPage() {
    const box = $("spResults"), raw = $("spInput").value.trim(), q = raw.toLowerCase();
    pageItems = [];
    if (!q) {
      $("spCount").textContent = "";
      box.innerHTML = `<div class="gs-empty">Type to search hosts and services: IP, alias, hostname, MAC, vendor, OS, notes, open ports, service name, port or URL.</div>`;
      return;
    }
    const { hosts, svcs, feats } = results(q);
    $("spCount").textContent = `${hosts.length} host${hosts.length === 1 ? "" : "s"} · ${svcs.length} service${svcs.length === 1 ? "" : "s"}`
      + (feats.length ? ` · ${feats.length} feature${feats.length === 1 ? "" : "s"}` : "");
    let html = "";
    if (hosts.length) {
      html += `<section class="sp-group"><div class="gs-group">Hosts <span>${hosts.length}</span></div>`;
      hosts.forEach(h => { pageItems.push({ kind: "host", ip: h.ip }); html += hostRow(h, q, pageItems.length - 1, true); });
      html += `</section>`;
    }
    if (svcs.length) {
      html += `<section class="sp-group"><div class="gs-group">Services <span>${svcs.length}</span></div>`;
      svcs.forEach(s => { pageItems.push({ kind: "svc", id: s.id }); html += svcRow(s, q, pageItems.length - 1); });
      html += `</section>`;
    }
    if (feats.length) html += `<section class="sp-group">${featGroup(feats, q, pageItems, Infinity)}</section>`;
    box.innerHTML = html || `<div class="gs-empty">No host or service matches “${escHtml(raw)}”.</div>`;
    box.querySelectorAll(".gs-item").forEach(el => { el.tabIndex = 0; el.setAttribute("role", "button"); });
  }
  function pickPage(i) {
    const it = pageItems[i];
    if (!it) return;
    if (it.kind === "host") showHostDetail(it.ip);
    else if (it.kind === "feat") openLevelFeature(it.i);
    else showSvcDetail(it.id);
  }
  window.renderSearchPage = renderPage;

  function openBox() {
    document.querySelector(".gsearch").classList.add("open");
    const inp = $("gsInput");
    inp.focus(); inp.select();
    if (inp.value.trim()) render();
  }

  document.addEventListener("DOMContentLoaded", () => {
    const inp = $("gsInput"), box = $("gsResults");
    if (!inp) return;
    inp.addEventListener("input", render);
    inp.addEventListener("focus", () => { if (inp.value.trim()) render(); });
    inp.addEventListener("keydown", e => {
      if (e.key === "ArrowDown" && items.length) { e.preventDefault(); setActive((active + 1) % items.length); }
      else if (e.key === "ArrowUp" && items.length) { e.preventDefault(); setActive((active - 1 + items.length) % items.length); }
      else if (e.key === "Enter" && e.shiftKey) { e.preventDefault(); if (inp.value.trim()) openPage(inp.value.trim()); }
      else if (e.key === "Enter") { e.preventDefault(); if (active >= 0) pick(active); }
      else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(!box.hidden ? false : true); }
    });
    box.addEventListener("mousedown", e => e.preventDefault());     // keep focus in the box
    box.addEventListener("click", e => {
      const el = e.target.closest(".gs-item");
      if (el) pick(+el.dataset.i);
    });
    $("gsOpenBtn").addEventListener("click", openBox);
    const sp = $("spInput"), spBox = $("spResults");
    sp.addEventListener("input", renderPage);
    spBox.addEventListener("click", e => { const el = e.target.closest(".gs-item"); if (el) pickPage(+el.dataset.i); });
    spBox.addEventListener("keydown", e => {
      const el = e.target.closest(".gs-item");
      if (el && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); pickPage(+el.dataset.i); }
    });
    document.addEventListener("click", e => {
      if (!e.target.closest(".gsearch")) { box.hidden = true; if (isPhone()) document.querySelector(".gsearch").classList.remove("open"); }
    });
    // S-32 (WCAG 2.1.4): the one-key "/" shortcut can be switched off (Settings → General → Keyboard)
    const slashOn = () => { try { return localStorage.getItem("boltarr.slashSearch") !== "off"; } catch (_) { return true; } };
    const kbd = document.querySelector(".gs-kbd");
    if (kbd && !slashOn()) kbd.hidden = true;
    document.addEventListener("keydown", e => {
      const t = e.target, typing = t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "k") { e.preventDefault(); openBox(); }
      else if (e.key === "/" && !typing && !e.ctrlKey && !e.metaKey && !e.altKey && slashOn()) { e.preventDefault(); openBox(); }
    });
  });
})();
