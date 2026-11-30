import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { api, kindName, type Me } from "../api";
import { Button, CopyField, inputCls, KindMark, Notice, Section } from "../components/ui";

const n = (x: number) => x.toLocaleString();

export function Settings({ me, onChange }: { me: Me; onChange: () => void }) {
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const say = (m: string, isError = false) => { setNotice(isError ? "" : m); setError(isError ? m : ""); window.scrollTo({ top: 0 }); };
  useEffect(() => { if (location.hash) document.getElementById(location.hash.slice(1))?.scrollIntoView(); }, []);
  return (
    <div>
      <h1 className="text-[28px] font-semibold tracking-tight">Settings</h1>
      <p className="mt-1 text-graphite">Signed in as {me.email ?? me.user}.</p>
      <div className="mt-4" aria-live="polite">{notice ? <Notice>{notice}</Notice> : null}{error ? <Notice tone="error">{error}</Notice> : null}</div>
      {me.features.includes("plan") ? <Plan /> : null}
      <BringIn say={say} onChange={onChange} />
      <Files say={say} onChange={onChange} />
      <DeleteAccount />
    </div>
  );
}

function Plan() {
  return (
    <Section id="plan" title="Plan and billing" description="Your plan, what you use, and payment are on the Billing page.">
      <Link to="/billing" className="inline-flex min-h-11 items-center rounded-md border border-rule bg-sheet px-4 text-sm font-medium hover:border-graphite lg:min-h-9">Open Billing</Link>
    </Section>
  );
}

type Preview = { id: string; tool: string; memories: { kind: string; text: string }[]; entities: { label: string; type: string }[]; links: number; warnings: string[] };

