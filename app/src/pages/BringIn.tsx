import { useEffect, useRef, useState, type ReactNode } from "react";
import { useLocation } from "react-router-dom";
import { api, KINDS, type Me } from "../api";
import { CopyButton, Value } from "../components/AddTool";
import { focusPage } from "../components/focus";
import { announceChange, DockBar, useMessages } from "../components/Messages";
import { Back } from "../components/Nav";
import { More } from "../components/SpacePicker";
import { Button, KindMark, list, LoadError, Notice, plural, TextButton } from "../components/ui";

type Item = { kind: string; text: string; detail: string | null; about: string[]; chat?: boolean; secret?: boolean };
type Preview = { id: string; plain: boolean; warnings: string[]; memories: Item[]; entities: { handle: string; label: string; type: string; description: string | null }[]; links: number };
type Saved = { message: string; undo: string | null; saved: number; since?: string | null };

/** Says what was saved, with a way to look at it and one to take it back. */
function useSaid(onChange: () => void) {
  const { say, setError } = useMessages();
  return (r: Saved, see: string) => {
    onChange();
    say({ text: r.message, keep: true, focus: true, ...(r.saved ? { link: { to: see, label: "See them" } } : {}),
      ...(r.undo ? { action: { label: "Undo", run: () => api.post<{ message: string }>(`/data/undo/${r.undo}`).then((u) => { say({ text: u.message }); onChange(); announceChange(); }, (e: Error) => setError(e.message)) } } : {}) });
  };
}

/** What AI tools know, old chats, or a file, into Personal: looked at by the person before anything is saved. */
export function BringIn({ me, onChange }: { me: Me; onChange: () => void }) {
  const { hash } = useLocation(), said = useSaid(onChange);
  const [preview, setPreview] = useState<Preview | null>(null);
  useEffect(() => { if (hash) document.getElementById(hash.slice(1))?.scrollIntoView(); }, [hash]);
  if (preview) return <Choose p={preview} onBack={() => setPreview(null)} onSaved={(r) => { setPreview(null); keepText(""); said(r, r.since ? `/context?brought=${encodeURIComponent(r.since)}` : "/context"); }} />;
  return (
    <div>
      <Back to="/settings">Settings</Back>
      <h1 className="text-[28px] font-semibold tracking-tight">Bring things in</h1>
      <p className="mt-1 max-w-[65ch] text-graphite">What you bring in goes to Personal, where only you see it.</p>
      <ul className="mt-5 divide-y divide-rule rounded-lg border border-rule bg-sheet">
        <Paste onPreview={setPreview} />
        {me.features.includes("library") ? <OldChats onSaved={(r) => said(r, "/chats")} /> : null}
        <OurFile onSaved={(r) => said(r, "/context")} />
      </ul>
    </div>
  );
}

const Way = ({ id, title, about, children }: { id: string; title: string; about: ReactNode; children: ReactNode }) => (
  <li id={id} aria-labelledby={`${id}-h`} className="scroll-mt-6 space-y-3 px-4 py-5">
    <div><h2 id={`${id}-h`} className="text-[17px] font-semibold">{title}</h2><p className="mt-1 max-w-[60ch] text-sm text-graphite">{about}</p></div>
    {children}
  </li>);

// Kept while the person goes to their AI and back, also when the phone closes this page meanwhile.
const keptText = () => { try { return sessionStorage.getItem("cf-paste") ?? ""; } catch { return ""; } };
const keepText = (t: string) => { try { sessionStorage.setItem("cf-paste", t); } catch { /* storage off */ } };

