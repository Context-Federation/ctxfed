import { useEffect, useState } from "react";
import { api, kindName, type Duplicate, type MemoryDuplicate, type MoveItem, type ReviewItem, type SkillWaiting } from "../api";
import { WARNING_TEXT } from "./Skills";
import { Link } from "react-router-dom";
import { Button, Confirm, KindMark, Notice, spaceName } from "../components/ui";

export function Review({ onChange }: { onChange: () => void }) {
  const [items, setItems] = useState<{ proposed: ReviewItem[]; moves: MoveItem[]; skills?: SkillWaiting[] } | null>(null);
  const [dups, setDups] = useState<Duplicate[] | null>(null);
  const [memDups, setMemDups] = useState<MemoryDuplicate[]>([]);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const load = () => Promise.all([api.review().then(setItems), api.duplicates().then((d) => { setDups(d.suggestions); setMemDups(d.memories ?? []); })]).catch((e: Error) => setError(e.message));
  useEffect(() => { void load(); }, []);
  const decide = async (id: string, action: "confirm" | "reject" | "as_preference", msg: string, except?: string[]) => {
    setError("");
    try { await api.decide(id, action, except); setNotice(msg); await load(); onChange(); } catch (e) { setError((e as Error).message); }
  };
  // Moves from one bulk request are one review group: decided together, with the option to leave some out.
  const single = items?.moves.filter((m) => !m.group) ?? [];
  const groups = [...(items?.moves ?? []).filter((m) => m.group).reduce((acc, m) => acc.set(m.group!, [...(acc.get(m.group!) ?? []), m]), new Map<string, MoveItem[]>())];
  const act = async (f: () => Promise<unknown>, msg: string) => {
    setError("");
    try { await f(); setNotice(msg); await load(); onChange(); } catch (e) { setError((e as Error).message); }
  };
  const skills = items?.skills ?? [];
  const empty = items && dups && !items.proposed.length && !items.moves.length && !skills.length && !dups.length && !memDups.length;

  return (
    <div>
      <h1 className="text-[28px] font-semibold tracking-tight">Review</h1>
      <p className="mt-1 max-w-[60ch] text-graphite">Things that need your decision: rules your AI tools want to follow, and entries that look like duplicates.</p>
      <div className="mt-4" aria-live="polite">{notice ? <Notice>{notice}</Notice> : null}{error ? <Notice tone="error">{error}</Notice> : null}</div>
      {empty ? <div className="mt-8 border-y border-rule py-10 text-center"><p className="font-medium">Nothing waiting.</p><p className="mt-1 text-sm text-graphite">New rules from your AI tools, and likely duplicates, will show up here. You can also write rules yourself.</p>
        <Link to="/context?add=1" className="mt-4 inline-flex min-h-11 items-center rounded-md bg-iris px-4 text-sm font-medium text-white dark:text-paper sm:min-h-9">Write a rule</Link></div> : null}
      {items?.proposed.length ? <h2 className="mt-8 text-[17px] font-semibold">Rules waiting for you</h2> : null}
      {items?.proposed.length ? <ul className="mt-3 divide-y divide-rule rounded-md border border-rule bg-sheet">{items.proposed.map((r) => (
        <li key={r.id} className="px-5 py-5">
          <KindMark kind={r.kind} label={kindName(r.kind)} />
          <p className="mt-1 font-serif text-[19px] leading-snug">{r.text}</p>
          <p className="mt-1 text-[13px] text-graphite">From {r.by}, {r.space.startsWith("~") ? "only you can see it" : `in ${spaceName(r.space)}`}, {new Date(r.at).toLocaleDateString(undefined, { day: "numeric", month: "short" })}</p>
          <div className="mt-3 flex flex-wrap gap-2">
            <Button variant="primary" onClick={() => decide(r.id, "confirm", "Confirmed. Your AI tools follow it from their next conversation.")}>Confirm rule</Button>
            <Button onClick={() => decide(r.id, "as_preference", "Kept as a preference: your AI tools take it into account but don't have to follow it.")}>Keep as a preference</Button>
            <Confirm title="Reject and delete this rule?" action="Reject rule" onConfirm={() => decide(r.id, "reject", "Rejected and deleted.")}
              body={<><p className="font-serif text-[16px] text-ink">"{r.text}"</p><p className="mt-2">It's deleted, and {r.by} won't see it. If you only want different wording, confirm it and edit it in Context.</p></>}
              trigger={<Button>Reject…</Button>} />
          </div>
        </li>))}</ul> : null}
      {skills.length ? <section className="mt-10" aria-labelledby="skills-h">
        <h2 id="skills-h" className="text-[17px] font-semibold">Skills waiting for you</h2>
        <p className="mt-1 max-w-[60ch] text-sm text-graphite">A skill is instructions your AI tools follow. Check the changes before everyone in the space gets them.</p>
        <ul className="mt-3 divide-y divide-rule rounded-md border border-rule bg-sheet">{skills.map((s) => (
          <li key={`${s.skill}-${s.version}`} className="flex flex-wrap items-center justify-between gap-3 px-5 py-4">
            <span className="min-w-0"><span className="font-mono text-[15px] font-semibold">{s.name}</span> <span className="text-graphite">v{s.version}</span>
              <span className="block text-[13px] text-graphite">From {s.by}, in {spaceName(s.space)}{s.warnings.length ? ` · ${[...new Set(s.warnings)].map((w) => WARNING_TEXT[w] ?? w).join(", ")}` : ""}</span></span>
            <Link to={`/skills/${s.skill}/versions/${s.version}`} className="inline-flex min-h-11 items-center rounded-md bg-iris px-4 text-sm font-medium text-white dark:text-paper sm:min-h-9">Review changes</Link>
          </li>))}</ul></section> : null}
      {dups?.length ? <section className="mt-10" aria-labelledby="dup-h">
        <h2 id="dup-h" className="text-[17px] font-semibold">Possible duplicates</h2>
        <p className="mt-1 max-w-[60ch] text-sm text-graphite">Merging moves everything onto the first one and keeps the other name as an alias, so your AI tools still recognise it.</p>
        <ul className="mt-3 divide-y divide-rule rounded-md border border-rule bg-sheet">{dups.map((d) => {
          const [keep, drop] = d.items;
          const card = (x: Duplicate["items"][number], role: string) => (
            <div className="min-w-0 flex-1"><span className="text-[12px] text-graphite">{role}</span>
              <p className="truncate font-serif text-[18px]">{x.label}</p>
              <p className="text-[12px] text-graphite">{x.memories} {x.memories === 1 ? "memory" : "memories"}, {x.links} {x.links === 1 ? "link" : "links"}{x.aliases.length ? `, also called ${x.aliases.slice(0, 3).join(", ")}` : ""}</p></div>);
          return (
            <li key={`${keep.id}${drop.id}`} className="px-5 py-5">
              <p className="text-[13px] text-graphite">Same type, {d.reason}</p>
              <div className="mt-2 flex flex-col gap-3 sm:flex-row sm:items-start sm:gap-6">{card(keep, "Keeps its name")}{card(drop, "Becomes an alias")}</div>
              <div className="mt-4 flex flex-wrap gap-2">
                <Button variant="primary" onClick={() => act(() => api.merge(keep.id, drop.id), `Merged "${drop.label}" into "${keep.label}".`)}>Merge into {keep.label.length > 24 ? "the first" : keep.label}</Button>
                <Button onClick={() => act(() => api.merge(drop.id, keep.id), `Merged "${keep.label}" into "${drop.label}".`)}>Keep {drop.label.length > 24 ? "the second" : drop.label} instead</Button>
                <Button variant="plain" className="text-graphite" onClick={() => act(() => api.notDuplicate(keep.id, drop.id), "Got it. They won't be suggested again.")}>They're different</Button>
              </div>
            </li>);
        })}</ul></section> : null}
      {memDups.length ? <section className="mt-10" aria-labelledby="memdup-h">
        <h2 id="memdup-h" className="text-[17px] font-semibold">Memories that say nearly the same thing</h2>
        <p className="mt-1 max-w-[60ch] text-sm text-graphite">Keep one; the other ends and stays in its history. The newer one is first.</p>
        <ul className="mt-3 divide-y divide-rule rounded-md border border-rule bg-sheet">{memDups.map((d) => {
          const [a, b] = d.items;
          const card = (x: MemoryDuplicate["items"][number]) => (
            <div className="min-w-0 flex-1"><p className="font-serif text-[17px] leading-snug">{x.text}</p>
              <p className="mt-1 text-[12px] text-graphite">{kindName(x.kind)}{x.about ? ` about ${x.about}` : ""} · {spaceName(x.space)} · updated {new Date(x.updated_at).toLocaleDateString()}</p></div>);
          return (
            <li key={`${a.id}${b.id}`} className="px-5 py-5">
              <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:gap-6">{card(a)}{card(b)}</div>
              <div className="mt-4 flex flex-wrap gap-2">
                <Button variant="primary" onClick={() => act(() => api.keepMemory(a.id, b.id), "Kept the newer one; the other is ended.")}>Keep the newer one</Button>
                <Button onClick={() => act(() => api.keepMemory(b.id, a.id), "Kept the older one; the other is ended.")}>Keep the older one</Button>
                <Button variant="plain" className="text-graphite" onClick={() => act(() => api.notDuplicate(a.id, b.id), "Got it. They won't be suggested again.")}>Keep both</Button>
              </div>
            </li>);
        })}</ul></section> : null}
      {items?.moves.length ? <section className="mt-10"><h2 className="text-[15px] font-semibold">Moves that widen who can see something</h2>
        {groups.map(([g, ms]) => <MoveGroup key={g} id={g} moves={ms} decide={decide} />)}
        {single.length ? <ul className="mt-2 divide-y divide-rule border-y border-rule">{single.map((m) => (
          <li key={m.id} className="flex flex-wrap items-center justify-between gap-3 py-4"><span><span className="font-serif text-[17px]">{m.label}</span>
            <span className="block text-[13px] text-graphite">from {m.from} to {m.to}</span></span>
            <span className="flex gap-2"><Button variant="primary" onClick={() => decide(m.id, "confirm", "Moved.")}>Move it</Button><Button onClick={() => decide(m.id, "reject", "Kept where it was.")}>Keep it where it is</Button></span></li>))}</ul> : null}</section> : null}
    </div>
  );
}

