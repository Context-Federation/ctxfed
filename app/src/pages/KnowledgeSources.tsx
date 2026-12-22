import { Plus, RefreshCw } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { api, type KnowledgeSourceItem, type SourcesData } from "../api";
import { Button, Confirm, inputCls, spaceName } from "../components/ui";

const when = (iso: string) => new Date(iso).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
const every = (m: number) => (m < 60 ? `Every ${m} minutes` : m === 60 ? "Every hour" : m < 1440 ? `Every ${m / 60} hours` : m === 1440 ? "Every day" : `Every ${m / 1440} days`);
const STATE: Record<KnowledgeSourceItem["state"], { label: string; cls: string }> = {
  active: { label: "Active", cls: "bg-iris-soft text-ink" },
  paused: { label: "Paused", cls: "bg-paper text-graphite" },
  error: { label: "Stopped", cls: "bg-danger/10 text-danger" },
  disabled: { label: "Off", cls: "bg-paper text-graphite" },
};
const KIND: Record<string, string> = { github: "GitHub", linear: "Linear", twenty: "Twenty" };
const TWENTY_OBJECTS = [
  { key: "person", label: "People", hint: "names and job titles only" },
  { key: "opportunity", label: "Opportunities" },
  { key: "note", label: "Notes" },
  { key: "task", label: "Tasks" },
];

