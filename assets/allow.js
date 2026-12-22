// The Allow page's guard (src/hosted/pages.ts). A page can open under a click that was meant for another window: a
// double click on a window that closes at the first click lands here. So Allow works only once this page has been
// visible and in focus for a moment, counted again each time it gets the focus back. The server asks for a new sign-in
// when an Allow arrives without this script's mark.
(() => {
  const form = document.querySelector("form[data-allow]");
  if (!form) return;
  const seen = form.querySelector("input[name=seen]"), allow = form.querySelector("button[value=allow]");
  let timer = 0, sent = false;
  // Not `disabled`: that would take the keyboard focus away from it.
  const wait = (on) => { allow.classList.toggle("wait", on); if (on) allow.setAttribute("aria-disabled", "true"); else allow.removeAttribute("aria-disabled"); };
  const stop = () => { clearTimeout(timer); timer = 0; seen.value = ""; wait(true); };
  const start = () => { stop(); if (document.visibilityState === "visible") timer = setTimeout(() => { seen.value = "1"; wait(false); }, 700); };
  const look = () => { if (document.hasFocus()) start(); else stop(); };
  addEventListener("focus", look);
  addEventListener("blur", stop);
  addEventListener("pageshow", () => { sent = false; look(); });
  document.addEventListener("visibilitychange", look);
  // Some in-app browsers never report focus. A tap or a key on the page starts the moment too, and is not itself an Allow.
  for (const e of ["pointerdown", "keydown"]) addEventListener(e, () => { if (!timer) start(); }, true);
  form.addEventListener("submit", (e) => {
    if (sent || (e.submitter?.value !== "deny" && !seen.value)) e.preventDefault();
    else sent = true;
  });
  look();
})();
