import { ChevronRight, ListChecks, Plus, Search } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { api, KINDS, kindName, type EntityItem, type Kind, type Me, type MemoryItem } from "../api";
import { DockBar, useChanges, useMessages } from "../components/Messages";
import { MoveSheet } from "../components/MoveSheet";
import { Button, Confirm, inputCls, KindMark, LoadError, Notice, plural, Sheet, spaceName } from "../components/ui";

const TYPE: Record<string, string> = { you: "You", person: "Person", organization: "Organisation", project: "Project", repo: "Repository",
  system: "Tool or system", concept: "Topic", event: "Event", document: "Document" };
const date = (iso: string) => new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });

export function Context({ me, onChange }: { me: Me; onChange: () => void }) {
  const [params, setParams] = useSearchParams();
  const q = params.get("q") ?? "", kind = params.get("kind") ?? "", space = params.get("space") ?? "", about = params.get("about") ?? "";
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

  const load = useCallback(() => { api.context({ q, kind, space, about }).then((d) => { setData(d); setFailed(""); }, (e: Error) => setFailed(e.message)); }, [q, kind, space, about]);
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
  // Saving makes a new version: the focus goes to its row, once the list shows it.
  const saved = useRef("");
  useLayoutEffect(() => { const row = saved.current && document.getElementById(`m-${saved.current}`); if (row) { saved.current = ""; row.focus({ preventScroll: true }); } }, [data]);
  const done = (msg: string, id?: string, where = "~") => {
    if (!into.startsWith("~") && editing === "new") { back(); say({ text: msg, link: { to: `/context?space=${encodeURIComponent(where)}`, label: "See it" } }); onChange(); return; }
    saved.current = id ?? ""; setNotice(msg); setEditing(null); load(); onChange();
  };
  const pick = (ids: string[], on: boolean) => setSelected((cur) => { const n = new Set(cur); for (const id of ids) if (on) n.add(id); else n.delete(id); return n; });
  const stopSelecting = () => { setSelecting(false); setSelected(new Set()); };

  // Group by subject: you first, then the things with most memories.
  const groups = useMemo(() => {
    if (!data) return [];
    const g = new Map<string, { id: string; label: string; me: boolean; items: MemoryItem[] }>();
    for (const m of data.memories) {
      const subject = m.about[0] ?? { id: "_", label: "General", me: false };
      const cur = g.get(subject.id) ?? { id: subject.id, label: subject.me ? "About you" : subject.label, me: subject.me, items: [] };
      cur.items.push(m); g.set(subject.id, cur);
    }
    return [...g.values()].sort((a, b) => (a.me ? -1 : b.me ? 1 : b.items.length - a.items.length));
  }, [data]);
  const entity = (id: string) => data?.entities.find((e) => e.id === id);
  const focus = about ? entity(about) : undefined;

  return (
    <div>
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-[28px] font-semibold tracking-tight">{focus ? focus.label : "Your context"}</h1>
          <p className="mt-1 text-graphite">{focus
            ? <>{TYPE[focus.type] ?? focus.type}, {spaceName(focus.space)}. <button className="text-iris hover:underline" onClick={() => set("about", "")}>Show everything</button></>
            : "Everything your AI tools know, grouped by who or what it's about."}</p>
        </div>
        <div className="flex gap-2">
          {data?.memories.some((m) => m.writable) ? <Button onClick={() => (selecting ? stopSelecting() : setSelecting(true))} aria-pressed={selecting}>
            <ListChecks size={16} aria-hidden />{selecting ? "Done" : "Select"}</Button> : null}
          <Button variant="primary" onClick={() => setEditing("new")}><Plus size={16} aria-hidden />Add</Button>
        </div>
      </div>

      <div className="mt-6 flex flex-col gap-3 sm:flex-row sm:items-center">
        <label className="relative flex-1">
          <span className="mb-1 block text-sm font-medium">Search</span>
          <Search size={16} className="pointer-events-none absolute bottom-3 left-3 text-graphite" aria-hidden />
          <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="e.g. Apollo, Priya, cooking"
            className="w-full rounded-md border border-rule bg-sheet py-2 pl-9 pr-3 text-[15px] placeholder:text-graphite/70" />
        </label>
        {me.spaces.length > 1 ? (
          <label className="flex flex-col text-sm font-medium sm:self-end">Space
            <select value={space} onChange={(e) => set("space", e.target.value)} className="mt-1 min-h-11 rounded-md border border-rule bg-sheet px-3 py-2 font-normal text-ink sm:min-h-0">
              <option value="">All</option>{me.spaces.map((s) => <option key={s.path} value={s.path}>{spaceName(s.path)}</option>)}
            </select></label>) : null}
      </div>
      <div role="group" aria-label="Filter by kind" className="mt-3 flex flex-wrap gap-2">
        {[{ id: "", many: "Everything" }, ...KINDS].map((k) => (
          <button key={k.id} onClick={() => set("kind", k.id)} aria-pressed={kind === k.id}
            className={`min-h-11 rounded-full border px-3 py-1 text-[13px] sm:min-h-8 ${kind === k.id ? "border-ink bg-ink text-paper" : "border-rule bg-sheet text-graphite hover:text-ink"}`}>{k.many}</button>))}
      </div>

      {failed ? <div className="mt-6"><LoadError message={failed} retry={load} /></div> : null}
      {data === null && !failed ? <div aria-busy className="mt-8 space-y-4">{[1, 2, 3].map((i) => <div key={i} className="h-14 rounded bg-sheet" />)}</div> : null}

      {data && data.memories.length === 0 ? (
        <div className="mt-10 border-y border-rule py-10 text-center">
          <p className="font-medium">{q || kind || space || about ? "Nothing matches." : "Nothing here yet."}</p>
          <p className="mt-1 text-sm text-graphite">{q || kind || space || about
            ? <button className="text-iris hover:underline" onClick={() => { setSearch(""); setParams(new URLSearchParams(), { replace: true }); }}>Clear the filters</button>
            : <>Connect an AI tool, <a className="text-iris hover:underline" href="/app/settings#import">bring what one already knows</a>, or add something yourself.</>}</p>
        </div>) : null}

      <div className="mt-6 space-y-10">
        {groups.map((g) => {
          const e = entity(g.id);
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
                <span className="text-[13px] text-graphite">{e && !g.me ? `${TYPE[e.type] ?? e.type}, ` : ""}{g.items.length} {g.items.length === 1 ? "item" : "items"}</span>
              </div>
              <ul className="mt-2 divide-y divide-rule rounded-md border border-rule bg-sheet">
                {g.items.map((m) => (
                  <li key={m.id}>
                    {selecting ? (
                      <label className={`grid w-full grid-cols-[24px_1fr] gap-3 px-4 py-4 sm:grid-cols-[24px_116px_1fr] sm:gap-4 ${m.writable ? "cursor-pointer hover:bg-paper/60" : "opacity-60"}`}>
                        <input type="checkbox" checked={selected.has(m.id)} disabled={!m.writable} onChange={() => pick([m.id], !selected.has(m.id))}
                          aria-label={`Select: ${m.text}`} className="mt-1 h-5 w-5 accent-[var(--color-iris)]" />
                        <span className="hidden pt-1 sm:block"><KindMark kind={m.kind} label={kindName(m.kind)} /></span>
                        <span><span className="font-serif text-[17px] leading-snug">{m.text}</span>
                          <span className="mt-1 flex flex-wrap gap-x-3 text-[12px] text-graphite"><span className="sm:hidden">{kindName(m.kind)}</span>
                            <span>{spaceName(m.space)}</span>{!m.writable ? <span>read only</span> : null}</span></span>
                      </label>) : (
                    <button id={`m-${m.id}`} onClick={() => setEditing(m)} className="group grid w-full grid-cols-[1fr_20px] gap-1 px-4 py-4 text-left hover:bg-paper/60 sm:grid-cols-[116px_1fr_20px] sm:gap-4">
                      <span className="pt-1 col-start-1"><KindMark kind={m.kind} label={kindName(m.kind)} /></span>
                      <span>
                        <span className="font-serif text-[17px] leading-snug group-hover:text-iris">{m.text}</span>
                        <span className="mt-1 flex flex-wrap gap-x-3 text-[12px] text-graphite">
                          {m.state === "proposed" ? <span className="font-medium text-k-rule">Waiting for review</span> : null}
                          {m.about.slice(1).map((a) => <span key={a.id}>also about {a.label}</span>)}
                          <span>{spaceName(m.space)}</span><span>from {m.from}</span><span>{date(m.updated_at)}</span>
                        </span>
                      </span>
                      <ChevronRight size={18} aria-hidden className="row-start-1 col-start-2 self-center text-graphite group-hover:text-iris sm:col-start-3" />
                    </button>)}
                  </li>))}
              </ul>
            </section>);
        })}
      </div>

      {selecting && data ? <DockBar><SelectBar entities={data.entities} ids={[...selected]}
        all={data.memories.filter((m) => m.writable).map((m) => m.id)} onAll={(ids) => pick(ids, true)} onClear={() => setSelected(new Set())}
        onMove={() => setMoving([...selected])} onDone={(msg) => { setNotice(msg); stopSelecting(); load(); onChange(); }} /></DockBar> : null}

      <Editor me={me} item={moving ? null : editing} entities={data?.entities ?? []} defaultAbout={about} defaultSpace={into} onClose={editing === "new" ? back : () => setEditing(null)} onDone={done} onMove={(id) => setMoving([id])} />
      <MoveSheet ids={moving} onClose={() => setMoving(null)} onMoved={() => { setEditing(null); stopSelecting(); }} />
    </div>
  );
}

