import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { kindName, type MoveSuggestion } from "../api";
import { Button, plural, Sheet } from "./ui";

const TYPE: Record<string, string> = { project: "Project", repo: "Repository", person: "Person", organization: "Organisation", system: "System", tool: "Tool",
  place: "Place", topic: "Topic", concept: "Topic", event: "Event", customer: "Customer" };
export const typeName = (t: string) => TYPE[t] ?? t.charAt(0).toUpperCase() + t.slice(1);

/** Personal things that look as if they belong in a space, for its owner to pick. Nothing is ticked beforehand, and Select
 *  all leaves out what only mentions the name. The Move sheet comes next: it says who will see them before anything moves. */
export function MoveIn({ name, items, total, open, onClose, onPick }: { name: string; items: MoveSuggestion[]; total: number; open: boolean; onClose: () => void; onPick: (ids: string[]) => void }) {
  const [picked, setPicked] = useState<Set<string>>(new Set());
  useEffect(() => { if (open) setPicked(new Set()); }, [open]);
  const toggle = (id: string) => setPicked((p) => { const n = new Set(p); if (!n.delete(id)) n.add(id); return n; });
  const strong = items.filter((i) => !i.weak), weak = items.filter((i) => i.weak), all = strong.length > 0 && strong.every((i) => picked.has(i.id));
  const rows = (xs: MoveSuggestion[]) => <ul className="divide-y divide-rule">{xs.map((i) => (
    <li key={i.id}><label className="flex min-h-11 cursor-pointer items-start gap-3 py-2.5"><input type="checkbox" checked={picked.has(i.id)} onChange={() => toggle(i.id)} className="mt-0.5 h-5 w-5 shrink-0 accent-[var(--color-iris)]" />
      <span className="min-w-0"><span className="block break-words text-[15px]">{i.text}</span>
        <span className="block text-[13px] text-graphite">{i.record === "entity" ? typeName(i.type) : kindName(i.type)}{i.weak ? "" : `. ${i.reason}`}</span></span></label></li>))}</ul>;
  const rest = <Link to="/context?space=~" className="inline-flex min-h-11 items-center text-sm text-iris underline underline-offset-2">Choose something else in Personal</Link>;
  return (
    <Sheet open={open} onOpenChange={(v) => { if (!v) onClose(); }} title={`Move things to ${name}`} description={items.length ? "Only you can see these now." : undefined}
      footer={items.length ? <Button variant="primary" className="w-full" disabled={!picked.size} onClick={() => onPick([...picked])}>{picked.size ? `Move ${picked.size}…` : "Tick what to move"}</Button> : undefined}>
      {items.length ? <>
        {strong.length > 1 ? <label className="flex min-h-11 cursor-pointer items-center gap-3 border-b border-rule text-sm font-medium"><input type="checkbox" checked={all} onChange={() => setPicked((p) => { const n = new Set(p); for (const i of strong) if (all) n.delete(i.id); else n.add(i.id); return n; })}
          className="h-5 w-5 shrink-0 accent-[var(--color-iris)]" />Select all{weak.length ? " that match" : ""}</label> : null}
        {rows(strong)}
        {weak.length ? <><h3 className="mt-5 text-sm font-semibold">These only mention {name}</h3>{rows(weak)}</> : null}
        {total > items.length ? <p className="mt-2 text-[13px] text-graphite">These are the first {items.length} of {plural(total, "thing")}. Move these, and the rest show up next.</p> : null}
        <div className="mt-3">{rest}</div>
      </> : <><p className="text-sm text-graphite">Nothing in Personal looks like {name}.</p>{rest}</>}
    </Sheet>
  );
}
