// Cytoscape topology graph + connection drawing

const NODE_COLORS = {
  router:             "#1a6fa8",   // dark blue
  gateway:            "#1a6fa8",
  modem:              "#1a6fa8",   // the internet box: with the router
  ups:                "#4a9ae0",   // with servers/NAS
  hub:                "#e8c517",   // smart-home bridge: with the smart-home gadgets
  console:            "#42b86a",   // with PCs
  switch:             "#155a8a",   // deeper blue
  "unmanaged-switch": "#0e4870",   // darkest blue
  firewall:           "#155a8a",
  server:             "#4a9ae0",   // steel blue
  nas:                "#4a9ae0",
  workstation:        "#42b86a",   // green
  pc:                 "#42b86a",
  laptop:             "#42b86a",
  iot:                "#e8c517",   // yellow
  camera:             "#e8c517",
  printer:            "#e8c517",
  phone:              "#8855cc",   // purple
  tablet:             "#8855cc",
  container:          "#20a8c0",   // cyan
  vm:                 "#7068cc",   // indigo-violet
  ap:                 "#2ab8a0",   // teal
  unknown:            "#374e63",   // cool blue-gray
};

const NODE_SIZES = {
  router: 44, gateway: 44, modem: 42, switch: 40, "unmanaged-switch": 38, firewall: 40, ups: 30, hub: 32, console: 30,
  server: 38, nas: 36,
  workstation: 32, pc: 32, laptop: 32,
  iot: 28, camera: 28, printer: 28, phone: 26, tablet: 26,
  container: 34, vm: 36, ap: 30,
  unknown: 28,
};

function nodeColor(type) { return NODE_COLORS[type] || NODE_COLORS.unknown; }
function nodeSize(type)  { return NODE_SIZES[type]  || NODE_SIZES.unknown; }

let cy = null;
let connectMode        = false;
let connectSource      = null;
let multiConnectMode   = false;
let multiConnectSource = null;
let multiConnectTargets = [];

