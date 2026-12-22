// Boltarr — explanations (S-48, deep debate + owner decisions 2026-12-20). THE ONE WAY to explain things:
//
// 1. What you need to USE something (warnings, "copy this now", formats/ranges like "0 = immediately",
//    things you can't undo, first steps, empty states) stays VISIBLE, as <p class="note"> (or
//    "note warn" for a warning). Never a hand-styled grey <p>, never a title="" tooltip.
// 2. Background ("how it works", "why") goes behind ONE ⓘ button right after the label, value or term:
//      <button type="button" class="tip" data-click="tip" aria-expanded="false"
//              aria-label="About Timezone" data-tip-text="…">        (one-off text)
//      …data-tip="dhcp" aria-label="What is DHCP?"                    (a glossary term or shared note)
//    From JS: tipBtn(text, "About Timezone") / termTip("dhcp"). Tap / click / Enter opens it; it UNFOLDS
//    at the end of its row (never a hover tooltip, never a floating bubble); tap again or Esc folds it.
//    Only one is open at a time: opening one folds the others (owner, 2026-12-20).
// 3. Terms: the ⓘ after the FIRST mention on a page, at every view level (owner: "I forget what an
//    acronym stands for"). Never inside busy tables/lists (Hosts rows, Home rows). An acronym's
//    definition starts with what it stands for.
// Writing: ≤ 2 sentences, "you", what it means for you first, an example, no new jargon inside.
// tests/test_explainers.py enforces these rules.

const GLOSSARY = {
  "ip":       { term: "IP address", def: "A device's address on your network, like 192.168.1.20. Your router usually hands it out, and it can change unless it's fixed." },
  "mac":      { term: "MAC address", full: "Media Access Control", def: "A device's built-in network ID, like a serial number for its network card. Boltarr uses it to recognise a device when its IP address changes." },
  "dhcp":     { term: "DHCP", full: "Dynamic Host Configuration Protocol", def: "How your router hands out IP addresses automatically, so each new phone or laptop gets one without you typing anything." },
  "dhcp-lease":{ term: "DHCP lease", full: "Dynamic Host Configuration Protocol", def: "How long your router lends an address to a device before it may give it to another one, for example 24 hours. Boltarr uses it to tell a device that left from one that's still there." },
  "dhcp-pool":{ term: "DHCP pool", full: "Dynamic Host Configuration Protocol", def: "The range of addresses your router hands out automatically, for example .100 to .199. Devices outside it usually have a fixed address." },
  "static":   { term: "Fixed (static) address", def: "An address that doesn't change: set on the device itself, or reserved for it in your router. Servers and printers usually have one." },
  "subnet":   { term: "Subnet", def: "One network and its range of addresses, for example 192.168.1.0/24 = every address from 192.168.1.1 to 192.168.1.254." },
  "cidr":     { term: "CIDR", full: "Classless Inter-Domain Routing", def: "The short way to write a network's range: 192.168.1.0/24 means the 254 addresses from 192.168.1.1 to .254. A smaller number after / means a bigger range." },
  "vlan":     { term: "VLAN", full: "Virtual LAN", def: "A separate network that shares the same cables and switches, like a guest network kept away from your own devices." },
  "trunk":    { term: "Trunk port", def: "A cable or switch port that carries several VLANs at once, usually between switches, routers and access points." },
  "access":   { term: "Access port", def: "A switch port that carries one VLAN only, for a single device such as a PC or a camera." },
  "dns":      { term: "DNS", full: "Domain Name System", def: "Turns names like nas.lan or example.com into IP addresses. Your router or a Pi-hole usually does this for your home." },
  "gateway":  { term: "Gateway", def: "The device that connects your network to the internet, usually your router." },
  "port":     { term: "Port", def: "A numbered door on a device that one app listens on, for example 443 for a secure website or 22 for SSH." },
  "ping":     { term: "Ping", def: "A tiny \"are you there\" message: a device that answers is online. Some devices are set not to answer it." },
  "scan":     { term: "Scan", def: "Boltarr knocks on every address in a range to find devices and their open ports, using a tool called nmap." },
  "uptime":   { term: "Uptime", def: "How much of the time something was working, for example 99.5% over the last 7 days." },
  "http":     { term: "HTTP check", def: "Boltarr opens the web page, like a browser would, and counts it as up when the page answers correctly." },
  "tcp":      { term: "TCP check", def: "Boltarr only checks that the port opens, without loading anything. Good for things that aren't websites, like a database." },
  "ssh":      { term: "SSH", full: "Secure Shell", def: "A safe way to log in to a device from another computer and type commands on it. Common on servers, NAS boxes and Raspberry Pis." },
  "ssh-key":  { term: "SSH key", full: "Secure Shell", def: "A pair of files that lets you log in over SSH without a password. The public half goes on the device; the private half stays with you." },
  "ntfy":     { term: "ntfy", def: "A free app and service that shows Boltarr's alerts as notifications on your phone. You subscribe to a topic name, like a private channel." },
  "token":    { term: "Token", def: "A long secret code that works like a password between two apps. Anyone who has it can use it, so keep it private." },
  "api-key":  { term: "API key", full: "Application Programming Interface", def: "A key another app (a dashboard, a script) uses to read Boltarr's data without logging in. It can only read, never change anything." },
  "proxy":    { term: "Reverse proxy", def: "A program like Nginx Proxy Manager or Traefik that sits in front of your apps and passes visitors on to them, often to give them a name and HTTPS." },
  "https":    { term: "HTTPS / TLS", full: "Transport Layer Security", def: "The secure, encrypted version of a web connection: the padlock in your browser." },
  "container":{ term: "Container", def: "An app running inside another machine, like Plex in Docker on your NAS. With its own address it shows as its own device." },
  "vm":       { term: "VM", full: "Virtual Machine", def: "A whole computer running inside another one, for example on Proxmox or Unraid." },
  "nmap":     { term: "nmap", def: "The free scanning tool Boltarr uses to find devices and their open ports." },
  "arp":      { term: "ARP", full: "Address Resolution Protocol", def: "How devices on the same network find each other's MAC address from an IP address. Boltarr uses it to spot two devices on one address." },
  "llm":      { term: "AI model", full: "Artificial Intelligence", def: "The AI that answers in Chat and Analyze, running on your own computer (like Ollama) or a service (like OpenAI or Anthropic)." },
  "context":  { term: "Context size", def: "How much text the AI model can read at once, counted in tokens (about 4 letters each). Bigger lets it see more of your network but needs more memory." },
};