function BringIn({ say, onChange }: { say: (m: string, e?: boolean) => void; onChange: () => void }) {
  const [prompts, setPrompts] = useState<{ paste: string; connected: string } | null>(null);
  const [tool, setTool] = useState("");
  const [text, setText] = useState(() => { try { return sessionStorage.getItem("cf-paste") ?? ""; } catch { return ""; } });
  const [preview, setPreview] = useState<Preview | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => { api.get<{ paste: string; connected: string }>("/data/prompts").then(setPrompts, () => undefined); }, []);
  useEffect(() => { try { sessionStorage.setItem("cf-paste", text); } catch { /* storage off */ } }, [text]);

  const check = async () => {
    setError("");
    if (!text.trim()) { setError("Paste the AI's answer first."); return; }
    setBusy(true);
    try { setPreview(await api.post<Preview>("/data/paste", { text, tool })); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  const save = async () => {
    setBusy(true);
    try { const r = await api.post<{ message: string }>(`/data/apply/${preview!.id}`); setPreview(null); setText(""); say(r.message); onChange(); }
    catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  const groups = preview ? [...new Set(preview.memories.map((m) => m.kind))] : [];

  return (
    <Section id="import" title="Bring your context from another AI" description="ChatGPT, Claude and Gemini already know things about you. Ask one to write it out, check it here, and save it.">
      {preview ? (
        <div className="rounded-md border border-rule bg-sheet p-4">
          <p className="font-medium">From {preview.tool}: nothing is saved yet.</p>
          <p className="text-sm text-graphite">Read it through: anything wrong here would reach every AI tool you connect. It all goes to your personal space; rules wait in Review.</p>
          {preview.warnings.map((w) => <div key={w} className="mt-3"><Notice tone="error">{w}</Notice></div>)}
          {groups.map((k) => (
            <div key={k} className="mt-4"><KindMark kind={k} label={`${kindName(k)} (${preview.memories.filter((m) => m.kind === k).length})`} />
              <ul className="mt-1 space-y-1 pl-4 font-serif text-[16px]">{preview.memories.filter((m) => m.kind === k).slice(0, 50).map((m, i) => <li key={i} className="list-disc">{m.text}</li>)}</ul></div>))}
          {preview.entities.length ? <p className="mt-4 text-sm"><span className="font-medium">People, projects and things ({preview.entities.length}):</span> <span className="text-graphite">{preview.entities.slice(0, 40).map((e) => e.label).join(", ")}</span></p> : null}
          {error ? <div className="mt-3"><Notice tone="error">{error}</Notice></div> : null}
          <div className="mt-4 flex gap-2"><Button variant="primary" onClick={save} aria-busy={busy}>{busy ? "Saving…" : "Save all of it"}</Button><Button onClick={() => setPreview(null)}>Back to editing</Button></div>
        </div>
      ) : (
        <ol className="space-y-6 rounded-md border border-rule bg-sheet p-4 text-sm">
          <li><p className="font-medium">1. Copy this prompt into ChatGPT, Claude, Gemini or any other assistant.</p>{prompts ? <CopyField id="paste-prompt" value={prompts.paste} label="Prompt" multiline /> : null}</li>
          <li>
            <p className="font-medium">2. Paste its whole answer here.</p>
            <label htmlFor="paste-tool" className="mt-3 block text-sm">Which AI did it come from?</label>
            <input id="paste-tool" value={tool} onChange={(e) => setTool(e.target.value)} maxLength={40} placeholder="e.g. ChatGPT" className={`mt-1 ${inputCls}`} />
            <label htmlFor="paste-text" className="mt-3 block text-sm">Its answer</label>
            <textarea id="paste-text" value={text} onChange={(e) => setText(e.target.value)} rows={8} aria-invalid={!!error}
              className={`mt-1 ${inputCls} font-mono text-[13px] ${error ? "border-danger" : ""}`} />
            {error ? <p className="mt-1 text-[13px] text-danger">{error}</p> : null}
          </li>
          <li><p className="font-medium">3. Check it before anything is saved.</p><Button variant="primary" className="mt-2" onClick={check} aria-busy={busy}>{busy ? "Reading…" : "Show me what it found"}</Button></li>
          {prompts ? <li><details><summary className="flex min-h-11 cursor-pointer items-center text-graphite">Already connected that AI to Context Federation? It can save straight here instead.</summary>
            <CopyField id="connected-prompt" value={prompts.connected} label="Prompt for a connected AI" multiline /></details></li> : null}
        </ol>
      )}
    </Section>
  );
}

function Files({ say, onChange }: { say: (m: string, e?: boolean) => void; onChange: () => void }) {
  const [report, setReport] = useState<{ id: string | null; refusal: string | null; report: { created: Record<string, number>; merged: Record<string, number>; proposed_rules: number; skipped: unknown[] } } | null>(null);
  const [error, setError] = useState("");
  const read = async (f: File | undefined) => {
    setError(""); setReport(null);
    if (!f) return;
    if (f.size > 5 * 1024 * 1024) { setError("That file is over 5 MB."); return; }
    try { const bundle = JSON.parse(await f.text()); setReport(await api.post("/data/import", { bundle })); }
    catch (e) { setError(e instanceof SyntaxError ? "That isn't a .cfcontext.json file (it isn't JSON)." : (e as Error).message); }
  };
  const apply = async () => {
    try { const r = await api.post<{ message: string }>(`/data/apply/${report!.id}`); setReport(null); say(r.message); onChange(); } catch (e) { setError((e as Error).message); }
  };
  const sum = (o: Record<string, number>) => Object.values(o).reduce((a, b) => a + b, 0);
  return (
    <Section id="files" title="Export and import" description="Everything you can read, as one .cfcontext.json file in the open format. Any Context Federation server, including one you host yourself, can import it.">
      <div className="flex flex-col gap-4 rounded-md border border-rule bg-sheet p-4">
        <div><a href="/api/v1/data/export" className="inline-flex min-h-11 items-center rounded-md border border-rule px-4 text-sm font-medium hover:border-graphite sm:min-h-9" download>Download everything</a></div>
        <div>
          <label htmlFor="bundle-file" className="text-sm font-medium">Import a file</label>
          <p className="text-[13px] text-graphite">You'll see what it would change first. Importing the same file twice changes nothing; rules arrive unconfirmed.</p>
          <input id="bundle-file" type="file" accept=".json,application/json" onChange={(e) => read(e.target.files?.[0])} className="mt-2 block text-sm" />
        </div>
        {report ? <div className="rounded-md bg-paper p-3 text-sm">
          <p>Importing would add {sum(report.report.created)} new items{sum(report.report.merged) ? `, and ${sum(report.report.merged)} are already here` : ""}{report.report.proposed_rules ? `; ${report.report.proposed_rules} rules would wait in Review` : ""}.</p>
          {report.refusal ? <p className="mt-2 text-danger">{report.refusal}</p> : <div className="mt-3 flex gap-2"><Button variant="primary" onClick={apply}>Import it</Button><Button onClick={() => setReport(null)}>Cancel</Button></div>}
        </div> : null}
        {error ? <Notice tone="error">{error}</Notice> : null}
      </div>
    </Section>
  );
}

function DeleteAccount() {
  const [info, setInfo] = useState<{ confirmWord: string; blockers: string[] } | null>(null);
  const [word, setWord] = useState("");
  const [error, setError] = useState("");
  const [done, setDone] = useState("");
  const [open, setOpen] = useState(false);
  useEffect(() => { if (open && !info) api.get<{ confirmWord: string; blockers: string[] }>("/account/deletion").then(setInfo, (e: Error) => setError(e.message)); }, [open, info]);
  const del = async () => {
    setError("");
    try { const r = await api.post<{ message: string }>("/account/delete", { confirm: word }); setDone(r.message); setTimeout(() => { location.href = "/"; }, 2500); }
    catch (e) { setError((e as Error).message); }
  };
  if (done) return <Section title="Account deleted"><Notice>{done}</Notice></Section>;
  return (
    <Section id="delete" title="Delete your account">
      <details onToggle={(e) => setOpen((e.target as HTMLDetailsElement).open)} className="rounded-md border border-rule bg-sheet px-4">
        <summary className="flex min-h-12 cursor-pointer items-center text-sm font-medium text-danger">Delete your account and everything in it</summary>
        <div className="space-y-3 pb-4 text-sm">
          <p>This deletes your personal spaces and everything in them, shared spaces where you're the only member, and disconnects every tool. What you wrote in shared spaces with other members stays there. It can't be undone, so <a href="/api/v1/data/export" className="text-iris underline">download everything</a> first.</p>
          {info?.blockers.map((b) => <Notice key={b} tone="error">You're the only owner of {b}, which others use. Make someone else an owner on the Spaces page first.</Notice>)}
          {info ? <>
            <label htmlFor="del-word" className="block font-medium">Type <span className="font-mono">{info.confirmWord}</span> to confirm</label>
            <input id="del-word" value={word} onChange={(e) => setWord(e.target.value)} autoComplete="off" className={inputCls} />
            <Button variant="danger" onClick={del}>Delete my account</Button></> : null}
          {error ? <Notice tone="error">{error}</Notice> : null}
        </div>
      </details>
    </Section>
  );
}