function initGraph() {
  cy = cytoscape({
    container: document.getElementById("cy"),
    style: [
      {
        selector: "node",
        style: {
          "background-color": (ele) => nodeColor(ele.data("device_type")),
          label: (ele) => {
            const base = ele.data("label") || "";
            const badges = [];
            if (ele.data("is_dns"))  badges.push("DNS");
            if (ele.data("is_dhcp")) badges.push("DHCP");
            return badges.length ? base + "\n" + badges.join(" · ") : base;
          },
          color:                "#e8e3de",
          "text-valign":        "bottom",
          "text-halign":        "center",
          "font-family":        "'JetBrains Mono', 'Cascadia Code', ui-monospace, monospace",
          "font-size":          "10px",
          "text-margin-y":      "5px",
          "text-outline-color": "#1a1714",
          "text-outline-width": "2px",
          width:  (ele) => nodeSize(ele.data("device_type")),
          height: (ele) => nodeSize(ele.data("device_type")),
          "border-width":   2,
          "border-color":   "#3c3530",
          "border-opacity": 0.9,
          "shadow-blur":     (ele) => ele.data("has_wifi") ? 14 : 0,
          "shadow-color":    "#42b86a",
          "shadow-opacity":  (ele) => ele.data("has_wifi") ? 0.65 : 0,
          "shadow-offset-x": 0,
          "shadow-offset-y": 0,
        },
      },
      {
        selector: "node.connect-src",
        style: { "border-color": "#e8c517", "border-width": 3, "border-opacity": 1 },
      },
      {
        selector: "node.connect-dst",
        style: { "border-color": "#42b86a", "border-width": 3, "border-opacity": 1 },
      },
      {
        selector: "node:selected",
        style: { "border-color": "#e8c517", "border-width": 3, "border-opacity": 1 },
      },
      // Base edge — white/neutral; VLAN colors applied via applyEdgeVlanStyle()
      {
        selector: "edge",
        style: {
          "line-color":             "#d4d0cc",
          "line-opacity":           0.75,
          width:                    2,
          "line-style":             "solid",
          "curve-style":            "bezier",
          "control-point-step-size": 10,  // tighter parallel-edge spread
          label: (ele) => ele.data("overlay_conn") ? "" : (ele.data("label") || ele.data("speed") || ""),
          "font-family":        "'JetBrains Mono', ui-monospace, monospace",
          "font-size":          "9px",
          color:                "#ffffff",
          "text-outline-color": "#1a1714",
          "text-outline-width": "2px",
          "text-rotation":      "autorotate",
        },
      },
      // Type selectors — only override line-style / width, not color
      { selector: "edge[type='wifi']",    style: { "line-style": "dashed", "line-dash-pattern": [6, 4] } },
      { selector: "edge[type='fiber']",   style: { "line-opacity": 0.85, width: 2.5 } },
      { selector: "edge[type='dac']",     style: { "line-style": "dashed", "line-dash-pattern": [10, 3], width: 2.5 } },
      { selector: "edge[type='virtual']", style: { "line-style": "dotted", "line-opacity": 0.55, width: 1.5 } },
      { selector: "edge[port_mode='trunk']",  style: { width: 3   } },
      { selector: "edge[port_mode='access']", style: { width: 1.5 } },
      // Overlay edges (pure visual, no label needed)
      { selector: "edge[overlay_conn]",   style: { label: "", "text-events": "no" } },
    ],
    layout:             { name: "grid" },
    userZoomingEnabled: true,
    userPanningEnabled: true,
    minZoom:            0.15,
    maxZoom:            5,
    wheelSensitivity:   0.2,   // finer, smoother wheel zoom (default 1 is coarse)
  });

  // Suppress native context menu using a position-based check (capture phase, before anything else).
  // Target-based checks (contains, querySelectorAll on canvas) fail when Cytoscape sets
  // pointer-events:none on canvas layers, causing e.target to resolve to document.body.
  document.addEventListener("contextmenu", function(e) {
    const cyEl = document.getElementById("cy");
    if (!cyEl) return;
    const r = cyEl.getBoundingClientRect();
    if (e.clientX >= r.left && e.clientX <= r.right &&
        e.clientY >= r.top  && e.clientY <= r.bottom) {
      e.preventDefault();
      e.stopImmediatePropagation();
    }
  }, true);
  cy.on("cxttapstart", e => { if (e.originalEvent) e.originalEvent.preventDefault(); });

  cy.on("tap", "node", (evt) => {
    hideCtxMenu();
    if (multiConnectMode)    handleMultiConnectTap(evt.target);
    else if (connectMode)    handleConnectTap(evt.target);
    else                     window.showHostDetail(evt.target.data("ip"));
  });

  // F-20: hovering a device shows the name the network reports, when it differs
  cy.on("mouseover", "node", (evt) => {
    const n = evt.target.data("net_hostname") || "";
    cy.container().title = n && n !== (evt.target.data("label") || "") ? `Network name: ${n}` : "";
  });
  cy.on("mouseout", "node", () => { cy.container().title = ""; });

  cy.on("cxttap", "node", (evt) => {
    if (connectMode || multiConnectMode) return;
    const node = evt.target;
    const ip   = node.data("ip");
    const rp   = evt.renderedPosition;
    const sid  = nodeSubnetId(ip);
    const snet = sid != null ? (window.subnets||[]).find(s => s.id === sid) : null;
    showCtxMenu(rp.x, rp.y, [
      { action: "edit",    label: "✎  Edit",    fn: () => window.openEditHost(ip) },
      { action: "analyze", label: "⬡  Analyze", fn: () => { window.showHostDetail(ip); setTimeout(() => window.analyzeHost(ip), 200); } },
      "---",
      ...(snet ? [{ action: "selsubnet", label: `◎  Select all in "${snet.name}"`, fn: () => selectNodesInSubnet(snet.id) }] : []),
      { action: "grid",    label: "⊞  Arrange selected in grid", fn: arrangeSelectedInGrid },
      "---",
      { action: "delete",  label: "✕  Delete host", fn: () => window.deleteHost(ip) },
    ]);
  });

  cy.on("cxttap", (evt) => {
    if (evt.target !== cy) return;
    if (connectMode || multiConnectMode) return;
    const rp = evt.renderedPosition;
    const hasSel = cy.$(':selected').filter('node').length > 1;
    const subnetItems = (window.subnets||[]).map(s => ({
      action: `sel_${s.id}`, label: `◎  Select "${s.name}" (${s.cidr})`,
      fn: () => selectNodesInSubnet(s.id),
    }));
    showCtxMenu(rp.x, rp.y, [
      { action: "unassigned", label: "◎  Select unassigned hosts", fn: selectUnassignedNodes },
      ...subnetItems,
      "---",
      ...(hasSel ? [{ action: "grid", label: "⊞  Arrange selected in grid", fn: arrangeSelectedInGrid }] : []),
      { action: "clear", label: "✕  Clear selection", fn: () => cy.$(':selected').unselect() },
    ]);
  });

  cy.on("tap", "edge", (evt) => {
    let tgt = evt.target;
    // If overlay edge, delegate to the main edge for correct data
    if (tgt.data("overlay_conn")) {
      const main = cy.getElementById(`e${tgt.data("connection_id")}`);
      if (main.length) tgt = main;
    }
    const d = tgt.data();
    if (d.connection_id) window.openEditConn(d.connection_id, tgt.id(), d);
  });

  cy.on("tap", (evt) => {
    if (evt.target !== cy) return;
    if (multiConnectMode) return;
    if (connectMode) clearConnectSource();
    else             window.hideHostDetail();
  });
}

