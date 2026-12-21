// Column widths and narrow screens (F-12, S-17).
//
// Every column has a width it normally needs (px). You can make a column wider or
// narrower: drag the line on its right edge (with a mouse), double-click that line to
// fit the column to its content, use the arrow keys on it, or use Columns ▾ → Column
// widths… (Narrower / Wider; works on phones too). A width is kept as a scale of the
// normal width (Vendor 1.4×), so it means the same on every screen; your choices live in
// Boltarr (colStore, app/levels.js) and follow you to every device.
//
// The table gets table-layout: fixed with those widths; the last column you can see
// fills whatever room is left (Notes on Hosts, URL on Services…), so every other column,
// names included, has a width you can set and the table still fills the screen. On a narrow screen the least useful columns hide until the table
// fits. A column pinned in Columns ▾ (📌) never auto-hides, and with a mouse a column
// whose width you set counts as pinned too (on a phone it doesn't, so a width set on a
// big screen never brings back sideways scrolling). Cells stay on one line and end in
// "…"; hovering a cut-off cell shows its full text.

(function () {
  const TABLES = {
    hostsTable: {
      menu: "colMenu", hiddenKey: "boltarr.hostsHiddenCols", pinKey: "boltarr.hostsPinnedCols",
      prefix: "hide-",
      // th selector per column key, and the width it needs
      cols: { check: [".td-check", 34], ip: [".td-ip", 180], host: [".col-host", 140], netname: [".col-netname", 190], mac: [".col-mac", 150],
              vendor: [".col-vendor", 160], type: [".col-type", 170], os: [".col-os", 160],
              ports: [".col-ports", 190], seen: [".col-seen", 130], notes: [".col-notes", 180] },
      order: ["netname", "os", "vendor", "notes", "ports", "mac", "seen", "type"],   // first to hide → last
      fixed: ["check"],                                                  // no width control
    },
    servicesTable: {
      menu: "svcColMenu", hiddenKey: "boltarr.svcHiddenCols", pinKey: "boltarr.svcPinnedCols",
      prefix: "hide-svc-",
      cols: { check: [".td-check", 34], icon: [".col-svc-icon", 52], name: [".col-svc-name", 220],
              host: [".col-svc-host", 160], ps: [".col-svc-ps", 190], mon: [".col-svc-mon", 112],   // switch + "PAUSED"
              pub: [".col-svc-pub", 80], url: [".col-svc-url", 200] },
      order: ["icon", "url", "pub", "mon", "ps"],
      fixed: ["check", "icon"],
    },
    subnetsTable: {
      menu: "subColMenu", menuBtn: "subColMenuBtn", hiddenKey: "boltarr.subnetsHiddenCols", pinKey: "boltarr.subnetsPinnedCols",
      prefix: "hide-sub-",
      // the four that never hide (Name, Hosts, Map, Scan + ⋮) fit a 360px phone
      cols: { name: [".col-sub-name", 124], cidr: [".col-sub-cidr", 150], pool: [".col-sub-pool", 300],
              hosts: [".col-sub-hosts", 70], scan: [".col-sub-scan", 160], map: [".col-sub-map", 44], act: [".col-sub-act", 120] },
      order: ["pool", "scan", "cidr"],
      fixed: ["map", "act"],
      labels: { name: "Name", cidr: "CIDR", pool: "DHCP pool", hosts: "Hosts", scan: "Last scan" },
    },
    iphTable: {
      menu: "iphColMenu", menuBtn: "iphColMenuBtn", hiddenKey: "boltarr.iphHiddenCols", pinKey: "boltarr.iphPinnedCols",
      prefix: "hide-iph-",
      cols: { status: [".col-iph-status", 86], ip: [".col-iph-ip", 120], seen: [".col-iph-seen", 110], host: [".col-iph-host", 140],
              mac: [".col-iph-mac", 150], vendor: [".col-iph-vendor", 150], first: [".col-iph-first", 130], notes: [".col-iph-notes", 160] },
      order: ["notes", "first", "vendor", "mac", "seen"],
      fixed: [],
      labels: { status: "Status", ip: "IP", seen: "Last seen", host: "Hostname", mac: "MAC", vendor: "Vendor", first: "First seen", notes: "Notes" },
    },
  };
  const MIN = 0.5, MAX = 3, STEP = 0.1;
  const store = () => (typeof colStore !== "undefined" ? colStore : null);
  const load = k => (store() ? colStore.list(k) : []);
  const save = (k, v) => store() && colStore.save(k, v);
  const widths = id => (store() ? colStore.widths(id) : {});
  const fine = () => !!(window.matchMedia && matchMedia("(hover: hover) and (pointer: fine)").matches);
  const round = s => Math.round(Math.min(MAX, Math.max(MIN, s)) * 100) / 100;   // steps of 1 %, so a moved line lands where you left it
  const autoHidden = {};

  const resizable = id => { const c = TABLES[id]; return Object.keys(c.cols).filter(k => k !== "check" && !c.fixed.includes(k)); };
  const fillerNow = {};          // per table: the last column you can see, which fills the rest
  const scaleOf = (id, k) => widths(id)[k] || 1;
  const widthOf = (id, k) => Math.round(TABLES[id].cols[k][1] * (TABLES[id].fixed.includes(k) || k === "check" ? 1 : scaleOf(id, k)));
  function labelOf(id, k) {
    const c = TABLES[id];
    if (c.labels && c.labels[k]) return c.labels[k];
    const named = document.querySelector(`#${c.menu} .cm-row[data-col="${k}"] .cm-name`);
    const l = !named && document.querySelector(`#${c.menu} input[data-col="${k}"]`)?.parentElement;
    const t = named ? named.textContent.trim() : l ? [...l.childNodes].filter(n => n.nodeType === 3).map(n => n.textContent).join("").trim() : "";
    return t || document.querySelector(`#${id} thead th${c.cols[k][0]}`)?.textContent.replace(/[▲▼↕]/g, "").trim() || k;
  }
  // Explicit pins, plus (with a mouse) the columns you set a width for
  const pinsOf = id => [...new Set([...load(TABLES[id].pinKey), ...(fine() ? Object.keys(widths(id)) : [])])];

  function fit(id) {
    const cfg = TABLES[id], table = document.getElementById(id);
    const wrap = table && table.parentElement;
    if (!wrap || !wrap.clientWidth) return;            // tab not visible: refit when it shows
    const cs = getComputedStyle(wrap);
    const avail = wrap.clientWidth - (parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0);
    const leveled = typeof _LEVEL_COLS !== "undefined" && _LEVEL_COLS[id] && window.hiddenColsFor;
    const hidden = leveled ? hiddenColsFor(id) : load(cfg.hiddenKey), pinned = pinsOf(id);
    const shown = Object.keys(cfg.cols).filter(k => !hidden.includes(k));
    let need = shown.reduce((a, k) => a + widthOf(id, k), 0);
    const auto = [];
    for (const k of cfg.order) {
      if (need <= avail + 4) break;                    // a few px of rounding never hides a column
      if (shown.includes(k) && !pinned.includes(k)) { auto.push(k); need -= widthOf(id, k); }
    }
    autoHidden[id] = auto;
    Object.keys(cfg.cols).forEach(k => table.classList.toggle("auto-" + k, auto.includes(k)));
    const vis = shown.filter(k => !auto.includes(k));
    const filler = [...vis].reverse().find(k => resizable(id).includes(k));
    fillerNow[id] = filler;
    if (filler) need += cfg.cols[filler][1] - widthOf(id, filler);   // it needs only its normal width; it gets the rest
    table.style.minWidth = need + "px";                 // pinned columns that don't fit → scroll sideways
    for (const k of Object.keys(cfg.cols)) {
      const th = table.querySelector(`thead th${cfg.cols[k][0]}`);
      if (th) th.style.width = k === filler ? "" : widthOf(id, k) + "px";
    }
    // The line on a column's right edge sits between it and the next column you can see
    vis.forEach((k, i) => {
      const h = table.querySelector(`thead th${cfg.cols[k][0]} > .col-resize`);
      if (!h) return;
      const r = vis[i + 1];
      const ok = r && canChange(id, k);
      h.hidden = !ok;
      if (!ok) return;
      h.dataset.l = k; h.dataset.r = r;
      h.setAttribute("aria-label", `Width of ${labelOf(id, k)} (the line between ${labelOf(id, k)} and ${labelOf(id, r)})`);
      const pct = Math.round(scaleOf(id, k) * 100);
      h.setAttribute("aria-valuenow", pct);
      h.setAttribute("aria-valuetext", `${labelOf(id, k)} ${pct}%`);
    });
    syncMenu(id);
  }

  const canChange = (id, k) => resizable(id).includes(k) && k !== fillerNow[id];

  function setScale(id, k, s) {
    const w = widths(id);
    s = round(s);
    if (s === 1) delete w[k]; else w[k] = s;
    store() && colStore.setWidths(id, w);
    fit(id);
    say(id, `${labelOf(id, k)} ${Math.round(s * 100)}%`);
  }
  // One spoken line per menu (screen readers), e.g. "MAC 120%"
  const say = (id, text) => { const el = document.querySelector(`#${TABLES[id].menu} .cm-status`); if (el) el.textContent = text; };

  function syncMenu(id) {
    const cfg = TABLES[id], menu = document.getElementById(cfg.menu);
    if (!menu) return;
    const explicit = load(cfg.pinKey), sized = fine() ? Object.keys(widths(id)) : [], auto = autoHidden[id] || [];
    menu.querySelectorAll(".cm-row").forEach(row => {
      const k = row.dataset.col, pin = row.querySelector(".col-pin"), note = row.querySelector(".cm-note");
      const off = auto.includes(k);
      row.classList.toggle("auto-hidden", off);
      if (note) note.textContent = off ? "hidden: no room" : "";
      if (pin) {
        const bySize = sized.includes(k) && !explicit.includes(k), on = explicit.includes(k) || bySize;
        pin.classList.toggle("on", on);
        pin.setAttribute("aria-pressed", on ? "true" : "false");
        pin.title = bySize ? "Pinned because you set its width. Put it back to 100% to let it hide."
                  : on ? "Pinned: always shown (unpin to let it hide on narrow screens)"
                       : "Pin: always show, even on narrow screens";
      }
      row.classList.toggle("is-filler", k === fillerNow[id]);
      const val = row.querySelector(".cw-val");
      if (val) {
        const sc = scaleOf(id, k);
        val.textContent = Math.round(sc * 100) + "%";
        val.classList.toggle("changed", sc !== 1);
        const minus = row.querySelector("[data-cw='-']"), plus = row.querySelector("[data-cw='+']");
        minus.setAttribute("aria-disabled", sc <= MIN ? "true" : "false");   // stays focusable at the limit
        plus.setAttribute("aria-disabled", sc >= MAX ? "true" : "false");
      }
    });
    const reset = menu.querySelector(".cw-reset");
    if (reset) reset.setAttribute("aria-disabled", Object.keys(widths(id)).length ? "false" : "true");
  }

  // How wide a column's content is: the widest cell (first 300 rows) or the header
  function contentWidth(id, k) {
    const cfg = TABLES[id], table = document.getElementById(id);
    const th = table.querySelector(`thead th${cfg.cols[k][0]}`);
    if (!th) return 0;
    const i = th.cellIndex;
    let need = natural(th);
    [...table.tBodies[0].rows].slice(0, 300).forEach(r => {
      const td = r.cells[i];
      if (td && r.cells.length === th.parentElement.cells.length) need = Math.max(need, natural(td));
    });
    return Math.ceil(need) + 2;
  }
  // The width a cell's content needs on one line (a cut-off cell can't tell by itself:
  // it's only ever as wide as its column), plus the cell's own padding
  function natural(cell) {
    const box = document.createElement("div");
    box.style.cssText = "display:inline-block;width:max-content;white-space:nowrap";
    while (cell.firstChild) box.appendChild(cell.firstChild);
    cell.appendChild(box);
    const w = box.getBoundingClientRect().width;
    while (box.firstChild) cell.insertBefore(box.firstChild, box);
    box.remove();
    const cs = getComputedStyle(cell);
    return w + (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
  }
  function fitToContent(id, k) { setScale(id, k, contentWidth(id, k) / TABLES[id].cols[k][1]); }

  // A line between two columns. Moving it changes only the column on its left; the
  // columns to its right slide along and the last column (which fills the rest) gives or
  // takes the room. So the line follows the mouse, and squeezing every column packs them
  // all to the left. The last column never gets narrower than its normal width:
  // otherwise another column would have to hide to make room.
  function lineRange(id, l, wl) {
    const c = TABLES[id].cols, f = fillerNow[id], table = document.getElementById(id);
    const thF = f && table.querySelector(`thead th${c[f][0]}`);
    const wf = thF ? (thF.getBoundingClientRect().width || c[f][1]) : Infinity;
    const lo = c[l][1] * MIN - wl;
    const hi = Math.min(c[l][1] * MAX - wl, f ? wf - c[f][1] : Infinity);
    return [Math.min(lo, 0), Math.max(hi, 0)];
  }
  function lineState(id, h) {
    const cfg = TABLES[id], table = document.getElementById(id), l = h.dataset.l;
    const thL = table.querySelector(`thead th${cfg.cols[l][0]}`);
    // the drawn width (or, before the table is drawn, the one Boltarr set)
    const wl = thL.getBoundingClientRect().width || widthOf(id, l);
    return { l, thL, wl, range: lineRange(id, l, wl) };
  }
  const clampLine = (st, dx) => Math.min(st.range[1], Math.max(st.range[0], dx));
  function showLine(id, st, dx) { st.thL.style.width = (st.wl + clampLine(st, dx)) + "px"; }   // live, while dragging
  function saveLine(id, st, dx) {
    const w = st.wl + clampLine(st, dx);
    setScale(id, st.l, w / TABLES[id].cols[st.l][1]);
  }
  // Double-click (or Enter / End): fit the column left of the line to its content, fully.
  // If that leaves too little room, a column you haven't sized or pinned hides (as on a
  // narrow screen); dragging stops at the room there is, so the line never jumps.
  function fitLine(id, h) { const k = h.dataset.l; setScale(id, k, contentWidth(id, k) / TABLES[id].cols[k][1]); }

  let drag = null, justDragged = false;
  function addHandles(id) {
    const cfg = TABLES[id], table = document.getElementById(id);
    for (const k of Object.keys(cfg.cols)) {
      const th = table.querySelector(`thead th${cfg.cols[k][0]}`);
      if (!th || k === "check" || th.querySelector(":scope > .col-resize")) continue;
      const h = document.createElement("span");
      h.className = "col-resize";
      h.dataset.stop = "";                       // a click on it never sorts (core.js)
      h.tabIndex = 0;
      h.hidden = true;                           // fit() shows it where there's a line to move
      h.setAttribute("role", "separator");
      h.setAttribute("aria-orientation", "vertical");
      h.setAttribute("aria-valuemin", MIN * 100);
      h.setAttribute("aria-valuemax", MAX * 100);
      h.title = "Drag to move this line · double-click to fit the column to its content";
      h.addEventListener("pointerdown", e => {
        if (e.button !== 0 || !h.dataset.l) return;
        e.preventDefault(); e.stopPropagation();
        h.setPointerCapture?.(e.pointerId);
        drag = { h, x: e.clientX, dx: 0, st: lineState(id, h) };
        drag.st.thL.classList.add("resizing");
      });
      h.addEventListener("pointermove", e => {
        if (!drag || drag.h !== h) return;
        drag.dx = e.clientX - drag.x;
        if (drag.raf) cancelAnimationFrame(drag.raf);
        drag.raf = requestAnimationFrame(() => { if (drag) showLine(id, drag.st, drag.dx); });
      });
      const end = cancel => {
        if (!drag || drag.h !== h) return;
        const d = drag; drag = null;
        if (d.raf) cancelAnimationFrame(d.raf);
        d.st.thL.classList.remove("resizing");
        if (cancel || !d.dx) { fit(id); return; }
        justDragged = true; setTimeout(() => { justDragged = false; }, 0);
        saveLine(id, d.st, d.dx);
      };
      h.addEventListener("pointerup", () => end(false));
      h.addEventListener("pointercancel", () => end(true));
      h.addEventListener("dblclick", e => { e.preventDefault(); e.stopPropagation(); fitLine(id, h); });
      h.addEventListener("click", e => e.stopPropagation());
      h.addEventListener("keydown", e => {
        if (!h.dataset.l) return;
        const step = e.shiftKey ? 64 : 16;
        if (e.key === "ArrowRight" || e.key === "ArrowUp") saveLine(id, lineState(id, h), step);
        else if (e.key === "ArrowLeft" || e.key === "ArrowDown") saveLine(id, lineState(id, h), -step);
        else if (e.key === "Home") setScale(id, h.dataset.l, 1);   // back to its normal width
        else if (e.key === "End" || e.key === "Enter") fitLine(id, h);
        else if (e.key === "Escape" && drag && drag.h === h) end(true);
        else return;
        e.preventDefault(); e.stopPropagation();           // Escape here doesn't close a window
      });
      th.appendChild(h);
    }
  }
  // the click that ends a drag never sorts
  document.addEventListener("click", e => { if (justDragged) { e.stopPropagation(); e.preventDefault(); } }, true);

  // Columns ▾: one row per column: show (checkbox + name), 📌 pin, width (− 100% +).
  // Built from the menu's checkboxes (index.html); a column you can size but not hide
  // (IP, Subnets' columns) gets a row without a checkbox. The pin and width buttons sit
  // beside the label, never inside it, so they don't tick the checkbox.
  function buildMenu(id) {
    const cfg = TABLES[id], menu = document.getElementById(cfg.menu);
    if (!menu || menu.querySelector(".cm-head")) return;
    const mk = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
    const keys = Object.keys(cfg.cols).filter(k => k !== "check");
    // in the menu's own order (the view level may already have moved some under its heading)
    const labels = [...menu.querySelectorAll(":scope > label")]
      .map((l, i) => [l, l.dataset.i !== undefined ? +l.dataset.i : i]).sort((a, b) => a[1] - b[1]).map(([l, i]) => { l.dataset.i = i; return l; });
    const labelled = new Set(labels.map(l => l.querySelector("input[data-col]").dataset.col));
    const loose = keys.filter(k => !labelled.has(k) && resizable(id).includes(k));  // sizable, no checkbox
    const order = [];
    labels.forEach(l => {
      const k = l.querySelector("input[data-col]").dataset.col, at = keys.indexOf(k);
      while (loose.length && at >= 0 && keys.indexOf(loose[0]) < at) order.push([loose.shift(), null]);
      order.push([k, l]);
    });
    loose.forEach(k => order.push([k, null]));
    const head = mk("div", "cm-head");
    head.append(mk("span", null, "Column"), mk("span", null, cfg.order.length ? "Pin" : ""), mk("span", null, "Width"));
    const close = mk("button", "cm-close", "×"); close.type = "button"; close.setAttribute("aria-label", "Close");
    head.appendChild(close);
    menu.prepend(head);
    for (const [k, l] of order) {
      const row = mk("div", "cm-row"); row.dataset.col = k;
      if (l) row.dataset.i = l.dataset.i;                  // its place in the menu, for the view level's re-sorting
      let name;
      if (l) {
        const text = [...l.childNodes].filter(n => n.nodeType === 3);
        name = mk("span", "cm-name", text.map(n => n.textContent).join("").trim());
        text.forEach(n => n.remove());
        l.append(name, mk("span", "cm-note"));
        row.appendChild(l);
      } else {
        name = mk("span", "cm-name", labelOf(id, k));
        const cell = mk("span", "cm-label-plain"); cell.append(name, mk("span", "cm-note"));
        row.appendChild(cell);
      }
      if (cfg.order.includes(k)) {
        const pin = mk("button", "col-pin", "📌"); pin.type = "button";
        pin.setAttribute("aria-label", `Pin ${name.textContent}`);
        row.appendChild(pin);
      } else row.appendChild(mk("span", "cm-gap"));
      if (resizable(id).includes(k)) {
        const cell = mk("span", "cw-cell");
        const ctl = mk("span", "cw-ctl");
        const minus = mk("button", null, "−"), val = mk("span", "cw-val"), plus = mk("button", null, "+");
        minus.type = plus.type = "button"; minus.dataset.cw = "-"; plus.dataset.cw = "+";
        minus.setAttribute("aria-label", `Narrower: ${name.textContent}`);
        plus.setAttribute("aria-label", `Wider: ${name.textContent}`);
        ctl.append(minus, val, plus);
        const fill = mk("span", "cw-auto", "fills the rest");
        fill.title = "The last column you can see takes the room the others leave";
        cell.append(ctl, fill);
        row.appendChild(cell);
      } else row.appendChild(mk("span", "cw-auto"));
      menu.appendChild(row);
    }
    const foot = mk("div", "col-menu-foot");
    const status = mk("div", "cm-status"); status.setAttribute("role", "status"); status.setAttribute("aria-live", "polite");
    const line = mk("div", "cm-foot-line");
    const reset = mk("button", "cw-reset", "Reset widths"); reset.type = "button";
    line.append(reset, mk("span", "cw-note", "Column choices apply on all your devices"));
    foot.append(status, line);
    menu.appendChild(foot);
    menu.addEventListener("click", e => {
      const b = e.target.closest("button");
      if (!b || !menu.contains(b)) return;
      e.preventDefault(); e.stopPropagation();
      if (b.getAttribute("aria-disabled") === "true") return;
      if (b.classList.contains("cm-close")) { closeMenu(menu); return; }
      if (b.classList.contains("cw-reset")) { store() && colStore.setWidths(id, {}); fit(id); say(id, "All widths back to normal"); return; }
      const k = b.closest(".cm-row")?.dataset.col;
      if (!k) return;
      if (b.classList.contains("col-pin")) {
        const p = load(cfg.pinKey);
        save(cfg.pinKey, p.includes(k) ? p.filter(x => x !== k) : [...p, k]);
        fit(id);
        say(id, `${labelOf(id, k)} ${b.getAttribute("aria-pressed") === "true" ? "pinned" : "not pinned"}`);
        return;
      }
      const sc = scaleOf(id, k);
      if (b.dataset.cw === "-") setScale(id, k, sc - STEP);
      else if (b.dataset.cw === "+") setScale(id, k, sc + STEP);
    });
  }

  // The drop-down itself: says when it's open, moves focus in, closes on Escape (focus back
  // to the button) or when focus leaves it, and never runs past the visible area: it
  // scrolls inside. On a phone it's a sheet above the bottom bar (CSS).
  const BTN = { colMenu: "colMenuBtn", svcColMenu: "svcColMenuBtn", subColMenu: "subColMenuBtn", iphColMenu: "iphColMenuBtn",
                mapSubnetsMenu: "mapSubnetsBtn" };
  window.wireDropMenu = (menuId, label) => wireDrop(document.getElementById(menuId), label);
  const btnOf = menu => document.getElementById(BTN[menu.id]);
  function closeMenu(menu, focusBack = true) {
    menu.classList.remove("open");
    if (focusBack) btnOf(menu)?.focus();
  }
  function wireMenu(id) { wireDrop(document.getElementById(TABLES[id].menu), "Columns"); }
  // Any Columns-style drop-down (also the map's Subnets ▾, S-19)
  function wireDrop(menu, label) {
    const btn = menu && btnOf(menu);
    if (!menu || !btn || menu.dataset.wired) return;
    menu.dataset.wired = "1";
    menu.setAttribute("role", "group");
    menu.setAttribute("aria-label", label);
    btn.setAttribute("aria-controls", menu.id);
    btn.setAttribute("aria-expanded", "false");
    new MutationObserver(() => {
      const open = menu.classList.contains("open");
      if (btn.getAttribute("aria-expanded") === String(open)) return;
      btn.setAttribute("aria-expanded", String(open));
      if (open) {
        sizeMenu(menu);
        menu.scrollTop = 0;
        setTimeout(() => menu.querySelector(".cm-row input, .cm-row button, button")?.focus({ preventScroll: true }), 0);
      }
    }).observe(menu, { attributes: true, attributeFilter: ["class"] });
    menu.addEventListener("focusout", e => {
      if (menu.classList.contains("open") && e.relatedTarget && !menu.contains(e.relatedTarget) && e.relatedTarget !== btn)
        closeMenu(menu, false);
    });
  }
  document.addEventListener("keydown", e => {
    if (e.key !== "Escape") return;
    const m = document.querySelector(".col-menu-wrap .col-menu.open");
    if (!m) return;
    e.preventDefault(); e.stopPropagation();
    closeMenu(m);
  });
  const phone = () => !!(window.matchMedia && matchMedia("(max-width: 799px)").matches);
  function sizeMenu(m) {
    if (phone()) { m.style.maxHeight = ""; return; }           // the sheet sizes itself (CSS)
    const area = m.closest(".content-area") || document.body;
    const room = area.getBoundingClientRect().bottom - m.getBoundingClientRect().top - 8;
    if (room > 0) m.style.maxHeight = Math.max(160, room) + "px";
  }


  function init(id) {
    const cfg = TABLES[id], table = document.getElementById(id), menu = document.getElementById(cfg.menu);
    if (!table) return;
    table.classList.add("fit-cols");
    // Sortable headers: the label becomes a button, so the keyboard can sort too (the th still does the sorting)
    table.querySelectorAll("thead th[data-click]").forEach(th => {
      if (th.querySelector(":scope > .th-sort")) return;
      const b = document.createElement("button");
      b.type = "button"; b.className = "th-sort";
      while (th.firstChild) b.appendChild(th.firstChild);
      th.appendChild(b);
    });
    addHandles(id);
    buildMenu(id);
    wireMenu(id);
    if (cfg.menuBtn) {                                   // a Columns ▾ of its own (Subnets: widths only)
      const btn = document.getElementById(cfg.menuBtn);
      btn?.addEventListener("click", e => { e.stopPropagation(); menu.classList.toggle("open"); });
      document.addEventListener("click", e => { if (menu && !menu.contains(e.target) && e.target !== btn) menu.classList.remove("open"); });
    }
    // Checkbox changes (handled in app/hosts.js, app/services.js) → refit after they've been saved
    menu?.addEventListener("change", () => setTimeout(() => fit(id), 0));
    if (window.ResizeObserver) new ResizeObserver(() => fit(id)).observe(table.parentElement);
    else window.addEventListener("resize", () => fit(id));
    fit(id);
  }
  window.fitColumns = id => (id ? [id] : Object.keys(TABLES)).forEach(fit);
  // Screen readers hear which column the table is sorted by, and which way
  window.markSort = (id, key, dir) => document.querySelectorAll(`#${id} thead th[data-click]`).forEach(th => {
    let k = null; try { k = JSON.parse(th.dataset.args || "[]")[0]; } catch (_) {}
    if (k === key) th.setAttribute("aria-sort", dir < 0 ? "descending" : "ascending"); else th.removeAttribute("aria-sort");
  });

  // Full text of a cut-off cell on hover (Hosts, Services, Subnets, IP History)
  document.addEventListener("mouseover", e => {
    const td = e.target.closest && e.target.closest("table.fit-cols td, #iphTable td");
    if (!td || td.querySelector("input, select, textarea")) return;
    if (td.scrollWidth > td.clientWidth + 1 || [...td.querySelectorAll("*")].some(x => x.scrollWidth > x.clientWidth + 1 && getComputedStyle(x).overflow === "hidden")) {
      if (!td.title) {                                    // what you see (not the words only screen readers hear)
        let text = td.innerText;
        td.querySelectorAll(".sr-only, [aria-hidden='true']").forEach(x => { const t = x.innerText; if (t) text = text.replace(t, ""); });
        td.title = text.replace(/[✎＋]/g, "").replace(/\s+/g, " ").trim();
      }
    }
  });

  // Drop-down menus (Columns ▾, Export ▾) open right-aligned to their button. On
  // a phone the button can sit near the left edge, pushing the menu off screen:
  // nudge any menu that just opened back inside the viewport.
  function keepOnScreen() {
    document.querySelectorAll(".col-menu.open").forEach(m => {
      m.style.right = ""; m.style.maxWidth = "";
      if (m.closest(".col-menu-wrap")) { if (phone()) return; sizeMenu(m); }   // Columns ▾: a sheet on phones
      const vw = document.documentElement.clientWidth, gap = 8;
      m.style.maxWidth = (vw - 2 * gap) + "px";
      const r = m.getBoundingClientRect();
      if (r.left < gap) m.style.right = (r.left - gap) + "px";            // negative right → moves it right
      else if (r.right > vw - gap) m.style.right = (r.right - (vw - gap)) + "px";
    });
  }
  document.addEventListener("click", () => setTimeout(keepOnScreen, 0), true);   // capture: the Columns button stops propagation
  window.addEventListener("resize", keepOnScreen);

  document.addEventListener("DOMContentLoaded", () => {
    Object.keys(TABLES).forEach(init);
    if (typeof sortCol !== "undefined") markSort("hostsTable", sortCol, sortDir);
    if (typeof svcSortCol !== "undefined") markSort("servicesTable", svcSortCol, typeof svcSortDir !== "undefined" ? svcSortDir : 1);
  });
})();
