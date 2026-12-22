import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { api, type ApiError, type Moved, type MoveLook, type MoveSpace, type MoveThing, type MoveUndo, type NotMoved, type People, type Stay } from "../api";
import { announceChange, useMessages, type Message } from "./Messages";
import { type Named, type NameError, nameError, shortOf, nameRefused, SpaceName } from "./SpaceName";
import { follow } from "./Waiting";
import { Button, list, LoadError, Notice, plural, Sheet, spaceName } from "./ui";

/** "Rob Diaz", "Rob Diaz and Mia Park", "Rob Diaz, Mia Park and 3 others". */
const who = (p: People) => list(p.count > 3 ? [...p.names.slice(0, 2), plural(p.count - 2, "other")] : p.names);
/** The same, and the others open into their names: nobody can agree to people they can't look up. */
function Who({ p }: { p: People }) {
  const [all, setAll] = useState(false);
  if (p.count <= 3) return <>{list(p.names)}</>;
  if (all) return <>{list(p.count > p.names.length ? [...p.names, plural(p.count - p.names.length, "other")] : p.names)}</>;
  return <>{p.names.slice(0, 2).join(", ")} and <button type="button" onClick={() => setAll(true)} aria-label={`${plural(p.count - 2, "other")}: show their names`}
    className="relative font-medium text-iris underline underline-offset-2 after:absolute after:-inset-x-2 after:-inset-y-3">{plural(p.count - 2, "other")}</button></>;
}
/** "4 memories", "Apollo", "4 memories and Apollo". */
const things = (memories: number, names: string[]) =>
  list([...(memories || !names.length ? [plural(memories, "memory", "memories")] : []), ...(names.length > 2 ? [`${names.length} people or projects`] : names)]);
/** A space by name in a sentence. */
const place = (s: { path: string; name?: string }) => (s.path === "~" ? "your own space" : s.path.startsWith("~") ? spaceName(s.path) : s.name ?? s.path);
const quote = (t: string) => `"${t.length > 60 ? `${t.slice(0, 57).trimEnd()}…` : t}"`;
/** What stays behind, by name: one or two of them, or a few and how many more. */
const staying = (n: number, stays: Stay[]) => list([...stays.slice(0, 2).map((s) => quote(s.text)), ...(n > 2 ? [`${n - 2} more`] : [])]);
const reasons = (stays: Stay[]) => [...new Set(stays.map((s) => s.why))].slice(0, 3).join(" ");

/** What else others would read about a person or project that moves: its description and other names. */
const says = (x?: MoveThing) => (!x ? "" : [x.detail ? x.detail.replace(/[.\s]*$/, ".") : "", x.aliases.length ? `Also called ${list(x.aliases)}.` : ""].filter(Boolean).join(" "));

/** Who is in a space, in a few words, for the list to choose from. */
const inIt = (s: MoveSpace) => (s.path.startsWith("~") ? "" : [s.sees.count ? who(s.sees) : "Nobody else yet", s.invited ? `${s.invited} invited` : ""].filter(Boolean).join(", "));

/** Everything that is true about this choice and nothing that isn't, with who will see them first. `along`: the people and
 *  projects ticked to come too. */