// ── VLAN edge styling — parallel lines per VLAN ──────────────────────────────

function applyEdgeVlanStyle(edge) {
  const connId     = edge.data("connection_id");
  const portMode   = edge.data("port_mode");
  const vlans      = edge.data("vlans") || [];
  const taggedOnly = !!edge.data("tagged_only");

  // Remove old overlay edges for this connection
  if (connId != null) {
    cy.edges(`[overlay_conn="${connId}"]`).remove();
  }
  edge.removeStyle("line-color");

  if (!portMode) return;  // no port mode → keep default white

  if (portMode === "access") {
    if (vlans.length > 0) edge.style("line-color", vlans[0].color);
    return;
  }

  if (portMode === "trunk") {
    const src   = edge.data("source");
    const tgt   = edge.data("target");
    // Build ordered list of lines: native(null) first unless tagged-only
    const lines = taggedOnly ? [...vlans] : [null, ...vlans];
    if (!lines.length) return;

    // First line → style the main edge
    const first = lines[0];
    if (first === null) {
      edge.removeStyle("line-color");  // native = white
    } else {
      edge.style("line-color", first.color);
    }

    // Remaining lines → overlay edges (auto-paralleled by Cytoscape bezier)
    for (let i = 1; i < lines.length; i++) {
      const vlan = lines[i];
      const overlayEl = cy.add({
        group: "edges",
        data: {
          id:           `evlan_${connId}_${i}`,
          source:       src,
          target:       tgt,
          overlay_conn: String(connId),
          connection_id: connId,
        },
      });
      overlayEl.style({
        "line-color":   vlan ? vlan.color : "#d4d0cc",
        "line-opacity": 0.75,
        width:          2,
        label:          "",
      });
    }
  }
}

// ── Single connect mode ───────────────────────────────────────────────────────

function toggleConnectMode() {
  connectMode = !connectMode;
  const btn  = document.getElementById("connectBtn");
  const hint = document.getElementById("connectHint");
  const cyEl = document.getElementById("cy");

  if (connectMode) {
    if (multiConnectMode) toggleMultiConnectMode();
    btn.classList.add("btn-active-mode");
    btn.textContent = "◎ Link (on)";
    hint.classList.add("visible");
    hint.textContent = "Tap a device to start";
    cyEl.classList.add("connect-mode");
  } else {
    btn.classList.remove("btn-active-mode");
    btn.textContent = "◎ Link";
    hint.classList.remove("visible");
    cyEl.classList.remove("connect-mode");
    clearConnectSource();
  }
}

function clearConnectSource() {
  if (connectSource) {
    cy.getElementById(connectSource).removeClass("connect-src");
    connectSource = null;
  }
  const hint = document.getElementById("connectHint");
  if (connectMode && hint) hint.textContent = "Tap a device to start";
}

// Press Escape to leave link / multi-link mode (unless a dialog is open).
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || document.querySelector(".modal-overlay.open")) return;
  if (connectMode)           { toggleConnectMode();      e.preventDefault(); }
  else if (multiConnectMode) { toggleMultiConnectMode(); e.preventDefault(); }
});

function handleConnectTap(node) {
  const ip = node.data("ip");
  if (!connectSource) {
    connectSource = ip;
    node.addClass("connect-src");
    const hint = document.getElementById("connectHint");
    if (hint) hint.textContent = `${ip} → tap destination`;
    return;
  }
  if (connectSource === ip) { clearConnectSource(); return; }

  document.getElementById("connSrc").textContent = connectSource;
  document.getElementById("connDst").textContent = ip;
  document.getElementById("connDstHidden").value = ip;
  document.getElementById("connLabel").value    = "";
  document.getElementById("connType").value     = "wired";
  document.getElementById("connPortMode").value = "";
  document.getElementById("connSpeed").value    = "";
  if (typeof updateConnVlans === "function") updateConnVlans("connVlanSection", "");
  document.getElementById("connModal").classList.add("open");
  clearConnectSource();
}