function Paste({ onPreview }: { onPreview: (p: Preview) => void }) {
  const [question, setQuestion] = useState("");
  const [failed, setFailed] = useState("");
  const [text, setText] = useState(keptText);
  const [open, setOpen] = useState(!!text);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const area = useRef<HTMLTextAreaElement>(null);
  const load = () => { setFailed(""); api.get<{ paste: string }>("/data/prompts").then((r) => setQuestion(r.paste), (e: Error) => setFailed(e.message)); };
  useEffect(load, []);
  useEffect(() => keepText(text), [text]);

  const check = async (t: string) => {
    if (busy) return;
    const no = !t.trim() ? "Paste its answer first." : t.trim() === question.trim() ? "That is the question. Send it to your AI, then copy what it answers." : "";
    setError(no);
    if (no) { setTimeout(() => area.current?.focus()); return; }
    setBusy(true);
    try { onPreview(await api.post<Preview>("/data/paste", { text: t })); } catch (e) { setError((e as Error).message); setBusy(false); }
  };
  // Straight from the clipboard when the browser lets us; or else into the box, by hand.
  const paste = async () => {
    let t = "";
    try { t = await navigator.clipboard.readText(); } catch { /* not allowed, or not there */ }
    setOpen(true);
    if (!t.trim()) { setTimeout(() => area.current?.focus()); return; }
    setText(t); void check(t);
  };
  return (
    <Way id="import" title="What an AI knows about you" about="Ask ChatGPT, Claude, Gemini or another AI what it remembers about you. Then paste its answer here.">
      {failed ? <LoadError message={failed} retry={load} /> : null}
      <div className="flex flex-wrap gap-2">
        {question ? <CopyButton value={question} label="Copy the question" primary={!open} unseen /> : failed ? null : <Button disabled>Copy the question</Button>}
        {open ? null : <Button onClick={() => void paste()}>Paste the answer</Button>}
      </div>
      {question ? <details className="text-sm"><More>See what it says</More><Value>{question}</Value></details> : null}
      {open ? <form noValidate onSubmit={(e) => { e.preventDefault(); void check(text); }}>
        <label htmlFor="paste-text" className="block text-sm font-medium">Its answer</label>
        <textarea ref={area} id="paste-text" value={text} onChange={(e) => { setText(e.target.value); setError(""); }} rows={6} aria-invalid={!!error} aria-describedby={error ? "paste-bad" : undefined}
          className={`mt-1 w-full rounded-md border bg-sheet px-3 py-2 ${error ? "border-danger" : "border-rule"}`} />
        {error ? <p id="paste-bad" role="alert" className="mt-1 text-sm text-danger">{error}</p> : null}
        <Button variant="primary" type="submit" className="mt-2" aria-busy={busy}>{busy ? "Reading…" : "See what's in it"}</Button>
      </form> : null}
    </Way>
  );
}

const tick = "mt-1 h-5 w-5 shrink-0 accent-[var(--color-iris)]";

