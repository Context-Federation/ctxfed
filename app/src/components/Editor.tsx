import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { api, KINDS, kindName, type EntityItem, type Kind, type Me, type MemoryItem, type MemoryVersion, type ReviewItem, type Undo } from "../api";
import { announceChange, useMessages } from "./Messages";
import { Already, broughtBack, Means } from "./Past";
import { More } from "./SpacePicker";
import { Button, Confirm, day, inputCls, LoadError, Notice, Sheet, spaceName, Still } from "./ui";
import { Suggestion, useAnswer } from "./Waiting";

/** One that waits for this person: the same question as on Home, with the same answers. Nothing else puts it in force. */
function Waits({ id, onClose }: { id: string; onClose: () => void }) {
  const [p, setP] = useState<ReviewItem | null | undefined>();
  const [failed, setFailed] = useState("");
  const load = () => api.suggestion(id).then((x) => { setP(x); setFailed(""); return x; }, (e: Error) => { setFailed(e.message); return undefined; });
  useEffect(() => { void load(); }, [id]); // eslint-disable-line react-hooks/exhaustive-deps
  const { act, busy } = useAnswer(async () => { announceChange(); if (await load() === null) onClose(); });
  if (failed) return <LoadError message={failed} retry={() => void load()} />;
  if (!p) return p === null ? <p>This was already answered.</p> : <div aria-busy className="h-40 rounded-md bg-paper" />;
  return <Still sig={p.id + p.seen} busy={busy}><Suggestion key={p.id + p.seen} p={p} act={act} /></Still>;
}

/** Changes to a memory that were not saved, for as long as the browser tab is open: closing the panel never loses them. */
interface Unsaved { text: string; detail: string; kind: Kind; about: string[] }
const unsaved = {
  key: (id: string) => `cf-edit:${id}`,
  get: (id: string): Unsaved | null => { try { return JSON.parse(sessionStorage.getItem(unsaved.key(id)) ?? "null") as Unsaved | null; } catch { return null; } },
  set: (id: string, x: Unsaved | null) => { try { if (x) sessionStorage.setItem(unsaved.key(id), JSON.stringify(x)); else sessionStorage.removeItem(unsaved.key(id)); } catch { /* storage off */ } },
};

/** Each space keeps its own unfinished words: what was begun for yourself never waits in a panel other people's space opens. */
const draftKey = (space: string) => (space === "~" ? "cf-draft-new" : `cf-draft-new:${space}`);
/** Puts words in the panel for a new memory in a space, after what was begun there already. */
export function suggest(space: string, kind: Kind, text: string) {
  try { const was = (JSON.parse(localStorage.getItem(draftKey(space)) ?? "{}") as { text?: string }).text?.trim(); localStorage.setItem(draftKey(space), JSON.stringify({ text: was && was !== text ? `${was}\n\n${text}` : text, kind })); } catch { /* storage off */ }
}

/** One memory, or a new one, in a panel over the page: Context and Home open the same one. `words`: those of a new one, when
 *  the page has a field of its own for them. What is changed here is changed there, and there is no draft to keep.
 *  `onOpen`: opens it again, for changes that were left behind. */
