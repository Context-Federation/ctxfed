import { BookOpen, House, Plug, Settings as Cog, Users } from "lucide-react";
import { useEffect, useRef, type ReactNode } from "react";
import { Link, useLocation } from "react-router-dom";
import type { Invitation, Me } from "../api";
import { Dock, PageStart } from "./Messages";
import { isShared } from "./SpacePicker";

// The same on every screen. Each entry is also where the pages it leads to belong, so the menu always says where you are.
const ENTRIES = [
  { to: "/", label: "Home", icon: House, pages: ["review"] },
  { to: "/context", label: "Context", icon: BookOpen, pages: ["context", "map", "timeline", "knowledge", "chats", "sessions", "skills"] },
  { to: "/connections", label: "AI tools", icon: Plug, pages: ["connections"] },
  { to: "/spaces", label: "Spaces", icon: Users, pages: ["spaces", "share"] },
  { to: "/settings", label: "Settings", icon: Cog, pages: ["settings", "billing", "team", "admin"] },
];
/** Whether this person shares anything: without that, nothing in the app speaks of spaces or members. */
export const sharing = (me: Me) => me.spaces.some((s) => isShared(s.path));

/** "Not now" and "Dismiss" on Home: remembered in this browser only. */
export const later = (what: string) => { try { return localStorage.getItem(`cf.home.later:${what}`) === "1"; } catch { return false; } };
export const setLater = (what: string) => { try { localStorage.setItem(`cf.home.later:${what}`, "1"); } catch { /* storage off */ } };

/** Invitations nobody put away here, one entry for each person who invites: someone who sends many doesn't fill the page. */
export function inviters(me: Me): Invitation[][] {
  const by = new Map<string, Invitation[]>();
  for (const i of me.invitations ?? []) if (!later(`invite:${i.space}`)) by.set(i.invited_by, [...(by.get(i.invited_by) ?? []), i]);
  return [...by.values()];
}

export function Layout({ me, children }: { me: Me; children: ReactNode }) {
  const page = useLocation().pathname.split("/")[1];
  // Without the Spaces entry its pages are reached from Settings, and belong there.
  const [spaces] = ENTRIES.filter((e) => e.to === "/spaces");
  const entries = sharing(me) ? ENTRIES : ENTRIES.filter((e) => e !== spaces).map((e) => (e.to === "/settings" ? { ...e, pages: [...e.pages, ...spaces.pages] } : e));
  const waiting = (me.counts.decisions ?? 0) + inviters(me).length;
  const here = (e: (typeof ENTRIES)[number]) => (page ? e.pages.includes(page) : e.to === "/");
  const badge = (e: (typeof ENTRIES)[number], cls: string) => e.to === "/" && waiting ? <span aria-hidden className={`rounded-full bg-k-rule font-semibold text-white dark:text-paper ${cls}`}>{waiting > 99 ? "99+" : waiting}</span> : null;
  const name = (e: (typeof ENTRIES)[number]) => <span>{e.label}{e.to === "/" && waiting ? <span className="sr-only"> {waiting} waiting for you</span> : null}</span>;

  // The browser's title is the page's own heading, whenever that is there or changes. Home greets, so it says where you are.
  const main = useRef<HTMLElement>(null), bar = useRef<HTMLElement>(null);
  useEffect(() => {
    const name = () => { const h = page ? main.current?.querySelector("h1")?.textContent?.trim() : "Home", t = h ? `${h}, Context Federation` : "Context Federation"; if (document.title !== t) document.title = t; };
    name();
    const o = new MutationObserver(name);
    o.observe(main.current!, { childList: true, subtree: true, characterData: true });
    return () => o.disconnect();
  }, [page]);
  // The bottom bar grows with large text; what stands above it (messages, the page's end) goes by its real height.
  useEffect(() => { const ro = new ResizeObserver(() => document.documentElement.style.setProperty("--nav", `${bar.current!.offsetHeight}px`)); ro.observe(bar.current!); return () => ro.disconnect(); }, []);

  return (
    <div className="min-h-dvh lg:grid lg:grid-cols-[220px_1fr]">
      <div className="hidden lg:block lg:border-r lg:border-rule">
        <aside className="lg:sticky lg:top-0 lg:flex lg:h-dvh lg:flex-col lg:gap-6 lg:px-4 lg:py-6">
          <a href="/app/" className="flex items-center gap-2 px-3 font-semibold tracking-tight">
            <img src="/icon.svg?v=2" alt="" className="h-6 w-6 rounded" /> Context Federation
          </a>
          <nav aria-label="Main" className="flex flex-col gap-1">
            {entries.map((e) => { const Icon = e.icon, on = here(e); return (
              <Link key={e.to} to={e.to} aria-current={on ? "page" : undefined}
                className={`flex min-h-9 items-center gap-3 rounded-md px-3 py-2 text-[14px] ${on ? "bg-sheet font-semibold text-ink shadow-[0_0_0_1px_var(--color-rule)]" : "text-graphite hover:text-ink"}`}>
                <Icon size={17} aria-hidden />{name(e)}{badge(e, "ml-auto px-2 text-[12px] leading-[18px]")}</Link>); })}
          </nav>
        </aside>
      </div>

      <main ref={main} className={page === "map" ? "w-full" : "mx-auto w-full max-w-[880px] px-4 pb-[calc(var(--nav,4rem)+3rem+var(--dock,0px))] pt-[max(1.5rem,env(safe-area-inset-top))] sm:px-10 sm:pt-10 lg:pb-[calc(2.5rem+var(--dock,0px))]"}>{children}</main>
      <Dock />
      <PageStart />

      <nav ref={bar} aria-label="Main" className={`fixed inset-x-0 bottom-0 z-30 grid min-h-[calc(4rem+env(safe-area-inset-bottom))] border-t border-rule bg-sheet pb-[env(safe-area-inset-bottom)] lg:hidden ${entries.length === 5 ? "grid-cols-5" : "grid-cols-4"}`}>
        {entries.map((e) => { const Icon = e.icon, on = here(e); return (
          <Link key={e.to} to={e.to} aria-current={on ? "page" : undefined} className={`flex min-w-0 flex-col items-center justify-center gap-1 py-1 text-center text-[12px] leading-tight [overflow-wrap:anywhere] ${on ? "font-semibold text-iris" : "text-graphite"}`}>
            <span className="relative"><Icon size={20} aria-hidden />{badge(e, "absolute -right-3.5 -top-1.5 min-w-4 px-1 text-center text-[11px] leading-4")}</span>{name(e)}</Link>); })}
      </nav>
    </div>
  );
}