async function saveConnection() {
  const src      = document.getElementById("connSrc").textContent;
  const dst      = document.getElementById("connDstHidden").value;
  const type     = document.getElementById("connType").value;
  const label    = document.getElementById("connLabel").value.trim();
  const portMode = document.getElementById("connPortMode").value || null;
  const speed      = document.getElementById("connSpeed").value || null;
  const vlanIds    = typeof getSelectedVlanIds === "function" ? getSelectedVlanIds("connVlanSection") : [];
  const taggedOnly = typeof getTaggedOnly === "function" ? getTaggedOnly("connVlanSection") : false;
  try {
    const r = await fetch("/api/connections", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ src_ip: src, dst_ip: dst, type, label, port_mode: portMode,
                             speed, tagged_only: taggedOnly, vlan_ids: vlanIds }),
    });
    if (!r.ok) throw new Error(await r.text());
    const conn = await r.json();
    const edgeEl = cy.add({ group: "edges", data: {
      id: `e${conn.id}`, source: src, target: dst,
      type, label, port_mode: portMode || "", speed: speed || "",
      tagged_only: taggedOnly, vlans: conn.vlans || [], connection_id: conn.id,
    }});
    applyEdgeVlanStyle(edgeEl);
    closeConnModal();
  } catch (e) { tell("Couldn't add the link", e.message); }
}

function closeConnModal() {
  document.getElementById("connModal").classList.remove("open");
}

// ── Multi-connect mode ────────────────────────────────────────────────────────

function toggleMultiConnectMode() {
  multiConnectMode = !multiConnectMode;
  const btn        = document.getElementById("multiConnBtn");
  const confirmBtn = document.getElementById("multiConfirmBtn");
  const hint       = document.getElementById("connectHint");
  const cyEl       = document.getElementById("cy");

  if (multiConnectMode) {
    if (connectMode) toggleConnectMode();
    btn.classList.add("btn-active-mode");
    btn.textContent = "⊕ Multi-Link (on)";
    hint.classList.add("visible");
    hint.textContent = "Tap source device";
    cyEl.classList.add("connect-mode");
  } else {
    btn.classList.remove("btn-active-mode");
    btn.textContent = "⊕ Multi-Link";
    confirmBtn.style.display = "none";
    hint.classList.remove("visible");
    cyEl.classList.remove("connect-mode");
    clearMultiConnect();
  }
}

function clearMultiConnect() {
  if (multiConnectSource) {
    cy.getElementById(multiConnectSource).removeClass("connect-src");
    multiConnectSource = null;
  }
  multiConnectTargets.forEach(ip => cy.getElementById(ip).removeClass("connect-dst"));
  multiConnectTargets = [];
  document.getElementById("multiConfirmBtn").style.display = "none";
}

function handleMultiConnectTap(node) {
  const ip   = node.data("ip");
  const hint = document.getElementById("connectHint");

  if (!multiConnectSource) {
    multiConnectSource = ip;
    node.addClass("connect-src");
    if (hint) hint.textContent = `${ip} → tap targets`;
    return;
  }
  if (ip === multiConnectSource) {
    clearMultiConnect();
    if (hint) hint.textContent = "Tap source device";
    return;
  }

  const idx = multiConnectTargets.indexOf(ip);
  if (idx >= 0) {
    multiConnectTargets.splice(idx, 1);
    node.removeClass("connect-dst");
  } else {
    multiConnectTargets.push(ip);
    node.addClass("connect-dst");
  }

  const n = multiConnectTargets.length;
  const confirmBtn = document.getElementById("multiConfirmBtn");
  if (n > 0) {
    confirmBtn.style.display = "";
    confirmBtn.textContent = `Link (${n})`;
    if (hint) hint.textContent = `${multiConnectSource} → ${n} target${n > 1 ? "s" : ""} selected`;
  } else {
    confirmBtn.style.display = "none";
    if (hint) hint.textContent = `${multiConnectSource} → tap targets`;
  }
}

function openMultiConnModal() {
  if (!multiConnectSource || !multiConnectTargets.length) return;
  document.getElementById("multiConnSrc").textContent = multiConnectSource;
  document.getElementById("multiConnTargetList").innerHTML =
    multiConnectTargets.map(ip => `<span class="port-badge mono">${escHtml(ip)}</span>`).join("");
  document.getElementById("multiConnType").value     = "wired";
  document.getElementById("multiConnPortMode").value = "";
  document.getElementById("multiConnLabel").value    = "";
  document.getElementById("multiConnSpeed").value    = "";
  if (typeof updateConnVlans === "function") updateConnVlans("multiConnVlanSection", "");
  document.getElementById("multiConnModal").classList.add("open");
}

