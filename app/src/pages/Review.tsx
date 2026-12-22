import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Link, useLocation } from "react-router-dom";
import { api, kindName, type Duplicate, type MemoryDuplicate, type ReviewItem, type SourceChangedItem, type Undo } from "../api";
import { useChanges } from "../components/Messages";
import { Back } from "../components/Nav";
import { useUndoable } from "../components/Past";
import { More } from "../components/SpacePicker";
import { type Act, memories, MoveQuestion, SkillQuestion, Suggestion, useWaiting } from "../components/Waiting";
import { Button, Confirm, KindMark, LoadError, spaceName, Still, TextButton, useResting } from "../components/ui";

const li = "scroll-mt-6 px-4 py-5 outline-none sm:px-5";
const box = "mt-3 divide-y divide-rule rounded-lg border border-rule bg-sheet";

/** "Needs you": everything that waits for an answer, and under it, folded, what could be tidied up. Only what there is. */
export function Review({ onChange }: { onChange: () => void }) {
  const [dups, setDups] = useState<{ suggestions: Duplicate[]; memories: MemoryDuplicate[]; more?: boolean } | null>(null);
  // Answered pairs stay where they are, with what was answered, until the page is opened again: the next pair never comes
  // under the finger.
  const kept = useRef<Record<string, Answered>>({}), [answered, setAnswered] = useState(kept.current);
  const answer = useCallback((id: string, a: Answered | null) => { const { [id]: _, ...rest } = kept.current; setAnswered(kept.current = a ? { ...rest, [id]: a } : rest); }, []);
  const tidy = useCallback(() => api.duplicates().then((d) => setDups((was) => ({ suggestions: inPlace(was?.suggestions, d.suggestions, kept.current), memories: inPlace(was?.memories, d.memories, kept.current), more: d.more })), () => setDups((was) => was ?? { suggestions: [], memories: [] })), []);
  useEffect(() => { void tidy(); }, [tidy]);
  const { items, failed, load, act, busy } = useWaiting(true, () => { onChange(); void tidy(); });
  useChanges(() => { void load(); void tidy(); onChange(); });
  const { hash } = useLocation();
  const rules = items?.proposed.filter((p) => p.kind === "rule") ?? [], rest = items?.proposed.filter((p) => p.kind !== "rule") ?? [];
  const loose = rest.filter((p) => !p.citation), changed = items?.source_changed ?? [], skills = items?.skills ?? [], moves = items?.moves ?? [];
  const docs = [...rest.filter((p) => p.citation).reduce((acc, p) => { const k = p.citation!.document?.id ?? ""; return acc.set(k, [...(acc.get(k) ?? []), p]); }, new Map<string, ReviewItem[]>())];
  const pairs = dups ? [...dups.suggestions, ...dups.memories].map(pairOf) : [], open = pairs.filter((p) => !answered[p]).length + changed.length, extra = pairs.length + changed.length;
  // What is on the page, and in what order: when it changes, buttons rest a moment.
  const sig = JSON.stringify([items?.proposed.map((p) => p.id + p.seen), moves.map((m) => m.id + m.seen), skills.map((s) => s.skill + s.version), changed.map((m) => m.id), pairs]);
  // A link to one question, or to what can be tidied up: there, once it is on the page.
  const went = useRef("");
  useEffect(() => {
    if (!hash || went.current === hash || !items || !dups) return;
    went.current = hash;
    const el = document.getElementById(decodeURIComponent(hash.slice(1)));
    el?.scrollIntoView(); (el?.tagName === "DETAILS" ? el.querySelector<HTMLElement>("summary") : el)?.focus({ preventScroll: true });
  }, [hash, items, dups]);
  const none = items && dups && !items.proposed.length && !moves.length && !skills.length;

  return (
    <div>
      <Back to="/">Home</Back>
      <h1 className="text-[28px] font-semibold tracking-tight">Needs you</h1>
      {failed ? <div className="mt-4"><LoadError message={failed} retry={() => void load()} /></div> : null}
      {!items && !failed ? <div aria-busy className="mt-6 h-40 rounded-lg bg-sheet" /> : null}
      {none ? <p className="mt-2 text-graphite">Nothing needs you.</p> : null}

      <Still sig={sig} busy={busy}>
      {rules.length ? <Group title="Rules">{rules.map((p) => <li key={p.id + p.seen} id={p.id} tabIndex={-1} className={li}><Suggestion p={p} act={act} /></li>)}</Group> : null}
      {moves.length ? <Group title="Moves asked for by AI tools">{moves.map((m) => <li key={m.id + m.seen} id={m.id} tabIndex={-1} className={li}><MoveQuestion m={m} act={act} /></li>)}</Group> : null}
      {loose.length ? <Group title="Memories">{loose.map((p) => <li key={p.id + p.seen} id={p.id} tabIndex={-1} className={li}><Suggestion p={p} act={act} /></li>)}</Group> : null}
      {docs.length ? <section className="mt-8"><h2 className="text-[17px] font-semibold">From your documents</h2>
        {docs.map(([doc, ps]) => <DocumentGroup key={doc} doc={doc} items={ps} act={act} />)}</section> : null}
      {skills.length ? <Group title="Skills">{skills.map((s) => <li key={`${s.skill}-${s.version}`} className={li}><SkillQuestion s={s} /></li>)}</Group> : null}

      {extra && dups ? <details id="tidy" open={hash === "#tidy" || undefined} className="mt-10 scroll-mt-6 border-t border-rule pt-2">
        <More className="text-[15px] font-medium">Tidy up ({dups.more ? `more than ${open}` : open})</More>
        <ul className={box}>
          {dups.suggestions.map((d) => <MergeRow key={pairOf(d)} d={d} act={act} done={answered[pairOf(d)]} answer={answer} />)}
          {dups.memories.map((d) => <SameRow key={pairOf(d)} d={d} act={act} done={answered[pairOf(d)]} answer={answer} />)}
          {changed.map((m) => <SourceChangedRow key={m.id} m={m} act={act} />)}
        </ul>
      </details> : null}
      </Still>
    </div>
  );
}

