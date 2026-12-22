import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { api, type ApiError, type Moved, type MoveLook, type MoveSpace, type People } from "../api";
import { announceChange, useMessages, type Message } from "./Messages";
import { Button, list, LoadError, Notice, plural, Sheet, spaceName } from "./ui";

/** "Rob Diaz", "Rob Diaz and Mia Park", "Rob Diaz, Mia Park and 3 others". */
const who = (p: People) => list(p.count > p.names.length ? [...p.names.slice(0, 2), plural(p.count - Math.min(2, p.names.length), "other")] : p.names);
/** "4 memories", "Apollo", "4 memories and Apollo". */
const things = (memories: number, names: string[]) =>
  list([...(memories || !names.length ? [plural(memories, "memory", "memories")] : []), ...(names.length > 2 ? [`${names.length} people or projects`] : names)]);

/** What else others would read about a person or project that moves: its description and other names. */
const says = (x?: MoveLook["subjects"][number]) => (!x ? "" : [x.description ? x.description.replace(/[.\s]*$/, ".") : "", x.aliases.length ? `Also called ${list(x.aliases)}.` : ""].filter(Boolean).join(" "));

/** Who sees a space, in one or two short sentences, before anything moves there. */
function audience(s: MoveSpace, them: string): string {
  if (s.path.startsWith("~")) return "Nobody else sees it.";
  const invited = s.invited ? `${plural(s.invited, "invited person", "invited people")} will ${s.sees.count ? "too, " : `see ${them} `}once they join.` : "";
  return [s.sees.count ? `${who(s.sees)} will see ${them}.` : "Nobody else is in it yet.", invited].filter(Boolean).join(" ");
}

/** Everything else that is true about this choice; nothing that isn't. */
function effects(s: MoveSpace, total: number): string[] {
  const one = total === 1, some = (n: number) => (one ? "This is a rule" : n === total ? "These are rules" : n === 1 ? "1 of these is a rule" : `${n} of these are rules`);
  const it = one ? "it" : "them", { in_force, wait, owners, yours } = s.rules, out: string[] = [];
  if (in_force) out.push(`${some(in_force)}. You own ${s.path}, so ${s.sees.count || s.invited ? "everyone's AI tools" : "AI tools working in it"} will follow ${in_force === 1 ? "it" : "them"}.`);
  if (wait) out.push(yours ? `${some(wait)} you haven't confirmed yet. ${wait === 1 ? "It keeps" : "They keep"} waiting for you.`
    : `${some(wait)}. ${wait === 1 ? "It goes" : "They go"} to ${owners.length ? list(owners, "or") : "an owner"} to accept first.`);
  if (s.fewer.count) out.push(`${who(s.fewer)} will stop seeing ${it}.`);
  if (s.tools_lose.length) out.push(`${list(s.tools_lose)} will stop seeing ${it}${s.path.startsWith("~") ? "" : ` until you let ${s.tools_lose.length === 1 ? "it" : "them"} use ${s.path}`}.`);
  if (s.one_way) out.push(`You can't take ${one ? "it" : s.one_way === s.moves ? "them" : `${s.one_way} of them`} back out yourself: only an owner of ${s.path} can.`);
  return out;
}

const box = "mt-1 h-5 w-5 shrink-0 accent-[var(--color-iris)]";

/**
 * Moving things to another space, in one go: where to, who will see them there, and what else changes, then the move.
 * Used from the edit panel, the select bar and a space's page (`to`: that space, nothing to choose). The move is confirmed
 * by this click because the sheet named who will see it; if that changed meanwhile, it shows the new facts and asks again.
 */