function closeMultiConnModal() {
  document.getElementById("multiConnModal").classList.remove("open");
}

async function saveMultiConnections() {
  const src      = document.getElementById("multiConnSrc").textContent;
  const type     = document.getElementById("multiConnType").value;
  const portMode = document.getElementById("multiConnPortMode").value || null;
  const label    = document.getElementById("multiConnLabel").value.trim();
  const speed      = document.getElementById("multiConnSpeed").value || null;
  const vlanIds    = typeof getSelectedVlanIds === "function" ? getSelectedVlanIds("multiConnVlanSection") : [];
  const taggedOnly = typeof getTaggedOnly === "function" ? getTaggedOnly("multiConnVlanSection") : false;
  const targets    = [...multiConnectTargets];
  const errors     = [];

  for (const dst of targets) {
    try {
      const r = await fetch("/api/connections", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ src_ip: src, dst_ip: dst, type, label, port_mode: portMode,
                               speed, tagged_only: taggedOnly, vlan_ids: vlanIds }),
      });
      if (!r.ok) {
        const txt = await r.text();
        if (!txt.includes("UNIQUE")) errors.push(`${dst}: ${txt}`);
        continue;
      }
      const conn = await r.json();
      const edgeEl = cy.add({ group: "edges", data: {
        id: `e${conn.id}`, source: src, target: dst,
        type, label, port_mode: portMode || "", speed: speed || "",
        tagged_only: taggedOnly, vlans: conn.vlans || [], connection_id: conn.id,
      }});
      applyEdgeVlanStyle(edgeEl);
    } catch (e) { errors.push(`${dst}: ${e.message}`); }
  }

  closeMultiConnModal();
  clearMultiConnect();
  if (multiConnectMode) toggleMultiConnectMode();
  if (errors.length) tell("Some links couldn't be added", errors.join("\n"));
}

// ── Layout persistence ────────────────────────────────────────────────────────

// ── IP / CIDR utilities ───────────────────────────────────────────────────────

function ipToInt(ip) {
  return ip.split(".").reduce((acc, o) => (acc << 8) | parseInt(o, 10), 0) >>> 0;
}
function ipInCidr(ip, cidr) {
  try {
    const [net, bits] = cidr.split("/");
    const mask = bits === "32" ? 0xFFFFFFFF : (~0 << (32 - parseInt(bits))) >>> 0;
    return (ipToInt(ip) & mask) === (ipToInt(net) & mask);
  } catch { return false; }
}
function nodeSubnetId(nodeIp) {
  if (!window.subnets) return null;
  const s = window.subnets.find(s => ipInCidr(nodeIp, s.cidr));
  return s ? s.id : null;
}

// ── Subnet visibility ─────────────────────────────────────────────────────────

function applySubnetVisibility() {
  if (!cy) return;
  cy.nodes().forEach(n => {
    const ip = n.data("ip") || "";
    if (ip.startsWith("node-")) { n.show(); return; }
    const sid = nodeSubnetId(ip);
    // Node is in a hidden subnet → hide; also hide its non-overlay edges
    if (sid != null && hiddenSubnets.has(sid)) {
      n.hide();
      n.connectedEdges().not("[overlay_conn]").hide();
    } else {
      n.show();
      // Only show edges whose BOTH endpoints are visible
      n.connectedEdges().not("[overlay_conn]").forEach(e => {
        const src = cy.getElementById(e.data("source"));
        const tgt = cy.getElementById(e.data("target"));
        if (!src.hidden() && !tgt.hidden()) e.show();
      });
    }
  });
}

// ── Grid arrange ──────────────────────────────────────────────────────────────

function arrangeSelectedInGrid(spacing = 90) {
  const sel = cy.$(':selected').filter('node').not('[overlay_conn]');
  if (sel.length < 2) { showToast("Select at least 2 devices first."); return; }
  const before = _spots();
  const n    = sel.length;
  const cols = Math.ceil(Math.sqrt(n));
  // Centroid of current positions
  let cx = 0, cy_ = 0;
  sel.forEach(node => { cx += node.position("x"); cy_ += node.position("y"); });
  cx /= n; cy_ /= n;
  const startX = cx - ((cols - 1) * spacing) / 2;
  const startY = cy_ - (Math.ceil(n / cols) - 1) * spacing / 2;
  sel.forEach((node, i) => {
    node.position({ x: startX + (i % cols) * spacing, y: startY + Math.floor(i / cols) * spacing });
  });
  _recordMove(before);
}

