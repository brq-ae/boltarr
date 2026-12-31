// Boltarr — 📣 Announcements (S-57, debate + naming debate 2026-12-29, owner). Posts to a Telegram CHANNEL
// that everyone the owner invites can join. Public: every label says "everyone in the channel", the
// tick is off by default, and every post shows exactly what everyone will see. The server only posts
// public names and the owner's own words; outages are never posted by themselves.

let _ann = null;
async function loadAnnouncements() {
  try { _ann = await api("GET", "/api/announcements"); } catch (_) { _ann = null; return; }
  const $ = i => document.getElementById(i);
  if (!$("annCard")) return;
  $("annNoBot").hidden = !!_ann.bot_ready;
  $("annChannel").value = _ann.channel_id || "";
  $("annEnabled").checked = !!_ann.enabled;
  $("annStatus").textContent = _ann.enabled && _ann.channel_id ? `On: posting to ${_ann.channel_name || _ann.channel_id}.` : "Off.";
  $("annPostBox").hidden = !(_ann.enabled && _ann.channel_id);
  $("annRecent").innerHTML = (_ann.recent || []).map(r => `<li><span class="ann-state ${escHtml(r.state)}">${escHtml(_ANN_STATE[r.state] || r.state)}</span>
     ${escHtml(fmtLocalStamp(r.sent_at || r.due_at))}: ${escHtml(r.text.split("\n")[0])}${r.last_error ? ` <span class="note bad">${escHtml(r.last_error)}</span>` : ""}</li>`).join("")
    || `<li class="note">Nothing posted yet.</li>`;
  const on = !!(_ann.enabled && _ann.channel_id);
  document.getElementById("spNoticeAnnRow")?.toggleAttribute("hidden", !on);
  document.getElementById("maintAnnBox")?.toggleAttribute("hidden", !on);
  annTextPreview();
}
const _ANN_STATE = { pending: "waiting", sending: "sending", sent: "sent", failed: "failed", cancelled: "cancelled", missed: "missed", held: "held back", unknown: "unsure" };
async function annFind() {
  const out = document.getElementById("annFound");
  out.textContent = "Looking…";
  try {
    const r = await api("POST", "/api/announcements/find");
    document.getElementById("annChannel").value = r.channel_id;
    document.getElementById("annEnabled").checked = true;
    out.textContent = `Found “${r.name}”. Press Save to use it.`;
    out.dataset.name = r.name || "";
  } catch (e) { out.textContent = e.message; }
}
async function annSave() {
  const ch = document.getElementById("annChannel").value.trim();
  try {
    await api("PUT", "/api/announcements", { enabled: document.getElementById("annEnabled").checked, channel_id: ch,
                                             channel_name: document.getElementById("annFound").dataset.name || _ann?.channel_name || "" });
  } catch (e) { return tell("Announcements not saved", e.message); }
  showToast("Announcements saved"); loadAnnouncements();
}
async function annCheck() {
  const st = document.getElementById("annStatus");
  st.textContent = "Checking (nothing is posted)…";
  try { const r = await api("POST", "/api/announcements/check"); st.textContent = r.message; st.className = r.ok ? "note" : "note warn"; }
  catch (e) { st.textContent = e.message; st.className = "note warn"; }
}
async function annTest() {
  if (!await askConfirm("Send a silent test post to everyone in the channel?", { text: "It says “Test from Boltarr … You can delete this.” and makes no sound.", button: "Send" })) return;
  try { await api("POST", "/api/announcements/test"); showToast("Test post sent (silently)"); } catch (e) { return tell("Not sent", e.message); }
  loadAnnouncements();
}
function annTextPreview() {
  const t = document.getElementById("annText")?.value.trim() || "";
  const p = document.getElementById("annTextPreview"); if (p) p.textContent = t ? "📣 " + t : "";
}
async function annPost() {
  const t = document.getElementById("annText").value.trim();
  if (!t) return showToast("Write the announcement first");
  if (!await askConfirm("Post this to everyone in the channel?", { text: "📣 " + t, button: "Post" })) return;
  try { await api("POST", "/api/announcements/post", { text: t }); } catch (e) { return tell("Not posted", e.message); }
  document.getElementById("annText").value = ""; annTextPreview();
  showToast("Announcement on its way (within a minute)"); setTimeout(loadAnnouncements, 1500);
}
// The maintenance form: 📣 tick (off by default) + what everyone sees + a live preview
function annMaintFill(w, inSeries) {
  const box = document.getElementById("maintAnnBox"); if (!box) return;
  const on = !!(_ann && _ann.enabled && _ann.channel_id);
  box.hidden = !on || inSeries;
  document.getElementById("maintAnnounce").checked = !!(w && w.announce);
  document.getElementById("maintAnnText").value = (w && (w.announce_text || w.note)) || "";
  annMaintPreview();
}
function annMaintPreview() {
  const on = document.getElementById("maintAnnounce")?.checked;
  const more = document.getElementById("maintAnnMore"); if (!more) return;
  more.hidden = !on;
  if (!on) return;
  const s = document.getElementById("maintStarts").value, e = document.getElementById("maintEnds").value;
  const fmt = v => { const d = new Date(v); return isNaN(d) ? "" : d.toLocaleString([], { weekday: "long", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" }); };
  const say = document.getElementById("maintAnnText").value.trim();
  document.getElementById("maintAnnPreview").textContent = `📣 Planned maintenance: ${fmt(s)} to ${fmt(e)}` + (say ? `\n${say}` : "")
    + "\nAffects: (the public names of what you picked, as on your status page)";
}
registerActions({ annFind, annSave, annCheck, annTest, annTextPreview, annPost, annMaintPreview });