const Group = ({ title, children }: { title: string; children: ReactNode }) => (
  <section className="mt-8"><h2 className="text-[17px] font-semibold">{title}</h2><ul className={box}>{children}</ul></section>);

/** What one document suggests. All at once is only for memories: rules are answered one by one, above. */
function DocumentGroup({ doc, items, act }: { doc: string; items: ReviewItem[]; act: Act }) {
  const title = items[0].citation!.document?.title ?? "A deleted document";
  return (
    <article className="mt-3 rounded-lg border border-rule bg-sheet" aria-label={title}>
      {doc && items.length > 1 ? <header className="flex flex-wrap items-center justify-between gap-3 border-b border-rule px-4 py-3 sm:px-5">
        <p className="min-w-0 font-medium">{title}</p>
        <div className="flex flex-wrap gap-2">
          <Button onClick={() => act(() => api.decideDocument(doc, "confirm", items), `Accepted ${memories(items.length)}.`)}>Accept all {items.length}</Button>
          <Confirm title={`Dismiss all ${items.length}?`} action="Dismiss all" body={<p>They're deleted, and this document won't suggest them again.</p>}
            onConfirm={() => act(() => api.decideDocument(doc, "reject", items), `Dismissed ${memories(items.length)}.`)} trigger={<Button>Dismiss all</Button>} />
        </div></header> : null}
      <ul className="divide-y divide-rule">{items.map((p) => <li key={p.id + p.seen} id={p.id} tabIndex={-1} className={li}><Suggestion p={p} act={act} /></li>)}</ul>
    </article>);
}

const Two = ({ children }: { children: ReactNode }) => <div className="mt-3 grid gap-5 sm:grid-cols-2 sm:gap-6">{children}</div>;

/** What was answered to a pair, and its way back. */
interface Answered { says: string; undo?: () => Promise<unknown> }
interface Pair { act: Act; done?: Answered; answer: (id: string, a: Answered | null) => void }
const pairOf = (d: { items: { id: string }[] }) => d.items.map((x) => x.id).join();
/** The pairs read again, without moving the ones that are on the page: those stay in their places while they are open or answered here. */
const inPlace = <T extends { items: { id: string }[] }>(was: T[] = [], now: T[] = [], answered: Record<string, Answered>): T[] => {
  const there = new Set(now.map(pairOf)), stay = was.filter((d) => there.has(pairOf(d)) || answered[pairOf(d)]), seen = new Set(stay.map(pairOf));
  return [...stay, ...now.filter((d) => !seen.has(pairOf(d)))];
};

/** A pair, or what was answered to it. The focus stays here either way. */
function Row({ id, says, done, act, answer, children }: Pair & { id: string; says: string; children: ReactNode }) {
  const el = useRef<HTMLLIElement>(null), was = useRef(done);
  useEffect(() => { if (was.current !== done) el.current?.focus({ preventScroll: true }); was.current = done; }, [done]);
  return (
    <li ref={el} tabIndex={-1} className={li}><div role="status">{done ? <p className="flex flex-wrap items-center gap-x-3 text-[15px]">{done.says}
      {done.undo ? <TextButton onClick={() => act(async () => { await done.undo!(); answer(id, null); }, null)}>Undo</TextButton> : null}</p> : null}</div>
      {done ? null : <><p className="font-medium">{says}</p>{children}</>}</li>);
}
const both = (a: string, b: string, { act, answer }: Pair) => (
  <Button className="mt-4" onClick={() => act(async () => { await api.notDuplicate(a, b); answer(`${a},${b}`, { says: "Kept both.", undo: () => api.askAgain(a, b) }); }, null)}>Keep both</Button>);