// ── Context menu ──────────────────────────────────────────────────────────────

let _ctxMenu = null;
function _ensureCtxMenu() {
  if (_ctxMenu) return _ctxMenu;
  _ctxMenu = document.createElement("div");
  _ctxMenu.id = "cyContextMenu";
  _ctxMenu.className = "cy-context-menu";
  document.body.appendChild(_ctxMenu);
  document.addEventListener("mousedown", e => {
    if (_ctxMenu && !_ctxMenu.contains(e.target)) hideCtxMenu();
  });
  return _ctxMenu;
}

function showCtxMenu(x, y, items) {
  const menu = _ensureCtxMenu();
  menu.innerHTML = items.map(item =>
    item === "---"
      ? `<div class="ctx-sep"></div>`
      : `<button class="ctx-item" data-action="${escHtml(item.action)}">${escHtml(item.label)}</button>`
  ).join("");
  menu.querySelectorAll(".ctx-item").forEach(btn => {
    const item = items.find(i => i !== "---" && i.action === btn.dataset.action);
    if (item) btn.addEventListener("click", () => { hideCtxMenu(); item.fn(); });
  });
  // Position — keep inside viewport
  menu.style.display = "block";
  const vw = window.innerWidth, vh = window.innerHeight;
  const mw = menu.offsetWidth, mh = menu.offsetHeight;
  menu.style.left = (x + mw > vw ? x - mw : x) + "px";
  menu.style.top  = (y + mh > vh ? y - mh : y) + "px";
}

function hideCtxMenu() {
  if (_ctxMenu) _ctxMenu.style.display = "none";
}

const LAYOUT_KEY   = "boltarr:layout";     // before F-46 the layout lived here; now only read once, see _offerOldLayout
const VIEWPORT_KEY = "boltarr:viewport";   // zoom and scroll stay per browser

let _vpTimer = null;
function saveViewportLocally() {
  localStorage.setItem(VIEWPORT_KEY, JSON.stringify({ pan: cy.pan(), zoom: cy.zoom() }));
}
function _scheduleVpSave() {
  clearTimeout(_vpTimer);
  _vpTimer = setTimeout(saveViewportLocally, 250);
}

// This browser's last view of the map. A browser that has none yet (new device, cleared
// site data) sees the whole map, not a corner of it at 100%.
function restoreViewport() {
  try {
    const vp = JSON.parse(localStorage.getItem(VIEWPORT_KEY) || "null");
    if (vp && vp.pan && vp.zoom) {
      cy.zoom(vp.zoom);
      cy.pan(vp.pan);
      return;
    }
  } catch {}
  if (cy.width() > 0 && cy.height() > 0) cy.fit(undefined, 40);   // only when the map is on screen
}

// ── Map positions (F-46) ──────────────────────────────────────────────────────
// Every move is saved to Boltarr on its own, a moment after you let go, so every
// browser, device and backup shows the same map. The last 20 moves can be undone
// with ↶ Undo or Ctrl+Z (⌘Z); an undo is saved too.

const UNDO_MAX = 20;
let _undo = [];             // per move: { id: {x, y} } where the moved devices were before
let _grabbed = null;        // every device's spot when a drag started
let _freeTimer = null;
let _pendingPos = {};       // moved, not saved yet
let _saveTimer = null;
let _saveFailing = false;

function _spots() {
  const p = {};
  cy.nodes().forEach(n => { p[n.id()] = { ...n.position() }; });
  return p;
}

// A move ended: remember where the moved devices were (for Undo) and save where they are now
function _recordMove(before) {
  const old = {}, now = {};
  cy.nodes().forEach(n => {
    const b = before[n.id()], p = n.position();
    if (b && (Math.abs(b.x - p.x) > 0.5 || Math.abs(b.y - p.y) > 0.5)) { old[n.id()] = b; now[n.id()] = { ...p }; }
  });
  if (!Object.keys(old).length) return;
  _undo.push(old);
  if (_undo.length > UNDO_MAX) _undo.shift();
  _updateUndoBtn();
  _queueSave(now);
}