function _glossText(key) {
  const g = GLOSSARY[key];
  if (!g) return "";
  return `${g.term}${g.full ? ` (${g.full})` : ""}: ${g.def}`;
}

// ⓘ markup for JS-rendered places. `label` names what it explains ("Timezone" → "About Timezone").
function tipBtn(text, label = "this") {
  return `<button type="button" class="tip" data-click="tip" aria-expanded="false" aria-label="${escHtml(`About ${label}`)}" data-tip-text="${escHtml(text)}"></button>`;
}
function termTip(key) {
  const g = GLOSSARY[key];
  if (!g) return "";
  return `<button type="button" class="tip tip-term" data-click="tip" aria-expanded="false" aria-label="${escHtml(`What is ${g.term}?`)}" data-tip="${escHtml(key)}"></button>`;
}

let _tipSeq = 0;
// Where the text unfolds: the end of the field's row (or right after a heading / label / paragraph)
function _tipPlace(btn) {
  const row = btn.closest("[data-tip-row], .form-row, .info-field, .set-row, td, th, li, .level-choice, .table-toolbar");
  if (row) return { parent: row, before: null };
  const blk = btn.closest("h1, h2, h3, h4, label, p, legend, summary, .set-card-title") || btn.parentElement;
  return { parent: blk.parentElement, before: blk.nextSibling };
}
function tip() {
  const btn = this;
  const open = btn.getAttribute("aria-expanded") === "true";
  const id = btn.getAttribute("aria-controls");
  if (open) {
    document.getElementById(id)?.remove();
    btn.setAttribute("aria-expanded", "false");
    return;
  }
  const text = btn.dataset.tip ? _glossText(btn.dataset.tip) : (btn.dataset.tipText || "");
  if (!text) return;
  // one explanation open at a time (owner): opening one folds any other
  document.querySelectorAll('.tip[aria-expanded="true"]').forEach(o => { if (o !== btn) tip.call(o); });
  const body = document.createElement("div");
  body.className = "tip-body";
  body.id = id || `tipb-${++_tipSeq}`;
  const inner = document.createElement("span");     // the box takes the whole row; the text keeps a readable width
  inner.className = "tip-text";
  inner.textContent = text;
  body.append(inner);
  const wiki = btn.dataset.tipWiki;
  if (wiki && /^https:\/\/github\.com\/brq-ae\/boltarr\/wiki\//.test(wiki)) {
    const a = document.createElement("a");
    a.href = wiki; a.target = "_blank"; a.rel = "noopener"; a.textContent = "More in the wiki ↗";
    inner.append(" ", a);
  }
  const { parent, before } = _tipPlace(btn);
  parent.insertBefore(body, before);
  btn.setAttribute("aria-controls", body.id);
  btn.setAttribute("aria-expanded", "true");
}
// Esc on an open ⓘ (or inside its text) folds it and puts the keyboard back on the ⓘ
document.addEventListener("keydown", e => {
  if (e.key !== "Escape" || e.defaultPrevented) return;
  const a = document.activeElement;
  const btn = a?.classList?.contains("tip") && a.getAttribute("aria-expanded") === "true" ? a
    : a?.closest?.(".tip-body") ? document.querySelector(`[aria-controls="${a.closest(".tip-body").id}"]`) : null;
  if (!btn) return;
  e.preventDefault();
  tip.call(btn);
  btn.focus();
}, true);

registerActions({ tip });