function MoveGroup({ id, moves, decide }: { id: string; moves: MoveItem[];
  decide: (id: string, action: "confirm" | "reject", msg: string, except?: string[]) => Promise<void> }) {
  const [keep, setKeep] = useState<Set<string>>(new Set(moves.map((m) => m.id)));
  const left = moves.filter((m) => !keep.has(m.id)).map((m) => m.id);
  const froms = [...new Set(moves.map((m) => m.from))];
  return (
    <div className="mt-3 rounded-md border border-rule bg-sheet px-5 py-5">
      <p className="font-medium">Move {moves.length} items from {froms.map(spaceName).join(", ")} to {spaceName(moves[0].to)}</p>
      <p className="mt-1 text-[13px] text-graphite">Asked for together. Untick any that should stay where they are.</p>
      <ul className="mt-3 space-y-1">{moves.map((m) => (
        <li key={m.id}><label className="flex min-h-11 cursor-pointer items-start gap-3 py-1 sm:min-h-0">
          <input type="checkbox" checked={keep.has(m.id)} className="mt-1 h-5 w-5 shrink-0 accent-[var(--color-iris)]"
            onChange={() => setKeep((k) => { const n = new Set(k); if (n.has(m.id)) n.delete(m.id); else n.add(m.id); return n; })} />
          <span className="font-serif text-[16px] leading-snug">{m.label}</span></label></li>))}</ul>
      <div className="mt-4 flex flex-wrap gap-2">
        <Button variant="primary" disabled={!keep.size} onClick={() => decide(id, "confirm", `Moved ${keep.size}.${left.length ? ` Kept ${left.length} where ${left.length === 1 ? "it was" : "they were"}.` : ""}`, left)}>
          Move {keep.size === moves.length ? `all ${moves.length}` : keep.size}</Button>
        <Button onClick={() => decide(id, "reject", "Kept them where they were.")}>Keep them where they are</Button>
      </div>
    </div>
  );
}
