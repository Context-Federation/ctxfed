import { ChevronRight, Download, Laptop, Upload } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { api, type LibDevice, type Me, type SessionEntry, type SessionInfo } from "../api";
import { Button, Confirm, CopyField, inputCls, LoadError, Notice, Section, Sheet, spaceName } from "../components/ui";
import { useMessages } from "../components/Messages";

const TOOL: Record<string, string> = { "claude-code": "Claude Code", codex: "Codex", "gemini-cli": "Gemini CLI", chatgpt: "ChatGPT", claude: "Claude", gemini: "Gemini", cursor: "Cursor", "copilot-cli": "Copilot CLI", opencode: "OpenCode" };
const toolName = (t: string) => TOOL[t] ?? t;
const when = (iso: string) => new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
const mb = (b: number) => (b < 1e6 ? `${Math.max(1, Math.round(b / 1e3))} KB` : `${(b / 1e6).toFixed(1)} MB`);
const where = (s: SessionInfo) => s.workspace?.repo?.replace(/^https?:\/\//, "") || s.workspace?.cwd || null;

// The chat library: every session from your AI tools, on every computer. Kept apart from your context.
export function Chats({ me }: { me: Me }) {
  const [data, setData] = useState<{ sessions: SessionInfo[]; next_cursor: string | null; usage: { sessions: number; bytes: number; archive_bytes: number }; archives: boolean } | null>(null);
  const [devices, setDevices] = useState<LibDevice[] | null>(null);
  const [q, setQ] = useState(""); const [tool, setTool] = useState("");
  const [open, setOpen] = useState<string | null>(() => location.pathname.match(/\/sessions\/(ses_[A-Za-z0-9]+)/)?.[1] ?? null);
  const { setNotice, setError } = useMessages(); const [failed, setFailed] = useState("");
  const load = () => {
    const p = new URLSearchParams({ ...(q ? { q } : {}), ...(tool ? { tool } : {}) });
    api.get<NonNullable<typeof data>>(`/sessions?${p}`).then((d) => { setData(d); setFailed(""); }, (e: Error) => setFailed(e.message));
    api.get<{ devices: LibDevice[] }>("/devices").then((d) => setDevices(d.devices), () => setDevices([]));
  };
  useEffect(() => { const t = setTimeout(load, 250); return () => clearTimeout(t); }, [q, tool]); // eslint-disable-line react-hooks/exhaustive-deps
  const more = async () => { if (!data?.next_cursor) return; const p = new URLSearchParams({ cursor: data.next_cursor, ...(q ? { q } : {}), ...(tool ? { tool } : {}) });
    const r = await api.get<NonNullable<typeof data>>(`/sessions?${p}`); setData({ ...r, sessions: [...data.sessions, ...r.sessions] }); };
  const empty = data && !data.sessions.length && !q && !tool;
  const tools = [...new Set(data?.sessions.map((s) => s.source.tool) ?? [])];

  return (
    <div>
      <h1 className="text-[28px] font-semibold tracking-tight">Chats</h1>
      <p className="mt-1 max-w-[65ch] text-graphite">Your sessions with AI tools, from every computer, in one place: read them, resume them in the same tool, or hand them over to another one. They're kept apart from your context; AI tools only read them when you ask.</p>
      {failed ? <div className="mt-4"><LoadError message={failed} retry={() => void load()} /></div> : null}

      {empty ? <AddComputer me={me} onDone={load} first /> : null}

      {data && !empty ? <>
        <div className="mt-6 flex flex-col gap-3 sm:flex-row sm:items-end">
          <label className="flex-1 text-sm font-medium">Search<input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Title, folder or repo" className={`${inputCls} mt-1`} /></label>
          <label className="text-sm font-medium sm:w-48">Tool<select value={tool} onChange={(e) => setTool(e.target.value)} className={`${inputCls} mt-1`}>
            <option value="">All tools</option>{[...new Set([...tools, ...(tool ? [tool] : [])])].map((t) => <option key={t} value={t}>{toolName(t)}</option>)}</select></label>
        </div>
        <p className="mt-3 text-[13px] text-graphite">{data.usage.sessions} sessions · {mb(data.usage.bytes)}{data.usage.archive_bytes ? ` · ${mb(data.usage.archive_bytes)} of original files` : ""}</p>
        {data.sessions.length ? <ul className="mt-2 divide-y divide-rule rounded-md border border-rule bg-sheet">{data.sessions.map((s) => (
          <li key={s.id}><button onClick={() => setOpen(s.id)} className="group grid w-full grid-cols-[1fr_20px] gap-1 px-4 py-4 text-left hover:bg-paper/60">
            <span className="min-w-0">
              <span className="block truncate font-medium group-hover:text-iris">{s.title || "Untitled session"}</span>
              <span className="mt-1 flex flex-wrap gap-x-3 text-[12px] text-graphite">
                <span className="font-medium text-ink">{toolName(s.source.tool)}</span>
                {where(s) ? <span className="max-w-[40ch] truncate">{where(s)}</span> : null}
                {s.devices?.[0] ? <span>{s.devices.map((d) => d.label).join(", ")}</span> : null}
                <span>{when(s.updated_at)}</span>{!s.space.startsWith("~") ? <span>{spaceName(s.space)}</span> : null}
              </span>
            </span>
            <ChevronRight size={18} aria-hidden className="self-center text-graphite group-hover:text-iris" />
          </button></li>))}</ul>
          : <p className="mt-4 rounded-md border border-rule bg-sheet px-4 py-6 text-sm text-graphite">No sessions match.</p>}
        {data.next_cursor ? <div className="mt-4"><Button onClick={more}>Show older</Button></div> : null}
      </> : data === null ? <div aria-busy className="mt-6 h-40 rounded-md bg-sheet" /> : null}

      <Section id="computers" title="Your computers" description="Each computer sends the sessions of the tools you turn on, every few minutes. Secrets are replaced before anything leaves the computer.">
        {devices?.length ? <ul className="mb-4 divide-y divide-rule rounded-md border border-rule bg-sheet">{devices.map((d) => (
          <li key={d.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
            <span className="flex items-center gap-3"><Laptop size={18} aria-hidden className="text-graphite" /><span><span className="font-medium">{d.label}</span>
              <span data-dynamic className="block text-[13px] text-graphite">{d.last_seen ? `Last sent ${when(d.last_seen)}` : "Hasn't sent anything yet"} · saves to {d.spaces.map(spaceName).join(", ")}</span></span></span>
            <Confirm title={`Remove ${d.label}?`} action="Remove" onConfirm={async () => { try { const r = await api.del<{ message: string }>(`/devices/${d.id}`); setNotice(r.message); load(); } catch (e) { setError((e as Error).message); } }}
              body={<p>It stops sending sessions. What it already sent stays in your library.</p>} trigger={<Button>Remove…</Button>} />
          </li>))}</ul> : null}
        {!empty ? <AddComputer me={me} onDone={load} /> : null}
      </Section>

      <Section id="import" title="Import from ChatGPT or Claude" description="Upload the export from ChatGPT (Settings, Data controls, Export) or Claude (Settings, Privacy, Export). The ZIP or the conversations.json inside it both work. Temporary chats are skipped.">
        <ImportExport me={me} onDone={(m) => { setNotice(m); load(); }} onError={setError} />
      </Section>

      {open ? <SessionSheet id={open} onClose={() => { setOpen(null); if (location.pathname.includes("/sessions/")) history.replaceState(null, "", "/app/chats"); }}
        onDeleted={(m) => { setOpen(null); setNotice(m); load(); }} /> : null}
    </div>
  );
}

function AddComputer({ me, onDone, first = false }: { me: Me; onDone: () => void; first?: boolean }) {
  const [label, setLabel] = useState(""); const [space, setSpace] = useState("~");
  const [made, setMade] = useState<{ command: string; key: string } | null>(null); const [error, setError] = useState("");
  const writable = me.spaces.filter((s) => s.writable);
  const create = async () => {
    setError("");
    try { const r = await api.post<{ command: string; key: string }>("/devices", { label: label || "My computer", spaces: [space] }); setMade(r); onDone(); } catch (e) { setError((e as Error).message); }
  };
  return (
    <div className={`rounded-md border border-rule bg-sheet p-4 ${first ? "mt-6" : ""}`}>
      {first ? <><p className="font-medium">Add your first computer</p><p className="mt-1 text-sm text-graphite">Claude Code, Codex and Gemini CLI keep sessions on your computer and delete them after about 30 days. Connect it once and they're kept here.</p></> : <p className="font-medium">Add a computer</p>}
      {made ? <div className="mt-3 text-sm">
        <p>Run this in a terminal on that computer (it needs Node.js 22 or later), and paste the key when it asks:</p>
        <CopyField id="dev-cmd" value={made.command} label="Command" multiline />
        <CopyField id="dev-key" value={made.key} label="Key" />
        <p className="mt-3">Then turn on the tools you use, and keep it sending:</p>
        <CopyField id="dev-next" value={"npx -y ctxfed sessions enable claude-code --archives\nnpx -y ctxfed sessions watch"} label="Next" multiline />
        <p className="mt-2 text-[13px] text-graphite">--archives also keeps the original files, so you can resume a session on another computer. The key is shown once.</p>
        <Button className="mt-3" onClick={() => setMade(null)}>Done</Button>
      </div> : <form noValidate onSubmit={(e) => { e.preventDefault(); void create(); }} className="mt-3 flex flex-col gap-3 sm:flex-row sm:items-end">
        <label className="flex-1 text-sm font-medium">Name it<input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="e.g. Work laptop" className={`${inputCls} mt-1`} /></label>
        <label className="text-sm font-medium sm:w-48">Save to<select value={space} onChange={(e) => setSpace(e.target.value)} className={`${inputCls} mt-1`}>
          {writable.map((s) => <option key={s.path} value={s.path}>{spaceName(s.path)}</option>)}</select></label>
        <Button variant="primary" type="submit">Create a key</Button>
      </form>}
      {error ? <p className="mt-2 text-sm text-danger">{error}</p> : null}
    </div>
  );
}

function ImportExport({ me, onDone, onError }: { me: Me; onDone: (m: string) => void; onError: (m: string) => void }) {
  const file = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false); const [space, setSpace] = useState("~");
  const go = async () => {
    const f = file.current?.files?.[0]; if (!f) { onError("Choose the export file first."); return; }
    setBusy(true);
    try { const r = await api.upload<{ message: string }>(`/sessions/import?space=${encodeURIComponent(space)}`, f); onDone(r.message); if (file.current) file.current.value = ""; }
    catch (e) { onError((e as Error).message); } finally { setBusy(false); }
  };
  return (
    <div className="flex flex-col gap-3 rounded-md border border-rule bg-sheet p-4 sm:flex-row sm:items-end">
      <label className="flex-1 text-sm font-medium">Export file<input ref={file} type="file" accept=".zip,.json,application/zip,application/json" className="mt-1 block w-full text-sm file:mr-3 file:min-h-11 file:rounded-md file:border file:border-rule file:bg-paper file:px-3" /></label>
      <label className="text-sm font-medium sm:w-48">Save to<select value={space} onChange={(e) => setSpace(e.target.value)} className={`${inputCls} mt-1`}>
        {me.spaces.filter((s) => s.writable).map((s) => <option key={s.path} value={s.path}>{spaceName(s.path)}</option>)}</select></label>
      <Button variant="primary" onClick={go} disabled={busy} aria-busy={busy}><Upload size={16} aria-hidden />{busy ? "Importing…" : "Import"}</Button>
    </div>
  );
}

function SessionSheet({ id, onClose, onDeleted }: { id: string; onClose: () => void; onDeleted: (m: string) => void }) {
  const [d, setD] = useState<{ session: SessionInfo; entries: SessionEntry[]; total: number; next: number | null } | null>(null);
  const [handoff, setHandoff] = useState<string | null>(null); const [error, setError] = useState("");
  useEffect(() => { api.get<NonNullable<typeof d>>(`/sessions/${id}?limit=300`).then(setD, (e: Error) => setError(e.message)); }, [id]);
  const s = d?.session;
  const more = async () => { if (!d?.next) return; const r = await api.get<NonNullable<typeof d>>(`/sessions/${id}?from=${d.next}&limit=300`); setD({ ...r, entries: [...d.entries, ...r.entries] }); };
  return (
    <Sheet open onOpenChange={(v) => { if (!v) onClose(); }} title={s?.title || "Session"} description={s ? `${toolName(s.source.tool)} · ${when(s.created_at)} to ${when(s.updated_at)}` : undefined}>
      {error ? <Notice tone="error">{error}</Notice> : null}
      {!s ? <div aria-busy className="h-40 rounded-md bg-paper" /> : <div className="flex flex-col gap-5 text-sm">
        <dl className="grid grid-cols-[7rem_1fr] gap-x-3 gap-y-1 text-[13px]">
          {where(s) ? <><dt className="text-graphite">Where</dt><dd className="break-all">{where(s)}{s.workspace?.branch ? ` (${s.workspace.branch})` : ""}</dd></> : null}
          {s.devices?.length ? <><dt className="text-graphite">Computers</dt><dd>{s.devices.map((x) => x.label).join(", ")}</dd></> : null}
          {s.models?.length ? <><dt className="text-graphite">Models</dt><dd>{s.models.map((m) => m.split("/").pop()).join(", ")}</dd></> : null}
          <dt className="text-graphite">Turns</dt><dd>{s.counts?.user_turns ?? 0} from you, {s.counts?.tool_calls ?? 0} tool calls</dd>
          {s.privacy?.redactions ? <><dt className="text-graphite">Secrets</dt><dd>{s.privacy.redactions} replaced before saving</dd></> : null}
        </dl>
        {s.resume?.native ? <div><p className="font-medium">Resume in {toolName(s.source.tool)}</p>
          <p className="mt-1 text-graphite">{s.resume.native.cwd ? <>In <code className="break-all">{s.resume.native.cwd}</code>:</> : "In the project's folder:"}</p>
          <CopyField id="resume-cmd" value={s.resume.native.command} label="Command" />
          {s.resume.native.restorable ? <p className="mt-1 text-[13px] text-graphite">On another computer: <code>npx -y ctxfed sessions resume {s.id}</code> restores it first.</p> : null}
        </div> : null}
        {s.resume?.handoff ? <div><p className="font-medium">Continue in another tool</p>
          {handoff === null ? <Button className="mt-2" onClick={() => api.get<{ markdown: string }>(`/sessions/${id}/handoff`).then((r) => setHandoff(r.markdown), (e: Error) => setError(e.message))}>Write a handoff</Button>
            : <><p className="mt-1 text-graphite">Paste this into the other tool. It's a summary plus the last turns.</p><CopyField id="handoff" value={handoff} label="Handoff" multiline /></>}
        </div> : null}
        {s.levels?.native_archive ? <a href={`/api/v1/sessions/${id}/archive`} className="inline-flex min-h-11 items-center gap-2 text-iris underline"><Download size={16} aria-hidden />Download the original file</a> : null}
        <div><p className="font-medium">Conversation</p>
          <ol className="mt-2 space-y-3">{d!.entries.map((e) => <EntryView key={e.id} e={e} />)}</ol>
          {d!.next ? <Button className="mt-3" onClick={more}>Show more ({d!.total - d!.entries.length} left)</Button> : null}
        </div>
        <Confirm title="Delete this session?" action="Delete" onConfirm={async () => { try { const r = await api.del<{ message: string }>(`/sessions/${id}`); onDeleted(r.message); } catch (e) { setError((e as Error).message); } }}
          body={<p>The transcript and any original file are deleted from the library. The copy on your computer isn't touched.</p>}
          trigger={<Button variant="plain" className="self-start text-danger">Delete from the library…</Button>} />
      </div>}
    </Sheet>
  );
}

function EntryView({ e }: { e: SessionEntry }) {
  const label = e.role === "user" ? "You" : e.role === "assistant" ? "Assistant" : e.role === "tool" ? "Tool" : "Note";
  return (
    <li className={`rounded-md border border-rule p-3 ${e.role === "user" ? "bg-iris-soft/50" : "bg-paper"}`}>
      <p className="text-[12px] font-medium text-graphite">{label} · {new Date(e.at).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}</p>
      {e.parts.map((p, i) => p.type === "text" ? <p key={i} className="mt-1 whitespace-pre-wrap break-words">{p.text}</p>
        : p.type === "tool_call" ? <details key={i} className="mt-1"><summary className="flex min-h-11 cursor-pointer items-center text-[13px] text-graphite lg:min-h-0">Used {p.name}</summary><pre className="mt-1 overflow-x-auto whitespace-pre-wrap break-all text-[12px]">{JSON.stringify(p.arguments, null, 1).slice(0, 2000)}</pre></details>
        : p.type === "tool_result" ? <details key={i} className="mt-1"><summary className={`flex min-h-11 cursor-pointer items-center text-[13px] lg:min-h-0 ${p.is_error ? "text-danger" : "text-graphite"}`}>{p.is_error ? "Error" : "Result"}</summary><pre className="mt-1 overflow-x-auto whitespace-pre-wrap break-all text-[12px]">{String(typeof p.output === "string" ? p.output : JSON.stringify(p.output)).slice(0, 3000)}</pre></details>
        : p.type === "reasoning" ? <details key={i} className="mt-1"><summary className="flex min-h-11 cursor-pointer items-center text-[13px] text-graphite lg:min-h-0">Thinking</summary><p className="mt-1 whitespace-pre-wrap text-[13px] text-graphite">{p.text}</p></details>
        : p.type === "event" ? <p key={i} className="mt-1 text-[13px] text-graphite">Earlier history was condensed{p.data?.summary ? ":" : "."} {p.data?.summary ? <span className="whitespace-pre-wrap">{p.data.summary.slice(0, 1500)}</span> : null}</p>
        : p.type === "file" ? <p key={i} className="mt-1 text-[13px] text-graphite">[attachment]</p> : null)}
    </li>
  );
}
