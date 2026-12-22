import { ChevronRight, Ellipsis, FileText, History, Import, ListChecks, MessagesSquare, Network, Plus, ScrollText, Search, SlidersHorizontal, X } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { api, KINDS, kindName, type EntityItem, type Me, type MemoryItem, type Undo } from "../api";
import { Editor } from "../components/Editor";
import { sharing } from "../components/Layout";
import { ActionMenu, type MenuItem } from "../components/ActionMenu";
import { announceChange, DockBar, type Message, useChanges, useMessages } from "../components/Messages";
import { MoveSheet } from "../components/MoveSheet";
import { ContextTabs } from "../components/Nav";
import { useUndo } from "../components/Past";
import { planOf } from "../components/plan";
import { Button, day, inputCls, KindMark, LoadError, plural, Sheet, spaceName } from "../components/ui";
import { keepOrder, type Order } from "./order";

export const TYPE: Record<string, string> = { you: "You", person: "Person", organization: "Organisation", project: "Project", repo: "Repository",
  system: "Tool or system", tool: "Tool", place: "Place", concept: "Topic", event: "Event", document: "Document" };
const memories = (n: number) => plural(n, "memory", "memories");
const LIMIT = 500;                 // what the server sends at once
const SHOWN = 5;                   // memories of one person or project before "Show all"
const chip = (on: boolean) => `min-h-11 rounded-full border px-3 py-1 text-[13px] lg:min-h-8 ${on ? "border-ink bg-ink text-paper" : "border-rule bg-sheet text-graphite hover:text-ink"}`;