export function Editor({ me, item, entities, defaultAbout = "", defaultSpace = "~", words, onClose, onOpen, onDone, onMove }: { me: Me; item: MemoryItem | "new" | null; entities: EntityItem[]; defaultAbout?: string; defaultSpace?: string; words?: { text: string; set: (t: string) => void };
  onClose: () => void; onOpen: (m: MemoryItem) => void; onDone: (msg: string, id?: string, where?: string, undo?: Undo) => void; onMove: (id: string) => void }) {
  const isNew = item === "new";
  const m = isNew ? null : item;
  const [text, setText] = useState(""), [detail, setDetail] = useState("");
  const [kind, setKind] = useState<Kind>("fact");
  const [space, setSpace] = useState("~");
  const others = space.startsWith("~") ? "" : me.spaces.find((s) => s.path === space)?.name ?? space;     // seen by the people there, so the panel says so at the top
  const DRAFT = draftKey(defaultSpace);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [touched, setTouched] = useState(false);
  const [aboutIds, setAboutIds] = useState<string[]>([]);
  const [splitting, setSplitting] = useState<{ text: string; about: string }[] | null>(null);
  const [history, setHistory] = useState<MemoryVersion[] | null>(null);
  // `filled`: the memory the fields are about now. `left`: one whose changes aren't saved, and how it was opened.
  const [filled, setFilled] = useState(""), left = useRef<(() => void) | null>(null), here = useRef(true);
  const { say, setNotice } = useMessages(), navigate = useNavigate();
  const fill = (e: Unsaved | null) => { setText(e?.text ?? m?.text ?? ""); setDetail(e?.detail ?? m?.detail ?? ""); setKind(e?.kind ?? m?.kind ?? "fact"); setAboutIds(e?.about ?? m?.about.map((a) => a.id) ?? []); };
  useEffect(() => {
    let draft: { text?: string; kind?: Kind } = {};
    if (isNew && !words) { try { draft = JSON.parse(localStorage.getItem(DRAFT) ?? "{}"); } catch { /* no draft */ } }
    if (m) fill(m.writable ? unsaved.get(m.id) : null); else { setText(words?.text ?? draft.text ?? ""); setDetail(""); setKind(draft.kind ?? "fact"); setAboutIds(defaultAbout ? [defaultAbout] : []); }
    setSpace(m?.space ?? defaultSpace); setError(""); setTouched(false); setSplitting(null); setHistory(null); setFilled(m?.id ?? "");
    return () => { const again = left.current; left.current = null; if (again) say({ text: "Your changes aren't saved yet.", action: { label: "Continue", run: again } }); };
  }, [item]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { here.current = true; return () => { here.current = false; }; }, []);
  // A new memory survives closing the panel or reloading, until it's added.
  useEffect(() => { if (isNew && !words) { try { localStorage.setItem(DRAFT, JSON.stringify({ text, kind })); } catch { /* storage off */ } } }, [isNew, text, kind]); // eslint-disable-line react-hooks/exhaustive-deps
  const empty = !text.trim();

  const run = async <T,>(f: () => Promise<T>, msg: string | ((r: T) => string)) => {
    setBusy(true); setError("");
    try { const r = await f(); if (m) { left.current = null; unsaved.set(m.id, null); } if (isNew) { if (words) words.set(""); else try { localStorage.removeItem(DRAFT); } catch { /* storage off */ } } onDone(typeof msg === "string" ? msg : msg(r), (r as { id?: string }).id, space, (r as { undo?: Undo }).undo); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  const save = () => isNew
    ? run(() => api.add({ kind, text, space, ...(aboutIds.length ? { about: aboutIds } : {}) }), (r) => r.state === "proposed" ? `Added. Your AI tools follow it once an owner of ${spaceName(space)} accepts it.` : others ? `Added to ${others}.` : "Added. Your AI tools see it from their next conversation.")
    : run(() => api.edit(m!.id, { text, ...(m!.detail ? { detail } : {}), kind, about: aboutIds }), (r) => r.state === "proposed" && m!.state === "confirmed"
      ? `Saved as a suggestion. The rule stays as it was until an owner of ${spaceName(m!.space)} accepts yours.` : r.state === "proposed" ? `Saved. It still waits for an owner of ${spaceName(m!.space)} to accept it.` : "Saved.");
  const readOnly = !!m && !m.writable;
  const places = me.spaces.filter((s) => s.writable);
  const changed = !!m && (text.trim() !== m.text || detail.trim() !== (m.detail ?? "") || kind !== m.kind || aboutIds.join() !== m.about.map((a) => a.id).join());
  useEffect(() => {
    if (!m || filled !== m.id || readOnly) return;
    unsaved.set(m.id, changed ? { text, detail, kind, about: aboutIds } : null);
    left.current = changed ? () => { setNotice(""); if (here.current) onOpen(m); else navigate(`/timeline?show=${encodeURIComponent(m.id)}`); } : null;
  }, [filled, changed, text, detail, kind, aboutIds]); // eslint-disable-line react-hooks/exhaustive-deps
  const discard = () => { setText(""); if (words) words.set(""); else try { localStorage.removeItem(DRAFT); } catch { /* storage off */ } onClose(); };

  const kindField = (
    <div>
      <label htmlFor="ed-kind" className="text-sm font-medium">Kind</label>
      <select id="ed-kind" value={kind} onChange={(e) => setKind(e.target.value as Kind)} disabled={readOnly} className={`mt-2 ${inputCls}`}>
        {KINDS.map((k) => <option key={k.id} value={k.id}>{k.one}</option>)}
      </select>
      <p className="mt-1 text-[13px] text-graphite">{KINDS.find((k) => k.id === kind)?.hint}.</p>
    </div>);
  const about = <About entities={entities} value={aboutIds} onChange={setAboutIds} readOnly={readOnly} />;

  if (m?.state === "proposed" && m.yours_to_accept) return <Sheet open onOpenChange={(v) => { if (!v) onClose(); }} title="Waiting for you"><Waits id={m.id} onClose={onClose} /></Sheet>;
  return (
    <Sheet open={item !== null} onOpenChange={(v) => { if (!v) onClose(); }} title={isNew ? (others ? `Add to ${others}` : "Add a memory") : kindName(m?.kind ?? kind)}
      description={m ? `From ${m.from}, ${day(m.created_at)}` : others ? `Everyone in ${others} and their AI tools can see this.` : "Your AI tools see it from their next conversation."}
      footer={readOnly ? undefined : <div className="flex flex-wrap items-center gap-2">
        {error ? <div className="w-full"><Notice tone="error">{error}</Notice></div> : null}
        <Button variant="primary" type="submit" form="ed-form" aria-busy={busy}>{busy ? "Saving…" : isNew ? "Add" : "Save changes"}</Button>
        {isNew ? <><Button type="button" onClick={onClose}>{empty ? "Cancel" : "Keep as draft"}</Button>{empty ? null : <Button type="button" variant="plain" className="px-2 text-graphite" onClick={discard}>Discard</Button>}</>
          : changed ? <Button type="button" onClick={() => fill(null)}>Undo my changes</Button> : null}</div>}>
      {m?.state === "proposed" ? <div className="mb-4"><Notice>{m.kind === "rule" ? "No AI tool follows this" : "No AI tool uses this"} until an owner of {spaceName(m.space)} accepts it.</Notice></div> : null}
      <form id="ed-form" noValidate onSubmit={(e) => { e.preventDefault(); setTouched(true); if (empty) { document.getElementById("ed-text")?.focus(); return; } if (!readOnly) void save(); }} className="flex flex-col gap-4">
        <div>
          <label htmlFor="ed-text" className="text-sm font-medium">What your AI tools should know</label>
          <textarea id="ed-text" value={text} onChange={(e) => { setText(e.target.value); if (isNew) words?.set(e.target.value); }} onBlur={() => setTouched(true)} rows={4} maxLength={2000} readOnly={readOnly}
            aria-invalid={touched && empty} aria-describedby="ed-text-help"
            className={`mt-2 w-full rounded-md border bg-sheet px-3 py-2 font-serif text-[17px] leading-snug ${touched && empty ? "border-danger" : "border-rule"}`} />
          <p id="ed-text-help" className={`mt-1 text-[13px] empty:hidden ${touched && empty ? "text-danger" : "text-graphite"}`}>{touched && empty
            ? "Write something first, e.g. \"Prefers aisle seats on short flights.\""
            : isNew ? `So that it makes sense on its own, e.g. "${others ? "Deploys go out on Tuesdays." : "Prefers aisle seats on short flights."}"` : ""}</p>
        </div>
        {m?.detail ? <div><label htmlFor="ed-detail" className="text-sm font-medium">Why, or more detail</label>
          <textarea id="ed-detail" value={detail} onChange={(e) => setDetail(e.target.value)} rows={2} maxLength={8000} readOnly={readOnly} className={`mt-2 ${inputCls} max-h-[40dvh] [field-sizing:content]`} /></div> : null}
        {isNew ? <>{kindField}
          {places.length > 1 ? <div>
            <label htmlFor="ed-space" className="text-sm font-medium">Save to</label>
            <select id="ed-space" value={space} onChange={(e) => setSpace(e.target.value)} className={`mt-2 ${inputCls}`}>{places.map((s) => <option key={s.path} value={s.path}>{spaceName(s.path)}</option>)}</select>
            <p className="mt-1 text-[13px] text-graphite">{space.startsWith("~") ? "Only you can see it." : `Everyone in ${spaceName(space)} can see it.`}</p>
          </div> : null}
          {entities.some((e) => e.type !== "you") ? about : null}</> : null}
        {readOnly ? <><p className="text-sm text-graphite">You can read this, not change it: it is in {spaceName(m!.space)}.</p>{kindField}{about}</> : null}

        {m && !readOnly ? <>
          {places.length > 1 ? <div className="flex items-center justify-between gap-3 border-t border-rule pt-4">
            <p className="min-w-0 break-words text-sm"><span className="font-medium">Where: {spaceName(m.space)}</span>{m.space.startsWith("~") ? <span className="block text-[13px] text-graphite">Only you can see it</span> : null}</p>
            <Button type="button" className="shrink-0" onClick={() => { if (changed) { setError("Save your changes first, then move it."); return; } onMove(m.id); }}>Move</Button>
          </div> : null}
          <div className="flex items-center justify-between gap-3 border-t border-rule pt-4">
            {m.state === "proposed" ? <><p className="text-sm"><span className="font-medium">Changed your mind?</span><span className="block text-[13px] text-graphite">Nobody is asked to accept it any more.</span></p>
              <Button type="button" className="shrink-0" disabled={busy} onClick={() => run(() => api.end(m.id), "Taken back.")}>Take it back</Button></> : <>
            <p className="text-sm"><span className="font-medium">No longer true?</span><span className="block text-[13px] text-graphite">Your AI tools stop using it. It stays in the history.</span></p>
            <Button type="button" className="shrink-0" disabled={busy} onClick={() => run(() => api.end(m.id), "Ended. Your AI tools stop using it.")}>End it</Button></>}
          </div>
          <details className="border-t border-rule pt-1 text-sm" onToggle={(e) => { if (e.target === e.currentTarget && e.currentTarget.open && !history) api.history(m.id).then((h) => setHistory(h.versions), () => setHistory([])); }}>
            <More>More</More>
            <div className="space-y-6 pt-3">
              {kindField}{about}
              <div>
                <h3 className="font-medium">Says several things?</h3>
                {!splitting ? <>
                  <p className="mt-1 text-[13px] text-graphite">Split it, so that each can change on its own.</p>
                  <Button type="button" className="mt-2" onClick={() => setSplitting((m.about.length > 1 ? m.about : [...m.about, { id: "", label: "", me: false }]).map((a, i) => ({ text: i === 0 ? m.text : "", about: a.id })))}>Split it</Button>
                </> : <div className="mt-3 space-y-4">
                  {splitting.map((p, i) => (
                    <div key={i} className="rounded-md border border-rule p-3">
                      <label htmlFor={`sp-${i}`} className="text-[13px] font-medium">Part {i + 1}</label>
                      <textarea id={`sp-${i}`} rows={2} value={p.text} onChange={(e) => setSplitting(splitting.map((x, j) => (j === i ? { ...x, text: e.target.value } : x)))}
                        placeholder={i === 0 ? m.text : "e.g. the part about someone else"} className="mt-1 w-full rounded-md border border-rule bg-sheet px-3 py-2 font-serif text-[16px]" />
                      <label htmlFor={`spa-${i}`} className="mt-2 block text-[13px] text-graphite">About</label>
                      <select id={`spa-${i}`} value={p.about} onChange={(e) => setSplitting(splitting.map((x, j) => (j === i ? { ...x, about: e.target.value } : x)))} className={`mt-1 ${inputCls}`}>
                        <option value="">You</option>{entities.filter((e) => e.type !== "you").map((e) => <option key={e.id} value={e.id}>{e.label}</option>)}
                      </select>
                    </div>))}
                  <div className="flex flex-wrap gap-2">
                    <Button type="button" onClick={() => setSplitting([...splitting, { text: "", about: "" }])}>Add a part</Button>
                    <Button type="button" variant="primary" disabled={busy} onClick={() => {
                      const parts = splitting.filter((p) => p.text.trim());
                      if (parts.length < 2) { setError("Write at least two parts."); return; }
                      void run(() => api.split(m.id, parts.map((p) => ({ text: p.text, kind, about: p.about ? [p.about] : [] }))), `Split into ${parts.length} memories.`);
                    }}>Save the parts</Button>
                    <Button type="button" variant="plain" className="text-graphite" onClick={() => setSplitting(null)}>Cancel</Button>
                  </div>
                </div>}
              </div>
              <Versions history={history} busy={busy} onUse={(v) => { if (changed) { setError("Save your changes first, then choose an earlier version."); return; } void run(() => api.reopen(v.id, v.back!.seen, m.id).catch(async (e: Error) => {
                await api.history(m.id).then((h) => setHistory(h.versions), () => undefined); throw e; }), (r) => broughtBack(r)); }} />
              <Confirm title="Delete this for good?" action="Delete" onConfirm={() => run(() => api.remove(m.id), "Deleted.")}
                body={<><p className="font-serif text-[16px] text-ink [overflow-wrap:anywhere]">"{m.text}"</p><p className="mt-2">It goes from your context and its history. This can't be undone.</p></>}
                trigger={<Button type="button" className="text-danger" disabled={busy}>Delete for good</Button>} />
            </div>
          </details></> : null}
      </form>
    </Sheet>
  );
}

/** What it said before. Each can count again: saved as a new version, so that nothing here is lost by it. */
function Versions({ history, busy, onUse }: { history: MemoryVersion[] | null; busy: boolean; onUse: (v: MemoryVersion) => void }) {
  // Each wording once, with its latest date, without the one above. What is in force under a suggestion is always there.
  const words = (v: MemoryVersion) => JSON.stringify([v.kind, v.text.toLowerCase().replace(/\s+/g, " ").trim(), v.detail]), seen = new Set(history?.slice(0, 1).map(words)), now = history?.[0]?.id;
  const older = history?.slice(1).filter((v) => { const w = words(v), again = seen.has(w); seen.add(w); return !again || v.in_force; });
  if (older && !older.length) return null;
  return (
    <div><h3 className="font-medium">Earlier versions</h3>
      {!older ? <p className="mt-1 text-[13px] text-graphite">Loading…</p> : (
        <Still sig={older.map((v) => v.back?.seen).join()} busy={busy}><ol className="mt-2 space-y-4">{older.map((v) => { const b = v.back, act = b?.withdraws ? "Keep this one" : b?.waits && !b.yours ? "Suggest this version" : "Use this version"; return (
          <li key={v.id} className="border-l-2 border-rule pl-3">
            <p id={`v-${v.id}`} className="font-serif text-[16px] leading-snug [overflow-wrap:anywhere]">{v.text}</p>
            {v.detail ? <p className="mt-0.5 whitespace-pre-wrap text-sm text-graphite [overflow-wrap:anywhere]">{v.detail}</p> : null}
            <p className="mt-0.5 text-[13px] text-graphite">{v.in_force ? "In force now" : `${v.from}, ${day(v.created_at)}${v.ended_at && day(v.ended_at) !== day(v.created_at) ? ` to ${day(v.ended_at)}` : ""}`}</p>
            {v.same ? <p className="mt-1 text-sm text-graphite"><Already same={v.same} why={v.why} /></p> : null}
            {!b ? null : b.more.count ? <Confirm title="Share these words?" action={act} onConfirm={() => onUse(v)} body={<><p className="font-serif text-[16px] text-ink [overflow-wrap:anywhere]">"{v.text}"</p><div className="mt-2"><Means back={b} known={now} /></div></>}
                trigger={<Button type="button" className="mt-2" aria-describedby={`v-${v.id}`} >{act}</Button>} />
              : <><div className="mt-2 empty:hidden"><Means back={b} known={now} /></div><Button type="button" className="mt-2" aria-describedby={`v-${v.id}`} onClick={() => onUse(v)}>{act}</Button></>}
          </li>); })}</ol></Still>)}</div>);
}

/** Who or what a memory is about: the first is its main subject (it's listed under it). */
function About({ entities, value, onChange, readOnly }: { entities: EntityItem[]; value: string[]; onChange: (v: string[]) => void; readOnly: boolean }) {
  const label = (id: string) => entities.find((e) => e.id === id)?.label ?? "Someone";
  const rest = entities.filter((e) => e.type !== "you" && !value.includes(e.id));
  return (
    <div>
      <span id="ed-about" className="text-sm font-medium">About</span>
      <div role="group" className="mt-2 flex flex-wrap items-center gap-2" aria-labelledby="ed-about">
        {value.length === 0 ? <span className="text-sm text-graphite">You</span> : value.map((id, i) => (
          <span key={id} className="inline-flex items-center gap-1 rounded-full border border-rule bg-paper pl-3 pr-0.5 text-sm">
            {label(id)}{i === 0 && value.length > 1 ? <span className="text-[12px] text-graphite">main</span> : null}
            {!readOnly ? <button type="button" aria-label={`Remove ${label(id)}`} onClick={() => onChange(value.filter((x) => x !== id))}
              className="inline-flex h-11 w-11 items-center justify-center rounded-full text-graphite hover:text-ink lg:h-7 lg:w-7">×</button> : <span className="w-2.5" />}
          </span>))}
        {!readOnly && rest.length ? (
          <select aria-label="Add who or what it's about" value="" onChange={(e) => { if (e.target.value) onChange([...value, e.target.value]); }}
            className="min-h-11 rounded-full border border-dashed border-rule bg-sheet px-3 text-sm text-graphite lg:min-h-9">
            <option value="">Add a person or project…</option>{rest.map((e) => <option key={e.id} value={e.id}>{e.label}</option>)}
          </select>) : null}
      </div>
    </div>
  );
}
