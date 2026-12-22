// Something that waits for the person's answer: the same card on Home, one at a time, and on Needs you, all of them.
// An answer goes back with what the card showed (`seen`): when that changed meanwhile, nothing happens and it is read again.
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { api, type ApiError, kindName, type MoveAsk, type Moved, type People, type ReviewItem, type SkillWaiting, type SourceChangedItem } from "../api";
import { WARNING_TEXT } from "../pages/Skills";
import { type Message, useMessages } from "./Messages";
import { result, toolsLose } from "./MoveSheet";
import { More } from "./SpacePicker";
import { Button, Confirm, day, inputCls, list, plural, spaceName, TextButton, useResting } from "./ui";

export interface WaitingList { proposed: ReviewItem[]; moves: MoveAsk[]; skills?: SkillWaiting[]; source_changed?: SourceChangedItem[] }
export type Act = (f: () => Promise<unknown>, said: string | null | ((r: unknown) => Message)) => Promise<void>;
export const memories = (n: number) => plural(n, "memory", "memories");

/** Sends one answer at a time: more taps while it is on its way do nothing. `after` reads the page again. `said`: null when
 *  the page says it where it was tapped. */
export function useAnswer(after: () => unknown) {
  const [busy, setBusy] = useState(false);
  const { say } = useMessages();
  const latest = useRef(after), running = useRef(false); latest.current = after;
  const act: Act = useCallback(async (f, said) => {
    if (running.current) return;
    running.current = true; setBusy(true);
    try {
      try { const r = await f(); if (said !== null) say(typeof said === "string" ? { text: said, keep: true, focus: true } : said(r)); }
      catch (e) {
        const { status, message } = e as ApiError;
        // Answered already, on another device or by the same tap: nothing went wrong.
        say(status === 404 ? { text: message, focus: true } : { text: message, tone: "error" });
        if (![404, 409].includes(status)) return;
      }
      await latest.current();
    } finally { running.current = false; setBusy(false); }
  }, [say]);
  return { act, busy };
}

/** What waits, read again after every answer. */
export function useWaiting(on: boolean, after: () => void) {
  const [items, setItems] = useState<WaitingList | null>(null);
  const [failed, setFailed] = useState("");
  const load = useCallback(() => (on ? api.review().then((r) => { setItems(r); setFailed(""); }, (e: Error) => setFailed(e.message)) : Promise.resolve().then(() => { setItems(null); setFailed(""); })), [on]);
  useEffect(() => { void load(); }, [load]);
  const { act, busy } = useAnswer(async () => { await load(); after(); });
  return { items, failed, load, act, busy };
}

/** The button that was pressed says so until the answer is in. */
function usePressed(act: Act) {
  const [pressed, setPressed] = useState("");
  const press = (name: string, f: () => Promise<unknown>, said: Parameters<Act>[1]) => { setPressed(name); void act(f, said).finally(() => setPressed("")); };
  const on = (name: string, busy: string) => ({ "aria-busy": pressed === name || undefined, children: pressed === name ? busy : name });
  return { press, on };
}
const start = (t: string) => { const s = t.trim(); return `"${s.length > 70 ? `${s.slice(0, 70).replace(/\s+\S*$/, "")}…` : s}"`; };

/** When a shared space's rule reaches somebody's AI tool: it may use the space, and the work is about it. */
export const follow = (name: string, n = 1) => `AI tools that people let use ${name} follow ${n === 1 ? "it" : "them"} when the work is about ${name}.`;