/** What the answer holds, all ticked, before anything is saved. Nobody goes along without what is said about them. */
function Choose({ p, onBack, onSaved }: { p: Preview; onBack: () => void; onSaved: (r: Saved) => void }) {
  const [off, setOff] = useState(() => new Set(p.memories.flatMap((m, i) => (m.chat || m.secret ? [`m${i}`] : []))));
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const top = useRef<HTMLHeadingElement>(null);
  useEffect(() => { window.scrollTo({ top: 0, behavior: "instant" }); top.current?.focus(); return () => { focusPage(); }; }, []);
  const at = new Map(p.entities.map((e, i) => [e.handle, i]));
  const people = (m: Item) => m.about.flatMap((h) => (at.has(h) ? [`e${at.get(h)}`] : []));
  const flip = (ids: string[], on: boolean) => { setError(""); setOff((cur) => {
    const n = new Set(cur);
    for (const id of ids) {
      if (p.memories[Number(id.slice(1))]?.secret && id[0] === "m") continue;
      if (on) n.delete(id); else n.add(id);
      if (id[0] === "e") { if (!on) p.memories.forEach((m, i) => { if (people(m).includes(id)) n.add(`m${i}`); }); continue; }
      // Somebody nothing is said about any more goes too; ticking one of their memories brings them back.
      for (const e of people(p.memories[Number(id.slice(1))])) {
        if (on) n.delete(e); else if (p.memories.every((m, i) => n.has(`m${i}`) || !people(m).includes(e))) n.add(e);
      }
    }
    return n; }); };
  const all = [...p.memories.flatMap((m, i) => (m.secret ? [] : [`m${i}`])), ...p.entities.map((_, i) => `e${i}`)];
  const count = all.filter((id) => !off.has(id)).length;
  const leave = (k: string) => [...off].filter((id) => id[0] === k).map((id) => Number(id.slice(1)));
  const save = async () => {
    if (busy) return;
    if (!count) { setError("Tick at least one thing to save."); return; }
    setBusy(true); setError("");
    try { onSaved(await api.post<Saved>(`/data/apply/${p.id}`, { leave: { memories: leave("m"), entities: leave("e") } })); } catch (e) { setError((e as Error).message); setBusy(false); }
  };
  const one = (id: string, text: string, more: string | null, no?: string) => (
    <li key={id}><label className={`flex min-h-11 items-start gap-3 px-4 py-3 ${no ? "" : "cursor-pointer hover:bg-paper/60"}`}>
      <input type="checkbox" checked={!off.has(id)} disabled={!!no} onChange={(e) => flip([id], e.target.checked)} className={tick} />
      <span className={`min-w-0 [overflow-wrap:anywhere] ${off.has(id) ? "text-graphite" : ""}`}><span className="font-serif text-[17px] leading-snug">{text}</span>
        {more || no ? <span className={`mt-0.5 block text-[13px] ${no ? "text-danger" : "text-graphite"}`}>{no ?? more}</span> : null}</span></label></li>);
  const box = "mt-2 divide-y divide-rule rounded-md border border-rule bg-sheet";
  const kinds = p.plain ? [] : KINDS.filter((k) => p.memories.some((m) => m.kind === k.id));
  const row = (m: Item, i: number) => one(`m${i}`, m.text, m.detail, m.secret ? "This looks like a password or key, so it is never saved." : undefined);
  return (
    <div>
      <Back onClick={onBack}>Bring things in</Back>
      <h1 ref={top} tabIndex={-1} className="text-[28px] font-semibold tracking-tight outline-none">Choose what to save</h1>
      <p className="mt-1 max-w-[65ch] text-graphite">{p.plain ? "We couldn't sort that answer automatically. Here it is as separate notes; untick what you don't want." : "Untick what is wrong or what you don't want."} Your AI tools will use what you save.</p>
      {p.warnings.map((w) => <div key={w} className="mt-3"><Notice>{w}</Notice></div>)}
      {all.length > 5 ? <TextButton className="mt-2" onClick={() => flip(all, !count)}>{count ? "Untick all" : "Tick all"}</TextButton> : null}
      {p.plain ? <ul aria-label="Notes" className={box}>{p.memories.map(row)}</ul> : null}
      {kinds.map((k) => <section key={k.id} aria-labelledby={`k-${k.id}`} className="mt-6"><h2 id={`k-${k.id}`}><KindMark kind={k.id} label={k.many} /></h2>
        {k.id === "rule" ? <p className="mt-1 text-sm text-graphite">Your AI tools follow a rule only after you accept it. It waits on Home.</p> : null}
        <ul className={box}>{p.memories.map((m, i) => (m.kind === k.id ? row(m, i) : null))}</ul></section>)}
      {p.entities.length ? <section aria-labelledby="k-people" className="mt-6"><h2 id="k-people" className="text-[13px] font-medium text-graphite">People and projects</h2>
        <ul className={box}>{p.entities.map((e, i) => one(`e${i}`, e.label, e.description))}</ul></section> : null}
      <DockBar><div className="border-t border-rule bg-sheet px-4 py-3 sm:rounded-t-lg sm:border-x">
        {error ? <p role="alert" className="mb-2 text-sm text-danger">{error}</p> : null}
        <div className="flex items-center gap-2"><Button variant="primary" className="flex-1 sm:flex-none" aria-busy={busy} onClick={() => void save()}>{busy ? "Saving…" : `Save ${count} to Personal`}</Button><Button onClick={onBack}>Don't save</Button></div>
      </div></DockBar>
    </div>
  );
}

/** A file from this device: one button, and the browser's own chooser. */
function PickFile({ id, accept, onFile, primary = false, children }: { id: string; accept: string; onFile: (f: File) => void; primary?: boolean; children: ReactNode }) {
  return (
    <label htmlFor={id} className={`relative inline-flex min-h-11 cursor-pointer items-center rounded-md px-4 text-sm font-medium focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-iris sm:min-h-9 ${primary ? "bg-iris text-white dark:text-paper" : "border border-rule bg-sheet hover:border-graphite"}`}>{children}
      <input id={id} type="file" accept={accept} className="absolute inset-0 cursor-pointer text-[16px] opacity-0" onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) onFile(f); }} /></label>);
}

