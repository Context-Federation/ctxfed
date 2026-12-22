import { useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { api, kindName, type Me } from "../api";
import { sharing } from "../components/Layout";
import { Back } from "../components/Nav";
import { Button, inputCls, KindMark, LoadError, spaceName } from "../components/ui";

interface Event {
  at: string; type: "added" | "changed" | "ended";
  record: { kind: "memory" | "entity" | "link"; id: string; text: string; type: string; space: string; about?: string };
  by: string; replaces?: { id: string; text: string };
}

const VERB = { added: "Added", changed: "Changed", ended: "Ended" } as const;
const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long", year: "numeric" });
const time = (iso: string) => new Date(iso).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });

// What changed in your context, newest first: what your AI tools (and you) added, changed and ended.
export function Timeline({ me }: { me: Me }) {
  const [events, setEvents] = useState<Event[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [params, setParams] = useSearchParams();
  const space = params.get("space") ?? "";
  const setSpace = (v: string) => setParams(v ? { space: v } : {}, { replace: true });
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const load = async (before?: string) => {
    setLoading(true); setError("");
    try {
      const q = new URLSearchParams({ ...(before ? { before } : {}), ...(space ? { space } : {}) });
      const r = await api.get<{ events: Event[]; next: string | null }>(`/timeline?${q}`);
      setEvents((cur) => (before && cur ? [...cur, ...r.events] : r.events)); setNext(r.next);
    } catch (e) { setError((e as Error).message); } finally { setLoading(false); }
  };
  useEffect(() => { setEvents(null); void load(); }, [space]); // eslint-disable-line react-hooks/exhaustive-deps

  const days: [string, Event[]][] = [];
  for (const e of events ?? []) {
    const d = day(e.at);
    if (days.at(-1)?.[0] === d) days.at(-1)![1].push(e); else days.push([d, [e]]);
  }

  return (
    <div>
      <Back to="/context">Context</Back>
      <h1 className="text-[28px] font-semibold tracking-tight">History</h1>
      <p className="mt-1 max-w-[65ch] text-graphite">What you and your AI tools added, changed and ended.</p>
      {sharing(me) ? <div className="mt-5 flex flex-wrap items-end gap-3">
        <label className="text-sm font-medium">Space<br />
          <select value={space} onChange={(e) => setSpace(e.target.value)} className={`${inputCls} mt-1 w-56`}>
            <option value="">All spaces</option>
            {me.spaces.map((s) => <option key={s.path} value={s.path}>{spaceName(s.path)}</option>)}
          </select>
        </label>
      </div> : null}
      <div className="mt-4" aria-live="polite">{error ? <LoadError message={error} retry={() => void load(events ? next ?? undefined : undefined)} /> : null}</div>

      {events === null ? error ? null : <div aria-busy className="mt-6 h-40 rounded-md bg-sheet" /> : events.length === 0
        ? <div className="mt-8 border-y border-rule py-10 text-center"><p className="font-medium">Nothing here yet.</p>
            <p className="mt-1 text-sm text-graphite">When your AI tools save something, it shows up here. <Link to="/connections" className="text-iris underline">Connect an AI tool</Link></p></div>
        : days.map(([d, es]) => (
          <section key={d} className="mt-8" aria-label={d}>
            <h2 className="text-[13px] font-semibold uppercase tracking-wide text-graphite">{d}</h2>
            <ol className="mt-2 divide-y divide-rule rounded-md border border-rule bg-sheet">{es.map((e) => (
              <li key={`${e.type}${e.record.id}${e.at}`} className="grid grid-cols-[4.5rem_1fr] gap-x-4 px-4 py-3">
                <span className="pt-0.5 text-[13px] tabular-nums text-graphite">{time(e.at)}</span>
                <div className="min-w-0">
                  <p className="text-[13px] text-graphite">
                    <span className={e.type === "ended" ? "text-graphite" : "font-medium text-ink"}>{VERB[e.type]}</span>{" "}
                    {e.record.kind === "memory" ? <KindMark kind={e.record.type} label={kindName(e.record.type)} /> : <span>{e.record.kind === "entity" ? e.record.type : "link"}</span>}
                  </p>
                  <p className={`mt-0.5 font-serif text-[17px] leading-snug ${e.type === "ended" ? "text-graphite line-through decoration-rule" : ""}`}>
                    {e.record.text}
                  </p>
                  {e.replaces ? <p className="mt-1 text-[13px] text-graphite">Was: <span className="line-through decoration-rule">{e.replaces.text}</span></p> : null}
                  <p className="mt-1 text-[12px] text-graphite">{[e.record.about ? `about ${e.record.about}` : "", sharing(me) ? spaceName(e.record.space) : "", e.by ? `by ${e.by}` : ""].filter(Boolean).join(" · ")}</p>
                </div>
              </li>))}</ol>
          </section>))}
      {next ? <div className="mt-6"><Button onClick={() => load(next)} disabled={loading}>{loading ? "Loading…" : "Show older"}</Button></div> : null}
    </div>
  );
}
