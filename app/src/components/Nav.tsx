import { ChevronLeft, ChevronRight, Download } from "lucide-react";
import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import type { Me } from "../api";

/** The way back from a page that is reached from another one. */
const BACK = "-ml-1 -mt-2 mb-1 inline-flex min-h-11 items-center gap-1 pr-3 text-sm text-graphite hover:text-ink sm:-mt-3";
export const Back = ({ to, onClick, children }: { to?: string; onClick?: () => void; children: ReactNode }) => (to
  ? <Link to={to} className={BACK}><ChevronLeft size={16} aria-hidden />{children}</Link>
  : <button type="button" onClick={onClick} className={BACK}><ChevronLeft size={16} aria-hidden />{children}</button>);

/** Memories, Documents and Chats. Only what a person uses is there; the rest is added from More. */
export function ContextTabs({ me, on }: { me: Me; on: "memories" | "documents" | "chats" }) {
  const tabs = ([["memories", "/context", "Memories", true], ["documents", "/knowledge", "Documents", me.features.includes("knowledge") && !!me.counts.documents], ["chats", "/chats", "Chats", me.features.includes("library") && !!me.counts.chats]] as const)
    .filter(([id, , , used]) => used || id === on);
  if (tabs.length < 2) return null;
  return (
    <nav aria-label="In your context" className="mt-3 flex flex-wrap gap-x-6 border-b border-rule text-[15px]">
      {tabs.map(([id, to, label]) => <Link key={id} to={to} aria-current={id === on ? "page" : undefined}
        className={`-mb-px inline-flex min-h-11 min-w-11 items-center border-b-2 ${id === on ? "border-iris font-semibold" : "border-transparent text-graphite hover:text-ink"}`}>{label}</Link>)}
    </nav>);
}

/** Rows that lead somewhere: one name, one short line, an arrow. */
export const Rows = ({ children }: { children: ReactNode }) => <ul className="divide-y divide-rule rounded-lg border border-rule bg-sheet">{children}</ul>;
export function Row({ to, href, download, title, children, danger = false }: { to?: string; href?: string; download?: boolean; title: string; children?: ReactNode; danger?: boolean }) {
  const cls = "group flex min-h-14 items-center justify-between gap-3 px-4 py-2.5 hover:bg-paper/60";
  const Icon = download ? Download : ChevronRight;
  const inside = <><span className="min-w-0"><span className={`block text-[15px] font-medium ${danger ? "text-danger" : ""}`}>{title}</span>{children ? <span className="block text-[13px] text-graphite">{children}</span> : null}</span>
    <Icon size={18} aria-hidden className="shrink-0 text-graphite group-hover:text-iris" /></>;
  return <li>{to ? <Link to={to} className={cls}>{inside}</Link> : <a href={href} download={download} className={cls}>{inside}</a>}</li>;
}
