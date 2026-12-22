// Nothing is lost: the way back after ending or changing a memory, and the panel of one that no longer counts.
import { useCallback, useEffect, useRef, useState } from "react";
import { api, type ApiError, type Back, type Brought, kindName, type MemoryHistory, type Undo } from "../api";
import { announceChange, type Message, useMessages } from "./Messages";
import { Button, day, list, LoadError, Sheet, spaceName } from "./ui";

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

const owner = (b: Back) => `an owner of ${spaceName(b.to)}${b.owners.length && b.owners.length < 4 ? ` (${list(b.owners, "or")})` : ""}`;
/** What just happened, for the message. `version`: something newer made way for it. */
export function broughtBack(r: Brought): string {
  if (r.withdraws) return "Your suggestion is taken back. The rule stays as it was.";
  if (r.waits) return r.to.startsWith("~") ? "It's back, and waits for your answer." : `Saved as a suggestion. It counts once ${owner(r)} accepts it.`;
  return r.ends.length ? "Your AI tools use that version now." : "It's back. Your AI tools use it again.";
}

/** Brings one back, one tap at a time. True when the page behind should move on. */
export function useBringBack() {
  const tell = useUndo(), { say } = useMessages(), running = useRef(false), [busy, setBusy] = useState("");
  const bring = useCallback(async (id: string, seen: string, over?: string): Promise<Brought | null> => {
    if (running.current) return null;
    running.current = true; setBusy(id);
    try { const r = await api.reopen(id, seen, over); tell({ text: broughtBack(r) }, r.undo); announceChange(); return r; }
    catch (e) { const { status, message } = e as ApiError; say(status === 409 || status === 404 ? { text: message, focus: true } : { text: message, tone: "error" }); if (status === 409 || status === 404) announceChange(); return null; }
    finally { running.current = false; setBusy(""); }
  }, [tell, say]);
  return { bring, busy };
}

/** What else happens, said before the click. `known`: the page shows already which one it replaces. */
export function Means({ back, known = false }: { back: Back; known?: boolean }) {
  const lines = [
    ...(back.ends.length && !known ? [<>This one ends then: {back.ends.map((e) => <span key={e.id} className="font-serif text-[16px] text-ink">{e.text} </span>)}</>] : []),
    ...(back.more.count ? [`${back.more.count > 3 ? `${back.more.count} people` : list(back.more.names)} in ${spaceName(back.to)} will see these words. They can't now.`] : []),
    ...(back.waits && !back.to.startsWith("~") ? [`It counts once ${owner(back)} accepts it.`] : [])];
  return lines.length ? <div className="space-y-1.5 text-sm text-graphite">{lines.map((l, i) => <p key={i}>{l}</p>)}</div> : null;
}

/** One memory that ended or was replaced: what it said, what counts now, and the way back. */
export function PastSheet({ id, onClose, onOpen }: { id: string | null; onClose: () => void; onOpen: (id: string) => void }) {
  const [h, setH] = useState<MemoryHistory | null>(null), [failed, setFailed] = useState("");
  const { bring, busy } = useBringBack();
  const load = useCallback(() => { if (id) api.history(id).then((x) => { setH(x); setFailed(""); }, (e: Error) => setFailed(e.message)); }, [id]);
  useEffect(() => { setH(null); setFailed(""); load(); }, [load]);
  const v = h?.versions[0], b = v?.back, act = h?.newer ? "Use this version" : "Bring it back";
  return (
    <Sheet open={!!id} onOpenChange={(o) => { if (!o) onClose(); }} title={v ? kindName(v.kind) : "Memory"} description={v ? `From ${v.from}, ${day(v.created_at)}. Ended ${v.ended_at ? day(v.ended_at) : ""}.` : undefined}>
      {failed ? <LoadError message={failed} retry={load} /> : !v ? <div aria-busy className="h-40 rounded-md bg-paper" /> : (
        <div className="flex flex-col gap-4">
          <div><p className="font-serif text-[19px] leading-snug [overflow-wrap:anywhere]">{v.text}</p>{v.detail ? <p className="mt-1 whitespace-pre-wrap text-[15px] text-graphite">{v.detail}</p> : null}</div>
          {h.newer ? <div className="border-l-2 border-rule pl-3"><p className="text-[13px] text-graphite">What counts now</p><p className="font-serif text-[17px] leading-snug [overflow-wrap:anywhere]">{h.newer.text}</p>
            <button type="button" className="min-h-11 text-sm text-iris underline" onClick={() => onOpen(h.newer!.id)}>Open it</button></div> : null}
          {b ? <><Means back={b} known={b.ends.length === 1 && b.ends[0].id === h.newer?.id} />
            <div><Button variant="primary" aria-busy={!!busy} onClick={() => { void bring(v.id, b.seen).then((r) => { if (r) onClose(); else load(); }); }}>{busy ? "Bringing it back…" : act}</Button></div></>
            : <p className="text-sm text-graphite">{v.why ?? `You can read this, not change it: it is in ${spaceName(v.space)}.`}</p>}
        </div>)}
    </Sheet>);
}