const people = (p: People) => (p.count <= 3 ? list(p.names) : `${p.count} people`);
/** Who starts and stops seeing something that moves, and what happens to the rules in it. */
function effect(m: MoveAsk): string {
  const it = m.items.length === 1 ? "it" : "them", { in_force, wait } = m.rules, name = spaceName(m.to);
  const invited = m.invited ? `${m.invited} invited ${m.invited === 1 ? "person" : "people"}` : "";
  const gone = m.fewer.count ? `${people(m.fewer)} will stop seeing ${it}.` : "";
  const more = [m.more.count ? people(m.more) : "", invited].filter(Boolean).join(" and ");
  return [m.to.startsWith("~") ? `Only you will see ${it}.` : more ? `${more} will see ${it}.` : `Nobody else will see ${it}.`,
    gone,
    in_force ? `${m.items.length === 1 ? "It is a rule" : `${plural(in_force, "is a rule", "are rules")}`}. ${follow(name, in_force)}` : "",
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
  const [missing, setMissing] = useState(false);
  const { press, on } = usePressed(act);
  const at = `w-${p.id}`, field = `t-${p.id}`;
  const accept = (name: string, more: { text?: string; detail?: string } = {}) => press(name, () => api.decide(p, "confirm", more), () => ({
    text: shared ? `Accepted for everyone in ${spaceName(p.space)}: ${start(more.text ?? p.text)}` : `Accepted: ${start(more.text ?? p.text)} Your AI tools ${rule ? "follow" : "know"} it from their next conversation.`, keep: true,
    action: { label: "Undo", run: async () => { await act(() => api.undoAccept(p.id), "It waits for you again."); } } }));
  const dismiss = () => press("Dismiss", () => api.decide(p, "reject"), c ? "Dismissed. This document won't suggest it again." : "Dismissed.");
  return (
    <div>
      <p className={small}><span className="font-medium text-ink">{kindName(p.kind)}</span> from {p.by}{p.about ? `, about ${p.about === "(hidden entity)" ? "something you can't see" : p.about}` : ""}{shared ? <>, in <span className="font-medium text-ink">{spaceName(p.space)}</span></> : ""}</p>
      {p.before ? <p className="mt-1.5 text-sm">{[p.before.version ? "" : `${rule ? "This rule" : "This"} ended on ${day(p.before.ended_at)}.`, p.by === "you" ? p.before.version ? "This is an earlier version." : "" : `${p.by.split(", with ")[0]} wants ${p.before.version ? "to go back to this earlier version" : "it back"}.`].filter(Boolean).join(" ")}</p> : null}
      {editing ? <div className="mt-2 space-y-3">
        <div><label className="block text-[13px] font-medium" htmlFor={field}>What your AI tools should know</label>
          <textarea id={field} autoFocus aria-invalid={missing || undefined} aria-describedby={`${field}-e`} className={`mt-1 ${inputCls} [field-sizing:content] max-h-[50dvh] font-serif text-[17px] ${missing ? "border-danger" : ""}`} rows={3} value={words} onChange={(e) => { setWords(e.target.value); setMissing(false); }} />
          <p id={`${field}-e`} role="alert" className="text-[13px] text-danger empty:hidden">{missing ? "Write something first, or press Cancel." : ""}</p></div>
        {p.detail ? <div><label className="block text-[13px] font-medium" htmlFor={`d-${p.id}`}>Why, or more detail</label>
          <textarea id={`d-${p.id}`} className={`mt-1 ${inputCls} [field-sizing:content] max-h-[50dvh]`} rows={2} value={detail} onChange={(e) => setDetail(e.target.value)} /></div> : null}
      </div> : <><p id={at} className={`mt-1 ${text} [overflow-wrap:anywhere]`}>{p.text}</p>{p.detail ? <p className="mt-1 text-[15px] text-graphite">{p.detail}</p> : null}</>}
      <p className="mt-1.5 text-sm text-graphite">{shared ? rule ? follow(spaceName(p.space)) : `When you accept it, everyone in ${spaceName(p.space)} and their AI tools can use it.` : rule ? "Your AI tools won't follow this until you accept it." : "Your AI tools don't use this until you accept it."}{p.until ? ` It ends on ${day(p.until)}.` : ""}</p>
      {p.replaces?.map((o) => <p key={o.id} className="mt-1.5 text-sm">It replaces: <span className="font-serif text-[16px]">{o.text}</span></p>)}
      {p.widening ? <p className="mt-2 text-sm text-danger">More people can see {spaceName(p.space)} than this document. Accepting shares what it says with them.</p> : null}
      {c ? <figure className="mt-3 border-l-2 border-rule pl-3">
        <figcaption className={small}>{d ? <Link className="underline decoration-rule underline-offset-4 hover:decoration-ink" to={{ pathname: `/knowledge/${d.id}`, search: `?space=${encodeURIComponent(d.space)}`, hash: c.anchor ? `#${c.anchor}` : "" }}>{d.title}</Link> : "A deleted document"}{STATUS_NOTE[c.status] ? <span className="block text-danger">{STATUS_NOTE[c.status]}</span> : null}</figcaption>
        {c.passage ? <blockquote tabIndex={0} className={`mt-1 overflow-y-auto whitespace-pre-wrap text-[14px] leading-relaxed ${tight ? "max-h-32" : "max-h-60"}`}>{c.passage}</blockquote> : null}
      </figure> : null}
      {p.possible_duplicate ? <div className="mt-3 border-l-2 border-rule pl-3 text-sm"><p className="text-graphite">You already have: <span className="font-serif text-[16px] text-ink">{p.possible_duplicate.text}</span></p>
        <TextButton onClick={() => press("Keep", () => api.decide(p, "keep_existing", { existing: p.possible_duplicate!.id }), "Kept the one you had.")}>Keep that one instead</TextButton></div> : null}
      <div className="mt-4 flex flex-wrap gap-2">{editing ? <>
        <Button variant="primary" {...on("Save and accept", "Accepting…")} onClick={() => { if (!words.trim()) { setMissing(true); document.getElementById(field)?.focus(); return; } accept("Save and accept", { text: words, ...(p.detail ? { detail } : {}) }); }} />
        <Button onClick={() => { setEditing(false); setMissing(false); setWords(p.text); setDetail(p.detail ?? ""); requestAnimationFrame(() => document.getElementById(`${at}-edit`)?.focus()); }}>Cancel</Button></> : <>
        <Button variant="primary" aria-describedby={at} {...on("Accept", "Accepting…")} onClick={() => accept("Accept")} /><Button id={`${at}-edit`} aria-describedby={at} onClick={() => setEditing(true)}>Edit</Button>
        {rule || !c ? <Confirm title="Delete this suggestion?" action="Delete it" onConfirm={dismiss} body={<><p className="font-serif text-[16px] text-ink">"{p.text}"</p><p className="mt-2">Your AI tools never followed it. This can't be undone.{p.theirs ? ` ${p.by.split(", with ")[0]} will see that you dismissed it.` : ""}</p></>} trigger={<Button aria-describedby={at} {...on("Dismiss", "Dismissing…")} />} />
          : <Button aria-describedby={at} {...on("Dismiss", "Dismissing…")} onClick={dismiss} />}</>}</div>
      {rule && !editing ? <TextButton aria-describedby={at} className="-mb-3 mt-1 text-sm" onClick={() => press("Keep", () => api.decide(p, "as_preference"), "Kept as a preference. Your AI tools take it into account, but don't have to follow it.")}>Keep as a preference instead</TextButton> : null}
    </div>);
}

/** Whose tool asks: "ChatGPT", "Rob Diaz, with Claude", or neither for one that was asked before the name was kept. */
const asker = (m: Pick<MoveAsk, "by" | "tool">) => (m.by ? m.tool ? `${m.by}, with ${m.tool},` : `${m.by}'s AI tool` : m.tool ?? "An AI tool");

/** A move an AI tool asked for: what, to where, and who sees it then. */
export function MoveQuestion({ m, act }: { m: MoveAsk; act: Act }) {
  const [off, setOff] = useState<string[]>([]);
  const { say } = useMessages(), { press, on } = usePressed(act), rests = useResting();
  const n = m.items.length, one = n === 1, going = n - off.length, at = `w-${m.id}`, from = [...new Set(m.items.map((x) => spaceName(x.from)))];
  const move = `Move ${one ? "it" : going}`;
  const what = m.items.every((x) => x.what === "memory") ? memories(n) : plural(n, "thing");
  const more = (x: MoveAsk["items"][number]) => (x.detail || x.aliases.length || x.saved.length ? (
    <details className="text-[13px]"><More className="!min-h-9 text-[13px]">More that goes with it</More><div className="space-y-1 pb-2 text-graphite [overflow-wrap:anywhere]">
      {x.detail ? <p className="whitespace-pre-wrap">{x.detail}</p> : null}{x.aliases.length ? <p>Also called {list(x.aliases)}</p> : null}{x.saved.map((s, i) => <p key={i}>{s.name}: {s.value}</p>)}</div></details>) : null);
  return (
    <div>
      <p id={at} className="text-[15px]">{asker(m)} wants to move {one ? "this" : what} from {from.length > 3 ? `${from.length} spaces` : list(from)} to <span className="font-medium">{spaceName(m.to)}</span>.</p>
      {one ? <><p className={`mt-1 ${text} [overflow-wrap:anywhere]`}>{m.items[0].text}</p>{more(m.items[0])}</> : <ul className="mt-2 divide-y divide-rule border-y border-rule">{m.items.map((x) => (
        <li key={x.move}><label className="flex min-h-11 cursor-pointer items-start gap-3 py-2.5"><input type="checkbox" aria-disabled={rests} checked={!off.includes(x.move)} onChange={() => setOff(off.includes(x.move) ? off.filter((i) => i !== x.move) : [...off, x.move])} className="mt-0.5 h-5 w-5 shrink-0 accent-[var(--color-iris)]" />
          <span className="font-serif text-[16px] leading-snug [overflow-wrap:anywhere]">{x.text}</span></label>{x.detail || x.aliases.length || x.saved.length ? <div className="pl-8">{more(x)}</div> : null}</li>))}</ul>}
      <p className="mt-2 text-sm font-medium">{effect(m)}{m.tools_lose.length ? ` ${toolsLose(m.tools_lose, m.to, one)}` : ""}</p>
      {m.one_way ? <p className="mt-1 text-sm text-graphite">You can't take {one || m.one_way === 1 ? "it" : "them"} back out by yourself.</p> : null}
      <div className="mt-4 flex flex-wrap gap-2">
        <Button variant="primary" aria-describedby={at} disabled={!going} {...on(move, "Moving…")} onClick={() => press(move, () => api.decide(m, "confirm", { except: off }), (r) => { const { moved } = r as { moved?: Moved }; return moved ? result(moved, { ...m, path: m.to, name: spaceName(m.to) }, say) : { text: "Nothing moved." }; })} />
        <Button aria-describedby={at} onClick={() => press("Keep", () => api.decide(m, "reject"), `${one ? "It stays" : "They stay"} in ${from.length > 3 ? `${from.length} spaces` : list(from)}.`)}>Keep {one ? "it" : "them"} {from.length === 1 ? `in ${from[0]}` : "where they are"}</Button>
      </div>
    </div>);
}

/** A new version of a skill: its own page shows every change, and the answer is given there. */
export function SkillQuestion({ s }: { s: SkillWaiting }) {
  return (
    <div>
      <p className="text-[15px]">{s.by === "you" ? "You" : s.by}{s.by.includes(", with ") ? "," : ""} {s.first ? s.by === "you" ? "suggest a new skill" : "suggests a new skill" : "changed the skill"} <span className="font-mono font-medium">{s.name}</span>{s.space.startsWith("~") ? "" : <>, in <span className="font-medium">{spaceName(s.space)}</span></>}.</p>
      <p className="mt-1 text-sm text-graphite">{s.space.startsWith("~") ? "Your AI tools can use it once you accept it." : `Once you accept it, AI tools that people let use ${spaceName(s.space)} can use it.`}{s.warnings.length ? ` Look at: ${[...new Set(s.warnings)].map((w) => (WARNING_TEXT[w] ?? w).toLowerCase()).join(", ")}.` : ""}</p>
      <Link to={`/skills/${s.skill}/versions/${s.version}`} className="mt-3 inline-flex min-h-11 items-center rounded-md bg-iris px-4 text-sm font-medium text-white dark:text-paper sm:min-h-9">{s.first ? "Read it" : "See changes"}</Link>
    </div>);
}

/** Everything that waits, in the order it is shown: rules, moves, other memories, skills. */
export function questions(w: WaitingList | null, act: Act, tight = false): { id: string; key: string; card: ReactNode }[] {
  if (!w) return [];
  const one = (p: ReviewItem) => ({ id: p.id, key: p.id + p.seen, card: <Suggestion key={p.id + p.seen} p={p} act={act} tight={tight} /> });
  return [...w.proposed.filter((p) => p.kind === "rule").map(one), ...w.moves.map((m) => ({ id: m.id, key: m.id + m.seen, card: <MoveQuestion key={m.id + m.seen} m={m} act={act} /> })),
    ...w.proposed.filter((p) => p.kind !== "rule").map(one), ...(w.skills ?? []).map((s) => ({ id: s.skill, key: `${s.skill}-${s.version}`, card: <SkillQuestion key={`${s.skill}-${s.version}`} s={s} /> }))];
}