export function Context({ me, onChange }: { me: Me; onChange: () => void }) {
  const [params, setParams] = useSearchParams();
  const q = params.get("q") ?? "", kind = params.get("kind") ?? "", space = params.get("space") ?? "", about = params.get("about") ?? "", old = params.get("old") ?? "", brought = params.get("brought") ?? "";
  const [data, setData] = useState<{ memories: MemoryItem[]; entities: EntityItem[] } | null>(null);
  const [failed, setFailed] = useState("");
  const { setNotice, say } = useMessages(), navigate = useNavigate();
  // Opened from a shared space's page to add something there: that is where it is saved, and where they go back to.
  const [into, setInto] = useState(params.get("add") && me.spaces.some((s) => s.path === space && s.writable) ? space : "~");
  const back = () => { setEditing(null); if (!into.startsWith("~")) navigate(`/spaces/${into}`, { replace: true }); else setInto("~"); };
  const [editing, setEditing] = useState<MemoryItem | "new" | null>(params.get("add") ? "new" : null);
  const [search, setSearch] = useState(q);
  // Selecting many items to move or tag at once (spec §5.4.4.1).
  const [selecting, setSelecting] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [moving, setMoving] = useState<string[] | null>(null);
  const [filtering, setFiltering] = useState(false);
  const shares = sharing(me);

  // Rows and groups keep their places until the page is opened again or looks for something else.
  const order = useRef<{ rows: Order | null; groups: Order | null }>({ rows: null, groups: null }), looking = JSON.stringify([q, kind, space, about, old, brought]), looked = useRef(looking);
  if (looked.current !== looking) { looked.current = looking; order.current = { rows: null, groups: null }; }
  const [open, setOpen] = useState<Set<string>>(new Set()), [mark, setMark] = useState("");

  const load = useCallback(() => { api.context({ q, kind, space, about, old, brought }).then((d) => { setData(d); setFailed(""); }, (e: Error) => setFailed(e.message)); }, [q, kind, space, about, old, brought]);
  useChanges(() => { load(); onChange(); });
  useEffect(load, [load]);
  useEffect(() => { const t = setTimeout(() => set("q", search.trim()), 250); return () => clearTimeout(t); }, [search]); // eslint-disable-line react-hooks/exhaustive-deps

  // Updates one filter from the latest URL, so a delayed search update never undoes a filter chosen meanwhile.
  function set(key: string, value: string) {
    // Read the address bar, not `params`: React Router's updater can hand back an older copy.
    const now = new URLSearchParams(window.location.search);
    const next = new URLSearchParams(now);
    if (value) next.set(key, value); else next.delete(key);
    next.delete("add");
    if (next.toString() !== now.toString()) setParams(next, { replace: true });
  }
  // Saving makes a new version: its row comes into view, marked for a moment, once the list shows it. The focus goes there too,
  // or with Undo to the message first.
  const saved = useRef({ id: "", focus: false });
  useLayoutEffect(() => {
    const { id, focus } = saved.current, row = id && document.getElementById(`m-${id}`);
    if (!row) return;
    saved.current = { id: "", focus: false };
    row.scrollIntoView({ block: "nearest" });
    if (focus) row.focus({ preventScroll: true });
  }, [data]);
  const tell = useUndo();
  const done = (msg: string, id?: string, where = "~", undo?: Undo) => {
    if (!into.startsWith("~") && editing === "new") { back(); say({ text: msg, link: { to: `/context?space=${encodeURIComponent(where)}`, label: "See it" } }); onChange(); return; }
    saved.current = { id: id ?? "", focus: !undo }; setMark(id ?? ""); tell({ text: msg, back: id && `m-${id}` }, undo); setEditing(null); load(); onChange();
  };
  const pick = (ids: string[], on: boolean) => setSelected((cur) => { const n = new Set(cur); for (const id of ids) if (on) n.add(id); else n.delete(id); return n; });
  // The button that was pressed is gone: the focus goes to the one that took its place.
  const top = useRef<HTMLDivElement>(null), chips = useRef<HTMLDivElement>(null), was = useRef(false);
  useEffect(() => { if (was.current !== selecting && (selecting || document.activeElement === document.body)) top.current?.querySelector<HTMLElement>(selecting ? "button" : "[aria-expanded]")?.focus(); was.current = selecting; }, [selecting]);
  const stopSelecting = () => { setSelecting(false); setSelected(new Set()); };

  // Group by subject: you first, then the people and projects with most memories.
  const groups = useMemo(() => {
    if (!data) return [];
    const g = new Map<string, { id: string; label: string; me: boolean; items: MemoryItem[] }>(), byId = new Map(data.memories.map((m) => [m.id, m]));
    const o = order.current, rows = o.rows = keepOrder(o.rows, data.memories.map((m) => m.id));
    for (const m of rows.all.flatMap((id) => byId.get(id) ?? [])) {
      const subject = m.about[0] ?? { id: "_", label: "General", me: false };
      const cur = g.get(subject.id) ?? { id: subject.id, label: subject.me ? "About you" : subject.label, me: subject.me, items: [] };
      cur.items.push(m); g.set(subject.id, cur);
    }
    const sorted = [...g.values()].sort((a, b) => (a.me ? -1 : b.me ? 1 : b.items.length - a.items.length)), groups = o.groups = keepOrder(o.groups, sorted.map((x) => x.id));
    return groups.all.flatMap((id) => g.get(id) ?? []).sort((a, b) => Number(b.me) - Number(a.me));
  }, [data]);
  const entity = (id: string) => data?.entities.find((e) => e.id === id);
  const focus = about ? entity(about) : undefined;

  const clear = () => { setSearch(""); setParams(new URLSearchParams(), { replace: true }); };
  // What narrows the list now. Each goes away with one tap; the kinds are always there on a wide screen.
  const filters = [...(kind ? [{ key: "kind", label: KINDS.find((k) => k.id === kind)?.many ?? kind, narrow: true }] : []), ...(space ? [{ key: "space", label: spaceName(space), narrow: false }] : []),
    ...(old ? [{ key: "old", label: "Needs an update", narrow: false }] : []), ...(brought ? [{ key: "brought", label: "Just brought in", narrow: false }] : [])];
  const gone = useRef(-1);
  const unfilter = (key: string, i: number) => { gone.current = i; set(key, ""); };
  useEffect(() => {
    if (gone.current < 0) return;
    const left = chips.current?.querySelectorAll<HTMLElement>("li button");
    (left?.[Math.min(gone.current, left.length - 1)] ?? chips.current?.querySelector<HTMLElement>("[data-filter]"))?.focus();
    gone.current = -1;
  }, [filters.length]);
  const any = !!(q || about || filters.length);
  // People and projects nothing is saved about yet: last, and only on the plain list.
  const bare = !data || kind || old || brought || about ? [] : data.entities.filter((e) => e.type !== "you" && !e.memories);
  // Every one of them, by name, whatever the list shows now.
  const names = useRef<EntityItem[]>([]);
  if (data && (!(q || space) || !names.current.length)) names.current = data.entities.filter((e) => e.type !== "you" && e.memories);
  const subjects = [...new Map([...names.current, ...(focus && focus.type !== "you" ? [focus] : [])].map((e) => [e.id, e])).values()].sort((a, b) => a.label.localeCompare(b.label));
  const more: MenuItem[] = [
    ...(data?.memories.some((m) => m.writable) ? [{ label: "Select several", icon: ListChecks, run: () => setSelecting(true) }] : []),
    { label: "Map", icon: Network, to: "/map" }, { label: "History", icon: History, to: "/timeline" },
    ...(me.counts.skills ? [{ label: "Skills", icon: ScrollText, to: "/skills" }] : []),
    ...(me.features.includes("knowledge") && !me.counts.documents ? [{ label: "Add documents", icon: FileText, note: me.documents_closed ? planOf(me.documents_closed) : undefined, to: me.documents_closed ? "/knowledge" : "/knowledge?add=1" }] : []),
    ...(me.features.includes("library") && !me.counts.chats ? [{ label: "Keep your chats", icon: MessagesSquare, to: "/chats" }] : []),
    { label: "Bring things in", icon: Import, to: "/settings/import" }];

  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="min-w-0 text-[28px] font-semibold tracking-tight">Context</h1>
        <div ref={top} className="flex shrink-0 gap-2">
          {selecting ? <Button key="done" onClick={stopSelecting}>Done</Button> : <>
            <Button variant="primary" onClick={() => setEditing("new")}><Plus size={16} aria-hidden />Add</Button><div className="relative"><ActionMenu label="More" icon={<Ellipsis size={16} aria-hidden />} items={more} /></div></>}
        </div>
      </div>
      <ContextTabs me={me} on="memories" />

      <div ref={chips}><div className="mt-4 flex gap-2">
        <label className="relative min-w-0 flex-1"><span className="sr-only">Search</span>
          <Search size={16} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-graphite" aria-hidden />
          <input type="search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search" className={`${inputCls} pl-9`} /></label>
        <Button data-filter onClick={() => setFiltering(true)}><SlidersHorizontal size={16} aria-hidden />Filter</Button>
      </div>
      <div role="group" aria-label="Kind" className="mt-3 hidden flex-wrap gap-2 lg:flex">
        {[{ id: "", many: "Everything" }, ...KINDS].map((k) => <button key={k.id} onClick={() => set("kind", k.id)} aria-pressed={kind === k.id} className={chip(kind === k.id)}>{k.many}</button>)}
      </div>
      {filters.length ? <ul aria-label="Filters" className={`mt-3 flex-wrap gap-2 ${filters.some((f) => !f.narrow) ? "flex" : "flex lg:hidden"}`}>{filters.map((f, i) => (
        <li key={f.key} className={f.narrow ? "lg:hidden" : ""}><button onClick={() => unfilter(f.key, i)} aria-label={`Remove filter: ${f.label}`} className="inline-flex min-h-11 items-center gap-1.5 rounded-full bg-ink py-1 pl-3 pr-2.5 text-[13px] text-paper lg:min-h-8">{f.label}<X size={14} aria-hidden /></button></li>))}</ul> : null}</div>
      {about && data ? <p className="mt-4 flex flex-wrap items-center gap-x-3 text-sm text-graphite">Only {focus?.label ?? "one of them"}{focus && shares ? `, in ${spaceName(focus.space)}` : ""}
        <button className="min-h-11 text-iris underline lg:min-h-0" onClick={() => set("about", "")}>Show everything</button></p> : null}

      {failed ? <div className="mt-6"><LoadError message={failed} retry={load} /></div> : null}
      {data === null && !failed ? <div aria-busy className="mt-8 space-y-4">{[1, 2, 3].map((i) => <div key={i} className="h-14 rounded bg-sheet" />)}</div> : null}

      {data && data.memories.length === 0 ? (
        <div className="mt-8 border-y border-rule py-10 text-center">
          <p className="font-medium">{brought && filters.length === 1 ? "Nothing from it is here any more." : any ? "Nothing matches." : "Nothing here yet."}</p>
          <p className="mt-1 text-sm text-graphite">{any ? <button className="min-h-11 text-iris underline" onClick={clear}>Clear the filters</button>
            : <><Link className="text-iris underline" to="/connections">Connect an AI tool</Link>, <Link className="text-iris underline" to="/settings/import">bring in what one already knows</Link>, or add something yourself.</>}</p>
        </div>) : null}

      <div className="mt-6 space-y-8">
        {groups.map((g) => {
          const e = entity(g.id);
          const all = !!about || open.has(g.id) || g.items.length <= SHOWN + 1 || g.items.findIndex((m) => m.id === mark) >= SHOWN;
          const own = g.items.filter((m) => m.writable).map((m) => m.id), on = own.filter((id) => selected.has(id)).length;
          return (
            <section key={g.id} aria-labelledby={`g-${g.id}`}>
              <div className={`flex justify-between gap-3 ${selecting ? "items-center" : "items-baseline"}`}>
                {selecting && own.length ? <label className="-my-2 flex min-h-11 flex-1 cursor-pointer items-center gap-3 pl-[17px]">
                  <input type="checkbox" checked={on === own.length} ref={(el) => { if (el) el.indeterminate = on > 0 && on < own.length; }} onChange={() => pick(own, on < own.length)}
                    aria-label={`Select all ${g.me ? "about you" : `about ${g.label}`}`} className="h-5 w-5 accent-[var(--color-iris)]" />
                  <span id={`g-${g.id}`} role="heading" aria-level={2} className="text-[17px] font-semibold">{g.label}</span></label> : <h2 id={`g-${g.id}`} className="text-[17px] font-semibold">
                  {e && !g.me && !about ? <button className="inline-flex min-h-11 min-w-11 items-center hover:text-iris lg:min-h-0 lg:min-w-0" onClick={() => set("about", g.id)}>{g.label}</button> : g.label}
                </h2>}
                <span className="text-[13px] text-graphite">{e && !g.me ? `${TYPE[e.type] ?? e.type}, ` : ""}{memories(g.items.length)}</span>
              </div>
              <ul className="mt-2 divide-y divide-rule rounded-md border border-rule bg-sheet">
                {(all ? g.items : g.items.slice(0, SHOWN)).map((m) => (
                  <li key={m.id}>
                    {selecting ? (
                      <label className={`grid w-full grid-cols-[24px_1fr] gap-3 px-4 py-4 sm:grid-cols-[24px_116px_1fr] sm:gap-4 ${m.writable ? "cursor-pointer hover:bg-paper/60" : "opacity-60"}`}>
                        <input type="checkbox" checked={selected.has(m.id)} disabled={!m.writable} onChange={() => pick([m.id], !selected.has(m.id))}
                          aria-label={`Select: ${m.text}`} className="mt-1 h-5 w-5 accent-[var(--color-iris)]" />
                        <span className="hidden pt-1 sm:block"><KindMark kind={m.kind} label={kindName(m.kind)} /></span>
                        <span className="min-w-0 [overflow-wrap:anywhere]"><span className="font-serif text-[17px] leading-snug">{m.text}</span>
                          <span className="mt-1 flex flex-wrap gap-x-3 text-[12px] text-graphite"><span className="sm:hidden">{kindName(m.kind)}</span>
                            {shares ? <span>{spaceName(m.space)}</span> : null}{!m.writable ? <span>You can read it, not change it</span> : null}</span></span>
                      </label>) : (
                    <button id={`m-${m.id}`} onClick={() => setEditing(m)} className={`${m.id === mark ? "marked " : ""}scroll-mb-40 scroll-mt-6 group grid w-full grid-cols-[1fr_20px] gap-1 px-4 py-4 text-left hover:bg-paper/60 sm:grid-cols-[116px_1fr_20px] sm:gap-4`}>
                      <span className="pt-1 col-start-1"><KindMark kind={m.kind} label={kindName(m.kind)} /></span>
                      <span className="min-w-0 [overflow-wrap:anywhere]">
                        <span className="font-serif text-[17px] leading-snug group-hover:text-iris">{m.text}</span>
                        <span className="mt-1 flex flex-wrap gap-x-3 text-[13px] text-graphite">
                          {m.state === "proposed" ? <span className="font-medium text-k-rule">{m.yours_to_accept ? "Waiting for you" : `Waiting for an owner of ${spaceName(m.space)}`}</span> : null}
                          {m.about.slice(1).map((a) => <span key={a.id}>also about {a.label}</span>)}
                          <span>{m.from}, {day(m.updated_at)}</span>{shares ? <span>{spaceName(m.space)}</span> : null}
                        </span>
                      </span>
                      <ChevronRight size={18} aria-hidden className="row-start-1 col-start-2 self-center text-graphite group-hover:text-iris sm:col-start-3" />
                    </button>)}
                    {m.move_to && !selecting ? <p className="flex flex-wrap items-center gap-x-3 border-t border-dashed border-rule px-4 text-[13px]"><span className="py-2 text-k-rule">{m.move_by ?? "An AI tool"} wants to move this to {spaceName(m.move_to)}.</span>
                      <Link to={`/review#${m.move_ask}`} className="inline-flex min-h-11 items-center text-iris underline lg:min-h-9">Decide</Link></p> : null}
                  </li>))}
              </ul>
              {all ? null : <button type="button" onClick={() => { setOpen(new Set(open).add(g.id)); const next = g.items[SHOWN].id; requestAnimationFrame(() => document.getElementById(`m-${next}`)?.focus({ preventScroll: true })); }} aria-describedby={`g-${g.id}`} className="min-h-11 text-sm text-iris underline">Show all {g.items.length}</button>}
            </section>);
        })}
      </div>

      {data && data.memories.length >= LIMIT ? <p className="mt-6 text-sm text-graphite">These are the newest {LIMIT}. Search or filter to find older ones.</p> : null}
      {bare.length ? <section aria-labelledby="bare" className="mt-8"><h2 id="bare" className="text-[17px] font-semibold">No memories yet</h2>
        <ul className="mt-2 flex flex-wrap gap-2">{bare.slice(0, 40).map((e) => <li key={e.id}><button className={chip(false)} onClick={() => set("about", e.id)}>{e.label}</button></li>)}</ul></section> : null}

      <Sheet open={filtering} onOpenChange={setFiltering} title="Filter" footer={<div className="flex gap-2"><Button variant="primary" onClick={() => setFiltering(false)}>{data ? `Show ${memories(data.memories.length)}` : "Show"}</Button>
        {filters.length || about ? <Button onClick={() => { for (const k of ["about", ...filters.map((f) => f.key)]) set(k, ""); }}>Clear</Button> : null}</div>}>
        <div className="space-y-6">
          <fieldset><legend className="text-sm font-medium">Kind</legend><div className="mt-2 flex flex-wrap gap-2">{[{ id: "", many: "Everything" }, ...KINDS].map((k) => (
            <button type="button" key={k.id} onClick={() => set("kind", k.id)} aria-pressed={kind === k.id} className={chip(kind === k.id)}>{k.many}</button>))}</div></fieldset>
          {subjects.length ? <label className="block text-sm font-medium">Person or project
            <select value={about} onChange={(e) => set("about", e.target.value)} className={`mt-2 font-normal ${inputCls}`}><option value="">All</option>{subjects.map((e) => <option key={e.id} value={e.id}>{e.label}</option>)}</select></label> : null}
          {shares ? <label className="block text-sm font-medium">Space
            <select value={space} onChange={(e) => set("space", e.target.value)} className={`mt-2 font-normal ${inputCls}`}><option value="">All</option>{me.spaces.map((s) => <option key={s.path} value={s.path}>{spaceName(s.path)}</option>)}</select></label> : null}
          <label className="flex min-h-11 cursor-pointer items-center gap-3 text-sm"><input type="checkbox" checked={!!old} onChange={(e) => set("old", e.target.checked ? "1" : "")} className="h-5 w-5 accent-[var(--color-iris)]" />
            <span><span className="font-medium">Needs an update</span><span className="block text-[13px] text-graphite">A status nobody changed for 30 days</span></span></label>
        </div>
      </Sheet>

      {selecting && data ? <DockBar><SelectBar entities={data.entities} ids={[...selected]}
        all={data.memories.filter((m) => m.writable).map((m) => m.id)} onAll={(ids) => pick(ids, true)} onClear={() => setSelected(new Set())}
        alone={!shares && me.spaces.length < 2} onMove={() => setMoving([...selected])} onDone={(msg) => { say(msg); stopSelecting(); load(); onChange(); }} /></DockBar> : null}

      <Editor me={me} item={moving ? null : editing} entities={data?.entities ?? []} defaultAbout={about} defaultSpace={into} onClose={editing === "new" ? back : () => setEditing(null)} onOpen={setEditing} onDone={done} onMove={(id) => setMoving([id])} />
      <MoveSheet ids={moving} onClose={() => setMoving(null)} onMoved={() => { setEditing(null); stopSelecting(); }} />
    </div>
  );
}