// The sources of one space's knowledge library (Knowledge Library §7.4, §7.5): editors and owners see their state, last
// sync and last error, and run or pause them; owners connect and remove them. Hidden from readers.
export function Sources({ space, onNotice, onError, onSynced }: { space: string; onNotice: (m: string) => void; onError: (m: string) => void; onSynced: () => void }) {
  const [data, setData] = useState<SourcesData | null>(null);
  const [adding, setAdding] = useState(false);
  const [keyFor, setKeyFor] = useState<string | null>(null);
  const latest = useRef(0);
  const load = () => {
    const n = ++latest.current;
    api.get<SourcesData>(`/knowledge/sources?space=${encodeURIComponent(space)}`).then((d) => { if (n === latest.current) setData(d); }, () => { if (n === latest.current) setData(null); });
  };
  useEffect(() => { setAdding(false); setKeyFor(null); seen.current = undefined; load(); }, [space]); // eslint-disable-line react-hooks/exhaustive-deps
  // While a source syncs, look again every few seconds; when it finishes, refresh the documents too.
  const running = !!data?.sources.some((s) => s.running);
  const seen = useRef<string | undefined>(undefined);
  useEffect(() => {
    const sig = data ? data.sources.map((s) => `${s.id}:${s.documents}:${s.last_run?.finished_at ?? ""}`).join(",") : undefined;
    if (seen.current !== undefined && sig !== undefined && sig !== seen.current) onSynced();
    if (sig !== undefined) seen.current = sig;
    if (!running) return;
    const t = setTimeout(load, 2500);
    return () => clearTimeout(t);
  }, [data]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!data?.visible) return null;
  const act = async (fn: () => Promise<{ message: string }>) => {
    try { onNotice((await fn()).message); } catch (e) { onError((e as Error).message); }
    load();
  };

  return (
    <section aria-labelledby="sources-h" className="mt-6 rounded-md border border-rule bg-sheet p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="max-w-[65ch]">
          <h2 id="sources-h" className="font-medium">Sources</h2>
          <p className="mt-1 text-sm text-graphite">Keep this space's documents in step with a GitHub repository, Linear or Twenty CRM. Sources only read: nothing is ever written back.</p>
        </div>
        {data.enabled && data.can_manage && !adding ? <Button onClick={() => setAdding(true)}><Plus size={15} aria-hidden />Connect a source</Button> : null}
      </div>
      {!data.enabled ? <p className="mt-3 text-sm text-graphite">{data.message}</p> : null}

      {data.sources.length ? <ul className="mt-3 divide-y divide-rule rounded-md border border-rule">{data.sources.map((s) => {
        const err = s.last_run?.errors[0];
        const st = STATE[s.state];
        const cred = data.kinds.find((k) => k.kind === s.kind)?.credential;
        const usesKey = !!cred && (cred.required || !!s.credential || s.config.private === true);
        const keyGone = usesKey && !s.credential;                    // whoever connected it left: resuming needs a new key
        const word = s.kind === "github" ? "token" : "API key";
        return (
          <li key={s.id} className="px-4 py-3">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <span className="font-medium">{s.name}</span>
              <span className={`rounded px-2 py-0.5 text-[12px] font-medium ${st.cls}`}>{s.running ? "Syncing…" : st.label}</span>
            </div>
            <p className="mt-1 flex flex-wrap gap-x-3 text-[12px] text-graphite" data-dynamic>
              <span>{KIND[s.kind] ?? s.kind}: {s.summary}</span>
              <span>{s.documents} document{s.documents === 1 ? "" : "s"}</span>
              <span>{s.last_ok_at ? <>Last synced <time dateTime={s.last_ok_at}>{when(s.last_ok_at)}</time></> : "Not synced yet"}</span>
              <span>{"every_minutes" in s.schedule ? every(s.schedule.every_minutes) : "Only when you sync it"}</span>
              {s.credential ? <span>{s.credential.account}, connected by {s.credential.owner}</span> : null}
              {s.propose === "on_change" ? <span>Drafts memories for review after each sync</span> : null}
            </p>
            {err ? <p className="mt-1 text-sm text-danger">{err.message}</p>
              : s.last_run && (s.last_run.counts.skipped || s.last_run.counts.failed) ? <p className="mt-1 text-sm text-graphite">Last sync: {s.last_run.counts.skipped + s.last_run.counts.failed} item{s.last_run.counts.skipped + s.last_run.counts.failed === 1 ? "" : "s"} skipped (too large or unreadable).</p> : null}
            <div className="mt-2 flex flex-wrap gap-2">
              <Button disabled={s.running || keyGone} onClick={() => act(() => api.post(`/knowledge/sources/${s.id}/sync`))}><RefreshCw size={14} aria-hidden />Sync now</Button>
              {s.state === "active" ? <Button onClick={() => act(() => api.patch(`/knowledge/sources/${s.id}`, { state: "paused" }))}>Pause</Button>
                : keyGone ? null : <Button onClick={() => act(() => api.patch(`/knowledge/sources/${s.id}`, { state: "active" }))}>Resume</Button>}
              {s.can_manage && usesKey && keyFor !== s.id ? <Button id={`src-key-open-${s.id}`} variant={keyGone ? "primary" : "quiet"} onClick={() => setKeyFor(s.id)}>{keyGone ? `Enter your ${word}` : `Replace ${word}`}</Button> : null}
              {s.can_manage && data.server_proposals ? (s.propose === "on_change"
                ? <Button onClick={() => act(() => api.patch(`/knowledge/sources/${s.id}`, { propose: "manual" }))}>Stop drafting memories</Button>
                : <Button onClick={() => act(() => api.patch(`/knowledge/sources/${s.id}`, { propose: "on_change" }))}>Draft memories after each sync</Button>) : null}
              {data.server_proposals && s.propose !== "off" ? <Button disabled={s.running || !s.documents} onClick={() => act(() => api.post(`/knowledge/sources/${s.id}/draft`))}>Draft now</Button> : null}
              {s.can_manage ? <Confirm title={`Remove ${s.name}?`} action="Remove source" trigger={<Button variant="danger">Remove…</Button>}
                body={<p>Its {s.documents} document{s.documents === 1 ? " is" : "s are"} deleted from this space with their passages, and its saved credential is deleted. Memories that cite them show them as deleted.</p>}
                onConfirm={() => act(async () => { const r = await api.del<{ message: string }>(`/knowledge/sources/${s.id}`); onSynced(); return r; })} /> : null}
            </div>
            {keyFor === s.id ? <SourceKey source={s} word={word} hint={cred?.hint ?? ""} onCancel={() => { setKeyFor(null); setTimeout(() => document.getElementById(`src-key-open-${s.id}`)?.focus()); }}
              onDone={(m) => { setKeyFor(null); onNotice(m); load(); }} /> : null}
          </li>);
      })}</ul> : data.enabled && !adding ? <p className="mt-3 text-sm text-graphite">{data.can_manage ? "None yet." : "None yet. Owners of this space can connect one."}</p> : null}

      {adding ? <AddSource data={data} space={space} onCancel={() => setAdding(false)}
        onDone={(m) => { setAdding(false); onNotice(m); load(); }} /> : null}
    </section>
  );
}

