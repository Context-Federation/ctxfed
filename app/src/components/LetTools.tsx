import { Check, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { api, type ConnectionsData, type HookKey, type ToolSpace } from "../api";
import type { Message } from "./Messages";
import { covers, placeName, toolTimes } from "./SpacePicker";
import { Button, Notice } from "./ui";

interface Tool { key: string; name: string; path: string; canUse: boolean; before: { spaces: string[]; saves_to?: string } }

/**
 * "Let Claude use novapay": one tap for each connected AI tool (and each computer with Claude Code) that can't use this
 * space yet. Nothing is given without that tap, and Undo takes it back.
 * `show`: "offer" right after a person made, joined or filled a space. On a page that is opened every day "line": one
 * quiet line, only when no tool uses it, until they put it away; or "asked", when the page already says so elsewhere.
 * A link to its id opens the offer in every case. `focus`: it takes over from a button that is gone.
 * `once`: a question on Home, not a part of a page: called when it is answered or put away, or when there is nothing to
 * offer, with what to say. It takes the focus as a whole, never on a button: letting a tool in is a press of its own.
 */
export function LetTools({ space, onDone, id, show = "offer", focus = false, once }: { space: string; once?: (said?: Message) => void; onDone?: () => void; id?: string; show?: "offer" | "line" | "asked"; focus?: boolean }) {
  const off = `cf.space.lettools.hidden:${space}`, linked = !!id && useLocation().hash === `#${id}`;
  const [data, setData] = useState<{ space: ToolSpace; inside: number; tools: Tool[] } | null>(null);
  const [done, setDone] = useState<string[]>([]);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [chosen, setChosen] = useState(false);
  const [hidden, setHidden] = useState(() => { try { return localStorage.getItem(off) === "1"; } catch { return false; } });
  const box = useRef<HTMLElement>(null);
  /** The next thing to press, or what was just said: the button that was pressed is gone. */
  const [next, go] = useState<string[]>([]);
  useEffect(() => { if (next.length) (next.map((w) => box.current?.querySelector<HTMLElement>(w)).find(Boolean) ?? box.current)?.focus(); }, [next]);
  useEffect(() => {
    let live = true;
    setData(null); setDone([]); setError("");
    Promise.all([api.get<ConnectionsData>("/connections"), api.get<{ keys: HookKey[] }>("/claude-code/keys")]).then(([c, k]) => {
      const s = c.spaces.find((x) => x.path === space);
      if (live && !s) once?.();
      if (!live || !s) return;
      const computers = k.keys.map((x) => ({ ...x, name: `Claude Code on ${x.label}`, since: x.created_at }));
      const times = new Map([...toolTimes(c.connections), ...toolTimes(computers, "set up")]);
      const name = (x: { id: string; name: string }) => (times.has(x.id) ? `${x.name} (${times.get(x.id)})` : x.name);
      setData({ space: s, inside: c.spaces.filter((x) => x.comes_with.includes(space)).length, tools: [
        ...c.connections.map((x) => ({ key: x.id, name: name(x), path: `/connections/${encodeURIComponent(x.id)}`, canUse: covers(x.granted, s), before: { spaces: x.granted, saves_to: x.saves_to ?? "ask" } })),
        ...computers.map((x) => ({ key: x.id, name: name(x), path: `/claude-code/keys/${encodeURIComponent(x.id)}`, canUse: covers(x.spaces, s), before: { spaces: x.spaces } })),
      ] });
    }, () => { if (live) once?.(); /* an offer, not the page's own content: without an answer there is nothing to offer */ });
    return () => { live = false; };
  }, [space]);
  const ready = !!data;
  useEffect(() => { if (ready && linked) { box.current?.scrollIntoView(); go(["[data-give]"]); } else if (ready && focus) go([once ? "[data-none]" : "[data-give]"]); }, [ready, linked, focus]);
  const nothing = !!data && data.tools.length > 0 && data.tools.every((t) => t.canUse);
  useEffect(() => { if (nothing) once?.(); }, [nothing]); // eslint-disable-line react-hooks/exhaustive-deps

  const change = async (t: Tool, body: object, then: () => void, to: string[]) => {
    setBusy(t.key); setError("");
    try { await api.patch(t.path, body); then(); setBusy(""); onDone?.(); go(to); } catch (e) { setError((e as Error).message); setBusy(""); }
  };
  const give = (t: Tool) => change(t, { add: space }, () => {
    setDone((d) => [...d, t.key]);
    if (!once || data!.tools.some((x) => !x.canUse && x.key !== t.key && !done.includes(x.key))) return;
    once({ text: `${t.name} can use ${placeName(space)} now.`, keep: true, ...(t.before.spaces.length ? { action: { label: "Undo", run: () => api.patch(t.path, t.before).then(() => once({ text: `${t.name} can't use ${placeName(space)}.`, focus: true }), (e: Error) => once({ text: e.message, tone: "error" })) } } : { focus: true }) });
  }, once ? [`[data-done="${t.key}"]`] : ["[data-give]", `[data-done="${t.key}"]`]);
  const undo = (t: Tool) => change(t, t.before, () => setDone((d) => d.filter((x) => x !== t.key)), [`[data-give="${t.key}"]`]);
  if (!data) return null;
  const { tools, inside } = data, name = placeName(space), missing = tools.filter((t) => !t.canUse);
  const full = show === "offer" || linked || chosen;
  if (tools.length ? !missing.length : !full) return null;
  if (!full) return show === "asked" || hidden || tools.some((t) => t.canUse) ? null : (
    <p id={id} className="mt-3 flex items-center gap-2 text-sm text-graphite">None of your AI tools use this space.
      <button type="button" onClick={() => { setChosen(true); go(["[data-give]"]); }} className="inline-flex min-h-11 items-center px-1 text-iris underline">Choose</button>
      <button type="button" onClick={() => { setHidden(true); try { localStorage.setItem(off, "1"); } catch { /* storage off */ } }} aria-label="Don't show this again" title="Don't show this again"
        className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-md hover:text-ink"><X size={16} aria-hidden /></button></p>);
  const left = missing.filter((t) => !done.includes(t.key));
  const notes = [data.space.restricted ? "Only some members see this space." : "", inside ? inside === 1 ? "The space inside it is included." : `The ${inside} spaces inside it are included.` : "", data.space.others ? "Rules other people write there come along." : ""].filter(Boolean).join(" ");
  return (
    <section ref={box} tabIndex={-1} id={id} aria-label={`AI tools and ${name}`} className="mt-4 scroll-mt-6 rounded-lg border border-rule bg-sheet p-4 text-sm">
      {!tools.length ? <div className="flex flex-wrap items-center justify-between gap-3"><p>You haven't connected an AI tool yet.</p>
        <Link to="/connections#add" data-give className="inline-flex min-h-11 items-center rounded-md border border-rule px-4 font-medium hover:border-graphite sm:min-h-9">Add an AI tool</Link></div> : null}
      {left.length ? <>
        <p>{left.length === 1 ? `${left[0].name} can't use ${name} yet.` : `These can't use ${name} yet.`} <span className="text-graphite">{notes}</span></p>
        <div className="mt-3 flex flex-col gap-2 sm:flex-row sm:flex-wrap">{left.map((t) => <Button key={t.key} data-give={t.key} variant={left.length === 1 ? "primary" : "quiet"} disabled={!!busy} onClick={() => give(t)} className="max-w-full">Let {t.name} use {name}</Button>)}</div></> : null}
      <div role="status" className={left.length && done.length ? "mt-3" : ""}>{missing.filter((t) => done.includes(t.key)).map((t) => (
        <p key={t.key} data-done={t.key} tabIndex={-1} className="flex min-h-11 items-center gap-2"><Check size={18} aria-hidden className="shrink-0 text-k-status" /><span>{t.name} can use {name} now.</span>
          {t.before.spaces.length ? <button type="button" disabled={!!busy} onClick={() => undo(t)} aria-label={`Undo: ${t.name} can't use ${name}`} className="inline-flex min-h-11 items-center px-2 text-iris underline">Undo</button> : null}</p>))}</div>
      {error ? <div className="mt-3"><Notice tone="error">{error}</Notice></div> : null}
      {once ? <Button className="mt-3" onClick={() => once()}>{done.length ? "Done" : "Not now"}</Button> : null}
    </section>
  );
}