/** The bar for a selection, above the bottom bar: move or end them, or file them under a person or project too. `alone`:
 *  there is no other space, so ending is the button and a move is under More. */
function SelectBar({ entities, ids, all, alone, onAll, onClear, onMove, onDone }: { entities: EntityItem[]; ids: string[]; all: string[]; alone: boolean;
  onAll: (ids: string[]) => void; onClear: () => void; onMove: () => void; onDone: (msg: Message) => void }) {
  const { setError, say } = useMessages();
  const [more, setMore] = useState(false);
  const [tag, setTag] = useState("");
  const [busy, setBusy] = useState(false);
  // A search or filter hides what was ticked before, and it still counts: say so.
  const n = ids.length, unseen = ids.filter((id) => !all.includes(id)).length;
  const file = async () => {
    const e = entities.find((x) => x.id === tag);
    if (!e || !n) return;
    setError(""); setBusy(true);
    try {
      const r = await api.bulk({ ids, add_about: [tag] });
      onDone({ text: [r.retagged ? `Filed ${memories(r.retagged)} under ${e.label}.` : `Already under ${e.label}.`,
        ...(r.skipped.count ? [`${r.skipped.count} left as ${r.skipped.count === 1 ? "it was" : "they were"}.`] : []), ...(r.skipped.reasons ?? [])].join(" ") });
    } catch (x) { setError((x as Error).message); } finally { setBusy(false); }
  };
  const end = async () => {
    setError(""); setBusy(true);
    try {
      const { ended, left } = await api.endSeveral(ids);
      const undo = async () => {
        try { const { back } = await api.putBack(ended); say({ text: back === ended.length ? "Undone." : back ? `${back} of ${ended.length} are back. The others changed since.` : "These changed since, so nothing came back. They are in History.", focus: true }); announceChange(); }
        catch (e) { say({ text: (e as Error).message, tone: "error", action: { label: "Try again", run: undo } }); }
      };
      onDone({ text: [ended.length ? `Ended ${ended.length}.` : "Nothing ended.", ...(left.count ? [`${left.count} left as ${left.count === 1 ? "it was" : "they were"}.`, ...left.reasons] : [])].join(" "), focus: true, ...(ended.length ? { keep: true, action: { label: "Undo", run: undo } } : {}) });
    } catch (x) { setError((x as Error).message); } finally { setBusy(false); }
  };
  const ending = (primary: boolean) => <Button variant={primary ? "primary" : undefined} disabled={!n || busy} onClick={() => void end()}>End {n === 1 ? "it" : "them"}</Button>;
  return (
    <div role="region" aria-label="Selected memories" className="border-t border-rule bg-sheet px-4 py-2 shadow-lg sm:rounded-t-lg sm:border-x lg:mb-4 lg:rounded-lg lg:border">
      {more ? (
        <div id="select-more" className="mb-2 border-b border-rule pb-3 pt-1">
          <form className="flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); void file(); }}>
            <label className="min-w-0 flex-1 text-sm font-medium">File under a person or project
              <select value={tag} onChange={(e) => setTag(e.target.value)} className={`mt-1 font-normal ${inputCls}`}>
                <option value="">Choose…</option>{entities.filter((e) => e.type !== "you").map((e) => <option key={e.id} value={e.id}>{e.label}</option>)}
              </select></label>
            <Button type="submit" disabled={!n || !tag || busy}>File</Button>
          </form>
          {alone ? <Button className="mt-3" disabled={!n} onClick={onMove}>Move to a shared space</Button> : null}
        </div>) : null}
      <div className="flex flex-wrap items-center gap-2">
        <p className="mr-auto min-w-0 text-sm font-medium" aria-live="polite">{n ? `${n} selected` : "Tick what you want"}
          {unseen ? <span className="block text-[13px] font-normal text-graphite">{unseen} not shown here</span> : null}</p>
        {n - unseen < all.length ? <Button variant="plain" className="min-w-11 px-2 text-iris" onClick={() => onAll(all)}>All {all.length}</Button>
          : <Button variant="plain" className="min-w-11 px-2 text-iris" onClick={onClear}>Clear</Button>}
        <Button aria-expanded={more} aria-controls="select-more" onClick={() => setMore(!more)}>More</Button>
        {ending(alone)}{alone ? null : <Button variant="primary" disabled={!n} onClick={onMove}>Move</Button>}
      </div>
    </div>
  );
}
