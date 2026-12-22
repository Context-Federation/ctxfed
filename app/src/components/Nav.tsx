import { ChevronLeft, ChevronRight, Download, Ellipsis } from "lucide-react";
import { useEffect, useRef, useState, type ComponentType, type ReactNode } from "react";
import { Link } from "react-router-dom";
import type { Me } from "../api";

/** The way back from a page that is reached from another one. */
export const Back = ({ to, children }: { to: string; children: ReactNode }) => (
  <Link to={to} className="-ml-1 -mt-2 mb-1 inline-flex min-h-11 items-center gap-1 pr-3 text-sm text-graphite hover:text-ink sm:-mt-3"><ChevronLeft size={16} aria-hidden />{children}</Link>);

/** Memories, Documents and Chats. Only what a person uses is there; the rest is added from More. */
export function ContextTabs({ me, on }: { me: Me; on: "memories" | "documents" | "chats" }) {
  const tabs = ([["memories", "/context", "Memories", true], ["documents", "/knowledge", "Documents", me.features.includes("knowledge") && !!me.counts.documents], ["chats", "/chats", "Chats", me.features.includes("library") && !!me.counts.chats]] as const)
    .filter(([id, , , used]) => used || id === on);
  if (tabs.length < 2) return null;
  return (
    <nav aria-label="In your context" className="mt-3 flex gap-6 border-b border-rule text-[15px]">
      {tabs.map(([id, to, label]) => <Link key={id} to={to} aria-current={id === on ? "page" : undefined}
        className={`-mb-px inline-flex min-h-11 min-w-11 items-center border-b-2 ${id === on ? "border-iris font-semibold" : "border-transparent text-graphite hover:text-ink"}`}>{label}</Link>)}
    </nav>);
}

export interface MenuItem { label: string; icon?: ComponentType<{ size?: number; "aria-hidden"?: boolean }>; to?: string; run?: () => void }
/** A button with a short list of what else can be done here. Escape, a click elsewhere or Tab past the end closes it. */
export function ActionMenu({ label, items }: { label: string; items: MenuItem[] }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null), button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: Event) => { if (!box.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener("pointerdown", away); document.addEventListener("focusin", away);
    return () => { document.removeEventListener("pointerdown", away); document.removeEventListener("focusin", away); };
  }, [open]);
  const cls = "flex min-h-11 w-full items-center gap-3 rounded px-3 text-left text-sm hover:bg-paper focus-visible:bg-paper lg:min-h-9";
  return (
    <div ref={box} className="relative" onKeyDown={(e) => {
      if (!open) return;
      if (e.key === "Escape") { setOpen(false); button.current?.focus(); return; }
      if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
      e.preventDefault();
      const all = [...box.current!.querySelectorAll<HTMLElement>("li > *")], i = all.indexOf(document.activeElement as HTMLElement);
      all[e.key === "ArrowDown" ? Math.min(i + 1, all.length - 1) : Math.max(i - 1, 0)]?.focus();
    }}>
      <button ref={button} type="button" aria-expanded={open} onClick={() => setOpen(!open)}
        className="inline-flex min-h-11 items-center justify-center gap-2 rounded-md border border-rule bg-sheet px-4 py-2 text-sm font-medium hover:border-graphite sm:min-h-9"><Ellipsis size={16} aria-hidden />{label}</button>
      {open ? <ul className="absolute right-0 z-40 mt-1 w-60 rounded-lg border border-rule bg-sheet p-1.5 shadow-lg">{items.map(({ label: l, icon: Icon, to, run }) => (
        <li key={l}>{to ? <Link to={to} className={cls} onClick={() => setOpen(false)}>{Icon ? <Icon size={17} aria-hidden /> : null}{l}</Link>
          : <button type="button" className={cls} onClick={() => { setOpen(false); button.current?.focus(); run?.(); }}>{Icon ? <Icon size={17} aria-hidden /> : null}{l}</button>}</li>))}</ul> : null}
    </div>);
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