/** Two people or projects that look like one. When more people see the first, the second's names and description go there
 *  only if the person says so. */
function MergeRow({ d, ...p }: { d: Duplicate } & Pair) {
  const [share, setShare] = useState(false), rests = useResting();
  const [a, b] = d.items;
  const card = (x: Duplicate["items"][number], other: Duplicate["items"][number], button: boolean) => (
    <div className="min-w-0"><p className="font-serif text-[18px] [overflow-wrap:anywhere]">{x.label}</p>
      <p className="text-[13px] text-graphite">{memories(x.memories)}{x.space.startsWith("~") ? "" : `, in ${spaceName(x.space)}`}{x.aliases.length ? `, also called ${x.aliases.slice(0, 3).join(", ")}` : ""}</p>
      {button ? <Button className="mt-2" aria-label={`Keep this one: ${x.label}`} onClick={() => { const says = `${other.label} is part of ${x.label} now.`; void p.act(async () => { await api.merge(x.id, other.id, share); p.answer(pairOf(d), { says }); }, null); }}>Keep this one</Button> : null}</div>);
  return (
    <Row {...p} id={pairOf(d)} says="Are these the same?">
      <Two>{card(a, b, true)}{card(b, a, !d.widens)}</Two>
      {d.widens ? <label className="mt-3 flex min-h-11 cursor-pointer items-start gap-3 text-sm"><input type="checkbox" aria-disabled={rests} checked={share} onChange={(e) => setShare(e.target.checked)} className="mt-0.5 h-5 w-5 shrink-0 accent-[var(--color-iris)]" />
        <span>Also show the names and description of the second one to everyone in {spaceName(a.space)}</span></label> : null}
      {both(a.id, b.id, p)}
    </Row>);
}

function SameRow({ d, ...p }: { d: MemoryDuplicate } & Pair) {
  const [a, b] = d.items;
  const keep = (id: string, other: string) => {
    const undo = async () => { if (!(await api.putBack([other])).back) throw new Error("The other one changed since, so it stays as it is. It is in History."); };
    void p.act(async () => { await api.keepMemory(id, other); p.answer(pairOf(d), { says: "Kept. The other one ended.", undo }); }, null);
  };
  const card = (x: MemoryDuplicate["items"][number], other: string) => (
    <div className="min-w-0"><p className="font-serif text-[17px] leading-snug">{x.text}</p>
      <p className="mt-1 text-[13px] text-graphite">{kindName(x.kind)}{x.about ? ` about ${x.about}` : ""}{x.space.startsWith("~") ? "" : `, in ${spaceName(x.space)}`}, {new Date(x.updated_at).toLocaleDateString(undefined, { day: "numeric", month: "short" })}</p>
      <Button className="mt-2" aria-label={`Keep this one: ${x.text}`} onClick={() => keep(x.id, other)}>Keep this one</Button></div>);
  return <Row {...p} id={pairOf(d)} says="These say nearly the same."><Two>{card(a, b.id)}{card(b, a.id)}</Two>{both(a.id, b.id, p)}</Row>;
}

/** A memory whose document changed: what it says, and the passage as it is now (Knowledge Library §9.5). */
function SourceChangedRow({ m, act }: { m: SourceChangedItem; act: Act }) {
  const undoable = useUndoable();
  const c = m.citation, d = c.document, gone = c.status === "deleted";
  return (
    <li className={li}>
      <p className="font-medium">{gone ? "The document behind this was deleted. Is it still true?" : "The document behind this changed. Is it still true?"}</p>
      <div className="mt-3"><KindMark kind={m.kind} label={kindName(m.kind)} /><p className="mt-1 font-serif text-[18px] leading-snug">{m.text}</p>{c.quote ? <p className="mt-1 text-sm text-graphite">It quoted: <q>{c.quote}</q></p> : null}</div>
      {c.passage || d ? <figure className="mt-3 border-l-2 border-rule pl-3">
        <figcaption className="text-[13px] text-graphite">{d ? <>Now in <Link className="text-iris underline" to={{ pathname: `/knowledge/${d.id}`, search: `?space=${encodeURIComponent(d.space)}`, hash: c.anchor ? `#${c.anchor}` : "" }}>{d.title}</Link></> : "A deleted document"}</figcaption>
        {c.passage ? <blockquote tabIndex={0} className="mt-1 max-h-60 overflow-y-auto whitespace-pre-wrap text-[14px] leading-relaxed">{c.passage}</blockquote> : null}</figure> : null}
      <div className="mt-4 flex flex-wrap gap-2">
        <Button onClick={() => act(() => api.stillTrue(m.id), "Kept.")}>Keep it</Button>
        <Button onClick={() => act(() => api.end(m.id), (r) => undoable({ text: "Ended. Your AI tools stop using it." }, (r as { undo?: Undo }).undo))}>End it</Button>
      </div>
    </li>);
}
