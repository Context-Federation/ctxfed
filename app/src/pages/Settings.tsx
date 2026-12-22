import { useEffect, useState } from "react";
import { Link, Navigate, useLocation } from "react-router-dom";
import { api, kindName, type Me } from "../api";
import { Button, CopyField, inputCls, KindMark, Notice, plural, Section } from "../components/ui";
import { sharing } from "../components/Layout";
import { useMessages } from "../components/Messages";
import { Back, Row, Rows } from "../components/Nav";
import { More } from "../components/SpacePicker";

const h1 = "text-[28px] font-semibold tracking-tight";
/** Where the parts of the old one-page Settings went: links to them keep working. */
const OLD: Record<string, string> = { "#import": "/settings/import", "#files": "/settings/import#files", "#delete": "/settings/delete", "#plan": "/billing" };

/** Everything that isn't your context itself: one row each, one page each. */
export function Settings({ me }: { me: Me }) {
  const { hash } = useLocation();
  if (OLD[hash] && (hash !== "#plan" || me.features.includes("plan"))) return <Navigate replace to={OLD[hash]} />;
  return (
    <div>
      <h1 className={h1}>Settings</h1>
      <div className="mt-4 flex items-center justify-between gap-3">
        <p className="min-w-0 text-[15px]"><span className="block truncate font-medium">{me.label}</span>{me.email ? <span className="block truncate text-sm text-graphite">{me.email}</span> : null}</p>
        <form method="post" action="/logout" className="shrink-0"><input type="hidden" name="csrf" value={me.csrf} /><Button type="submit">Sign out</Button></form>
      </div>
      <div className="mt-6 space-y-6">
        <Rows>
          {(me.invitations ?? []).map((i) => <Row key={i.space} to="/spaces" title={`Invitation to ${i.space}`}>From {i.invited_by}</Row>)}
          {sharing(me) ? null : <Row to="/spaces" title="Share with other people">Create a space for a family, a team or a company</Row>}
          {me.features.includes("plan") ? <Row to="/billing" title="Billing">Your plan, what you use, and payment</Row> : null}
          {me.features.includes("team") ? <Row to="/team" title="Team">Who has a seat. A seat does not add someone to a space.</Row> : null}
          <Row to="/settings/import" title="Bring things in">From ChatGPT, Claude, Gemini or a file</Row>
          <Row href="/api/v1/data/export" download title="Download everything">One file that any Context Federation server can read</Row>
          {me.admin ? <Row to="/admin" title="Admin">The people on this server, and how it is doing</Row> : null}
        </Rows>
        {me.links.length ? <Rows>{me.links.map((l) => <Row key={l.href} href={l.href} title={l.label} />)}</Rows> : null}
        <Rows><Row to="/settings/delete" title="Delete account" danger /></Rows>
      </div>
    </div>
  );
}

/** What other AI tools know, or a file, into Personal: checked by the person before anything is saved. */
export function BringIn({ onChange }: { onChange: () => void }) {
  const { setNotice } = useMessages(), { hash } = useLocation();
  useEffect(() => { if (hash) document.getElementById(hash.slice(1))?.scrollIntoView(); }, [hash]);
  return (
    <div>
      <Back to="/settings">Settings</Back>
      <h1 className={h1}>Bring things in</h1>
      <p className="mt-1 max-w-[65ch] text-graphite">Nothing is saved until you have checked it. It all goes to Personal: only you can see it.</p>
      <Paste say={setNotice} onChange={onChange} />
      <Files say={setNotice} onChange={onChange} />
    </div>
  );
}

type Preview = { id: string; tool: string; memories: { kind: string; text: string }[]; entities: { label: string; type: string }[]; links: number; warnings: string[] };

function Paste({ say, onChange }: { say: (m: string) => void; onChange: () => void }) {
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
    if (!text.trim()) { setError("Paste its answer first."); return; }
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
    <Section id="import" title="Copy what ChatGPT, Claude or Gemini already knows">
      {preview ? (
        <div className="rounded-md border border-rule bg-sheet p-4">
          <p className="font-medium">From {preview.tool}: nothing is saved yet.</p>
          <p className="text-sm text-graphite">Read it through: anything wrong here would reach every AI tool you connect. Rules wait on Home until you accept them.</p>
          {preview.warnings.map((w) => <div key={w} className="mt-3"><Notice tone="error">{w}</Notice></div>)}
          {groups.map((k) => (
            <div key={k} className="mt-4"><KindMark kind={k} label={`${kindName(k)} (${preview.memories.filter((m) => m.kind === k).length})`} />
              <ul className="mt-1 space-y-1 pl-4 font-serif text-[16px]">{preview.memories.filter((m) => m.kind === k).slice(0, 50).map((m, i) => <li key={i} className="list-disc">{m.text}</li>)}</ul></div>))}
          {preview.entities.length ? <p className="mt-4 text-sm"><span className="font-medium">People and projects ({preview.entities.length}):</span> <span className="text-graphite">{preview.entities.slice(0, 40).map((e) => e.label).join(", ")}</span></p> : null}
          {error ? <div className="mt-3"><Notice tone="error">{error}</Notice></div> : null}
          <div className="mt-4 flex flex-wrap gap-2"><Button variant="primary" onClick={save} aria-busy={busy}>{busy ? "Saving…" : "Save all of it"}</Button><Button onClick={() => setPreview(null)}>Back to editing</Button></div>
        </div>
      ) : (
        <ol className="space-y-6 rounded-md border border-rule bg-sheet p-4 text-sm">
          <li><p className="font-medium">1. Copy this question into ChatGPT, Claude, Gemini or another assistant.</p>{prompts ? <CopyField id="paste-prompt" value={prompts.paste} label="Question" multiline /> : null}</li>
          <li>
            <p className="font-medium">2. Paste its whole answer here.</p>
            <label htmlFor="paste-tool" className="mt-3 block text-sm">Where did it come from?</label>
            <input id="paste-tool" value={tool} onChange={(e) => setTool(e.target.value)} maxLength={40} placeholder="e.g. ChatGPT" className={`mt-1 ${inputCls}`} />
            <label htmlFor="paste-text" className="mt-3 block text-sm">Its answer</label>
            <textarea id="paste-text" value={text} onChange={(e) => setText(e.target.value)} rows={8} aria-invalid={!!error}
              className={`mt-1 ${inputCls} font-mono text-[13px] ${error ? "border-danger" : ""}`} />
            {error ? <p className="mt-1 text-[13px] text-danger">{error}</p> : null}
          </li>
          <li><p className="font-medium">3. Check it before anything is saved.</p><Button variant="primary" className="mt-2" onClick={check} aria-busy={busy}>{busy ? "Reading…" : "Show me what it found"}</Button></li>
          {prompts ? <li><details><More>Is it one of your AI tools here already? Then it can save by itself</More>
            <CopyField id="connected-prompt" value={prompts.connected} label="Question for a connected AI tool" multiline /></details></li> : null}
        </ol>
      )}
    </Section>
  );
}