/** A new token or API key for a source: the old one expired, or the person who connected it left. Its documents stay. */
function SourceKey({ source, word, hint, onCancel, onDone }: { source: KnowledgeSourceItem; word: string; hint: string; onCancel: () => void; onDone: (m: string) => void }) {
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => { field.current?.focus(); }, []);
  const submit = async () => {
    if (!key.trim()) { setProblem(`Enter the new ${word}.`); field.current?.focus(); return; }
    setBusy(true);
    try { onDone((await api.patch<{ message: string }>(`/knowledge/sources/${source.id}`, { secret: key.trim() })).message); }
    catch (e) { setProblem((e as Error).message); setBusy(false); }
  };
  return (
    <form noValidate onSubmit={(e) => { e.preventDefault(); void submit(); }} className="mt-3 max-w-[65ch] border-t border-rule pt-3">
      <label className="text-sm font-medium">New {word} for {source.name}
        <input ref={field} type="password" value={key} onChange={(e) => { setKey(e.target.value); setProblem(""); }} autoComplete="off" aria-invalid={!!problem} aria-describedby={`src-new-key-${source.id}`} className={`${inputCls} mt-1`} /></label>
      <p id={`src-new-key-${source.id}`} className="mt-1 text-sm text-graphite">{hint} It is checked first, then {source.credential ? "it replaces the saved one" : "saved"} encrypted and used for every sync from now on. The documents stay.</p>
      {problem ? <p role="alert" className="mt-2 text-sm text-danger">{problem}</p> : null}
      <div className="mt-3 flex flex-wrap gap-2">
        <Button variant="primary" type="submit" disabled={busy}>{busy ? "Checking…" : `Save ${word}`}</Button>
        <Button type="button" onClick={onCancel}>Cancel</Button>
      </div>
    </form>
  );
}

