import { X } from "lucide-react";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Link, useLocation, useNavigationType } from "react-router-dom";
import { OFFLINE } from "../api";
import { focusPage } from "./focus";

// One place for what just happened, above the bottom bar, whatever page you are on and however far you scrolled.
// Success messages go away by themselves, or with the page; moves and errors stay until dismissed or the next message.
export interface Message {
  text: ReactNode; tone?: "info" | "error";
  /** Stays until the person dismisses it. Errors always do. */
  keep?: boolean;
  link?: { to: string; label: string };
  action?: { label: string; run: () => void | Promise<void> };
  /** What is left of it once the link was followed: the page behind says the rest. */
  short?: string;
  /** Takes the keyboard, because the button that led here is gone. One with an action always does. */
  focus?: boolean;
  /** Where the keyboard goes when the message is closed: the id of what it is about. */
  back?: string;
}
type Shown = Message & { id: number; at: number };
interface Messages {
  say: (m: Message) => void;
  /** Short forms; "" takes the last one away. */
  setNotice: (text: ReactNode) => void;
  setError: (text: ReactNode) => void;
}
const Actions = createContext<Messages>({ say: () => undefined, setNotice: () => undefined, setError: () => undefined });
const Current = createContext<{ message: Shown | null; dismiss: () => void; shorten: () => void }>({ message: null, dismiss: () => undefined, shorten: () => undefined });
export const useMessages = () => useContext(Actions);

let next = 1;
export function MessagesProvider({ children }: { children: ReactNode }) {
  const [message, setMessage] = useState<Shown | null>(null);
  const say = useCallback((m: Message) => setMessage({ ...m, id: next++, at: Date.now() }), []);
  const actions = useMemo<Messages>(() => ({
    say,
    setNotice: (text) => (text ? say({ text }) : setMessage((cur) => (cur && cur.tone !== "error" && !cur.keep ? null : cur))),
    setError: (text) => (text ? say({ text, tone: "error" }) : setMessage((cur) => (cur?.tone === "error" ? null : cur))),
  }), [say]);
  const current = useMemo(() => ({ message, dismiss: () => setMessage(null), shorten: () => setMessage((cur) => cur && { ...cur, text: cur.short ?? cur.text, link: undefined }) }), [message]);
  return <Actions.Provider value={actions}><Current.Provider value={current}>{children}</Current.Provider></Actions.Provider>;
}

const BAR = "dock-bar";
const act = "inline-flex min-h-11 min-w-11 items-center justify-center rounded px-2 font-semibold underline underline-offset-4 lg:min-h-8 lg:min-w-0";