export function MoveSheet({ ids, to, onClose, onMoved }: { ids: string[] | null; to?: string; onClose: () => void; onMoved?: () => void }) {
  const { say } = useMessages();
  const [look, setLook] = useState<MoveLook | null>(null);
  const [offers, setOffers] = useState<MoveLook["offers"]>([]);
  const [ticked, setTicked] = useState<boolean[]>([]);
  const [chosen, setChosen] = useState("");
  const [error, setError] = useState("");
  const [failed, setFailed] = useState("");
  const [busy, setBusy] = useState(false);
  const latest = useRef(0);

  const read = async (which: string[], offer: boolean) => {
    const n = ++latest.current;
    setFailed("");
    try {
      const l = await api.lookAtMove(which, offer);
      if (n !== latest.current) return;
      setLook(l);
      if (offer) { setOffers(l.offers); setTicked(l.offers.map((o) => o.ticked)); }
      // One place it can go: chosen already. The button still names it.
      const can = l.spaces.filter((s) => s.moves);
      setChosen((cur) => to ?? (can.some((s) => s.path === cur) ? cur : can.length === 1 ? can[0].path : ""));
    } catch (e) { if (n === latest.current) setFailed((e as Error).message); }
  };
  const key = ids?.join(",");
  useEffect(() => { latest.current++; if (!ids) return; setLook(null); setOffers([]); setChosen(""); setError(""); setBusy(false); void read(ids, true); }, [key]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!ids) return null;
  const picked = (t: boolean[]) => [...new Set([...ids, ...offers.filter((_, i) => t[i]).flatMap((o) => o.ids)])];
  const tick = (i: number) => { const t = ticked.map((v, j) => (j === i ? !v : v)); setTicked(t); setError(""); void read(picked(t), false); };

  const total = look ? look.memories + look.others : 0;
  // What they picked, without the subjects ticked below it: those have their own line.
  const offered = new Set(offers.filter((o) => o.what === "subject").flatMap((o) => o.ids)), own = look?.subjects.filter((x) => !offered.has(x.id)) ?? [];
  const what = !look ? "" : look.memories === 1 && !own.length ? "this memory" : things(look.memories, own.map((x) => x.label));
  const spaces = look ? look.spaces.filter((s) => (to ? s.path === to : s.here < total)) : [];
  const dest = spaces.find((s) => s.path === chosen);

  const move = async () => {
    if (!look || busy) return;
    if (!dest) { setError("Choose where to first."); document.querySelector<HTMLInputElement>("input[name=move-to]:not(:disabled)")?.focus(); return; }
    setBusy(true); setError("");
    try {
      const r = await api.move({ ids: look.ids, move_to: dest.path, seen: dest.seen });
      onClose(); say(result(r, dest, say)); announceChange(); onMoved?.();
    } catch (e) {
      setError((e as Error).message);
      if ((e as ApiError).status === 409) await read(look.ids, false);
    } finally { setBusy(false); }
  };

  return (
    <Sheet open onOpenChange={(v) => { if (!v) onClose(); }} title={look ? `Move ${what}` : "Move"} description={!look ? undefined : look.from.every((p) => p === "~") ? `Only you can see ${what === "this memory" ? "it" : "them"} now.` : `Now in ${list(look.from.map(spaceName))}.`}
      footer={look && (dest || !to) && spaces.some((s) => s.moves) ? <>
        {error ? <div className="mb-3"><Notice tone="error">{error}</Notice></div> : null}
        <Button variant="primary" className="w-full" aria-busy={busy} onClick={() => void move()}>{busy ? "Moving…"
          : dest ? `Move ${dest.moves < total ? `${dest.moves} of ${total}` : what} to ${spaceName(dest.path)}` : "Move"}</Button></> : undefined}>
      {failed ? <LoadError message={failed} retry={() => void read(look?.ids ?? ids, !look)} /> : null}
      {!look && !failed ? <div aria-busy aria-label="Looking at your spaces" className="space-y-3">{[1, 2].map((i) => <div key={i} className="h-16 rounded-md bg-paper" />)}</div> : null}
      {look ? <div className="space-y-6">
        {offers.length ? (
          <fieldset><legend className="sr-only">What belongs with it</legend>
            <ul className="space-y-1">{offers.map((o, i) => (
              <li key={`${o.what}${o.ids[0]}`}>
                <label className="flex min-h-11 cursor-pointer items-start gap-3 py-2">
                  <input type="checkbox" checked={ticked[i] ?? false} onChange={() => tick(i)} className={box} />
                  <span className="text-[15px]">{o.what === "subject" ? <>Move <span className="font-medium">{o.label}</span> too</> : <>Move {plural(o.ids.length, "memory", "memories")} about <span className="font-medium">{o.label}</span> too</>}
                    <span className="block text-[13px] text-graphite">{o.what === "subject" ? ticked[i] ? says(look.subjects.find((x) => x.id === o.ids[0])) || `${ids.length === 1 ? "It is" : "Some are"} about ${o.label}.` : "Without it, others don't see who or what is meant." : ""}</span></span>
                </label>
                {o.texts.length ? <details className="pl-8 text-[13px]"><summary className="inline-flex min-h-11 cursor-pointer items-center text-iris lg:min-h-8">Read them</summary>
                  <ul className="space-y-1 border-l-2 border-rule pl-3 font-serif text-[15px]">{o.texts.map((t, j) => <li key={j}>{t}</li>)}{o.ids.length > o.texts.length ? <li className="font-sans text-[13px] text-graphite">and {o.ids.length - o.texts.length} more</li> : null}</ul></details> : null}
              </li>))}</ul>
          </fieldset>) : null}

        {own.some(says) ? <ul className="space-y-1 text-sm">{own.filter(says).map((x) => <li key={x.id}><span className="font-medium">{x.label}</span>: {says(x)}</li>)}</ul> : null}

        {look.notes.length ? <details className="text-sm"><summary className="flex min-h-11 cursor-pointer items-center justify-between gap-3 lg:min-h-8"><span>{look.memories === 1 || look.notes.length === look.memories ? `The longer note${look.notes.length === 1 ? "" : "s"} saved with ${look.notes.length === 1 ? "it moves" : "them move"} too` : `${plural(look.notes.length, "longer note")} saved with them ${look.notes.length === 1 ? "moves" : "move"} too`}.</span> <span className="shrink-0 text-iris">Read {look.notes.length === 1 ? "it" : "them"}</span></summary>
          <ul className="space-y-3 border-l-2 border-rule pl-3 font-serif text-[15px]">{look.notes.map((x, i) => <li key={i} className="whitespace-pre-wrap break-words">{look.memories > 1 ? <span className="block font-sans text-[13px] text-graphite">{x.text}</span> : null}{x.detail}</li>)}</ul></details> : null}

        {spaces.length ? (
          <fieldset>
            <legend className={to ? "sr-only" : "text-sm font-medium"}>Where to?</legend>
            <ul className="mt-2 divide-y divide-rule overflow-hidden rounded-md border border-rule">{spaces.map((s, i) => {
              const on = s.path === chosen, off = !s.moves, facts = on ? effects(s, s.moves) : [];
              return (
                <li key={s.path} className={on && !to ? "bg-iris-soft" : ""}>
                  <label className={`flex min-h-14 items-start gap-3 px-4 py-3 ${off ? "text-graphite" : to ? "" : "cursor-pointer"}`}>
                    {to ? null : <input type="radio" name="move-to" value={s.path} checked={on} disabled={off} onChange={() => { setChosen(s.path); setError(""); }} aria-labelledby={`mv-${i}`} aria-describedby={`mv-${i}-d`} className={box} />}
                    <span className="min-w-0 flex-1">
                      <span id={`mv-${i}`} className="block break-words text-[15px] font-medium">{spaceName(s.path)}</span>
                      <span id={`mv-${i}-d`} className="mt-0.5 block space-y-2 text-sm" data-move-facts={s.path}>
                        <span className={`block ${on ? "" : "text-graphite"}`}>{off ? s.stays[0]?.why : audience(s, s.moves === 1 ? "it" : "them")}</span>
                        {facts.map((x) => <span key={x} className="block">{x}</span>)}
                        {on && s.stays.length ? <span className="block">{plural(total - s.moves - s.here, "memory stays", "memories stay")} where {total - s.moves - s.here === 1 ? "it is" : "they are"}. {[...new Set(s.stays.map((x) => x.why))].slice(0, 3).join(" ")}</span> : null}
                      </span>
                    </span>
                  </label>
                </li>);
            })}</ul>
          </fieldset>) : null}
        {to ? null : <p className="text-sm text-graphite">{spaces.some((s) => !s.path.startsWith("~")) || look.from.some((p) => !p.startsWith("~")) ? "Not in the list?" : "You don't share a space with anyone yet."}{" "}
          <Link to="/spaces#new" className="inline-flex min-h-11 items-center text-iris underline underline-offset-2 lg:min-h-0">Make a new shared space</Link></p>}
      </div> : null}
    </Sheet>
  );
}

