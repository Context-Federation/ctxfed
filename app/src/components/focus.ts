import { useLayoutEffect, useRef } from "react";

// Where the keyboard and screen reader are after something on the page went away: never nowhere.
const nowhere = () => !document.activeElement || document.activeElement === document.body;
const dialog = () => [...document.querySelectorAll<HTMLElement>('[role="dialog"], [role="alertdialog"]')].at(-1);

/** Runs `done` now and whenever the page changes, until it answers true; gives up after five seconds. */
export function whenReady(done: () => boolean): () => void {
  if (done()) return () => undefined;
  const seen = new MutationObserver(() => { if (done()) stop(); });
  const timer = setTimeout(() => stop(), 5000);
  const stop = () => { seen.disconnect(); clearTimeout(timer); };
  seen.observe(document.body, { childList: true, subtree: true });
  return stop;
}

/** The open panel, or the page's heading as soon as there is one. A field that took the focus itself keeps it. */
export function focusPage({ lost = false } = {}): () => void {
  return whenReady(() => {
    const a = document.activeElement, panel = dialog();
    if (lost && !nowhere()) return true;
    if (panel) { if (!panel.contains(a)) panel.focus(); return true; }
    const main = document.querySelector("main");
    if (a && main?.contains(a) && a.matches("input,textarea,select")) return true;
    const h = main?.querySelector("h1");
    if (!h) return false;
    h.tabIndex = -1; h.focus({ preventScroll: true });
    return true;
  });
}

/** Back to what opened a panel; when that is gone, or goes a moment later because the list was read again, to the page. */
export function giveBack(el: HTMLElement | null) {
  if (dialog()) return;
  if (!el?.isConnected) { focusPage(); return; }
  el.focus({ preventScroll: true });
  whenReady(() => { if (el.isConnected) return false; focusPage({ lost: true }); return true; });
}

/** For something with a button that makes it go away: when it goes with the focus inside, the page takes it. */
export function useGivesBack<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  useLayoutEffect(() => { const el = ref.current; return () => { if (el?.contains(document.activeElement)) setTimeout(() => focusPage({ lost: true })); }; }, []);
  return ref;
}