/** The message area, and under it a slot for a page's own bar (the select bar). */
export function Dock() {
  const { pathname, search } = useLocation(), here = pathname + search;
  const { message, dismiss, shorten } = useContext(Current);
  const [busy, setBusy] = useState(false);
  const [held, setHeld] = useState(false);
  const dock = useRef<HTMLDivElement>(null), box = useRef<HTMLDivElement>(null);
  const error = message?.tone === "error", stays = !!message && (error || !!message.keep);
  useEffect(() => { setBusy(false); setHeld(false); }, [message?.id]);
  useEffect(() => {
    if (!message || stays || held) return;
    const t = setTimeout(dismiss, Math.max(6000, (box.current?.textContent?.length ?? 0) * 90));
    return () => clearTimeout(t);
  }, [message, stays, held, dismiss]);
  // Offering a way back is no use if the keyboard can't get there: it goes to the message, which sits outside the page.
  // A panel that closes hands the focus back first.
  useEffect(() => { if (!message?.action && !message?.focus) return; 
    // Not from someone who went on in that moment: it would close the menu they just opened.
    const t = setTimeout(() => { stop(); box.current?.focus({ preventScroll: true }); }, 50), stop = () => { clearTimeout(t); for (const e of ["pointerdown", "keydown"]) document.removeEventListener(e, stop, true); };
    for (const e of ["pointerdown", "keydown"]) document.addEventListener(e, stop, true);
    return stop; }, [message?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  // "Saved." is about the page it was said on. What was said just now, on the way to this page, stays. A page that loads says itself whether there is a connection.
  useEffect(() => { if (message && !message.action && (!stays || message.text === OFFLINE) && Date.now() - message.at > 2000) dismiss(); }, [pathname]); // eslint-disable-line react-hooks/exhaustive-deps
  // The page leaves this much room at its end, so nothing is ever stuck behind the message.
  useEffect(() => { const ro = new ResizeObserver(([e]) => document.documentElement.style.setProperty("--dock", `${Math.ceil(e.contentRect.height)}px`)); if (dock.current) ro.observe(dock.current); return () => ro.disconnect(); }, []);
  return (
    <div ref={dock} className="pointer-events-none fixed inset-x-0 bottom-[var(--nav,calc(4rem+env(safe-area-inset-bottom)))] z-30 lg:bottom-0 lg:left-[220px]">
      <div className="mx-auto w-full max-w-[880px] sm:px-10 [&>*]:pointer-events-auto">
        {/* Always in the page, so that a screen reader hears what arrives in it. An error is an alert of its own. */}
        <div role={error ? undefined : "status"} data-messages>
          {message ? (
            <div key={message.id} ref={box} role={error ? "alert" : undefined} tabIndex={-1} onMouseEnter={() => setHeld(true)} onMouseLeave={() => setHeld(false)} onFocus={() => setHeld(true)} onBlur={() => setHeld(false)}
              className={`mx-3 mb-3 flex items-start gap-1 rounded-lg py-1 pl-4 pr-1 text-sm shadow-lg outline-none sm:mx-0 lg:mb-4 ${error ? "bg-danger text-white dark:text-paper" : "bg-ink text-paper"}`}>
              <div className="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-x-4">
                <p className="min-w-0 max-w-[65ch] py-2.5 lg:py-2">{message.text}</p>
                {message.link || message.action ? <span className="-ml-2 flex shrink-0 gap-1">
                  {message.link && message.link.to !== here ? <Link to={message.link.to} onClick={() => { window.scrollTo({ top: 0, behavior: "instant" }); shorten(); }} className={act}>{message.link.label}</Link> : null}
                  {message.action ? <button className={act} aria-busy={busy} onClick={() => { if (busy) return; setBusy(true); void Promise.resolve(message.action!.run()).finally(() => setBusy(false)); }}>{message.action.label}</button> : null}
                </span> : null}
              </div>
              <button onClick={() => { const to = message.back && document.getElementById(message.back); dismiss(); setTimeout(() => (to ? to.focus({ preventScroll: true }) : focusPage({ lost: true }))); }} aria-label="Close message" title="Close message" className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded opacity-80 hover:opacity-100 lg:h-9 lg:w-9"><X size={18} /></button>
            </div>) : null}
        </div>
        <div id={BAR} />
      </div>
    </div>
  );
}

/** A page's own bar, shown under the message area and above the bottom bar. */
export function DockBar({ children }: { children: ReactNode }) {
  const [el, setEl] = useState<HTMLElement | null>(null);
  useEffect(() => setEl(document.getElementById(BAR)), []);
  return el ? createPortal(children, el) : null;
}

/**
 * A new page starts at its top with its heading focused, so it is read out and Tab goes on from there. Not when the link
 * points at a part of the page, and going back keeps the place you were at. `/knowledge/:id` and `/sessions/:id` open a
 * panel over the list, which is not a new page.
 */
export function PageStart() {
  const { pathname, hash } = useLocation();
  const how = useNavigationType();
  const page = pathname.replace(/^\/knowledge\/(?!sources$).*/, "/knowledge").replace(/^\/sessions\/.*/, "/chats").replace(/\/+$/, "");
  const last = useRef(page);
  useEffect(() => {
    if (last.current === page) return;
    last.current = page;
    if (hash) return;
    if (how !== "POP") window.scrollTo({ top: 0, behavior: "instant" });
    return focusPage();       // pages that load first get their heading a moment later
  }, [page, hash, how]);
  return null;
}

// Something moved, or moved back: lists on the page read it again.
const CHANGED = "cf:changed";
export const announceChange = () => window.dispatchEvent(new Event(CHANGED));
export function useChanges(reload: () => void) {
  const latest = useRef(reload);
  latest.current = reload;
  useEffect(() => { const f = () => latest.current(); window.addEventListener(CHANGED, f); return () => window.removeEventListener(CHANGED, f); }, []);
}