function AddSource({ data, space, onCancel, onDone }: { data: SourcesData; space: string; onCancel: () => void; onDone: (m: string) => void }) {
  const [kind, setKind] = useState(data.kinds[0]?.kind ?? "github");
  const [f, setF] = useState({ repo: "", ref: "", include: "", token: "", key: "", teams: "", projects: "", base: "", every: "360" });
  const [objects, setObjects] = useState<string[]>(TWENTY_OBJECTS.map((o) => o.key));
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => { setF({ ...f, [k]: e.target.value }); setProblem(""); };
  const lines = (s: string) => s.split(/[\n,]/).map((x) => x.trim()).filter(Boolean);
  const cred = data.kinds.find((k) => k.kind === kind)?.credential;
  const submit = async () => {
    if (kind === "github" && !f.repo.trim()) { setProblem("Enter the repository, as owner/repo."); return; }
    if (kind === "linear" && (!f.key.trim() || (!f.teams.trim() && !f.projects.trim()))) { setProblem("Enter the API key and at least one team or project."); return; }
    if (kind === "twenty" && (!f.base.trim() || !f.key.trim())) { setProblem("Enter the workspace's address and an API key."); return; }
    setBusy(true);
    try {
      const config = kind === "github" ? { repo: f.repo.trim(), ...(f.ref.trim() ? { ref: f.ref.trim() } : {}), ...(lines(f.include).length ? { include: lines(f.include) } : {}) }
        : kind === "twenty" ? { base_url: f.base.trim(), objects: ["company", ...objects] }
        : { teams: lines(f.teams), projects: lines(f.projects) };
      const r = await api.post<{ message: string }>("/knowledge/sources", { space, kind, config, every_minutes: f.every === "manual" ? null : Number(f.every),
        ...(kind === "github" ? (f.token.trim() ? { secret: f.token.trim() } : {}) : { secret: f.key.trim() }) });
      onDone(r.message);
    } catch (e) { setProblem((e as Error).message); }
    finally { setBusy(false); }
  };
  return (
    <form noValidate onSubmit={(e) => { e.preventDefault(); void submit(); }} className="mt-4 border-t border-rule pt-4">
      <p className="font-medium">Connect a source</p>
      <p className="mt-1 text-sm text-graphite">Everyone who can read {spaceName(space)} ({data.members} {data.members === 1 ? "person" : "people"}) will be able to read what it brings in, through their AI tools.</p>
      <div className="mt-3 grid gap-3 sm:grid-cols-2">
        <label className="text-sm font-medium">Kind<select value={kind} onChange={(e) => { setKind(e.target.value); setProblem(""); }} className={`${inputCls} mt-1`}>
          {data.kinds.map((k) => <option key={k.kind} value={k.kind}>{k.label}</option>)}</select></label>
        <label className="text-sm font-medium">Sync<select value={f.every} onChange={set("every")} className={`${inputCls} mt-1`}>
          {(data.schedules ?? []).map((m) => <option key={m} value={m}>{every(m)}</option>)}<option value="manual">Only when I sync it</option></select></label>
        {kind === "github" ? <>
          <label className="text-sm font-medium">Repository<input value={f.repo} onChange={set("repo")} placeholder="owner/repo" autoComplete="off" className={`${inputCls} mt-1`} /></label>
          <label className="text-sm font-medium">Branch <span className="font-normal text-graphite">(optional)</span><input value={f.ref} onChange={set("ref")} placeholder="The default branch" autoComplete="off" className={`${inputCls} mt-1`} /></label>
          <div className="sm:col-span-2"><label className="text-sm font-medium">Files <span className="font-normal text-graphite">(optional, one pattern a line)</span>
            <textarea value={f.include} onChange={set("include")} rows={3} placeholder={"README*\nAGENTS.md\ndocs/**/*.md"} aria-describedby="src-files-hint" className={`${inputCls} mt-1 font-mono text-[13px]`} /></label>
            <p id="src-files-hint" className="mt-1 text-sm text-graphite">Leave empty for READMEs, AGENTS.md and CLAUDE.md files, and Markdown under docs/, adr/ and rfc/.</p></div>
          <div className="sm:col-span-2"><label className="text-sm font-medium">Token <span className="font-normal text-graphite">(private repositories only)</span>
            <input type="password" value={f.token} onChange={set("token")} autoComplete="off" aria-describedby="src-token-hint" className={`${inputCls} mt-1`} /></label>
            <p id="src-token-hint" className="mt-1 text-sm text-graphite">{cred?.hint}</p></div>
        </> : kind === "twenty" ? <>
          <div className="sm:col-span-2"><label className="text-sm font-medium">Workspace address<input value={f.base} onChange={set("base")} placeholder="https://crm.example.com" autoComplete="off" inputMode="url" aria-describedby="src-base-hint" className={`${inputCls} mt-1`} /></label>
            <p id="src-base-hint" className="mt-1 text-sm text-graphite">The address you open Twenty at. For Twenty's cloud, use https://api.twenty.com.</p></div>
          <fieldset className="sm:col-span-2"><legend className="text-sm font-medium">What to read <span className="font-normal text-graphite">(one document per company, with these in it)</span></legend>
            <div className="mt-1 flex flex-wrap gap-x-4 gap-y-2">{TWENTY_OBJECTS.map((o) => (
              <label key={o.key} className="flex min-h-11 items-center gap-2 text-sm"><input type="checkbox" checked={objects.includes(o.key)}
                onChange={(e) => setObjects(e.target.checked ? [...objects, o.key] : objects.filter((x) => x !== o.key))} />{o.label}{o.hint ? <span className="text-graphite">({o.hint})</span> : null}</label>))}</div>
            <p className="mt-1 text-sm text-graphite">Email addresses and phone numbers are never read into documents.</p></fieldset>
          <div className="sm:col-span-2"><label className="text-sm font-medium">API key<input type="password" value={f.key} onChange={set("key")} autoComplete="off" aria-describedby="src-tkey-hint" className={`${inputCls} mt-1`} /></label>
            <p id="src-tkey-hint" className="mt-1 text-sm text-graphite">{cred?.hint}</p></div>
        </> : <>
          <label className="text-sm font-medium">Teams<input value={f.teams} onChange={set("teams")} placeholder="ENG, OPS" autoComplete="off" className={`${inputCls} mt-1`} /></label>
          <label className="text-sm font-medium">Projects <span className="font-normal text-graphite">(optional)</span><input value={f.projects} onChange={set("projects")} placeholder="Project names" autoComplete="off" className={`${inputCls} mt-1`} /></label>
          <div className="sm:col-span-2"><label className="text-sm font-medium">API key<input type="password" value={f.key} onChange={set("key")} autoComplete="off" aria-describedby="src-key-hint" className={`${inputCls} mt-1`} /></label>
            <p id="src-key-hint" className="mt-1 text-sm text-graphite">{cred?.hint} Issues, projects and their documents are read; canceled issues are left out.</p></div>
        </>}
      </div>
      {problem ? <p role="alert" className="mt-3 text-sm text-danger">{problem}</p> : null}
      <p className="mt-3 text-[12px] text-graphite">The token or key is stored encrypted and never shown again. Secrets inside documents are replaced with [REDACTED] before they're stored.</p>
      <div className="mt-3 flex flex-wrap gap-2">
        <Button variant="primary" type="submit" disabled={busy}>{busy ? "Checking…" : "Connect source"}</Button>
        <Button type="button" onClick={onCancel}>Cancel</Button>
      </div>
    </form>
  );
}
