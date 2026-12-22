import { ChevronDown } from "lucide-react";
import { useEffect, useId, useRef, useState, type ComponentType, type ReactNode } from "react";
import { Link } from "react-router-dom";

/** One line of a menu: a link, or something to do. `note` stands beside it ("Team plan"). `run` gets the menu's button, to give the focus back to. */
export type MenuItem = { label: string; icon?: ComponentType<{ size?: number; "aria-hidden"?: boolean }>; note?: string; danger?: boolean } & ({ to: string } | { run: (button: HTMLElement | null) => void });

/** A button that opens a short list of links and actions. Escape, a click elsewhere or leaving it with Tab closes it; the arrow keys go through it.
 *  The list lines up with the right edge of the nearest `relative` box, so that two menus side by side both stay on a small screen. */
export function ActionMenu({ label, icon, items, primary = false }: { label: ReactNode; icon?: ReactNode; items: (MenuItem | false | null | undefined)[]; primary?: boolean }) {
  const [open, setOpen] = useState(false);
  const id = useId(), box = useRef<HTMLDivElement>(null), button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => { if (!box.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [open]);
  const line = "flex min-h-11 w-full items-center justify-between gap-3 rounded px-3 text-left text-sm hover:bg-paper focus-visible:bg-paper";
  const shown = items.filter((i): i is MenuItem => !!i);
  if (!shown.length) return null;
  return (
    <div ref={box} onBlur={(e) => { if (e.relatedTarget && !box.current?.contains(e.relatedTarget as Node)) setOpen(false); }}
      onKeyDown={(e) => { if (!open) return;
        if (e.key === "Escape") { e.stopPropagation(); setOpen(false); button.current?.focus(); return; }
        if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
        e.preventDefault();
        const all = [...box.current!.querySelectorAll<HTMLElement>("li > *")], i = all.indexOf(document.activeElement as HTMLElement);
        all[e.key === "ArrowDown" ? Math.min(i + 1, all.length - 1) : Math.max(i - 1, 0)]?.focus();
      }}>
      <button ref={button} type="button" aria-expanded={open} aria-controls={open ? id : undefined} onClick={() => setOpen(!open)}
        className={`inline-flex min-h-11 items-center justify-center gap-1.5 rounded-md px-3 text-sm font-medium sm:min-h-9 ${primary ? "bg-iris text-white hover:bg-iris/90 dark:text-paper" : "border border-rule bg-sheet hover:border-graphite"}`}>
        {icon}{label}<ChevronDown size={15} aria-hidden className="opacity-70" /></button>
      {open ? <ul id={id} className="absolute right-0 z-30 mt-1 w-60 max-w-[calc(100vw-2rem)] rounded-lg border border-rule bg-sheet p-1.5 shadow-lg">{shown.map((i) => {
        const said = <><span className="flex items-center gap-3">{i.icon ? <i.icon size={17} aria-hidden /> : null}{i.label}</span>{i.note ? <span className="text-[13px] text-graphite">{i.note}</span> : null}</>;
        return <li key={i.label}>{"to" in i ? <Link to={i.to} onClick={() => setOpen(false)} className={line}>{said}</Link>
          : <button type="button" onClick={() => { setOpen(false); button.current?.focus(); i.run(button.current); }} className={`${line} ${i.danger ? "text-danger" : ""}`}>{said}</button>}</li>;
      })}</ul> : null}
    </div>
  );
}
