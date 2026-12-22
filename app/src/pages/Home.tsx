import { X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { api, type Brief, type BriefLine, type Connection, type ConnectionsData, type EntityItem, type Invitation, type Me, type MemoryItem } from "../api";
import { Dot, toolFor, TwoSteps, WAIT_MS, Works } from "../components/AddTool";
import { Editor, suggest } from "../components/Editor";
import { useUndo } from "../components/Past";
import { focusPage } from "../components/focus";
import { inviters, later, setLater, sharing } from "../components/Layout";
import { LetTools } from "../components/LetTools";
import { useChanges, useMessages } from "../components/Messages";
import { MoveSheet } from "../components/MoveSheet";
import { Tell } from "../components/Tell";
import { questions, useWaiting } from "../components/Waiting";
import { Button, list, LoadError, plural, spaceName, Still } from "../components/ui";
import { ago } from "./Connections";

const card = "mt-6 rounded-lg border border-rule bg-sheet p-4 sm:p-5";
const big = "inline-flex min-h-11 items-center justify-center rounded-md px-4 py-2 text-sm font-medium";
const SHOWN = 6;                  // lines of a group before "Show all"

/**
 * One question at a time, one field, and what your AI tools read first. The card is the first of: an invitation, what
 * waits for an answer, a set-up that isn't finished. With none of them there is no card. Right after joining a space, the
 * question is which AI tools may use it.
 */
export function Home({ me, onChange }: { me: Me; onChange: () => void }) {
  const [params, setParams] = useSearchParams();
  const focus = params.get("focus") ?? "", space = focus.startsWith("space:") ? focus.slice(6) : "";
  const [brief, setBrief] = useState<Brief | null>(null);
  const [failed, setFailed] = useState("");
  const [open, setOpen] = useState<{ item: MemoryItem | "new"; entities: EntityItem[] } | null>(null);
  const [text, setText] = useState("");         // the field's words, until they are saved
  const [moving, setMoving] = useState<string[] | null>(null);
  const [joined, setJoined] = useState("");
  const { say, setError } = useMessages(), tell = useUndo();
  const load = useCallback(() => api.brief(focus || undefined).then((b) => { setBrief(b); setFailed(""); }, (e: Error) => setFailed(e.message)), [focus]);
  useEffect(() => { setBrief(null); void load(); }, [load]);
  const changed = () => { onChange(); void load(); };
  const w = useWaiting((me.counts.decisions ?? 0) > 0, changed);
  useChanges(() => { changed(); void w.load(); });
  // Coming back to the app after a chat elsewhere: what was read or suggested meanwhile is here. Not while a card is
  // being edited: another one could take its place, and the words with it.
  const latest = useRef(changed); latest.current = () => { changed(); if (!document.querySelector("#now textarea")) void w.load(); };
  useEffect(() => { const f = () => { if (document.visibilityState === "visible") latest.current(); }; document.addEventListener("visibilitychange", f); return () => document.removeEventListener("visibilitychange", f); }, []);
  const waiting = useMemo(() => questions(w.items, w.act, true), [w.items, w.act]);
  // The card that is there stays until it is answered, whatever comes in meanwhile; after Undo the answered one is back.
  const shown = useRef(""), answered = useRef(new Set<string>());
  if (shown.current && !waiting.some((x) => x.id === shown.current)) answered.current.add(shown.current);
  const first = waiting.find((x) => answered.current.has(x.id)) ?? waiting.find((x) => x.id === shown.current) ?? waiting[0];
  shown.current = first?.id ?? ""; answered.current.delete(shown.current);
  const invites = inviters(me)[0], more = me.counts.decisions ?? 0;
  const fresh = !me.tools && !me.counts.memories;

  /** Opens the same panel as Context, over Home. */
  const edit = async (id: string) => {
    try { const d = await api.context({ id }); if (!d.memories[0]) { setError("This changed since you opened the page. Here is how it is now."); void load(); return; } setOpen({ item: d.memories[0], entities: d.entities }); }
    catch (e) { setError((e as Error).message); }
  };
  const add = async () => { let entities: EntityItem[] = []; try { entities = (await api.context({ kind: "none" })).entities; } catch { /* only for "about": it can be added later */ } setOpen({ item: "new", entities }); };

  const joining = !!joined && !!me.tools && me.spaces.some((s) => s.path === joined);
  const now = joining ? <LetTools space={joined} focus once={(m) => { setJoined(""); if (m) { say(m); onChange(); } else setTimeout(() => focusPage({ lost: true })); }} />
    : invites ? <Invite key={invites[0].space} all={invites} more={more} onError={onChange} onLater={() => { say({ text: `Put away. You can still join from ${sharing(me) ? "Spaces" : "Settings"}.`, focus: true }); onChange(); }}
        onJoined={(space, called) => { setJoined(space); say({ text: `You are in ${called} now.`, focus: !me.tools }); changed(); }} />
    : w.failed && !w.items ? <div className="mt-6"><LoadError message="We couldn't load what needs you." retry={() => void w.load()} /></div>
    : more && !w.items ? <div aria-busy className="mt-6 h-60 rounded-lg border border-rule bg-sheet"><span className="sr-only">Loading what needs you</span></div>
    : first ? (
      <section id="now" aria-labelledby="needs-h" className={card}>
        <div className="flex items-baseline justify-between gap-3"><h2 id="needs-h" className="text-[15px] font-semibold text-k-rule">Needs you{waiting.length > 1 ? `, 1 of ${waiting.length}` : ""}</h2>
          {waiting.length > 1 ? <Link to="/review" className="-my-3 inline-flex min-h-11 items-center text-sm text-iris underline">See all {waiting.length}</Link> : null}</div>
        <div className="mt-2">{first.card}</div>
      </section>)
    : fresh ? <Start onWrite={() => void add()} />
    : <SetUp me={me} onChange={changed} />;
  const read = me.last_read, notices = (me.notices ?? []).filter((n) => !n.once || !later(`notice:${n.id}`));

  return (
    <div>
      <h1 className="text-[28px] font-semibold tracking-tight">Hello, {me.label.split(" ")[0]}</h1>
      <p className="mt-1 text-graphite" data-dynamic>{fresh ? "Tell one AI something, and they all know it." : <>
        <Link to="/connections" className="underline decoration-rule underline-offset-4 hover:decoration-ink">{read ? `${read.name} read your context ${ago(read.at)}.` : "No AI tool has read your context yet."}</Link>
        {!more && !me.invitations?.length && read && !notices.some((n) => n.tone === "error") ? " Nothing needs you." : ""}</>}</p>
      <News me={me} notices={notices} onChange={onChange} />
      {joining || invites || first ? <Still sig={joining ? `tools:${joined}` : invites ? `invite:${invites[0].space}` : first!.key} busy={w.busy}>{now}</Still> : now}

      {fresh ? null : <>
        <Tell me={me} text={text} setText={setText} onAdd={() => void add()} onSaved={changed} />

        <section aria-labelledby="brief-h" className="mt-10">
          <h2 id="brief-h" className="text-[17px] font-semibold">{space ? `What your AI tools read about ${spaceName(space)}` : "What your AI tools read first"}</h2>
          {sharing(me) ? <div className="mt-2 flex items-center gap-4 text-sm"><label className="flex min-w-0 items-center gap-2 text-graphite">About:
            <select value={space} onChange={(e) => { const next = new URLSearchParams(params); if (e.target.value) next.set("focus", `space:${e.target.value}`); else next.delete("focus"); setParams(next, { replace: true }); }}
              className="min-h-11 min-w-0 max-w-full truncate rounded-md border border-rule bg-sheet px-3 py-1 text-ink lg:min-h-9">
              <option value="">Everything</option>{me.spaces.map((s) => <option key={s.path} value={s.path}>{spaceName(s.path)}</option>)}</select></label>
            {space && !space.startsWith("~") ? <Link to={`/spaces/${space}`} className="inline-flex min-h-11 shrink-0 items-center text-iris underline">Open this space</Link> : null}</div> : null}
          {failed ? <div className="mt-3"><LoadError message={failed} retry={() => void load()} /></div>
            : !brief ? <div aria-busy className="mt-4 space-y-3">{[80, 95, 60, 88].map((x) => <div key={x} className="h-5 rounded bg-sheet" style={{ width: `${x}%` }} />)}</div>
            : <Lines brief={brief} spaces={sharing(me)} onOpen={(id) => void edit(id)} />}
        </section></>}

      <Editor me={me} item={moving ? null : open?.item ?? null} entities={open?.entities ?? []} words={{ text, set: setText }} onClose={() => setOpen(null)} onOpen={(m) => void edit(m.id)}
        onDone={(msg, _id, _where, undo) => { setOpen(null); tell({ text: msg, focus: true }, undo); changed(); }} onMove={(id) => setMoving([id])} />
      <MoveSheet ids={moving} onClose={() => setMoving(null)} onMoved={() => setOpen(null)} />
    </div>
  );
}

const again = "inline-flex min-h-11 items-center text-iris underline";
/** What the person should hear before anything else: from the product (a payment that failed), and what became of what they
 *  suggested. Each stays until it is put away, or no longer so. */
function News({ me, notices, onChange }: { me: Me; notices: NonNullable<Me["notices"]>; onChange: () => void }) {
  const navigate = useNavigate(), { setError } = useMessages();
  const [gone, setGone] = useState<string[]>([]), answers = (me.answers ?? []).filter((a) => !gone.includes(a.id)), mine = me.suggested;
  const read = async (id: string) => { setGone((g) => [...g, id]); try { await api.del(`/review/answers/${encodeURIComponent(id)}`); onChange(); } catch (e) { setGone((g) => g.filter((x) => x !== id)); setError((e as Error).message); } };
  const retry = async (a: (typeof answers)[number]) => { suggest(a.space, a.kind, a.text); await read(a.id); navigate(`/context?space=${encodeURIComponent(a.space)}&add=1`); };
  const row = (key: string, says: ReactNode, close?: () => void, tone?: "error") => (
    <li key={key} className={`flex items-start gap-2 rounded-lg border py-2 pl-4 pr-1 text-[15px] ${tone ? "border-danger bg-danger/10" : "border-rule bg-sheet"}`}>
      <div className="min-w-0 flex-1 py-1.5 [overflow-wrap:anywhere]">{says}</div>
      {close ? <button type="button" onClick={() => { close(); focusPage({ lost: true }); }} aria-label="Close" title="Close" className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-md text-graphite hover:text-ink"><X size={16} aria-hidden /></button> : null}</li>);
  return <>
    {notices.length || answers.length ? <ul aria-label="News" className="mt-4 space-y-2">
      {notices.map((n) => row(n.id, <>{n.text}{n.link ? <span className="-mb-1.5 block"><Link to={n.link.to} className={again}>{n.link.label}</Link></span> : null}</>, n.once ? () => { setLater(`notice:${n.id}`); onChange(); } : undefined, n.tone === "error" ? "error" : undefined))}
      {answers.slice(0, 3).map((a) => row(a.id, <>{a.said === "dismissed" ? `${a.by} didn't accept: ` : a.said === "preference" ? `${a.by} accepted this as a preference: ` : `${a.by} accepted: `}<span className="font-serif text-[17px]">{a.text}</span>
        {a.said === "dismissed" ? <span className="-mb-1.5 block"><button type="button" onClick={() => void retry(a)} className={again}>Edit and suggest again</button></span> : null}</>, () => void read(a.id)))}</ul> : null}
    {mine?.count ? <p className="mt-2 text-sm"><Link className={again} to={`/context?${new URLSearchParams(mine.text ? { q: mine.text.slice(0, 80) } : { kind: "rule", ...(mine.space ? { space: mine.space } : {}) })}`}>
      {plural(mine.count, "rule")} you suggested {mine.count === 1 ? "waits" : "wait"} for {mine.owners.length && mine.owners.length < 4 ? list(mine.owners, "or") : "an owner"}</Link></p> : null}
  </>;
}

/** The line says already what it is about: "Kitchen: cabinets ordered" needs no "Kitchen renovation:" before it. */
const names = (text: string, about: string) => { const t = text.toLowerCase(), a = about.toLowerCase(); return t.includes(a) || t.startsWith(a.split(" ")[0]); };

/** The lines AI tools read, as a person reads them. Each opens the panel to change it. */
function Lines({ brief, spaces, onOpen }: { brief: Brief; spaces: boolean; onOpen: (id: string) => void }) {
  const [all, setAll] = useState<string[]>([]);
  const groups = ([["rules", "Rules"], ["you", "About you"], ["now", "Right now"], ["more", "Also good to know"]] as const).filter(([k]) => brief.sections[k].length);
  if (!groups.length) return <p className="mt-3 text-graphite">Nothing yet. Write something above, or tell an AI tool: "Remember that I prefer short answers."</p>;
  const line = (l: BriefLine) => (
    <li key={l.id}><button type="button" onClick={() => onOpen(l.id)} className="group flex min-h-11 w-full items-baseline justify-between gap-3 py-2.5 text-left">
      <span className="min-w-0 font-serif text-[17px] leading-snug [overflow-wrap:anywhere] group-hover:text-iris">{l.about && !names(l.text, l.about) ? <><span className="font-semibold">{l.about}:</span> </> : null}{l.text}</span>
      {spaces && !l.space.startsWith("~") ? <span className="shrink-0 text-[13px] text-graphite">{spaceName(l.space)}</span> : null}</button></li>);
  return <>
    {groups.map(([k, title]) => { const ls = brief.sections[k], full = all.includes(k) || ls.length <= SHOWN + 1; return (
      <section key={k} aria-labelledby={`b-${k}`} className="mt-5">
        <h3 id={`b-${k}`} className="text-sm font-semibold text-graphite">{title}</h3>
        <ul className="mt-1 divide-y divide-rule border-y border-rule">{(full ? ls : ls.slice(0, SHOWN)).map(line)}</ul>
        {full ? null : <button type="button" onClick={() => setAll([...all, k])} className="min-h-11 text-sm text-iris underline">Show all {ls.length}</button>}
      </section>); })}
    {brief.omitted ? <p className="mt-4 text-sm text-graphite">Everything else is read when a chat needs it. <Link to="/context" className="text-iris underline">See them in Context</Link></p> : null}
  </>;
}

const CAN = { reader: "You can read what is there.", editor: "You can read and save.", owner: "You can read, save and invite others." };
/** All that one person invites to, one space at a time. "Not now" is about that person: it puts them all away. */
function Invite({ all, more, onJoined, onLater, onError }: { all: Invitation[]; more: number; onJoined: (space: string, called: string) => void; onLater: () => void; onError: () => void }) {
  const [i, ...others] = all;
  const [busy, setBusy] = useState(false);
  const { setError } = useMessages();
  const join = async () => { setBusy(true); try { await api.post(`/invitations/${encodeURIComponent(i.space)}`, { answer: "accept" }); onJoined(i.space, i.name); } catch (e) { setError((e as Error).message); setBusy(false); onError(); } };
  return (
    <section aria-labelledby="inv-h" className={card}>
      <h2 id="inv-h" className="text-[17px] font-semibold [overflow-wrap:anywhere]">{i.invited_by} invites you to {i.name}</h2>
      <p className="mt-1 text-[15px] text-graphite">{CAN[i.role]} Its rules will reach the AI tools you allow.</p>
      {others.length ? <p className="mt-1 text-sm text-graphite [overflow-wrap:anywhere]">{i.invited_by} also invites you to {list(others.length > 2 ? [others[0].name, `${others.length - 1} more spaces`] : others.map((x) => x.name))}.</p> : null}
      <div className="mt-4 flex flex-wrap gap-2"><Button variant="primary" aria-busy={busy} onClick={() => { if (!busy) void join(); }}>Join {i.name}</Button>
        <Button onClick={() => { for (const x of all) setLater(`invite:${x.space}`); onLater(); }}>Not now</Button></div>
      {more ? <p className="-mb-2 mt-1 text-sm"><Link to="/review" className="inline-flex min-h-11 items-center text-iris underline">{more === 1 ? "1 more thing needs you" : `${more} more things need you`}</Link></p> : null}
    </section>);
}

/** The first page of a new account: three ways in, the best one first. */
function Start({ onWrite }: { onWrite: () => void }) {
  return (
    <section aria-labelledby="start-h" className={card}>
      <h2 id="start-h" className="text-[17px] font-semibold">Start with one of these</h2>
      <Link to="/connections#add" className={`${big} mt-4 w-full bg-iris text-white dark:text-paper sm:w-auto`}>Connect an AI tool</Link>
      <p className="mt-1.5 text-sm text-graphite">Claude, ChatGPT, Claude Code and others.</p>
      <Link to="/settings/import" className={`${big} mt-5 w-full border border-rule bg-sheet text-center hover:border-graphite sm:w-auto`}>{BRING}</Link>
      <p className="mt-1.5 text-sm text-graphite">One question to paste there, one answer to paste here. Nothing is saved until you have checked it.</p>
      <button type="button" onClick={onWrite} className="-mb-2 mt-3 min-h-11 text-sm text-iris underline">Or write one thing yourself</button>
    </section>);
}

const BRING = "Copy what ChatGPT or Claude already knows";
/** The last thing a set-up needs: no tool yet, or one that hasn't read anything. It ends by itself when the tool reads. */
function SetUp({ me, onChange }: { me: Me; onChange: () => void }) {
  const [c, setC] = useState<(Connection & { line: string }) | null>(null);
  const [works, setWorks] = useState("");
  const [late, setLate] = useState(false);
  const [, again] = useState(0);
  const need = !!me.counts.setup;
  const watch = useRef("");
  const look = useCallback(() => api.get<ConnectionsData>("/connections").then((d) => {
    const before = d.connections.find((x) => x.id === watch.current);
    if (before?.last_read) { watch.current = ""; setWorks(before.name); setC(null); onChange(); return; }
    const next = d.connections.filter((x) => !x.last_read && !x.untracked && !later(`setup:${x.id}`)).sort((a, b) => b.since.localeCompare(a.since))[0] ?? null;
    watch.current = next?.id ?? ""; setC(next && { ...next, line: d.useLine });
  }, () => undefined), [onChange]);   // eslint-disable-line react-hooks/exhaustive-deps
  const poll = useRef(look); poll.current = look;
  useEffect(() => { if (!need) return; void poll.current(); const t = setInterval(() => { if (document.visibilityState === "visible" && watch.current) void poll.current(); }, 5000); return () => clearInterval(t); }, [need]);
  const id = c?.id, since = c?.since;
  useEffect(() => { setLate(false); if (!since) return; const t = setTimeout(() => setLate(true), Math.max(0, Date.parse(since) + WAIT_MS - Date.now())); return () => clearTimeout(t); }, [id, since]);

  const [quiet, setQuiet] = useState(false);                    // one hint put away: the next one waits for another visit
  const hide = (key: string) => { setLater(key); again((n) => n + 1); void look(); };
  if (works) return <div className="mt-6 flex items-center gap-3 [&>p]:flex-1"><Works name={works} /><Button onClick={() => setWorks("")}>Done</Button></div>;
  if (!me.tools) return (
    <section aria-labelledby="su-h" className={card}><h2 id="su-h" className="text-[17px] font-semibold">Connect an AI tool</h2>
      <p className="mt-1 text-[15px] text-graphite">Then it knows what you saved here. Claude, ChatGPT, Claude Code and others.</p>
      <Link to="/connections#add" className={`${big} mt-4 bg-iris text-white dark:text-paper`}>Connect one</Link>
      {me.brought ? null : <div className="mt-3"><Link to="/settings/import" className={`${big} border border-rule bg-sheet text-center hover:border-graphite`}>{BRING}</Link></div>}</section>);
  if (c) return (
    <section aria-labelledby="su-h" className={card}>
      <h2 id="su-h" className="text-[17px] font-semibold">Two steps to make {c.name} use it</h2>
      <div className="mt-4"><TwoSteps tool={toolFor(c.family)} useLine={c.line} /></div>
      <p role="status" className="mt-4 flex items-center gap-3 text-sm text-graphite"><Dot />{late ? `${c.name} hasn't read your context yet.` : `Waiting for ${c.name} to read your context…`}</p>
      {late ? <p className="flex flex-wrap items-center gap-x-4 text-sm"><Link to="/connections#tools" className="inline-flex min-h-11 items-center text-iris underline">See the steps again</Link>
        <button type="button" onClick={() => hide(`setup:${c.id}`)} className="min-h-11 text-iris underline">Dismiss</button></p> : null}
    </section>);
  if (quiet) return null;
  if (me.last_read && !me.brought && !later("bring-in")) return (
    <Hint onHide={() => { setQuiet(true); hide("bring-in"); }}><Link to="/settings/import" className="inline-flex min-h-11 items-center text-iris underline">Next: bring in what ChatGPT or Claude already knows</Link></Hint>);
  if (me.tools === 1 && me.last_read && !later("second-tool")) return (
    <Hint onHide={() => hide("second-tool")}><Link to="/connections#add" className="inline-flex min-h-11 items-center text-iris underline">Next: use it in a second AI tool</Link></Hint>);
  return null;
}
const Hint = ({ children, onHide }: { children: ReactNode; onHide: () => void }) => (
  <p className="mt-3 flex items-center gap-1 text-sm">{children}<button type="button" onClick={onHide} aria-label="Don't show this again" title="Don't show this again" className="inline-flex h-11 w-11 items-center justify-center rounded-md text-graphite hover:text-ink"><X size={16} aria-hidden /></button></p>);
