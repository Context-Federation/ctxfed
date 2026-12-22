import { Check } from "lucide-react";
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { api, type ConnectionsData, type HookKey } from "../api";
import { covers, placeName } from "./SpacePicker";
import { Button, Notice } from "./ui";

interface Tool { key: string; name: string; path: string; canUse: boolean }

/**
 * "Let Claude use novapay": one tap for each connected AI tool (and each computer with Claude Code) that can't use this
 * space yet. For the moments a person has just made, joined or filled a space. Nothing is given without that tap.
 * `quiet`: only when no tool at all can use it, for a page that is opened every day.
 */
export function LetTools({ space, onDone, id, quiet = false }: { space: string; onDone?: () => void; id?: string; quiet?: boolean }) {
  const [tools, setTools] = useState<Tool[] | null>(null);
  const [done, setDone] = useState<string[]>([]);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    setTools(null); setDone([]); setError("");
    Promise.all([api.get<ConnectionsData>("/connections"), api.get<{ keys: HookKey[] }>("/claude-code/keys")]).then(([c, k]) => {
      const s = c.spaces.find((x) => x.path === space);
      if (!live || !s) return;
      const same = (n: string) => c.connections.filter((x) => x.name === n).length > 1;
      setTools([
        ...c.connections.map((x) => ({ key: x.id, name: same(x.name) ? `${x.name} (since ${new Date(x.since).toLocaleDateString(undefined, { day: "numeric", month: "short" })})` : x.name, path: `/connections/${encodeURIComponent(x.id)}`, canUse: covers(x.granted, s) })),
        ...k.keys.map((x) => ({ key: x.id, name: `Claude Code on ${x.label}`, path: `/claude-code/keys/${encodeURIComponent(x.id)}`, canUse: covers(x.spaces, s) })),
      ]);
    }, () => { /* an offer, not the page's own content: without an answer there is nothing to offer */ });
    return () => { live = false; };
  }, [space]);
  const give = async (t: Tool) => {
    setBusy(t.key); setError("");
    try { await api.patch(t.path, { add: space }); setDone((d) => [...d, t.key]); onDone?.(); } catch (e) { setError((e as Error).message); } finally { setBusy(""); }
  };
  if (!tools) return null;
  const name = placeName(space), missing = tools.filter((t) => !t.canUse);
  if (tools.length && (!missing.length || (quiet && tools.some((t) => t.canUse)))) return null;
  const left = missing.filter((t) => !done.includes(t.key));
  return (
    <section id={id} aria-label={`AI tools and ${name}`} className="mt-4 scroll-mt-6 rounded-lg border border-rule bg-sheet p-4 text-sm">
      {!tools.length ? <div className="flex flex-wrap items-center justify-between gap-3"><p>No AI tool can use {name} yet.</p>
        <Link to="/connections#add" className="inline-flex min-h-11 items-center rounded-md border border-rule px-4 font-medium hover:border-graphite sm:min-h-9">Add an AI tool</Link></div> : null}
      {left.length ? <>
        <p>{left.length === 1 ? `${left[0].name} can't use ${name} yet.` : `These can't use ${name} yet.`} <span className="text-graphite">The rules other people write there come along.</span></p>
        <div className="mt-3 flex flex-col gap-2 sm:flex-row sm:flex-wrap">{left.map((t) => <Button key={t.key} variant={left.length === 1 ? "primary" : "quiet"} disabled={!!busy} onClick={() => give(t)} className="max-w-full">Let {t.name} use {name}</Button>)}</div></> : null}
      <div role="status" className={left.length && done.length ? "mt-3 space-y-2" : "space-y-2"}>{missing.filter((t) => done.includes(t.key)).map((t) => (
        <p key={t.key} className="flex items-start gap-2"><Check size={18} aria-hidden className="mt-px shrink-0 text-k-status" />{t.name} can use {name} now.</p>))}</div>
      {error ? <div className="mt-3"><Notice tone="error">{error}</Notice></div> : null}
    </section>
  );
}