function OldChats({ onSaved }: { onSaved: (r: Saved) => void }) {
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const save = async () => {
    if (busy) return;
    setBusy(true); setError("");
    try { const r = await api.upload<{ message: string; undo: string | null; updated: number }>("/sessions/import", file!); setFile(null); onSaved({ message: r.message, undo: r.undo, saved: r.updated }); }
    catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  return (
    <Way id="chats" title="Your old chats" about="The export file from ChatGPT or Claude. Your AI tools read these chats only when you ask.">
      {file ? <div className="space-y-3 text-sm"><p className="[overflow-wrap:anywhere]"><span className="font-medium">{file.name}</span></p>
        <div className="flex flex-wrap gap-2"><Button variant="primary" aria-busy={busy} onClick={() => void save()}>{busy ? "Saving…" : "Save the chats"}</Button>{busy ? null : <Button onClick={() => { setFile(null); setError(""); }}>Cancel</Button>}</div>
        {busy ? <p role="status" className="text-graphite">A large file takes a few minutes. Keep this page open.</p> : null}</div>
        : <PickFile id="chats-file" accept=".zip,.json,application/zip,application/json" onFile={(f) => { setFile(f); setError(""); }}>Choose the file</PickFile>}
      {error ? <Notice tone="error">{error}</Notice> : null}
      <details className="text-sm"><More>How to get the file</More>
        <ul className="list-disc space-y-1 pl-5 text-graphite"><li>ChatGPT: Settings, Data controls, Export data.</li><li>Claude: Settings, Privacy, Export data.</li><li>They email you a link. Choose the ZIP file it gives you, as it is.</li></ul></details>
    </Way>
  );
}

type Report = { id: string | null; refusal: string | null; into: { path: string; name: string; count: number; others: number }[];
  report: { created: Record<string, number>; merged: Record<string, number>; proposed_rules: number; skipped: unknown[] } };
const NOT_OURS = "That isn't a Context Federation file. It ends in .cfcontext.json and comes from Download everything in Settings.";

function OurFile({ onSaved }: { onSaved: (r: Saved) => void }) {
  const [r, setR] = useState<Report | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const read = async (f: File) => {
    setError(""); setR(null);
    if (f.size > 5 * 1024 * 1024) { setError("That file is over 5 MB, which is more than this page can take."); return; }
    try { const bundle: unknown = JSON.parse(await f.text()); setR(await api.post<Report>("/data/import", { bundle })); }
    catch (e) { setError(e instanceof SyntaxError ? NOT_OURS : (e as Error).message); }
  };
  const save = async () => {
    if (busy) return;
    setBusy(true); setError("");
    try { const s = await api.post<Saved>(`/data/apply/${r!.id}`); setR(null); onSaved(s); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  const sum = (o: Record<string, number>) => Object.values(o).reduce((a, b) => a + b, 0);
  const total = r ? sum(r.report.created) : 0, here = r ? sum(r.report.merged) : 0, shared = r?.into.filter((x) => x.others) ?? [];
  return (
    <Way id="files" title="A Context Federation file" about="From Download everything, here or on another server. You see where each part goes before it is saved.">
      {r ? <div className="space-y-3 text-sm">
        {total ? <p>{list(r.into.filter((x) => x.count).map((x) => `${x.count.toLocaleString()} to ${x.name}`)) || plural(total, "connection")}.{here ? ` ${here.toLocaleString()} are here already.` : ""}{r.report.proposed_rules ? ` ${plural(r.report.proposed_rules, "rule")} will wait until you accept ${r.report.proposed_rules === 1 ? "it" : "them"}.` : ""}
          {r.report.skipped.length ? ` ${r.report.skipped.length.toLocaleString()} can't be saved here.` : ""}</p> : <p>{here ? "Everything in this file is here already." : "There is nothing in this file that can be saved here."}</p>}
        {shared.map((x) => <Notice key={x.path}>{plural(x.others, "other person sees", "other people see")} what goes to {x.name}.</Notice>)}
        {r.refusal ? <Notice tone="error">{r.refusal}</Notice> : null}
        <div className="flex flex-wrap gap-2">{total && r.id ? <Button variant="primary" aria-busy={busy} onClick={() => void save()}>{busy ? "Saving…" : "Save them"}</Button> : null}<Button onClick={() => setR(null)}>{total && r.id ? "Cancel" : "Close"}</Button></div>
      </div> : <PickFile id="bundle-file" accept=".json,application/json" onFile={(f) => void read(f)}>Choose the file</PickFile>}
      {error ? <Notice tone="error">{error}</Notice> : null}
    </Way>
  );
}
