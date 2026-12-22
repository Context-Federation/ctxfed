import { Check, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { api, type ConnectionsData, type HookKey, type ToolSpace } from "../api";
import { focusPage } from "./focus";
import type { Message } from "./Messages";
import { covers, toolTimes } from "./SpacePicker";
import { StepRow } from "./StepRow";
import { Button, list, Notice } from "./ui";

interface Tool { key: string; name: string; path: string; canUse: boolean; before: { spaces: string[]; saves_to?: string } }

/**
 * "Let Claude use novapay": one tap for each connected AI tool (and each computer with Claude Code) that can't use this
 * space yet. Nothing is given without that tap, and Undo takes it back.
 * One row on the space's page: `always` while the space is new to them, otherwise only when no tool of theirs uses it, until
 * they put it away. A link to its id opens it in every case. `name`: the space in words. `main`: it has the page's main button.
 * `focus`: it takes the focus over from a button that is gone, as a whole: letting a tool in is always a press of its own.
 * `once`: a question on Home, not a part of a page: called when it is answered or put away, or when there is nothing to
 * offer, with what to say.
 */
export function LetTools({ space, name: words, onDone, id, always = false, main = false, focus = false, once }: { space: string; name?: string; once?: (said?: Message) => void; onDone?: () => void; id?: string; always?: boolean; main?: boolean; focus?: boolean }) {
  const off = `cf.space.lettools.hidden:${space}`, linked = !!id && useLocation().hash === `#${id}`;
  const [data, setData] = useState<{ space: ToolSpace; inside: string[]; apart: string[]; tools: Tool[] } | null>(null);
  const [done, setDone] = useState<string[]>([]);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [hidden, setHidden] = useState(() => { try { return localStorage.getItem(off) === "1"; } catch { return false; } });
  const box = useRef<HTMLElement | null>(null);
  /** What was just said or the whole offer, never a button that gives something: an Enter still held down would press it. */
  const [next, go] = useState<string[] | null>(null);
  useEffect(() => { if (next) (next.map((w) => box.current?.querySelector<HTMLElement>(w)).find(Boolean) ?? box.current)?.focus(); }, [next]);
  useEffect(() => {
    let live = true;
    setData(null); setDone([]); setError("");
    Promise.all([api.get<ConnectionsData>("/connections"), api.get<{ keys: HookKey[] }>("/claude-code/keys")]).then(([c, k]) => {
      const s = c.spaces.find((x) => x.path === space);
      if (live && !s) once?.();
      if (!live || !s) return;
      const computers = k.keys.map((x) => ({ ...x, name: `Claude Code on ${x.label}`, since: x.created_at }));
      const times = new Map([...toolTimes(c.connections), ...toolTimes(computers, "set up")]);
      const called = (x: { id: string; name: string }) => (times.has(x.id) ? `${x.name} (${times.get(x.id)})` : x.name);
      setData({ space: s, inside: c.spaces.filter((x) => x.comes_with.includes(space)).map((x) => x.name),
        apart: c.spaces.filter((x) => x.path.startsWith(`${space}/`) && !x.comes_with.includes(space)).map((x) => x.name), tools: [
        ...c.connections.map((x) => ({ key: x.id, name: called(x), path: `/connections/${encodeURIComponent(x.id)}`, canUse: covers(x.granted, s), before: { spaces: x.granted, saves_to: x.saves_to ?? "ask" } })),
        ...computers.map((x) => ({ key: x.id, name: called(x), path: `/claude-code/keys/${encodeURIComponent(x.id)}`, canUse: covers(x.spaces, s), before: { spaces: x.spaces } })),
      ] });
    }, () => { if (live) once?.(); /* an offer, not the page's own content: without an answer there is nothing to offer */ });
    return () => { live = false; };
  }, [space]);
  const ready = !!data;
  useEffect(() => { if (ready && linked) { box.current?.scrollIntoView(); go([]); } else if (ready && focus) go([]); }, [ready, linked, focus]);
  const nothing = !!data && data.tools.length > 0 && data.tools.every((t) => t.canUse);
  useEffect(() => { if (nothing) once?.(); }, [nothing]); // eslint-disable-line react-hooks/exhaustive-deps

  const change = async (t: Tool, body: object, then: () => void, to: string[]) => {
    setBusy(t.key); setError("");
    try { await api.patch(t.path, body); then(); setBusy(""); onDone?.(); go(to); } catch (e) { setError((e as Error).message); setBusy(""); }
  };
  const name = words ?? data?.space.name ?? space;
  const give = (t: Tool) => change(t, { add: space }, () => {
    setDone((d) => [...d, t.key]);
    if (!once || data!.tools.some((x) => !x.canUse && x.key !== t.key && !done.includes(x.key))) return;
    once({ text: `${t.name} can use ${name} now.`, keep: true, ...(t.before.spaces.length ? { action: { label: "Undo", run: () => api.patch(t.path, t.before).then(() => once({ text: `${t.name} can't use ${name}.`, focus: true }), (e: Error) => once({ text: e.message, tone: "error" })) } } : { focus: true }) });
  }, [`[data-done="${t.key}"]`]);
  const undo = (t: Tool) => change(t, t.before, () => setDone((d) => d.filter((x) => x !== t.key)), [`[data-give="${t.key}"]`]);
  if (!data) return null;
  const { tools, inside, apart } = data, missing = tools.filter((t) => !t.canUse);
  if (tools.length ? !missing.length : !always && !linked && !once) return null;
  // Every day on the space's page: only when none of them uses it, and not after "Don't show this again".
  const quiet = !always && !linked && !once && !done.length;
  if (quiet && (hidden || tools.some((t) => t.canUse))) return null;
  const left = missing.filter((t) => !done.includes(t.key));
  const notes = [data.space.restricted ? "Only some members see this space." : "", inside.length > 3 ? `The ${inside.length} spaces inside it are included.` : inside.length ? `${list(inside)} ${inside.length === 1 ? "is" : "are"} included.` : "",
    // Named, because "the spaces inside" would be read as all of them.
    apart.length ? `${apart.length > 3 ? `${apart.length} others` : list(apart)} ${apart.length === 1 ? "isn't" : "aren't"}${inside.length ? "" : " included"}: only some members see ${apart.length === 1 ? "it. Open it" : "them. Open one"} to let your tools use it too.` : "", data.space.others ? "Rules other people write there come along." : ""].filter(Boolean).join(" ");
  const add = <Link to="/connections#add" data-give className={`inline-flex min-h-11 items-center rounded-md px-4 text-sm font-medium sm:min-h-9 ${main ? "bg-iris text-white dark:text-paper" : "border border-rule bg-sheet hover:border-graphite"}`}>Add an AI tool</Link>;
  const later = <Button onClick={() => once?.()}>{done.length ? "Done" : "Not now"}</Button>;
  const said = <div role="status" className={done.length ? "px-4 pb-1" : ""}>{missing.filter((t) => done.includes(t.key)).map((t) => (
    <p key={t.key} data-done={t.key} tabIndex={-1} className="flex min-h-11 items-center gap-2 text-sm"><Check size={18} aria-hidden className="shrink-0 text-k-status" /><span className="min-w-0 break-words">{t.name} can use {name} now.</span>
      {t.before.spaces.length ? <button type="button" disabled={!!busy} onClick={() => undo(t)} aria-label={`Undo: ${t.name} can't use ${name}`} className="inline-flex min-h-11 items-center px-2 text-iris underline">Undo</button> : null}</p>))}</div>;
  return (
    <div ref={(el) => { box.current = el; }} tabIndex={-1} id={id} role="group" aria-label={`AI tools and ${name}`} className={`scroll-mt-6 ${once ? "mt-4 rounded-lg border border-rule bg-sheet py-1" : ""}`}
      onKeyDown={(e) => { if (e.repeat && e.key === "Enter") e.preventDefault(); }}>
      {left.length || !tools.length ? <StepRow data-step="tools" title={once ? `Use ${name} in your AI tools` : "Let your AI tools use it"} note={notes || undefined}>
        {tools.length ? left.map((t) => <Button key={t.key} data-give={t.key} variant={main && left.length === 1 && !done.length ? "primary" : "quiet"} disabled={!!busy} onClick={() => give(t)} aria-label={`Let ${t.name} use ${name}`} className="max-w-full">{once ? `Let ${t.name} use ${name}` : t.name}</Button>) : add}
        {once ? later : null}
        {quiet ? <button type="button" onClick={() => { setHidden(true); try { localStorage.setItem(off, "1"); } catch { /* storage off */ } setTimeout(() => focusPage({ lost: true })); }} aria-label="Don't show this again" title="Don't show this again"
          className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-md text-graphite hover:text-ink sm:h-9 sm:w-9"><X size={16} aria-hidden /></button> : null}
      </StepRow> : null}
      {said}
      {error ? <div className="px-4 pb-3"><Notice tone="error">{error}</Notice></div> : null}
      {once && !left.length && tools.length ? <div className="px-4 pb-3">{later}</div> : null}
    </div>);
}
