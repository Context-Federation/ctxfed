// Something that waits for the person's answer: the same card on Home, one at a time, and on Needs you, all of them.
// An answer goes back with what the card showed (`seen`): when that changed meanwhile, nothing happens and it is read again.
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { api, type ApiError, kindName, type MoveAsk, type People, type ReviewItem, type SkillWaiting, type SourceChangedItem } from "../api";
import { WARNING_TEXT } from "../pages/Skills";
import { type Message, useMessages } from "./Messages";
import { More } from "./SpacePicker";
import { Button, Confirm, inputCls, list, plural, spaceName } from "./ui";

export interface WaitingList { proposed: ReviewItem[]; moves: MoveAsk[]; skills?: SkillWaiting[]; source_changed?: SourceChangedItem[] }
export type Act = (f: () => Promise<unknown>, said: string | ((r: unknown) => Message)) => Promise<void>;
export const memories = (n: number) => plural(n, "memory", "memories");

/** What waits, read again after every answer. */
export function useWaiting(on: boolean, after: () => void) {
  const [items, setItems] = useState<WaitingList | null>(null);
  const [failed, setFailed] = useState("");
  const { say } = useMessages();
  const load = useCallback(() => (on ? api.review().then((r) => { setItems(r); setFailed(""); }, (e: Error) => setFailed(e.message)) : Promise.resolve(setItems(null))), [on]);
  useEffect(() => { void load(); }, [load]);
  const act: Act = async (f, said) => {
    try { const r = await f(); say(typeof said === "string" ? { text: said, keep: true, focus: true } : said(r)); }
    catch (e) { say({ text: (e as Error).message, tone: "error" }); if (![404, 409].includes((e as ApiError).status)) return; }
    await load(); after();
  };
  return { items, failed, load, act };
}

const people = (p: People) => (p.count <= 3 ? list(p.names) : `${p.count} people`);
/** Who starts and stops seeing something that moves, and what happens to the rules in it. */
function effect(m: MoveAsk): string {
  const it = m.items.length === 1 ? "it" : "them", { in_force, wait } = m.rules, name = spaceName(m.to);
  const invited = m.invited ? `${m.invited} invited ${m.invited === 1 ? "person" : "people"}` : "";
  const more = [m.more.count ? people(m.more) : "", invited].filter(Boolean).join(" and ");
  return [m.to.startsWith("~") ? `Only you will see ${it}.` : more ? `${more} will see ${it}.` : `Nobody else will see ${it}.`,
    m.fewer.count && !m.to.startsWith("~") ? `${people(m.fewer)} won't see ${it} any more.` : "",
    in_force ? `${m.items.length === 1 ? "It is a rule" : `${plural(in_force, "is a rule", "are rules")}`}: the AI tools of everyone in ${name} will follow ${in_force === 1 ? "it" : "them"}.` : "",
    wait ? `${m.items.length === 1 ? "It is a rule" : `${plural(wait, "is a rule", "are rules")}`}: an owner of ${name} accepts ${wait === 1 ? "it" : "them"} first.` : ""].filter(Boolean).join(" ");
}

const text = "font-serif text-[19px] leading-snug";
const small = "text-[13px] text-graphite";

const STATUS_NOTE: Record<string, string> = { changed: "The document changed since. Check that it still says this.", deleted: "The document was deleted since." };