function _onGrab() { if (!_grabbed) _grabbed = _spots(); }
// One drag of several selected devices frees each of them: count it as one move
function _onFree() {
  clearTimeout(_freeTimer);
  _freeTimer = setTimeout(() => { if (_grabbed) { const b = _grabbed; _grabbed = null; _recordMove(b); } }, 0);
}

function undoMove() {
  const old = _undo.pop();
  if (!old) return;
  const back = {};
  Object.entries(old).forEach(([id, p]) => {
    const n = cy.getElementById(id);
    if (n.nonempty()) { n.position(p); back[id] = p; }   // a device deleted since is skipped
  });
  _updateUndoBtn();
  _queueSave(back);
}

function _updateUndoBtn() {
  const b = document.getElementById("undoMoveBtn");
  if (b) b.disabled = !_undo.length;
}

// Ctrl+Z / ⌘Z on the map. Typing in a box or an open window keeps its own undo.
document.addEventListener("keydown", e => {
  if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey || (e.key || "").toLowerCase() !== "z") return;
  if (!document.getElementById("panel-topology")?.classList.contains("active")) return;
  if (document.querySelector(".modal-overlay.open")) return;
  const t = e.target;
  if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
  if (!_undo.length) return;
  e.preventDefault();
  undoMove();
});

function _queueSave(positions) {
  Object.assign(_pendingPos, positions);
  clearTimeout(_saveTimer);
  _saveTimer = setTimeout(_flushSave, 800);
}

async function _flushSave() {
  clearTimeout(_saveTimer);
  const positions = _pendingPos;
  if (!Object.keys(positions).length) return;
  _pendingPos = {};
  try {
    const r = await fetch("/api/layout", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ positions }),
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    if (_saveFailing) { _saveFailing = false; showToast("Map layout saved."); }
  } catch {
    _pendingPos = { ...positions, ..._pendingPos };   // newer moves win; try again shortly
    if (!_saveFailing) {
      _saveFailing = true;
      showToast("Couldn't save the map layout. Boltarr keeps trying; check the connection.", 10000);
    }
    _saveTimer = setTimeout(_flushSave, 15000);
  }
}

// Leaving the page just after a move: still send it
window.addEventListener("pagehide", () => {
  if (!Object.keys(_pendingPos).length) return;
  fetch("/api/layout", { method: "PUT", keepalive: true, headers: { "Content-Type": "application/json" },
                         body: JSON.stringify({ positions: _pendingPos }) }).catch(() => {});
});

// Before F-46 a layout stayed in the browser until Save Layout. If this browser still
// holds spots Boltarr doesn't have, ask once. Never overwrite quietly: an old browser's
// copy could undo a newer layout saved from somewhere else.
function _offerOldLayout(dbPos) {
  let local = null;
  try { local = JSON.parse(localStorage.getItem(LAYOUT_KEY) || "null"); } catch {}
  if (!local || typeof local !== "object") return;
  const forget = () => { try { localStorage.removeItem(LAYOUT_KEY); } catch {} };
  const differ = Object.entries(local).filter(([id, p]) =>
    p && Number.isFinite(p.x) && Number.isFinite(p.y) && cy.getElementById(id).nonempty() &&
    (!dbPos[id] || Math.abs(dbPos[id].x - p.x) > 1 || Math.abs(dbPos[id].y - p.y) > 1));
  if (!differ.length) { forget(); return; }
  askConfirm("Save this browser's map layout?", {
    text: "This browser has a map layout that isn't saved in Boltarr. Save it, so every browser, device and backup shows it?\n\nCancel keeps the layout Boltarr already has.",
    button: "Save it",
  }).then(ok => {
    forget();
    if (!ok) return;
    const before = _spots();
    differ.forEach(([id, p]) => cy.getElementById(id).position({ x: p.x, y: p.y }));
    _recordMove(before);   // can be undone like any move
  });
}

function _dbSpots(nodes) {
  const dbPos = {};
  (nodes || []).forEach(n => {
    if (n.data.pos_x != null && n.data.pos_y != null)
      dbPos[n.data.id] = { x: n.data.pos_x, y: n.data.pos_y };
  });
  return dbPos;
}

function restoreLayout(dbNodes) {
  try {
    const dbPos = _dbSpots(dbNodes);
    _offerOldLayout(dbPos);
    if (!Object.keys(dbPos).length) return false;
    const unplaced = [];
    cy.nodes().forEach(n => {
      const p = dbPos[n.id()];
      if (p) n.position(p); else unplaced.push(n);
    });
    placeUnpositioned(unplaced);
    restoreViewport();
    return true;
  } catch { return false; }
}

