// S-34 step 2: no browser alert() pop-ups. A failure shows in Boltarr's own window with only
// OK (tell), a problem with what's typed shows in red inside the form (formMsg), and a done
// message is the small note at the bottom (showToast).
const BOLTARR = require("path").resolve(__dirname, "../..");   // the repo root (tests/js/..)
const { JSDOM } = require("jsdom");
const fs = require("fs");
const html = fs.readFileSync(`${BOLTARR}/frontend/index.html`, "utf8");
const body = html.slice(html.indexOf("<body"), html.indexOf("<script src=\"/js/graph.js\""));
let fail = 0;
const check = (ok, msg) => { console.log(`${ok ? "ok  " : "FAIL"}  ${msg}`); if (!ok) fail++; };
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const dom = new JSDOM(body + "</body>", { runScripts: "outside-only", pretendToBeVisual: true, url: "http://x.test/" });
  const w = dom.window, d = w.document;
  if (d.readyState !== "complete") await new Promise(r => w.addEventListener("load", r));
  w.TextDecoder = TextDecoder; w.CSS = { escape: s => String(s) };
  w.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  w.HTMLElement.prototype.scrollIntoView = function () {};
  w.localStorage.setItem("boltarr.viewLevel", "advanced");
  let popups = 0;
  w.alert = () => { popups++; }; w.confirm = () => { popups++; return true; }; w.prompt = () => { popups++; return "x"; };
  const sent = [];
  let refuse = null;   // a path whose next change the fake server refuses
  w.fetch = async (u, o = {}) => {
    const m = o.method || "GET", path = u.replace(/^.*?(\/api)/, "$1").split("?")[0];
    if (m !== "GET") sent.push([m, path]);
    const j = (r, status = 200) => new Response(JSON.stringify(r), { status, headers: { "content-type": "application/json" } });
    if (m !== "GET" && path === refuse) { refuse = null; return j({ detail: "That range overlaps <b>another</b> subnet" }, 400); }
    if (path === "/api/graph") return j({ nodes: [], edges: [] });
    if (path === "/api/settings") return j({ general: {}, llm: {}, statuspage: {}, notifications: {}, change_tracking: {}, liveness: {}, ip_history: {}, ai_history: {}, security: {}, change_alerts: {} });
    if (path === "/api/auth/status") return j({ enabled: false });
    if (path === "/api/ui/welcome") return j({ show: false });
    if (m !== "GET") return j({ ok: true, id: 1 });
    return j([]);
  };
  w.cytoscape = () => new Proxy({}, { get: () => () => ({}) });
  w.eval(fs.readFileSync(`${BOLTARR}/frontend/js/level.js`, "utf8"));
  w.eval(["markdown", "export", "chat", "peek", ...require("./appfiles"), "fitcols", "search"].map(f => fs.readFileSync(`${BOLTARR}/frontend/js/${f}.js`, "utf8")).join("\n;\n"));
  d.dispatchEvent(new w.Event("DOMContentLoaded"));
  await sleep(300);
  const $ = id => d.getElementById(id), win = $("askModal");
  const key = k => d.activeElement.dispatchEvent(new w.KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }));
  const type = (id, v) => { $(id).value = v; $(id).dispatchEvent(new w.Event("input", { bubbles: true })); };

  // ── tell(): Boltarr's own window, OK only ─────────────────────────────────────
  const opener = d.createElement("button"); d.body.appendChild(opener); opener.focus();
  let p = w.tell("Couldn't save <b>it</b>", "Line one\nLine two");
  check(win.classList.contains("open") && $("askTitle").textContent === "Couldn't save <b>it</b>" && !$("askTitle").querySelector("b"),
    "a failure opens Boltarr's window, title shown as text (no HTML)");
  check($("askText").textContent === "Line one\nLine two" && $("askInput").hidden, "the details are shown; no text box");
  check($("askCancel").hidden && $("askOk").textContent === "OK" && d.activeElement === $("askOk"), "only an OK button, and it has the focus");
  key("Tab"); check(d.activeElement === $("askOk"), "Tab stays on OK (the hidden Cancel is skipped)");
  $("askOk").click(); await p;
  check(!win.classList.contains("open") && d.activeElement === opener, "OK closes it, focus goes back");
  p = w.tell("Again"); key("Escape"); await p;
  check(!win.classList.contains("open"), "Escape closes it too");
  p = w.askConfirm("Delete?", { button: "Delete", danger: true });
  check(!$("askCancel").hidden, "an \"Are you sure?\" question after it has its Cancel back");
  $("askCancel").click(); await p;

  // ── formMsg(): a problem with what's typed, inside the form ───────────────────
  w.openAddSubnet(); await sleep(80);
  const modal = $("subnetModal");
  sent.length = 0;
  await w.saveSubnet();
  let msg = modal.querySelector(".form-msg");
  check(msg && msg.textContent === "Enter a name for the subnet." && msg.getAttribute("role") === "alert",
    "Add subnet with no name: the message is in the form, read out by screen readers");
  check(msg && msg.nextElementSibling === modal.querySelector(".modal-actions"), "…just above the buttons");
  check(modal.classList.contains("open") && d.activeElement === $("subnetName") && !win.classList.contains("open") && !sent.length,
    "…the form stays open, the cursor goes to the name, no window, nothing sent");
  type("subnetName", "Office");
  check(msg.textContent === "", "typing clears it");
  await w.saveSubnet();
  check(msg.textContent.startsWith("Enter the subnet's address range") && d.activeElement === $("subnetCidr")
    && modal.querySelectorAll(".form-msg").length === 1, "no range: says so, cursor on the range (still one message line)");
  type("subnetCidr", "10.47.0.0/24"); type("subnetDhcpStart", "10.47.0.100");
  await w.saveSubnet();
  check(/both ends of the DHCP range/.test(msg.textContent) && d.activeElement === $("subnetDhcpEnd"), "half a DHCP range: cursor on the missing end");
  w.closeAddSubnet(); await sleep(20);
  check(msg.textContent === "", "closing the form clears it");

  // a failure from the server: own window over the form, the form keeps what you typed
  w.openAddSubnet(); await sleep(80);
  type("subnetName", "Office"); type("subnetCidr", "10.47.0.0/24");
  refuse = "/api/subnets";
  await w.saveSubnet(); await sleep(20);
  check(win.classList.contains("open") && $("askTitle").textContent === "Couldn't save the subnet"
    && $("askText").textContent.includes("overlaps <b>another</b> subnet"), "the server says no: \"Couldn't save the subnet\" with its reason");
  check(modal.classList.contains("open") && $("subnetName").value === "Office", "…and the form stays open with what you typed");
  $("askOk").click(); await sleep(10);
  w.closeAddSubnet();

  // a form inside part of a window: the message goes in that part
  $("vlanModal").classList.add("open");
  $("vlanEditSection").style.display = "";
  $("editVlanId").value = "1"; $("editVlanTag").value = "5000"; $("editVlanName").value = "Lab";
  await w.saveEditVlan();
  msg = $("vlanEditSection").querySelector(".form-msg");
  check(msg && /1 to 4094/.test(msg.textContent) && d.activeElement === $("editVlanTag"), "Edit VLAN tag 5000: the message is in the Edit VLAN box");
  $("vlanModal").classList.remove("open"); await sleep(20);

  // a form with no buttons row (Settings → Login): under the field
  type("loginNewPw", "a-long-password"); type("loginNewPw2", "a-different-one");
  sent.length = 0;
  await w.enableLogin();
  msg = $("loginOff").querySelector(".form-msg");
  check(msg && msg.textContent === "The two passwords don't match." && msg.previousElementSibling === $("loginNewPw2").closest(".form-row")
    && d.activeElement === $("loginNewPw2") && !sent.length, "Turn on login with two different passwords: said under the second one, nothing sent");

  // ── a done message is the small note at the bottom ────────────────────────────
  p = w.resetAllUptime(); await sleep(10);
  $("askOk").click(); await p; await sleep(10);
  const toast = $("_toast");
  check(toast && /Uptime history reset/.test(toast.textContent) && !win.classList.contains("open"), "Reset all uptime: a short note, no window to close");

  // the mouse over a note keeps it; it goes 2 s after the mouse leaves
  w.showToast("Demo note", 150);
  toast.dispatchEvent(new w.MouseEvent("mouseenter"));
  await sleep(400);
  check(toast.classList.contains("toast-show"), "a note stays while the mouse is over it");
  w.showToast("Another note", 150); await sleep(400);
  check(toast.classList.contains("toast-show") && toast.textContent === "Another note", "…a new note while the mouse is there stays too");
  toast.dispatchEvent(new w.MouseEvent("mouseleave"));
  await sleep(1500);
  check(toast.classList.contains("toast-show"), "…and it doesn't vanish the moment the mouse leaves");
  await sleep(800);
  check(!toast.classList.contains("toast-show"), "…it goes about 2 seconds later");
  const css = fs.readFileSync(`${BOLTARR}/frontend/css/style.css`, "utf8");
  check(/\.toast \{[^}]*pointer-events: none/.test(css) && /\.toast-show \{[^}]*pointer-events: auto/.test(css),
    "a hidden note never blocks clicks; only a showing one notices the mouse");

  check(popups === 0, `the browser's own pop-ups were never used (${popups})`);
  console.log(fail ? `\n${fail} FAILED` : "\nALL PASSED");
  process.exit(fail ? 1 : 0);
})();