/** The bar for a selection, above the bottom bar: move them, or file them under a person or project too. */
function SelectBar({ entities, ids, all, onAll, onClear, onMove, onDone }: { entities: EntityItem[]; ids: string[]; all: string[];
  onAll: (ids: string[]) => void; onClear: () => void; onMove: () => void; onDone: (msg: string) => void }) {
  const { setError } = useMessages();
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
      onDone([r.retagged ? `Filed ${plural(r.retagged, "memory", "memories")} under ${e.label}.` : `Already under ${e.label}.`,
        ...(r.skipped.count ? [`${r.skipped.count} left as ${r.skipped.count === 1 ? "it was" : "they were"}.`] : []), ...(r.skipped.reasons ?? [])].join(" "));
    } catch (x) { setError((x as Error).message); } finally { setBusy(false); }
  };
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
        </div>) : null}
      <div className="flex items-center gap-2">
        <p className="mr-auto text-sm font-medium" aria-live="polite">{n ? `${n} selected` : "Tick what you want"}
          {unseen ? <span className="block text-[13px] font-normal text-graphite">{unseen} not shown here</span> : null}</p>
        {n - unseen < all.length ? <Button variant="plain" className="min-w-11 px-2 text-iris" onClick={() => onAll(all)}>All {all.length}</Button>
          : <Button variant="plain" className="min-w-11 px-2 text-iris" onClick={onClear}>Clear</Button>}
        <Button aria-expanded={more} aria-controls="select-more" onClick={() => setMore(!more)}>More</Button>
        <Button variant="primary" disabled={!n} onClick={onMove}>Move</Button>
      </div>
    </div>
  );
}

