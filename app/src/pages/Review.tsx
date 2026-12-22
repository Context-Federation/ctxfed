import { useEffect, useState } from "react";
import { api, kindName, type Duplicate, type MemoryDuplicate, type MoveItem, type ReviewItem, type SkillWaiting, type SourceChangedItem } from "../api";
import { WARNING_TEXT } from "./Skills";
import { Link } from "react-router-dom";
import { Button, Confirm, inputCls, KindMark, list, LoadError, plural, spaceName } from "../components/ui";
import { useMessages } from "../components/Messages";

export function Review({ onChange }: { onChange: () => void }) {
  const [items, setItems] = useState<{ proposed: ReviewItem[]; moves: MoveItem[]; skills?: SkillWaiting[]; source_changed?: SourceChangedItem[] } | null>(null);
  const [dups, setDups] = useState<Duplicate[] | null>(null);
  const [memDups, setMemDups] = useState<MemoryDuplicate[]>([]);
  const { setNotice, setError } = useMessages();
  const [failed, setFailed] = useState("");
  const load = () => Promise.all([api.review().then(setItems), api.duplicates().then((d) => { setDups(d.suggestions); setMemDups(d.memories ?? []); })]).then(() => setFailed(""), (e: Error) => setFailed(e.message));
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
  // Proposals drafted from documents are grouped by document, with the cited passage beside each (Knowledge Library §9.5).
  const fromDocs = items?.proposed.filter((p) => p.citation) ?? [];
  const others = items?.proposed.filter((p) => !p.citation) ?? [];
  const docGroups = [...fromDocs.reduce((acc, p) => { const k = p.citation!.document?.id ?? "gone"; return acc.set(k, [...(acc.get(k) ?? []), p]); }, new Map<string, ReviewItem[]>())];
  const skills = items?.skills ?? [];
  const changed = items?.source_changed ?? [];
  const empty = items && dups && !items.proposed.length && !items.moves.length && !skills.length && !dups.length && !memDups.length && !changed.length;

  return (
    <div>
      <h1 className="text-[28px] font-semibold tracking-tight">Review</h1>
      <p className="mt-1 max-w-[60ch] text-graphite">Things that need your decision.</p>
      {failed ? <div className="mt-4"><LoadError message={failed} retry={() => void load()} /></div> : null}
      {empty ? <div className="mt-8 border-y border-rule py-10 text-center"><p className="font-medium">Nothing waiting.</p><p className="mt-1 text-sm text-graphite">New rules from your AI tools, and likely duplicates, will show up here. You can also write rules yourself.</p>
        <Link to="/context?add=1" className="mt-4 inline-flex min-h-11 items-center rounded-md bg-iris px-4 text-sm font-medium text-white dark:text-paper sm:min-h-9">Write a rule</Link></div> : null}
      {docGroups.length ? <section className="mt-8" aria-labelledby="docs-h">
        <h2 id="docs-h" className="text-[17px] font-semibold">Drafted from documents</h2>
        <p className="mt-1 max-w-[60ch] text-sm text-graphite">Memories drafted from your knowledge library. Check each against its passage: nothing reaches your AI tools until you confirm it.</p>
        {docGroups.map(([doc, ps]) => <DocumentGroup key={doc} doc={doc} items={ps} act={act} />)}
      </section> : null}
      {changed.length ? <section className="mt-8" aria-labelledby="changed-h">
        <h2 id="changed-h" className="text-[17px] font-semibold">Source changed</h2>
        <p className="mt-1 max-w-[60ch] text-sm text-graphite">These memories cite a passage that changed or was deleted in a later sync. Nothing changes on its own: check each one, then keep it or end it.</p>
        <ul className="mt-3 divide-y divide-rule rounded-md border border-rule bg-sheet">{changed.map((m) => <SourceChangedRow key={m.id} m={m} act={act} />)}</ul>
      </section> : null}
      {others.length ? <h2 className="mt-8 text-[17px] font-semibold">Rules waiting for you</h2> : null}
      {others.length ? <ul className="mt-3 divide-y divide-rule rounded-md border border-rule bg-sheet">{others.map((r) => (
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
        <ul className="mt-3 divide-y divide-rule rounded-md border border-rule bg-sheet">{dups.map((d) => <MergeRow key={d.items.map((x) => x.id).join()} d={d} act={act} />)}</ul></section> : null}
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
      {items?.moves.length ? <section className="mt-10"><h2 className="text-[15px] font-semibold">Moves waiting for you</h2>
        <p className="mt-1 max-w-[60ch] text-sm text-graphite">Other people would start or stop seeing these, so they move only when you say so.</p>
        {groups.map(([g, ms]) => <MoveGroup key={g} id={g} moves={ms} decide={decide} />)}
        {single.length ? <ul className="mt-2 divide-y divide-rule border-y border-rule">{single.map((m) => (
          <li key={m.id} className="flex flex-wrap items-center justify-between gap-3 py-4"><span><span className="font-serif text-[17px]">{m.label}</span>
            <span className="block text-[13px] text-graphite">from {place(m.from)} to {place(m.to)}. {moveEffect(m)}</span></span>
            <span className="flex gap-2"><Button variant="primary" onClick={() => decide(m.id, "confirm", m.then_owner ? `Moved. The rule applies there once an owner of ${place(m.to)} confirms it.` : "Moved.")}>Move it</Button><Button onClick={() => decide(m.id, "reject", "Kept where it was.")}>Keep it where it is</Button></span></li>))}</ul> : null}</section> : null}
    </div>
  );
}

/** A space inside a sentence: "from your own space to novapay". */
const place = (p: string) => (p === "~" ? "your own space" : p.startsWith("~/") ? `your own ${p.slice(2)}` : p);

/** Who starts or stops seeing it, in one sentence. */
const moveEffect = (m: Pick<MoveItem, "from" | "to" | "widens" | "takes" | "then_owner">, it = "it") => [m.widens !== false ? `Everyone in ${place(m.to)} would see ${it}.` : "",
  m.takes ? `Others in ${place(m.from)} would no longer see ${it}.` : "",
  m.then_owner ? `A rule applies there once an owner of ${place(m.to)} confirms it.` : ""].filter(Boolean).join(" ");

/** Two people, projects or organisations that look like one. When more people see the first, the second's names and
 *  description go there only if the person says so. */
function MergeRow({ d, act }: { d: Duplicate; act: (f: () => Promise<unknown>, msg: string) => Promise<void> }) {
  const [share, setShare] = useState(false);
  const [keep, drop] = d.items;
  const card = (x: Duplicate["items"][number], role: string) => (
    <div className="min-w-0 flex-1"><span className="text-[12px] text-graphite">{role}</span>
      <p className="truncate font-serif text-[18px]">{x.label}</p>
      <p className="text-[12px] text-graphite">{x.space.startsWith("~") ? spaceName(x.space) : `In ${x.space}`} · {x.memories} {x.memories === 1 ? "memory" : "memories"}, {x.links} {x.links === 1 ? "link" : "links"}{x.aliases.length ? `, also called ${x.aliases.slice(0, 3).join(", ")}` : ""}</p></div>);
  return (
    <li className="px-5 py-5">
      <p className="text-[13px] text-graphite">Same type, {d.reason}</p>
      <div className="mt-2 flex flex-col gap-3 sm:flex-row sm:items-start sm:gap-6">{card(keep, "Keeps its name")}{card(drop, d.widens && !share ? "Its name stays private" : "Becomes an alias")}</div>
      {d.widens ? <label className="mt-3 flex cursor-pointer items-start gap-3 text-[14px]"><input type="checkbox" checked={share} onChange={(e) => setShare(e.target.checked)} className="mt-0.5 h-5 w-5 shrink-0 accent-[var(--color-iris)]" />
        <span>Also show its names and description to everyone in {spaceName(keep.space)}
          <span className="block text-[13px] text-graphite">Fewer people see the second one, so it can't be the one that's kept.</span></span></label> : null}
      <div className="mt-4 flex flex-wrap gap-2">
        <Button variant="primary" onClick={() => act(() => api.merge(keep.id, drop.id, share), `Merged "${drop.label}" into "${keep.label}".`)}>Merge into {keep.label.length > 24 ? "the first" : keep.label}</Button>
        {!d.widens ? <Button onClick={() => act(() => api.merge(drop.id, keep.id), `Merged "${keep.label}" into "${drop.label}".`)}>Keep {drop.label.length > 24 ? "the second" : drop.label} instead</Button> : null}
        <Button variant="plain" className="text-graphite" onClick={() => act(() => api.notDuplicate(keep.id, drop.id), "Got it. They won't be suggested again.")}>They're different</Button>
      </div>
    </li>
  );
}

function MoveGroup({ id, moves, decide }: { id: string; moves: MoveItem[];
  decide: (id: string, action: "confirm" | "reject", msg: string, except?: string[]) => Promise<void> }) {
  const [keep, setKeep] = useState<Set<string>>(new Set(moves.map((m) => m.id)));
  const one = moves.length === 1, them = one ? "it" : "them", what = moves.every((m) => m.record.startsWith("mem_")) ? plural(moves.length, "memory", "memories") : plural(moves.length, "thing");
  const left = moves.filter((m) => !keep.has(m.id)).map((m) => m.id);
  // The items can come from several spaces, so say what holds for any of them.
  const effect = moveEffect({ ...(moves.find((m) => m.takes) ?? moves[0]), widens: moves.some((m) => m.widens !== false), then_owner: moves.some((m) => m.then_owner) }, them);
  const froms = [...new Set(moves.map((m) => m.from))].filter((f) => f !== "~");
  return (
    <div className="mt-3 rounded-md border border-rule bg-sheet px-5 py-5">
      <p className="font-medium">Move {what}{froms.length ? ` from ${list(froms.map(place))}` : ""} to {place(moves[0].to)}</p>
      <p className="mt-1 text-[13px] text-graphite">{effect}{one ? "" : " Untick any that should stay where they are."}</p>
      {one ? <p className="mt-3 font-serif text-[16px] leading-snug">{moves[0].label}</p> : <ul className="mt-3 space-y-1">{moves.map((m) => (
        <li key={m.id}><label className="flex min-h-11 cursor-pointer items-start gap-3 py-1 sm:min-h-0">
          <input type="checkbox" checked={keep.has(m.id)} className="mt-1 h-5 w-5 shrink-0 accent-[var(--color-iris)]"
            onChange={() => setKeep((k) => { const n = new Set(k); if (n.has(m.id)) n.delete(m.id); else n.add(m.id); return n; })} />
          <span className="font-serif text-[16px] leading-snug">{m.label}</span></label></li>))}</ul>}
      <div className="mt-4 flex flex-wrap gap-2">
        <Button variant="primary" disabled={!keep.size} onClick={() => decide(id, "confirm", one ? "Moved." : `Moved ${keep.size}.${left.length ? ` Kept ${left.length} where ${left.length === 1 ? "it was" : "they were"}.` : ""}`, left)}>
          Move {one ? "it" : keep.size === moves.length ? `all ${moves.length}` : keep.size}</Button>
        <Button onClick={() => decide(id, "reject", `Kept ${them} where ${one ? "it was" : "they were"}.`)}>Keep {them} here</Button>
      </div>
    </div>
  );
}

const STATUS_NOTE: Record<string, string> = {
  moved: "The passage moved within the document since this was drafted; it still says the same.",
  changed: "The document changed since this was drafted. Check the passage below still says this.",
  deleted: "The document was deleted since this was drafted.",
};

/** One document's proposals: the passage beside each, decided one by one or all at once. */
function DocumentGroup({ doc, items, act }: { doc: string; items: ReviewItem[]; act: (f: () => Promise<unknown>, msg: string) => Promise<void> }) {
  const d = items[0].citation!.document;
  const confirmable = items.filter((p) => p.kind !== "rule");
  const memories = (n: number) => plural(n, "memory", "memories");
  return (
    <article className="mt-4 rounded-md border border-rule bg-sheet" aria-label={d ? `From ${d.title}` : "From a deleted document"}>
      <header className="flex flex-wrap items-start justify-between gap-3 border-b border-rule px-5 py-4">
        <div className="min-w-0">
          <p className="font-medium">{d ? (d.url ? <a href={d.url} target="_blank" rel="noreferrer noopener" className="underline decoration-rule underline-offset-4 hover:decoration-ink">{d.title}</a> : d.title) : "A deleted document"}</p>
          <p className="text-[13px] text-graphite">{d ? `${d.source_kind === "upload" ? "Uploaded" : d.source_kind === "github" ? "GitHub" : d.source_kind === "linear" ? "Linear" : d.source_kind}, in ${spaceName(d.space)} · ` : ""}{memories(items.length)} drafted by {items[0].by}</p>
        </div>
        {d ? <div className="flex flex-wrap gap-2">
          {confirmable.length > 1 ? <Button variant="primary" onClick={() => act(() => api.decideDocument(doc, "confirm"), `Confirmed ${memories(confirmable.length)} from ${d.title}.`)}>Confirm all {confirmable.length}</Button> : null}
          {items.length > 1 ? <Confirm title={`Reject all ${items.length} from this document?`} action="Reject all"
            body={<p>They're deleted, and the same drafts from this document won't be offered again.</p>}
            onConfirm={() => act(() => api.decideDocument(doc, "reject"), `Rejected ${memories(items.length)}.`)} trigger={<Button>Reject all…</Button>} /> : null}
        </div> : null}
      </header>
      <ul className="divide-y divide-rule">{items.map((p) => <ProposalRow key={p.id} p={p} act={act} />)}</ul>
    </article>
  );
}

function ProposalRow({ p, act }: { p: ReviewItem; act: (f: () => Promise<unknown>, msg: string) => Promise<void> }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(p.text);
  const [detail, setDetail] = useState(p.detail ?? "");
  const c = p.citation!;
  const rule = p.kind === "rule";
  const confirmed = rule ? "Confirmed. Your AI tools follow it from their next conversation." : "Confirmed. Your AI tools know it from their next conversation.";
  return (
    <li className="px-5 py-5">
      <div className="grid gap-4 md:grid-cols-2 md:gap-6">
        <div className="min-w-0">
          <KindMark kind={p.kind} label={kindName(p.kind)} />{p.about ? <span className="ml-2 text-[13px] text-graphite">about {p.about}</span> : null}
          {editing ? <div className="mt-2 space-y-2">
            <label className="block text-[13px] font-medium" htmlFor={`t-${p.id}`}>What to remember</label>
            <textarea id={`t-${p.id}`} className={`${inputCls} font-serif text-[17px]`} rows={3} value={text} onChange={(e) => setText(e.target.value)} />
            <label className="block text-[13px] font-medium" htmlFor={`d-${p.id}`}>Why, or more detail (optional)</label>
            <textarea id={`d-${p.id}`} className={inputCls} rows={2} value={detail} onChange={(e) => setDetail(e.target.value)} />
          </div> : <>
            <p className="mt-1 font-serif text-[19px] leading-snug">{p.text}</p>
            {p.detail ? <p className="mt-1 text-[15px] text-graphite">{p.detail}</p> : null}
          </>}
          <p className="mt-1 text-[13px] text-graphite">{p.space.startsWith("~") ? "Only you would see it" : `Saved in ${spaceName(p.space)}`}</p>
          {p.widening ? <p className="mt-2 text-[13px] text-danger">More people can see {spaceName(p.space)} than this document: confirming shares what it says with them.</p> : null}
          {p.possible_duplicate ? <div className="mt-3 rounded-md border border-rule bg-paper px-3 py-2 text-[14px]">
            <p className="text-graphite">You already have something similar:</p>
            <p className="font-serif text-[16px]">{p.possible_duplicate.text}</p>
            <Button variant="plain" className="mt-1 px-0" onClick={() => act(() => api.keepExisting(p.id, p.possible_duplicate!.id), "Kept the existing memory and added this document as its source.")}>Keep that one, add this source to it</Button>
          </div> : null}
        </div>
        <figure className="min-w-0 border-l-2 border-rule pl-4">
          <figcaption className="text-[12px] text-graphite">{c.heading_path.length ? c.heading_path.join(" › ") : "Cited passage"}{c.anchor ? ` · ${c.anchor}` : ""}</figcaption>
          {STATUS_NOTE[c.status] ? <p className="mt-1 text-[13px] text-danger">{STATUS_NOTE[c.status]}</p> : null}
          {c.passage ? <blockquote className="mt-1 max-h-60 overflow-y-auto whitespace-pre-wrap text-[14px] leading-relaxed text-ink">{c.passage}</blockquote> : <p className="mt-1 text-[14px] text-graphite">No passage to show.</p>}
        </figure>
      </div>
      <div className="mt-3 flex flex-wrap gap-2">
        {editing ? <>
          <Button variant="primary" disabled={!text.trim()} onClick={() => act(() => api.confirmEdited(p.id, text, detail.trim() || null), confirmed)}>Save and confirm</Button>
          <Button onClick={() => { setEditing(false); setText(p.text); setDetail(p.detail ?? ""); }}>Cancel</Button>
        </> : <>
          <Button variant="primary" onClick={() => act(() => api.decide(p.id, "confirm"), confirmed)}>{rule ? "Confirm rule" : "Confirm"}</Button>
          <Button onClick={() => setEditing(true)}>Edit</Button>
          <Button onClick={() => act(() => api.decide(p.id, "reject"), "Rejected. It won't be drafted from this document again.")}>Reject</Button>
        </>}
      </div>
    </li>
  );
}

/** A confirmed memory whose cited passage changed: what it says, what it quoted, and the passage now (Knowledge Library §9.5). */
function SourceChangedRow({ m, act }: { m: SourceChangedItem; act: (f: () => Promise<unknown>, msg: string) => Promise<void> }) {
  const c = m.citation, d = c.document;
  const passageLink = d ? { pathname: `/knowledge/${d.id}`, search: `?space=${encodeURIComponent(d.space)}`, hash: c.anchor ? `#${c.anchor}` : "" } : null;
  return (
    <li className="px-5 py-5">
      <div className="grid gap-4 md:grid-cols-2 md:gap-6">
        <div className="min-w-0">
          <KindMark kind={m.kind} label={kindName(m.kind)} />{m.about ? <span className="ml-2 text-[13px] text-graphite">about {m.about}</span> : null}
          <p className="mt-1 font-serif text-[19px] leading-snug">{m.text}</p>
          <p className="mt-1 text-[13px] text-graphite">{m.space.startsWith("~") ? "Only you can see it" : `In ${spaceName(m.space)}`}</p>
          {c.quote ? <p className="mt-2 text-[14px] text-graphite">It quoted: <q className="text-ink">{c.quote}</q></p> : null}
        </div>
        <figure className="min-w-0 border-l-2 border-rule pl-4">
          <figcaption className="text-[12px] text-graphite">{d ? <>{d.title}{c.heading_path.length ? ` › ${c.heading_path.join(" › ")}` : ""}{c.anchor ? ` · ${c.anchor}` : ""}</> : "A deleted document"}</figcaption>
          <p className="mt-1 text-[13px] text-danger">{c.status === "deleted" ? "The document it cites was deleted." : "The cited passage changed. This is the closest passage now:"}</p>
          {c.passage ? <blockquote className="mt-1 max-h-60 overflow-y-auto whitespace-pre-wrap text-[14px] leading-relaxed text-ink">{c.passage}</blockquote> : null}
          {passageLink ? <Link to={passageLink} className="mt-2 inline-block text-[14px] font-medium text-iris underline">Open the passage in {d!.title}</Link> : null}
        </figure>
      </div>
      <div className="mt-3 flex flex-wrap gap-2">
        <Button variant="primary" onClick={() => act(() => api.stillTrue(m.id), c.status === "deleted" ? "Kept. It no longer cites the deleted document." : "Kept. It now cites the passage as it is.")}>Still true</Button>
        <Confirm title="End this memory?" action="End memory" onConfirm={() => act(() => api.end(m.id), "Ended. It stays in its history, and your AI tools no longer get it.")}
          body={<><p className="font-serif text-[16px] text-ink">"{m.text}"</p><p className="mt-2">It stays in its history. To say what changed instead, add the new version in Context.</p></>}
          trigger={<Button>End it…</Button>} />
      </div>
    </li>
  );
}
