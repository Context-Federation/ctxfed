import { ChevronRight } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { api, kindName, type EntityItem, type Me, type MemoryItem, type TimelineEvent } from "../api";
import { Editor } from "../components/Editor";
import { sharing } from "../components/Layout";
import { useChanges, useMessages } from "../components/Messages";
import { MoveSheet } from "../components/MoveSheet";
import { Back } from "../components/Nav";
import { Already, broughtBack, PastSheet, useBringBack, useUndo } from "../components/Past";
import { usePanel } from "../components/panel";
import { TYPE } from "./Context";
import { Button, inputCls, KindMark, list, LoadError, spaceName, TextButton } from "../components/ui";

const VERB = { added: "Added", changed: "Changed", suggested: "Suggested", ended: "Ended", back: "Brought back" } as const;
const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long", year: "numeric" });
const time = (iso: string) => new Date(iso).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
const PAGE = 50;

/** What changed in your context, newest first. Each memory opens; one that ended can be brought back. */
export function Timeline({ me, onChange }: { me: Me; onChange: () => void }) {
  const [events, setEvents] = useState<TimelineEvent[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [params, setParams] = useSearchParams();
  const space = params.get("space") ?? "", shares = sharing(me);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [open, setOpen] = useState<{ item: MemoryItem; entities: EntityItem[] } | null>(null), [past, setPast] = useState<string | null>(null), [moving, setMoving] = useState<string[] | null>(null);
  const { say } = useMessages(), tell = useUndo(), { bring, busy } = useBringBack();
  const latest = useRef(0), shown = useRef(PAGE);
  shown.current = Math.min(Math.max(events?.length ?? 0, PAGE), 200);
  /** `before`: the next page. Else from the top again, as much as there was. */
  const load = useCallback(async (before?: string) => {
    const n = ++latest.current;
    setLoading(true); setError("");
    try {
      const q = new URLSearchParams({ limit: String(before ? PAGE : shown.current), ...(before ? { before } : {}), ...(space ? { space } : {}) });
      const r = await api.get<{ events: TimelineEvent[]; next: string | null }>(`/timeline?${q}`);
      if (n !== latest.current) return;
      setEvents((cur) => (before && cur ? [...cur, ...r.events] : r.events)); setNext(r.next);
    } catch (e) { if (n === latest.current) setError((e as Error).message); } finally { if (n === latest.current) setLoading(false); }
  }, [space]);
  useEffect(() => { setEvents(null); void load(); }, [load]);
  useChanges(() => { void load(); onChange(); });

  /** One that is there now opens to be changed, one that isn't to be read and brought back. */
  const panel = usePanel("show"), at = panel.value;
  useEffect(() => {
    setOpen(null); setPast(null);
    if (!at) return;
    if (events?.some((e) => e.record.id === at && !e.record.current)) { setPast(at); return; }
    let here = true;
    api.context({ id: at }).then((d) => { if (!here) return; if (d.memories[0]) setOpen({ item: d.memories[0], entities: d.entities }); else setPast(at); },
      (e: Error) => { if (here) panel.close(() => say({ text: e.message, tone: "error" })); });
    return () => { here = false; };
  }, [at]); // eslint-disable-line react-hooks/exhaustive-deps
  const again = async (id: string, seen: string) => {
    const r = await bring(id, seen);
    if (!r) return;
    if ("done" in r) { tell({ text: broughtBack(r.done, false) }, r.done.undo); return; }
    const { status, message } = r.failed;
    say(status === 409 || status === 404 ? { text: message, focus: true } : { text: message, tone: "error" });
  };

  const days: [string, TimelineEvent[]][] = [];
  for (const e of events ?? []) {
    const d = day(e.at);
    if (days.at(-1)?.[0] === d) days.at(-1)![1].push(e); else days.push([d, [e]]);
  }
  const line = (e: TimelineEvent) => {
    const r = e.record, over = e.type === "ended", clamp = "line-clamp-3 [overflow-wrap:anywhere]", arrow = r.kind === "memory" || (r.kind === "entity" && r.current);
    const cls = "group flex w-full items-center gap-3 px-4 py-3 text-left hover:bg-paper/60";
    const body = <><span className="min-w-0 flex-1">
      <span className="flex flex-wrap items-baseline gap-x-2 text-[13px] text-graphite"><span className={over ? "" : "font-medium text-ink"}>{e.unaccepted ? "Taken back" : VERB[e.type]}</span>
        {r.kind === "memory" ? <KindMark kind={r.type} label={kindName(r.type)} /> : r.kind === "entity" ? <span>{TYPE[r.type] ?? r.type}</span> : null}<span data-dynamic className="ml-auto tabular-nums">{time(e.at)}</span></span>
      <span className={`mt-0.5 font-serif text-[17px] leading-snug ${clamp} ${over ? "text-graphite" : ""} ${arrow ? "group-hover:text-iris" : ""}`}>{r.text}</span>
      {e.replaces ? <span className={`mt-1 text-[13px] text-graphite ${clamp}`}>{e.type === "suggested" ? "Would replace:" : "Was:"} {e.replaces.text}</span> : null}
      {e.waits ? <span className="mt-1 block text-[13px] font-medium">Waiting for {e.waits.you ? "you" : e.waits.owners.length ? list(e.waits.owners, "or") : `an owner of ${spaceName(r.space)}`}</span> : null}
      <span className="mt-1 block text-[13px] text-graphite empty:hidden">{[r.about ? `about ${r.about}` : "", shares ? spaceName(r.space) : "", e.by ? `${/^(what you brought in|an import)$/.test(e.by) ? "from" : "by"} ${e.by}` : ""].filter(Boolean).join(", ")}</span></span>
      {arrow ? <ChevronRight size={18} aria-hidden className="shrink-0 text-graphite group-hover:text-iris" /> : null}</>;
    return r.kind === "memory" ? <button className={cls} onClick={() => panel.open(r.id)}>{body}</button>
      : arrow ? <Link className={cls} to={`/context?about=${encodeURIComponent(r.id)}`}>{body}</Link> : <div className="flex items-center gap-3 px-4 py-3">{body}</div>;
  };

  return (
    <div>
      <Back to={space && !space.startsWith("~") ? `/spaces/${space}` : "/context"}>{space && !space.startsWith("~") ? spaceName(space) : "Context"}</Back>
      <h1 className="text-[28px] font-semibold tracking-tight">History</h1>
      {shares ? <label className="mt-2 flex items-center gap-2 text-sm text-graphite">Space:
        <select value={space} onChange={(e) => setParams(e.target.value ? { space: e.target.value } : {}, { replace: true })} className={`${inputCls} !w-auto min-w-0 max-w-full truncate !py-1 text-ink`}>
          <option value="">All</option>{me.spaces.map((s) => <option key={s.path} value={s.path}>{spaceName(s.path)}</option>)}</select></label> : null}
      {error ? <div className="mt-4"><LoadError message={error} retry={() => void load(events ? next ?? undefined : undefined)} /></div> : null}

      {events === null ? error ? null : <div aria-busy className="mt-6 h-40 rounded-md bg-sheet" /> : events.length === 0
        ? <div className="mt-8 border-y border-rule py-10 text-center"><p className="font-medium">Nothing here yet.</p>
            <p className="mt-1 text-sm text-graphite">What you and your AI tools save, change and end shows up here. <Link to="/connections" className="text-iris underline">Connect an AI tool</Link></p></div>
        : days.map(([d, es]) => (
          <section key={d} className="mt-6" aria-label={d}>
            <h2 data-dynamic className="text-[15px] font-semibold">{d}</h2>
            <ol className="mt-2 divide-y divide-rule rounded-md border border-rule bg-sheet">{es.map((e) => (
              <li key={`${e.type}${e.record.id}${e.at}`}>{line(e)}
                {e.back ? <div className="-mt-1 px-4 pb-3"><Button aria-label={`${e.back.suggest ? "Suggest it again" : "Bring it back"}: ${e.record.text}`} aria-busy={busy === e.record.id} onClick={() => { if (e.back!.ask) panel.open(e.record.id); else void again(e.record.id, e.back!.seen); }}>{e.back.suggest ? "Suggest it again" : "Bring it back"}</Button></div>
                  : e.again ? <p className="-mt-2 flex flex-wrap items-center gap-x-2 px-4 pb-1 text-[13px] text-graphite"><Already same={e.again} you={e.again.you} /><TextButton aria-label={`Open it: ${e.record.text}`} onClick={() => panel.open(e.again!.id)}>Open it</TextButton></p> : null}
              </li>))}</ol>
          </section>))}
      {next ? <div className="mt-6"><Button onClick={() => void load(next)} disabled={loading}>{loading ? "Loading…" : "Show older"}</Button></div> : null}

      <PastSheet id={past} plan={me.features.includes("plan")} onClose={panel.close} onOpen={panel.open} />
      <Editor me={me} item={moving ? null : open?.item ?? null} entities={open?.entities ?? []} onClose={() => panel.close()} onOpen={(m) => panel.open(m.id)}
        onDone={(msg, _id, _where, undo) => { panel.close(() => tell({ text: msg, focus: true }, undo)); void load(); onChange(); }} onMove={(id) => setMoving([id])} />
      <MoveSheet ids={moving} onClose={() => setMoving(null)} onMoved={() => panel.close()} />
    </div>
  );
}