function Editor({ me, item, entities, defaultAbout, defaultSpace, onClose, onDone, onMove }: { me: Me; item: MemoryItem | "new" | null; entities: EntityItem[]; defaultAbout: string; defaultSpace: string; onClose: () => void; onDone: (msg: string, id?: string, where?: string) => void; onMove: (id: string) => void }) {
  const isNew = item === "new";
  const m = isNew ? null : item;
  const [text, setText] = useState("");
  const [kind, setKind] = useState<Kind>("preference");
  const [space, setSpace] = useState("~");
  const others = space.startsWith("~") ? "" : me.spaces.find((s) => s.path === space)?.name ?? space;     // seen by the people there, so the panel says so at the top
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [touched, setTouched] = useState(false);
  const [aboutIds, setAboutIds] = useState<string[]>([]);
  const [splitting, setSplitting] = useState<{ text: string; about: string }[] | null>(null);
  const [history, setHistory] = useState<{ id: string; text: string; from: string; created_at: string; ended_at: string | null }[] | null>(null);
  // Each space keeps its own unfinished words: what was begun for yourself never waits in a panel other people's space opens.
  const DRAFT = defaultSpace === "~" ? "cf-draft-new" : `cf-draft-new:${defaultSpace}`;
  useEffect(() => {
    let draft: { text?: string; kind?: Kind } = {};
    if (isNew) { try { draft = JSON.parse(localStorage.getItem(DRAFT) ?? "{}"); } catch { /* no draft */ } }
    setText(m?.text ?? draft.text ?? ""); setKind(m?.kind ?? draft.kind ?? (defaultSpace === "~" ? "preference" : "fact")); setSpace(m?.space ?? defaultSpace); setError(""); setTouched(false);
    setAboutIds(m ? m.about.map((a) => a.id) : defaultAbout ? [defaultAbout] : []); setSplitting(null); setHistory(null);
  }, [item]); // eslint-disable-line react-hooks/exhaustive-deps
  // A new entry survives closing the panel or reloading, until it's added.
  useEffect(() => { if (isNew) { try { localStorage.setItem(DRAFT, JSON.stringify({ text, kind })); } catch { /* storage off */ } } }, [isNew, text, kind]);
  const empty = !text.trim();

  const run = async <T,>(f: () => Promise<T>, msg: string | ((r: T) => string)) => {
    setBusy(true); setError("");
    try { const r = await f(); if (isNew) { try { localStorage.removeItem(DRAFT); } catch { /* storage off */ } } onDone(typeof msg === "string" ? msg : msg(r), (r as { id?: string }).id, space); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  const save = () => isNew
    ? run(() => api.add({ kind, text, space, ...(aboutIds.length ? { about: aboutIds } : {}) }), (r) => r.state === "proposed" ? `Added. It isn't in force yet: an owner of ${spaceName(space)} confirms rules there first.` : others ? `Added to ${others}.` : "Added. Your AI tools see it from their next conversation.")
    : run(() => api.edit(m!.id, { text, kind, about: aboutIds }), (r) => r.state === "proposed" && m!.state === "confirmed"
      ? `Saved as a suggestion. The current rule stays in force until an owner of ${spaceName(m!.space)} confirms yours.` : "Saved. The old version is kept in its history.");
  const readOnly = !!m && !m.writable;
  const hint = KINDS.find((k) => k.id === kind)?.hint;

  return (
    <Sheet open={item !== null} onOpenChange={(v) => { if (!v) onClose(); }} title={!isNew ? "Edit" : others ? `Add to ${others}` : "Add to your context"}
      description={m ? `From ${m.from}, ${date(m.created_at)}` : others ? `Everyone in ${others} and their AI tools can see this.` : "Your AI tools will see this in their next conversation."}>
      <form noValidate onSubmit={(e) => { e.preventDefault(); setTouched(true); if (empty) { document.getElementById("ed-text")?.focus(); return; } if (!readOnly) void save(); }} className="flex flex-col gap-4">
        <div>
          <label htmlFor="ed-kind" className="text-sm font-medium">What kind of thing is it?</label>
          <select id="ed-kind" value={kind} onChange={(e) => setKind(e.target.value as Kind)} disabled={readOnly}
            className="mt-2 w-full rounded-md border border-rule bg-sheet px-3 py-2">
            {KINDS.map((k) => <option key={k.id} value={k.id}>{k.one}</option>)}
          </select>
          {hint ? <p className="mt-1 text-[13px] text-graphite">{hint}.</p> : null}
        </div>
        <div>
          <label htmlFor="ed-text" className="text-sm font-medium">What should your AI tools know?</label>
          <textarea id="ed-text" value={text} onChange={(e) => setText(e.target.value)} onBlur={() => setTouched(true)} rows={4} maxLength={2000} readOnly={readOnly}
            aria-invalid={touched && empty} aria-describedby="ed-text-help"
            className={`mt-2 w-full rounded-md border bg-sheet px-3 py-2 font-serif text-[17px] leading-snug ${touched && empty ? "border-danger" : "border-rule"}`} />
          <p id="ed-text-help" className={`mt-1 text-[13px] ${touched && empty ? "text-danger" : "text-graphite"}`}>{touched && empty
            ? "Write what your AI tools should know."
            : `Write it so it makes sense on its own, e.g. "${others ? "Deploys go out on Tuesdays." : "Prefers aisle seats on short flights."}"`}</p>
        </div>
        <About entities={entities} value={aboutIds} onChange={setAboutIds} readOnly={readOnly} />
        {m && !readOnly ? (
          <div className="flex items-center justify-between gap-3">
            <p className="min-w-0 text-sm"><span className="font-medium">Where</span> <span className="ml-2 break-words">{spaceName(m.space)}</span></p>
            <Button type="button" className="shrink-0" onClick={() => {
              if (text.trim() !== m.text || kind !== m.kind || aboutIds.join() !== m.about.map((a) => a.id).join()) { setError("Save your changes first, then move it."); return; }
              onMove(m.id);
            }}>Move…</Button>
          </div>) : null}
        {isNew ? (
          <div>
            <label htmlFor="ed-space" className="text-sm font-medium">Save to</label>
            <select id="ed-space" value={space} onChange={(e) => setSpace(e.target.value)} className="mt-2 w-full rounded-md border border-rule bg-sheet px-3 py-2">
              {me.spaces.filter((s) => s.writable).map((s) => <option key={s.path} value={s.path}>{spaceName(s.path)}</option>)}
            </select>
          </div>) : null}
        {readOnly ? <Notice>You can read this, but only editors of {spaceName(m!.space)} can change it.</Notice> : null}
        {!readOnly ? <div className="sticky bottom-0 z-10 -mx-6 flex flex-wrap gap-2 border-t border-rule bg-sheet px-6 py-3 lg:static lg:mx-0 lg:border-0 lg:p-0">
          {error ? <div className="w-full"><Notice tone="error">{error}</Notice></div> : null}
          <Button variant="primary" type="submit" aria-busy={busy}>{busy ? "Saving…" : isNew ? "Add" : "Save changes"}</Button>
          <Button type="button" onClick={onClose}>{isNew ? "Keep as draft" : "Cancel"}</Button></div> : null}
      </form>

      {m && !readOnly ? (
        <div className="mt-8 border-t border-rule pt-5">
          <h3 className="text-sm font-semibold">Mixes several things?</h3>
          {!splitting ? <>
            <p className="mt-1 text-[13px] text-graphite">Split it into separate items, each about one person or project, so each can change on its own.</p>
            <Button type="button" className="mt-3" onClick={() => setSplitting((m.about.length > 1 ? m.about : [...m.about, { id: "", label: "", me: false }]).map((a, i) => ({ text: i === 0 ? m.text : "", about: a.id })))}>Split into separate items</Button>
          </> : <div className="mt-3 space-y-4">
            {splitting.map((p, i) => (
              <div key={i} className="rounded-md border border-rule p-3">
                <label htmlFor={`sp-${i}`} className="text-[13px] font-medium">Part {i + 1}</label>
                <textarea id={`sp-${i}`} rows={2} value={p.text} onChange={(e) => setSplitting(splitting.map((x, j) => (j === i ? { ...x, text: e.target.value } : x)))}
                  placeholder={i === 0 ? m.text : "e.g. the part about someone else"} className="mt-1 w-full rounded-md border border-rule bg-sheet px-3 py-2 font-serif text-[16px]" />
                <label htmlFor={`spa-${i}`} className="mt-2 block text-[13px] text-graphite">About</label>
                <select id={`spa-${i}`} value={p.about} onChange={(e) => setSplitting(splitting.map((x, j) => (j === i ? { ...x, about: e.target.value } : x)))}
                  className="mt-1 w-full min-h-11 rounded-md border border-rule bg-sheet px-3 sm:min-h-9">
                  <option value="">You</option>{entities.filter((e) => e.type !== "you").map((e) => <option key={e.id} value={e.id}>{e.label}</option>)}
                </select>
              </div>))}
            <div className="flex flex-wrap gap-2">
              <Button type="button" onClick={() => setSplitting([...splitting, { text: "", about: "" }])}>Add a part</Button>
              <Button type="button" variant="primary" disabled={busy} onClick={() => {
                const parts = splitting.filter((p) => p.text.trim());
                if (parts.length < 2) { setError("Write at least two parts."); return; }
                void run(() => api.split(m.id, parts.map((p) => ({ text: p.text, kind, about: p.about ? [p.about] : [] }))), `Split into ${parts.length} items. The original is kept in their history.`);
              }}>Save the parts</Button>
              <Button type="button" variant="plain" className="text-graphite" onClick={() => setSplitting(null)}>Cancel</Button>
            </div>
          </div>}
        </div>) : null}

      {m ? (
        <details className="mt-8 border-t border-rule pt-5" onToggle={(e) => { if ((e.target as HTMLDetailsElement).open && !history) api.history(m.id).then((h) => setHistory(h.versions), () => setHistory([])); }}>
          <summary className="cursor-pointer text-sm font-semibold">History</summary>
          {history === null ? <p className="mt-2 text-[13px] text-graphite">Loading…</p> : (
            <ol className="mt-3 space-y-3">{history.map((v, i) => (
              <li key={v.id} className="border-l-2 border-rule pl-3">
                <p className={`font-serif text-[15px] ${i ? "text-graphite line-through decoration-rule" : ""}`}>{v.text}</p>
                <p className="text-[12px] text-graphite">{i === 0 ? "Current version" : "Earlier version"}, saved {new Date(v.created_at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })} from {v.from}
                  {v.ended_at ? `; replaced ${new Date(v.ended_at).toLocaleDateString(undefined, { dateStyle: "medium" })}` : ""}</p>
              </li>))}</ol>)}
        </details>) : null}

      {m && !readOnly ? (
        <div className="mt-8 border-t border-rule pt-5">
          <h3 className="text-sm font-semibold">No longer right?</h3>
          <p className="mt-1 text-[13px] text-graphite">End it if it was true but isn't anymore: it stays in the history, and your AI tools stop using it. Delete it if it was never right.</p>
          <div className="mt-3 flex flex-wrap gap-2">
            <Button type="button" disabled={busy} onClick={() => run(() => api.end(m.id), "Ended. It's kept in the history, and your AI tools stop using it.")}>End it</Button>
            <Confirm title="Delete this for good?" action="Delete" onConfirm={() => run(() => api.remove(m.id), "Deleted.")}
              body={<><p className="font-serif text-[16px] text-ink">"{m.text}"</p><p className="mt-2">It's removed from your context and its history. This can't be undone.</p></>}
              trigger={<Button type="button" variant="plain" className="text-danger" disabled={busy}>Delete for good…</Button>} />
          </div>
        </div>) : null}
    </Sheet>
  );
}

/** Who or what a memory is about: the first is its main subject (it's listed under it). */
function About({ entities, value, onChange, readOnly }: { entities: EntityItem[]; value: string[]; onChange: (v: string[]) => void; readOnly: boolean }) {
  const label = (id: string) => entities.find((e) => e.id === id)?.label ?? "Someone";
  const rest = entities.filter((e) => e.type !== "you" && !value.includes(e.id));
  return (
    <div>
      <span id="ed-about" className="text-sm font-medium">About</span>
      <div className="mt-2 flex flex-wrap items-center gap-2" aria-labelledby="ed-about">
        {value.length === 0 ? <span className="text-sm text-graphite">You</span> : value.map((id, i) => (
          <span key={id} className="inline-flex items-center gap-1 rounded-full border border-rule bg-paper py-1 pl-3 pr-1 text-sm">
            {label(id)}{i === 0 && value.length > 1 ? <span className="text-[12px] text-graphite">main</span> : null}
            {!readOnly ? <button type="button" aria-label={`Remove ${label(id)}`} onClick={() => onChange(value.filter((x) => x !== id))}
              className="inline-flex h-7 w-7 items-center justify-center rounded-full text-graphite hover:text-ink">×</button> : null}
          </span>))}
        {!readOnly && rest.length ? (
          <select aria-label="Add who or what it's about" value="" onChange={(e) => { if (e.target.value) onChange([...value, e.target.value]); }}
            className="min-h-9 rounded-full border border-dashed border-rule bg-sheet px-3 text-sm text-graphite">
            <option value="">Add a person or project…</option>{rest.map((e) => <option key={e.id} value={e.id}>{e.label}</option>)}
          </select>) : null}
      </div>
      <p className="mt-1 text-[13px] text-graphite">The first one is the main subject; it's listed under it.</p>
    </div>
  );
}
