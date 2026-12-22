// Nothing is lost: the way back after ending or changing a memory, and the panel of one that no longer counts.
import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { api, type ApiError, type Back, type Brought, kindName, type MemoryHistory, type Same, type Undo } from "../api";
import { announceChange, type Message, useMessages } from "./Messages";
import { Button, day, list, LoadError, Sheet, spaceName, Still, TextButton } from "./ui";

/** What happened, as a message with Undo when there is a way back. */
export function useUndoable() {
  const { say } = useMessages();
  return useCallback((m: Message, undo?: Undo): Message => {
    const run = async () => {
      try { await api.undo(undo!); say({ text: "Undone.", focus: true }); announceChange(); }
      catch (e) {
        const { status, message } = e as ApiError;
        // Changed meanwhile, or undone already by the same tap: nothing went wrong. Anything else can be tried again.
        if (status === 404 || status === 409) { say({ text: message, focus: true }); announceChange(); } else say({ text: message, tone: "error", action: { label: "Try again", run } });
      }
    };
    return undo ? { ...m, action: { label: "Undo", run } } : m;
  }, [say]);
}
/** The same, said at once. */
export function useUndo() {
  const { say } = useMessages(), undoable = useUndoable();
  return useCallback((m: Message, undo?: Undo) => say(undoable(m, undo)), [say, undoable]);
}

const oneOf = (names: string[], space: string) => (names.length && names.length < 4 ? list(names, "or") : `An owner of ${spaceName(space)}`);
/** What just happened, for the message. `version`: the page showed what made way for it. */
export function broughtBack(r: Brought, version = true): string {
  if (r.withdraws) return "Your suggestion is taken back. The rule stays as it was.";
  if (r.waits) return r.yours ? "It's back, and waits for your answer under Needs you." : `Suggested. It counts once ${oneOf(r.owners, r.to).replace(/^An /, "an ")} accepts it.`;
  if (!r.ends.length) return "It's back. Your AI tools use it again.";
  return version ? "Your AI tools use that version now." : `It's back. ${r.ends.map((e) => `"${e.text.length > 70 ? `${e.text.slice(0, 70).trimEnd()}…` : e.text}" has ended.`).join(" ")}`;
}

/** Brings one back, one tap at a time. What went wrong is for the caller to say, where the button is. */
export function useBringBack() {
  const running = useRef(false), [busy, setBusy] = useState("");
  const bring = useCallback(async (id: string, seen: string): Promise<{ done: Brought } | { failed: ApiError } | null> => {
    if (running.current) return null;
    running.current = true; setBusy(id);
    try { const done = await api.reopen(id, seen); announceChange(); return { done }; }
    catch (e) { const failed = e as ApiError; if (failed.status === 409 || failed.status === 404) announceChange(); return { failed }; }
    finally { running.current = false; setBusy(""); }
  }, []);
  return { bring, busy };
}

/** What else happens, said before the click. `known`: the one it replaces, when the page shows that already. */
export function Means({ back: b, known }: { back: Back; known?: string }) {
  const ends = b.ends.filter((e) => e.id !== known), who = oneOf(b.owners, b.to), for_ = b.applies?.map((x) => (x === "(hidden entity)" ? "something you can't see" : x));
  const lines = [
    ...(ends.length ? [<>This takes the place of:{ends.map((e) => <span key={e.id} className="mt-0.5 block font-serif text-[17px] leading-snug text-ink [overflow-wrap:anywhere]">{e.text}</span>)}</>] : []),
    ...(for_ ? [for_.length ? `It is only for ${list(for_)}.` : `It is for everything${b.to.startsWith("~") ? "" : ` in ${spaceName(b.to)}`}, not only for what it is for now.`] : []),
    ...(b.more.count ? [`${b.more.count > 3 ? `${b.more.count} people` : list(b.more.names)} in ${spaceName(b.to)} will see these words. They can't now.`] : []),
    ...(!b.waits ? [] : b.yours ? ["It counts once you accept it, under Needs you."] : [`${who} has to accept this first. Until then ${known ? "the rule stays as it is" : "no AI tool uses it"}.`])];
  return lines.length ? <div className="space-y-1.5 text-sm text-graphite">{lines.map((l, i) => <p key={i}>{l}</p>)}</div> : null;
}