// F-42: devices with no saved spot (new since the layout was saved) used to pile
// up at one point. Put each next to a connected device that has a spot, else in
// a tidy row under the map.
function placeUnpositioned(nodes) {
  if (!nodes || !nodes.length) return;
  const todo = new Set(nodes.map(n => n.id()));
  const placedIds = new Set(cy.nodes().map(n => n.id()).filter(id => !todo.has(id)));
  const bb = placedIds.size ? cy.nodes().filter(n => placedIds.has(n.id())).boundingBox()
                            : { x1: 0, y1: 0, x2: 0, y2: 0 };
  const around = {};                       // per anchor: how many were put next to it
  const rest = [];
  nodes.forEach(n => {
    const anchor = n.neighborhood("node").filter(m => placedIds.has(m.id()))[0];
    if (anchor) {
      const k = around[anchor.id()] = (around[anchor.id()] || 0) + 1;
      const angle = k * 2.4, r = 90 + 25 * Math.floor(k / 6);
      const a = anchor.position();
      n.position({ x: a.x + r * Math.cos(angle), y: a.y + r * Math.sin(angle) });
    } else rest.push(n);
  });
  const cols = Math.max(4, Math.ceil(Math.sqrt(rest.length)));
  rest.forEach((n, i) => n.position({ x: bb.x1 + (i % cols) * 110, y: bb.y2 + 110 + Math.floor(i / cols) * 100 }));
  const picked = {};
  nodes.forEach(n => { picked[n.id()] = { ...n.position() }; });
  _queueSave(picked);      // saved (not an undo step), so every browser puts them in the same spot
}

// ── Render ────────────────────────────────────────────────────────────────────

function renderGraph(nodes, edges) {
  if (!cy) initGraph();

  const incomingNodes = new Set(nodes.map(n => n.data.id));
  const incomingEdges = new Set((edges||[]).map(e => e.data.id));

  // Purge all overlay edges first; applyEdgeVlanStyle recreates them
  cy.edges("[overlay_conn]").remove();

  cy.nodes().forEach(n => { if (!incomingNodes.has(n.id())) cy.remove(n); });
  cy.edges().forEach(e => { if (!incomingEdges.has(e.id())) cy.remove(e); });

  const wasEmpty = cy.nodes().length === 0 && nodes.length > 0;
  const added = [];

  nodes.forEach(n => {
    const ex = cy.getElementById(n.data.id);
    if (ex.length) ex.data(n.data);
    else added.push(cy.add({ group: "nodes", data: n.data }));
  });

  (edges||[]).forEach(e => {
    const ex = cy.getElementById(e.data.id);
    if (ex.length) {
      ex.data(e.data);
      applyEdgeVlanStyle(ex);
    } else {
      cy.add({ group: "edges", data: e.data });
      applyEdgeVlanStyle(cy.getElementById(e.data.id));
    }
  });

  if (!wasEmpty && added.length) {
    // found by a scan while the map was open: give them a spot, not the corner
    placeUnpositioned(added.filter(n => {
      const p = n.data("pos_x") != null && n.data("pos_y") != null ? { x: n.data("pos_x"), y: n.data("pos_y") } : null;
      if (p) n.position(p);
      return !p;
    }));
  }

  if (wasEmpty) {
    const hadSaved = restoreLayout(nodes);
    if (!hadSaved) {
      cy.one("layoutstop", () => _queueSave(_spots()));   // the first layout is saved, so every browser shows the same one
      cy.layout({
        name:             "cose",
        animate:          true,
        animationDuration: 700,
        nodeRepulsion:    () => 12000,
        idealEdgeLength:  () => 130,
        padding:          60,
      }).run();
    }
  }

  cy.off("grab").on("grab", "node", _onGrab);
  cy.off("free").on("free", "node", _onFree);
  cy.off("viewport").on("viewport", _scheduleVpSave);

  applySubnetVisibility();
}

function selectNodesInSubnet(subnetId) {
  const s = (window.subnets||[]).find(s => s.id === subnetId);
  if (!s) return;
  cy.$(':selected').unselect();
  cy.nodes().forEach(n => {
    if (!n.data("ip").startsWith("node-") && ipInCidr(n.data("ip"), s.cidr)) n.select();
  });
}

function selectUnassignedNodes() {
  cy.$(':selected').unselect();
  cy.nodes().forEach(n => {
    const ip = n.data("ip");
    if (ip.startsWith("node-")) return;
    if (nodeSubnetId(ip) === null) n.select();
  });
}