function facts(s: MoveSpace, along: string[]): ReactNode[] {
  const one = s.moves - along.length === 1, it = one ? "it" : "them", out: ReactNode[] = [];
  const invited = (more: string) => (s.invited ? ` ${plural(s.invited, "invited person", "invited people")} will ${more}once they join.` : "");
  if (s.path.startsWith("~")) out.push(`Only you will see ${it}.`);
  else if (!s.sees.count) out.push(`Nobody else is in it yet.${invited(`see ${it} `)}`);
  else if (!s.more.count) out.push(s.fewer.count ? <><Who p={s.sees} /> already {s.sees.count === 1 ? "sees" : "see"} {it}.{invited(`see ${it} `)}</> : `The same people see ${it} as now.${invited(`see ${it} `)}`);
  else out.push(<><Who p={s.more} /> will see {it}.{s.more.count < s.sees.count ? ` The others in ${s.name} see ${it} already.` : ""}{invited("too, ")}</>);

  const { in_force, wait, owners, yours } = s.rules, some = (n: number) => (one ? "This is a rule" : n === s.memories ? "These are rules" : n === 1 ? "1 of these is a rule" : `${n} of these are rules`);
  if (in_force) out.push(`${some(in_force)}. You own ${s.name}, so ${in_force === 1 ? "it counts" : "they count"} at once. ${follow(s.name, in_force)}`);
  if (wait && yours) out.push(`${in_force ? `Another ${wait === 1 ? "rule" : `${wait} rules`}` : one ? "This rule" : plural(wait, "rule")} still ${wait === 1 ? "waits" : "wait"} for you to accept ${wait === 1 ? "it" : "them"}.`);
  if (wait && !yours) out.push(`${some(wait)}. ${wait === 1 ? "It goes" : "They go"} to ${owners.length && owners.length <= 3 ? list(owners, "or") : "an owner"} to accept first. After that, only an owner of ${s.name} can take ${wait === 1 ? "it" : "them"} back. ${wait === 1 ? "If they say no, it is deleted" : "Any they turn down is deleted"}, for you too.`);

  if (s.writers.count) {
    const names = s.fewer.names.filter((n) => !s.writers.names.includes(n)), rest = { count: s.fewer.count - s.writers.count, names };
    out.push(<><Who p={s.writers} />, who wrote {one ? "it" : "some of these"}, will stop seeing {it}{rest.count ? <>, and so will <Who p={rest} /></> : null}.</>);
  } else if (s.fewer.count) out.push(<><Who p={s.fewer} /> will stop seeing {it}.</>);
  if (s.tools_lose.length) out.push(toolsLose(s.tools_lose, s.path, one, s.name));
  if (s.one_way) out.push(`You can't take ${one ? "it" : s.one_way === s.moves ? "them" : `${s.one_way} of them`} back out yourself: only an owner of ${s.name} can.`);
  if (along.length) out.push(`${along.length > 3 ? `${along.length} people or projects` : list(along)} ${along.length === 1 ? "moves" : "move"} too.`);
  if (s.memories_here) out.push(`${s.memories_here} ${s.memories_here === 1 ? "is" : "are"} already there.`);
  if (s.stay) out.push(`${staying(s.stay, s.stays)} ${s.stay === 1 ? "stays" : "stay"} behind. ${reasons(s.stays)}`);
  return out;
}

/** What is different from what the sheet said a moment ago, in one sentence. */
function news(was: MoveSpace, now: MoveSpace | undefined): string {
  const names = (a: People, b: People) => a.names.filter((n) => !b.names.includes(n));
  const joined = now ? names(now.sees, was.sees) : [], left = now ? names(was.sees, now.sees) : [], since = "since you looked, so nothing was moved.";
  return joined.length ? `${list(joined)} joined ${was.name} ${since} Move now?` : now && now.invited > was.invited ? `Someone was invited to ${was.name} ${since} Move now?`
    : left.length ? `${list(left)} left ${was.name} ${since} Move now?` : `What you are moving changed ${since} Read it again before you move it.`;
}

/** Your own AI tools that can't use the space it goes to. */
export const toolsLose = (tools: string[], to: string, one: boolean, name = spaceName(to)) =>
  `${list(tools)} will stop seeing ${one ? "it" : "them"}${to.startsWith("~") ? "" : ` until you let ${tools.length === 1 ? "it" : "them"} use ${name}`}.`;

const box = "mt-1 h-5 w-5 shrink-0 accent-[var(--color-iris)]";
const NEW = "+";         // no space can be called that

/**
 * Moving things to another space, in one go: where to, who will see them there, and what else changes, then the move.
 * Used from the edit panel, the select bar and a space's page (`to`: that space, nothing to choose). What is true about the
 * chosen space stands right above the button, because the click is the confirmation: it counts only for what was in view.
 * If that changed meanwhile, the sheet says what, and asks again.
 */
