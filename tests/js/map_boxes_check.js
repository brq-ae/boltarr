// S-44: containers/VMs drawn inside their host's box on the map (the real graph.js in a headless
// Cytoscape): saved spots kept, the runs-on line replaced by the box, folding, scattered children
// start folded (nothing moves on load) and are gathered only when asked, offline host greys the box.
const ROOT = require("path").resolve(__dirname, "../../frontend");
const fs = require("fs"), vm = require("vm");
const ctx = { console: { log: console.log, error: console.error, warn() {} }, setTimeout, clearTimeout, localStorage: { getItem: () => null, removeItem() {} },
  document: { getElementById: () => null, addEventListener() {} }, window: { addEventListener() {} }, performance, subnets: [],
  showToast() {}, askConfirm: async () => true, api: async () => ({}), puts: [] };
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(`${ROOT}/vendor/cytoscape.min.js`, "utf8"), ctx);   // same JS world as graph.js
vm.runInContext("const __cy = cytoscape; cytoscape = o => __cy(Object.assign({}, o, { container: undefined, headless: true, styleEnabled: true }));", ctx);
vm.runInContext("var hiddenSubnets = new Set();", ctx);
vm.runInContext(fs.readFileSync(`${ROOT}/js/graph.js`, "utf8") + ";this.get=()=>cy;this._fold=()=>_fold;", ctx);
ctx._queueSave = p => ctx.puts.push(p);
const X = v => vm.runInContext("(" + JSON.stringify(v) + ")", ctx);
const R = (n, e, f) => ctx.renderGraph(X(n), X(e), X(f || {}));
let fail = 0; const ok = (c, m) => { console.log((c ? "ok   " : "FAIL ") + m); if (!c) fail++; };
const N = (id, extra = {}) => ({ data: { id, ip: id, label: id, device_type: "server", online: 1, pos_x: 0, pos_y: 0, runs_on: null, ...extra } });
let nodes = [N("h", { pos_x: 100, pos_y: 100 }), N("sw", { pos_x: -300, pos_y: 100, device_type: "switch" }),
  ...[1, 2, 3].map(i => N("c" + i, { device_type: "container", runs_on: "h", pos_x: 100 + i * 60, pos_y: 200 })),
  N("far", { device_type: "vm", runs_on: "h2", pos_x: 2000, pos_y: 2000 }), N("h2", { pos_x: 0, pos_y: -400 })];
const edges = [{ data: { id: "e1", source: "sw", target: "h", type: "wired" } },
  { data: { id: "e2", source: "h", target: "c1", type: "virtual", runs_on: true } }];
R(nodes, edges, {});
const cy = ctx.get();
ok(cy.getElementById("box:h").nonempty() && cy.getElementById("c1").parent().id() === "box:h" && cy.getElementById("h").parent().id() === "box:h", "host + children in one box");
ok(cy.getElementById("c2").position().x === 220 && cy.getElementById("h").position().y === 100, "saved positions kept");
ok(cy.getElementById("e2").empty() && cy.getElementById("e1").nonempty(), "runs-on line replaced by the box; other links stay");
ok(!cy.getElementById("box:h").data("folded") && /h · 3 containers ▾/.test(cy.getElementById("box:h").data("label")), "3 children: unfolded, label says so: " + cy.getElementById("box:h").data("label"));
ok(cy.getElementById("box:h2").data("folded"), "scattered child: starts folded (nothing moved)");
ok(cy.getElementById("far").position().x === 2000 && cy.getElementById("far").hidden(), "…its child stays where it was, hidden");
ok(ctx.puts.length === 0, "nothing saved on load");
ctx.toggleBox("h"); ok(cy.getElementById("c1").hidden() && !cy.getElementById("h").hidden() && !cy.getElementById("box:h").hidden(), "fold: children hidden, host + box shown");
ctx.toggleBox("h"); ok(!cy.getElementById("c1").hidden(), "unfold shows them again");
(async () => {
  await ctx.toggleBox("h2"); await new Promise(r => setTimeout(r, 5));
  const f = cy.getElementById("far").position();
  ok(Math.hypot(f.x - 0, f.y + 400) < 200 && ctx.puts.length === 1, "unfold of scattered → gather next to the host, saved as a move");
  ctx.undoMove?.(); 
  // offline host
  nodes[0].data.online = 0; R(nodes, edges, {});
  ok(cy.getElementById("box:h").hasClass("box-off") && /offline/.test(cy.getElementById("box:h").data("label")) && cy.getElementById("c1").hasClass("run-off"), "host offline: box greyed, children dimmed");
  // runs-on removed → box goes, child back on the map at its spot
  nodes = nodes.map(n => n.data.id === "c1" ? N("c1", { device_type: "container", pos_x: 160, pos_y: 200 }) : n);
  R(nodes, edges, {});
  ok(cy.getElementById("c1").parent().empty() && cy.getElementById("c1").position().x === 160, "unlinked child leaves the box, keeps its spot");
  
  console.log(fail ? fail + " FAILED" : "all passed"); process.exit(fail ? 1 : 0);
})();