/** The same words are there already, or wait: said instead of a button that could do nothing new. */
export function Already({ same, why, you = false }: { same?: Same; why?: string; you?: boolean }) {
  return <>{same && (you || same.owners.length) ? `${same.by ?? "You"} suggested this again. Waiting for ${you ? "you" : list(same.owners, "or")}.` : why}</>;
}

/** One memory that ended or was replaced: what it said, what counts now, and the way back. What went wrong is said in it. */
export function PastSheet({ id, plan, onClose, onOpen }: { id: string | null; plan: boolean; onClose: (then?: () => void) => void; onOpen: (id: string) => void }) {
  const [h, setH] = useState<MemoryHistory | null>(null), [failed, setFailed] = useState(""), [note, setNote] = useState<{ text: string; stale?: true; plans?: boolean } | null>(null), [tries, setTries] = useState(0);
  const { bring, busy } = useBringBack(), tell = useUndo();
  const load = useCallback(async () => { if (id) await api.history(id).then((x) => { setH(x); setFailed(""); }, (e: Error) => setFailed(e.message)); }, [id]);
  useEffect(() => { setH(null); setFailed(""); setNote(null); void load(); }, [load]);
  const v = h?.versions[0], b = v?.back, newer = h?.newer, suggests = !!b?.waits && !b.yours;
  const act = suggests ? (newer ? "Suggest this version" : "Suggest it again") : newer ? "Use this version" : "Bring it back";
  const go = async () => {
    const r = await bring(v!.id, b!.seen);
    if (!r) return;
    if ("done" in r) { onClose(() => tell({ text: broughtBack(r.done, !!newer), focus: true }, r.done.undo)); return; }
    const { status, message, data } = r.failed, code = (data as { error?: string } | undefined)?.error;
    if (status !== 409 && status !== 404) { setNote({ text: message, plans: plan && code === "limit_exceeded" }); return; }
    // What the page said isn't so any more: it is read again, and the next tap is for what is there then.
    await load(); setTries((n) => n + 1);
    setNote({ text: "This changed since you opened it, so nothing was done. This is how it is now:", stale: true });
  };
  const alert = note ? <p role="alert" className="text-sm text-danger">{note.text}{note.plans ? <> <Link to="/billing" className="font-medium underline">See plans</Link></> : null}</p> : null;
  return (
    <Sheet open={!!id} onOpenChange={(o) => { if (!o) onClose(); }} title={v ? kindName(v.kind) : "Memory"} description={v ? `From ${v.from}, ${day(v.created_at)}. ${v.ended_at ? `Ended ${day(v.ended_at)}.` : ""}` : undefined}>
      {failed ? <LoadError message={failed} retry={() => void load()} /> : !v ? <div aria-busy className="h-40 rounded-md bg-paper" /> : (
        <Still sig={`${v.id} ${tries}`}><div className="flex flex-col gap-4">
          <div><p className="font-serif text-[19px] leading-snug [overflow-wrap:anywhere]">{v.text}</p>{v.detail ? <p className="mt-1 whitespace-pre-wrap text-[15px] text-graphite">{v.detail}</p> : null}</div>
          {note?.stale ? alert : null}
          {newer ? <div className="border-l-2 border-rule pl-3"><p className="text-[13px] text-graphite">What counts now</p><p className="font-serif text-[17px] leading-snug [overflow-wrap:anywhere]">{newer.text}</p>
            <TextButton className="text-sm" onClick={() => onOpen(newer.id)}>Open it</TextButton></div> : null}
          {b ? <><Means back={b} known={newer?.id} />{note?.stale ? null : alert}
            <div><Button variant="primary" aria-busy={!!busy} onClick={() => void go()}>{busy ? suggests ? "Suggesting it…" : "Bringing it back…" : act}</Button></div></>
            : <div className="text-sm text-graphite"><p>{v.why ? <Already same={v.same} why={v.why} /> : v.ended_at ? `You can read this, not change it: it is in ${spaceName(v.space)}.` : "It counts now."}</p>
              {v.same && v.same.id !== newer?.id ? <TextButton onClick={() => onOpen(v.same!.id)}>Open it</TextButton> : null}</div>}
        </div></Still>)}
    </Sheet>);
}