/** A rule or another memory that isn't in force yet: Accept, Edit, Dismiss. */
export function Suggestion({ p, act, tight = false }: { p: ReviewItem; act: Act; tight?: boolean }) {
  const [editing, setEditing] = useState(false);
  const [words, setWords] = useState(p.text), [detail, setDetail] = useState(p.detail ?? "");
  const rule = p.kind === "rule", shared = !p.space.startsWith("~"), c = p.citation, d = c?.document;
  const { say } = useMessages();
  const accept = (more: { text?: string; detail?: string } = {}) => act(() => api.decide(p, "confirm", more), () => ({
    text: rule ? "Accepted. Your AI tools follow it from their next conversation." : "Accepted. Your AI tools know it from their next conversation.", keep: true,
    action: { label: "Undo", run: async () => { await act(() => api.undoAccept(p.id), "It waits for you again."); } } }));
  const dismiss = () => act(() => api.decide(p, "reject"), c ? "Dismissed. This document won't suggest it again." : "Dismissed.");
  return (
    <div>
      <p className={small}><span className="font-medium text-ink">{kindName(p.kind)}</span> from {p.by}{p.about ? `, about ${p.about}` : ""}{shared ? <>, in <span className="font-medium text-ink">{spaceName(p.space)}</span></> : ""}</p>
      {editing ? <div className="mt-2 space-y-3">
        <div><label className="block text-[13px] font-medium" htmlFor={`t-${p.id}`}>What your AI tools should know</label>
          <textarea id={`t-${p.id}`} autoFocus className={`mt-1 ${inputCls} font-serif text-[17px]`} rows={3} value={words} onChange={(e) => setWords(e.target.value)} /></div>
        {p.detail ? <div><label className="block text-[13px] font-medium" htmlFor={`d-${p.id}`}>Why, or more detail</label>
          <textarea id={`d-${p.id}`} className={`mt-1 ${inputCls}`} rows={2} value={detail} onChange={(e) => setDetail(e.target.value)} /></div> : null}
      </div> : <><p className={`mt-1 ${text} [overflow-wrap:anywhere]`}>{p.text}</p>{p.detail ? <p className="mt-1 text-[15px] text-graphite">{p.detail}</p> : null}</>}
      <p className="mt-1.5 text-sm text-graphite">{shared && rule ? `When you accept it, the AI tools of everyone in ${spaceName(p.space)} follow it.` : rule ? "Your AI tools won't follow this until you accept it." : "Your AI tools don't use this until you accept it."}</p>
      {p.replaces?.map((o) => <p key={o.id} className="mt-1.5 text-sm">It replaces: <span className="font-serif text-[16px]">{o.text}</span></p>)}
      {p.widening ? <p className="mt-2 text-sm text-danger">More people can see {spaceName(p.space)} than this document. Accepting shares what it says with them.</p> : null}
      {c ? <figure className="mt-3 border-l-2 border-rule pl-3">
        <figcaption className={small}>{d ? <Link className="underline decoration-rule underline-offset-4 hover:decoration-ink" to={{ pathname: `/knowledge/${d.id}`, search: `?space=${encodeURIComponent(d.space)}`, hash: c.anchor ? `#${c.anchor}` : "" }}>{d.title}</Link> : "A deleted document"}{STATUS_NOTE[c.status] ? <span className="block text-danger">{STATUS_NOTE[c.status]}</span> : null}</figcaption>
        {c.passage ? <blockquote tabIndex={0} className={`mt-1 overflow-y-auto whitespace-pre-wrap text-[14px] leading-relaxed ${tight ? "max-h-32" : "max-h-60"}`}>{c.passage}</blockquote> : null}
      </figure> : null}
      {p.possible_duplicate ? <div className="mt-3 border-l-2 border-rule pl-3 text-sm"><p className="text-graphite">You already have: <span className="font-serif text-[16px] text-ink">{p.possible_duplicate.text}</span></p>
        <button type="button" className="min-h-11 text-iris underline lg:min-h-9" onClick={() => act(() => api.decide(p, "keep_existing", { existing: p.possible_duplicate!.id }), "Kept the one you had.")}>Keep that one instead</button></div> : null}
      <div className="mt-4 flex flex-wrap gap-2">{editing ? <>
        <Button variant="primary" onClick={() => { if (!words.trim()) { say({ text: "Write something first, or press Cancel.", tone: "error" }); return; } void accept({ text: words, ...(p.detail ? { detail } : {}) }); }}>Save and accept</Button>
        <Button onClick={() => { setEditing(false); setWords(p.text); setDetail(p.detail ?? ""); }}>Cancel</Button></> : <>
        <Button variant="primary" onClick={() => accept()}>Accept</Button><Button onClick={() => setEditing(true)}>Edit</Button>
        {rule || !c ? <Confirm title="Delete this suggestion?" action="Delete it" onConfirm={dismiss} body={<><p className="font-serif text-[16px] text-ink">"{p.text}"</p><p className="mt-2">Your AI tools never followed it. This can't be undone.</p></>} trigger={<Button>Dismiss</Button>} />
          : <Button onClick={dismiss}>Dismiss</Button>}</>}</div>
      {rule && !editing ? <button type="button" className="-mb-3 mt-1 min-h-11 text-sm text-iris underline lg:min-h-9" onClick={() => act(() => api.decide(p, "as_preference"), "Kept as a preference. Your AI tools take it into account, but don't have to follow it.")}>Keep as a preference instead</button> : null}
    </div>);
}

/** A move an AI tool asked for: what, to where, and who sees it then. */
export function MoveQuestion({ m, act }: { m: MoveAsk; act: Act }) {
  const [off, setOff] = useState<string[]>([]);
  const n = m.items.length, one = n === 1, going = n - off.length;
  const what = m.items.every((x) => x.what === "memory") ? memories(n) : plural(n, "thing");
  const more = (x: MoveAsk["items"][number]) => (x.detail || x.aliases.length || x.saved.length ? (
    <details className="text-[13px]"><More className="!min-h-9 text-[13px]">More that goes with it</More><div className="space-y-1 pb-2 text-graphite [overflow-wrap:anywhere]">
      {x.detail ? <p className="whitespace-pre-wrap">{x.detail}</p> : null}{x.aliases.length ? <p>Also called {list(x.aliases)}</p> : null}{x.saved.map((s, i) => <p key={i}>{s.name}: {s.value}</p>)}</div></details>) : null);
  return (
    <div>
      <p className="text-[15px]">{m.by ? `${m.by}'s AI tool` : "An AI tool"} wants to move {one ? "this" : what} to <span className="font-medium">{spaceName(m.to)}</span>.</p>
      {one ? <><p className={`mt-1 ${text} [overflow-wrap:anywhere]`}>{m.items[0].text}</p>{more(m.items[0])}</> : <ul className="mt-2 divide-y divide-rule border-y border-rule">{m.items.map((x) => (
        <li key={x.move}><label className="flex min-h-11 cursor-pointer items-start gap-3 py-2.5"><input type="checkbox" checked={!off.includes(x.move)} onChange={() => setOff(off.includes(x.move) ? off.filter((i) => i !== x.move) : [...off, x.move])} className="mt-0.5 h-5 w-5 shrink-0 accent-[var(--color-iris)]" />
          <span className="font-serif text-[16px] leading-snug [overflow-wrap:anywhere]">{x.text}</span></label>{x.detail || x.aliases.length || x.saved.length ? <div className="pl-8">{more(x)}</div> : null}</li>))}</ul>}
      <p className="mt-2 text-sm font-medium">{effect(m)}</p>
      {m.one_way ? <p className="mt-1 text-sm text-graphite">You can't take {one || m.one_way === 1 ? "it" : "them"} back out by yourself.</p> : null}
      <div className="mt-4 flex flex-wrap gap-2">
        <Button variant="primary" disabled={!going} onClick={() => act(() => api.decide(m, "confirm", { except: off }), `Moved ${one ? "it" : going === n ? `all ${n}` : going} to ${spaceName(m.to)}.`)}>Move {one ? "it" : going}</Button>
        <Button onClick={() => act(() => api.decide(m, "reject"), one ? "It stays where it is." : "They stay where they are.")}>Keep {one ? "it" : "them"} here</Button>
      </div>
    </div>);
}

/** A new version of a skill: its own page shows every change, and the answer is given there. */
export function SkillQuestion({ s }: { s: SkillWaiting }) {
  return (
    <div>
      <p className="text-[15px]">{s.by} changed the skill <span className="font-mono font-medium">{s.name}</span>{s.space.startsWith("~") ? "" : <>, in <span className="font-medium">{spaceName(s.space)}</span></>}.</p>
      <p className="mt-1 text-sm text-graphite">{s.space.startsWith("~") ? "Your AI tools" : "The AI tools of everyone there"} follow it once you accept it.{s.warnings.length ? ` Look at: ${[...new Set(s.warnings)].map((w) => (WARNING_TEXT[w] ?? w).toLowerCase()).join(", ")}.` : ""}</p>
      <Link to={`/skills/${s.skill}/versions/${s.version}`} className="mt-3 inline-flex min-h-11 items-center rounded-md bg-iris px-4 text-sm font-medium text-white dark:text-paper sm:min-h-9">See changes</Link>
    </div>);
}

/** Everything that waits, in the order it is shown: rules, moves, other memories, skills. */
export function questions(w: WaitingList | null, act: Act, tight = false): { key: string; card: ReactNode }[] {
  if (!w) return [];
  const one = (p: ReviewItem) => ({ key: p.id + p.seen, card: <Suggestion key={p.id + p.seen} p={p} act={act} tight={tight} /> });
  return [...w.proposed.filter((p) => p.kind === "rule").map(one), ...w.moves.map((m) => ({ key: m.id + m.seen, card: <MoveQuestion key={m.id + m.seen} m={m} act={act} /> })),
    ...w.proposed.filter((p) => p.kind !== "rule").map(one), ...(w.skills ?? []).map((s) => ({ key: `${s.skill}-${s.version}`, card: <SkillQuestion key={`${s.skill}-${s.version}`} s={s} /> }))];
}