export function MoveSheet({ ids, to, onClose, onMoved }: { ids: string[] | null; to?: string; onClose: () => void; onMoved?: () => void }) {
  const { say } = useMessages();
  const [look, setLook] = useState<MoveLook | null>(null);
  const [offers, setOffers] = useState<MoveLook["offers"]>([]);
  const [ticked, setTicked] = useState<boolean[]>([]);
  const [chosen, setChosen] = useState("");
  const [name, setName] = useState<Named>({ name: "", slug: null });
  const [badName, setBadName] = useState<NameError | null>(null);
  const [reading, setReading] = useState(false);
  const [error, setError] = useState("");
  const [failed, setFailed] = useState("");
  const [busy, setBusy] = useState(false);
  const latest = useRef(0);

  const read = async (which: string[], offer: boolean, pick?: string) => {
    const n = ++latest.current;
    setFailed("");
    try {
      const l = await api.lookAtMove(which, offer);
      if (n !== latest.current) return;
      setLook(l);
      if (offer) { setOffers(l.offers); setTicked(l.offers.map((o) => o.ticked)); }
      // One place it can go: chosen already. The button still names it.
      const can = l.spaces.filter((s) => s.moves).map((s) => s.path), only = can.length === 1 ? can[0] : l.spaces.every((s) => s.here === l.ids.length) ? NEW : "";
      setChosen((cur) => to ?? [pick, cur].find((p) => p && (p === NEW || can.includes(p))) ?? only);
      return l;
    } catch (e) { if (n === latest.current) setFailed((e as Error).message); }
  };
  const key = ids?.join(",");
  useEffect(() => { latest.current++; if (!ids) return; setLook(null); setOffers([]); setChosen(""); setName({ name: "", slug: null }); setBadName(null); setReading(false); setError(""); setBusy(false); void read(ids, true); }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  // Asked to read it again: the words are in view, not somewhere above the button.
  useEffect(() => { if (reading && error.includes("Read it again")) document.getElementById("mv-read")?.scrollIntoView({ block: "start" }); }, [reading, error]);

  if (!ids) return null;
  const picked = (t: boolean[]) => [...new Set([...ids, ...offers.filter((_, i) => t[i]).flatMap((o) => o.ids)])];
  const tick = (i: number) => { const t = ticked.map((v, j) => (j === i ? !v : v)); setTicked(t); setError(""); void read(picked(t), false); };

  const total = look?.ids.length ?? 0, thing = (id: string) => look?.items.find((x) => x.id === id);
  // What they picked, without the subjects ticked below it: those have their own line.
  const offered = new Set(offers.filter((o) => o.what === "subject").flatMap((o) => o.ids)), subjects = look?.items.filter((x) => x.what === "subject") ?? [];
  const own = subjects.filter((x) => !offered.has(x.id)), what = !look ? "" : look.memories === 1 && !own.length ? "this memory" : things(look.memories, own.map((x) => x.text));
  const spaces = look ? look.spaces.filter((s) => (to ? s.path === to : s.here < total)) : [];
  const dest = spaces.find((s) => s.path === chosen && s.moves), nowhere = spaces.length > 0 && spaces.every((s) => !s.moves);
  const going = dest?.subjects.map((id) => thing(id)!).filter(Boolean) ?? [], ownGoing = going.filter((x) => !offered.has(x.id)).map((x) => x.text);
  const moving = !dest ? "" : dest.moves === total ? what : things(dest.memories, ownGoing);
  // Longer notes, a project's details, where something came from: what the lists of the app don't show.
  const more = look?.items.some((x) => x.saved.length || (x.what === "memory" && x.detail)) ?? false;

  const move = async () => {
    if (!look || busy) return;
    if (chosen === NEW) {
      const wrong = nameError(name);
      setBadName(wrong); setError("");
      if (wrong) return;
      setBusy(true);
      try { const r = await api.post<{ path: string }>("/spaces", { name: name.name, slug: shortOf(name) }); announceChange(); await read(look.ids, false, r.path); document.querySelector<HTMLInputElement>("input[name=move-to]:checked")?.focus(); }
      catch (e) {
        const no = nameRefused((e as ApiError).data, name);
        if (no) { setName(no.name); setBadName(no.error); } else setError((e as Error).message);
      } finally { setBusy(false); }
      return;
    }
    if (!dest) { setError("Choose where to first."); document.querySelector<HTMLInputElement>("input[name=move-to]:not(:disabled)")?.focus(); return; }
    setBusy(true); setError("");
    try {
      const r = await api.move({ ids: look.ids, move_to: dest.path, seen: dest.seen });
      onClose(); say(result(r, dest, say)); announceChange(); onMoved?.();
    } catch (e) {
      const { status, message, data } = e as ApiError, reason = status === 409 ? (data as NotMoved).reason : undefined;
      if (reason === "already") { onClose(); say({ text: dest.path.startsWith("~") ? "Moved. Only you can see it now." : `Moved to ${dest.name}.`, keep: true }); announceChange(); onMoved?.(); return; }
      if (!reason) { setError(message); return; }
      const now = await read(look.ids, false, dest.path), said = reason === "changed" ? news(dest, now?.spaces.find((s) => s.path === dest.path)) : message;
      setError(said);
      if (said.includes("Read it again")) setReading(true);
    } finally { setBusy(false); }
  };

  const from = (look?.from ?? []).map((f) => ({ ...f, name: look!.spaces.find((s) => s.path === f.path)?.name })), itNow = what === "this memory" ? "it" : "them";
  const now = from.every((f) => f.path === "~") ? `Only you can see ${itNow} now.` : from.length > 1 ? `Now in ${list(from.map(place))}.`
    : `Now in ${from[0].path === "~" ? spaceName("~") : place(from[0])}${from[0].path.startsWith("~") ? "" : from[0].others ? `, where ${plural(from[0].others, "other")} ${from[0].others === 1 ? "sees" : "see"} ${itNow}` : ", where nobody else is yet"}.`;
  const said = dest ? facts(dest, going.filter((x) => offered.has(x.id)).map((x) => x.text)) : [];
  return (
    // While it moves, closing would look like cancelling: the sheet stays until there is an answer.
    <Sheet open onOpenChange={(v) => { if (!v && !busy) onClose(); }} title={look ? `Move ${what}` : "Move"} description={look && total ? now : undefined}
      footer={look && !nowhere && (dest || !to) ? <>
        <div aria-live="polite">{dest ? <div key={dest.path} data-move-facts={dest.path} className="mb-3 space-y-1.5 text-sm">{said.map((x, i) => <p key={i} className={i ? "" : "font-medium"}>{x}</p>)}</div>
          : chosen === NEW ? <p className="mb-3 text-sm">You'll own it, and nobody else sees it until you invite them.</p> : null}</div>
        {error ? <div className="mb-3"><Notice tone="error">{error}</Notice></div> : null}
        <Button variant="primary" className="w-full" aria-busy={busy} onClick={() => void move()}>{busy ? (chosen === NEW ? "Creating…" : "Moving…")
          : dest ? `Move ${moving} to ${place(dest)}` : chosen === NEW ? `Create ${name.name.trim() || "the space"}` : "Move"}</Button></> : undefined}>
      {failed ? <LoadError message={failed} retry={() => void read(look?.ids ?? ids, !look)} /> : null}
      {!look && !failed ? <div aria-busy aria-label="Looking at your spaces" className="space-y-3">{[1, 2].map((i) => <div key={i} className="h-16 rounded-md bg-paper" />)}</div> : null}
      {look ? <div className="space-y-5">
        {nowhere ? <Notice>{spaces.every((s) => s.here === total) ? `Already in ${spaces[0].name}.` : `You can't move ${itNow}. ${reasons(spaces.flatMap((s) => s.stays))}`}</Notice>
        : to ? null : (
          <fieldset>
            <legend className="text-sm font-medium">Where to?</legend>
            <ul className="mt-2 divide-y divide-rule overflow-hidden rounded-md border border-rule">{[...spaces.map((s) => ({ path: s.path, label: s.path.startsWith("~") ? spaceName(s.path) : s.name, note: s.moves ? inIt(s) : s.stays[0]?.why ?? "", off: !s.moves })),
              { path: NEW, label: "New shared space", note: "For a family, a team or a club", off: false }].map((s, i) => {
              const on = s.path === chosen;
              return (
                <li key={s.path} className={on ? "bg-iris-soft" : ""}>
                  <label className={`flex min-h-12 items-start gap-3 px-4 py-2.5 ${s.off ? "text-graphite" : "cursor-pointer"}`}>
                    <input type="radio" name="move-to" value={s.path} checked={on} disabled={s.off} onChange={() => { if (!busy) { setChosen(s.path); setError(""); } }} aria-labelledby={`mv-${i}`} aria-describedby={s.note ? `mv-${i}-d` : undefined} className={box} />
                    <span className="min-w-0 flex-1">
                      <span id={`mv-${i}`} className="block break-words py-0.5 text-[15px] font-medium">{s.label}</span>
                      {s.note ? <span id={`mv-${i}-d`} className="block text-[13px] text-graphite">{s.note}</span> : null}
                    </span>
                  </label>
                  {on && s.path === NEW ? <div className="px-4 pb-3 pl-12">
                    <SpaceName id="mv-new" value={name} onChange={(v) => { setName(v); setBadName(null); setError(""); }} error={badName} onEnter={() => void move()} /></div> : null}
                </li>);
            })}</ul>
          </fieldset>)}

        {offers.length && !nowhere ? (
          <fieldset><legend className="text-sm font-medium">What belongs with {itNow}</legend>
            <ul className="mt-1">{offers.map((o, i) => (
              <li key={`${o.what}${o.ids[0]}`}>
                <label className="flex min-h-11 cursor-pointer items-start gap-3 py-2">
                  <input type="checkbox" checked={ticked[i] ?? false} disabled={busy} onChange={() => tick(i)} className={box} />
                  <span className="text-[15px]">{o.what === "subject" ? <>Move <span className="font-medium">{o.label}</span> too</> : <>Move {plural(o.ids.length, "memory", "memories")} about <span className="font-medium">{o.label}</span> too</>}
                    <span className="block text-[13px] text-graphite">{o.what === "subject" ? ticked[i] ? says(thing(o.ids[0])) || `${ids.length === 1 ? "It is" : "Some are"} about ${o.label}.` : "Without it, others don't see who or what is meant." : ""}</span></span>
                </label>
                {o.texts.length ? <details className="pl-8 text-[13px]"><summary className="inline-flex min-h-11 cursor-pointer items-center text-iris lg:min-h-8">Read them</summary>
                  <ul className="space-y-1 border-l-2 border-rule pl-3 font-serif text-[15px]">{o.texts.map((t, j) => <li key={j}>{t}</li>)}{o.ids.length > o.texts.length ? <li className="font-sans text-[13px] text-graphite">and {o.ids.length - o.texts.length} more</li> : null}</ul></details> : null}
              </li>))}</ul>
          </fieldset>) : null}

        {own.some(says) ? <ul className="space-y-1 text-sm">{own.filter(says).map((x) => <li key={x.id}><span className="font-medium">{x.text}</span>: {says(x)}</li>)}</ul> : null}

        {total > 1 || more ? <details id="mv-read" open={reading} onToggle={(e) => setReading(e.currentTarget.open)} className="text-sm">
          <summary className="flex min-h-11 cursor-pointer items-center text-iris underline-offset-2 hover:underline lg:min-h-8">Read {look.memories === 1 && total === 1 ? "all of it" : "everything that moves"}</summary>
          {more ? <p className="mb-2 text-graphite">Longer notes, details or sources saved with {itNow} move too.</p> : null}
          <ul className="space-y-3 border-l-2 border-rule pl-3">{look.items.map((x) => <li key={x.id} className="break-words">
            <p className="font-serif text-[15px]">{x.text}</p>
            {x.what === "memory" ? x.detail ? <p className="mt-1 whitespace-pre-wrap text-[13px]">{x.detail}</p> : null : says(x) ? <p className="mt-1 text-[13px]">{says(x)}</p> : null}
            {x.saved.map((s, i) => <p key={i} className="mt-1 text-[13px]"><span className="text-graphite">{s.name}:</span> {s.value}</p>)}</li>)}</ul>
        </details> : null}
        {/* The footer isn't there to say it. */}
        {nowhere && error ? <Notice tone="error">{error}</Notice> : null}
      </div> : null}
    </Sheet>
  );
}

/** What happened, with the way back. */
export function result(r: Moved, s: Pick<MoveSpace, "path" | "name" | "tools_lose" | "more">, say: (m: Message) => void): Message {
  const one = r.moved === 1, all = things(r.memories, r.names), own = r.to.startsWith("~");
  const waits = r.wait ? (r.yours ? `${one ? "It" : r.wait === 1 ? "1 rule" : `${r.wait} rules`} still ${r.wait === 1 ? "waits" : "wait"} until you accept ${r.wait === 1 ? "it" : "them"}.`
    : `${one ? "It is a rule, so it waits" : r.wait === 1 ? "1 is a rule and waits" : `${r.wait} are rules and wait`} for ${r.owners.length && r.owners.length <= 3 ? list(r.owners, "or") : "an owner"} to accept ${r.wait === 1 ? "it" : "them"}.`) : "";
  const text = [own ? `Moved. Only you can see ${one ? "it" : "them"} now.` : `${all.charAt(0).toUpperCase()}${all.slice(1)} ${one ? "is" : "are"} now in ${s.name}.`, waits,
    r.stay ? `${staying(r.stay, r.stays)} stayed behind.` : "",
  ].filter(Boolean).join(" ");
  // The one thing left to do, on the space's page: it offers each tool with one tap. There already, it is in view.
  const lose = own || document.querySelector("#let-tools [data-give]") ? [] : s.tools_lose;
  return { text: lose.length ? <>{text} {list(lose)} can't see {s.name} yet. <Link to={`/spaces/${r.to}#let-tools`} className="relative font-semibold underline underline-offset-4 after:absolute after:-inset-x-1 after:-inset-y-3">Let {lose.length === 1 ? "it" : "them"} use {s.name}</Link></> : text, keep: true, short: own ? "Moved. Only you can see it now.".replace("it", one ? "it" : "them") : `${one ? "Moved" : `${r.moved} moved`} to ${s.name}.`, link: seeThem(r),
    ...(r.undo.length ? { action: { label: "Undo", run: takeBack(r, place(s), s.more.count > 0, say, r.undo, 0) } } : {}) };
}
const seeThem = (r: Moved) => ({ to: `/context?space=${encodeURIComponent(r.to)}`, label: r.moved === 1 ? "See it" : "See them" });

/** Undo: moves them back, space by space. When the connection drops halfway, Try again goes on with what is `left`. */
const takeBack = (r: Moved, place: string, read: boolean, say: (m: Message) => void, left: MoveUndo[], done: number) => async () => {
  const one = r.moved === 1, it = one ? "it" : "them";
  let back = done;
  for (; left.length; left = left.slice(1)) {
    try { back += (await api.move(left[0])).moved; }
    catch (e) {
      const { status, message, data } = e as ApiError, { reason, by } = (status === 409 ? data : {}) as Partial<NotMoved>;
      if (reason === "already") { back += left[0].ids.length; continue; }      // the answer to an earlier try got lost
      const some = back ? `${back} of ${r.moved} are back. ` : "";
      if (!status || status >= 500) {
        say({ tone: "error", text: `${some}We couldn't reach Context Federation, so ${one ? "it is" : back ? "the rest are" : "they are"} probably still in ${place}. Check your connection.`, action: { label: "Try again", run: takeBack(r, place, read, say, left, back) } });
        return;                                          // nothing to read again either: the lists behind stay as they are
      }
      say({ tone: "error", focus: true, link: reason === "gone" ? undefined : seeThem(r), text: some + (reason === "gone" ? `Not taken back: ${one ? "it is" : "they are"} gone. ${r.wait ? `An owner of ${place} didn't accept ${it}, or somebody` : "Somebody"} deleted ${it}.`
        : reason === "accepted" ? `Not taken back: ${list(by ?? [])} accepted ${one ? "this rule" : "these rules"}, so only an owner of ${place} can move ${it} out.`
        : reason === "changed" ? `Not taken back: something changed since you moved ${it}. You can still move ${it} from ${place} yourself.` : message) });
      announceChange();
      return;
    }
  }
  say({ keep: true, focus: true, text: `${r.undo.every((u) => u.move_to === "~") ? `Taken back. Only you can see ${it} now.` : `Back in ${list(r.undo.map((u) => spaceName(u.move_to)))}.`}${read ? ` Someone may already have read ${it}.` : ""}${back < r.moved ? ` ${plural(r.moved - back, "memory", "memories")} stayed in ${place}.` : ""}` });
  announceChange();
};
