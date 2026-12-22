import { BookOpen, CheckCheck, CreditCard, FileText, History, House, MessagesSquare, Network, Plug, ScrollText, Settings as Cog, Shield, Users, UsersRound } from "lucide-react";
import type { ReactNode } from "react";
import { NavLink, useLocation } from "react-router-dom";
import type { Me } from "../api";
import { Dock, PageStart } from "./Messages";

const MAIN = [
  { to: "/", label: "Home", icon: House, end: true },
  { to: "/context", label: "Context", icon: BookOpen },
  { to: "/map", label: "Map", icon: Network },
  { to: "/timeline", label: "Timeline", icon: History },
  { to: "/review", label: "Review", icon: CheckCheck },
];
const MORE = [
  { to: "/knowledge", label: "Knowledge", icon: FileText, feature: "knowledge" },
  { to: "/chats", label: "Chats", icon: MessagesSquare, feature: "library" },
  { to: "/skills", label: "Skills", icon: ScrollText, feature: "skills" },
  { to: "/connections", label: "Connections", icon: Plug },
  { to: "/spaces", label: "Spaces", icon: Users },
  { to: "/team", label: "Team", icon: UsersRound, feature: "team" },
  { to: "/billing", label: "Billing", icon: CreditCard, feature: "plan" },
  { to: "/settings", label: "Settings", icon: Cog },
];

export function Layout({ me, children }: { me: Me; children: ReactNode }) {
  const full = useLocation().pathname.startsWith("/map");
  const waiting = me.counts.review + me.counts.duplicates;
  // Skills shows once there is one in your spaces (the empty state explains how to share one).
  const more = MORE.filter((m) => !("feature" in m) || me.features.includes(m.feature as string) || (m.feature === "skills" && (me.counts.skills ?? 0) > 0));
  const item = ({ isActive }: { isActive: boolean }) =>
    `flex min-h-9 items-center gap-3 rounded-md px-3 py-2 text-[14px] ${isActive ? "bg-sheet text-ink font-semibold shadow-[0_0_0_1px_var(--color-rule)]" : "text-graphite hover:text-ink"}`;
  const badge = (to: string) => to === "/review" && waiting > 0
    ? <span className="ml-auto rounded-full bg-k-rule px-2 text-[12px] font-semibold leading-[18px] text-white dark:text-paper" aria-label={`${waiting} waiting`}>{waiting}</span> : null;
  const signOut = (cls: string) => (
    <form method="post" action="/logout"><input type="hidden" name="csrf" value={me.csrf} /><button className={cls}>Sign out</button></form>);

  return (
    <div className="min-h-dvh lg:grid lg:grid-cols-[220px_1fr]">
      <div className="hidden lg:block lg:border-r lg:border-rule">
        <aside className="lg:sticky lg:top-0 lg:flex lg:h-dvh lg:flex-col lg:gap-6 lg:px-4 lg:py-6">
          <a href="/app/" className="flex items-center gap-2 px-3 font-semibold tracking-tight">
            <img src="/icon.svg?v=2" alt="" className="h-6 w-6 rounded" /> Context Federation
          </a>
          <nav aria-label="Main" className="flex flex-col gap-1">
            {MAIN.map(({ to, label, icon: Icon, end }) => <NavLink key={to} to={to} end={end} className={item}><Icon size={17} aria-hidden />{label}{badge(to)}</NavLink>)}
          </nav>
          <nav aria-label="Settings" className="flex flex-col gap-1 border-t border-rule pt-4">
            {more.map(({ to, label, icon: Icon }) => <NavLink key={to} to={to} className={item}><Icon size={17} aria-hidden />{label}</NavLink>)}
            {me.admin ? <NavLink to="/admin" className={item}><Shield size={17} aria-hidden />Admin</NavLink> : null}
          </nav>
          <div className="mt-auto px-3 text-[13px] text-graphite">
            <div className="truncate text-ink">{me.label}</div>
            {me.email ? <div className="truncate">{me.email}</div> : null}
            {me.links.map((l) => <div key={l.href} className="mt-2"><a href={l.href} className="text-graphite underline-offset-2 hover:text-ink hover:underline">{l.label}</a></div>)}
            <div className="mt-2">{signOut("text-graphite underline-offset-2 hover:text-ink hover:underline")}</div>
          </div>
        </aside>
      </div>

      <header className="flex items-center justify-between border-b border-rule px-4 py-3 pt-[max(0.75rem,env(safe-area-inset-top))] lg:hidden">
        <a href="/app/" className="flex items-center gap-2 font-semibold"><img src="/icon.svg?v=2" alt="" className="h-6 w-6 rounded" />Context Federation</a>
        <details className="relative">
          <summary className="flex min-h-11 cursor-pointer list-none items-center rounded-md border border-rule px-3 text-sm">Menu</summary>
          <div className="absolute right-0 z-40 mt-2 w-56 rounded-lg border border-rule bg-sheet p-2 shadow-lg">
            {more.map(({ to, label, icon: Icon }) => <NavLink key={to} to={to} onClick={(e) => (e.currentTarget.closest("details") as HTMLDetailsElement).open = false}
              className="flex min-h-11 items-center gap-3 rounded px-3 text-sm hover:bg-paper"><Icon size={17} aria-hidden />{label}</NavLink>)}
            {me.admin ? <NavLink to="/admin" onClick={(e) => (e.currentTarget.closest("details") as HTMLDetailsElement).open = false}
              className="flex min-h-11 items-center gap-3 rounded px-3 text-sm hover:bg-paper"><Shield size={17} aria-hidden />Admin</NavLink> : null}
            {me.links.map((l) => <a key={l.href} href={l.href} className="flex min-h-11 items-center gap-3 rounded px-3 text-sm hover:bg-paper">{l.label}</a>)}
            <div className="mt-1 border-t border-rule pt-1">{signOut("flex min-h-11 w-full items-center rounded px-3 text-left text-sm text-graphite hover:bg-paper")}</div>
          </div>
        </details>
      </header>

      <main className={full ? "w-full" : "mx-auto w-full max-w-[880px] px-4 pb-[calc(7rem+var(--dock,0px))] pt-6 sm:px-10 sm:pt-10 lg:pb-[calc(2.5rem+var(--dock,0px))]"}>{children}</main>
      <Dock />
      <PageStart />

      <nav aria-label="Main" className="fixed inset-x-0 bottom-0 z-30 grid h-[calc(4rem+env(safe-area-inset-bottom))] grid-cols-5 border-t border-rule bg-sheet pb-[env(safe-area-inset-bottom)] lg:hidden">
        {MAIN.map(({ to, label, icon: Icon, end }) => (
          <NavLink key={to} to={to} end={end} className={({ isActive }) => `relative flex flex-col items-center justify-center gap-1 text-[12px] ${isActive ? "font-semibold text-iris" : "text-graphite"}`}>
            <Icon size={20} aria-hidden />{label}
            {to === "/review" && waiting > 0 ? <span className="absolute right-[28%] top-2 h-2 w-2 rounded-full bg-k-rule" aria-label={`${waiting} waiting`} /> : null}
          </NavLink>))}
      </nav>
    </div>
  );
}