function Files({ say, onChange }: { say: (m: string) => void; onChange: () => void }) {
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
    <Section id="files" title="From a file" description="A .cfcontext.json file, from Download everything here or on another Context Federation server.">
      <div className="flex flex-col gap-4 rounded-md border border-rule bg-sheet p-4">
        <div>
          <label htmlFor="bundle-file" className="text-sm font-medium">Choose the file</label>
          <input id="bundle-file" type="file" accept=".json,application/json" onChange={(e) => read(e.target.files?.[0])} className="mt-2 block min-h-11 w-full text-sm file:mr-3 file:min-h-11 file:rounded-md file:border file:border-solid file:border-rule file:bg-sheet file:px-4 file:font-medium" />
        </div>
        {report ? <div className="rounded-md bg-paper p-3 text-sm">
          <p>This adds {plural(sum(report.report.created), "thing")}{sum(report.report.merged) ? `. ${sum(report.report.merged)} are already here` : ""}{report.report.proposed_rules ? `. ${plural(report.report.proposed_rules, "rule")} will wait until you accept ${report.report.proposed_rules === 1 ? "it" : "them"}` : ""}.</p>
          {report.refusal ? <p className="mt-2 text-danger">{report.refusal}</p> : <div className="mt-3 flex gap-2"><Button variant="primary" onClick={apply}>Add it</Button><Button onClick={() => setReport(null)}>Cancel</Button></div>}
        </div> : null}
        {error ? <Notice tone="error">{error}</Notice> : null}
      </div>
    </Section>
  );
}

/** Its own page: what goes, what stays, and the word to type. */
export function DeleteAccount({ me }: { me: Me }) {
  const [info, setInfo] = useState<{ confirmWord: string; blockers: string[] } | null>(null);
  const [word, setWord] = useState("");
  const [error, setError] = useState("");
  const [done, setDone] = useState("");
  useEffect(() => { api.get<{ confirmWord: string; blockers: string[] }>("/account/deletion").then(setInfo, (e: Error) => setError(e.message)); }, []);
  const del = async () => {
    setError("");
    try { const r = await api.post<{ message: string }>("/account/delete", { confirm: word }); setDone(r.message); setTimeout(() => { location.href = "/"; }, 2500); }
    catch (e) { setError((e as Error).message); }
  };
  if (done) return <div><h1 className={h1}>Account deleted</h1><div className="mt-4"><Notice>{done}</Notice></div></div>;
  return (
    <div>
      <Back to="/settings">Settings</Back>
      <h1 className={h1}>Delete account</h1>
      <div className="mt-4 max-w-[60ch] space-y-4 text-[15px]">
        <p>{sharing(me) ? "This deletes Personal and everything in it, and every space where you are the only person. It disconnects your AI tools. What you saved in a space with other people stays there." : "This deletes everything you saved here and disconnects your AI tools."}</p>
        <p>It can't be undone. <a href="/api/v1/data/export" className="text-iris underline" download>Download everything</a> first.</p>
        {info?.blockers.map((b) => <Notice key={b} tone="error">You are the only owner of {b}, and others use it. <Link to={`/spaces/${b}`} className="font-medium underline">Make someone else an owner</Link> first.</Notice>)}
        {info ? <form noValidate onSubmit={(e) => { e.preventDefault(); void del(); }} className="space-y-3 pt-2">
          <label htmlFor="del-word" className="block font-medium">Type <span className="font-mono">{info.confirmWord}</span> to confirm</label>
          <input id="del-word" value={word} onChange={(e) => setWord(e.target.value)} autoComplete="off" className={inputCls} />
          <Button variant="danger" type="submit">Delete my account</Button></form> : null}
        {error ? <Notice tone="error">{error}</Notice> : null}
      </div>
    </div>
  );
}