/** What happened, with the way back. */
function result(r: Moved, s: MoveSpace, say: (m: Message) => void): Message {
  const one = r.moved === 1, all = things(r.memories, r.names), place = spaceName(r.to);
  const waits = r.wait ? (r.yours ? `${one ? "It" : r.wait === 1 ? "1 rule" : `${r.wait} rules`} still ${r.wait === 1 ? "waits" : "wait"} for you in Review.`
    : `${one ? "It is a rule, so it waits" : r.wait === 1 ? "1 is a rule and waits" : `${r.wait} are rules and wait`} for ${r.owners.length ? list(r.owners, "or") : "an owner"} to accept ${r.wait === 1 ? "it" : "them"}.`) : "";
  const text = [`${all.charAt(0).toUpperCase()}${all.slice(1)} ${one ? "is" : "are"} now in ${place}.`, waits,
    r.stays.length ? `${plural(r.stays.length, "memory", "memories")} stayed where ${r.stays.length === 1 ? "it was" : "they were"}.` : "",
    s.tools_lose.length && !r.to.startsWith("~") ? `${list(s.tools_lose)} can't see ${r.to} yet.` : ""].filter(Boolean).join(" ");
  const read = s.more.count > 0;
  return { text, keep: true, link: { to: `/context?space=${encodeURIComponent(r.to)}`, label: "See them" },
    ...(r.undo.length ? { action: { label: "Undo", run: async () => {
      let back = 0;
      try {
        for (const u of r.undo) back += (await api.move(u)).moved;
        say({ keep: true, text: `${r.undo.every((u) => u.move_to === "~") ? `Taken back. Only you can see ${one ? "it" : "them"} now.` : `Back in ${list(r.undo.map((u) => spaceName(u.move_to)))}.`}${read ? ` Someone may already have read ${one ? "it" : "them"}.` : ""}${back < r.moved ? ` ${plural(r.moved - back, "memory", "memories")} stayed in ${place}.` : ""}` });
      } catch (e) {
        const { status, message } = e as ApiError;
        say({ tone: "error", text: `${back ? `${back} of ${r.moved} are back. ` : ""}${status === 409 && !message.startsWith("Nothing") ? `Not taken back: something changed since you moved ${one ? "it" : "them"}. You can still move ${one ? "it" : "them"} from ${place} yourself.` : message}`,
              link: { to: `/context?space=${encodeURIComponent(r.to)}`, label: "See them" } });
      } finally { announceChange(); }
    } } } : {}) };
}
