// S-34 step 2: a failure now shows in Boltarr's own window (tell() in core.js) instead of the
// browser's alert(). Checks that pushed alert() messages into their errors list call this
// after the app starts, so a failure still counts: each OK-only window adds "alert: <title> <text>".
module.exports = (w, errors) => {
  const d = w.document, win = d.getElementById("askModal");
  if (!win) return;
  new w.MutationObserver(() => {
    if (win.classList.contains("open") && d.getElementById("askCancel").hidden)
      errors.push(`alert: ${d.getElementById("askTitle").textContent} ${d.getElementById("askText").textContent}`.trim());
  }).observe(win, { attributes: true, attributeFilter: ["class"] });
};
